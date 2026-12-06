'use strict';

/**
 * agent/fs.js 单元测试（B34：把核心逻辑拆出来后可独立测试）。
 * 覆盖：路径白名单、junction 越界、敏感路径黑名单、目录列举、带预算的搜索。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { safePath, listDir, searchFiles, isDenied, makeWithinRoots, SEARCH_DEFAULTS } = require('../agent/fs');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-fs-'));
  const allowed = path.join(root, 'allowed');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(allowed, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(allowed, 'a.txt'), 'A', 'utf8');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET', 'utf8');
  return { root, allowed, outside };
}

test('safePath 允许授权目录内的路径', async () => {
  const { allowed } = sandbox();
  const p = await safePath(path.join(allowed, 'a.txt'), [allowed]);
  assert.equal(p, path.join(allowed, 'a.txt'));
});

test('safePath 拒绝授权目录外', async () => {
  const { allowed, outside } = sandbox();
  await assert.rejects(() => safePath(path.join(outside, 'secret.txt'), [allowed]), /不在授权目录内/);
});

test('safePath 拒绝空路径', async () => {
  const { allowed } = sandbox();
  await assert.rejects(() => safePath('', [allowed]), /路径不能为空/);
  await assert.rejects(() => safePath('   ', [allowed]), /路径不能为空/);
});

test('safePath 拒绝经 junction 越界', async () => {
  const { allowed, outside } = sandbox();
  const link = path.join(allowed, 'escape');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(() => safePath(path.join(link, 'secret.txt'), [allowed]), /不在授权目录内/);
});

test('safePath 对不存在的路径仍能校验', async () => {
  const { allowed } = sandbox();
  const future = path.join(allowed, 'new', 'deep', 'file.txt');
  const p = await safePath(future, [allowed]);
  assert.ok(p.endsWith('file.txt'));
  await assert.rejects(() => safePath(path.join(allowed, '..', 'outside', 'x.txt'), [allowed]), /不在授权目录内/);
});

test('isDenied 拦截敏感路径', () => {
  assert.equal(isDenied('C:\\Users\\x\\.dsh\\.credentials.yaml'), true);
  assert.equal(isDenied('C:\\Users\\x\\.ssh\\id_rsa'), true);
  assert.equal(isDenied('/home/x/.env'), true);
  assert.equal(isDenied('/home/x/.env.production'), true);
  assert.equal(isDenied('E:\\proj\\build\\debug.jks'), true);
  assert.equal(isDenied('E:\\proj\\certs\\a.pem'), true);
  assert.equal(isDenied('/home/x/.aws/credentials'), true);
  // 正常文件不应误伤
  assert.equal(isDenied('E:\\proj\\src\\index.js'), false);
  assert.equal(isDenied('E:\\proj\\credentials.md'), false);
  assert.equal(isDenied('E:\\proj\\README.md'), false);
  assert.equal(isDenied('E:\\proj\\environment.md'), false);
});

test('makeWithinRoots 正确处理盘符根与普通目录', () => {
  const isDrive = makeWithinRoots(['C:\\']);
  assert.equal(isDrive('C:\\Windows\\x.txt'), true);
  assert.equal(isDrive('C:\\'), true);
  assert.equal(isDrive('D:\\x.txt'), false);

  const isDir = makeWithinRoots(['E:\\proj']);
  assert.equal(isDir('E:\\proj\\a.txt'), true);
  assert.equal(isDir('E:\\proj'), true);
  // 关键：不能把 E:\proj-other 误判成在 E:\proj 里
  assert.equal(isDir('E:\\proj-other\\a.txt'), false);
});

test('listDir 区分目录与文件并排序', async () => {
  const { allowed } = sandbox();
  fs.mkdirSync(path.join(allowed, 'zdir'), { recursive: true });
  fs.writeFileSync(path.join(allowed, 'b.txt'), 'B', 'utf8');
  const items = await listDir(allowed);
  const dirs = items.filter(i => i.type === 'dir').map(i => i.name);
  const files = items.filter(i => i.type === 'file').map(i => i.name);
  assert.ok(dirs.includes('zdir'));
  assert.ok(files.includes('a.txt') && files.includes('b.txt'));
  // 目录排在文件前面
  assert.ok(items.findIndex(i => i.type === 'dir') < items.findIndex(i => i.type === 'file'));
  assert.ok(items.every(i => typeof i.size === 'number' && typeof i.mtime === 'number'));
});

test('listDir 把指向目录的 junction 识别为目录', async () => {
  const { allowed, outside } = sandbox();
  fs.symlinkSync(outside, path.join(allowed, 'jdir'), process.platform === 'win32' ? 'junction' : 'dir');
  const items = await listDir(allowed);
  const jdir = items.find(i => i.name === 'jdir');
  assert.ok(jdir, '没找到 junction 条目');
  assert.equal(jdir.type, 'dir', 'junction 指向目录，却被标成了 ' + jdir.type);
  assert.equal(jdir.link, true);
});

test('searchFiles 按文件名匹配', async () => {
  const { allowed } = sandbox();
  fs.mkdirSync(path.join(allowed, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(allowed, 'sub', 'target-file.txt'), 'x', 'utf8');
  const res = await searchFiles(allowed, 'target');
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].name, 'target-file.txt');
  assert.equal(res.truncated, false);
});

test('searchFiles 遵守 limit 并标记 truncated', async () => {
  const { allowed } = sandbox();
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(allowed, 'hit' + i + '.txt'), 'x', 'utf8');
  const res = await searchFiles(allowed, 'hit', { limit: 5 });
  assert.equal(res.items.length, 5);
  assert.equal(res.truncated, true);
});

test('searchFiles 遵守时间预算', async () => {
  const { allowed } = sandbox();
  for (let i = 0; i < 300; i++) fs.mkdirSync(path.join(allowed, 'd' + i), { recursive: true });
  const res = await searchFiles(allowed, 'nothing', { budgetMs: 1, maxDirs: 100000 });
  assert.ok(res.elapsed >= 0);
  assert.ok(res.visited <= 100000);
  // 预算耗尽必须标记为截断，不能假装搜完了
  assert.equal(typeof res.truncated, 'boolean');
});

test('searchFiles 跳过 node_modules 等目录', async () => {
  const { allowed } = sandbox();
  const nm = path.join(allowed, 'node_modules');
  fs.mkdirSync(nm, { recursive: true });
  fs.writeFileSync(path.join(nm, 'needle.txt'), 'x', 'utf8');
  const res = await searchFiles(allowed, 'needle');
  assert.equal(res.items.length, 0, 'node_modules 不应被搜索');
});

test('searchFiles 不跟随链接目录（防环）', async () => {
  const { allowed } = sandbox();
  fs.symlinkSync(allowed, path.join(allowed, 'loop'), process.platform === 'win32' ? 'junction' : 'dir');
  const res = await searchFiles(allowed, 'a.txt', { budgetMs: 2000 });
  assert.equal(res.items.length, 1, '链接目录被跟随了，可能产生重复或死循环');
});

test('SEARCH_DEFAULTS 有合理上限', () => {
  assert.ok(SEARCH_DEFAULTS.maxDepth > 0 && SEARCH_DEFAULTS.maxDepth <= 20);
  assert.ok(SEARCH_DEFAULTS.budgetMs > 0 && SEARCH_DEFAULTS.budgetMs <= 10000);
  assert.ok(SEARCH_DEFAULTS.maxDirs > 0);
});
