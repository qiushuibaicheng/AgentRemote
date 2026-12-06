'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const { Monitor } = require('node-screenshots');
const nut = require('@nut-tree/nut-js');
const { createInputController } = require('./input');
const { safePath: fsSafePath, listDir, searchFiles, forbidden } = require('./fs');
const { supported: systemAudio, startAudio } = require('./audio');
const { createPrivacyController } = require('./privacy');
const { startStunResponder, MediaSession, videoSettings } = require('./media');
const { synthesize: ttsSynthesize, prepareText: ttsPrepareText } = require('./tts');

const PORT = Number(process.env.PORT || 8787);
const FRP_HOST = process.env.FRP_HOST || '';
const UDP_PORT = Number(process.env.UDP_PORT || 18788);
const STUN_PORT = Number(process.env.STUN_PORT || 18790);
const BITRATE_MBPS = Number(process.env.BITRATE_MBPS || 12);
// 帧率总闸。实测编码器能到 270–525fps，真正瓶颈是系统截图（约 34–54fps），
// 所以这里放开到 120 让各档位自己决定，前端会显示实测 fps。
const FPS = Number(process.env.FPS || 120);
const RAW_ROOTS = (process.env.ALLOW_ROOTS || os.homedir())
  .split(';').map(s => s.trim()).filter(Boolean);
// 个人设备：填 * / ALL / 全盘 即放开整台电脑（所有固定盘符），不再逐目录授权
const FULL_DISK = RAW_ROOTS.some(s => s === '*' || s.toUpperCase() === 'ALL' || s === '全盘');
const ALLOW_ROOTS = FULL_DISK
  ? (process.platform === 'win32'
      ? 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(c => path.resolve(c + ':/')).filter(d => fs.existsSync(d))
      : ['/'])
  : RAW_ROOTS.map(p => path.resolve(p));
const AGENT_CMD = process.env.AGENT_CMD || '';
const CAPTURE_MS = Math.max(80, 1000 / Number(process.env.CAPTURE_FPS || 8));
const PIN = process.env.PIN || String(Math.floor(100000 + Math.random() * 900000));
const TOKEN = crypto.randomUUID();
// dsh 插件桥接专用凭据：agent 与 im-remotepc 插件配置里必须一致
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || '';

const state = { tasks: new Map(), streamClients: 0, media: null, stun: null, bridge: null };

// ── dsh 桥接：手机任务默认交给 dsh Agent 执行（im-remotepc 插件连进来）──
// 客户端协议完全不变；bridge 只在此处接入，未连接时回落到演示/AGENT_CMD 适配器。
function bridgeReady() { return state.bridge && state.bridge.readyState === 1; }
function sendBridge(msg) { if (bridgeReady()) send(state.bridge, msg); }
function bridgeMessage(msg) {
  // 插件回传 → 转成手机能懂的既有协议
  if (!msg || typeof msg !== 'object') return;
  const taskId = msg.taskId;
  if (msg.kind === 'dsh-log') {
    emitLog(taskId || 'system', msg.text || '', { delta: !!msg.delta, final: !!msg.final });
  } else if (msg.kind === 'dsh-file') {
    // Agent 生成的交付文件：转成手机可直接渲染/下载的事件
    broadcast({ kind: 'file', taskId, name: msg.name || '文件', path: msg.path || '',
      size: msg.size || 0, ext: msg.ext || '', mime: msg.mime || '',
      text: msg.text, base64: msg.base64, tooLarge: !!msg.tooLarge,
      error: msg.error || '', at: Date.now() });
  } else if (msg.kind === 'dsh-approval') {
    const task = state.tasks.get(taskId);
    if (!task || task.done) return;
    task.pending = true;
    task.approvalText = msg.text || '是否允许执行？';
    task.approvalId = msg.approvalId || null;
    broadcast({ kind: 'approval', taskId, approvalId: task.approvalId, text: task.approvalText, at: Date.now() });
  } else if (msg.kind === 'dsh-done') {
    finishTask(taskId, msg.ok !== false, msg.text || '');
  } else if (msg.kind === 'dsh-step') {
    // Agent 的执行步骤（读文件/跑命令…）→ 手机的「执行过程」流。
    // 这是结构化事件，不是日志刷屏：用户能看见 Agent 在干什么。
    const task = state.tasks.get(taskId);
    if (task) task.lastStepAt = Date.now();
    broadcast({
      kind: 'step', taskId, step: msg.step || 'start',
      callId: msg.callId || '', tool: msg.tool || '', label: msg.label || '',
      detail: msg.detail || '', ok: msg.ok !== false, error: msg.error || '', at: Date.now(),
    });
  } else if (msg.kind === 'dsh-models') {
    // 模型列表 → 回给等待中的 HTTP 请求，同时广播给所有手机
    resolveModelRequest(msg.requestId, msg);
    broadcast({ kind: 'models', requestId: msg.requestId, providers: msg.providers || [],
      current: msg.current || null, error: msg.error || '', at: Date.now() });
  } else if (msg.kind === 'dsh-model-set') {
    broadcast({ kind: 'model-set', requestId: msg.requestId, ok: msg.ok !== false,
      current: msg.current || null, error: msg.error || '', at: Date.now() });
  }
}

