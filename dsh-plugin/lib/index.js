/**
 * im-remotepc — 把 remote-pc-p0 手机客户端接到 dsh Agent 的桥接插件。
 *
 * 责任分工（仿照 QQ + QQbot）：
 *   手机 APK      = QQ        （输入 / 展示，不感知 dsh）
 *   本插件        = QQbot     （跑在 dsh 宿主里，把任务转给 Agent，把事件回传）
 *   agent/index.js= 传输桥    （手机 WS ←→ 本插件 WS）
 *
 * 模型来源（关键，仿照 im-qqbot 的 ModelResolver）：
 *   插件不要求用户配 DeepSeek API。dsh 宿主持有模型登录态与默认选择，
 *   这里按「宿主 agentDefaultModel → settings.yaml → 内置兜底」解析，
 *   与 QQ 里直接下命令就能跑是同一套机制。
 *
 * 插件启动后作为 WS 客户端连接 agent/index.js 的 /ws?role=dsh-bridge，
 * 收到 dsh-task → ctx.agents.create/resume + agent.followup；
 * 监听 session/event / approval/request，把 assistant/tool/审批/交付文件转成桥协议回传。
 */

import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { resolve, basename, extname } from 'node:path';
import { homedir } from 'node:os';
import Schema from '@deepseek-ai/schemastery';

export const name = 'im-remotepc';

/** 宿主服务依赖。agents 是硬依赖；agentDefaultModel 走可选探测。 */
export const inject = ['agents'];

/** 配置 Schema（cordis 要求 Schema 对象，普通对象会报 validate undefined） */
export const Config = Schema.object({
  bridgeUrl: Schema.string().default('ws://127.0.0.1:8787/ws').description('agent/index.js 的 WS 地址'),
  token: Schema.string().default('').description('桥接凭据 BRIDGE_TOKEN'),
  cwd: Schema.string().default('').description('Agent 工作目录'),
  sessionIdleTimeout: Schema.number().default(1800000).description('会话闲置超时(ms)'),
  showToolResults: Schema.boolean().default(true).description('展示工具结果'),
  deliverFiles: Schema.boolean().default(true).description('把 Agent 生成的文件回传手机'),
  maxFileKB: Schema.number().default(1024).description('单文件回传上限(KB)，超过只回传路径'),
});

const SESSION_KEY = 'remotepc:phone';

/** 文本类扩展名：直接以 utf8 回传，手机端可做 Markdown/JSON 渲染 */
const TEXT_EXT = new Set(['.md', '.markdown', '.json', '.jsonl', '.txt', '.csv', '.yaml', '.yml', '.tsv', '.log', '.js', '.ts', '.py', '.html', '.css', '.xml']);

/**
 * 解析宿主默认模型路由。
 *
 * 不要求用户配置：优先读 dsh 宿主的 agentDefaultModel 服务，
 * 再读配置里的 agent-default-model 块，最后才用内置兜底。
 *
 * 注意：必须在「每次执行任务时」重新读，不能在构造时缓存一次 ——
 * 用户在 dsh 设置里换模型后，缓存值会让插件继续用已经不可用的旧模型
 * （真实踩过：宿主已切到 deepseek-v4.1-flash-sg，插件仍发 deepseek-v4.1-flash，一路 429）。
 */
function resolveDefaultRoute(ctx, logger, override) {
  // 0) 用户在手机端显式选定的模型优先级最高
  if (override?.provider && override?.model) {
    return { ...override };
  }

  // 1) 宿主全局默认模型（dsh 登录/配置好之后就在这里）
  try {
    const svc = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined;
    if (svc && typeof svc.currentSelection === 'function') {
      const sel = svc.currentSelection();
      if (sel?.provider && sel?.model) {
        return { provider: sel.provider, model: sel.model, ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}) };
      }
    }
  } catch (_) { /* 宿主未注入该服务，走下一级 */ }

  // 2) profile 的 cordis.patch.yml 里 agent-default-model 块（比 settings.yaml 更准确）
  try {
    const p = resolve(homedir(), '.dsh', 'profiles', 'web', 'cordis.patch.yml');
    if (existsSync(p)) {
      const hit = parseAgentDefaultModel(readFileSync(p, 'utf8'));
      if (hit) return hit;
    }
  } catch (_) { /* 继续 */ }

  // 3) settings.yaml（老格式，保留兼容）
  try {
    const p = resolve(homedir(), '.dsh', 'settings.yaml');
    if (existsSync(p)) {
      const hit = parseAgentDefaultModel(readFileSync(p, 'utf8'));
      if (hit) return hit;
    }
  } catch (_) { /* 读不到就兜底 */ }

  // 4) 兜底：只在完全没有配置时用，且不再写死过时的模型 id
  logger?.warn?.('[im-remotepc] 未读到宿主默认模型，回落 deepseek-official/deepseek-v4-flash');
  return { provider: 'deepseek-official', model: 'deepseek-v4-flash' };
}

