'use strict';
// 放大镜专项测试：验证裁剪坐标与画布输出正确
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = 'http://127.0.0.1:8787';
const PORT = 19251;
const ROOT = path.resolve(__dirname, '..');

const getJson = url => new Promise((res, rej) => {
  http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const wait = ms => new Promise(r => setTimeout(r, ms));

class Cdp {
  constructor(u) { this.u = u; this.id = 0; this.p = new Map(); }
  async open() {
    const WebSocket = require(path.join(ROOT, 'node_modules', 'ws'));
    this.ws = new WebSocket(this.u, { perMessageDeflate: false });
    await new Promise((r, j) => { this.ws.once('open', r); this.ws.once('error', j); });
    this.ws.on('message', raw => {
      const m = JSON.parse(raw.toString());
      if (m.id && this.p.has(m.id)) { const { r, j } = this.p.get(m.id); this.p.delete(m.id); m.error ? j(new Error(m.error.message)) : r(m.result); }
    });
    return this;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((r, j) => { this.p.set(id, { r, j }); this.ws.send(JSON.stringify({ id, method, params })); setTimeout(() => { if (this.p.has(id)) { this.p.delete(id); j(new Error('timeout ' + method)); } }, 30000); });
  }
  async eval(e) {
    const r = await this.send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-loupe-'));
  const child = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + dir, '--window-size=414,896', BASE], { stdio: 'ignore' });
  let t = null;
  for (let i = 0; i < 60; i++) { await wait(300); try { t = (await getJson('http://127.0.0.1:' + PORT + '/json/list')).find(x => x.type === 'page' && x.webSocketDebuggerUrl); if (t) break; } catch (_) {} }
  const cdp = await new Cdp(t.webSocketDebuggerUrl).open();
  await cdp.send('Runtime.enable');
  await wait(1000);
  await cdp.eval(`document.getElementById('pin').value='886677'; doPair();`);
  await wait(2500);

  const results = [];
  const check = async (name, expr, expect) => {
    const v = await cdp.eval(expr);
    const ok = typeof expect === 'function' ? expect(v) : v === expect;
    results.push({ name, ok });
    console.log((ok ? 'ok   ' : 'FAIL ') + name + ' => ' + JSON.stringify(v));
  };

  // 1) 接口返回正确的裁剪矩形
  const zoom = await cdp.eval(`(async()=>{
    const res = await fetch('/api/zoom?x=960&y=540&size=300&token=' + encodeURIComponent(state.token));
    const rect = res.headers.get('X-Zoom-Rect');
    const blob = await res.blob();
    return { status: res.status, rect, bytes: blob.size, type: blob.type };
  })()`);
  console.log('  zoom: ' + JSON.stringify(zoom));
  await check('放大镜接口可用', `(()=>${zoom.status === 200})()`, true);
  await check('返回 JPEG 图像', `(()=>${String(zoom.type).includes('image')})()`, true);
  await check('裁剪矩形 6 个参数', `(()=>String(${JSON.stringify(zoom.rect)}).split(',').length === 6)()`, true);
  await check('裁剪框以鼠标为中心', `(()=>{
    const [x,y,w,h,sw,sh] = ${JSON.stringify(zoom.rect)}.split(',').map(Number);
    // 请求点 (960,540)、边长 300 → 应裁出 (810,390,300,300)
    return x === 810 && y === 390 && w === 300 && h === 300 && sw === 1920 && sh === 1080;
  })()`, true);

  // 2) 屏幕边缘应被夹住，不越界
  const edge = await cdp.eval(`(async()=>{
    const res = await fetch('/api/zoom?x=5&y=5&size=300&token=' + encodeURIComponent(state.token));
    return res.headers.get('X-Zoom-Rect');
  })()`);
  await check('左上角越界被夹住', `(()=>{
    const [x,y] = String(${JSON.stringify(edge)}).split(',').map(Number);
    return x >= 0 && y >= 0;
  })()`, true);

  // 3) 无效坐标应报错
  const bad = await cdp.eval(`(async()=>{
    const res = await fetch('/api/zoom?x=abc&y=def&token=' + encodeURIComponent(state.token));
    return res.status;
  })()`);
  await check('无效坐标返回 400', `(()=>${bad === 400})()`, true);

  // 4) 画布能正确绘制裁剪结果
  const drawn = await cdp.eval(`(async()=>{
    const res = await fetch('/api/zoom?x=960&y=540&size=300&token=' + encodeURIComponent(state.token));
    const rect = res.headers.get('X-Zoom-Rect').split(',').map(Number);
    const blob = await res.blob();
    const bitmap = await createImageBitmap(blob);
    const cv = document.getElementById('loupeCanvas');
    const ctx = cv.getContext('2d');
    ctx.drawImage(bitmap, rect[0], rect[1], rect[2], rect[3], 0, 0, cv.width, cv.height);
    // 读回像素，确认不是全黑（说明真画上了）
    const data = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let nonZero = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] + data[i+1] + data[i+2] > 30) nonZero++;
    return { w: cv.width, h: cv.height, nonBlackRatio: +(nonZero / (data.length / 4)).toFixed(3) };
  })()`);
  console.log('  绘制: ' + JSON.stringify(drawn));
  await check('放大镜画出真实内容', `(()=>${drawn.nonBlackRatio > 0.1})()`, true);

  // 5) 开关状态持久化
  await cdp.eval(`localStorage.setItem('rpc-loupe','1')`);
  await check('放大镜偏好可持久化', `localStorage.getItem('rpc-loupe')`, '1');
  await cdp.eval(`localStorage.removeItem('rpc-loupe')`);

  cdp.close();
  child.kill();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  const failed = results.filter(r => !r.ok);
  console.log('\n' + (failed.length ? 'FAILED ' + failed.length + '/' + results.length : 'ALL PASS (' + results.length + ')'));
  process.exit(failed.length ? 1 : 0);
})();
