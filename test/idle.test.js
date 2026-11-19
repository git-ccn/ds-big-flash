/* 闲置演出单测：不联网、不起 Electron，只打 idle.js 的选件逻辑。
 *
 * 为什么必须测：这是唯一一个「谁都没说话、它自己动」的功能。写错不会报错，
 * 只会在老大离开电脑时表现为：头顶冒出四只耳朵、两个动作互相打断、
 * 或者把他手动戴的墨镜摘了 —— 这些都要等到隔天他回来看见才知道。
 *
 * 跑法：node test/idle.test.js
 */
const idle = require('../idle.js');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

/* 可复现的伪随机：同一颗种子出同一串数，出问题能照着复现 */
function seeded(seed) {
  let x = (seed >>> 0) || 1;
  const next = function () {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 4294967296;
  };
  /* 预热三次：前几个输出只跟种子成线性关系，1~200 号种子的首值会挤在同一个
     小区间里，直接拿来定件数就永远是 2 件（这正是第一版测试照出来的问题） */
  next(); next(); next();
  return next;
}

/* ------------------------------------------------ 一份接近真清单的样本 */
function item(name, cat) {
  return { name: name, cat: cat, label: name, kind: cat === '表情' ? 'mood' : (cat === '动作' ? 'act' : 'wear') };
}
const LIST = [
  item('吹泡泡糖', '动作'), item('自拍', '动作'), item('比心', '动作'),
  item('圆眼镜', '眼镜'), item('墨镜', '眼镜'), item('方眼镜', '眼镜'), item('椭圆眼镜', '眼镜'),
  item('单边马尾', '装扮'), item('头箍', '装扮'), item('深色桌布', '装扮'),
  item('love', '道具'), item('双手比耶', '道具'), item('手机换色', '道具'),
  item('蛋包饭', '道具'), item('魔爪', '道具'), item('魔爪换色', '道具'),
  item('鲸鱼', '道具'), item('鲸鱼放桌上', '道具'),
  item('兔兔贴纸', '小贴纸'), item('猫猫贴纸', '小贴纸'), item('蝴蝶结贴纸', '小贴纸'),
  item('吐魂', '小贴纸'), item('心跳', '小贴纸'), item('情绪花花', '小贴纸'),
  item('脸红', '表情'), item('爱心眼', '表情'), item('生气', '表情'),
];

/* ------------------------------------------------------------ 1. 只挑四类 */
{
  const allow = ['动作', '眼镜', '小贴纸', '道具'];
  let worst = null;
  for (let s = 1; s <= 200; s++) {
    const set = idle.pickIdleSet(LIST, { rng: seeded(s) });
    for (const it of set) if (allow.indexOf(it.cat) < 0) worst = it.cat;
  }
  ok('两百轮里从没挑过表情 / 装扮 / 互动', worst === null, worst);
}

/* -------------------------------------------------------- 2. 数量是 2~3 件 */
{
  const counts = {};
  let outOfRange = null;
  for (let s = 1; s <= 200; s++) {
    const n = idle.pickIdleSet(LIST, { rng: seeded(s) }).length;
    counts[n] = (counts[n] || 0) + 1;
    if (n < 2 || n > 3) outOfRange = n;
  }
  ok('每轮都是 2~3 件', outOfRange === null, '出现 ' + outOfRange + ' 件');
  ok('2 件和 3 件都出现过（不是死板地固定一个数）', !!counts[2] && !!counts[3], JSON.stringify(counts));
}

/* ------------------------------------------- 3. 动作 / 眼镜最多各来一件 */
{
  let badSet = null;
  for (let s = 1; s <= 300; s++) {
    const set = idle.pickIdleSet(LIST, { rng: seeded(s) });
    const acts = set.filter((x) => x.cat === '动作').length;
    const glass = set.filter((x) => x.cat === '眼镜').length;
    if (acts > 1 || glass > 1) badSet = set.map((x) => x.name).join('+');
  }
  ok('两个动作不会同时上 / 两副眼镜不会同时上', badSet === null, badSet);
}

/* ---------------------------------------------- 4. 猫耳兔耳只能出现一对 */
{
  let badPair = null;
  for (let s = 1; s <= 300; s++) {
    const names = idle.pickIdleSet(LIST, { rng: seeded(s) }).map((x) => x.name);
    if (names.indexOf('兔兔贴纸') >= 0 && names.indexOf('猫猫贴纸') >= 0) badPair = names.join('+');
  }
  ok('兔兔耳和猫猫耳不会同时戴（不然头上四只耳朵）', badPair === null, badPair);
}

