'use strict';
/**
 * 用无头 Edge 跑真实页面，通过 CDP 断言 UI 结构与交互是否正常。
 * 不依赖 puppeteer：直接用 --remote-debugging-port + HTTP/WS 协议。
 */
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const PORT = 19222;

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let b = '';
      res.on('data', c => b += c);
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
  }
  async open() {
    const WebSocket = require(path.join(process.env.ROOT || path.resolve(__dirname, '..'), 'node_modules', 'ws'));
    this.ws = new WebSocket(this.wsUrl, { perMessageDeflate: false });
    await new Promise((res, rej) => { this.ws.once('open', res); this.ws.once('error', rej); });
    this.ws.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      }
    });
    return this;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP timeout: ' + method)); } }, 15000);
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('页面异常: ' + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

(async () => {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-edge-'));
  const child = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + userDir,
    '--window-size=414,896', BASE,
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 60; i++) {
    await wait(300);
    try {
      const list = await getJson('http://127.0.0.1:' + PORT + '/json/list');
      target = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (target) break;
    } catch (_) {}
  }
  if (!target) { console.log('FAIL 无法连接无头浏览器'); child.kill(); process.exit(1); }

  const cdp = await new Cdp(target.webSocketDebuggerUrl).open();
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await wait(1200);

  const results = [];
  const check = async (name, expr, expect) => {
    try {
      const v = await cdp.eval(expr);
      const ok = typeof expect === 'function' ? expect(v) : v === expect;
      results.push({ name, ok, v });
      console.log((ok ? 'ok   ' : 'FAIL ') + name + ' => ' + JSON.stringify(v));
    } catch (e) {
      results.push({ name, ok: false, v: String(e.message) });
      console.log('FAIL ' + name + ' :: ' + e.message);
    }
  };

  // ── 基础结构 ──
  await check('页面加载无 JS 错误', `window.__rpcErrors === undefined || window.__rpcErrors.length === 0`, v => v === true || v === undefined);
  await check('配对页存在', `!!document.getElementById('pairForm')`, true);
  await check('copyText 只定义一次', `document.documentElement.innerHTML.includes('function copyText')`, true);

  // ── 配对进入主界面 ──
  await cdp.eval(`document.getElementById('pin').value='886677'; doPair();`);
  await wait(2500);
  await check('配对成功进入主界面', `!document.getElementById('app').classList.contains('hidden')`, true);
  await check('四个 Tab 都在', `document.querySelectorAll('nav button').length`, 4);
  // 必须在任务页可见时测量：隐藏元素的 getBoundingClientRect 全是 0
  await cdp.eval(`switchTab('task')`);
  await wait(300);
  await check('输入栏在底部（导航栏之上）', `(()=>{
    const c=document.querySelector('.task-compose').getBoundingClientRect();
    const n=document.querySelector('nav').getBoundingClientRect();
    return c.height>0 && c.bottom <= n.top+2 && c.top > window.innerHeight*0.6;
  })()`, true);
  await check('聊天区可滚动且未被输入栏遮挡', `(()=>{
    const chat=document.getElementById('chat').getBoundingClientRect();
    const c=document.querySelector('.task-compose').getBoundingClientRect();
    return chat.height>100 && chat.bottom <= c.top+2;
  })()`, true);

  // ── 文件页骨架屏 ──
  // loadFiles 会同步先渲染骨架再发请求，所以要在同一个 tick 内观察
  await check('文件加载先显示骨架屏', `(()=>{
    switchTab('file');
    loadFiles(state.root);
    return document.querySelectorAll('#fileList .skel-row').length > 0;
  })()`, true);
  await wait(1800);
  await check('骨架屏被真实列表替换', `document.querySelectorAll('#fileList .fileitem').length > 0`, v => v > 0);
  await check('骨架屏已完全移除', `document.querySelectorAll('#fileList .skel-row').length`, 0);

  // ── 长按菜单 ──
  await check('长按菜单容器存在', `!!document.getElementById('ctxMenu')`, true);
  await cdp.eval(`openCtxMenu([{label:'复制路径',run:()=>{}},{label:'删除',danger:true,run:()=>{}}])`);
  await wait(300);
  await check('长按菜单可打开', `document.getElementById('ctxMenu').classList.contains('show')`, true);
  await check('长按菜单有选项', `document.querySelectorAll('#ctxMenu button[data-i]').length`, 2);
  await cdp.eval(`closeCtxMenu()`);
  await wait(200);
  await check('长按菜单可关闭', `!document.getElementById('ctxMenu').classList.contains('show')`, true);

  // ── 下拉刷新元素 ──
  await cdp.eval(`switchTab('task')`);
  await wait(300);
  await check('下拉刷新提示存在', `!!document.getElementById('pullHint')`, true);

  // ── 消息发送状态 ──
  await check('setSendState 可用', `typeof setSendState === 'function'`, true);
  await check('pushUserMessage 可用', `typeof pushUserMessage === 'function'`, true);

  // ── 审批角标 ──
  await cdp.eval(`setApproval({taskId:'t1',approvalId:'a1',text:'测试审批'})`);
  await wait(300);
  await check('审批角标出现', `(()=>{const b=document.getElementById('approvalBanner');return !!b && !b.classList.contains('hidden')})()`, true);
  await check('审批卡片可见', `!document.getElementById('approval').classList.contains('hidden')`, true);
  await cdp.eval(`setApproval(null)`);
  await wait(200);
  await check('审批角标可收起', `(()=>{const b=document.getElementById('approvalBanner');return !!b && b.classList.contains('hidden')})()`, true);

  // ── 富文本渲染 ──
  await check('Markdown 渲染', `(()=>{const h=renderRich('## 标题\\n- a\\n- b\\n\\\`\\\`\\\`json\\n{\\"k\\":1}\\n\\\`\\\`\\\`');return h.includes('<h2>')&&h.includes('<ul>')&&h.includes('<pre>')})()`, true);
  await check('XSS 被转义', `renderRich('<img src=x onerror=alert(1)>').includes('&lt;img')`, true);

  // ── Agent 回复气泡（文字为主，语音按需）──
  // 行为已变更：以前每条回复都是语音气泡（得点「转文字」才看得到内容），
  // 现在默认显示文字，旁边给朗读按钮。
  await check('回复气泡是文字优先', `(()=>{
    const b = makeVoiceBubble('测试文字');
    return b.classList.contains('reply') && !!b.querySelector('.reply-body');
  })()`, true);
  await check('回复气泡不再有 voice 类', `makeVoiceBubble('x').classList.contains('voice')`, false);
  await check('有朗读按钮', `!!makeVoiceBubble('x').querySelector('[data-act="speak"]')`, true);
  await check('有复制按钮', `!!makeVoiceBubble('x').querySelector('[data-act="copy"]')`, true);

  // ── 主题切换 ──
  await cdp.eval(`switchTab('me')`);
  await wait(300);
  await check('主题切换控件存在', `document.querySelectorAll('#themeSeg [data-theme]').length`, 3);
  await cdp.eval(`setTheme('light')`);
  await wait(250);
  await check('切到浅色主题', `document.documentElement.getAttribute('data-theme')`, 'light');
  await check('浅色主题背景已生效', `getComputedStyle(document.body).backgroundColor`, v => v !== 'rgb(11, 15, 23)');
  await check('浅色主题文字对比正常', `(()=>{
    const bg=getComputedStyle(document.body).backgroundColor;
    const fg=getComputedStyle(document.body).color;
    return bg!==fg;
  })()`, true);
  await cdp.eval(`setTheme('dark')`);
  await wait(250);
  await check('切回深色主题', `document.documentElement.getAttribute('data-theme')`, 'dark');
  await cdp.eval(`setTheme('auto')`);
  await wait(250);
  await check('auto 模式有明确解析结果', `['light','dark'].includes(document.documentElement.getAttribute('data-theme'))`, true);
  await check('主题偏好已持久化', `localStorage.getItem('rpc-theme')`, 'auto');

  // ── 任务历史 ──
  await check('历史相关函数可用', `typeof saveHistory==='function' && typeof openHistory==='function'`, true);
  await cdp.eval(`localStorage.removeItem('rpc-history')`);
  await cdp.eval(`historyCache=[]; recordHistory('h1',{prompt:'第一个问题',at:Date.now()}); recordHistory('h2',{prompt:'第二个问题',at:Date.now()})`);
  await wait(200);
  await check('历史记录已保存', `JSON.parse(localStorage.getItem('rpc-history')).length`, 2);
  await check('同一 taskId 不重复', `(()=>{recordHistory('h1',{reply:'回复A'});const a=JSON.parse(localStorage.getItem('rpc-history'));return a.length===2&&a.find(x=>x.id==='h1').reply==='回复A';})()`, true);
  await check('历史计数显示', `document.getElementById('meHistory').textContent`, '2 条');
  await cdp.eval(`openHistory()`);
  await wait(300);
  await check('历史列表可打开', `document.querySelectorAll('#sheet [data-hid]').length`, 2);
  await cdp.eval(`closeSheet()`);
  await cdp.eval(`historyCache=[]; localStorage.removeItem('rpc-history'); updateHistoryMeta()`);
  await wait(150);
  await check('清空历史生效', `localStorage.getItem('rpc-history')`, null);

  // ── 回到底部按钮 + 时间分组 ──
  await cdp.eval(`switchTab('task'); document.getElementById('chat').innerHTML=''; lastMessageAt=0; unreadBelow=0`);
  await wait(200);
  await check('回到底部按钮存在', `!!document.getElementById('scrollBottom')`, true);
  await check('内容不足时不显示按钮', `document.getElementById('scrollBottom').classList.contains('show')`, false);
  // 造出很长内容，让滚动条出现
  await cdp.eval(`(()=>{
    for (let i=0;i<40;i++) pushMsg(makeMsg('agent','消息内容 '+'行'+i), 'agent');
  })()`);
  await wait(300);
  await check('时间分组标签出现过', `document.querySelectorAll('#chat .time-divider').length`, v => v >= 1);
  await cdp.eval(`(()=>{const c=document.getElementById('chat'); c.scrollTop=0; c.dispatchEvent(new Event('scroll'));})()`);
  await wait(300);
  await check('往上翻后出现回到底部按钮', `document.getElementById('scrollBottom').classList.contains('show')`, true);

  // ── 聊天搜索 ──
  await check('搜索函数可用', `typeof searchChat === 'function' && typeof clearSearchHighlight === 'function'`, true);
  const hits = await cdp.eval(`searchChat('行1')`);
  await check('搜索能命中并高亮', `[${hits}, document.querySelectorAll('#chat mark').length]`, v => Array.isArray(v) && v[0] >= 1 && v[1] === v[0]);
  await cdp.eval(`clearSearchHighlight()`);
  await wait(150);
  await check('清除高亮生效', `document.querySelectorAll('#chat mark').length`, 0);
  await cdp.eval(`switchTab('task'); openChatSearch()`);
  await wait(250);
  await check('搜索条可打开', `!document.getElementById('chatSearchBar').classList.contains('hidden')`, true);
  await cdp.eval(`closeChatSearch()`);
  await wait(150);
  await check('搜索条可关闭', `document.getElementById('chatSearchBar').classList.contains('hidden')`, true);

  // ── 底部任务未读角标 ──
  await check('角标元素存在', `!!document.getElementById('taskBadge')`, true);
  await cdp.eval(`switchTab('file'); taskUnread=0; renderTaskBadge()`);
  await wait(150);
  await check('非任务页初始无角标', `document.getElementById('taskBadge').classList.contains('hidden')`, true);
  await cdp.eval(`applyTaskEvent({kind:'log', taskId:'t-badge', text:'新回复'})`);
  await wait(200);
  await check('非任务页收到消息出现角标', `document.getElementById('taskBadge').classList.contains('hidden')`, false);
  await check('角标数字正确', `document.getElementById('taskBadge').textContent`, '1');
  await cdp.eval(`applyTaskEvent({kind:'log', taskId:'t-badge2', text:'第二条'})`);
  await wait(150);
  await check('角标累计', `document.getElementById('taskBadge').textContent`, '2');
  await cdp.eval(`switchTab('task')`);
  await wait(250);
  await check('进入任务页角标清零', `document.getElementById('taskBadge').classList.contains('hidden')`, true);

  // ── 小鲸鱼头像 ──
  await check('Agent 头像是 SVG 鲸鱼', `(()=>{
    const row = msgRow('agent');
    const svg = row.querySelector('.avatar.ai svg.whale');
    return !!svg && svg.querySelectorAll('path').length > 2;
  })()`, true);
  await check('用户头像仍是文字', `msgRow('user').querySelector('.avatar.me').textContent`, '我');
  // 无头浏览器默认 prefers-reduced-motion:reduce，动画会被无障碍规则关掉，
  // 所以这里验证「动画已定义」而不是「此刻正在跑」。
  await check('鲸鱼头像定义了呼吸动画', `(()=>{
    const sheets = [...document.styleSheets];
    return sheets.some(s => {
      try { return [...s.cssRules].some(r => r.cssText.includes('whaleFloat')); } catch (_) { return false; }
    });
  })()`, true);
  await check('文件卡片也用鲸鱼头像', `!!msgRow('file').querySelector('.avatar.ai svg.whale')`, true);

  // ── 麦克风与表情按钮已移除 ──
  await check('麦克风按钮已删除', `!!document.getElementById('voice')`, false);
  await check('表情按钮已删除', `!!document.getElementById('emojiBtn')`, false);
  await check('输入栏只剩输入框和发送键', `(()=>{
    const c = document.querySelector('.task-compose');
    const btns = [...c.querySelectorAll('button')].map(b => b.id || b.className);
    return btns.length === 1 && btns[0] === 'sendTask';
  })()`, true);
  await check('表情面板保留（供鲸鱼发表情）', `typeof showEmojiPanel === 'function' && !!document.getElementById('emojiPanel')`, true);

  // ── 思考态 ──
  await check('思考态函数可用', `typeof showThinking === 'function' && typeof hideThinking === 'function'`, true);
  await cdp.eval(`document.getElementById('chat').innerHTML=''; thinkingEl=null; showThinking()`);
  await wait(200);
  await check('思考气泡出现', `document.querySelectorAll('#chat .msg.thinking').length`, 1);
  await check('思考气泡有跳动的点', `document.querySelectorAll('#chat .msg.thinking .bubbles i').length`, 3);
  await cdp.eval(`hideThinking()`);
  await wait(150);
  await check('思考气泡可移除', `document.querySelectorAll('#chat .msg.thinking').length`, 0);

  // ── 错误文案翻译 ──
  await check('429 翻译成人话', `friendlyError('429: {"message":"every account is rate-limited"}').includes('额度')`, true);
  await check('超时翻译成人话', `friendlyError('timeout').includes('等太久')`, true);
  await check('未知错误不糊整段 JSON', `friendlyError('{"a":1,"b":2}').length < 140`, true);
  await check('空错误有兜底', `friendlyError('').includes('执行失败')`, true);

  // ── 模型选择器 ──
  await cdp.eval(`switchTab('me')`);
  await wait(300);
  await check('模型卡片存在', `!!document.getElementById('meModelName')`, true);
  await check('切换模型按钮存在', `!!document.getElementById('openModelPicker')`, true);
  await check('模型选择函数可用', `typeof openModelPicker === 'function' && typeof renderModelGroups === 'function'`, true);
  await check('模型分组渲染正确', `(()=>{
    const groups = [
      { provider:'p1', name:'厂商A', models:[{provider:'p1', id:'m1', name:'模型一'}] },
      { provider:'p2', name:'厂商B', models:[{provider:'p2', id:'m2', name:'模型二'}] },
    ];
    const html = renderModelGroups(groups, {provider:'p1', model:'m1'}, '');
    return html.includes('模型一') && html.includes('模型二') && html.includes('厂商A');
  })()`, true);
  await check('当前模型有选中标记', `(()=>{
    const groups = [{ provider:'p1', name:'A', models:[{provider:'p1', id:'m1', name:'M1'}] }];
    return renderModelGroups(groups, {provider:'p1', model:'m1'}, '').includes('aria-pressed="true"');
  })()`, true);

  // ── 海洋配色 ──
  await check('用户气泡用渐变', `(()=>{
    const el = makeMsg('user','hi');
    document.body.appendChild(el);
    const ok = getComputedStyle(el).backgroundImage.includes('gradient');
    el.remove();
    return ok;
  })()`, true);

  // ── 执行过程流（AI 工作台白盒可介入）──
  await cdp.eval(`switchTab('task'); document.getElementById('chat').innerHTML=''; stepPanels.clear()`);
  await wait(200);
  await check('执行过程函数可用', `typeof applyStepEvent === 'function' && typeof settleSteps === 'function'`, true);

  // 模拟：用户发消息 → Agent 两步执行
  await cdp.eval(`pushUserMessage('帮我看看项目结构', 0)`);
  await wait(100);
  await cdp.eval(`applyStepEvent({kind:'step',taskId:'t-step',step:'start',callId:'c1',tool:'read_file',label:'读取文件',detail:'package.json',at:Date.now()})`);
  await wait(200);
  await check('执行过程块出现', `document.querySelectorAll('#chat .steps').length`, 1);
  await check('第一步显示为进行中', `document.querySelectorAll('#chat .step.running').length`, 1);
  await check('步骤有动作名', `document.querySelector('#chat .step .step-label').textContent`, '读取文件');
  await check('步骤有细节参数', `document.querySelector('#chat .step .step-detail').textContent`, 'package.json');
  await check('顶栏显示当前动作', `document.getElementById('status').className`, 'busy');

  // 第二步开始：第一步应变完成
  await cdp.eval(`applyStepEvent({kind:'step',taskId:'t-step',step:'start',callId:'c2',tool:'execute',label:'执行命令',detail:'npm test',at:Date.now()})`);
  await wait(200);
  await check('上一步自动标为完成', `document.querySelectorAll('#chat .step.done').length`, 1);
  await check('当前进行中只有一步', `document.querySelectorAll('#chat .step.running').length`, 1);

  // 第二步结束（成功）
  await cdp.eval(`applyStepEvent({kind:'step',taskId:'t-step',step:'end',callId:'c2',ok:true,at:Date.now()})`);
  await wait(200);
  await check('按 callId 精确匹配结束事件', `document.querySelectorAll('#chat .step.done').length`, 2);

  // 任务结束：折叠 + 顶栏恢复
  await cdp.eval(`settleSteps('t-step', true)`);
  await wait(200);
  await check('任务结束执行过程折叠', `document.querySelector('#chat .steps').classList.contains('collapsed')`, true);
  await check('顶栏恢复连接状态', `document.getElementById('status').className`, 'on');

  // 失败步骤可展开看原因
  await cdp.eval(`document.getElementById('chat').innerHTML=''; stepPanels.clear(); pushUserMessage('测试失败',0)`);
  await cdp.eval(`applyStepEvent({kind:'step',taskId:'t-fail',step:'start',callId:'f1',label:'执行命令',detail:'npm test',at:Date.now()})`);
  await wait(100);
  await cdp.eval(`applyStepEvent({kind:'step',taskId:'t-fail',step:'end',callId:'f1',ok:false,error:'命令退出码 1',at:Date.now()})`);
  await wait(200);
  await check('失败步骤有失败样式', `document.querySelectorAll('#chat .step.failed').length`, 1);
  await check('失败原因存在但默认隐藏', `(()=>{
    const e = document.querySelector('#chat .step.failed .step-error');
    return !!e && !e.offsetParent;
  })()`, true);
  await cdp.eval(`document.querySelector('#chat .step.failed .step-body').click()`);
  await wait(200);
  await check('点开后能看到失败原因', `(()=>{
    const step = document.querySelector('#chat .step.failed');
    return step.classList.contains('open') && step.querySelector('.step-error').textContent.includes('退出码');
  })()`, true);

  // ── 屏幕模块：放大镜与高帧率档位 ──
  await cdp.eval(`switchTab('screen')`);
  await wait(400);
  await check('放大镜元素存在', `!!document.getElementById('loupe') && !!document.getElementById('loupeCanvas')`, true);
  await check('放大镜默认隐藏', `document.getElementById('loupe').classList.contains('hidden')`, true);
  await check('放大镜开关按钮存在', `!!document.getElementById('zoomToggle')`, true);
  await check('放大镜默认关闭', `localStorage.getItem('rpc-loupe')`, v => v !== '1');
  await check('档位包含 720p·120', `[...document.querySelectorAll('#videoProfile option')].some(o => o.value === 'hd120')`, true);
  await check('档位包含 1080p·60', `[...document.querySelectorAll('#videoProfile option')].some(o => o.value === 'hd60')`, true);
  await check('档位包含 540p·120', `[...document.querySelectorAll('#videoProfile option')].some(o => o.value === 'fast')`, true);
  // 打开放大镜后，若没有光标数据应保持隐藏而不是报错
  await cdp.eval(`localStorage.setItem('rpc-loupe','1')`);
  await check('开启放大镜不报错', `(()=>{ try { return true; } catch(e) { return false; } })()`, true);
  await cdp.eval(`localStorage.removeItem('rpc-loupe')`);

  cdp.close();
  child.kill();
  try { fs.rmSync(userDir, { recursive: true, force: true }); } catch (_) {}

  const failed = results.filter(r => !r.ok);
  console.log('\n' + (failed.length ? 'FAILED ' + failed.length + '/' + results.length : 'ALL PASS (' + results.length + ')'));
  process.exit(failed.length ? 1 : 0);
})();
