'use strict';
/**
 * 只读量测：按 nova16 视口打开页面，先把 4 个 tab 的 DOM 结构 dump 出来，再跑几何/排版量测。
 * 不修改页面逻辑，不写产品代码。产物：shots/measure-*.json
 */
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const OUT = path.join(ROOT, 'shots');
const W = 366, H = 800, DPR = 3.5;

function getJson(url) {
  return new Promise((res, rej) => {
    http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
  });
}
const wait = ms => new Promise(r => setTimeout(r, ms));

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-meas-'));
  const PORT = 19400 + Math.floor(Math.random() * 40);
  const child = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--hide-scrollbars',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + dir, '--window-size=430,932', BASE
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 60; i++) {
    await wait(300);
    try {
      target = (await getJson(`http://127.0.0.1:${PORT}/json/list`)).find(x => x.type === 'page' && x.webSocketDebuggerUrl);
      if (target) break;
    } catch (_) {}
  }
  if (!target) { console.error('无法连接浏览器'); child.kill(); process.exit(1); }

  const cdp = await new Cdp(target.webSocketDebuggerUrl).open();
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await wait(800);

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: DPR, mobile: true });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.eval(`try{localStorage.setItem('rpc-theme','dark');}catch(_){}
                  if(typeof applyTheme==='function')applyTheme('dark');`);

  // 配对
  await cdp.eval(`document.getElementById('pin').value='886677'; doPair();`);
  await wait(2600);

  const pages = ['task', 'file', 'screen', 'me'];
  const report = {};

  for (const tab of pages) {
    await cdp.eval(`if(typeof switchTab==='function')switchTab(${JSON.stringify(tab)});`);
    await wait(700);

    // 1) 结构：可见元素树 + 关键计算样式
    report[tab] = {};
    report[tab].tree = await cdp.eval(`(() => {
      const sec = document.querySelector('#tab-' + ${JSON.stringify(tab === 'file' ? 'file' : tab)});
      const root = sec || document.querySelector('main');
      const out = [];
      (function walk(el, d) {
        if (d > 9) return;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return;
        const own = Array.from(el.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join(' ').slice(0, 60);
        out.push({
          d, tag: el.tagName.toLowerCase(),
          cls: (el.className && el.className.baseVal === undefined ? String(el.className) : '').slice(0, 46),
          id: el.id || '',
          x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1),
          fs: cs.fontSize, fw: cs.fontWeight, lh: cs.lineHeight,
          color: cs.color, bg: cs.backgroundColor, bd: cs.borderTopWidth + ' ' + cs.borderTopColor,
          rad: cs.borderTopLeftRadius, pad: cs.padding, mar: cs.margin,
          ff: cs.fontFamily.split(',')[0].replace(/"/g,''),
          text: own
        });
        for (const c of el.children) walk(c, d + 1);
      })(root, 0);
      return out;
    })()`);

    // 2) 几何量测
    report[tab].metrics = await cdp.eval(`(async () => {
      const q = s => document.querySelector(s);
      const R = el => { if (!el) return null; const r = el.getBoundingClientRect(); return {x:+r.x.toFixed(1),y:+r.y.toFixed(1),w:+r.width.toFixed(1),h:+r.height.toFixed(1),bottom:+r.bottom.toFixed(1),right:+r.right.toFixed(1)}; };
      const nav = document.querySelector('nav');
      const header = document.querySelector('header');
      const main = document.querySelector('main');
      const out = { vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio,
        docScrollW: document.documentElement.scrollWidth, docScrollH: document.documentElement.scrollHeight,
        nav: R(nav), header: R(header), main: R(main),
        navPad: nav ? getComputedStyle(nav).padding : null,
        mainPad: main ? getComputedStyle(main).padding : null,
        headerPad: header ? getComputedStyle(header).padding : null,
        navBtns: Array.from(document.querySelectorAll('nav button')).map(b => ({t: b.textContent.trim(), ...R(b), fs: getComputedStyle(b).fontSize, color: getComputedStyle(b).color, svg: b.querySelector('svg') ? R(b.querySelector('svg')) : null}))
      };
      // 溢出检测
      const overflow = [];
      document.querySelectorAll('*').forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return;
        if (r.right > innerWidth + 0.5) overflow.push({ sel: el.id ? '#'+el.id : el.tagName.toLowerCase()+'.'+String(el.className).slice(0,30), right:+r.right.toFixed(1), over:+(r.right-innerWidth).toFixed(1) });
        if (r.left < -0.5) overflow.push({ sel: el.id ? '#'+el.id : el.tagName.toLowerCase()+'.'+String(el.className).slice(0,30), left:+r.left.toFixed(1) });
      });
      out.overflow = overflow.slice(0, 40);
      return out;
    })()`);
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'measure.json'), JSON.stringify(report, null, 1));

  // 打印几何摘要
  for (const tab of pages) {
    const m = report[tab].metrics;
    console.log('\n=== ' + tab + ' ===');
    console.log('viewport', m.vw + 'x' + m.vh, 'docScroll', m.docScrollW + 'x' + m.docScrollH);
    console.log('header', JSON.stringify(m.header), 'pad', m.headerPad);
    console.log('main  ', JSON.stringify(m.main), 'pad', m.mainPad);
    console.log('nav   ', JSON.stringify(m.nav), 'pad', m.navPad);
    for (const b of m.navBtns) console.log('  navbtn', b.t, JSON.stringify({x:b.x,y:b.y,w:b.w,h:b.h,fs:b.fs,color:b.color}), 'svg', JSON.stringify(b.svg));
    if (m.overflow.length) console.log('  OVERFLOW:', JSON.stringify(m.overflow));
    else console.log('  OVERFLOW: none');
  }

  cdp.close();
  child.kill();
}

main().catch(e => { console.error(e); process.exit(1); });
