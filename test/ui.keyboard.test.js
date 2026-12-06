'use strict';
/**
 * 红测（键盘）：模拟安卓 adjustResize —— 软键盘弹起后视口高度被压缩到 360×340。
 * 断言：输入栏仍完整可见、聊天区仍留出可用高度。
 */
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.BASE || 'http://127.0.0.1:8787';

// 键盘弹起后的「视口」：360 宽，高度被吃掉 300px
const CASES = {
  'kb-small':  { width: 360, height: 340, dpr: 3,   safeTop: 28, safeBottom: 16 },
  'kb-nova16': { width: 366, height: 500, dpr: 3.5, safeTop: 44, safeBottom: 26 },
  'kb-iphone': { width: 393, height: 552, dpr: 3,   safeTop: 59, safeBottom: 34 }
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

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-kb-'));
  const PORT = 19700 + Math.floor(Math.random() * 40);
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

  const results = [];
  const check = (id, dev, ok, detail) => results.push({ id, dev, ok: !!ok, detail });

  for (const [name, dev] of Object.entries(CASES)) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: dev.width, height: dev.height, deviceScaleFactor: dev.dpr, mobile: true });
    await cdp.eval(`try{localStorage.setItem('rpc-theme','dark');}catch(_){}
                    if(typeof applyTheme==='function')applyTheme('dark');
                    document.documentElement.style.setProperty('--safe-top','${dev.safeTop}px');
                    document.documentElement.style.setProperty('--safe-bottom','${dev.safeBottom}px');`);
    await wait(220);
    await cdp.eval(`if (typeof switchTab === 'function') switchTab('task');`);
    await wait(420);

    const m = await cdp.eval(`(() => {
      const R = el => { if (!el) return null; const r = el.getBoundingClientRect();
        return {y:+r.y.toFixed(1),h:+r.height.toFixed(1),bottom:+r.bottom.toFixed(1)}; };
      const q = s => document.querySelector(s);
      const chat = q('#chat'), compose = q('.task-compose'), nav = q('nav');
      return { vh: innerHeight, chat: R(chat), chatClientH: chat?chat.clientHeight:0,
               compose: R(compose), nav: R(nav), ta: R(q('#prompt')), send: R(q('#sendTask')) };
    })()`);

    // K1 输入栏必须完整留在视口内
    check('K1 composer-visible-with-keyboard', name,
      m.compose && m.compose.bottom <= m.vh + 0.5 && m.compose.h > 40,
      `compose y=${m.compose && m.compose.y} bottom=${m.compose && m.compose.bottom} h=${m.compose && m.compose.h} vh=${m.vh}`);
    // K2 聊天区仍要有可用高度（>=120px），否则打字时看不见上下文
    check('K2 chat-room-with-keyboard', name, m.chatClientH >= 120,
      `chat=${m.chatClientH}px (下限 120)`);
    // K3 输入栏不被导航压住。
    // 键盘弹起时按设计隐藏导航（高度 0），此时「导航顶」落在视口顶边，
    // 不能拿它当基准——导航不可见就不存在遮挡。
    const navHidden = !m.nav || m.nav.h === 0;
    check('K3 nav-not-over-compose', name,
      !m.nav || navHidden || (m.compose && m.compose.bottom <= m.nav.y + 0.5),
      navHidden
        ? `导航已隐藏（键盘态），不构成遮挡；compose.bottom=${m.compose && m.compose.bottom}`
        : `compose.bottom=${m.compose && m.compose.bottom} nav.y=${m.nav && m.nav.y}`);
  }

  const fails = results.filter(r => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'GREEN' : 'RED  '} ${r.id.padEnd(32)} ${r.dev.padEnd(10)} ${r.detail}`);
  console.log(`\n${results.length - fails.length}/${results.length} 通过，${fails.length} 失败`);
  process.exit(fails.length ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
