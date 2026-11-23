/* 「她还记不记得现在是今天」的单测：不联网、不起 Electron、不花钱。
 *
 * 要挡的是一种不报错的坏法：桌宠常年挂着不关，昨天半夜那几句还在 history 里，
 * 今天她第一句主动搭话就接着昨天的原话往下说 ——「刚才你说的那个 bug」。
 * 代码全绿、日志干净，只有听起来很怪。
 *
 * 所以这里钉的是三件事：
 *   1. 每句话带时间戳，且「多久以前」说得准（agoText / dayGap）
 *   2. 隔得远的那几条不喂给模型（freshTurns）
 *   3. 那段对话不新鲜时，提示词里明写「不是刚才」，并禁掉「刚才」这个说法
 *
 * 跑法：node test/proactive-time.test.js
 */
'use strict';
const P = require('../proactive.js');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra != null ? '  -> ' + extra : ''));
}

/* 固定基准：2024-05-20（周一）14:00 本地时间。用本地构造，跨时区也不会错。 */
const T = new Date(2024, 4, 20, 14, 0, 0).getTime();
const at = (y, mo, d, h, mi) => new Date(y, mo, d, h, mi, 0).getTime();
const MIN = 60000;

/* ------------------------------------------------------------- A. 日历日差 */
{
  ok('同一天 → 0', P.dayGap(T, T) === 0, P.dayGap(T, T));
  ok('昨天 → 1', P.dayGap(at(2024, 4, 19, 21, 0), T) === 1, P.dayGap(at(2024, 4, 19, 21, 0), T));
  ok('前天 → 2', P.dayGap(at(2024, 4, 18, 9, 0), T) === 2, P.dayGap(at(2024, 4, 18, 9, 0), T));
  /* 这是关键的一格：隔了 15 分钟，但跨了零点，人嘴里的说法是「昨天」。 */
  ok('跨零点 15 分钟 → 算昨天（不是同一天）',
    P.dayGap(at(2024, 4, 19, 23, 55), at(2024, 4, 20, 0, 10)) === 1,
    P.dayGap(at(2024, 4, 19, 23, 55), at(2024, 4, 20, 0, 10)));
  ok('一周前的这个点 → 7', P.dayGap(at(2024, 4, 13, 14, 0), T) === 7, P.dayGap(at(2024, 4, 13, 14, 0), T));
}

/* ------------------------------------------------------- B. 「多久以前」 */
{
  const a = (t, n) => P.agoText(t, n == null ? T : n);

  ok('没时间戳 → 空串（宁可不说，也不编）', a(0) === '', JSON.stringify(a(0)));
  ok('undefined → 空串', a(undefined) === '', JSON.stringify(a(undefined)));
  ok('NaN → 空串', a(NaN) === '', JSON.stringify(a(NaN)));

  ok('20 秒前 → 刚才', a(T - 20000) === '刚才', a(T - 20000));
  ok('10 分钟前 → 10 分钟前', a(T - 10 * MIN) === '10 分钟前', a(T - 10 * MIN));
  ok('59 分钟前 → 59 分钟前', a(T - 59 * MIN) === '59 分钟前', a(T - 59 * MIN));
  ok('3 小时前（还是今天）→ 今天早些时候', a(T - 180 * MIN) === '今天早些时候', a(T - 180 * MIN));
  ok('昨晚 21 点 → 昨天', a(at(2024, 4, 19, 21, 0)) === '昨天', a(at(2024, 4, 19, 21, 0)));
  ok('前天 → 前天', a(at(2024, 4, 18, 9, 0)) === '前天', a(at(2024, 4, 18, 9, 0)));
  ok('3 天前 → 3 天前', a(at(2024, 4, 17, 14, 0)) === '3 天前', a(at(2024, 4, 17, 14, 0)));
  ok('29 天前 → 29 天前', a(at(2024, 3, 21, 14, 0)) === '29 天前', a(at(2024, 3, 21, 14, 0)));
  ok('40 天前 → 有一阵子了', a(at(2024, 3, 10, 14, 0)) === '有一阵子了', a(at(2024, 3, 10, 14, 0)));

  /* 时钟往回跳（改系统时间、跨时区飞过来）不该说出「-3 分钟前」这种话 */
  ok('时间戳在未来 → 刚才（不出现负数）', a(T + 5 * MIN) === '刚才', a(T + 5 * MIN));
}

