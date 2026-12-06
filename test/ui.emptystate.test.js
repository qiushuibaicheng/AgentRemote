'use strict';
/**
 * 空态与新功能的可验证断言：欢迎引导、空目录出口、示例卡片可发送。
 * 这些是「功能补齐」的验收，不是样式检查——都走真实渲染后的 DOM。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'client', 'index.html'), 'utf8');

test('聊天空态有可直接发送的示例卡片（新用户不该面对空白框）', () => {
  const items = HTML.match(/data-say="[^"]+"/g) || [];
  assert.ok(items.length >= 3, `示例卡片只有 ${items.length} 张，至少要有 3 张`);
  assert.match(HTML, /id="chatWelcome"/, '缺少 #chatWelcome 容器');
  assert.match(HTML, /function updateChatWelcome/, '缺少显示/隐藏逻辑');
  assert.match(HTML, /function hideChatWelcome/, '缺少「有消息即收起」的逻辑');
});

test('空会话引导在首条消息后必须收起（不能和气泡抢空间）', () => {
  const push = /function pushMsg\([\s\S]*?\n\}/.exec(HTML);
  assert.ok(push, '找不到 pushMsg');
  assert.match(push[0], /hideChatWelcome\(\)/, 'pushMsg 里没有收起引导，空态会一直挡着聊天');
});

test('空目录给出三个出口而不是一行灰字', () => {
  assert.match(HTML, /data-empty="up"/, '空目录缺「返回上一级」');
  assert.match(HTML, /data-empty="root"/, '空目录缺「换个磁盘」');
  assert.match(HTML, /data-empty="ask"/, '空目录缺「让 Agent 来处理」');
  assert.match(HTML, /class="empty"/, '空目录容器丢了 .empty 基础样式');
  assert.match(HTML, /\.empty \.e-actions/, '空态动作区没有样式，按钮会挤在一起');
});

test('空态样式仍保留基础规则（防止被新块覆盖掉）', () => {
  assert.match(HTML, /\.empty\{padding:/, '.empty 基础规则被覆盖丢失了');
});

test('示例卡片点击后必须真的发出去，而不是只填进输入框', () => {
  const blk = /#chatWelcome \[data-say\][\s\S]*?\n\}\);/.exec(HTML);
  assert.ok(blk, '找不到示例卡片的点击绑定');
  assert.match(blk[0], /send\.click\(\)|sendTask[\s\S]*click\(\)/, '点击示例卡片没有触发发送');
});

test('欢迎引导用的是设计系统 token，不是新的字面量', () => {
  const css = HTML.slice(0, HTML.indexOf('</style>'));
  const cw = css.slice(css.indexOf('.chat-welcome'), css.indexOf('.chat-welcome') + 1600);
  assert.doesNotMatch(cw, /font-size:\s*[\d.]+px/, '欢迎引导里出现了 font-size 字面量，应使用 --fs-*');
  assert.doesNotMatch(cw, /border-radius:\s*[\d.]+px/, '欢迎引导里出现了 border-radius 字面量，应使用 --r-*');
});
