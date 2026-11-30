/* DS鲸鱼娘 · 唤醒词
 *
 * 老大要的是「一直听着，但只有叫了名字的那句才算跟她说的话」：
 *   说了「大肥鱼，帮我看下这个报错」→ 后面那件事交给她
 *   跟同事聊了一下午           → 一个字都不进对话
 *
 * 所以判断只做一件事：**开头**是不是名字。放在句中不算 —— 「我刚才跟大肥鱼说」
 * 这种第三人称叙述不该把她叫起来（她会以为在叫她，然后一头雾水地接一句）。
 *
 * 名字前面允许有标点 / 空白（识别结果常常是「大肥鱼，帮我…」或者「 “大肥鱼…”」），
 * 去掉名字之后也允许再有一段标点。除此之外不做模糊匹配：
 * 同音字猜错时宁可漏一句话（老大重说一遍就行），也别把无关的话塞进对话里。
 */
'use strict';

/* 「魚」是繁体：MiMo 偶尔会吐繁简混排，这一条不加就会漏 */
const WAKES = ['大肥鱼', '大肥魚'];

/* 开头可能挂上的东西：空白、中英文标点、引号、省略号、破折号 */
const LEAD = /^[\s，。、！？；：,.!?;:~～…"'“”‘’（）()【】[\]\-—]+/;

/**
 * 从一句识别结果里剥出唤醒词。
 *
 * @param {string} raw        MiMo 吐回来的整句
 * @param {string[]} [wakes]  自定义名字表（测试用；线上用默认那两条）
 * @returns {{hit:boolean, wake:string, rest:string}}
 *          hit   —— 开头是不是名字
 *          rest  —— 名字之后真正要对她说的话（可能为空：只喊了一声）
 */
function stripWake(raw, wakes) {
  const list = (Array.isArray(wakes) && wakes.length ? wakes : WAKES)
    .map((w) => String(w == null ? '' : w).trim())
    .filter(Boolean);

  const s = String(raw == null ? '' : raw).replace(LEAD, '');
  for (const w of list) {
    if (!s.startsWith(w)) continue;
    return { hit: true, wake: w, rest: s.slice(w.length).replace(LEAD, '').trim() };
  }
  return { hit: false, wake: '', rest: s.trim() };
}

module.exports = { stripWake, WAKES, LEAD };