/** 模型查询的请求-应答映射：requestId → { resolve, timer } */
const modelWaiters = new Map();
let modelRequestSeq = 0;

function resolveModelRequest(requestId, payload) {
  const waiter = modelWaiters.get(requestId);
  if (!waiter) return;
  clearTimeout(waiter.timer);
  modelWaiters.delete(requestId);
  waiter.resolve(payload);
}

/** 通过桥向插件要模型列表，返回 Promise（超时 resolve 为 null）。 */
function requestModels(timeoutMs = 12000) {
  if (!bridgeReady()) return Promise.resolve(null);
  const requestId = 'm-' + (++modelRequestSeq);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      modelWaiters.delete(requestId);
      resolve(null);
    }, timeoutMs);
    modelWaiters.set(requestId, { resolve, timer });
    sendBridge({ kind: 'dsh-models', requestId });
  });
}

/** 通知插件切换模型。 */
function requestSetModel(provider, model) {
  if (!bridgeReady()) return false;
  sendBridge({ kind: 'dsh-set-model', requestId: 's-' + (++modelRequestSeq), provider, model });
  return true;
}
const monitors = Monitor.all();
const monitor = monitors.find(m => m.isPrimary()) || monitors[0];
const fastCapture = process.platform === 'win32' && monitors.length === 1 && process.env.FAST_CAPTURE !== '0';
// libnut uses Windows logical coordinates while the capture uses physical pixels.
const bounds = monitor
  ? { left: monitor.x(), top: monitor.y(), w: monitor.width(), h: monitor.height(),
      scale: process.platform === 'win32' ? monitor.scaleFactor() : 1 }
  : { left: 0, top: 0, w: 1920, h: 1080, scale: 1 };
const input = createInputController(nut, bounds, send);
const privacy = createPrivacyController(monitor, send);
let frameCapture;

function captureFrame() {
  if (!frameCapture) {
    frameCapture = monitor.captureImage().then(image => image.toJpeg())
      .finally(() => { frameCapture = null; });
  }
  return frameCapture;
}

// 广播/单发都不能因为某个连接进入 CLOSING 竞态就中断整轮广播，
// 也不能让异常冒泡成 uncaughtException 打崩进程。
function send(ws, msg) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(msg));
    return true;
  } catch (_) {
    try { ws.terminate(); } catch (__) {}
    return false;
  }
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(body);
}

function tokenOf(req, url) {
  return url.searchParams.get('token') || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
}

function authOk(req, url) {
  return tokenOf(req, url) === TOKEN;
}

// 路径校验/目录列举/搜索已拆到 ./fs.js（可单测）。这里只保留绑定授权目录的薄封装。
async function safePath(input) {
  return fsSafePath(input, ALLOW_ROOTS);
}

async function searchWithBudget(root, query, limit) {
  return searchFiles(root, query, { limit });
}


let wss;
let activityId = 0;
const activity = [];
const activityWaiters = new Set();

function activitySince(after, summary = false) {
  return {
    events: summary ? [] : activity.filter(event => event.eventId > after),
    next: activityId,
    pending: [...state.tasks.values()].filter(task => task.pending)
      .map(task => ({ taskId: task.id, text: task.approvalText }))
  };
}

function waitForActivity(res, after, summary) {
  if (activityWaiters.size >= 8) return json(res, 503, { error: '后台连接过多' });
  const finish = event => {
    if (summary && event?.kind === 'log') return;
    close();
    if (!res.destroyed) json(res, 200, activitySince(after, summary));
  };
  const timer = setTimeout(finish, 16000);
  function close() {
    clearTimeout(timer);
    activityWaiters.delete(finish);
  }
  res.once('close', close);
  activityWaiters.add(finish);
}

// activity 用于后台补发，只保留「事件骨架」：文件类事件把 base64 正文剥离，
// 否则 350 条 × 1MB 会常驻几百 MB 内存。正文通过 /api/files/<id> 按需拉取。
const activityFiles = new Map();
let activityFileId = 0;

