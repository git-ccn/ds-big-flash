/* 情绪分片器单测：不联网、不起 Electron，直接把 deepseek.js 的 createMoodSplitter 拉出来打。
 *
 * 为什么单独测这个：她的情绪标记是随正文流式回来的，最容易被网络切成两半
 * （"[mo" + "od:开心兴奋]"）。切歪了要么漏一次表情，要么把字吞掉 —— 肉眼看不出来。
 * 改 createMoodSplitter / tagPrefixState / stripMoodTags 之后，先跑：npm test
 *
 * 跑法：node test/mood-splitter.test.js
 */
const Module = require('module');
const orig = Module._load;
Module._load = function (req) {
  if (req === 'electron') {
    // deepseek.js 顶层要 electron；这里只测纯逻辑，给个最小替身
    return {
      app: { getPath: () => require('os').tmpdir() },
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: () => Buffer.from(''),
        decryptString: () => '',
      },
    };
  }
  return orig.apply(this, arguments);
};

const dsai = require('../deepseek.js');

/* 每条都按 1/2/3/5/7/一次喂完 这六种切法各跑一遍 */
const cases = [
  { n: '标准', full: '[mood:开心兴奋]\n老大你回来啦！', mood: '开心兴奋', text: '老大你回来啦！' },
  { n: '中文别名', full: '[mood:开心]\n好耶', mood: '开心兴奋', text: '好耶' },
  { n: '英文别名', full: '[mood:sad]\n嗯……', mood: '悲伤', text: '嗯……' },
  { n: '全角冒号', full: '[mood：脸红]\n别夸我', mood: '脸红', text: '别夸我' },
  { n: '前导空行', full: '\n\n[mood:生气]\n哼', mood: '生气', text: '哼' },
  { n: '没标记', full: '我就直说了吧。', mood: null, text: '我就直说了吧。' },
  { n: '正文带方括号', full: '[1] 这是列表', mood: null, text: '[1] 这是列表' },
  { n: '标记写结尾', full: '好吧我知道了。\n[mood:悲伤]', mood: null, text: '好吧我知道了。' },
  { n: '标记写中间', full: '开头\n[mood:生气]\n结尾', mood: null, text: '开头\n\n结尾' },
  { n: '标记和正文同行', full: '[mood:调皮]才不告诉你', mood: '调皮', text: '才不告诉你' },
  { n: '只有标记没正文', full: '[mood:晕晕]', mood: '晕晕', text: '' },
  { n: '格式写坏', full: '[mood]\n随便吧', mood: null, text: '[mood]\n随便吧' },
  { n: '情绪名瞎写', full: '[mood:暴躁狂]\n嗯', mood: null, text: '嗯' },
];

function chunks(s, size) {
  const out = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}

function run(full, size) {
  let raw = '';
  const fired = [];
  const sp = dsai.createMoodSplitter({
    onDelta: (d) => { raw += d; },
    onMood: (m) => { fired.push(m); },
  });
  for (const c of chunks(full, size)) sp.feed(c);
  sp.flush();
  return { raw: raw, text: sp.text, mood: sp.mood, fired: fired };
}

const SIZES = [1, 2, 3, 5, 7, 1000];
let bad = 0;
let total = 0;

for (const c of cases) {
  const rows = [];
  for (const size of SIZES) {
    total++;
    const r = run(c.full, size);
    const problems = [];
    if (r.text !== c.text) problems.push('text=' + JSON.stringify(r.text));
    if (r.mood !== c.mood) problems.push('mood=' + JSON.stringify(r.mood));
    if (c.mood && r.fired.length !== 1) problems.push('onMood 调了 ' + r.fired.length + ' 次');
    if (!c.mood && r.fired.length !== 0) problems.push('不该触发却触发了');
    if (problems.length) { bad++; rows.push(size + ':' + problems.join(' ')); }
  }
  console.log((rows.length ? 'FAIL ' : 'pass ') + c.n + (rows.length ? '  -> ' + rows.join(' | ') : ''));
}

/* 断流：标记只吐了一半连接就没了，卡住的字必须放出来，不能吞 */
{
  total++;
  const sp = dsai.createMoodSplitter({});
  sp.feed('[mo');
  const before = sp.text;
  sp.flush();
  const after = sp.text;
  const ok = before === '' && after === '[mo';
  if (!ok) bad++;
  console.log((ok ? 'pass ' : 'FAIL ') + '断流不吞字  -> 中途=' + JSON.stringify(before) + ' 收尾=' + JSON.stringify(after));
}

/* 超长没闭合的方括号：不能一直卡着不吐字 */
{
  total++;
  const sp = dsai.createMoodSplitter({});
  sp.feed('[mood:' + 'x'.repeat(60));
  const ok = sp.text.length > 0;
  if (!ok) bad++;
  console.log((ok ? 'pass ' : 'FAIL ') + '超长方括号不卡死  -> ' + JSON.stringify(sp.text.slice(0, 16)) + '…');
}

/* 增量拼起来必须一字不差（去掉标记后的部分） */
{
  total++;
  let ok = true;
  for (const c of cases) {
    if (!c.mood) continue;
    const r = run(c.full, 3);
    if (r.raw !== c.text) ok = false;
  }
  if (!ok) bad++;
  console.log((ok ? 'pass ' : 'FAIL ') + '流式增量 == 最终正文，一个字都没丢');
}

console.log('\n' + (total - bad) + '/' + total + ' 通过' + (bad ? '，失败 ' + bad : ''));
process.exit(bad ? 1 : 0);
