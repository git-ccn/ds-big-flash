'use strict';

/* 动作行（agent/action-line.js）的单测。
 *
 * 这东西的输出会直接显示在老大眼前，所以比逻辑更值得测的是**它会不会崩**：
 * args 是模型给的原始 JSON 字符串，可能是空的、坏的、带换行的、带密钥的。
 * 任何一条把它搞崩，整轮对话就跟着崩。 */

const { actLine, parseArgs, clean, baseName } = require('../agent/action-line');

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('pass ' + name); }
  else {
    fail++;
    console.log('FAIL ' + name + (extra === undefined ? '' : '  -> ' + extra));
  }
}
function eq(actual, expect, name) {
  ok(actual === expect, name, '期望 ' + JSON.stringify(expect) + '，实际 ' + JSON.stringify(actual));
}

/* ---------------- 参数解析：坏输入一律当空对象，绝不抛 ---------------- */

eq(JSON.stringify(parseArgs('{"path":"a.md"}')), '{"path":"a.md"}', 'parseArgs: 正常 JSON');
eq(JSON.stringify(parseArgs({ path: 'a.md' })), '{"path":"a.md"}', 'parseArgs: 已经是对象');
eq(JSON.stringify(parseArgs('')), '{}', 'parseArgs: 空串');
eq(JSON.stringify(parseArgs(null)), '{}', 'parseArgs: null');
eq(JSON.stringify(parseArgs('{坏掉的')), '{}', 'parseArgs: 坏 JSON 不抛');
eq(JSON.stringify(parseArgs('[1,2]')), '{}', 'parseArgs: 数组当空对象');
eq(JSON.stringify(parseArgs('"字符串"')), '{}', 'parseArgs: 标量当空对象');

/* ---------------- 清洗：控制字符 / 双向覆写符 / 截断 ---------------- */

eq(clean('  a\n\nb\tc  '), 'a b c', 'clean: 换行制表压成单个空格');
eq(clean('去\u202e倒过来\u202c'), '去 倒过来', 'clean: 双向覆写符被清掉，首尾仍是 trim 过的');
eq(clean('x'.repeat(100), 10).length, 10, 'clean: 截断到指定长度');
ok(clean('x'.repeat(100), 10).endsWith('…'), 'clean: 截断后带省略号');

eq(baseName('D:\\company\\ai-agentDemo\\main.js'), 'main.js', 'baseName: Windows 绝对路径');
eq(baseName('notes/todo.md'), 'todo.md', 'baseName: 相对路径');
eq(baseName('a\\b/c.js'), 'c.js', 'baseName: 混合分隔符');
eq(baseName(''), '', 'baseName: 空串');

/* ---------------- 各个工具的人话版本 ---------------- */

{
  const r = actLine('read_file', '{"path":"deepseekQ版本/鼠控版桌面/main.js"}');
  eq(r.text, '我看看 main.js', 'read_file: 只说文件名，不说全路径');
  eq(r.ok, 'main.js 看完了', 'read_file: 完成句带文件名');
  eq(r.fail, 'main.js 没看成', 'read_file: 失败句也说清是哪个文件');
}
{
  const r = actLine('write_file', '{"path":"D:\\\\a\\\\b\\\\layer\\\\bubble.html","content":"xxx"}');
  eq(r.text, '我在写 bubble.html', 'write_file: 反斜杠绝对路径');
  ok(r.ok.indexOf('bubble.html') === 0, 'write_file: 完成句以文件名开头');
}
{
  const r = actLine('run_command', '{"program":"npm","args":["test"]}');
  eq(r.text, '我跑一下 npm test', 'run_command: 程序名 + 参数');
  eq(r.ok, '跑完了', 'run_command: 完成句');
}
{
  /* 密钥不能顺带糊到屏幕上 */
  const r = actLine('run_command', '{"program":"node","args":["x.js","--token=abc123secret"]}');
  ok(r.text.indexOf('abc123secret') < 0, 'run_command: 密钥被打码', r.text);
  ok(r.text.indexOf('--token=***') >= 0, 'run_command: 打码后还能看出是哪个参数', r.text);
}
{
  const r = actLine('run_command', '{"program":"git","args":["commit","-m","修好了","还有一个","多余的"]}');
  ok(r.text.indexOf('多余的') < 0, 'run_command: 只看前 3 个参数，不铺满气泡', r.text);
}
{
  const r = actLine('web_search', '{"query":"上海天气"}');
  eq(r.text, '我搜一下「上海天气」', 'web_search: 带真实搜索词');
  eq(r.ok, '搜到了', 'web_search: 完成句');
}
{
  const r = actLine('web_search', '{"query":"' + '很长的搜索词'.repeat(10) + '"}');
  ok(r.text.length <= 30, 'web_search: 超长搜索词被截断', r.text.length);
}
{
  const r = actLine('web_fetch', '{"url":"https://www.example.com/a/b?c=1"}');
  eq(r.text, '我打开 example.com 看看', 'web_fetch: 只留域名');
}
{
  const r = actLine('web_fetch', '{"url":"not a url"}');
  ok(r.text.indexOf('我打开') === 0, 'web_fetch: 坏网址也不崩', r.text);
}

