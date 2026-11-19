/* 动作行时序：工具跑得比「量一次头顶」还快时，那句话不能丢。
 *
 * 2026-XX 的老大反馈：「让他看看屏幕 / 做个 mp3，对话框什么都没有，就一个光标在闪，
 * 最后才蹦出回答」。查下来是主进程自己把那句动作行丢了：
 *   tool:start → bubbleAct() 里 await bubbleStart()（要现量头顶，几十上百毫秒）
 *   tool:done  → finally 里 bubbleActEnd() 当场 ++bubbleActSeq，把上面那句判成过期
 *   → bubble:act 压根没发到页面，页面上只剩 reset() 打开的 caret 在那儿闪。
 *
 * main.js 要 electron 才能整个跑起来，所以这里只把那段状态机源码抽出来，
 * 配一个假时钟和一个可控的 bubbleStart 真跑一遍。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const mainPath = process.argv[2] || path.join(__dirname, '..', 'main.js');
const src = fs.readFileSync(mainPath, 'utf8');
function grab(re) {
  const m = src.match(re);
  if (!m) throw new Error('抽不到源码：' + re);
  return m[0];
}

const optional = (re) => { const m = src.match(re); return m ? m[0] : ''; };
const decls = grab(/let bubbleActing = false;[\s\S]*?let bubbleActTimer = null;[^\n]*/);
const consts = grab(/const ACT_MIN_MS = \d+;[^\n]*\nconst ACT_SETTLE_MAX = \d+;[^\n]*/);
const fns = [
  grab(/function bubbleAct\([\s\S]*?\n\}/),
  grab(/function bubbleActEnd\([\s\S]*?\n\}/),
  optional(/function scheduleActFade\([\s\S]*?\n\}/),
  optional(/function finishActLine\([\s\S]*?\n\}/),
].join('\n');

let fails = 0;
const ok = (cond, msg) => {
  if (cond) console.log('pass ' + msg);
  else { fails++; console.log('FAIL ' + msg); }
};

/* ---------------- 假时钟 ---------------- */
function makeClock() {
  let now = 0;
  let seq = 0;
  let timers = [];
  return {
    setTimeout(fn, ms) { const id = ++seq; timers.push({ id, at: now + (Number(ms) || 0), fn }); return id; },
    clearTimeout(id) { timers = timers.filter((t) => t.id !== id); },
    now: () => now,
    advance(ms) {
      const target = now + ms;
      for (;;) {
        timers.sort((a, b) => (a.at - b.at) || (a.id - b.id));
        const t = timers[0];
        if (!t || t.at > target) break;
        timers.shift();
        now = t.at;
        t.fn();
      }
      now = target;
    },
    pending: () => timers.length,
  };
}

function makeWorld() {
  const clock = makeClock();
  const sent = [];
  const holds = [];
  let resolveStart = null;
  const ctx = {
    bubbleTimer: null,
    bubbleGuard: null,
    bubbleStart: () => new Promise((r) => { resolveStart = r; }),
    bubbleSend: (name, payload) => sent.push({ name, payload, t: clock.now() }),
    bubbleHold: (ms) => holds.push({ ms, t: clock.now() }),
    bubbleWin: null,          // 逼它走 bubbleStart 那条路（第一次干活就是这个状态）
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Date: { now: () => clock.now() },
    Promise, Math, String, Number,
  };
  const api = vm.runInNewContext(
    decls + '\n' + consts + '\n' + fns +
    '\n;({ bubbleAct: bubbleAct, bubbleActEnd: bubbleActEnd, state: () => ({ open: bubbleActOpen, at: bubbleActAt }) })',
    ctx
  );
  return {
    api, sent, holds, clock,
    resolveStart: () => { const r = resolveStart; resolveStart = null; if (r) r(); },
    acts: () => sent.filter((s) => s.name === 'bubble:act'),
    texts: () => sent.filter((s) => s.name === 'bubble:act').map((s) => s.payload.text),
  };
}
const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