/* ------------------------------------- 5. 同一件的两种形态不要同上身 */
{
  let badPair = null;
  for (let s = 1; s <= 300; s++) {
    const names = idle.pickIdleSet(LIST, { rng: seeded(s) }).map((x) => x.name);
    if (names.indexOf('鲸鱼') >= 0 && names.indexOf('鲸鱼放桌上') >= 0) badPair = names.join('+');
    if (names.indexOf('魔爪') >= 0 && names.indexOf('魔爪换色') >= 0) badPair = names.join('+');
  }
  ok('鲸鱼 / 鲸鱼放桌上、魔爪 / 魔爪换色 不会同上身', badPair === null, badPair);
}

/* ------------------------------------------------ 6. 已经戴着的不要再来 */
{
  const avoid = ['墨镜', '心跳', '吹泡泡糖'];
  let badAvoid = null;
  for (let s = 1; s <= 200; s++) {
    const names = idle.pickIdleSet(LIST, { rng: seeded(s), avoid: avoid }).map((x) => x.name);
    for (const n of avoid) if (names.indexOf(n) >= 0) badAvoid = n;
  }
  ok('已经挂着的不会被挑中（toggle 语义下再发一次就摘掉了）', badAvoid === null, badAvoid);
}

/* ------------------------------------------------ 7. 清单不够 / 是空的 */
{
  ok('空清单返回空数组（不抛错）', idle.pickIdleSet([], {}).length === 0);
  ok('null 清单返回空数组', idle.pickIdleSet(null, {}).length === 0);
  ok('只有表情 → 一件都不挑', idle.pickIdleSet([item('脸红', '表情'), item('生气', '表情')], {}).length === 0);
  const one = idle.pickIdleSet([item('墨镜', '眼镜')], {});
  ok('只有一件可用 → 就挑这一件，不报错', one.length === 1 && one[0].name === '墨镜', JSON.stringify(one));
  const onlyAct = idle.pickIdleSet([item('自拍', '动作'), item('比心', '动作')], {});
  ok('只有两个动作 → 只挑一个（不连着播两个）', onlyAct.length === 1, JSON.stringify(onlyAct));
}

/* ------------------------------------------------ 8. count 指定件数 */
{
  const set = idle.pickIdleSet(LIST, { rng: seeded(7), count: 2 });
  ok('count=2 就是 2 件', set.length === 2, String(set.length));
}

/* ------------------------------------------------ 9. 同一颗种子结果可复现 */
{
  const a = idle.pickIdleSet(LIST, { rng: seeded(42) }).map((x) => x.name).join('+');
  const b = idle.pickIdleSet(LIST, { rng: seeded(42) }).map((x) => x.name).join('+');
  ok('同一颗种子挑出来的完全一样（出问题能复现）', a === b, a + ' vs ' + b);
}

/* ------------------------------------------------ 10. 间隔时长 */
{
  ok('span 取到下限', idle.span([9000, 15000], () => 0) === 9000, String(idle.span([9000, 15000], () => 0)));
  ok('span 取到上限', idle.span([9000, 15000], () => 0.9999999) === 15000, String(idle.span([9000, 15000], () => 0.9999999)));
  const mid = idle.span([9000, 15000], () => 0.5);
  ok('span 中间值落在区间内', mid >= 9000 && mid <= 15000, String(mid));
  ok('span 传垃圾也不炸', idle.span(null) === 0 && idle.span(['a', 'b']) === 0);
  ok('第一轮等 1 分钟', idle.IDLE_FIRST_DELAY === 60000, String(idle.IDLE_FIRST_DELAY));
}

/* ------------------------------------------------ 11. 随机性：不是永远同几件 */
{
  const seen = new Set();
  for (let s = 1; s <= 60; s++) {
    seen.add(idle.pickIdleSet(LIST, { rng: seeded(s) }).map((x) => x.name).join('+'));
  }
  ok('六十轮里出现过多种组合（不至于每次都一样）', seen.size >= 20, '只有 ' + seen.size + ' 种');
}

console.log('\n' + (bad ? 'FAIL ' : 'ALL PASS ') + (total - bad) + '/' + total);
process.exit(bad ? 1 : 0);