/* --------------------------------------------- C. 只捞「同一段对话」的那几条 */
{
  const mk = (content, ts, role) => ({ role: role || 'user', content: content, at: ts });

  ok('空数组 → 空', P.freshTurns([], 4, T).length === 0);
  ok('n=0 → 一条都不给', P.freshTurns([mk('在', T - MIN)], 0, T).length === 0);
  ok('n 不填 → 空（不猜默认值）', P.freshTurns([mk('在', T - MIN)], undefined, T).length === 0);

  /* 新鲜的整段 */
  {
    const h = [mk('一', T - 4 * MIN), mk('二', T - 3 * MIN), mk('三', T - 2 * MIN), mk('四', T - MIN)];
    const r = P.freshTurns(h, 4, T);
    ok('全新鲜 → 全给，且顺序没乱', r.map((x) => x.content).join('') === '一二三四', r.map((x) => x.content).join(''));
    ok('只要 2 条 → 给最近那 2 条', P.freshTurns(h, 2, T).map((x) => x.content).join('') === '三四',
      P.freshTurns(h, 2, T).map((x) => x.content).join(''));
    ok('不改原数组', h.length === 4, h.length);
  }

  /* 这才是老大抱怨的那个场景：昨天聊过，今天早上第一句。 */
  {
    const h = [
      mk('那个 bug 明天再看', at(2024, 4, 19, 23, 40)),
      mk('好，先睡吧', at(2024, 4, 19, 23, 41), 'assistant'),
      mk('今天这个接口又挂了', T - 5 * MIN),
    ];
    const r = P.freshTurns(h, 4, T);
    ok('隔夜那两句进不来，只留今天的', r.map((x) => x.content).join('|') === '今天这个接口又挂了',
      r.map((x) => x.content).join('|'));
  }

  /* 整段都是旧的：一条都不给 —— 不能给半段。 */
  {
    const h = [mk('昨天一', at(2024, 4, 19, 20, 0)), mk('昨天二', at(2024, 4, 19, 20, 5))];
    ok('整段都隔夜 → 一条都不喂', P.freshTurns(h, 4, T).length === 0, P.freshTurns(h, 4, T).length);
  }

  /* 没时间戳的老消息：拿不准年龄就当旧的，绝不能包装成「刚说的」。
     注意边界：它只是**截断点**，不是整段作废 —— 它后面那些有时间的、
     确实新鲜的，照样该喂进去。 */
  {
    const h = [{ role: 'user', content: '不知道多久以前的' }, mk('刚刚', T - MIN)];
    const r = P.freshTurns(h, 4, T);
    ok('没时间戳的那条收不进来（从它截断），后面的新鲜消息留着',
      r.length === 1 && r[0].content === '刚刚', r.length + '|' + r.map((x) => x.content).join('|'));
  }

  /* 空 content 跳过，但不该把更早的有效消息一起拖进来 */
  {
    const h = [mk('早上聊的', at(2024, 4, 20, 9, 0)), { role: 'user', content: '', at: T - 2 * MIN }, mk('刚说的', T - MIN)];
    const r = P.freshTurns(h, 4, T);
    ok('空消息跳过，不占名额', r.map((x) => x.content).join('|') === '刚说的',
      r.map((x) => x.content).join('|'));
  }

  /* 间隔 3 小时是分界线：2h59m 还算一段，3h01m 已经断了 */
  {
    const near = [mk('A', T - 4 * 3600 * 1000), mk('B', T - 4 * 3600 * 1000 + 3599 * 1000)];
    ok('相邻 1 分钟、但整体 4 小时前 → 还是不算',
      P.freshTurns(near, 4, T).length === 0, P.freshTurns(near, 4, T).length);

    const split = [mk('断层前', T - 5 * 3600 * 1000), mk('断层后一', T - 100 * MIN), mk('断层后二', T - 90 * MIN)];
    const r = P.freshTurns(split, 4, T);
    ok('中间断层 → 只要断层之后那几条', r.map((x) => x.content).join('|') === '断层后一|断层后二',
      r.map((x) => x.content).join('|'));
  }

  ok('P.FRESH 是 3 小时', P.P.FRESH === 3 * 60 * MIN, P.P.FRESH);
}

/* ------------------------------- C2. 喂回去的对话得从老大那侧起头 */
{
  const mk = (content, ts, role) => ({ role: role || 'user', content: content, at: ts });

  /* 她说了两句、老大那句落在断层外被截掉：不能只把她的独白喂回去 */
  const onlyHer = [mk('好，先睡吧', T - 2 * MIN, 'assistant'), mk('那我先睡了', T - MIN, 'assistant')];
  ok('全是她自己的话 → 一条都不喂', P.freshTurns(onlyHer, 4, T).length === 0,
    P.freshTurns(onlyHer, 4, T).length);

  const headHer = [mk('她先说', T - 3 * MIN, 'assistant'), mk('老大回', T - 2 * MIN), mk('她再说', T - MIN, 'assistant')];
  const r = P.freshTurns(headHer, 4, T);
  ok('开头那句她的被去掉，从老大开始', r.map((x) => x.content).join('|') === '老大回|她再说',
    r.map((x) => x.content).join('|'));
}

/* --------------------------------- D. 提示词：旧对话时明写「不是刚才」 */
{
  /* deepseek.js 要 electron，不能在单测里 require —— 提示词那段在 --proactive-probe
     里验（见 main.js 第 14、15 枪）。这里只钉住「该不该给原文」这个输入端。 */
  ok('FRESH 不会小到把正常接着聊也切断（>= 1 小时）', P.P.FRESH >= 60 * MIN, P.P.FRESH);
}

console.log('\n' + (bad ? 'FAIL ' : 'OK ') + total + ' 项，' + (total - bad) + ' 过，' + bad + ' 挂');
if (bad) process.exit(1);
