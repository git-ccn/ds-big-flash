/* 情绪表情生命周期单测：不起 Electron，只打 mood-state.js 的纯决策。
 *
 * 为什么单独测这个：expr 指令是 toggle，多一条少一条都不报错 ——
 * 只会表现为「她的表情一直挂着不走」或者「说完了脸是空的」。
 * 改 planMoodActions / applyMood 之后，先跑：npm test
 *
 * 跑法：node test/mood-state.test.js
 */
const { planMoodActions, activeNames } = require('../mood-state.js');

const STAR = ['星星眼', '呆呆眼', '闭眼口水', '晕晕', '爱心眼'];

const cases = [
  {
    n: '首次挂上：只发一条开',
    active: [], expr: '开心兴奋', shown: null, group: [],
    toClose: [], toOpen: true,
  },
  {
    n: '换表情：先关旧的再开新的',
    active: ['开心兴奋'], expr: '脸红', shown: '开心兴奋', group: [],
    toClose: ['开心兴奋'], toOpen: true,
  },
  {
    n: '同一个表情还挂着：不能再发（会把自己关掉）',
    active: ['开心兴奋'], expr: '开心兴奋', shown: '开心兴奋', group: [],
    toClose: [], toOpen: false,
  },
  {
    n: '上一句的表情已经散了：重新发一条',
    active: [], expr: '开心兴奋', shown: '开心兴奋', group: [],
    toClose: [], toOpen: true,
  },
  {
    n: '同组互斥：摘掉组内别的，不碰别的组',
    active: ['墨镜', '晕晕'], expr: '星星眼', shown: null, group: STAR,
    toClose: ['晕晕'], toOpen: true,
  },
  {
    n: '老大手动戴的眼镜：挂情绪时不该动它',
    active: ['墨镜'], expr: '脸红', shown: null, group: [],
    toClose: [], toOpen: true,
  },
  {
    n: '老大手动开的就是这个：别关',
    active: ['吐舌'], expr: '吐舌', shown: null, group: [],
    toClose: [], toOpen: false,
  },
  {
    n: '自由表情（不在独占组）也要按 shown 摘掉',
    active: ['吐舌'], expr: '星星眼', shown: '吐舌', group: STAR,
    toClose: ['吐舌'], toOpen: true,
  },
  {
    n: 'active 不合规（同组两个都在）：只摘多余的，亮的那个保持',
    active: ['星星眼', '晕晕'], expr: '星星眼', shown: null, group: STAR,
    toClose: ['晕晕'], toOpen: false,
  },
  {
    n: 'shown 和 group 命中同一个：只关一次',
    active: ['脸红'], expr: '开心兴奋', shown: '脸红', group: ['脸红', '害羞'],
    toClose: ['脸红'], toOpen: true,
  },
  {
    n: 'shown 恰好在组内且就是它自己：仍然不能关 expr',
    active: ['星星眼', '晕晕'], expr: '星星眼', shown: '晕晕', group: STAR,
    toClose: ['晕晕'], toOpen: false,
  },
  {
    n: '脏数据不崩：null / 空串 / 数字',
    active: [null, '', 42, '吐舌'], expr: '开心兴奋', shown: null, group: [],
    toClose: [], toOpen: true,
  },
  {
    n: 'active 和 group 都不是数组也不崩',
    active: null, expr: '开心兴奋', shown: null, group: null,
    toClose: [], toOpen: true,
  },
];

let bad = 0;
let total = 0;

