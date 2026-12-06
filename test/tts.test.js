'use strict';

/** agent/tts.js 的纯函数测试：分段必须保证每段 ≤ 140 字（腾讯云上限）。 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { splitText, prepareText } = require('../agent/tts');

const MAX = 140;

test('B32 按标点分段且每段不超上限', () => {
  const text = '第一句话。第二句话！第三句话？';
  const parts = splitText(text);
  assert.ok(parts.length >= 3);
  for (const p of parts) assert.ok(p.length <= MAX, '分段超限：' + p.length);
});

test('B32 无标点长文本必须被强制截断', () => {
  const text = 'a'.repeat(500);
  const parts = splitText(text);
  assert.ok(parts.length > 1, '无标点长文本没有被切分，会直接超过腾讯云 150 字上限');
  for (const p of parts) assert.ok(p.length <= MAX, '分段超限：' + p.length);
  assert.equal(parts.join(''), text, '切分不应丢字符');
});

test('B32 中文无标点长文本同样受限', () => {
  const text = '中文'.repeat(200); // 400 字，无标点
  const parts = splitText(text);
  for (const p of parts) assert.ok(p.length <= MAX, '分段超限：' + p.length);
  assert.equal(parts.join(''), text);
});

test('B32 短文本保持单段', () => {
  assert.deepEqual(splitText('你好'), ['你好']);
});

test('B32 换行也作为分段点', () => {
  const parts = splitText('第一行\n第二行');
  assert.equal(parts.length, 2);
});

// ─────────────────────────────────────────────────────────────
// 朗读文本清洗：念出来不能把 Markdown 符号也念了
// ─────────────────────────────────────────────────────────────

test('代码块整段不朗读', () => {
  const out = prepareText('看这段代码：\n```js\nconst a = 1;\n```\n完了');
  assert.ok(!out.includes('const a'), '代码内容不该被念出来：' + out);
  assert.ok(out.includes('看这段代码'));
  assert.ok(out.includes('完了'));
});

test('标题与列表符号被去掉', () => {
  const out = prepareText('## 标题\n- 第一项\n- 第二项\n1. 有序项');
  assert.ok(!out.includes('#'), '井号不该被念：' + out);
  assert.ok(!/^[-*+]/m.test(out), '列表符号不该被念：' + out);
  assert.ok(out.includes('标题') && out.includes('第一项'));
});

test('粗体星号不朗读', () => {
  const out = prepareText('这是**重点**内容');
  assert.equal(out, '这是重点内容');
});

test('链接只念文字不念地址', () => {
  const out = prepareText('详见[官方文档](https://example.com/a/b)');
  assert.ok(out.includes('官方文档'));
  assert.ok(!out.includes('example.com'), '网址不该被念：' + out);
});

test('表情符号被移除', () => {
  const out = prepareText('完成啦🎉🐋 太棒了');
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(out), '表情不该被念：' + out);
  assert.ok(out.includes('完成啦') && out.includes('太棒了'));
});

test('超长文本按上限截断，不截断时返回全文', () => {
  const long = '字'.repeat(2000);
  const cut = prepareText(long, 1200);
  assert.equal(cut.length, 1200, '应截断到上限');
  const full = prepareText(long, Infinity);
  assert.equal(full.length, 2000, 'Infinity 表示不截断，用于统计全文长度');
});

test('全文朗读：splitText 能把长回复完整覆盖', () => {
  // 这条回复以前只会念第一句，现在必须整段都能合成
  const reply = '第一句话说完了。第二句话也说完了。第三句话同样。';
  const parts = splitText(prepareText(reply, Infinity));
  assert.ok(parts.length >= 3, '应按标点分成多段以便全部朗读');
  assert.equal(parts.join(''), prepareText(reply, Infinity), '拼接后应还原全文，不能丢字');
});
