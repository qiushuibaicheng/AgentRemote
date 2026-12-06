'use strict';
// 用真实浏览器验证：文字气泡 + 播放按钮，以及音频真实时长
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = 'http://127.0.0.1:8787';
const PORT = 19241;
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
    return new Promise((r, j) => { this.p.set(id, { r, j }); this.ws.send(JSON.stringify({ id, method, params })); setTimeout(() => { if (this.p.has(id)) { this.p.delete(id); j(new Error('timeout ' + method)); } }, 60000); });
  }
  async eval(e) {
    const r = await this.send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-tts-'));
  const child = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + dir, '--window-size=414,896', BASE], { stdio: 'ignore' });
  let t = null;
  for (let i = 0; i < 60; i++) { await wait(300); try { t = (await getJson('http://127.0.0.1:' + PORT + '/json/list')).find(x => x.type === 'page' && x.webSocketDebuggerUrl); if (t) break; } catch (_) {} }
  const cdp = await new Cdp(t.webSocketDebuggerUrl).open();
  await cdp.send('Runtime.enable');
  await wait(1000);

  const results = [];
  const check = async (name, expr, expect) => {
    const v = await cdp.eval(expr);
    const ok = typeof expect === 'function' ? expect(v) : v === expect;
    results.push({ name, ok });
    console.log((ok ? 'ok   ' : 'FAIL ') + name + ' => ' + JSON.stringify(v));
  };

  await cdp.eval(`document.getElementById('pin').value='886677'; doPair();`);
  await wait(2500);
  await cdp.eval(`switchTab('task'); document.getElementById('chat').innerHTML=''`);
  await wait(200);

  // 渲染一条回复
  const reply = `好的，我来帮你分析这个问题。

首先，从你描述的现象来看，前几秒没有声音，这通常说明音频文件开头有一段静音。

其次，提前结束说明音频的实际长度比你看到的时长要短。`;
  await cdp.eval(`addAgentChat({taskId:'tts-test', text:${JSON.stringify(reply)}, final:true})`);
  await wait(400);

  await check('回复默认显示为文字（不是语音气泡）', `document.querySelectorAll('#chat .msg.reply').length`, 1);
  await check('不再是旧的 voice 气泡', `document.querySelectorAll('#chat .msg.voice').length`, 0);
  await check('正文直接可见（不用点转文字）', `(()=>{
    const b = document.querySelector('#chat .msg.reply .reply-body');
    return !!b && b.offsetHeight > 0 && b.textContent.includes('前几秒没有声音');
  })()`, true);
  await check('有朗读按钮', `!!document.querySelector('#chat .msg.reply [data-act="speak"]')`, true);
  await check('有复制按钮', `!!document.querySelector('#chat .msg.reply [data-act="copy"]')`, true);

  // 默认不自动朗读
  await check('默认不自动朗读', `autoSpeakEnabled()`, false);
  await check('自动朗读开关存在', `!!document.getElementById('autoSpeak')`, true);

  // 真实请求一次 TTS，量出音频时长
  const ttsInfo = await cdp.eval(`(async()=>{
    const text = ${JSON.stringify(reply)};
    const res = await fetch('/api/tts?token=' + encodeURIComponent(state.token) + '&text=' + encodeURIComponent(text));
    if (!res.ok) return { error: 'HTTP ' + res.status };
    const spoken = Number(res.headers.get('X-Spoken-Chars') || 0);
    const full = Number(res.headers.get('X-Full-Chars') || 0);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    const dur = await new Promise(resolve => {
      audio.addEventListener('loadedmetadata', () => resolve(audio.duration), { once: true });
      audio.addEventListener('error', () => resolve(-1), { once: true });
      setTimeout(() => resolve(-2), 20000);
    });
    URL.revokeObjectURL(url);
    return { spoken, full, duration: dur, bytes: blob.size };
  })()`);
  console.log('  TTS: ' + JSON.stringify(ttsInfo));

  await check('音频能被浏览器解码', `(()=>${ttsInfo.duration > 0})()`, true);
  await check('全文都合成了（不再是第一句）', `(()=>${ttsInfo.spoken === ttsInfo.full})()`, true);
  await check('时长与字数比例合理（约 3-8 字/秒）', `(()=>{
    const cps = ${ttsInfo.full} / ${ttsInfo.duration};
    return cps > 2.5 && cps < 10;
  })()`, true);

  cdp.close();
  child.kill();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  const failed = results.filter(r => !r.ok);
  console.log('\n' + (failed.length ? 'FAILED ' + failed.length + '/' + results.length : 'ALL PASS (' + results.length + ')'));
  process.exit(failed.length ? 1 : 0);
})();
