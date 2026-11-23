/* 主动搭话单测：不联网、不起 Electron，只打 proactive.js 的判断。
 *
 * 为什么必须测：这是唯一一个「没人理它、它自己开口」的功能，而它写错的后果
 * 全是**老大才会遇到**的：凌晨三点被念一句、审批挂着的时候被顶掉、或者问了
 * 没人接还一直追问。这些都不会报错，只会让人右键把它关掉。
 *
 * 跑法：node test/proactive.test.js
 */
const P = require('../proactive.js');

const MIN = 60000;
let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

/* 可复现的伪随机（跟 idle.test.js 同一颗种子同一串数） */
function seeded(seed) {
  let x = (seed >>> 0) || 1;
  const next = function () {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 4294967296;
  };
  next(); next(); next();
  return next;
}

/* 固定的「现在」：测试里不能读真实时钟，否则半夜跑 npm test 会全军覆没 */
const T0 = new Date(2026, 2, 14, 14, 0, 0, 0).getTime();   // 2026-03-14 14:00 本地时间
const at = (h, m) => new Date(2026, 2, 14, h, m || 0, 0, 0).getTime();

/* ------------------------------------------------ 1. 静音时段（可跨零点） */
{
  ok('23:45 落在 [23.5, 8] 里', P.inQuiet([23.5, 8], 23.75) === true);
  ok('03:00 落在 [23.5, 8] 里', P.inQuiet([23.5, 8], 3) === true);
  ok('07:59 还在静音里', P.inQuiet([23.5, 8], 7.98) === true);
  ok('08:00 刚好出来', P.inQuiet([23.5, 8], 8) === false);
  ok('14:00 不在静音里', P.inQuiet([23.5, 8], 14) === false);
  ok('23:29 还没进去', P.inQuiet([23.5, 8], 23.4) === false);
  ok('不跨零点的区间也认（[1,5]）', P.inQuiet([1, 5], 3) === true && P.inQuiet([1, 5], 6) === false);
  ok('两头相等 = 没有静音时段（不是全天静音）', P.inQuiet([8, 8], 8) === false);
  ok('区间写坏了不炸', P.inQuiet(null, 3) === false && P.inQuiet([], 3) === false && P.inQuiet(['a', 'b'], 3) === false);

  const left = P.msUntilQuietEnd([23.5, 8], at(6, 30));
  ok('06:30 时离静音结束还有 1.5 小时', Math.abs(left - 90 * MIN) < 1000, String(left));
  const left2 = P.msUntilQuietEnd([23.5, 8], at(23, 40));
  ok('23:40 时离静音结束要算到明天 08:00', Math.abs(left2 - 8.33 * 60 * MIN) < 2 * MIN, String(left2));
  ok('不在静音时段里 → 0', P.msUntilQuietEnd([23.5, 8], at(14, 0)) === 0);
}

