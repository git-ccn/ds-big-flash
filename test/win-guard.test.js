/* 窗口看门狗单测：不联网、不起 Electron，只打 win-guard.js 的判断逻辑。
 *
 * 为什么必须测：这个模块的全部价值在于「出事了它自己回来」，而它的每一条
 * 判错都不会当场报错 ——
 *   · 把老大主动收起来的窗口又弹回去 → 他点一次托盘，窗口自己跳出来一次；
 *   · 把还在正常跑的页面判成死掉去 reload → 她的动作、表情、对话上下文全清空；
 *   · 窗口跑到屏幕外却当成"看得见" → 那就是这次要治的病，白装。
 * 这三种都只有挂机半天之后才会被发现。所以这里用假窗口把每条都钉死。
 *
 * 跑法：node test/win-guard.test.js
 */
const { EventEmitter } = require('events');
const { createGuard, bestRatio, homeBounds, overlapArea, VISIBLE_RATIO } = require('../win-guard.js');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PRIMARY = { x: 0, y: 0, width: 1920, height: 1080 };
const SECOND = { x: 1920, y: 0, width: 1920, height: 1080 };

/* ------------------------------------------------------------ 假窗口 */
function fakeWin(o) {
  const opt = o || {};
  const w = new EventEmitter();
  const calls = [];
  let visible = opt.visible !== false;
  let bounds = opt.bounds || { x: 100, y: 100, width: 520, height: 700 };
  let destroyed = false;

  w.calls = calls;
  w.isDestroyed = () => destroyed;
  w.destroy = () => { destroyed = true; };
  w.isVisible = () => visible;
  w.showInactive = () => { visible = true; calls.push('show'); };
  w.hide = () => { visible = false; calls.push('hide'); };
  w.getBounds = () => Object.assign({}, bounds);
  w.setBounds = (b) => { bounds = Object.assign({}, b); calls.push('setBounds'); };
  w.getOpacity = () => 1;
  w.setOpacity = () => calls.push('opacity');
  w.setAlwaysOnTop = () => calls.push('pin');
  /* webContents 上的事件必须真的转发出去，否则 attach() 挂的
     render-process-gone / unresponsive 在测试里等于没挂 */
  const wcEvents = new EventEmitter();
  w.webContents = {
    isDestroyed: () => false,
    isLoading: () => !!opt.loading,
    reload: () => calls.push('reload'),
    executeJavaScript: () => (opt.probe ? opt.probe() : Promise.resolve(1)),
    on: (name, fn) => wcEvents.on(name, fn),
  };
  w.emitWC = (name, ...args) => wcEvents.emit(name, ...args);
  w.visible = () => visible;
  w.bounds = () => Object.assign({}, bounds);
  return w;
}

function guardFor(win, extra) {
  const g = createGuard(Object.assign({
    getWin: () => win(),
    getAreas: () => [PRIMARY, SECOND],
    getHome: () => PRIMARY,
    tickMs: 1000,
    probeEvery: 1,
    probeTimeout: 200,
    log: () => {},
  }, extra || {}));
  return g;
}