(async () => {
  /* ===== 1. 老大遇到的那个场景：工具 30ms 就干完，量头顶还没回来 ===== */
  {
    const w = makeWorld();
    w.api.bubbleAct('我看看 main.js');
    await tick();
    ok(w.texts().length === 0, '还没上屏（bubbleStart 没回来）');

    w.clock.advance(30);          // 工具干完了
    w.api.bubbleActEnd();         // 对应 agentTurn 的 finally
    await tick();
    ok(w.texts().length === 0, '收尾先到，这一刻仍然没上屏');

    w.clock.advance(70);          // 量头顶终于回来了
    w.resolveStart();
    await tick();
    ok(w.texts().includes('我看看 main.js'), '★ 晚到的动作行照样上屏了（老代码这里会被丢掉）');
    ok(w.holds.length === 0, '刚上屏时还没有人给它设停留');

    w.clock.advance(799);
    await tick();
    ok(w.texts().filter((t) => t === '').length === 0, '不到 800ms 不许收');
    w.clock.advance(1);
    await tick();
    ok(w.texts().filter((t) => t === '').length === 1, '亮够 800ms 之后收掉（正好一次）');
    ok(w.holds.length === 1 && w.holds[0].ms === 1200, '收完再停 1.2s 才散');
  }

  /* ===== 2. 正常慢工具：上屏之后立刻收，但也要亮够 ===== */
  {
    const w = makeWorld();
    w.api.bubbleAct('我跑一下 npm test');
    await tick();
    w.clock.advance(50);          // 量头顶回来了（比工具快）
    w.resolveStart();
    await tick();
    ok(w.texts().includes('我跑一下 npm test'), '正常场景：当场就上屏');

    w.clock.advance(2000);        // 工具慢慢跑
    w.api.bubbleActEnd();
    await tick();
    ok(w.texts().filter((t) => t === '').length === 0, '干完了也不当场上屏抹掉（已经亮够了才轮到）');
    w.clock.advance(0);
    await tick();
    ok(w.texts().filter((t) => t === '').length === 1, '亮够之后收掉');
  }

  /* ===== 3. 一句话都没干的轮次：不许碰气泡 ===== */
  {
    const w = makeWorld();
    w.api.bubbleActEnd();
    await tick();
    ok(w.acts().length === 0, '纯聊天轮：一个 bubble:act 都不发');
    ok(w.holds.length === 0, '也不设停留（不然好好一句回复会被提前收走）');
    ok(w.clock.pending() === 0, '没留下定时器');
  }

  /* ===== 4. 连发三句：只留最后一句，收尾只收一次 ===== */
  {
    const w = makeWorld();
    w.api.bubbleAct('我看看 a.js');
    await tick();
    w.clock.advance(50);
    w.resolveStart();             // 第一句上屏
    await tick();

    w.api.bubbleAct('我看看 b.js');   // 第二句：清掉计时、重新等
    await tick();
    w.clock.advance(50);
    w.resolveStart();
    await tick();

    w.api.bubbleAct('我看看 c.js');
    await tick();
    w.clock.advance(50);
    w.resolveStart();
    await tick();

    const shown = w.texts().filter((t) => t !== '');
    ok(shown[shown.length - 1] === '我看看 c.js', '屏幕上留的是最后那句');
    ok(w.clock.pending() <= 2, '没有攒下一堆没人管的定时器');

    w.api.bubbleActEnd();
    await tick();
    w.clock.advance(900);
    await tick();
    ok(w.texts().filter((t) => t === '').length === 1, '三句连发也只收一次');
  }

  /* ===== 5. bubbleStart 彻底失败（窗口建不起来）：也得收，不能挂死 ===== */
  {
    const w = makeWorld();
    w.api.bubbleAct('我看看 main.js');
    await tick();
    w.clock.advance(20);
    w.api.bubbleActEnd();
    await tick();
    w.clock.advance(1999);
    await tick();
    ok(w.holds.length === 0, '兜底时间没到，先不动');
    w.clock.advance(1);           // 2000ms 兜底
    await tick();
    ok(w.texts().filter((t) => t === '').length === 1, '兜底到点把气泡收掉（不留个空气泡在屏上）');
  }

  console.log(fails === 0 ? '\nALL PASS' : '\nFAILED ' + fails);
  process.exit(fails === 0 ? 0 : 1);
})();
