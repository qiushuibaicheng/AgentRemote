'use strict';
// 统计 CSS 里仍然存在的 spacing / radius / font-size 字面量分布，回答"有没有 8px 网格/字阶"。
const fs = require('node:fs');
const path = require('node:path');
const HTML = fs.readFileSync(path.resolve(__dirname, '..', 'client', 'index.html'), 'utf8');
const HEAD = HTML.slice(0, HTML.indexOf('</style>'));
const CSSONLY = HEAD.replace(/\/\*[\s\S]*?\*\//g, ''); // 去掉注释，避免注释里的数字被统计

function hist(re, label, filter) {
  const c = new Map();
  for (const m of CSSONLY.matchAll(re)) {
    const v = parseFloat(m[1]);
    if (filter && !filter(v)) continue;
    c.set(v, (c.get(v) || 0) + 1);
  }
  const ents = [...c.entries()].sort((a, b) => a[0] - b[0]);
  console.log('\n== ' + label + ' ==');
  console.log(ents.map(([v, n]) => v + '(' + n + ')').join('  '));
  const onGrid = ents.filter(([v]) => v % 8 === 0 || v % 4 === 0).reduce((s, [, n]) => s + n, 0);
  const all = ents.reduce((s, [, n]) => s + n, 0);
  console.log(`落在 4/8 网格上的占比：${(onGrid / all * 100).toFixed(1)}%  (${onGrid}/${all})`);
}

hist(/font-size:\s*([\d.]+)px/g, 'font-size (px)');
hist(/border-radius:\s*([\d.]+)px/g, 'border-radius 顶层 (px)', v => v !== 999);
hist(/(?<!--[a-z])padding:\s*([\d.]+)px/g, 'padding 单值 (px)');
hist(/(?<!--[a-z])gap:\s*([\d.]+)px/g, 'gap (px)');
hist(/margin:\s*([\d.]+)px/g, 'margin 单值 (px)');