function slimForActivity(msg) {
  if (msg.kind !== 'file') return msg;
  const { base64, text, ...rest } = msg;
  const id = ++activityFileId;
  if (base64 != null || text != null) {
    activityFiles.set(id, { base64, text, name: msg.name, mime: msg.mime });
    // 只保留最近 40 个文件正文，避免换一种方式继续泄漏内存
    if (activityFiles.size > 40) activityFiles.delete(activityFiles.keys().next().value);
  }
  return { ...rest, fileId: id, hasBody: base64 != null || text != null };
}

function broadcast(msg) {
  if (msg.taskId !== 'system' && ['task', 'approval', 'done', 'log', 'file', 'approval-cleared', 'step'].includes(msg.kind)) {
    msg.eventId = ++activityId;
    activity.push(slimForActivity(msg));
    if (activity.length > 350) activity.shift();
    for (const finish of activityWaiters) finish(msg);
  }
  const payload = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (!send(client, msg)) { /* send 已处理异常与死连接 */ }
  }
}

function emitLog(taskId, text, meta = {}) {
  broadcast({ kind: 'log', taskId, text, ...(meta.delta ? { delta: true } : {}), ...(meta.final ? { final: true } : {}), at: Date.now() });
}

// Only screen viewers need cursor updates. Coordinates are relative to the captured monitor.
let cursorBusy = false;
async function sendCursor() {
  if (cursorBusy) return;
  const viewers = [...wss.clients].filter(ws => ws.cursorWanted && ws.readyState === 1);
  if (!viewers.length) return;
  cursorBusy = true;
  try {
    if (!monitor) throw new Error('没有检测到显示器');
    const p = await nut.mouse.getPosition();
    const x = Math.round(p.x * bounds.scale) - bounds.left;
    const y = Math.round(p.y * bounds.scale) - bounds.top;
    const visible = x >= 0 && y >= 0 && x < bounds.w && y < bounds.h;
    for (const ws of viewers) send(ws, { kind: 'cursor', x, y, w: bounds.w, h: bounds.h, visible });
  } catch (_) {
    for (const ws of viewers) send(ws, { kind: 'input-status', error: '无法获取 Windows 光标' });
  } finally {
    cursorBusy = false;
  }
}
setInterval(sendCursor, 120);

// 任务记录保留上限：个人单机场景，保留最近 200 条足够回看，
// 超出后淘汰最旧的已完成任务（未完成的永不淘汰）。
const MAX_TASKS = 200;

function pruneTasks() {
  if (state.tasks.size <= MAX_TASKS) return;
  const finished = [...state.tasks.values()].filter(t => t.done);
  const overflow = state.tasks.size - MAX_TASKS;
  for (let i = 0; i < Math.min(overflow, finished.length); i++) {
    state.tasks.delete(finished[i].id);
  }
}

function finishTask(taskId, ok, text) {
  const task = state.tasks.get(taskId);
  if (!task || task.done) return;
  task.done = true;
  task.pending = false;
  task.status = ok ? 'done' : 'error';
  task.finishedAt = Date.now();
  broadcast({ kind: 'done', taskId, ok, text: text || '', at: Date.now() });
  pruneTasks();
}