{
  const r = actLine('screenshot', '{}');
  eq(r.text, '我看看你屏幕', 'screenshot: 说的是人话，不是「我调一下 screenshot」');
  eq(r.ok, '看完了', 'screenshot: 完成句');
}
{
  const r = actLine('screenshot', '{"display":2}');
  ok(r.text.indexOf('我看看你屏幕') === 0, 'screenshot: 带屏号也不崩', r.text);
}
{
  const r = actLine('look_at_image', '{"path":"C:/a/shots/1.png"}');
  eq(r.text, '我仔细看看 1.png', 'look_at_image: 只说文件名');
}
/* ---------------- 兜底路径 ---------------- */

{
  const r = actLine('mcp__my-server__query_docs', '{"library":"react"}');
  eq(r.text, '我调一下 query_docs', 'MCP 工具：取名字最后一段');
}
{
  const r = actLine('read_file', '');
  eq(r.text, '我翻一下文件', 'read_file: 没参数时退回通用句');
}
{
  const r = actLine('write_file', null);
  eq(r.text, '我在写东西', 'write_file: null 参数');
}
{
  const r = actLine('run_command', '{坏 JSON');
  eq(r.text, '我去跑个命令', 'run_command: 坏 JSON 退回通用句不抛');
}
{
  const r = actLine('', '');
  ok(r.text.length > 0 && r.ok.length > 0, '空工具名也有话说', JSON.stringify(r));
}
{
  const r = actLine('read_file', '{"path":"' + 'x'.repeat(500) + '"}');
  ok(r.text.length <= 30, '超长文件名被截断，气泡不会撑爆', r.text.length);
}

/* ---------------- 不变量：不管输入什么，输出都得能显示 ---------------- */

const weird = [
  ['read_file', '{"path":"a\\u0000b\\u202ec.html"}'],
  ['web_search', '{"query":"\\n\\n\\n"}'],
  ['run_command', '{"program":"","args":[]}'],
  ['run_command', '{"args":"不是数组"}'],
  ['write_file', '{"path":123}'],
  ['nonsense', undefined],
];
let allOk = true;
for (const [n, a] of weird) {
  try {
    const r = actLine(n, a);
    if (!r || typeof r.text !== 'string' || !r.text.trim()
      || typeof r.ok !== 'string' || !r.ok.trim()
      || typeof r.fail !== 'string' || !r.fail.trim()) allOk = false;
    if (/[\u0000-\u001f]/.test(r.text)) allOk = false;
  } catch (e) {
    allOk = false;
    console.log('  崩了：' + n + ' ' + String(e.message));
  }
}
ok(allOk, '任何怪输入都返回一句非空、无控制字符的话');

/* ---------------- 静态守卫：接线断了，功能就静默失效 ----------------
 *
 * 这次修的本来就是这种 bug：main.js 里写了 4 处 sayNote，
 * 前端一个字都没接 —— 代码看着一切正常，屏幕上什么都没有。
 * 所以「模块本身对」不够，还得钉住「它真的被接到了显示的那一头」。 */

const fsm = require('fs');
const pth = require('path');
function readFile(rel) {
  return fsm.readFileSync(pth.join(__dirname, '..', rel), 'utf8');
}

