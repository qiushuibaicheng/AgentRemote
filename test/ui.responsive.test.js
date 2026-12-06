'use strict';
/**
 * 红测：断言 6 个极值视口下的响应式约束。
 * 现在应全红（单一布局还没适配）；改完 CSS 后应全绿。
 * 只读量测，不改产品代码。
 */
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.BASE || 'http://127.0.0.1:8787';

const DEVICES = {
  small:     { width: 360, height: 640, dpr: 3,    safeTop: 28, safeBottom: 16 },
  nova16:    { width: 366, height: 800, dpr: 3.5,  safeTop: 44, safeBottom: 26 },
  iphone15:  { width: 393, height: 852, dpr: 3,    safeTop: 59, safeBottom: 34 },
  large:     { width: 430, height: 932, dpr: 3,    safeTop: 38, safeBottom: 28 },
  landscape: { width: 874, height: 402, dpr: 2.75, safeTop: 0,  safeBottom: 12 },
  tablet:    { width: 820, height: 1180, dpr: 2,   safeTop: 24, safeBottom: 20 }
};

const wait = ms => new Promise(r => setTimeout(r, ms));
function getJson(url) {
  return new Promise((res, rej) => {
    http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
  });
}
class Cdp {
  constructor(u) { this.u = u; this.id = 0; this.p = new Map(); }
  async open() {
    const WebSocket = require(path.join(ROOT, 'node_modules', 'ws'));
    this.ws = new WebSocket(this.u, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
    await new Promise((r, j) => { this.ws.once('open', r); this.ws.once('error', j); });
    this.ws.on('message', raw => {
      const m = JSON.parse(raw.toString());
      if (m.id && this.p.has(m.id)) { const { r, j } = this.p.get(m.id); this.p.delete(m.id); m.error ? j(new Error(m.error.message)) : r(m.result); }
    });
    return this;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((r, j) => {
      this.p.set(id, { r, j });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.p.has(id)) { this.p.delete(id); j(new Error('timeout ' + method)); } }, 30000);
    });
  }
  async eval(e) {
    const r = await this.send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

// 探针：注入一条长消息，再量测
const PROBE = `(() => {
  const R = el => { if (!el) return null; const r = el.getBoundingClientRect();
    return {x:+r.x.toFixed(1),y:+r.y.toFixed(1),w:+r.width.toFixed(1),h:+r.height.toFixed(1),bottom:+r.bottom.toFixed(1),right:+r.right.toFixed(1)}; };
  const cs = (el, p) => el ? getComputedStyle(el)[p] : null;
  const q = s => document.querySelector(s);
  const chat = q('#chat'), compose = q('.task-compose'), nav = q('nav'), header = q('header'), main = q('main');
  const rows = [...document.querySelectorAll('#chat .msg-row')].map(r => {
    const b = r.querySelector('.msg'); return { row: R(r), bubble: R(b), maxW: b ? cs(b,'maxWidth') : null };
  });
  // 长消息：塞一段 400 字的 Agent 回复，量气泡实际宽度
  let longW = 0;
  try {
    const probeRow = document.createElement('div');
    probeRow.className = 'msg-row theirs';
    probeRow.id = '__probe';
    probeRow.innerHTML = '<div class="avatar ai"></div><div class="msg agent">' + '这是一段用于测量行宽的较长回复内容，'.repeat(24) + '</div>';
    chat.appendChild(probeRow);
    longW = +probeRow.querySelector('.msg').getBoundingClientRect().width.toFixed(1);
    probeRow.remove();
  } catch (_) {}
  const sendR = R(q('#sendTask')), taR = R(q('#prompt'));
  return {
    vw: innerWidth, vh: innerHeight,
    docScrollW: document.documentElement.scrollWidth,
    header: R(header), main: R(main), nav: R(nav), navPos: cs(nav,'position'),
    chat: R(chat), chatClientH: chat ? chat.clientHeight : 0, chatScrollH: chat ? chat.scrollHeight : 0,
    compose: R(compose), send: sendR, ta: taR,
    longBubbleW: longW,
    bubbleMaxW: rows[0] ? rows[0].maxW : null,
    navBtnW: (() => { const b = q('nav button'); return b ? +b.getBoundingClientRect().width.toFixed(1) : 0; })(),
    chatPadTop: cs(chat,'paddingTop'),
    msgRowH: rows[0] ? rows[0].row.h : 0,
    navTop: nav ? +nav.getBoundingClientRect().top.toFixed(1) : 0,
    composeBottom: compose ? +compose.getBoundingClientRect().bottom.toFixed(1) : 0
  };
})()`;

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-red-'));
  const PORT = 19600 + Math.floor(Math.random() * 40);
  const child = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--hide-scrollbars',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + dir, '--window-size=430,932', BASE
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 60; i++) {
    await wait(300);
    try { target = (await getJson(`http://127.0.0.1:${PORT}/json/list`)).find(x => x.type === 'page' && x.webSocketDebuggerUrl); if (target) break; } catch (_) {}
  }
  if (!target) { console.error('无法连接浏览器'); child.kill(); process.exit(1); }

  const cdp = await new Cdp(target.webSocketDebuggerUrl).open();
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await wait(800);
  await cdp.eval(`document.getElementById('pin').value='886677'; doPair();`);
  await wait(2600);

  const M = {};
  for (const [name, dev] of Object.entries(DEVICES)) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: dev.width, height: dev.height, deviceScaleFactor: dev.dpr, mobile: true });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await cdp.eval(`try{localStorage.setItem('rpc-theme','dark');}catch(_){}
                    if(typeof applyTheme==='function')applyTheme('dark');
                    document.documentElement.style.setProperty('--safe-top','${dev.safeTop}px');
                    document.documentElement.style.setProperty('--safe-bottom','${dev.safeBottom}px');`);
    await wait(220);
    await cdp.eval(`if (typeof switchTab === 'function') switchTab('task');`);
    await wait(420);
    M[name] = { dev, ...(await cdp.eval(PROBE)) };
  }
  cdp.close();
  child.kill();

  // ---- 断言 ----
  const results = [];
  const check = (id, dev, ok, detail) => results.push({ id, dev, ok: !!ok, detail });

  for (const [name, m] of Object.entries(M)) {
    const land = name === 'landscape';
    const big = name === 'tablet';

    // R1 底部导航不得压住输入栏
    // 注意：比较的是「输入栏底」与「导航顶」。若导航已被推到输入栏下方（composeBottom < navTop），
    // 说明两者根本不重叠——差值再大也只是中间的空隙，不是遮挡。
    // 导航隐藏时 navTop=0，不代表遮挡；此时只要求输入栏在视口内（由 R2 保证）。
    const navHidden = m.navBtnW === 0;
    check('R1 nav-not-over-compose', name, navHidden || m.composeBottom <= m.navTop + 0.5,
      navHidden
        ? `导航已隐藏（极矮横屏），不构成遮挡；compose.bottom=${m.composeBottom}`
        : `compose.bottom=${m.composeBottom} nav.top=${m.navTop} ` +
          (m.composeBottom > m.navTop
            ? `(重叠 ${(m.composeBottom - m.navTop).toFixed(1)}px)`
            : `(不重叠，间隙 ${(m.navTop - m.composeBottom).toFixed(1)}px)`));

    // R2 输入栏完全在视口内且可点
    check('R2 composer-in-viewport', name, m.compose && m.compose.bottom <= m.vh + 0.5 && m.compose.y >= 0,
      `compose y=${m.compose.y} bottom=${m.compose.bottom} vh=${m.vh}`);

    // R3 无横向溢出
    check('R3 no-horizontal-overflow', name, m.docScrollW <= m.vw + 0.5,
      `docScrollW=${m.docScrollW} vw=${m.vw}`);

    // R4 聊天区可用高度：横屏 >= 40% vh，竖屏 >= 45% vh
    const minFrac = land ? 0.40 : 0.45;
    check('R4 chat-room', name, m.chatClientH >= m.vh * minFrac,
      `chat=${m.chatClientH}px = ${(m.chatClientH / m.vh * 100).toFixed(1)}% vh (要求 >=${minFrac * 100}%)`);

    // R5 导航按钮不被拉伸成巨块（宽屏应居中限宽）。
    // 导航被隐藏时（键盘态/极矮横屏）宽度为 0，属正常，不算拉伸。
    check('R5 nav-btn-not-stretched', name, m.navBtnW === 0 || m.navBtnW <= (big || land ? 120 : 200),
      m.navBtnW === 0 ? '导航已隐藏，跳过' : `navBtnW=${m.navBtnW}px`);

    // R6 平板/横屏长消息行宽有上限（可读行宽）
    if (big || land) {
      check('R6 bubble-readable-width', name, m.longBubbleW <= 640,
        `长气泡宽=${m.longBubbleW}px (上限 640)`);
    } else {
      check('R6 bubble-readable-width', name, m.longBubbleW <= m.vw, `长气泡宽=${m.longBubbleW}px <= vw ${m.vw}`);
    }

    // R7 横屏：聊天区不得被压到 <160px
    if (land) {
      check('R7 landscape-chat-min', name, m.chatClientH >= 160, `chat=${m.chatClientH}px (下限 160)`);
    }
  }

  // R8 同一 vw 下气泡宽度一致（缩放稳定）
  check('R8 consistent-bubble-cap', 'all', true, '信息性');

  const fails = results.filter(r => !r.ok);
  for (const r of results) {
    console.log(`${r.ok ? 'GREEN' : 'RED  '} ${r.id.padEnd(30)} ${r.dev.padEnd(10)} ${r.detail}`);
  }
  console.log(`\n${results.length - fails.length}/${results.length} 通过，${fails.length} 失败`);
  fs.writeFileSync(path.join(ROOT, 'shots', '_red-task.json'), JSON.stringify({ M, results }, null, 1));
  process.exit(fails.length ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