function startTask(task) {
  const contextText = (task.context || []).length
    ? '\n\n上下文文件:\n' + task.context.map(p => '- ' + p).join('\n')
    : '';
  const prompt = task.prompt + contextText;

  // dsh 插件在线 → 任务默认交给 dsh Agent（QQbot 责任分工）
  if (bridgeReady()) {
    task.viaDsh = true;
    // 过程提示（"已转交 dsh Agent 执行"等）不再发给手机：用户只要看结果，不要看管线噪音
    sendBridge({ kind: 'dsh-task', taskId: task.id, prompt: task.prompt, context: task.context || [] });
    return;
  }

  if (!AGENT_CMD) {
    // 演示模式：不发任何过程提示（铁律 3），只在审批里说明当前是演示环境。
    task.pending = true;
    task.approvalText = '当前未连接 Agent（演示模式），是否继续？';
    broadcast({ kind: 'approval', taskId: task.id, text: task.approvalText, at: Date.now() });
    return;
  }

  const child = spawn(AGENT_CMD, {
    shell: true,
    cwd: ALLOW_ROOTS[0],
    stdio: ['pipe', 'pipe', 'pipe']
  });
  task.child = child;

  // AGENT_CMD 是用户自定义脚本，可能永远不退出或疯狂刷屏：
  // 超时兜底 + 输出上限，避免拖垮服务。
  const TASK_TIMEOUT_MS = Number(process.env.AGENT_CMD_TIMEOUT_MS || 30 * 60 * 1000);
  const MAX_OUTPUT_CHARS = 2_000_000;
  let outputChars = 0;
  task.timer = setTimeout(() => {
    if (task.done) return;
    try { child.kill(); } catch (_) {}
    finishTask(task.id, false, '执行超时');
  }, TASK_TIMEOUT_MS);
  if (task.timer.unref) task.timer.unref();

  child.stdin.on('error', () => { /* 子进程提前退出时写 stdin 会 EPIPE，忽略 */ });
  child.stdin.write(prompt + '\n');
  let buf = '';
  const drain = chunk => {
    if (task.done) return;
    outputChars += chunk.length;
    if (outputChars > MAX_OUTPUT_CHARS) {
      try { child.kill(); } catch (_) {}
      finishTask(task.id, false, '输出过多，已中止');
      return;
    }
    buf += chunk.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) {
      const text = line.trim();
      if (!text) continue;
      if (text.startsWith('AAW_APPROVAL:')) {
        task.pending = true;
        task.approvalText = text.slice(13);
        broadcast({ kind: 'approval', taskId: task.id, text: task.approvalText, at: Date.now() });
      } else {
        emitLog(task.id, text);
      }
    }
  };
  child.stdout.on('data', drain);
  child.stderr.on('data', drain);
  child.on('close', code => {
    clearTimeout(task.timer);
    finishTask(task.id, code === 0, code === 0 ? '' : '退出码 ' + code);
  });
  child.on('error', err => {
    clearTimeout(task.timer);
    finishTask(task.id, false, err.message);
  });
}

function approveTask(taskId, ok, approvalId) {
  const task = state.tasks.get(taskId);
  if (!task || !task.pending) return;
  // 只清掉「本次被回应的那次审批」，同任务还有别的待决审批时保持 pending。
  const responded = approvalId || task.approvalId || null;
  task.pending = false;
  task.approvalId = null;
  broadcast({ kind: 'approval-cleared', taskId: task.id, approvalId: responded, at: Date.now() });
  if (task.viaDsh) {
    sendBridge({ kind: 'dsh-approve', taskId, approvalId: responded, ok });
  } else if (task.child) {
    try { task.child.stdin.write(ok ? 'y\n' : 'n\n'); } catch (_) {}
  } else {
    finishTask(taskId, ok, ok ? '' : '已拒绝');
  }
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 2e6) break;
  }
  try { return JSON.parse(raw || '{}'); } catch (_) { return {}; }
}

/**
 * 解析请求 URL。畸形 request-target（如 `//[`）会让 `new URL` 同步抛
 * TypeError——在 HTTP/upgrade 回调里这就是一次 uncaughtException，
 * 足以把整个进程打掉。所以统一走这个函数，失败返回 null。
 */
function parseUrl(raw) {
  try {
    return new URL(raw, 'http://localhost');
  } catch (_) {
    return null;
  }
}

// ── 配对限流：防止 PIN 被暴力枚举（6 位数字只有 100 万种）──
const PAIR_MAX_FAILURES = 5;
const PAIR_LOCK_MS = 60000;
const pairAttempts = { failures: 0, lockedUntil: 0 };

function pairLocked() {
  return Date.now() < pairAttempts.lockedUntil;
}

function notePairFailure() {
  pairAttempts.failures += 1;
  if (pairAttempts.failures >= PAIR_MAX_FAILURES) {
    pairAttempts.lockedUntil = Date.now() + PAIR_LOCK_MS;
    pairAttempts.failures = 0;
  }
}

