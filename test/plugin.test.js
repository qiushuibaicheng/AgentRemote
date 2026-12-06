'use strict';

/**
 * im-remotepc 插件单元测试。
 *
 * 插件依赖宿主（dsh）注入的 ctx，这里用最小桩件模拟：
 *   - ctx.get('agents') 返回可控的 agents 服务
 *   - ctx.on(...) 收集监听器，测试里手动触发 session/event / approval/request
 *   - WebSocket 用本地假实现，避免真连网络
 *
 * 重点覆盖：任务串行化、turn/end 清理、审批复合键、Config 默认值。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');

// 把 ESM 插件源码当 CommonJS 加载：改写 import/export 为 require/module.exports。
function loadPluginSource() {
  const fs = require('node:fs');
  let src = fs.readFileSync(path.join(ROOT, 'dsh-plugin', 'lib', 'index.js'), 'utf8');
  src = src
    .replace(/^import\s+\{\s*randomUUID\s*\}\s+from\s+'node:crypto';$/m, "const { randomUUID } = require('node:crypto');")
    .replace(/^import\s+\{\s*readFileSync,\s*existsSync\s*\}\s+from\s+'node:fs';$/m, "const { readFileSync, existsSync } = require('node:fs');")
    .replace(/^import\s+\{\s*readFile,\s*stat\s*\}\s+from\s+'node:fs\/promises';$/m, "const { readFile, stat } = require('node:fs/promises');")
    .replace(/^import\s+\{\s*resolve,\s*basename,\s*extname\s*\}\s+from\s+'node:path';$/m, "const { resolve, basename, extname } = require('node:path');")
    .replace(/^import\s+\{\s*homedir\s*\}\s+from\s+'node:os';$/m, "const { homedir } = require('node:os');")
    .replace(/^import\s+Schema\s+from\s+'@deepseek-ai\/schemastery';$/m, "const Schema = require('@deepseek-ai/schemastery');")
    .replace(/^export const name = /m, 'const name = ')
    .replace(/^export const inject = /m, 'const inject = ')
    .replace(/^export const Config = /m, 'const Config = ')
    .replace(/^export async function apply\(/m, 'async function apply(')
    .replace(/^export function provide\(/m, 'function provide(')
    + '\nmodule.exports = { name, inject, Config, apply, provide, __test: { resolveDefaultRoute, translateEvent, RemotePCBridge, SESSION_KEY, normalizeConfig } };';
  const mod = new Module(path.join(ROOT, 'dsh-plugin', 'lib', 'index.test-copy.cjs'));
  mod.filename = path.join(ROOT, 'dsh-plugin', 'lib', 'index.test-copy.cjs');
  mod.paths = [path.join(ROOT, 'node_modules'), path.join(ROOT, 'dsh-plugin', 'node_modules')];
  mod._compile(src, mod.filename);
  return mod.exports;
}

/** 构造一个最小可用的 ctx 桩件。 */
function makeCtx() {
  const listeners = new Map();
  const agentsCreated = [];
  const sessions = new Map(); // sessionId -> agent，模拟宿主「会话仍存活」
  const agents = {
    get: sessionId => sessions.get(sessionId),
    create: async opts => {
      const agent = {
        id: 'agent-' + (agentsCreated.length + 1),
        followup: () => {},
        whenIdle: async () => {},
        cancel: () => {},
        session: { snapshotEvents: () => [] },
      };
      agentsCreated.push({ opts, agent });
      sessions.set(opts.sessionId, agent);
      return { agent, dispose: () => { sessions.delete(opts.sessionId); } };
    },
  };
  const ctx = {
    get: key => (key === 'agents' ? agents : undefined),
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    effect: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    __listeners: listeners,
    __agents: agentsCreated,
    __emit(event, ...args) {
      for (const fn of listeners.get(event) || []) fn(...args);
    },
  };
  return ctx;
}

/** 极简 WebSocket 桩件，记录 send 出去的消息。 */
function makeWs() {
  const sent = [];
  return {
    readyState: 1,
    sent,
    send(raw) { sent.push(JSON.parse(raw)); },
    close() {},
    addEventListener(type, fn) {
      if (type === 'open') setImmediate(fn);
    },
  };
}

const plugin = loadPluginSource();
const { RemotePCBridge, SESSION_KEY } = plugin.__test;

function makeBridge(ctx, config = {}) {
  const cfg = { bridgeUrl: 'ws://127.0.0.1:8787/ws', token: 't', cwd: ROOT, deliverFiles: false, ...config };
  const bridge = new RemotePCBridge(ctx, cfg, ctx.logger);
  bridge.ws = makeWs();
  bridge.stopped = false;
  return bridge;
}

