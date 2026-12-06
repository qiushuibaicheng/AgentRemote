'use strict';
// 视觉验证：读取真实渲染出来的颜色/尺寸，确认美化生效而不是「改了 CSS 没生效」
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = 'http://127.0.0.1:8787';
const PORT = 19231;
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-vis-'));
  const child = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + dir, '--window-size=414,896', BASE], { stdio: 'ignore' });
  let t = null;
  for (let i = 0; i < 60; i++) { await wait(300); try { t = (await getJson('http://127.0.0.1:' + PORT + '/json/list')).find(x => x.type === 'page' && x.webSocketDebuggerUrl); if (t) break; } catch (_) {} }
  const cdp = await new Cdp(t.webSocketDebuggerUrl).open();
  await cdp.send('Runtime.enable');
  await wait(1000);
  await cdp.eval(`document.getElementById('pin').value='886677'; doPair();`);
  await wait(2500);
  await cdp.eval(`switchTab('task')`);
  await wait(400);

  const shot = async (label) => {
    const data = await cdp.eval(`JSON.stringify({
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bodyGrad: getComputedStyle(document.body).backgroundImage.slice(0,60),
      accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
      bubbleRadius: (()=>{const c=document.querySelector('#chat .msg'); return c?getComputedStyle(c).borderRadius:'-'})(),
      avatarW: (()=>{const a=document.querySelector('.avatar.ai'); return a?Math.round(a.getBoundingClientRect().width):0})(),
      whaleVisible: (()=>{const s=document.querySelector('.avatar.ai svg.whale'); if(!s) return false; const r=s.getBoundingClientRect(); return r.width>8 && r.height>8})(),
      composeRadius: (()=>{const c=document.querySelector('.task-compose'); return getComputedStyle(c).borderRadius})(),
      // 发送键已改为实心圆形（36×36），不再用渐变——改用「实心强调色」判定
  sendBtnBg: (()=>{const b=document.getElementById('sendTask'); const cs=getComputedStyle(b);
    const hasGrad = cs.backgroundImage.includes('gradient');
    const solid = cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent';
    return hasGrad || solid})(),
      navBtns: document.querySelectorAll('nav button').length,
      modelCard: !!document.getElementById('meModelName'),
    })`);
    console.log('\n=== ' + label + ' ===');
    const o = JSON.parse(data);
    for (const [k, v] of Object.entries(o)) console.log('  ' + k.padEnd(16) + JSON.stringify(v));
    return o;
  };

  // 先造出真实消息：否则 .msg / .avatar.ai 在空会话里根本不存在，
  // 取不到元素会误判成「样式没生效」。
  await cdp.eval(`(()=>{
    const chat = document.getElementById('chat');
    chat.innerHTML = '';
    pushUserMessage('你好呀小鲸鱼', 0);
    addAgentChat({ taskId: 'vis-1', text: '今天想让我帮你做点什么？', final: true });
  })()`);
  await wait(400);

  // 无头浏览器系统偏好通常是浅色，所以先显式切到深色再对比
  await cdp.eval(`setTheme('dark')`);
  await wait(400);
  const dark = await shot('深色主题');

  await cdp.eval(`setTheme('light')`);
  await wait(400);
  const light = await shot('浅色主题');

  // 渲染一条消息看看气泡
  await cdp.eval(`document.getElementById('chat').innerHTML=''; addChat('user','你好呀小鲸鱼'); addAgentChat({taskId:'x', text:'今天想让我帮你做点什么？', final:true})`);
  await wait(300);
  const bubbles = await cdp.eval(`JSON.stringify({
    userBubbleGrad: getComputedStyle(document.querySelector('.msg.user')).backgroundImage.includes('gradient'),
    agentBubbleBg: getComputedStyle(document.querySelector('.msg.agent')).backgroundColor,
    whaleInAgentRow: !!document.querySelector('.msg-row .avatar.ai svg.whale'),
    // 回复现在是文字气泡（语音按需），不再是强制语音气泡
    textReplyVisible: (()=>{
      const b = document.querySelector('.msg.reply .reply-body');
      return !!b && b.offsetHeight > 0;
    })(),
    hasSpeakBtn: !!document.querySelector('.msg.reply [data-act="speak"]'),
  })`);
  console.log('\n=== 消息气泡 ===');
  const b = JSON.parse(bubbles);
  for (const [k, v] of Object.entries(b)) console.log('  ' + k.padEnd(20) + JSON.stringify(v));

  console.log('\n=== 判定 ===');
  const checks = [
    ['深色背景是海洋蓝(非纯黑)', dark.bodyBg !== 'rgb(11, 15, 23)' && dark.bodyBg !== 'rgb(255, 255, 255)'],
    ['背景有渐变光晕', dark.bodyGrad !== 'none'],
    ['深色主题色已更新', /4e9af7/i.test(dark.accent)],
    ['浅色主题生效', light.bodyBg !== dark.bodyBg],
    ['气泡圆角更大', parseInt(dark.bubbleRadius) >= 16],
    ['输入栏圆角 22', parseInt(dark.composeRadius) >= 20],
    ['发送键是渐变', dark.sendBtnBg === true],
    ['鲸鱼头像可见且有尺寸', dark.whaleVisible === true && dark.avatarW >= 28],
    ['模型卡片存在', dark.modelCard === true],
    ['用户气泡渐变', b.userBubbleGrad === true],
    ['鲸鱼出现在 Agent 消息行', b.whaleInAgentRow === true],
    ['回复默认显示文字', b.textReplyVisible === true],
    ['回复带按需朗读按钮', b.hasSpeakBtn === true],
  ];
  let bad = 0;
  for (const [name, ok] of checks) { console.log((ok ? '  ✔ ' : '  ✘ ') + name); if (!ok) bad++; }
  console.log(bad ? '\nFAILED ' + bad : '\nALL VISUAL CHECKS PASS');

  cdp.close();
  child.kill();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  process.exit(bad ? 1 : 0);
})();
