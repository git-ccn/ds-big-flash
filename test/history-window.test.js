/* 提示词窗口的单测：不联网、不起 Electron、不花钱。
 *
 * 老大 2026 的指令：「不要这个 12 条了，不限制，你不是已经有压缩了嘛」。
 * 所以这里要钉死的不是某个具体数字，而是**三件事不能退回去**：
 *   A. 条数不再设上限（聊 300 轮也都在窗口里，只要字数没超）
 *   B. 真正的刹车是字数 —— 超过上限必须开始丢最旧的，否则 DeepSeek 会 400
 *   C. 丢的时候不能切出「以 assistant 开场」的窗口（她自说自话，模型会顺着编）
 *
 * 跑法：node test/history-window.test.js
 */
'use strict';
const win = require('../agent/history-window');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

/* 造 n 轮对话，每条正文 = 前缀 + len 个 x */
function turn(n, len) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = 'x'.repeat(len || 10);
    out.push({ role: 'user', content: 'u' + i + t, at: i });
    out.push({ role: 'assistant', content: 'a' + i + t, at: i });
  }
  return out;
}

/* ------------------------------------------------------- A. 条数不设限 */
{
  const list = turn(150);                       // 300 条，远超过从前的 12
  const out = win.trim(list, win.MAX_CHARS);
  ok('150 轮（300 条）短消息一条都不丢', out.length === 300, String(out.length));
  ok('没超上限时原样返回同一个数组（不白白复制）', out === list);
}

/* --------------------------------------------------------- B. 字数才是刹车 */
{
  /* 每条 1000 字 × 100 条 ≈ 10 万字，必须裁到上限以下 */
  const list = turn(50, 1000);
  const out = win.trim(list, win.MAX_CHARS);
  const chars = out.reduce((n, m) => n + m.content.length + 16, 0);
  ok('超上限时裁到上限以内', chars <= win.MAX_CHARS, String(chars));
  ok('裁完还有内容（没清空）', out.length >= win.MIN_KEEP, String(out.length));
  ok('丢掉的是最旧的：最后一条是最后那轮她的话', /^a49/.test(out[out.length - 1].content), out[out.length - 1].content.slice(0, 6));

  /* 真的丢了，不是原样端回来 —— 起点必须往后挪过 */
  const firstNo = parseInt(String(out[0].content).slice(1), 10);
  ok('保留区间的起点在中间（前面确实被丢了）', firstNo > 0 && out.length < list.length, String(firstNo) + ' / ' + out.length);

  /* 上限可以外部指定 —— 32000 是个默认值，不是写死的真理 */
  const small = win.trim(turn(20), 400);
  ok('传小上限也会生效', small.length < 40, String(small.length));
  const big = win.trim(turn(20), 10 * 1000 * 1000);
  ok('上限给得很大就一条不丢', big.length === 40, String(big.length));
}

/* --------------------------------------------- C. 不许以 assistant 开场 */
{
  /* 造一条超长的 assistant，逼得裁完之后窗口头就是她的话 */
  const list = [
    { role: 'user', content: '短' },
    { role: 'assistant', content: 'y'.repeat(5000) },
    { role: 'user', content: 'z'.repeat(5000) },
    { role: 'assistant', content: 'w' },
  ];
  const out = win.trim(list, 6000);
  ok('裁完的第一条是 user，不是 assistant', out[0] && out[0].role === 'user', out[0] && out[0].role);
  ok('没有把窗口清空', out.length >= 1, String(out.length));
}

/* ------------------------------------------------------------ D. 边界 */
{
  ok('空数组不炸', Array.isArray(win.trim([], 100)) && win.trim([], 100).length === 0);
  ok('非数组不炸', Array.isArray(win.trim(null, 100)) && win.trim(null, 100).length === 0);
  ok('只有一条时原样留着', win.trim([{ role: 'assistant', content: 'y'.repeat(9999) }], 10).length === 1);
  ok('content 缺失当成空串（不 NaN）', win.trim([{ role: 'user' }, { role: 'assistant' }], 100).length === 2);
  ok('maxChars 传 0 时退回默认上限', win.trim(turn(3), 0).length === 6);
  ok('maxChars 传负数是默认上限不是「全丢」', win.trim(turn(3), -1).length === 6);
}

/* ------------------------------------- E. 和 memory 的分工没被改坏 */
{
  /* 窗口裁掉的东西必须还在 mem 里 —— 这是「丢也不是真丢」的前提。
     这里只验接口约定：memory 的 recent 能收下任意条正文。 */
  const agentMemory = require('../agent/memory');
  const mem = agentMemory.createMemory({ dir: require('os').tmpdir() + '/ds-hw-' + process.pid, keepRecent: 4 });
  for (let i = 0; i < 30; i++) mem.push(i % 2 ? 'assistant' : 'user', '第' + i + '句');
  ok('memory 能把窗口挤掉的正文都收下', mem.recentSnapshot().length >= 1, String(mem.recentSnapshot().length));
  ok('memory 认为这时候该压缩了（不然 recent 会无限涨）', mem.needsCompact() === true);
}

console.log('');
console.log((bad ? 'FAIL ' : 'pass ') + '共 ' + total + ' 项，失败 ' + bad + ' 项');
process.exit(bad ? 1 : 0);
