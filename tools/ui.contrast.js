'use strict';
/**
 * 对比度审计：按 WCAG 2.1 计算三套主题里所有实际用到的 前景/背景 组合。
 * 只读 CSS 里的 hex/rgba，不依赖浏览器。产物：终端表格。
 */
const fs = require('node:fs');
const path = require('node:path');
const HTML = fs.readFileSync(path.resolve(__dirname, '..', 'client', 'index.html'), 'utf8');
const HEAD = HTML.slice(0, HTML.indexOf('</style>'));

function hex2rgb(h) {
  h = h.replace('#', '');
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function lum([r, g, b]) {
  const f = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function ratio(fg, bg) {
  const a = lum(fg), b = lum(bg);
  return ((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05));
}

// 从某个主题块里抽出所有 --token:#hex
function tokens(block) {
  const t = {};
  for (const m of block.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,6})/g)) t[m[1]] = m[2];
  return t;
}
function themeBlock(name) {
  const re = name === 'dark' ? /^:root\{([\s\S]*?)\n\}/m : new RegExp('^:root\\[data-theme="' + name + '"\\]\\{([\\s\\S]*?)\\n\\}', 'm');
  const m = HEAD.match(re);
  return m ? m[1] : '';
}

const themes = { dark: tokens(themeBlock('dark')), light: tokens(themeBlock('light')), warm: tokens(themeBlock('warm')) };

// [前景 token, 背景 token, 用途, 字号]
const pairs = [
  ['--muted', '--bg', '次要文字(说明/时间戳) on 页面底色', 11],
  ['--muted', '--surface', '次要文字 on 卡片', 11.5],
  ['--muted', '--surface2', '次要文字 on 次级面', 11.5],
  ['--fg2', '--surface', 'Agent 气泡正文', 15],
  ['--fg2', '--bg', '正文 on 页面底色', 15],
  ['--fg', '--surface', '主要文字 on 卡片', 15],
  ['--line2', '--bg', '分隔线/箭头', 0],
  ['--line', '--surface', '卡片描边', 0],
  ['--danger', '--bg', '危险按钮文字', 15],
  ['--ok', '--bg', '连接成功状态', 12],
  ['--warn', '--bg', '警告', 13],
];

const out = [];
for (const [fgTok, bgTok, use, px] of pairs) {
  const row = { use, size: px };
  for (const [name, t] of Object.entries(themes)) {
    const f = t[fgTok], b = t[bgTok];
    row[name] = f && b ? +ratio(hex2rgb(f), hex2rgb(b)).toFixed(2) : null;
  }
  out.push(row);
}

// 打印成对齐的表
const pad = (s, n) => String(s).padEnd(n);
console.log(pad('用途', 34) + pad('字号', 6) + pad('dark', 8) + pad('light', 8) + 'warm');
for (const r of out) {
  console.log(pad(r.use, 34) + pad(r.size || '-', 6) + pad(r.dark, 8) + pad(r.light, 8) + r.warm);
}
console.log('\nWCAG AA：正文 ≥4.5，大字(≥18.66px bold / ≥24px) ≥3，非文字 UI ≥3');
for (const r of out) {
  for (const k of ['dark', 'light', 'warm']) {
    const v = r[k];
    if (v == null) continue;
    const need = r.size === 0 ? 3 : r.size >= 24 ? 3 : r.size >= 18.66 ? 3 : 4.5;
    if (v < need) console.log(`  ✗ ${k}: ${r.use} = ${v} (需要 ${need})`);
  }
}
