/* 「说话前瞥一眼屏幕」（C 档）的单测：不联网、不起 Electron、不花钱。
 *
 * 这条功能能不能留全看两件事，两件都不会报错，只会让老大默默把它关掉：
 *   1. **默认必须是关的** —— 它是全项目唯一一个「会主动把屏幕内容发到上游」
 *      的功能。开关接反了没有任何提示，她照样在截图。
 *   2. **拿到的那句话不能变成监控播报** —— 能提一句「你在干嘛」是陪伴，
 *      念出屏幕上的字就是不合适。模型的默认倾向正好相反，所以要钉死在提示词里。
 *
 * 跑法：node test/proactive-look.test.js
 */
'use strict';
const P = require('../proactive.js');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

/* ------------------------------------------------- A. 问视觉模型什么 */
{
  const q = P.peekQuestion();
  ok('问句拿得到、不是空的', typeof q === 'string' && q.length > 30, String(q && q.length));
  ok('问的是「在干什么」', /干什么/.test(q), q);
  ok('问句里明写不许念屏幕上的字', /不要念/.test(q) && /密码/.test(q), q);
  ok('给了「看不出来」这个出口', /看不出来/.test(q), q);
  ok('问句是稳定的（同一次运行里调两次一样）', P.peekQuestion() === q);
  ok('要点是短的：没有要求长描述', /不超过\s*30/.test(q), q);
}

/* ------------------------------------------------- B. 拿回来的话怎么收 */
{
  const c = P.cleanPeek;

  ok('正常一句原样留着', c('他正在看代码编辑器') === '他正在看代码编辑器', c('他正在看代码编辑器'));
  ok('开头括号里的动作剥掉', c('（看了一眼）他正在看网页') === '他正在看网页', c('（看了一眼）他正在看网页'));
  ok('加粗壳剥掉', c('**他在打游戏**') === '他在打游戏', c('**他在打游戏**'));
  ok('整句被引号包着 → 剥掉引号', c('「他在开会」') === '他在开会', c('「他在开会」'));
  ok('多行只留第一行', c('他在写代码\n屏幕上还有个报错框') === '他在写代码', c('他在写代码\n屏幕上还有个报错框'));

  /* 「看不到」的每一种说法都算没看到 —— 不然这几个字会原样进提示词，
     她就会说「看到你在看不出来」。 */
  ok('看不出来 → 空串', c('看不出来') === '', c('看不出来'));
  ok('看不出来。→ 空串（带标点也算）', c('看不出来。') === '', c('看不出来。'));
  ok('看不清楚 → 空串', c('看不清楚') === '', c('看不清楚'));
  ok('黑屏 → 空串', c('黑屏') === '', c('黑屏'));
  ok('无法识别 → 空串', c('无法识别') === '', c('无法识别'));
  ok('空 / null / undefined 都不炸', c('') === '' && c(null) === '' && c(undefined) === '');
  ok('纯空白也是空', c('   \n  ') === '', JSON.stringify(c('   \n  ')));

  /* 提示词里只留了 40 字的位置，超了按标点断，别从词中间砍 */
  const long = c('这个人正在写代码，' + '然后把报错框关掉'.repeat(10));
  ok('超长截到 40 字以内', long.length <= 40, String(long.length));
  ok('有标点就断在那儿，不留个悬空的逗号', long === '这个人正在写代码', long);

  const noPunc = c('他' + '在写'.repeat(40));
  ok('一个标点都没有时老实切 40，不硬找', noPunc.length === 40, String(noPunc.length));
}

/* ------------------------------------------------- C. 那句话真的进了提示词 */
{
  let D = null;
  try { D = require('../deepseek.js'); } catch (e) {
    console.log('（deepseek.js 读不进来，跳过提示词那几条：' + ((e && e.message) || e) + '）');
  }
  if (D && typeof D.proactivePrompt === 'function') {
    const seen = D.proactivePrompt({
      kind: 'long_silence', minutes: 20, lastUserLine: '这段跑不通', avoid: [], screen: '调试一个报错窗口',
    });
    ok('看到的画面进了提示词', seen.indexOf('调试一个报错窗口') >= 0, seen.slice(0, 120));
    ok('提示词里明写「一个字都不许念」', /一个字都不许念/.test(seen), seen);
    ok('提示词里点名禁掉「我看到你的屏幕」', /我看到你的屏幕/.test(seen), seen);
    ok('提示词还是以【自主开口】开头（没被这个功能挤掉）', /^【自主开口】/.test(seen), seen.slice(0, 30));
    ok('该有的兜底出口还在（[skip]）', /\[skip\]/.test(seen), seen);

    const blank = D.proactivePrompt({ kind: 'ambient', minutes: 20, avoid: [] });
    ok('没瞥屏幕时提示词里不提这茬', blank.indexOf('瞥了一眼') < 0 && blank.indexOf('不许念') < 0, blank.slice(0, 120));

    /* 模型偶尔会连说带解释地回一长段，deepseek.js 里还留了一道 40 字硬截 */
    const longSeen = D.proactivePrompt({ kind: 'ambient', minutes: 5, avoid: [], screen: '啊'.repeat(80) });
    ok('画面超长也不会把提示词撑爆', longSeen.length < 1200, String(longSeen.length));
  }
}

console.log('\n' + (bad ? 'FAIL ' : 'ALL PASS ') + (total - bad) + '/' + total);
process.exit(bad ? 1 : 0);