// ─────────────────────────────────────────────────────────────
// B06 · Config 必须被实例化为真实默认值，而不是 Schema 对象
// ─────────────────────────────────────────────────────────────

test('B06 apply 后的配置含真实默认值而非 Schema 对象', () => {
  const fs = require('node:fs');
  const src = fs.readFileSync(path.join(ROOT, 'dsh-plugin', 'lib', 'index.js'), 'utf8');
  const m = src.match(/const cfg = (.+);/);
  assert.ok(m, '未找到 apply 中的 cfg 构造语句');

  // 必须走显式默认值合并（normalizeConfig / Config(...)），
  // 而不是 `{ ...Config }` —— 后者展开的是 Schema 对象，字段全是 undefined。
  assert.ok(
    !/\{\s*\.\.\.Config\s*,/.test(m[1]),
    'apply 仍在用 `{ ...Config, ...config }`，展开的是 Schema 对象而非默认值：' + m[1].trim(),
  );

  // 行为验证：不给 bridgeUrl 时也应拿到默认值
  const filled = plugin.__test.normalizeConfig({ token: 'x' });
  assert.equal(typeof filled.bridgeUrl, 'string');
  assert.ok(filled.bridgeUrl.startsWith('ws://'), '默认 bridgeUrl 缺失：' + filled.bridgeUrl);
  assert.equal(filled.maxFileKB, 1024);
});

// ─────────────────────────────────────────────────────────────
// B03 · turn/end 后必须清理 activeTaskId，否则会话永不回收
// ─────────────────────────────────────────────────────────────

test('B03 turn/end 后 activeTaskId 被清空', async () => {
  const ctx = makeCtx();
  const bridge = makeBridge(ctx);
  bridge.installSessionEvents();

  const rec = await bridge.getOrCreate();
  const taskId = 'task-1';
  rec.activeTaskId = taskId;
  bridge.activeTaskByAgent.set(rec.agent.id, taskId);

  bridge.finishTaskFromTurn(taskId, true, '');

  assert.equal(rec.activeTaskId, null, 'turn/end 后 rec.activeTaskId 未清空，空闲回收会永远跳过该会话');
  assert.equal(bridge.activeTaskByAgent.get(rec.agent.id), undefined, 'turn/end 后 activeTaskByAgent 未清理');
});

// ─────────────────────────────────────────────────────────────
// B04 · 连发两条任务不能串台
// ─────────────────────────────────────────────────────────────

test('B04 同一会话连续两个任务各自收到正确的 done', async () => {
  const ctx = makeCtx();
  const bridge = makeBridge(ctx);
  bridge.installSessionEvents();

  const rec = await bridge.getOrCreate();
  const session = { header: { id: rec.sessionId } };

  // 任务 A 开始
  await bridge.onBridgeMessage({ kind: 'dsh-task', taskId: 'A', prompt: '第一条' });
  // 任务 B 紧接着开始（此时 A 尚未收到 turn/end）
  await bridge.onBridgeMessage({ kind: 'dsh-task', taskId: 'B', prompt: '第二条' });

  // A 的 turn/end 到达
  ctx.__emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });

  const doneForA = bridge.ws.sent.filter(m => m.kind === 'dsh-done' && m.taskId === 'A');
  assert.ok(doneForA.length >= 1, '任务 A 没有收到 done —— 事件被算到了后一个任务头上');
});

test('B04 任务应串行执行，第二条在前一条结束后才启动', async () => {
  const ctx = makeCtx();
  const bridge = makeBridge(ctx);
  bridge.installSessionEvents();

  const started = [];
  const original = bridge.onBridgeMessage.bind(bridge);

  await bridge.onBridgeMessage({ kind: 'dsh-task', taskId: 'A', prompt: '第一条' });
  await bridge.onBridgeMessage({ kind: 'dsh-task', taskId: 'B', prompt: '第二条' });

  const rec = [...bridge.records.values()][0];
  assert.equal(rec.activeTaskId, 'A', '第二条任务把 activeTaskId 覆盖了，导致前一条的 turn/end 算错');
});

// ─────────────────────────────────────────────────────────────
// B05 · 同一任务两次审批必须都能 resolve
// ─────────────────────────────────────────────────────────────