const mainSrc = readFile('main.js');
ok(mainSrc.indexOf("require('./agent/action-line')") >= 0, 'main.js 真的 require 了 action-line');
ok(/function bubbleAct\(/.test(mainSrc), 'bubbleAct 有定义（不是只调用）');
ok(/kind === 'tool:start'[\s\S]{0,700}bubbleAct\(/.test(mainSrc), 'tool:start 会往气泡推动作行');
ok(mainSrc.indexOf('bubbleActEnd()') >= 0, '这一轮结束会把动作行收掉');
ok(mainSrc.indexOf("'我去跑一下'") < 0, '写死的通用播报已经换成真实动作');

const bubbleSrc = readFile('layer/bubble.html');
ok(bubbleSrc.indexOf("name === 'bubble:act'") >= 0, '气泡页面处理 bubble:act');
ok(/function actShow\(/.test(bubbleSrc) && /function actStop\(/.test(bubbleSrc), '动作行有进有清');
ok(/if \(acting\) actStop\(\)/.test(bubbleSrc), '正文来了动作行会让位（不然正文被压在后面）');

/* ---- 气泡时序：计时器漏清是**看不出来**的那种 bug ----
 * bubbleActEnd() 在 agentTurn 的 finally 里跑，它设「1.2s 后就散」；
 * bubbleDone() 紧接着让页面开始逐字打回复。以前 bubbleDone 只清 bubbleGuard、
 * 不清 bubbleTimer，于是不管她说多长，1.2 秒一到整个气泡窗就被 hide ——
 * 表现是「干完活一开口，气泡闪一下就没了」，而代码读起来每一步都对。
 * main.js 要 electron 才能跑，这个时序没法单测，只能在这里静态钉死。 */
function fnBody(src, re) {
  const m = src.match(re);
  return m ? m[0] : '';
}
const doneBody = fnBody(mainSrc, /function bubbleDone\([\s\S]*?\n\}/);
const startBody = fnBody(mainSrc, /async function bubbleStart\([\s\S]*?\n\}/);
const actEndBody = fnBody(mainSrc, /function bubbleActEnd\([\s\S]*?\n\}/);
const finishBody = fnBody(mainSrc, /function finishActLine\([\s\S]*?\n\}/);
const actBody = fnBody(mainSrc, /function bubbleAct\([\s\S]*?\n\}/);

ok(doneBody.length > 0, 'bubbleDone 还在（改了名这条守卫要跟着改）');
/* 这一条盯的是 2026-XX 修的那个坑：收尾时如果先 ++bubbleActSeq，
   还在 bubbleStart 里排队（等量头顶）的那句动作行就被判成过期丢掉 ——
   屏幕上是「空气泡 + 一个闪的光标」，一直闪到正文出来，看着像全程没干活。 */
ok(!/bubbleActSeq\+\+/.test(actEndBody), 'bubbleActEnd 不许自己作废序号：快工具会吞掉还没上屏的动作行');
ok(/bubbleActTimer\s*=\s*setTimeout/.test(actEndBody), 'bubbleActEnd 走计时收尾，不当场撤');
ok(/bubbleActAt = Date\.now\(\)/.test(actBody), 'bubbleAct 真正上屏之后才起算亮多久');
ok(finishBody.length > 0, '动作行收尾函数还在（改了名这条守卫要跟着改）');
ok(/bubbleHold\(/.test(finishBody), '收尾确实会设停留计时（这守卫的前提）');
ok(!/bubbleHold\([\s\S]{0,20}bubbleGuard/.test(finishBody), '有正文在打的时候不乱设停留（会把正文收掉）');
ok(/bubbleTimer[\s\S]{0,80}clearTimeout/.test(doneBody), 'bubbleDone 会撤掉 bubbleTimer（不然回复 1.2s 就被藏）');
ok(/bubbleGuard[\s\S]{0,80}clearTimeout/.test(doneBody), 'bubbleDone 的保险丝还在');
ok(/bubbleGuard[\s\S]{0,80}clearTimeout/.test(startBody), 'bubbleStart 也会撤掉上一轮的保险丝');

const saySrc = readFile('layer/say.html');
ok(/typeof s\.note === 'string'/.test(saySrc), '状态条真的接住了 note（以前收到就扔）');
ok(saySrc.indexOf('placeholderNow') >= 0, 'note 确实显示出来了');

/* 内联脚本的语法错误没有任何测试能发现 —— 表现是「窗口起来了，但什么都不响应」。
   这次动的正好是两个 HTML 里的 <script>，顺手按一下。 */
const vmMod = require('vm');
for (const page of ['layer/bubble.html', 'layer/say.html', 'layer/chat.html']) {
  const html = readFile(page);
  const blocks = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g));
  let bad = '';
  for (const blk of blocks) {
    try { new vmMod.Script(blk[1]); } catch (e) { bad = String(e.message); }
  }
  ok(blocks.length > 0 && !bad, page + ' 的内联脚本语法没问题', bad);
}

const pkgSrc = readFile('package.json');
ok(pkgSrc.indexOf('action-line.test.js') >= 0, '这个单测挂进了 npm test');

console.log('\n' + (fail ? 'FAILED ' + fail + ' / ' + (pass + fail) : 'ALL PASS ' + pass));
process.exit(fail ? 1 : 0);
