'use strict';

/* 气泡闸门（agent/bubble-gate.js）的单测。
 *
 * 这段逻辑以前长在 main.js 里 —— main.js 依赖 electron，一行测试都跑不到，
 * 结果她写文件时直接崩了个 ReferenceError（用了没定义的常量）。
 * 抽出来以后在这里把所有分支按住。 */

const fs = require('fs');
const path = require('path');
const { createBubbleGate } = require('../agent/bubble-gate');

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

/* 可控时钟：不真的等 350ms，也让测试能断言「此刻有没有排着定时器」 */
function makeClock() {
  let seq = 0;
  const q = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; q.set(id, { fn: fn, ms: ms }); return id; },
    clearTimeout(id) { q.delete(id); },
    tick() {
      const all = Array.from(q.entries());
      q.clear();                       // 先清空再跑，防止回调里再排队导致死循环
      for (const it of all) it[1].fn();
      return all.length;
    },
    size() { return q.size; },
  };
}

function mk(extra) {
  const clock = makeClock();
  const shown = [];
  const g = createBubbleGate(Object.assign({
    delayMs: 350,
    onShow: (t) => { shown.push(t); },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  }, extra || {}));
  return { g: g, clock: clock, shown: shown };
}

console.log('-- 说话轮：先攒，攒够窗口再放');
{
  const { g, clock, shown } = mk();
  g.delta('我');
  g.delta('先');
  eq(shown.length, 0, '窗口没到之前一个字都不上屏');
  eq(clock.size(), 1, '排了一个定时器（不是每段排一个）');
  clock.tick();
  eq(shown.join(''), '我先', '到点一次性放出来（拼起来是对的）');
  eq(clock.size(), 0, '放完定时器就清了');
}
{
  const { g, clock, shown } = mk();
  g.delta('我');
  clock.tick();
  g.delta('看看');
  eq(shown.join(''), '我看看', '开口之后就立刻跟上，不再等窗口');
  eq(clock.size(), 0, '已经开口了就不再排定时器');
}
{
  /* 每段只发增量：不能把前面发过的又发一遍（会重复出字） */
  const { g, clock, shown } = mk();
  g.delta('abc');
  clock.tick();
  eq(shown.length, 1, '第一块发了一次');
  eq(shown[0], 'abc', '内容是第一块');
  g.delta('de');
  eq(shown.length, 2, '第二块又是一次');
  eq(shown[1], 'de', '只发新增的那 2 个字，不是 abcde');
  eq(shown.join(''), 'abcde', '拼起来完整');
}

console.log('-- 说话轮：done 时把尾巴补上，一个字都不能丢');
{
  const { g, shown } = mk();
  g.delta('老大，');
  g.delta('弄好了。');
  g.done(false);
  eq(shown.join(''), '老大，弄好了。', 'done(false) 不等窗口，立刻补齐');
}
{
  const { g, shown } = mk();
  g.delta('说完了');
  g.done(false);
  g.done(false);
  eq(shown.join(''), '说完了', '重复 done 不会把同一段再发一次');
}
{
  const { g, shown } = mk();
  g.done(false);
  eq(shown.length, 0, '没有正文时 done 什么也不发（不冒空气泡）');
}

console.log('-- 逐字流：一个字不丢、顺序不乱');
{
  const { g, clock, shown } = mk();
  const text = '老大，这个页面我写好了，双击就能看。';
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    g.delta(chars[i]);
    if (i % 5 === 4) clock.tick();     // 中途放几块出来，模拟真流式
  }
  g.done(false);
  clock.tick();
  eq(shown.join(''), text, '拼起来和原文一模一样');
  eq(shown.length > 1, true, '确实是分多块出去的（不是憋到最后一次性吐）');
}

console.log('-- 干活轮：一个字都不上屏');
{
  const { g, clock, shown } = mk();
  g.delta('我先看看这个文件');
  g.toolCallStart();
  clock.tick();
  eq(shown.length, 0, 'toolCallStart 之后，之前攒的直接扔掉，定时器到点也不冒');
  eq(g.state().pend, '', '积压被清空');
  eq(g.state().isTool, true, '已判定为干活轮');
}
{
  const { g, shown } = mk();
  g.toolCallStart();
  g.delta('接下来我要写');
  g.delta('三个文件');
  g.done(true);
  eq(shown.length, 0, '干活轮全程静音，done 也不补');
}
{
  /* 兜底：整轮只回 tool_calls、正文为空，可能压根没收到 onToolCallStart */
  const { g, shown } = mk();
  g.delta('手滑漏出来的半句');
  g.done(true);
  eq(shown.length, 0, 'done(true) 兜底判为干活轮，残句不补');
}
{
  const { g, clock, shown } = mk();
  g.delta('等窗口');
  g.toolCallStart();
  /* 定时器已经被 cancel，再 tick 也不该有东西 */
  const fired = clock.tick();
  eq(fired, 0, '定时器确实被取消了（tick 没东西可跑）');
  eq(shown.length, 0, '窗口到点之后也没冒出来');
}