/* ------------------------------------------------ 2. 硬闸：忙的时候一句都不说 */
{
  const base = {
    enabled: true, now: T0, hour: 14, lastUserAt: T0 - 30 * MIN, dueAt: T0 - 1,
    todayCount: 0, maxPerDay: 10, missStreak: 0, quiet: [23.5, 8],
    greetedToday: false, rng: () => 0.5,
  };
  const run = (patch) => P.plan(Object.assign({}, base, patch));

  ok('什么都不挡 → 开口', run({}).speak === true, JSON.stringify(run({})));

  const gates = [
    ['她正在说话', { busy: { chat: true } }],
    ['审批挂着（会顶掉审批气泡）', { busy: { approval: true } }],
    ['输入条开着', { busy: { input: true } }],
    ['语音还在响', { busy: { voice: true } }],
    ['她手上正演着闲置', { busy: { idlePlaying: true } }],
    ['窗口根本不可见', { busy: { hidden: true } }],
    ['总开关关了', { enabled: false }],
    ['静音时段', { hour: 3 }],
    ['今天说满了', { todayCount: 10 }],
    ['还没到点', { dueAt: T0 + 5 * MIN }],
  ];
  for (const [name, patch] of gates) ok('挡住：' + name, run(patch).speak === false, JSON.stringify(run(patch)));

  /* 连着三次没人接 → 真的不说了。
     中段曾经改成「封顶成一小时一探」，理由是怕老大一下午等不到一句、看着像坏了；
     但那仍然会**自作主张再问一次** —— 老大要的恰恰是「没回就别问了」。
     现在只剩一个解锁点：他主动找她说话（noteUserActivity 把 missStreak 清零）。 */
  ok('连着三次没人接 → 不说了',
    run({ missStreak: 3 }).speak === false, JSON.stringify(run({ missStreak: 3 })));
  ok('不给话的原因报 giveup（诊断面板得能说清为什么）',
    run({ missStreak: 3 }).why === 'giveup', run({ missStreak: 3 }).why);
  ok('两次没接还在说（只是隔得远）', run({ missStreak: 2 }).speak === true);
  ok('老大说了句话（missStreak 归零）→ 立刻又能说', run({ missStreak: 0 }).speak === true);
  ok('四次、九次没接也一样闭嘴',
    run({ missStreak: 4 }).speak === false && run({ missStreak: 9 }).speak === false);

  /* maxPerDay = 0 是「不限」。写成 Number(x) || 默认值 的话，0 会被顶成默认值，
     菜单上选「不限」实际只给你 10 句 —— 静默降级，最难发现的那种。 */
  ok('上限设成 0（不限）→ 说了 999 句照样开口', run({ todayCount: 999, maxPerDay: 0 }).speak === true);
  ok('上限 3 句、今天说了 3 句 → 挡住', run({ todayCount: 3, maxPerDay: 3 }).speak === false);
  ok('上限 3 句、今天说了 2 句 → 还能说', run({ todayCount: 2, maxPerDay: 3 }).speak === true);
  ok('上限是负数也当不限（配置文件手改的）', run({ todayCount: 50, maxPerDay: -1 }).speak === true);

  ok('被挡住时也给一个等待建议（不然会每 90 秒白醒一次）',
    run({ busy: { chat: true } }).waitMs >= 1000 && run({ todayCount: 10 }).waitMs > 60 * MIN,
    JSON.stringify(run({ todayCount: 10 })));
  ok('今天说满 → 等到过零点再说',
    run({ todayCount: 10 }).waitMs <= P.msUntilMidnight(T0) + 5,
    String(run({ todayCount: 10 }).waitMs));
  ok('还没到点 → 建议等「还差多久」', Math.abs(run({ dueAt: T0 + 5 * MIN }).waitMs - 5 * MIN) < 5);
  ok('优先级：忙 比 静音时段 更早判（两个都中时报 busy）',
    run({ busy: { chat: true }, hour: 3 }).why === 'busy', run({ busy: { chat: true }, hour: 3 }).why);
}

