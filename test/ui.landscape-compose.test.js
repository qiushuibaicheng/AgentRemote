'use strict';
/**
 * RED/GREEN 回归锁：横屏大屏（>=820px landscape）下，main.chat-mode 变成 grid 后
 * 若 align-items:start，则 #tab-task 不再被拉伸，改为按内容高度（~561px）撑开，
 * 输入栏被推到视口外（y=567，视口只有 402 高），用户根本看不到输入框。
 *
 * 这是我在审计时实测到的真实缺陷：
 *   BEFORE align-items:start  -> composeBottom=617.5 (vh=402)  ✗ 溢出 215px
 *   AFTER  align-items:stretch-> composeBottom=339   (vh=402)  ✓ 可见
 *
 * 本测试只断言「输入栏完整落在视口内」，不关心用 stretch 还是 flex 修。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const wait = ms => new Promise(r => setTimeout(r, ms));

function getJson(url) {
  return new Promise((res, rej) => {
    http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); })
      .on('error', rej);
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
      if (m.id && this.p.has(m.id)) {
        const { r, j } = this.p.get(m.id); this.p.delete(m.id);
        m.error ? j(new Error(m.error.message)) : r(m.result);
      }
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
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception || {}).description);
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

// 大屏横屏：平板横屏 1180x820 与手机横屏 874x402
const CASES = {
  'landscape-phone': { width: 874, height: 402, dpr: 2.75 },
  'tablet-landscape': { width: 1180, height: 820, dpr: 2 }
};

test('横屏大屏：输入栏必须完整落在视口内（不得被内容高度顶出屏幕）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-land-'));
  const PORT = 19700 + Math.floor(Math.random() * 60);
  const child = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--hide-scrollbars',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + dir, '--window-size=430,932', BASE
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 60; i++) {
    await wait(300);
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      target = list.find(x => x.type === 'page' && x.webSocketDebuggerUrl);
      if (target) break;
    } catch (_) {}
  }
  assert.ok(target, '无法连接浏览器');

  const cdp = await new Cdp(target.webSocketDebuggerUrl).open();
  try {
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await wait(1000);
    await cdp.eval(`document.getElementById('pin').value='886677'; doPair();`);
    await wait(2600);

    for (const [name, dev] of Object.entries(CASES)) {
      await cdp.send('Emulation.setDeviceMetricsOverride',
        { width: dev.width, height: dev.height, deviceScaleFactor: dev.dpr, mobile: true });
      await wait(900);
      await cdp.eval(`if (typeof switchTab === 'function') switchTab('task');`);
      await wait(900);

      const m = await cdp.eval(`(() => {
        const c = document.querySelector('.task-compose').getBoundingClientRect();
        const main = document.querySelector('main');
        return {
          vh: innerHeight,
          composeTop: +c.top.toFixed(1),
          composeBottom: +c.bottom.toFixed(1),
          composeH: +c.height.toFixed(1),
          mainDisplay: getComputedStyle(main).display,
          mainAlign: getComputedStyle(main).alignItems
        };
      })()`);

      t.diagnostic(`${name} ${dev.width}x${dev.height}: compose ${m.composeTop}..${m.composeBottom} (vh ${m.vh}) display=${m.mainDisplay} align=${m.mainAlign}`);

      // 核心断言：输入栏完整可见
      assert.ok(m.composeBottom <= m.vh + 0.5,
        `${name}: 输入栏底部 ${m.composeBottom} 超出视口 ${m.vh}（溢出 ${(m.composeBottom - m.vh).toFixed(1)}px）。` +
        ` main 为 ${m.mainDisplay}/align-items:${m.mainAlign} 时 #tab-task 不被拉伸，输入栏被内容高度顶出屏幕。`);
      assert.ok(m.composeTop >= 0,
        `${name}: 输入栏顶部 ${m.composeTop} 为负，被推出屏幕上方`);
      assert.ok(m.composeH >= 40,
        `${name}: 输入栏高度只有 ${m.composeH}px，被压扁`);
    }
  } finally {
    cdp.close();
    child.kill();
  }
});
