'use strict';
/* 提示词窗口 —— 决定「每一轮发给模型的原文有多长」。
 *
 * 从前是按条数砍（12 条 ≈ 6 轮）。条数这把尺子的问题是：「嗯」和一条两千字的
 * 报错堆在一起，同样算两格 —— 而真正决定会不会把上下文塞爆的是**字数**，不是条数。
 * 所以这里改成按字数封顶，条数不设限（老大 2026 要的是「整场对话都留着」）。
 *
 * 为什么不能真写成 Infinity：上下文有物理上限，塞过头 DeepSeek 直接回 400，
 * 那时候她不是「记得多」，是一句话都回不出来。32000 字 ≈ 2 万 token，
 * 在 128K 窗口里留足了余量 —— 按一轮 60 字算能装 250 轮以上，
 * 正常聊一整天都碰不到这条线。
 *
 * 超了以后从**最旧的**开始丢。丢掉的不是没了：main.js 里每条 push 都同时进了
 * mem.recent，压缩后变成长期要点（见 agent/memory.js）。
 */

const MAX_CHARS = 32000;   // 字数上限（不是条数）
const MIN_KEEP = 2;        // 至少留两条，别把窗口清空

/* +16 是给 role / at 这些字段占的位：它们也真的会被发出去，不能不算 */
function sizeOf(m) {
  return String((m && m.content) || '').length + 16;
}

/* list 原样返回（没超上限时连数组都不复制）或返回裁过的**新**数组。
   调用方必须用返回值覆盖原变量：history = trim(history, N)。 */
function trim(list, maxChars) {
  if (!Array.isArray(list)) return [];
  const cap = Number(maxChars) > 0 ? Number(maxChars) : MAX_CHARS;
  if (list.length <= MIN_KEEP) return list;

  let total = 0;
  for (const m of list) total += sizeOf(m);
  if (total <= cap) return list;

  let cut = 0;
  while (cut < list.length - MIN_KEEP && total > cap) {
    total -= sizeOf(list[cut]);
    cut += 1;
  }

  /* 别让窗口以 assistant 开场 —— 那是她自说自话，模型会顺着这句往下编，
     越编越像真的。宁可多丢一条。（全丢光了除外：起码留点东西。） */
  while (cut < list.length - 1 && list[cut] && list[cut].role !== 'user') cut += 1;
  return list.slice(cut);
}

module.exports = { trim, MAX_CHARS, MIN_KEEP };