/* ------------------------------------------------ 3. 静默计时与退避 */
{
  ok('静默 10 分钟（中间值）落在 8~15 分钟之间可开口',
    (() => {
      const d = P.nextDueAt({ lastUserAt: T0, missStreak: 0, rng: () => 0.5 });
      return d - T0 >= 8 * MIN && d - T0 <= 15 * MIN;
    })());

  const once = P.nextDueAt({ lastUserAt: T0, missStreak: 0, rng: () => 0 });
  const twice = P.nextDueAt({ lastUserAt: T0, missStreak: 1, rng: () => 0 });
  const thrice = P.nextDueAt({ lastUserAt: T0, missStreak: 2, rng: () => 0 });
  ok('没人接一次 → 间隔变成 3 倍', Math.abs(twice - T0 - (once - T0) * 3) < 2, (once - T0) + ' vs ' + (twice - T0));
  ok('没人接两次 → 间隔变成 6 倍', Math.abs(thrice - T0 - (once - T0) * 6) < 2, String(thrice - T0));

  /* 三次以上不再封顶：那种情况 plan 直接拦住，这个返回值没人看。
     但不能让它越算越大 —— 仍按最后一档 6 倍算。 */
  ok('三次以上还是按 6 倍算，不会越滚越大',
    P.nextDueAt({ lastUserAt: T0, missStreak: 9, rng: () => 0 })
      === P.nextDueAt({ lastUserAt: T0, missStreak: 2, rng: () => 0 }));

  /* 这条是死循环的守门人：她刚说完，锚点必须往后挪，否则下一轮立刻又说 */
  const anchorNow = T0 + 10 * MIN;
  const after = P.nextDueAt({ lastUserAt: T0, lastProactiveAt: anchorNow, missStreak: 0, rng: () => 0 });
  ok('刚开口过 → 下次从「她开口那一刻」往后算，不会立刻又轮到',
    after >= anchorNow + 8 * MIN, String(after - anchorNow));

  ok('missStreak 传负数也不炸', P.nextDueAt({ lastUserAt: T0, missStreak: -5, rng: () => 0 }) >= T0);
  ok('空参数不抛错', typeof P.nextDueAt() === 'number');
}

/* ------------------------------------------------ 4. 说什么（类型优先级） */
{
  const k = (patch) => P.pickKind(Object.assign({ now: T0, hour: 14, sinceMs: 10 * MIN, rng: () => 0.1 }, patch));
  ok('早上第一面 → 问候', k({ hour: 8, greetedToday: false }) === 'greet_morning');
  ok('晚上第一面 → 问候', k({ hour: 22, greetedToday: false }) === 'greet_night');
  ok('已经打过招呼 → 早上不会再问候', k({ hour: 8, greetedToday: true }) !== 'greet_morning');
  /* 2026-02：老大要求主动开口别再翻旧对话，「接上次没聊完的话头」这一档拆掉了。
     这两行改成反向守 —— 以后谁想把它加回来，先看到这里。 */
  ok('旧话题不再参与选题（传了 hasTopics 也只能是日常那两类）',
    ['long_silence', 'ambient'].indexOf(k({ greetedToday: true, hasTopics: true, rng: () => 0.1 })) >= 0,
    k({ greetedToday: true, hasTopics: true, rng: () => 0.1 }));
  ok('KINDS 里已经没有 topic_recall', P.KINDS.indexOf('topic_recall') < 0, P.KINDS.join(','));
  ok('静默超过 45 分钟 → long_silence', k({ greetedToday: true, sinceMs: 50 * MIN }) === 'long_silence');
  ok('才 10 分钟 → ambient', k({ greetedToday: true, sinceMs: 10 * MIN }) === 'ambient');
  ok('返回的一定是认识的类型', P.KINDS.indexOf(k({})) >= 0, k({}));
}

/* ------------------------------------------------ 5. 「没人接」的判定 */
{
  ok('15 分钟没接 → 算 miss', P.isMiss({ at: T0, text: 'x' }, T0 + 16 * MIN) === true);
  ok('5 分钟 → 还不算', P.isMiss({ at: T0, text: 'x' }, T0 + 5 * MIN) === false);
  ok('没有 pending → 不算', P.isMiss(null, T0) === false);
  ok('pending 缺时间 → 不算', P.isMiss({ text: 'x' }, T0) === false);
}

/* ------------------------------------------------ 6. 兜底台词 */
{
  ok('每一类都有台词', P.KINDS.every((k) => (P.LINES[k] || []).length >= 3), JSON.stringify(Object.keys(P.LINES)));
  const a = P.pickLine('long_silence', { rng: () => 0 });
  const b = P.pickLine('long_silence', { rng: () => 0.99 });
  ok('同一类能挑出不同的句子', a && b && a !== b, a + ' / ' + b);
  ok('刚说过的不会被再挑到', (() => {
    for (let s = 1; s <= 50; s++) {
      const avoid = P.LINES.long_silence.slice(0, 3);
      if (avoid.indexOf(P.pickLine('long_silence', { rng: seeded(s), avoid: avoid })) >= 0) return false;
    }
    return true;
  })());
  ok('不认识的类型退回 ambient（不返回空）', !!P.pickLine('乱写的', { rng: () => 0 }));
  ok('一类全被说光了 → 还是给一句，不是空', !!P.pickLine('ambient', { avoid: P.LINES.ambient.slice() }));
}

