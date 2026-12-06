'use strict';

/**
 * agent HTTP/WS 服务端集成测试。
 *
 * 每个用例都在独立端口上起一个一次性 agent 实例（子进程），
 * 跑完即杀，互不干扰，也不会碰正在运行的 8787。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const net = require('node:net');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PIN = '246810';
const BRIDGE = 'test-bridge-token';

let portSeq = 18900;

function nextPorts() {
  portSeq += 10;
  return { port: portSeq, stun: portSeq + 1, udp: portSeq + 2 };
}

/** 起一个一次性 agent 实例，等它就绪。 */
async function startAgent(env = {}) {
  const { port, stun, udp } = nextPorts();
  const child = spawn(process.execPath, [path.join(ROOT, 'agent', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      STUN_PORT: String(stun),
      UDP_PORT: String(udp),
      PIN,
      BRIDGE_TOKEN: BRIDGE,
      ALLOW_ROOTS: env.ALLOW_ROOTS || ROOT,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });

  const state = { exited: null, code: null };
  child.on('exit', code => { state.exited = true; state.code = code; });

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (state.exited) throw new Error('agent 启动即退出，code=' + state.code + '\n' + log);
    try {
      await httpRequest(port, 'GET', '/');
      return { port, child, state, log: () => log };
    } catch (_) {
      await new Promise(r => setTimeout(r, 120));
    }
  }
  child.kill();
  throw new Error('agent 启动超时\n' + log);
}

function httpRequest(port, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? '' : JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, method, path: urlPath,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers } },
      res => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', c => { buf += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: buf }));
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** 发一条原始 HTTP 报文，返回服务端响应（可能为空）。 */
function rawRequest(port, requestLine) {
  return new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1');
    let out = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(requestLine));
    socket.on('data', d => { out += d; });
    socket.on('error', () => {});
    socket.on('close', () => resolve(out));
    setTimeout(() => { try { socket.destroy(); } catch (_) {} resolve(out); }, 1500);
  });
}

async function pair(port) {
  const res = await httpRequest(port, 'POST', '/api/pair', { pin: PIN });
  assert.equal(res.status, 200, '配对应成功：' + res.body);
  return JSON.parse(res.body).token;
}

async function stop(instance) {
  try { instance.child.kill(); } catch (_) {}
  await new Promise(r => setTimeout(r, 120));
}

// ─────────────────────────────────────────────────────────────
// B01 · 畸形 upgrade 请求不得打崩进程
// ─────────────────────────────────────────────────────────────

