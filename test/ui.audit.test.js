'use strict';
/**
 * RED/GREEN 纪律用的行为锁：把本轮设计审计里"客观可判"的问题写成断言。
 *
 * 这组测试当前**应当失败**——它描述的是修复完成后应有的事实（期望态），
 * 现有 UI 满足不了。修复实现后再跑一次，应当全绿。
 *
 * 只做静态读取（不依赖服务/浏览器），所以能稳定在 CI / 任意机器上跑。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'client', 'index.html'), 'utf8');
const HEAD = HTML.slice(0, HTML.indexOf('</style>'));

/** 取某条 CSS 规则的声明体。selector 用【纯文本】传，例如 ruleBody('.btn')。 */
function ruleBody(plainSelector) {
  const esc = plainSelector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(?:^|[}\\r\\n,])\\s*' + esc + '\\s*\\{([^}]*)\\}', 'm');
  const m = HEAD.match(re);
  return m ? m[1] : null;
}
// 自检：helper 本身不能是"永远返回 null"的哑函数，否则下面的断言全是假红。
assert.ok(ruleBody('nav'), 'ruleBody 自检失败：连 nav 都取不到，测试基建坏了');

/** 页面上真实出现过的 font-size 字面量集合（px）。 */
function fontSizes() {
  const out = new Set();
  for (const m of HEAD.matchAll(/font-size:\s*([\d.]+)px/g)) out.add(parseFloat(m[1]));
  return out;
}

/** 页面上真实出现过的 border-radius 字面量（px，忽略 999px 胶囊）。 */
function radii() {
  const out = new Set();
  for (const m of HEAD.matchAll(/border-radius:\s*([\d.]+)px/g)) out.add(parseFloat(m[1]));
  return out;
}

test('截图脚本注入的安全区变量必须被 CSS 真正消费（否则刘海/手势条模拟是假的）', () => {
  assert.match(HEAD, /var\(--safe-top/, 'CSS 里没有任何地方读 --safe-top；mobile-shot.js 注入它等于无效，刘海区模拟不成立');
  assert.match(HEAD, /var\(--safe-bottom/, '底部手势条安全区未被消费');
});

test('底部导航高度必须大于 main 为其预留的 padding-bottom（否则内容会被导航压住）', () => {
  const nav = ruleBody('nav');
  const mainChat = ruleBody('main.chat-mode');
  const mainPlain = ruleBody('main');
  assert.ok(nav && mainChat && mainPlain, '找不到 nav / main / main.chat-mode 规则');
  assert.match(nav, /padding-bottom:\s*calc\(\s*var\(--safe-bottom\)\s*\+\s*[\d.]+px\s*\)/,
    'nav 的下内边距必须写成 calc(var(--safe-bottom) + Npx)');
  const navPadB = Number(/padding-bottom:\s*calc\(\s*var\(--safe-bottom\)\s*\+\s*([\d.]+)px/.exec(nav)[1]);
  const navBtnH = Number(/min-height:\s*([\d.]+)px/.exec(ruleBody('nav button') || '')?.[1] || 52);
  // 导航实际高度 = 按钮最小高度 + 上下内边距（上内边距取 nav 的 padding-top 变量值，缺省 4）
  const navTop = Number(/padding-top:\s*var\(--s(\d)\)/.exec(nav)?.[1] || 1);
  const navH = navBtnH + navTop * 4 + navPadB;
  for (const [name, body] of [['main', mainPlain], ['main.chat-mode', mainChat]]) {
    const m = /padding-bottom:\s*calc\(\s*var\(--safe-bottom\)\s*\+\s*(var\(--nav-h\)|[\d.]+px)\s*\)/.exec(body)
      || /padding:\s*[^;]*?calc\(\s*var\(--safe-bottom\)\s*\+\s*(var\(--nav-h\)|[\d.]+px)\s*\)/.exec(body);
    assert.ok(m, `${name} 的 padding-bottom 没有为导航留位`);
    const reserved = m[1] === 'var(--nav-h)'
      ? Number(/--nav-h:\s*([\d.]+)px/.exec(HEAD)?.[1] || NaN)
      : Number(m[1].replace('px', ''));
    assert.ok(Number.isFinite(reserved), '--nav-h 未定义或不是 px');
    assert.ok(reserved >= navH,
      `${name} 预留 ${reserved}px，导航实际约 ${navH}px：内容会被导航压住 ${navH - reserved}px`);
  }
});

test('字形不超过一套 6 级字阶（当前有 18 个不同 px 值）', () => {
  const sizes = [...fontSizes()].sort((a, b) => a - b);
  assert.ok(sizes.length <= 6, `font-size 出现了 ${sizes.length} 级：${sizes.join('/')}，这不是字阶，是随手写`);
});

test('圆角不超过一套 4 级标尺（当前 8/9/10/11/12/14/16/18/22 混杂）', () => {
  const rs = [...radii()].sort((a, b) => a - b);
  assert.ok(rs.length <= 4, `border-radius 出现了 ${rs.length} 级：${rs.join('/')}`);
});

test('主/次/危险按钮必须用同一套最小高度与内边距（当前 min-height 36/42/44 + padding 6/8/9 打架）', () => {
  const btn = ruleBody('.btn');
  assert.ok(btn, '找不到 .btn 规则');
  assert.match(btn, /min-height:\s*44px/, '.btn 没有钉死 44px 触控高度');
});

test('聊天里 Agent 的正文不该用等宽字体（正文是给读的，不是给解析的）', () => {
  const body = ruleBody('.msg.agent,.msg.ok,.msg.err,.msg.warn,.msg.filemsg');
  assert.ok(body, '找不到 .msg.agent 规则组');
  assert.doesNotMatch(body, /monospace/, 'Agent 正文用的是 ui-monospace，中文正文会变成终端输出质感');
});

test('空状态必须给出下一步动作（当前 .empty 只有一行灰字 + 图标）', () => {
  assert.match(HTML, /class="empty[^"]*"[^]*?<(button|a)[^>]*>/, '空状态里没有可点的下一步按钮');
});

test('工具类图标不应出现裸 emoji（系统图标是线性 SVG，混排立刻显廉价）', () => {
  // 屏幕页的缩放开关曾把 🔍 直接写进 <button>，已改为线性 SVG。
  // 注意：欢迎引导卡片里的 📁🔍📝 是「内容示例」的装饰图标，
  // 不是工具控件，且位于 data-say 卡片内——这类不算违规。
  // 只查彩色 emoji（📁🔍📝 这类）。✕ ↑ ↓ 是线性符号，属于正常的图标字形，不算违规。
  const toolButtons = HTML.match(/<button[^>]*\bid="[^"]*"[^>]*>[\s\S]{0,80}?<\/button>/g) || [];
  const offenders = toolButtons.filter(b => !b.includes('data-say=') && /\p{Extended_Pictographic}/u.test(b));
  assert.deepStrictEqual(offenders, [], `工具按钮里出现 emoji：${offenders.map(s => s.slice(0, 90)).join(' | ')}`);
});

test('applyTheme 不应弹 toast（每次恢复主题都会闪提示，像调试版）', () => {
  const m = /function applyTheme\([\s\S]*?\n\}/.exec(HTML);
  assert.ok(m, '找不到 applyTheme');
  assert.doesNotMatch(m[0], /toast\(/, 'applyTheme 里弹 toast');
});
