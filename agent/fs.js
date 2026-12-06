'use strict';

/**
 * 文件系统访问：路径白名单、敏感路径黑名单、目录列举、带预算的搜索。
 *
 * 这一层是纯粹的「给定授权根目录 + 输入路径 → 返回结果或抛错」，
 * 不依赖任何全局状态，因此可以单独测试（B34）。
 */

const fsp = require('node:fs').promises;
const path = require('node:path');

/** 敏感路径黑名单：即使是全盘授权，也不允许手机读到本机凭据/私钥。 */
const DENY_SEGMENTS = ['.ssh', '.gnupg', '.aws', '.dsh', '.kube'];
const DENY_FILE_RE = /(^|[\\/])(\.credentials\.yaml|\.env(\..*)?|id_rsa|id_ed25519|id_ecdsa|\.npmrc|\.pypirc)$/i;
const DENY_EXT_RE = /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/i;

/** 搜索预算：无上限的递归会把磁盘 IO 打满，事件循环被拖住后心跳/画面都会卡。 */
const SEARCH_DEFAULTS = Object.freeze({
  maxDepth: 8,
  budgetMs: 4000,
  maxDirs: 6000,
  limit: 200,
});

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'target', '.venv', '.next', '.cache',
  '$Recycle.Bin', 'System Volume Information',
]);

function forbidden(message) {
  const err = new Error(message);
  err.status = 403;
  return err;
}

function isDenied(abs) {
  const lower = String(abs).toLowerCase();
  const segments = lower.split(/[\\/]+/).filter(Boolean);
  if (segments.some(seg => DENY_SEGMENTS.includes(seg))) return true;
  if (DENY_FILE_RE.test(lower)) return true;
  if (DENY_EXT_RE.test(lower)) return true;
  return false;
}

function makeWithinRoots(allowRoots) {
  return abs => {
    const lower = String(abs).toLowerCase();
    return allowRoots.some(root => {
      const r = String(root).toLowerCase();
      const isDriveRoot = r.endsWith(path.sep);
      return lower === r || lower.startsWith(isDriveRoot ? r : r + path.sep);
    });
  };
}

/**
 * 路径白名单校验。
 *
 * 只比对字符串前缀是不够的：授权目录里一个指向外部的 junction / symlink
 * 就能把任意路径「搬运」进白名单。因此先按真实路径（realpath）归一化再比对；
 * 对尚不存在的路径，回退到「最近一个存在祖先的 realpath + 剩余段」。
 */
async function safePath(input, allowRoots) {
  const withinRoots = makeWithinRoots(allowRoots);
  const raw = String(input || '');
  if (!raw.trim()) throw forbidden('路径不能为空');

  const abs = path.resolve(raw);
  let real = abs;
  try {
    real = await fsp.realpath(abs);
  } catch (_) {
    let probe = abs;
    const rest = [];
    for (;;) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      rest.unshift(path.basename(probe));
      probe = parent;
      try {
        real = path.join(await fsp.realpath(probe), ...rest);
        break;
      } catch (_) { /* 继续向上找 */ }
    }
  }

  if (!withinRoots(real)) throw forbidden('路径不在授权目录内');
  if (isDenied(real)) throw forbidden('该路径受保护，不允许访问');
  return real;
}

async function listDir(abs) {
  const entries = await fsp.readdir(abs, { withFileTypes: true });
  const items = await Promise.all(entries.map(async e => {
    const full = path.join(abs, e.name);
    let size = 0, mtime = 0, isDir = e.isDirectory();
    try {
      // Dirent 对 junction/symlink 返回 isDirectory()=false，直接看类型会把
      // 「指向目录的链接」误标成文件，点进去就报错。stat 会跟随链接给出真实类型。
      const st = await fsp.stat(full);
      size = st.size;
      mtime = st.mtimeMs;
      isDir = st.isDirectory();
    } catch (_) { /* 坏链接：保持 Dirent 的判断 */ }
    return {
      name: e.name,
      path: full,
      type: isDir ? 'dir' : 'file',
      size,
      mtime,
      link: e.isSymbolicLink(),
    };
  }));
  items.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  return items;
}

/**
 * 带预算的按文件名搜索。
 * @returns {{items: Array, truncated: boolean, visited: number, elapsed: number}}
 */
async function searchFiles(root, query, options = {}) {
  const opts = { ...SEARCH_DEFAULTS, ...options };
  const q = String(query || '').toLowerCase();
  const out = [];
  const deadline = Date.now() + opts.budgetMs;
  const stack = [{ dir: root, depth: 0 }];
  let visited = 0;
  let truncated = false;
  let hitLimit = false;

  while (stack.length) {
    if (Date.now() > deadline || visited >= opts.maxDirs) { truncated = true; break; }
    const { dir, depth } = stack.pop();
    visited += 1;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (_) { continue; }
    for (const e of entries) {
      if (out.length >= opts.limit) { hitLimit = true; break; }
      const full = path.join(dir, e.name);
      // 链接目录不跟随：既避免环，也避免越出授权目录
      if (e.isDirectory() && !e.isSymbolicLink()) {
        if (depth + 1 <= opts.maxDepth && !SKIP_DIRS.has(e.name)) stack.push({ dir: full, depth: depth + 1 });
      } else if (!e.isDirectory() && e.name.toLowerCase().includes(q)) {
        out.push({ name: e.name, path: full, type: 'file' });
      }
    }
    // 同一层里命中数达到上限：还有没遍历完的兄弟节点，结果确实不完整
    if (hitLimit) { truncated = true; break; }
  }
  return { items: out, truncated, visited, elapsed: Date.now() - (deadline - opts.budgetMs) };
}

module.exports = {
  safePath,
  listDir,
  searchFiles,
  isDenied,
  makeWithinRoots,
  forbidden,
  SEARCH_DEFAULTS,
};
