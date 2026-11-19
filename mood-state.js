/* 情绪表情的「该发哪几条指令」—— 纯决策，不碰 Electron，可以单测。
 *
 * 为什么单独拆出来：网页版的 expr 指令是 toggle（同一个表情发两次 = 开→关），
 * 所以「该不该发」必须算准。算错的两个方向都不会报错：
 *   多发一条 → 本该亮着的表情被自己关掉（她说完话脸是空的）
 *   少发一条 → 上一句的表情一直挂在脸上不走
 * 靠肉眼很难回归，只能靠 test/mood-state.test.js。
 */
'use strict';

/* 把网页版的 window.__ds.active 洗成「此刻真正挂着的名字数组」。
 *
 * 为什么必须有这一步：网页版里 active 是 Map<名字, {w, target}>，不是 Set
 * （见 鼠控版网页/js/main.js 第 68 行）。直接 Array.from(active) 拿到的是
 *   [['脸红', {w:1,target:1}], ['墨镜', {w:1,target:1}]]
 * 这种二维数组，于是 indexOf('脸红') 永远等于 -1 —— 后果是
 *   · 表情散场时找不到自己，永远不关 → 上一句的表情一直挂在脸上；
 *   · 穿戴的幂等判断永远「没穿着」→ 重写一次就 toggle 成摘下。
 * 两个都不报错，只能靠实测或单测抓。
 *
 * target === 0 表示正在淡出（w 还在往下走，Map 里还没删），不算挂着。
 * 脏值（null / 数字 / [null] / 缺第二项 / 不是数组也不是 Map）一律跳过，不抛错。
 */
function activeNames(raw) {
  const out = [];
  const push = (n, st) => {
    if (typeof n !== 'string' || !n) return;
    if (st && typeof st === 'object' && st.target === 0) return;
    if (out.indexOf(n) < 0) out.push(n);
  };
  if (Array.isArray(raw)) {
    for (const it of raw) {
      if (typeof it === 'string') push(it);
      else if (Array.isArray(it)) push(it[0], it[1]);   // Array.from(Map) 的产物
    }
  } else if (raw && typeof raw.forEach === 'function') {
    /* Map 的 forEach 是 (value, key)，Set 是 (value, value) —— 靠 get 区分 */
    const isMap = typeof raw.get === 'function';
    raw.forEach((v, k) => { if (isMap) push(k, v); else push(v); });
  }
  return out;
}

/* active : 网页版 window.__ds.active，当前挂着的表情名
 * expr   : 这次要表达的情绪表情
 * shown  : 上一次由情绪挂上去、还没摘的表情（没有就传 null）
 * group  : expr 所在的独占组（同组只能留一个，不然叠出鬼脸）
 * 返回   : { toClose: 要 toggle 掉的名字[], toOpen: 要不要 toggle 开 expr } */
function planMoodActions(active, expr, shown, group) {
  const list = activeNames(active);
  const g = (Array.isArray(group) ? group : []).filter((n) => typeof n === 'string' && n);

  /* expr 自己绝不进 toClose —— 一旦「关掉再打开」退化成「打开再关掉」，表情直接没了 */
  const toClose = list.filter((n) => n !== expr && (n === shown || g.indexOf(n) >= 0));
  const alreadyOn = list.indexOf(expr) >= 0;
  return { toClose: toClose, toOpen: !alreadyOn };
}

module.exports = { planMoodActions: planMoodActions, activeNames: activeNames };
