'use strict';
/**
 * 手机模拟器：把页面按真实手机视口渲染出来，并截图存盘。
 *
 * 为什么需要它：改 CSS 的人（包括 AI）看不到真机，只能靠猜。
 * 这个脚本用无头 Edge + CDP 的 Emulation.setDeviceMetricsOverride
 * 模拟指定机型的物理尺寸、DPR、安全区、触控，然后把每个页面截成 PNG。
 *
 * 用法：
 *   node tools/mobile-shot.js                      # 全部机型 × 全部页面
 *   node tools/mobile-shot.js --device nova16      # 只截某个机型
 *   node tools/mobile-shot.js --theme warm         # 指定主题
 *   node tools/mobile-shot.js --list               # 列出机型
 *
 * 产物：shots/<device>-<theme>-<page>.png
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

/**
 * 机型表。viewport 是 CSS 像素（= 物理分辨率 / dpr），
 * safeTop / safeBottom 是刘海与手势条占位。
 *
 * 覆盖原则：不是只适配某一台手机，而是覆盖移动端的几个「形状极值」——
 *   最窄（360）、最常见（393）、最宽（430）、最高（926）、最矮（640）、
 *   折叠/平板（展开后宽屏）、以及鸿蒙这种 DPR 3.5 的非整数倍率。
 * 只要这几档都不破，中间所有机型都安全。
 */
const DEVICES = {
  // ---- 华为 / 鸿蒙 ----
  // nova 16：6.68" OLED，2800×1280，120Hz，HarmonyOS 6.1，DPR 3.5
  nova16: { width: 366, height: 800, dpr: 3.5, safeTop: 44, safeBottom: 26, ua: 'Mozilla/5.0 (Linux; Android 14; HarmonyOS 6.1; HUAWEI NCO-AL00) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36' },
  // Mate 60 Pro：6.82" 2720×1260
  mate60pro: { width: 378, height: 816, dpr: 3.5, safeTop: 46, safeBottom: 26, ua: 'Mozilla/5.0 (Linux; Android 14; HarmonyOS 4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36' },
  // ---- 安卓常见宽度 ----
  // 360×640 @3x：千元机/小屏极限，最容易挤爆
  small: { width: 360, height: 640, dpr: 3, safeTop: 28, safeBottom: 16, ua: 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/110.0 Mobile Safari/537.36' },
  // 393×873 @2.75x：小米/OPPO/vivo 主流尺寸
  android393: { width: 393, height: 873, dpr: 2.75, safeTop: 32, safeBottom: 24, ua: 'Mozilla/5.0 (Linux; Android 14; 23127PN0CC) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36' },
  // 412×915 @2.625x：Pixel / 一加等
  android412: { width: 412, height: 915, dpr: 2.625, safeTop: 34, safeBottom: 24, ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36' },
  // 430×932 @3x：大屏安卓 / iPhone Pro Max 尺寸
  large: { width: 430, height: 932, dpr: 3, safeTop: 38, safeBottom: 28, ua: 'Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36' },
  // ---- iOS ----
  // iPhone SE/8：375×667，无刘海但有小屏
  iphoneSE: { width: 375, height: 667, dpr: 2, safeTop: 20, safeBottom: 0, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1' },
  // iPhone 15 Pro：393×852 @3x，灵动岛
  iphone15: { width: 393, height: 852, dpr: 3, safeTop: 59, safeBottom: 34, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
  // ---- 大屏 / 横屏 ----
  // 折叠展开 / 平板竖屏：820×1180
  tablet: { width: 820, height: 1180, dpr: 2, safeTop: 24, safeBottom: 20, ua: 'Mozilla/5.0 (Linux; Android 13; Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' },
  // 手机横屏：874×402，最容易出问题的方向
  landscape: { width: 874, height: 402, dpr: 2.75, safeTop: 0, safeBottom: 12, ua: 'Mozilla/5.0 (Linux; Android 14; 23127PN0CC) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36' }
};

/** 极值机型：每次改完 UI 至少跑这一组，覆盖最容易被挤破的边界 */
const CRITICAL = ['small', 'nova16', 'iphone15', 'large', 'landscape', 'tablet'];

const PAGES = ['task', 'files', 'screen', 'settings'];
const THEMES = ['dark', 'light', 'warm'];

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

function parseArgs(argv) {
  const out = { devices: [], themes: [], pages: [], list: false, critical: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') out.list = true;
    else if (a === '--critical') out.critical = true;
    else if (a === '--device') out.devices.push(argv[++i]);
    else if (a === '--theme') out.themes.push(argv[++i]);
    else if (a === '--page') out.pages.push(argv[++i]);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.list) {
    console.log('可用机型：');
    for (const [k, v] of Object.entries(DEVICES)) {
      const star = CRITICAL.includes(k) ? ' ★' : '  ';
      console.log(` ${star} ${k.padEnd(12)} ${v.width}×${v.height} CSS  @${v.dpr}x  (物理 ${Math.round(v.width * v.dpr)}×${Math.round(v.height * v.dpr)})`);
    }
    console.log('\n★ = 极值机型，--critical 只跑这些');
    return;
  }

  const devices = args.critical ? CRITICAL : (args.devices.length ? args.devices : Object.keys(DEVICES));
  const themes = args.themes.length ? args.themes : THEMES;
  const pages = args.pages.length ? args.pages : PAGES;

  fs.mkdirSync(OUT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-shot-'));
  const PORT = 19240 + Math.floor(Math.random() * 40);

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

  // 配对一次，后续复用登录态
  await cdp.eval(`document.getElementById('pin').value='886677'; doPair();`);
  await wait(2200);

  const written = [];
  for (const devName of devices) {
    const dev = DEVICES[devName];
    if (!dev) { console.error(`未知机型: ${devName}`); continue; }

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: dev.width, height: dev.height, deviceScaleFactor: dev.dpr, mobile: true
    });
    await cdp.send('Emulation.setUserAgentOverride', { userAgent: dev.ua });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    // 模拟刘海 + 手势条：用 CSS 变量交给页面自己排版
    await cdp.eval(`document.documentElement.style.setProperty('--safe-top','${dev.safeTop}px');
                    document.documentElement.style.setProperty('--safe-bottom','${dev.safeBottom}px');`);
    await wait(300);

    for (const theme of themes) {
      await cdp.eval(`try{localStorage.setItem('rpc-theme', ${JSON.stringify(theme)});}catch(_){}
                      if (typeof applyTheme === 'function') applyTheme(${JSON.stringify(theme)});`);
      await wait(250);

      for (const page of pages) {
        await cdp.eval(`if (typeof switchTab === 'function') switchTab(${JSON.stringify(page)});`);
        await wait(450);

        const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const name = `${devName}-${theme}-${page}.png`;
        fs.writeFileSync(path.join(OUT, name), Buffer.from(shot.data, 'base64'));
        written.push(name);
        process.stdout.write(`  ✔ ${name}\n`);
      }
    }
  }

  cdp.close();
  child.kill();
  console.log(`\n共 ${written.length} 张，输出目录：${OUT}`);
}

main().catch(e => { console.error(e); process.exit(1); });