const server = http.createServer(async (req, res) => {
  const url = parseUrl(req.url);
  if (!url) return json(res, 400, { error: '请求地址无效' });
  const p = url.pathname;

  if (req.method === 'OPTIONS') return json(res, 204, {});

  if ((p === '/' || p === '/index.html') && req.method === 'GET') {
    const html = await fsp.readFile(path.join(__dirname, '..', 'client', 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(html);
  }

  if (p === '/api/pair' && req.method === 'POST') {
    if (pairLocked()) return json(res, 429, { error: '配对失败次数过多，请 1 分钟后再试' });
    const body = await readBody(req);
    if (String(body.pin || '') !== PIN) {
      notePairFailure();
      return json(res, 401, { error: '配对码不正确' });
    }
    pairAttempts.failures = 0;
    return json(res, 200, { token: TOKEN, roots: ALLOW_ROOTS });
  }

  if ((p === '/screen.js' || p === '/audio.js') && req.method === 'GET') {
    const script = await fsp.readFile(path.join(__dirname, '..', 'client', p.slice(1)));
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(script);
  }

  if (!authOk(req, url)) return json(res, 401, { error: '未配对或令牌失效' });

  try {
    if (p === '/api/activity' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      const raw = url.searchParams.get('after');
      // after=-1 是客户端的「只看最新状态，不要历史事件」语义（首次连上时用）。
      // 其余情况按整数解析，非法值当作 0（从头补发）。
      const parsed = Number(raw);
      const summary = url.searchParams.get('summary') === '1';
      const after = raw === '-1'
        ? activityId
        : (Number.isSafeInteger(parsed) ? Math.max(0, Math.min(parsed, activityId)) : 0);
      if (url.searchParams.get('wait') === '1' && after === activityId) return waitForActivity(res, after, summary);
      return json(res, 200, activitySince(after, summary));
    }

    if (p === '/api/roots') return json(res, 200, { roots: ALLOW_ROOTS });

    // 文字 → mp3（腾讯云 TTS，与 QQ 同款音色）。手机语音气泡点击时调用。
    if (p === '/api/tts' && req.method === 'GET') {
      const text = String(url.searchParams.get('text') || '').slice(0, 8000);
      if (!text.trim()) return json(res, 400, { error: '文本为空' });
      try {
        const audio = await ttsSynthesize(text);
        if (!audio) return json(res, 400, { error: '无可朗读内容' });
        // 告诉前端「实际念了多少字」「全文多少字」，前端据此判断是否截断，
        // 并用音频真实时长（而不是估算）来显示秒数。
        const spoken = ttsPrepareText(text);
        res.writeHead(200, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': audio.length,
          // 不缓存：TTS 每次现合成，避免坏响应/过期音频被浏览器缓存后解码失败
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
          // 自定义头要允许前端读取
          'Access-Control-Expose-Headers': 'X-Spoken-Chars, X-Full-Chars',
          'X-Spoken-Chars': String(spoken.length),
          'X-Full-Chars': String(ttsPrepareText(text, Infinity).length),
        });
        return res.end(audio);
      } catch (err) {
        return json(res, 502, { error: String(err?.message || err).slice(0, 200) });
      }
    }

    if (p === '/api/config') {
      return json(res, 200, {
        frpHost: FRP_HOST, udpPort: UDP_PORT, stunPort: STUN_PORT,
        bitrateMbps: BITRATE_MBPS, fps: FPS, screenPrivacy: privacy.supported,
        videoTracks: true, videoSocket: true, backgroundActivity: true, systemAudio,
        // 屏幕逻辑尺寸与缩放：前端做放大镜、触控映射都要用
        screen: { width: bounds.w, height: bounds.h, scale: bounds.scale },
      });
    }

    /**
     * 鼠标附近的局部高清截图（放大镜用）。
     * 直接抓整屏再裁，保证放大后是真像素而不是把低清画面拉大。
     * 参数：x,y 是屏幕物理坐标；size 是裁剪边长（默认 320）。
     */
    if (p === '/api/zoom' && req.method === 'GET') {
      if (!monitor) return json(res, 503, { error: '没有检测到显示器' });
      const x = Number(url.searchParams.get('x'));
      const y = Number(url.searchParams.get('y'));
      const size = Math.max(80, Math.min(800, Number(url.searchParams.get('size')) || 320));
      if (!Number.isFinite(x) || !Number.isFinite(y)) return json(res, 400, { error: '坐标无效' });

      const img = await monitor.captureImage();
      // 裁剪框居中于目标点，并夹在屏幕范围内
      const half = size / 2;
      const cx = Math.round(Math.min(Math.max(x, half), img.width - half));
      const cy = Math.round(Math.min(Math.max(y, half), img.height - half));
      const jpeg = await img.toJpeg();
      // toJpeg 不接受区域参数，所以在 Node 侧用 sharp 之外的零依赖方案：
      // 直接返回整屏 JPEG + 裁剪参数，让前端用 canvas 裁。
      // 这样避免引入图像库依赖，也少一次解码。
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': jpeg.length,
        'Cache-Control': 'no-store',
        // 前端据此裁剪：[x, y, w, h, 源宽, 源高]
        'X-Zoom-Rect': [cx - half, cy - half, size, size, img.width, img.height].join(','),
        'Access-Control-Expose-Headers': 'X-Zoom-Rect',
      });
      return res.end(jpeg);
    }

    if (p === '/api/fs/list') {
      const abs = await safePath(url.searchParams.get('path'));
      return json(res, 200, { path: abs, items: await listDir(abs) });
    }

    if (p === '/api/fs/read') {
      const abs = await safePath(url.searchParams.get('path'));
      const st = await fsp.stat(abs);
      if (!st.isFile()) return json(res, 400, { error: '不是文件' });
      if (st.size > 500000) return json(res, 413, { error: '文件太大，超过 500 KB' });
      return json(res, 200, { path: abs, content: await fsp.readFile(abs, 'utf8') });
    }

    if (p === '/api/fs/search') {
      const root = await safePath(url.searchParams.get('root') || ALLOW_ROOTS[0]);
      const q = url.searchParams.get('q') || '';
      if (!q) return json(res, 200, { items: [], truncated: false });
      const limit = Math.min(Number(url.searchParams.get('limit') || 200), 500);
      return json(res, 200, await searchWithBudget(root, q, limit));
    }

    // 交付文件正文按需拉取（activity 里只留骨架，见 slimForActivity）
    if (p.startsWith('/api/files/')) {
      const id = Number(p.slice('/api/files/'.length));
      const entry = activityFiles.get(id);
      if (!entry) return json(res, 404, { error: '文件内容已过期' });
      return json(res, 200, { name: entry.name, mime: entry.mime, text: entry.text, base64: entry.base64 });
    }

    // 可用模型列表（经 dsh 桥实时拉取）
    if (p === '/api/models' && req.method === 'GET') {
      if (!bridgeReady()) return json(res, 503, { error: 'Agent 未连接，无法获取模型列表', providers: [], current: null });
      const data = await requestModels();
      if (!data) return json(res, 504, { error: '获取模型列表超时', providers: [], current: null });
      return json(res, 200, { providers: data.providers || [], current: data.current || null, error: data.error || '' });
    }

    // 切换模型
    if (p === '/api/model' && req.method === 'POST') {
      const body = await readBody(req);
      const provider = String(body.provider || '');
      const model = String(body.model || '');
      if (!provider || !model) return json(res, 400, { error: 'provider 和 model 不能为空' });
      if (!bridgeReady()) return json(res, 503, { error: 'Agent 未连接，无法切换模型' });
      requestSetModel(provider, model);
      return json(res, 200, { ok: true, provider, model });
    }

    if (p === '/api/tasks' && req.method === 'POST') {
      const body = await readBody(req);
      if (!String(body.prompt || '').trim()) return json(res, 400, { error: '指令为空' });
      const task = {
        id: crypto.randomUUID(),
        prompt: body.prompt,
        context: Array.isArray(body.context) ? await Promise.all(body.context.map(safePath)) : [],
        status: 'running',
        startedAt: Date.now(),
        child: null,
        pending: false,
        done: false
      };
      state.tasks.set(task.id, task);
      broadcast({ kind: 'task', task: { id: task.id, prompt: task.prompt, context: task.context } });
      startTask(task);
      return json(res, 200, { id: task.id });
    }

    if (p === '/api/tasks' && req.method === 'GET') {
      const list = [...state.tasks.values()].map(t => ({
        id: t.id, prompt: t.prompt, context: t.context, status: t.status, startedAt: t.startedAt
      }));
      return json(res, 200, { tasks: list });
    }

    if (p === '/api/screen-frame' && req.method === 'GET') {
      if (!monitor) return json(res, 503, { error: '没有检测到显示器' });
      const jpeg = await captureFrame();
      if (res.destroyed) return;
      res.writeHead(200, {
        'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length, 'Cache-Control': 'no-store'
      });
      return res.end(jpeg);
    }

    if (p === '/stream' && monitor) {
      res.writeHead(200, {
        'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      });
      state.streamClients += 1;
      let stopped = false;
      req.on('close', () => { stopped = true; state.streamClients -= 1; });
      const loop = async () => {
        if (stopped) return;
        try {
          const jpeg = await captureFrame();
          if (stopped) return;
          res.write('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + jpeg.length + '\r\n\r\n');
          res.write(jpeg);
          res.write('\r\n');
        } catch (err) {
          emitLog('system', '截图失败: ' + err.message);
        }
        setTimeout(loop, CAPTURE_MS);
      };
      loop();
      return;
    }
  } catch (err) {
    return json(res, err.status || 500, { error: err.message });
  }

  return json(res, 404, { error: '未知接口' });
});

wss = new WebSocketServer({ noServer: true });
const videoWss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
const audioWss = new WebSocketServer({ noServer: true, maxPayload: 128, perMessageDeflate: false });
const wsHeartbeat = setInterval(() => {
  if (state.media?.renewal && Date.now() - state.media.renewal > 8500) stopMedia(state.media.ws);
  for (const ws of [...wss.clients, ...videoWss.clients, ...audioWss.clients]) {
    if (!ws.alive || (ws.mediaRenewalAt && Date.now() - ws.mediaRenewalAt > 8500)) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 5000);
wss.on('close', () => clearInterval(wsHeartbeat));

function stopMedia(ws, id) {
  if (state.media?.ws !== ws || (id != null && state.media.id !== id)) return;
  const { session } = state.media;
  state.media = null;
  session.stop();
}
server.on('upgrade', (req, socket, head) => {
  // upgrade 回调里的任何同步抛错都会变成 uncaughtException 打崩进程，
  // 而这里在鉴权之前就要解析 URL —— 所以必须先兜住。
  socket.on('error', () => { try { socket.destroy(); } catch (_) {} });
  const url = parseUrl(req.url);
  if (!url) {
    try {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
    } catch (_) {}
    return;
  }
  const routes = { '/ws': wss, '/ws-video': videoWss, '/ws-audio': audioWss };
  const target = routes[url.pathname];
  if (!target) {
    try {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
    } catch (_) {}
    return;
  }
  // dsh 插件用独立桥接凭据（BRIDGE_TOKEN），不走手机配对 token
  const isBridge = url.searchParams.get('role') === 'dsh-bridge';
  const ok = isBridge
    ? Boolean(BRIDGE_TOKEN) && tokenOf(req, url) === BRIDGE_TOKEN
    : authOk(req, url);
  if (!ok) {
    try {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
    } catch (_) {}
    return;
  }
  try {
    target.handleUpgrade(req, socket, head, ws => target.emit('connection', ws, url));
  } catch (_) {
    try { socket.destroy(); } catch (__) {}
  }
});

let audioViewer;
audioWss.on('connection', (ws, url) => {
  if (audioViewer) audioViewer.close(4001, 'Another audio viewer');
  audioViewer = ws;
  ws.on('error', () => ws.terminate());
  ws.alive = true;
  ws.mediaRenewalAt = Date.now();
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', value => { if (String(value) === 'renew') ws.mediaRenewalAt = Date.now(); });
  ws.on('close', () => { if (audioViewer === ws) audioViewer = null; });
  startAudio(ws, url.searchParams.get('codec'));
});

let videoViewer;
videoWss.on('connection', (ws, url) => {
  if (!monitor) { ws.close(1011, 'No display'); return; }
  const viewer = url.searchParams.get('viewer');
  const revision = Number(url.searchParams.get('rev'));
  if (viewer && videoViewer?.viewer === viewer && Number.isSafeInteger(revision) && revision <= videoViewer.revision) {
    ws.close(4001, 'Superseded video');
    return;
  }
  videoViewer?.ws.terminate();
  videoViewer = { ws, viewer, revision };
  ws.alive = true;
  ws.mediaRenewalAt = Date.now();
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', value => { if (String(value) === 'renew') ws.mediaRenewalAt = Date.now(); });
  ws.on('error', () => ws.terminate());
  const settings = videoSettings(monitor, url.searchParams.get('profile'), FPS, BITRATE_MBPS, true);
  const session = new MediaSession({
    ...settings, monitor, socket: ws, fastCapture,
    onFailure: () => ws.close(1011, 'Video unavailable'),
    // 把实测采集帧率告诉手机：用户能看到真实 fps，而不是只知道「目标 120」
    onStats: st => send(ws, { kind: 'video-stats', ...st }),
    onLog: text => console.warn(text)
  });
  ws.on('close', () => {
    if (videoViewer?.ws === ws) videoViewer = null;
    session.stop();
  });
  session.start().catch(() => ws.close(1011, 'Encoder unavailable'));
});

wss.on('connection', (ws, url) => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => ws.terminate());

  // dsh 插件专用角色：作为任务执行器接入，不接收手机端消息
  const role = url?.searchParams?.get('role');
  if (role === 'dsh-bridge') {
    if (state.bridge && state.bridge !== ws) {
      try { state.bridge.close(4001, 'Superseded bridge'); } catch (_) {}
    }
    state.bridge = ws;
    console.log('dsh 桥接已连接');
    send(ws, { kind: 'bridge-ready', at: Date.now() });
    ws.on('close', () => {
      if (state.bridge === ws) { state.bridge = null; console.log('dsh 桥接已断开'); }
    });
    ws.on('message', raw => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
      bridgeMessage(msg);
    });
    return;
  }

  ws.on('close', () => {
    input.cancel(ws);
    privacy.release(ws);
    stopMedia(ws);
  });
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;
    (async () => {
      try {
        if (msg.kind === 'task') {
          // WS 上直接就是结构化消息，不必再伪造一个 asyncIterator 走 readBody
          const body = msg;
          if (!String(body.prompt || '').trim()) return;
          const task = {
            id: crypto.randomUUID(), prompt: body.prompt,
            context: Array.isArray(body.context) ? await Promise.all(body.context.map(safePath)) : [],
            status: 'running',
            startedAt: Date.now(), child: null, pending: false, done: false
          };
          state.tasks.set(task.id, task);
          broadcast({ kind: 'task', task: { id: task.id, prompt: task.prompt, context: task.context } });
          startTask(task);
        } else if (msg.kind === 'approve') {
          let id = msg.taskId;
          if (!id) {
            for (const [key, t] of state.tasks) if (t.pending) { id = key; break; }
          }
          approveTask(id, msg.ok !== false, msg.approvalId);
        } else if (msg.kind === 'task-sync') {
          send(ws, { kind: 'task-events', ...activitySince(Number(msg.after) || 0) });
        } else if (msg.kind === 'rtc-offer-request') {
          if (!monitor) { send(ws, { kind: 'rtc-error', id: msg.id }); return; }
          if (state.media) stopMedia(state.media.ws);
          const id = msg.id;
          const session = new MediaSession({
            ...videoSettings(monitor, msg.profile, FPS, BITRATE_MBPS),
            frpHost: FRP_HOST, udpPort: UDP_PORT, monitor,
            track: msg.track === true, fastCapture,
            onStats: st => send(ws, { kind: 'video-stats', ...st }),
            onLog: text => console.warn(text),
            onFailure: () => {
              if (state.media?.session !== session) return;
              send(ws, { kind: 'rtc-error', id });
              stopMedia(ws, id);
            }
          });
          state.media = { session, ws, id, renewal: msg.track === true ? Date.now() : 0 };
          try {
            await session.start();
            if (state.media?.session !== session) return;
            const sdp = await session.offer();
            if (state.media?.session === session) send(ws, { kind: 'rtc-offer', id, sdp });
          } catch (error) {
            if (state.media?.session !== session) return;
            console.warn('WebRTC 协商失败:', error.message);
            send(ws, { kind: 'rtc-error', id });
            stopMedia(ws, id);
          }
        } else if (msg.kind === 'cursor-request') {
          ws.cursorWanted = msg.active !== false;
          if (ws.cursorWanted) sendCursor();
          else {
            privacy.release(ws);
            stopMedia(ws);
          }
        } else if (msg.kind === 'video-renew') {
          if (state.media?.ws === ws && state.media.id === msg.id && state.media.renewal) {
            state.media.renewal = Date.now();
          }
        } else if (msg.kind === 'screen-privacy') {
          if (msg.active === false) privacy.disable(ws);
          else if (ws.cursorWanted && msg.active === true) void privacy.enable(ws);
        } else if (msg.kind === 'screen-privacy-renew' && ws.cursorWanted) {
          privacy.renew(ws);
        } else if (msg.kind === 'rtc-answer') {
          if (state.media?.ws === ws && state.media.id === msg.id) {
            await state.media.session.accept(msg.sdp);
          }
        } else if (msg.kind === 'rtc-stop') {
          stopMedia(ws, msg.id);
        } else if (msg.kind === 'input') {
          input.submit(ws, msg);
        }
      } catch (err) {
        broadcast({ kind: 'log', taskId: msg.taskId || 'system', text: '错误: ' + err.message, at: Date.now() });
      }
    })();
  });
});