/** 从 YAML 文本里抽 agent-default-model 的 provider/model。 */
function parseAgentDefaultModel(text) {
  const block = text.match(/agent-default-model\s*:\s*\n((?:[ \t]+.*\n?)*)/);
  if (block) {
    const provider = block[1].match(/provider\s*:\s*['"]?([^\s'"#]+)/)?.[1];
    const model = block[1].match(/model\s*:\s*['"]?([^\s'"#]+)/)?.[1];
    if (provider && model) {
      const effort = block[1].match(/reasoningEffort\s*:\s*['"]?([^\s'"#]+)/)?.[1];
      return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
    }
  }
  return undefined;
}

/**
 * 工具名 → 人话动作。用户看不懂 `read_file`/`execute` 这类标识符，
 * 但「读取文件」「执行命令」一眼就懂。
 */
const TOOL_LABELS = {
  // 通用/编码类
  read: '读取文件', read_file: '读取文件', write: '写入文件', write_file: '写入文件',
  edit: '修改文件', edit_file: '修改文件', apply_patch: '修改文件', multi_edit: '批量修改',
  execute: '执行命令', bash: '执行命令', shell: '执行命令', run_command: '执行命令',
  glob: '查找文件', grep: '搜索内容', search: '搜索内容', web_search: '联网搜索',
  web_fetch: '读取网页', list_dir: '查看目录', ls: '查看目录',
  spawn_subagent: '启动子任务', task: '启动子任务', workflow: '运行工作流',
  ask_user_question: '向你提问', todo_write: '更新任务清单',
  present: '交付文件', present_files: '交付文件',
  // 本项目会话里常见的 dsh 内置工具（实际看到过的名字）
  log_grep: '查看日志', LogGrep: '查看日志',
  log_stats: '统计日志', parse_log: '解析日志', detect_format: '识别格式',
  ApiRunner: '调用接口', api_call: '调用接口',
  doublecheck_report: '汇总验证报告', doublecheck_spec: '记录工作规格',
  work_task: '更新工作记录', work_memory: '记忆偏好',
  skill: '加载技能', Skill: '加载技能',
  Read: '读取文件', Write: '写入文件', Edit: '修改文件',
  Grep: '搜索内容', Glob: '查找文件', Bash: '执行命令',
  Task: '启动子任务', WebSearch: '联网搜索', WebFetch: '读取网页',
};

/**
 * 映射表没命中时的兜底：把 camelCase / snake_case 拆成人能读的词。
 * 不做"翻译"，但至少不是一坨 `log_grep`。
 */
function humanizeToolName(name) {
  const raw = String(name || '').trim();
  if (!raw) return '执行中';
  const words = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .split(' ')
    .filter(Boolean);
  if (!words.length) return raw;
  return words.join(' ');
}

/** 从工具参数里挑出最能说明「在干嘛」的一两个字段，不要整段 JSON。 */
function summarizeArgs(raw, toolName) {
  if (!raw) return '';
  let args;
  try { args = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return String(raw).slice(0, 80); }
  if (!args || typeof args !== 'object') return '';
  const pick = name => args[name];
  const target =
    pick('path') || pick('file_path') || pick('filePath') || pick('filename') ||
    pick('pattern') || pick('query') || pick('url') ||
    pick('command') || pick('cmd') || pick('description');
  if (target == null) {
    // 没有明显主参数就看第一个字符串字段
    const firstString = Object.values(args).find(v => typeof v === 'string' && v.trim());
    return firstString ? String(firstString).slice(0, 90) : '';
  }
  const text = String(target).replace(/\s+/g, ' ').trim();
  return text.length > 90 ? text.slice(0, 87) + '…' : text;
}

/**
 * 把 dsh 的 session/event 载荷转成桥消息；返回数组（一条事件可拆多条）。
 *
 * 设计取舍（按 ui-design-judgment 的「AI 工作台要白盒可介入」）：
 * 用户要看见「Agent 正在干什么」，但**不要原始日志刷屏**。
 * 所以这里输出的是结构化的步骤事件（动作名 + 关键参数 + 状态），
 * 而不是把工具输出原样打上去。
 */
function translateEvent(raw, config) {
  const type = raw?.type;
  const data = raw?.data || {};
  const out = [];
  if (type === 'assistant/message') {
    const msg = data.message;
    const parts = [];
    if (msg && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        // 只回传正文文本；思考过程另外走 reasoning 事件，不当正文。
        if (block?.type === 'text' && block.text) parts.push(block.text);
      }
    }
    const text = parts.join('\n').trim();
    if (text) out.push({ kind: 'dsh-log', role: 'answer', text, final: true });
  } else if (type === 'tool/call') {
    const name = String(data.name || data.toolName || 'tool');
    out.push({
      kind: 'dsh-step',
      step: 'start',
      callId: data.callId ? String(data.callId) : '',
      tool: name,
      label: TOOL_LABELS[name] || humanizeToolName(name),
      detail: summarizeArgs(data.arguments, name),
      at: Date.now(),
    });
  } else if (type === 'tool/result') {
    // 字段路径注意：tool/result 的载荷是 { message }，callId 在 message.toolCallId，
    // 不是顶层 callId。（踩过：取 data.callId 永远是 undefined，
    // 结果就是每个步骤结束时都匹配不上，前端一直显示「进行中」。）
    const message = data.message || {};
    const callId = String(message.toolCallId || data.callId || '');
    const failed = message.isError === true || data.isError === true || data.error != null;
    let errorText = '';
    if (failed) {
      const raw = data.error?.message || data.error
        || (Array.isArray(message.content)
          ? message.content.filter(b => typeof b?.text === 'string').map(b => b.text).join(' ')
          : '');
      errorText = String(raw || '').replace(/\s+/g, ' ').slice(0, 200);
    }
    out.push({
      kind: 'dsh-step',
      step: 'end',
      callId,
      ok: !failed,
      // 失败时把原因带给手机，用户才能判断卡在哪
      error: errorText,
      at: Date.now(),
    });
  } else if (type === 'turn/start') {
    out.push({ kind: 'dsh-step', step: 'turn-start', at: Date.now() });
  } else if (type === 'turn/end') {
    const reason = data.reason || {};
    if (reason.kind === 'error') {
      const detail = reason.error || reason.failure || {};
      out.push({ kind: 'dsh-done', ok: false, text: String(detail.message || reason.message || '执行失败').slice(0, 300) });
    } else {
      // 保留 done 事件（客户端要靠它结束任务/清审批），但 text 留空：
      // 手机端不再显示"✓ 完成 · 完成"这种无意义气泡。
      out.push({ kind: 'dsh-done', ok: true, text: '' });
    }
  }
  return out;
}

class RemotePCBridge {
  constructor(ctx, config, logger) {
    this.ctx = ctx;
    this.config = config;
    this.logger = logger || console;
    this.agents = ctx.get('agents');
    this.ws = null;
    this.records = new Map();       // sessionKey -> { sessionId, agent, handle }
    this.activeTaskByAgent = new Map(); // agentId -> taskId
    this.pendingApprovals = new Map();  // taskId -> { resolve, req }
    this.taskTimers = new Map();        // taskId -> 超时兜底 timer
    this.reconnectTimer = null;
    this.stopped = false;
    // 工作目录优先级：显式配置 → 宿主进程 cwd → 用户主目录。
    // 原来直接回退到 homedir()，Agent 会在用户主目录跑，
    // deliverFile 的 resolve(this.cwd, file.path) 就会解析到错误位置。
    this.cwd = resolve(config.cwd || process.cwd() || homedir());
    // 用户在手机端选定的模型（覆盖宿主默认）。null 表示跟随宿主。
    this.modelOverride = null;
    // 构造时只打印一次当前解析结果，供日志排查；真正执行任务时会重新解析。
    const initial = resolveDefaultRoute(ctx, this.logger);
    this.log('info', '默认模型（启动时快照）: ' + initial.provider + '/' + initial.model);
  }

  /** 当前生效的模型路由：手机端选择的优先，否则实时读宿主配置。 */
  currentRoute() {
    return resolveDefaultRoute(this.ctx, this.logger, this.modelOverride);
  }

  log(level, msg) {
    const fn = this.logger[level] || this.logger.info || (() => {});
    try { fn('[im-remotepc] ' + msg); } catch (_) {}
  }

  start() {
    this.installApprovalChannel();
    this.installSessionEvents();
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.ws) { try { this.ws.close(); } catch (_) {} }
    for (const r of this.records.values()) {
      try { r.agent?.cancel?.({ kind: 'user' }); } catch (_) {}
      Promise.resolve(r.handle?.dispose?.()).catch(() => {});
    }
    this.records.clear();
  }

  /** 安装审批瀑布：dsh 请求审批 → 回传手机 → 等手机点按钮 */
  installApprovalChannel() {
    const self = this;
    this.ctx.on('approval/request', (req, next) => {
      const agent = req?.agent;
      const taskId = agent?.id ? self.activeTaskByAgent.get(agent.id) : undefined;
      if (!taskId) return next();
      return self.parkApproval(taskId, req);
    }, { global: true, prepend: true });
    this.log('info', '审批通道已安装');
  }

  parkApproval(taskId, req) {
    const self = this;
    let command = '';
    try {
      const events = req.agent?.session?.snapshotEvents?.() || [];
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i];
        if (e?.type === 'tool/call' && String(e.data?.callId) === String(req.callId)) {
          const raw = e.data.arguments || '';
          try { const p = JSON.parse(raw); command = String(p.command || raw); } catch (_) { command = String(raw); }
          command = command.slice(0, 400);
          break;
        }
      }
    } catch (_) {}
    const text = 'Agent 请求执行操作，是否允许？' + (command ? '\n\n' + command : '');
    // 把 callId 一起下发，手机端回传时能精确对应到某一次审批。
    const approvalId = req.callId != null ? String(req.callId) : randomUUID();
    this.send({ kind: 'dsh-approval', taskId, text, approvalId });
    return new Promise(resolve => {
      // 一个 turn 内可能连续请求多次审批：必须按 approvalId 分别登记，
      // 否则后一次会把前一次的 entry 覆盖掉，前一个 Promise 永不 resolve。
      const settle = decision => {
        const current = self.pendingApprovals.get(taskId);
        if (current && current.get(approvalId)) current.delete(approvalId);
        if (current && current.size === 0) self.pendingApprovals.delete(taskId);
        resolve(decision);
      };
      const entry = { req, settle, approvalId };
      if (req.signal) {
        if (req.signal.aborted) { settle('cancelled'); return; }
        entry.onAbort = () => settle('cancelled');
        req.signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      if (!this.pendingApprovals.has(taskId)) this.pendingApprovals.set(taskId, new Map());
      this.pendingApprovals.get(taskId).set(approvalId, entry);
    });
  }

  /** 监听 dsh 会话事件 → 回传手机
   *  关键：宿主签名是 (session, event) 两个参数（对齐 QQBot 的 routeSessionEvent）。
   *  第一个是 session 对象（header.id = sessionId），第二个才是 {type, data} 事件。 */
  installSessionEvents() {
    this.ctx.on('session/event', (session, event) => {
      const sessionId = session?.header?.id || session?.id || session?.sessionId;
      const taskId = this.taskIdBySession(sessionId);
      // 事件在第二个参数；兼容个别宿主把 {type,data} 塞进第一个参数的旧形态
      const ev = (event && typeof event === 'object' && 'type' in event) ? event
        : (session && typeof session === 'object' && 'type' in session) ? session : null;
      if (!ev || !taskId) return;

      // 交付文件（present 声明）：读取内容回传手机渲染/下载
      if (ev.type === 'deliverables/presented') {
        const files = Array.isArray(ev.data?.files) ? ev.data.files : [];
        for (const file of files) {
          if (file?.path) this.deliverFile(taskId, file);
        }
        return;
      }

      const msgs = translateEvent(ev, this.config);
      for (const m of msgs) {
        if (m.kind === 'dsh-done') this.finishTaskFromTurn(taskId, m.ok, m.text);
        else this.send({ ...m, taskId });
      }
    });
    // 实时流式（可选）：增量 log 走 delta 标记，聚合显示由客户端决定
    try {
      this.ctx.on('agent/assistant-stream', payload => {
        const agentId = payload?.agent?.id;
        const taskId = agentId ? this.activeTaskByAgent.get(agentId) : undefined;
        if (!taskId) return;
        const frame = payload.frame;
        if (frame?.type === 'text-delta' && frame.text) {
          this.send({ kind: 'dsh-log', taskId, text: frame.text, delta: true });
        }
      }, { global: true });
    } catch (_) {
      this.log('warn', '宿主不支持 agent/assistant-stream，回退仅用 session/event');
    }
  }

  /** 把一个交付文件读成可回传的载荷（仿照 QQBot 的 deliverables，但走桥协议） */
  async deliverFile(taskId, file) {
    if (this.config.deliverFiles === false) return;
    const absPath = resolve(this.cwd, file.path);
    const name = basename(absPath);
    const ext = extname(absPath).toLowerCase();
    const limit = Math.max(1, Number(this.config.maxFileKB) || 1024) * 1024;
    try {
      const st = await stat(absPath);
      if (!st.isFile()) return;
      if (st.size > limit) {
        // 超过上限只回传路径，手机端可走文件模块自己打开
        this.send({ kind: 'dsh-file', taskId, name, path: absPath, size: st.size, tooLarge: true });
        return;
      }
      const buf = await readFile(absPath);
      if (TEXT_EXT.has(ext)) {
        this.send({ kind: 'dsh-file', taskId, name, path: absPath, size: st.size, text: buf.toString('utf8'), ext, mime: this.mimeOf(ext) });
      } else {
        this.send({ kind: 'dsh-file', taskId, name, path: absPath, size: st.size, base64: buf.toString('base64'), ext, mime: this.mimeOf(ext) });
      }
    } catch (err) {
      this.send({ kind: 'dsh-file', taskId, name, path: absPath, error: String(err?.message || err).slice(0, 200) });
    }
  }

  mimeOf(ext) {
    if (ext === '.json' || ext === '.jsonl') return 'application/json';
    if (ext === '.md' || ext === '.markdown') return 'text/markdown';
    if (ext === '.csv') return 'text/csv';
    if (ext === '.html') return 'text/html';
    return 'application/octet-stream';
  }

  /** 释放一个会话记录（句柄 + agent 引用 + 相关映射），用于空闲回收或换模型重建。 */
  async disposeRecord(key) {
    const rec = this.records.get(key);
    if (!rec) return;
    this.records.delete(key);
    try { rec.agent?.cancel?.({ kind: 'user' }); } catch (_) {}
    try { await rec.handle?.dispose?.(); } catch (_) {}
    if (rec.agent?.id) this.activeTaskByAgent.delete(rec.agent.id);
    for (const [id, timer] of this.taskTimers) {
      if (rec.activeTaskId === id) { clearTimeout(timer); this.taskTimers.delete(id); }
    }
    this.log('info', '已释放会话 ' + rec.sessionId);
  }

  taskIdBySession(sessionId) {
    for (const [key, rec] of this.records) {
      if (rec.sessionId === sessionId) return rec.activeTaskId;
    }
    return undefined;
  }

  /** turn/end 到达时结束任务：发 done、撤兜底、清会话的活动任务标记，并放行下一条排队任务。 */
  finishTaskFromTurn(taskId, ok, text) {
    this.send({ kind: 'dsh-done', taskId, ok, text });
    const timer = this.taskTimers?.get(taskId);
    if (timer) { clearTimeout(timer); this.taskTimers.delete(taskId); }

    // 不清 activeTaskId 的后果：空闲回收永远跳过该会话；后续事件还会被路由到
    // 这个已完成的任务上，导致回复串台。所以这里必须显式收尾。
    for (const rec of this.records.values()) {
      if (rec.activeTaskId !== taskId) continue;
      rec.activeTaskId = null;
      rec.lastActivity = Date.now();
      if (rec.agent?.id) this.activeTaskByAgent.delete(rec.agent.id);
      // 放行排队中的下一条任务
      this.drainQueue(rec);
    }
  }

  /** 任务串行化：一台手机同时只跑一个任务，其余排队。 */
  drainQueue(rec) {
    if (!rec || rec.activeTaskId) return;
    const next = rec.queue?.shift();
    if (!next) return;
    this.runTask(rec, next);
  }

  connect() {
    if (this.stopped) return;
    const url = new URL(this.config.bridgeUrl);
    url.searchParams.set('role', 'dsh-bridge');
    if (this.config.token) url.searchParams.set('token', this.config.token);
    let ws;
    try { ws = new WebSocket(url.toString()); }
    catch (err) { this.log('error', '连接地址无效: ' + err.message); this.scheduleReconnect(); return; }
    this.ws = ws;

    const handshakeTimer = setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        this.log('warn', '连接超时，重连中');
        try { ws.close(); } catch (_) {}
      }
    }, 5000);

    ws.addEventListener('open', () => {
      clearTimeout(handshakeTimer);
      this.log('info', '已连接 agent 桥 ' + url.host);
    });
    ws.addEventListener('message', ev => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      this.onBridgeMessage(msg).catch(err => {
        this.log('error', '处理消息失败: ' + (err?.message || String(err)));
      });
    });
    ws.addEventListener('error', () => { /* close 事件统一处理 */ });
    ws.addEventListener('close', ev => {
      clearTimeout(handshakeTimer);
      if (this.ws === ws) this.ws = null;
      if (this.stopped) return;
      this.log('warn', '桥连接断开(' + ev.code + ')，重连中');
      this.scheduleReconnect();
    });
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 2000);
  }

  send(msg) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  async onBridgeMessage(msg) {
    if (msg.kind === 'bridge-ready') {
      this.send({ kind: 'dsh-hello', at: Date.now() });
      return;
    }
    if (msg.kind === 'dsh-approve') {
      this.resolveApproval(msg.taskId, msg.ok !== false, msg.approvalId);
      return;
    }
    if (msg.kind === 'dsh-models') {
      await this.replyModels(msg.requestId);
      return;
    }
    if (msg.kind === 'dsh-set-model') {
      await this.setModel(msg.requestId, msg.provider, msg.model);
      return;
    }
    if (msg.kind !== 'dsh-task') return;
    const taskId = msg.taskId;
    if (!taskId) return;
    const prompt = String(msg.prompt || '').trim();
    if (!prompt) { this.send({ kind: 'dsh-done', taskId, ok: false, text: '任务内容为空' }); return; }

    // 任务串行化：一个会话同时只跑一个任务。并发跑会让 activeTaskId 互相覆盖，
    // 前一条任务的 turn/end 被算到后一条头上（真实会串台）。
    let rec;
    try {
      rec = await this.getOrCreate();
    } catch (err) {
      this.send({ kind: 'dsh-done', taskId, ok: false, text: String(err?.message || err).slice(0, 300) });
      return;
    }
    if (!rec.queue) rec.queue = [];
    if (rec.activeTaskId) {
      rec.queue.push({ taskId, prompt, context: msg.context });
      return;
    }
    await this.runTask(rec, { taskId, prompt, context: msg.context });
  }

  /** 真正执行一条任务（调用方已保证 rec 上没有其它活动任务）。 */
  async runTask(rec, task) {
    const { taskId, prompt } = task;
    rec.activeTaskId = taskId;
    rec.lastActivity = Date.now();
    this.activeTaskByAgent.set(rec.agent.id, taskId);

    // 不向手机发"dsh 已接手"这类过程提示：手机端只展示真实回复与结果
    try {
      // 上下文文件作为附加文本
      let full = prompt;
      const ctxFiles = Array.isArray(task.context) ? task.context : [];
      if (ctxFiles.length) {
        full += '\n\n上下文文件（本机路径）:\n' + ctxFiles.map(p => '- ' + p).join('\n');
      }

      // 明确当前对话通道：手机遥控台，不是 QQ。否则 Agent 会调用 qqbot_tts
      // 之类工具把消息发到 QQ，手机端反而收不到（真实踩过的坑）。
      const channelNote = '\n\n---\n【当前对话通道：手机 Agent 遥控台】\n' +
        '你正在通过一台手机上的「Agent 遥控台」App 与用户对话，不是 QQ、不是微信、不是任何 IM 群聊。\n' +
        '你的所有回复会被直接回传到那台手机上显示，手机端支持 Markdown / JSON 渲染，也能点喇叭把文字朗读成语音。\n' +
        '因此：\n' +
        '1. 不要把回复发到 QQ 或任何外部 IM——不要调用 qqbot_tts、发消息、发语音这类工具，用户手机上收不到，只会看到一条工具报错。\n' +
        '2. 如果用户要你「用语音说一句 / 发语音」，你只需把要说的话作为普通文字回复出来，手机端会自动把它朗读出来。\n' +
        '3. 需要给用户文件时，用文件交付（present/deliverables）声明，文件卡片会回传到手机。\n' +
        '4. 用简洁的 Markdown 组织回复即可。\n---';
      full = full + channelNote;

      const message = this.makeUserMessage(full);
      // 超时兜底：turn/end 事件正常会结束任务；若宿主未发事件，20 分钟后兜底，避免悬挂。
      // 不能用 whenIdle() 返回作为完成信号——审批可能发生在 turn 末尾，过早 done 会丢审批。
      const guard = setTimeout(() => {
        if (this.taskTimers.get(taskId) === guard) {
          this.taskTimers.delete(taskId);
          this.finishTaskFromTurn(taskId, true, '');
        }
      }, 20 * 60 * 1000);
      if (guard.unref) guard.unref();
      this.taskTimers.set(taskId, guard);

      rec.agent.followup(message);
      await rec.agent.whenIdle();
    } catch (err) {
      this.send({ kind: 'dsh-done', taskId, ok: false, text: String(err?.message || err).slice(0, 300) });
      const timer = this.taskTimers.get(taskId);
      if (timer) { clearTimeout(timer); this.taskTimers.delete(taskId); }
      rec.activeTaskId = null;
      if (rec.agent?.id) this.activeTaskByAgent.delete(rec.agent.id);
      this.drainQueue(rec);
    }
  }

  /**
   * 回答手机的「有哪些模型可选」：遍历 llm 服务注册的 provider，
   * 逐个 listModels()。某个 provider 拉取失败不影响其它 provider。
   */
  async replyModels(requestId) {
    const llm = typeof this.ctx.get === 'function' ? this.ctx.get('llm') : undefined;
    const current = this.currentRoute();
    if (!llm || typeof llm.listProviders !== 'function') {
      this.send({ kind: 'dsh-models', requestId, error: '宿主未提供 llm 服务', providers: [], current });
      return;
    }

    let providers = [];
    try { providers = llm.listProviders() || []; } catch (_) { providers = []; }

    const groups = [];
    for (const p of providers) {
      const id = p?.id ?? p?.provider;
      if (!id) continue;
      try {
        const models = await llm.listModels(id);
        if (!Array.isArray(models) || !models.length) continue;
        groups.push({
          provider: id,
          name: p?.name || id,
          models: models.map(m => ({
            provider: m.provider || id,
            id: m.id,
            name: m.name || m.id,
            description: m.description || '',
          })),
        });
      } catch (err) {
        this.log('warn', '拉取 provider ' + id + ' 的模型失败: ' + (err?.message || err));
        groups.push({ provider: id, name: p?.name || id, models: [], error: String(err?.message || err).slice(0, 120) });
      }
    }
    this.send({ kind: 'dsh-models', requestId, providers: groups, current });
  }

  /** 手机端选定模型：写入 override，下次任务自动用新模型（必要时重建会话）。 */
  async setModel(requestId, provider, model) {
    if (!provider || !model) {
      this.send({ kind: 'dsh-model-set', requestId, ok: false, error: 'provider/model 不能为空' });
      return;
    }
    this.modelOverride = { provider, model };
    const route = this.currentRoute();
    // 空闲时立刻重建，让新模型马上生效；有任务在跑就等它结束
    try {
      const rec = this.records.get(SESSION_KEY);
      if (rec && !rec.activeTaskId && rec.routeKey !== route.provider + '/' + route.model) {
        await this.disposeRecord(SESSION_KEY);
      }
    } catch (_) { /* 重建失败不影响设置本身 */ }
    this.log('info', '手机端切换模型: ' + route.provider + '/' + route.model);
    this.send({ kind: 'dsh-model-set', requestId, ok: true, current: route });
  }

  makeUserMessage(text) {
    // 对齐 @deepseek-ai/dsh-llm 的 createUserMessage 契约（superagent 同款最小结构）
    return {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    };
  }

  async getOrCreate() {
    const route = this.currentRoute();
    const routeKey = route.provider + '/' + route.model;

    const existing = this.records.get(SESSION_KEY);
    if (existing && this.agents.get(existing.sessionId)) {
      // 模型变了：Agent 的 agentOptions 是创建时固定的，只能重建会话来生效。
      // 没有进行中的任务时才重建，避免打断正在跑的对话。
      if (existing.routeKey && existing.routeKey !== routeKey && !existing.activeTaskId) {
        this.log('info', '模型变更 → 重建会话: ' + existing.routeKey + ' → ' + routeKey);
        await this.disposeRecord(SESSION_KEY);
      } else {
        return existing;
      }
    }

    // 与宿主 mintSessionId 一致：'session-' + UUID（SessionId 是 branded string）
    const sessionId = 'session-' + randomUUID();
    this.log('info', '创建会话时使用模型: ' + routeKey);
    const created = await this.agents.create({
      sessionId,
      meta: { cwd: this.cwd },
      ...(route ? { agentOptions: route } : {}),
    });
    const rec = {
      sessionId,
      routeKey,
      agent: created.agent,
      handle: created,
      activeTaskId: null,
      lastActivity: Date.now(),
    };
    this.records.set(SESSION_KEY, rec);

    // 空闲回收：句柄释放但不丢会话（下次 resume）
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = setInterval(() => {
      const timeout = Number(this.config.sessionIdleTimeout) || 1800000;
      for (const [key, r] of this.records) {
        if (r.activeTaskId) continue;
        if (Date.now() - r.lastActivity > timeout) {
          try { r.agent?.cancel?.({ kind: 'user' }); } catch (_) {}
          Promise.resolve(r.handle?.dispose?.()).catch(() => {});
          this.records.delete(key);
          this.log('info', '回收空闲会话 ' + r.sessionId);
        }
      }
    }, 60000);
    if (this.idleTimer.unref) this.idleTimer.unref();

    this.log('info', '已创建 dsh 会话 ' + sessionId);
    return rec;
  }

  /** 手机点批准 / 拒绝。approvalId 缺省时取该任务最早的待决审批（兼容旧客户端）。 */
  resolveApproval(taskId, ok, approvalId) {
    const bucket = this.pendingApprovals.get(taskId);
    if (!bucket || bucket.size === 0) return false;
    const key = approvalId != null && bucket.has(String(approvalId))
      ? String(approvalId)
      : bucket.keys().next().value;
    const entry = bucket.get(key);
    if (!entry) return false;
    if (entry.onAbort && entry.req?.signal) {
      try { entry.req.signal.removeEventListener('abort', entry.onAbort); } catch (_) {}
    }
    bucket.delete(key);
    if (bucket.size === 0) this.pendingApprovals.delete(taskId);
    entry.settle(ok ? 'allowed-once' : 'rejected');
    return true;
  }
}