console.log('-- 出错 / 中止');
{
  const { g, clock, shown } = mk();
  g.delta('说到一半');
  g.fail();
  clock.tick();
  eq(shown.length, 0, 'fail 清掉定时器，不会再冒出半句');
  eq(clock.size(), 0, '定时器表是空的');
}
{
  /* 已经开口之后，后面每段是立刻放的（不攒），所以 fail 只会影响还没开口的情况 */
  const { g, clock, shown } = mk();
  g.delta('已经上屏的');
  clock.tick();
  eq(shown.join(''), '已经上屏的', '先放出来一块');
  g.fail();
  eq(shown.join(''), '已经上屏的', 'fail 不追回已经显示的内容');
  eq(clock.size(), 0, '定时器清干净');
}
{
  /* 还没开口就失败：攒着的那半句一个字都不能漏出去 */
  const { g, clock, shown } = mk();
  g.delta('说到一半就断了');
  g.fail();
  clock.tick();
  eq(shown.length, 0, '没开口时 fail，攒的字不会漏出去');
  eq(g.state().pend, '', '也不会留在积压里等下次冒出来');
}

console.log('-- 边界与脏值');
{
  const { g, clock, shown } = mk();
  g.delta('');
  g.delta(null);
  g.delta(undefined);
  eq(clock.size(), 0, '空串 / null / undefined 不占位、不排定时器');
  eq(g.state().pend, '', '积压还是空的');
  g.delta(0);
  g.delta(false);
  g.done(false);
  eq(shown.join(''), '0false', '数字和布尔照样转成字（不崩）');
}
{
  const clock = makeClock();
  let called = 0;
  const g = createBubbleGate({ setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });  // 没给 onShow
  g.delta('x');
  clock.tick();
  called++;
  eq(called, 1, 'onShow 没传也不崩（用空函数兜底）');
}
{
  const clock = makeClock();
  const shown = [];
  const g = createBubbleGate({
    delayMs: '不是数字',
    onShow: (t) => shown.push(t),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  g.delta('x');
  eq(clock.size(), 1, 'delayMs 传垃圾也能跑');
  clock.tick();
  eq(shown.join(''), 'x', '而且照样能放出来');
}
{
  const { g, clock, shown } = mk({ delayMs: 0 });
  g.delta('立刻');
  eq(shown.length, 0, 'delayMs=0 也不是同步吐（仍然走一次定时器）');
  clock.tick();
  eq(shown.join(''), '立刻', 'tick 之后出来');
}
{
  const { g } = mk();
  const st = g.state();
  eq(JSON.stringify(st), JSON.stringify({ pend: '', shown: false, isTool: false, pending: false }), '初态干净');
  g.delta('x');
  eq(g.state().pending, true, 'state 能看到有待触发的定时器');
  g.toolCallStart();
  eq(JSON.stringify(g.state()), JSON.stringify({ pend: '', shown: false, isTool: true, pending: false }), '干活轮的 state 也对得上');
}

console.log('-- 静态守卫：main.js 里不许「用了没定义」');
{
  /* 这一条是这次事故（AGENT_SHOW_DELAY_MS is not defined）留下的教训：
     main.js 依赖 electron，单测跑不到它，只能靠静态检查兜住。 */
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const used = new Set();
  const defs = new Set();
  let m;
  const ru = /\bAGENT_[A-Z0-9_]+\b/g;
  while ((m = ru.exec(src))) used.add(m[0]);
  const rd = /\bconst\s+(AGENT_[A-Z0-9_]+)\s*=/g;
  while ((m = rd.exec(src))) defs.add(m[1]);

  const missing = Array.from(used).filter((x) => !defs.has(x));
  eq(missing.length, 0, 'main.js 里用到的 AGENT_ 常量全都有定义', missing.join(', '));
  eq(defs.has('AGENT_SHOW_DELAY_MS'), true, 'AGENT_SHOW_DELAY_MS 确实定义了（点名防回归）');
  eq(/AGENT_SHOW_DELAY_MS\s*=\s*\d+/.test(src), true, '而且给的是具体数字，不是又忘了写值');
}

console.log('-- 静态守卫：main.js 真的接到了闸门上');
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  ok(src.indexOf("require('./agent/bubble-gate')") >= 0, 'main.js 引了 bubble-gate');
  ok(src.indexOf('gate.delta(d)') >= 0, 'onDelta 走 gate.delta');
  ok(src.indexOf('gate.toolCallStart()') >= 0, 'onToolCallStart 走 gate.toolCallStart');
  ok(src.indexOf('gate.done(calls > 0)') >= 0, 'onDone 走 gate.done（带工具调用数兜底）');
  ok(src.indexOf('gate.fail()') >= 0, 'onFail 走 gate.fail');
  ok(!/flushPend|cancelShow|isToolRound|showTimer/.test(src), '旧的局部缓冲变量已经清干净（没有半套逻辑并存）');
  ok(src.indexOf('createBubbleGate') >= 0 && src.indexOf("require('./agent/bubble-gate')") >= 0, '模块确实被 require 进来而不是只写了名字');
}

console.log('');
console.log(pass + '/' + (pass + fail) + ' 通过');
if (fail) { console.log('有 ' + fail + ' 项没过'); process.exit(1); }