(async function main() {
  /* ---------------------------------------------------- 纯几何（不用 async） */
  ok('overlapArea 完全在内 = 整块面积',
    overlapArea({ x: 10, y: 10, width: 100, height: 100 }, PRIMARY) === 10000);
  ok('overlapArea 完全不沾 = 0',
    overlapArea({ x: 5000, y: 5000, width: 100, height: 100 }, PRIMARY) === 0);

  const bOnScreen = { x: 1400, y: 300, width: 520, height: 700 };
  ok('bestRatio：整窗在主屏 = 1', Math.abs(bestRatio(bOnScreen, [PRIMARY]) - 1) < 1e-9);

  /* 挂在屏幕右下角外、只露一点点 —— 这是拔了显示器之后最常见的形态 */
  const bBarely = { x: 1860, y: 900, width: 520, height: 700 };
  const rBarely = bestRatio(bBarely, [PRIMARY]);
  ok('bestRatio：只露一角 → 低于阈值（会被判成看不见）', rBarely < VISIBLE_RATIO, 'ratio=' + rBarely.toFixed(3));

  const bOff = { x: 4000, y: 0, width: 520, height: 700 };
  ok('bestRatio：整块在屏幕外 = 0', bestRatio(bOff, [PRIMARY]) === 0);

  const nb = homeBounds(bOff, PRIMARY);
  ok('homeBounds：拉回主屏右下角',
    nb.x > 0 && nb.x + nb.width <= PRIMARY.width && nb.y > 0 && nb.y + nb.height <= PRIMARY.height,
    JSON.stringify(nb));
  ok('homeBounds：尺寸不变（只挪不缩）', nb.width === 520 && nb.height === 700, JSON.stringify(nb));

  const bHuge = { x: 0, y: 0, width: 3000, height: 2000 };
  const nbHuge = homeBounds(bHuge, PRIMARY);
  ok('homeBounds：比屏幕还大就夹进工作区',
    nbHuge.width <= PRIMARY.width && nbHuge.height <= PRIMARY.height, JSON.stringify(nbHuge));

  /* ------------------------------------------- 场景 1：被藏了但不是老大按的 */
  {
    const w = fakeWin({ visible: false });
    const g = guardFor(() => w);
    g.attach(w);
    g.ensure('test:hidden');
    ok('非主动隐藏 → showInactive 拉回来', w.visible() && w.calls.indexOf('show') >= 0,
      JSON.stringify(w.calls));
  }

  /* --------------------------------------- 场景 2：老大自己收的，绝对不能动 */
  {
    const w = fakeWin({ visible: false });
    const g = guardFor(() => w);
    g.attach(w);
    g.markManualHide(true);
    g.ensure('test:manual');
    ok('老大自己收的 → 不去弹回来', !w.visible() && w.calls.indexOf('show') < 0,
      JSON.stringify(w.calls));

    /* showWin / 再点一次托盘：解除标记，之后看门狗才可以接管 */
    g.markManualHide(false);
    ok('解除手动标记后 status 跟上', g.status().manualHide === false);
  }

  /* ----------------------------------- 场景 3：窗口跑到屏幕外（拔显示器之后） */
  {
    const off = { x: 4000, y: 100, width: 520, height: 700 };
    const w = fakeWin({ bounds: off });
    const g = guardFor(() => w);
    g.attach(w);
    g.ensure('test:offscreen');
    const b2 = w.bounds();
    ok('跑到屏幕外 → setBounds 拉回可见区',
      w.calls.indexOf('setBounds') >= 0 && bestRatio(b2, [PRIMARY]) > 0.9, JSON.stringify(b2));
  }

  /* ----------------------------------------------- 场景 4：窗口对象已经销毁 */
  {
    let built = 0;
    const w = fakeWin();
    const g = guardFor(() => null, { recreate: () => { built++; } });
    g.revive('test:gone');
    ok('窗口没了 → 调 recreate 重建', built === 1, 'built=' + built);

    /* 没有重建手段时不能抛，只返回 false（托盘那条链路上不能炸） */
    const g2 = guardFor(() => null, { recreate: null });
    let threw = false;
    let r = null;
    try { r = g2.revive('test:no-recreate'); } catch (e) { threw = true; }
    ok('没有重建手段 → 返回 false 而不是抛错', !threw && r === false);
  }

  /* ------------------------------------- 场景 5：close 被拦（关掉就唤不回来） */
  {
    const w = fakeWin();
    const g = guardFor(() => w);
    g.attach(w);
    const ev = { prevented: false, preventDefault() { this.prevented = true; } };
    w.emit('close', ev);
    ok('收到 close → preventDefault 拦下来', ev.prevented === true);

    /* 真退出时（app.exit 之前会走 before-quit）必须放行，否则退不掉 */
    const w2 = fakeWin();
    const g2 = guardFor(() => w2);
    g2.attach(w2);
    g2.setQuitting(true);
    const ev2 = { prevented: false, preventDefault() { this.prevented = true; } };
    w2.emit('close', ev2);
    ok('退出中 → close 放行', ev2.prevented === false);
  }

  /* ------------------------------------ 场景 6：渲染进程崩了 → 重新加载一次 */
  {
    const w = fakeWin();
    const g = guardFor(() => w);
    g.attach(w);
    w.emitWC('render-process-gone', {}, { reason: 'crashed' });
    await sleep(750);
    ok('渲染进程崩溃 → reload 一次', w.calls.filter((c) => c === 'reload').length === 1,
      JSON.stringify(w.calls));
  }

  /* ------------------------------------------------ 场景 7：探活挂了才 reload */
  {
    let n = 0;
    const w = fakeWin({ probe: () => { n++; return Promise.reject(new Error('死了')); } });
    const g = guardFor(() => w, { tickMs: 60 });
    g.attach(w);
    g.start();
    await sleep(1400);
    g.stop();
    ok('探活连续失败 → reload', w.calls.indexOf('reload') >= 0,
      'probe 次数=' + n + ' calls=' + JSON.stringify(w.calls));
  }

  /* ----------------------------- 场景 8：页面正忙（一次失败）不该急着 reload */
  {
    const w = fakeWin({ probe: () => Promise.reject(new Error('忙')) });
    const g = guardFor(() => w, { tickMs: 60, probeEvery: 100 });
    g.attach(w);
    g.start();
    await sleep(500);
    g.stop();
    ok('只失败一次 → 不 reload（页面忙不该被杀）', w.calls.indexOf('reload') < 0,
      JSON.stringify(w.calls));
  }

  /* ----------------------------- 场景 9：正在加载中的页面不许探活（防死循环） */
  {
    const w = fakeWin({ loading: true, probe: () => Promise.reject(new Error('不该被调用')) });
    const g = guardFor(() => w, { tickMs: 60 });
    g.attach(w);
    g.start();
    await sleep(600);
    g.stop();
    ok('isLoading() 为真 → 跳过探活，不 reload', w.calls.indexOf('reload') < 0,
      JSON.stringify(w.calls));
  }

  /* -------------------------------------- 场景 10：窗口没了 → 连续两圈才重建 */
  {
    let built = 0;
    const g = guardFor(() => null, { recreate: () => { built++; }, tickMs: 60 });
    g.start();
    await sleep(700);
    g.stop();
    ok('没有窗口 → 重建（且不刷屏，只建一次）', built === 1, 'built=' + built);
  }

  /* --------------------------------- 场景 11：藏着的时候不探活（省事也不误伤） */
  {
    const w = fakeWin({ visible: false, probe: () => Promise.reject(new Error('懒得理')) });
    const g = guardFor(() => w, { tickMs: 60 });
    g.attach(w);
    g.markManualHide(true);
    g.start();
    await sleep(400);
    g.stop();
    ok('手动隐藏状态下不探活也不 reload',
      w.calls.indexOf('reload') < 0 && w.calls.indexOf('show') < 0, JSON.stringify(w.calls));
  }

  console.log('\n' + (bad ? 'FAIL' : 'OK') + '  ' + (total - bad) + '/' + total + ' 通过');
  if (bad) process.exitCode = 1;
})().catch((e) => {
  console.error('测试自身抛错：', e);
  process.exitCode = 1;
});