/* ------------------------------------------------ 7. 模型那句话的清洗 */
{
  const c = (x) => P.cleanSay(x);
  ok('[skip] → 空（她有权不说）', c('[skip]') === '');
  ok('【skip】→ 空', c('【skip】') === '');
  ok('skip 单独一行 → 空', c('skip') === '');
  ok('SKIP 大小写都认', c('[SKIP]') === '');
  ok('空 / null / undefined → 空', c('') === '' && c(null) === '' && c(undefined) === '');
  ok('只有空白 → 空', c('  \n  ') === '');

  ok('正常的句子原样留下', c('老大，那个接口通了没？') === '老大，那个接口通了没？', c('老大，那个接口通了没？'));
  ok('去掉首尾引号', c('「老大，喝水。」') === '老大，喝水。', c('「老大，喝水。」'));
  ok('去掉加粗', c('**老大**，喝口水') === '老大，喝口水', c('**老大**，喝口水'));
  ok('去掉项目符号', c('- 老大，喝口水') === '老大，喝口水', c('- 老大，喝口水'));
  ok('去掉开头的括号动作', c('（歪头）老大，喝水') === '老大，喝水', c('（歪头）老大，喝水'));
  ok('剥掉「我说：」这种壳', c('我说：老大喝水') === '老大喝水', c('我说：老大喝水'));
  ok('不剥正文里的冒号（问句里的）', c('提醒一下：喝水') === '提醒一下：喝水', c('提醒一下：喝水'));
  ok('只留第一行（后面那半截在气泡里很碍事）', c('老大喝水\n还有别的') === '老大喝水', c('老大喝水\n还有别的'));
  ok('句子里夹带的 [skip] 抹掉，正文照留', c('好的，我就不说了 [skip]') === '好的，我就不说了', c('好的，我就不说了 [skip]'));

  /* 长句的两条出路：能在合适的位置找到标点就按标点断，否则老实切 60 字 */
  const longA = c('老大你听我说两句话吧真的，' + '这件事'.repeat(30));
  ok('长句在有标点的地方断开', longA.length <= 60 && /[。！？，]$/.test(longA), longA.length + ' / ' + longA);
  const longB = c('老大你听我说，' + '一直说下去'.repeat(30));
  ok('前 60 字里没有像样的标点 → 就切 60 字，不硬找', longB.length === 60, String(longB.length));
  ok('切完不会留个空的', c('。' + '啊'.repeat(80)).length > 0);
}

/* ------------------------------------------------ 8. 时间工具 */
{
  ok('hourFloat 认得分钟', Math.abs(P.hourFloat(at(13, 45)) - 13.75) < 0.001, String(P.hourFloat(at(13, 45))));
  ok('dayKey 同一天一样、隔天不一样',
    P.dayKey(at(1, 0)) === P.dayKey(at(23, 59)) && P.dayKey(at(23, 59)) !== P.dayKey(at(23, 59) + 24 * 60 * MIN),
    P.dayKey(at(1, 0)) + ' / ' + P.dayKey(at(23, 59) + 24 * 60 * MIN));
  ok('msUntilMidnight 不会超一天', P.msUntilMidnight(T0) > 0 && P.msUntilMidnight(T0) <= 24 * 60 * MIN);
  ok('span 取到下限和上限', P.span([8 * MIN, 15 * MIN], () => 0) === 8 * MIN && P.span([8 * MIN, 15 * MIN], () => 0.9999999) === 15 * MIN);
}

console.log('\n' + (bad ? 'FAIL ' : 'ALL PASS ') + (total - bad) + '/' + total);
process.exit(bad ? 1 : 0);