for (const c of cases) {
  total++;
  const got = planMoodActions(c.active, c.expr, c.shown, c.group);
  const problems = [];
  if (JSON.stringify(got.toClose) !== JSON.stringify(c.toClose)) {
    problems.push('toClose=' + JSON.stringify(got.toClose) + ' 期望 ' + JSON.stringify(c.toClose));
  }
  if (got.toOpen !== c.toOpen) problems.push('toOpen=' + got.toOpen + ' 期望 ' + c.toOpen);
  /* 不变式：expr 永远不能被自己关掉 */
  if (got.toClose.indexOf(c.expr) >= 0) problems.push('expr 进了 toClose，会把自己关掉');
  if (problems.length) bad++;
  console.log((problems.length ? 'FAIL ' : 'pass ') + c.n + (problems.length ? '  -> ' + problems.join(' | ') : ''));
}

/* 不变式：toClose 不能有重复项（同一条发两次 = 关了又开） */
{
  total++;
  const dup = [];
  for (const c of cases) {
    const got = planMoodActions(c.active, c.expr, c.shown, c.group);
    if (new Set(got.toClose).size !== got.toClose.length) dup.push(c.n);
  }
  if (dup.length) bad++;
  console.log((dup.length ? 'FAIL ' : 'pass ') + 'toClose 无重复项' + (dup.length ? '  -> ' + dup.join(',') : ''));
}

/* ---------------------------------------------------------- activeNames
 * 线上真出过的 bug：网页版 __ds.active 是 Map<名字,{w,target}>，老代码直接
 * Array.from() 得到二维数组，indexOf('脸红') 永远 -1，于是表情挂上去就再也不散。
 * 下面「Map 的产物」那两条就是对着这个 bug 立的桩。 */
const nameCases = [
  { n: '字符串数组原样返回', raw: ['脸红', '墨镜'], want: ['脸红', '墨镜'] },
  { n: 'Map 的产物（二维数组）要取出名字', raw: [['脸红', { w: 1, target: 1 }]], want: ['脸红'] },
  { n: '正在淡出的 target=0 不算挂着', raw: [['脸红', { w: 0.4, target: 0 }], ['吐舌', { w: 1, target: 1 }]], want: ['吐舌'] },
  { n: '二维项缺状态：当作挂着', raw: [['吐舌']], want: ['吐舌'] },
  { n: '真 Map 实例', raw: new Map([['墨镜', { w: 1, target: 1 }], ['晕晕', { w: 1, target: 0 }]]), want: ['墨镜'] },
  { n: '真 Set 实例', raw: new Set(['墨镜', '晕晕']), want: ['墨镜', '晕晕'] },
  { n: '脏值不崩', raw: [null, 42, '', ['', {}], [null], ['脸红', null]], want: ['脸红'] },
  { n: '不是数组也不是 Map', raw: '脸红', want: [] },
  { n: 'null / undefined → 空', raw: null, want: [] },
  { n: '重复项只留一个', raw: ['脸红', ['脸红', { w: 1 }]], want: ['脸红'] },
];

for (const c of nameCases) {
  total++;
  let got;
  try {
    got = activeNames(c.raw);
  } catch (e) {
    bad++;
    console.log('FAIL ' + c.n + '  -> 抛错了：' + (e && e.message));
    continue;
  }
  const ok = JSON.stringify(got) === JSON.stringify(c.want);
  if (!ok) bad++;
  console.log((ok ? 'pass ' : 'FAIL ') + c.n + (ok ? '' : '  -> ' + JSON.stringify(got) + ' 期望 ' + JSON.stringify(c.want)));
}

/* 不变式：Map 产物喂给 planMoodActions，也必须认出「已经开着」 */
{
  total++;
  const got = planMoodActions([['星星眼', { w: 1, target: 1 }]], '星星眼', null, STAR);
  const ok = got.toOpen === false && got.toClose.length === 0;
  if (!ok) bad++;
  console.log((ok ? 'pass ' : 'FAIL ') + 'Map 产物 ⇒ 同一个表情不会重复 toggle' + (ok ? '' : '  -> ' + JSON.stringify(got)));
}

console.log('\n' + (total - bad) + '/' + total + ' 通过' + (bad ? '，失败 ' + bad : ''));
process.exit(bad ? 1 : 0);