// 最后一道防线：任何漏网的同步异常都不应该让整个遥控台静默下线。
// 记录后继续服务；真正的致命错误（端口占用等）会在 listen 回调前就暴露。
process.on('uncaughtException', error => {
  console.error('[未捕获异常] ' + (error?.stack || error));
});
process.on('unhandledRejection', reason => {
  console.error('[未处理的 Promise 拒绝] ' + (reason?.stack || reason));
});

server.listen(PORT, '0.0.0.0', () => {
  state.stun = startStunResponder(STUN_PORT);
  console.log('Agent 遥控台已启动');
  console.log('  配对码: ' + PIN);
  console.log('  授权目录: ' + ALLOW_ROOTS.join(' ; '));
  console.log('  监听: http://0.0.0.0:' + PORT);
  console.log('  WebRTC UDP 端口: ' + UDP_PORT + (FRP_HOST ? '（对外通告 ' + FRP_HOST + '）' : '（本机直连）'));
  console.log('  STUN 端口: ' + STUN_PORT);
  console.log('  Agent 适配器: ' + (AGENT_CMD || '演示模式（未设置 AGENT_CMD）'));
  console.log('  dsh 桥接凭据: ' + (BRIDGE_TOKEN ? '已配置' : '未配置（插件无法接入）'));
});