test('B01 畸形 upgrade 请求不会让进程崩溃', async () => {
  const inst = await startAgent();
  try {
    const malformed = ['GET //[ HTTP/1.1', 'GET //[:: HTTP/1.1', 'GET /// HTTP/1.1', 'GET //% HTTP/1.1', 'GET //a b HTTP/1.1'];
    for (const line of malformed) {
      await rawRequest(inst.port, line + '\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      await new Promise(r => setTimeout(r, 120));
      assert.equal(inst.state.exited, null, '发送「' + line + '」后进程退出了，code=' + inst.state.code);
    }
    // 进程仍应正常服务
    const alive = await httpRequest(inst.port, 'GET', '/');
    assert.equal(alive.status, 200, '畸形请求后服务应仍然可用');
  } finally {
    await stop(inst);
  }
});

test('B01 畸形 HTTP 请求同样不会打崩进程', async () => {
  const inst = await startAgent();
  try {
    await rawRequest(inst.port, 'GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    await new Promise(r => setTimeout(r, 120));
    assert.equal(inst.state.exited, null, '畸形 HTTP 请求打崩了进程');
    const alive = await httpRequest(inst.port, 'GET', '/');
    assert.equal(alive.status, 200);
  } finally {
    await stop(inst);
  }
});

// ─────────────────────────────────────────────────────────────
// B02 · safePath 必须解析符号链接，junction 不得越出授权目录
// ─────────────────────────────────────────────────────────────

test('B02 经 junction 无法读到授权目录之外的文件', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-b02-'));
  const allowed = path.join(sandbox, 'allowed');
  fs.mkdirSync(allowed, { recursive: true });
  fs.writeFileSync(path.join(allowed, 'inside.txt'), 'INSIDE', 'utf8');

  // 在授权目录内放一个指向外部的 junction（Windows）或 symlink（POSIX）
  const escape = path.join(allowed, 'escape');
  const outside = path.join(sandbox, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET-OUTSIDE', 'utf8');
  fs.symlinkSync(outside, escape, process.platform === 'win32' ? 'junction' : 'dir');

  const inst = await startAgent({ ALLOW_ROOTS: allowed });
  try {
    const token = await pair(inst.port);

    // 授权目录内的文件应能正常读取（对照组）
    const inside = await httpRequest(inst.port, 'GET',
      '/api/fs/read?path=' + encodeURIComponent(path.join(allowed, 'inside.txt')) + '&token=' + token);
    assert.equal(inside.status, 200, '授权目录内读取不应被误伤');

    // 经 junction 越界读取必须被拒
    const escaped = await httpRequest(inst.port, 'GET',
      '/api/fs/read?path=' + encodeURIComponent(path.join(escape, 'secret.txt')) + '&token=' + token);
    assert.equal(escaped.status, 403, 'junction 越权未被拦截，实际状态 ' + escaped.status);
    assert.ok(!escaped.body.includes('SECRET-OUTSIDE'), '越权读取泄漏了文件内容');

    // 列目录同样不得穿透
    const listed = await httpRequest(inst.port, 'GET',
      '/api/fs/list?path=' + encodeURIComponent(escape) + '&token=' + token);
    assert.equal(listed.status, 403, 'junction 目录列举未被拦截，实际状态 ' + listed.status);
  } finally {
    await stop(inst);
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('B02 授权目录本身仍然可以正常浏览', async () => {
  const inst = await startAgent({ ALLOW_ROOTS: ROOT });
  try {
    const token = await pair(inst.port);
    const list = await httpRequest(inst.port, 'GET', '/api/fs/list?path=' + encodeURIComponent(ROOT) + '&token=' + token);
    assert.equal(list.status, 200);
    assert.ok(JSON.parse(list.body).items.length > 0);
  } finally {
    await stop(inst);
  }
});

// ─────────────────────────────────────────────────────────────
// B16 · 空 path 不得回退到进程 cwd
// ─────────────────────────────────────────────────────────────

test('B16 空 path 不会暴露 agent 进程工作目录', async () => {
  const inst = await startAgent({ ALLOW_ROOTS: ROOT });
  try {
    const token = await pair(inst.port);
    const res = await httpRequest(inst.port, 'GET', '/api/fs/list?path=&token=' + token);
    assert.notEqual(res.status, 200, '空 path 不应返回 200');
    assert.ok(!res.body.includes(ROOT), '响应泄漏了进程工作目录');
  } finally {
    await stop(inst);
  }
});

// ─────────────────────────────────────────────────────────────
// B08 · 配对必须有限流
// ─────────────────────────────────────────────────────────────

test('B08 连续错误配对码会被限流', async () => {
  const inst = await startAgent();
  try {
    let limited = false;
    for (let i = 0; i < 40; i++) {
      const res = await httpRequest(inst.port, 'POST', '/api/pair', { pin: '000000' });
      if (res.status === 429) { limited = true; break; }
    }
    assert.ok(limited, '连续 40 次错误 PIN 都没有触发限流');
    // 正确 PIN 在锁定期内也应被拒，防止暴力枚举
    const right = await httpRequest(inst.port, 'POST', '/api/pair', { pin: PIN });
    assert.notEqual(right.status, 200, '限流期间正确 PIN 不应放行');
  } finally {
    await stop(inst);
  }
});

// ─────────────────────────────────────────────────────────────
// B09 · 敏感路径黑名单
// ─────────────────────────────────────────────────────────────

test('B09 敏感路径被黑名单拦截', async () => {
  const inst = await startAgent({ ALLOW_ROOTS: os.homedir() });
  try {
    const token = await pair(inst.port);
    const targets = [
      path.join(os.homedir(), '.dsh', '.credentials.yaml'),
      path.join(os.homedir(), '.ssh', 'id_rsa'),
    ];
    for (const target of targets) {
      const res = await httpRequest(inst.port, 'GET', '/api/fs/read?path=' + encodeURIComponent(target) + '&token=' + token);
      assert.equal(res.status, 403, '敏感路径未被拦截：' + target + '（状态 ' + res.status + '）');
    }
  } finally {
    await stop(inst);
  }
});

// ─────────────────────────────────────────────────────────────
// B12 · 单个客户端异常不得影响其它客户端广播
// ─────────────────────────────────────────────────────────────

test('B12 广播不会因单个连接异常而中断', async () => {
  const inst = await startAgent();
  try {
    const token = await pair(inst.port);
    const WebSocket = require(path.join(ROOT, 'node_modules', 'ws'));
    const a = new WebSocket('ws://127.0.0.1:' + inst.port + '/ws?token=' + token);
    const b = new WebSocket('ws://127.0.0.1:' + inst.port + '/ws?token=' + token);
    await Promise.all([
      new Promise((res, rej) => { a.once('open', res); a.once('error', rej); }),
      new Promise((res, rej) => { b.once('open', res); b.once('error', rej); }),
    ]);

    const received = [];
    b.on('message', raw => received.push(JSON.parse(raw.toString())));
    // a 用非法状态模拟写失败：直接销毁底层 socket
    a._socket.destroy();

    await httpRequest(inst.port, 'POST', '/api/tasks?token=' + token, { prompt: '广播健壮性测试' });
    await new Promise(r => setTimeout(r, 400));
    assert.ok(received.some(m => m.kind === 'task'), '健康客户端没有收到广播');

    a.terminate(); b.terminate();
  } finally {
    await stop(inst);
  }
});