test('B05 同一任务的两次审批互不覆盖', async () => {
  const ctx = makeCtx();
  const bridge = makeBridge(ctx);
  const taskId = 'task-approve';

  const first = bridge.parkApproval(taskId, { callId: 'call-1', agent: { session: { snapshotEvents: () => [] } } });
  const second = bridge.parkApproval(taskId, { callId: 'call-2', agent: { session: { snapshotEvents: () => [] } } });

  // 分别批准：两个 Promise 都必须能结算
  bridge.resolveApproval(taskId, true, 'call-1');
  bridge.resolveApproval(taskId, false, 'call-2');

  const results = await Promise.all([
    Promise.race([first, new Promise(r => setTimeout(() => r('TIMEOUT'), 300))]),
    Promise.race([second, new Promise(r => setTimeout(() => r('TIMEOUT'), 300))]),
  ]);
  assert.notEqual(results[0], 'TIMEOUT', '第一次审批的 Promise 永不 resolve');
  assert.notEqual(results[1], 'TIMEOUT', '第二次审批的 Promise 永不 resolve');
});

// ─────────────────────────────────────────────────────────────
// 执行过程可见性：tool/call、tool/result 必须转成结构化步骤
// ─────────────────────────────────────────────────────────────

const { translateEvent } = plugin.__test;

test('工具调用被翻译成可读步骤（不是原始日志）', () => {
  const out = translateEvent({
    type: 'tool/call',
    data: { callId: 'c1', name: 'read_file', arguments: JSON.stringify({ path: '/src/index.js' }) },
  });
  assert.equal(out.length, 1);
  const step = out[0];
  assert.equal(step.kind, 'dsh-step');
  assert.equal(step.step, 'start');
  assert.equal(step.callId, 'c1');
  assert.equal(step.label, '读取文件', '工具名应翻成人话');
  assert.equal(step.detail, '/src/index.js', '应提取关键参数而不是整段 JSON');
});

test('执行命令的步骤能提取命令内容', () => {
  const out = translateEvent({ type: 'tool/call', data: { callId: 'c2', name: 'execute', arguments: JSON.stringify({ command: 'npm test' }) } });
  assert.equal(out[0].label, '执行命令');
  assert.equal(out[0].detail, 'npm test');
});

test('工具成功结束标记 ok', () => {
  // 真实载荷形状：{ message: { toolCallId, isError, content } }
  const out = translateEvent({ type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false, content: [] } } });
  assert.equal(out[0].kind, 'dsh-step');
  assert.equal(out[0].step, 'end');
  assert.equal(out[0].callId, 'c1', 'callId 必须从 message.toolCallId 取 —— 取顶层会永远是空');
  assert.equal(out[0].ok, true);
  assert.equal(out[0].error, '');
});

test('工具失败结束带上错误原因', () => {
  const out = translateEvent({
    type: 'tool/result',
    data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'ENOENT: no such file' }] } },
  });
  assert.equal(out[0].ok, false);
  assert.match(out[0].error, /ENOENT/);
});

test('结束事件的 callId 能与开始事件对上', () => {
  const start = translateEvent({ type: 'tool/call', data: { callId: 'call_abc', name: 'log_grep', arguments: '{}' } })[0];
  const end = translateEvent({ type: 'tool/result', data: { message: { toolCallId: 'call_abc', isError: false } } })[0];
  assert.equal(start.callId, end.callId, '开始和结束的 callId 不一致，前端就无法把步骤标成完成');
  assert.ok(start.callId, 'callId 不能为空');
});

test('工具名兜底：camelCase / snake_case 也能拆成可读词', () => {
  const camel = translateEvent({ type: 'tool/call', data: { callId: 'x', name: 'ApiRunner', arguments: '{}' } })[0];
  assert.equal(camel.label, '调用接口', 'ApiRunner 应有专门映射');
  const unknown = translateEvent({ type: 'tool/call', data: { callId: 'y', name: 'some_weird_tool', arguments: '{}' } })[0];
  assert.equal(unknown.label, 'some weird tool', '未映射的名字应拆词而不是原样贴');
});

test('超长参数被截断，不会把整段内容发到手机', () => {
  const long = 'x'.repeat(500);
  const out = translateEvent({ type: 'tool/call', data: { callId: 'c4', name: 'write', arguments: JSON.stringify({ path: long }) } });
  assert.ok(out[0].detail.length <= 91, '细节应截断到 ~90 字，实际 ' + out[0].detail.length);
});

test('正文回复仍然只取 text block，不带工具噪音', () => {
  const out = translateEvent({
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '好的' }, { type: 'tool-call', name: 'x' }] } },
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'dsh-log');
  assert.equal(out[0].text, '好的');
});