/** 配置默认值：显式声明，不依赖 Schema 展开（`{...Config}` 拿到的是 Schema 对象本身）。 */
const DEFAULT_CONFIG = Object.freeze({
  bridgeUrl: 'ws://127.0.0.1:8787/ws',
  token: '',
  cwd: '',
  sessionIdleTimeout: 1800000,
  showToolResults: true,
  deliverFiles: true,
  maxFileKB: 1024,
});

/** 把宿主传入的配置与默认值合并，并剔除 undefined。 */
function normalizeConfig(input) {
  const merged = { ...DEFAULT_CONFIG };
  for (const [key, value] of Object.entries(input || {})) {
    if (value !== undefined && value !== null) merged[key] = value;
  }
  return merged;
}

/** 全局单例，供桥接消息回调使用 */
let bridge;

export async function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config);
  const logger = ctx.logger || console;
  const inst = new RemotePCBridge(ctx, cfg, logger);
  bridge = inst;
  inst.start();

  ctx.effect(() => () => {
    inst.stop();
    if (bridge === inst) bridge = undefined;
  });

  logger.info?.('im-remotepc 插件已加载，桥地址: ' + cfg.bridgeUrl);
}

export function provide() {
  return {
    /** 供其它插件主动注入审批决策（手机点按钮 → approve → 这里） */
    resolveApproval(taskId, ok) { bridge?.resolveApproval(taskId, ok); },
  };
}
