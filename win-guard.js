/* ===========================================================================
 * 窗口看门狗 —— 治「她不见了，可进程还在跑」
 *
 * 老大的原话：启动之后过一阵子她就消失了，但进程其实还在运行。
 *
 * 透明 + 无边框 + 置顶 + 不进任务栏 这种窗口，在 Windows 上有好几条**全都
 * 不报错**的死法，表现都是"人没了，进程活着"：
 *
 *   1. 渲染进程被收掉（GPU 崩 / OOM / 驱动 TDR）
 *      窗口对象还活着、isVisible() 返回 true，里面却一片透明 —— 看起来就是消失。
 *      main.js 给 asrWin 挂过 render-process-gone，主窗口一个都没挂，崩了没人知道。
 *   2. 睡眠唤醒 / 锁屏解锁 / 换显示器 / 改缩放
 *      DWM 那边的合成层丢了，透明窗口不会自己重画，得有人踢一脚才回来。
 *   3. 显示桌面（Win+D）、切虚拟桌面
 *      minimizable:false 挡不住系统级的 Show Desktop，窗口被挪走时没有任何回调。
 *   4. 显示器拔了 / 分辨率变小 / 远程桌面连过
 *      窗口坐标留在已经不存在的区域里 —— isVisible() 仍是 true，但不在任何屏幕上。
 *   5. 窗口被 close 掉
 *      main.js 里 win 变 null，托盘再点 toggleShow 就 return 了，进程只能空转。
 *
 * 这里只做一件事：隔几秒确认"她该在的地方还有东西"，没有就按上面顺序查一遍，
 * 能修就修；每一步都往 userData\win-guard.log 记一行 —— 下次再消失，翻那个文件
 * 就知道是哪一条，不用再猜。
 *
 * 不碰渲染层：探活用 executeJavaScript('1')，不需要页面配合，也不用改 preload。
 * ========================================================================= */
'use strict';

const TICK_MS = 5000;          // 多久看一眼
const PROBE_EVERY = 3;         // 每 N 次 tick 探一次活（所以默认 15 秒一次）
const PROBE_TIMEOUT_MS = 4000; // 探活多久没回音算没气
const PROBE_FAIL_LIMIT = 2;    // 连着挂这么多次才重载（一次可能只是页面正忙）
const VISIBLE_RATIO = 0.35;    // 至少这么大比例落在某块显示器里，才算"看得见"

/* --------------------------------------------------------------- 纯几何 */
function overlapArea(b, a) {
  const w = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x);
  const h = Math.min(b.y + b.height, a.y + a.height) - Math.max(b.y, a.y);
  return (w > 0 && h > 0) ? w * h : 0;
}

/* 窗口有多大比例落在显示器区域里（取最好的那块） */
function bestRatio(b, areas) {
  if (!b || !b.width || !b.height) return 0;
  const total = b.width * b.height;
  if (!total) return 0;
  let max = 0;
  for (const a of (areas || [])) {
    if (!a) continue;
    const r = overlapArea(b, a) / total;
    if (r > max) max = r;
  }
  return max;
}

/* 放回主屏右下角，跟 main.js 的 defaultBounds() 一个味道，尺寸夹进工作区 */
function homeBounds(b, area) {
  const a = area || { x: 0, y: 0, width: 1280, height: 720 };
  const width = Math.max(240, Math.min(Math.round(b && b.width || 520), a.width));
  const height = Math.max(240, Math.min(Math.round(b && b.height || 700), a.height));
  return {
    x: Math.round(a.x + a.width - width - 40),
    y: Math.round(a.y + a.height - height - 8),
    width: width,
    height: height,
  };
}

/* ------------------------------------------------------------- 调用点栈 */
/* hide() 是异步的、跨越 IPC 的，光看日志不知道是谁按的。
   开发版（未打包）里 stack 还有文件行号，值这一把。 */
function callerHint() {
  try {
    const lines = String(new Error().stack || '').split('\n').slice(2, 5);
    const keep = lines.filter((l) => l.indexOf('win-guard') < 0);
    return keep.length ? '  调用点：' + keep.join(' <- ').trim().replace(/\s+/g, ' ') : '';
  } catch (e) {
    return '';
  }
}

/* ------------------------------------------------------------------ 主体 */
function createGuard(o) {
  const opts = o || {};
  const getWin = typeof opts.getWin === 'function' ? opts.getWin : () => null;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const recreate = typeof opts.recreate === 'function' ? opts.recreate : null;
  const getAreas = typeof opts.getAreas === 'function' ? opts.getAreas : () => [];
  const getHome = typeof opts.getHome === 'function' ? opts.getHome : () => null;
  const getPin = typeof opts.getPin === 'function' ? opts.getPin : () => undefined;
  /* 下限 200 只是留给单测把等待压短；生产一直是 TICK_MS = 5000 */
  const tickMs = Math.max(200, Number(opts.tickMs) || TICK_MS);
  /* 这两个平时用不到，单测要塞小值把等待压到几百毫秒 */
  const probeEvery = Math.max(1, Number(opts.probeEvery) || PROBE_EVERY);
  const probeTimeout = Math.max(100, Number(opts.probeTimeout) || PROBE_TIMEOUT_MS);

  const st = {
    timer: null,
    attachCount: 0,
    manualHide: false,   // 老大自己收的（托盘 / 菜单），别跟他抢
    quitting: false,     // 真退出中，别拦 close
    probes: 0,
    fail: 0,
    missingTicks: 0,
    recovering: false,
    hooksDone: false,
  };

  /* ---- 谁把窗口藏起来的：只认"老大自己收的"这一种，其余一律算事故 ---- */
  function markManualHide(v) {
    st.manualHide = !!v;
    if (!v) st.fail = 0;
  }

  function setQuitting(v) {
    st.quitting = !!v;
  }

  /* ---- 重建：窗口对象已经销毁时唯一的出路 ---- */
  function revive(why) {
    const w = getWin();
    if (w && !w.isDestroyed()) {
      ensure(why);
      return true;
    }
    if (!recreate) {
      log('窗口已经没了，但没有重建手段（' + why + '）');
      return false;
    }
    log('窗口对象已经销毁 → 重建一个（' + why + '）');
    try {
      recreate();
      return true;
    } catch (e) {
      log('重建失败：' + ((e && e.message) || e));
      return false;
    }
  }

  /* ---- 重新加载：渲染进程还在，但内容已经不认人了 ---- */
  function reloadSoon(w, why) {
    if (st.recovering) return;
    st.recovering = true;
    setTimeout(() => {
      st.recovering = false;
      const cur = getWin();
      if (!cur || cur.isDestroyed()) { revive(why); return; }
      log('重新加载页面（' + why + '）');
      try {
        cur.webContents.reload();
      } catch (e) {
        log('reload 抛错：' + ((e && e.message) || e) + ' → 改成重建窗口');
        revive(why);
      }
    }, 600);
  }

  /* 置顶这一档会被系统悄悄清掉（唤醒、切显示器、别的置顶窗口来抢）。
     重新宣一次是有必要的，但只在「真的动过这个窗口」之后 —— 每圈无条件
     set 一遍，某些显卡驱动上会把 Z 序抖一下，看着像闪了一下。 */
  function repin(w) {
    const pin = getPin();
    if (typeof pin !== 'boolean') return;
    try { w.setAlwaysOnTop(pin, 'floating'); } catch (e) { /* 无所谓 */ }
  }

  /* ---- 确保"看得见、且在自己屏幕上" ---- */
  function ensure(why) {
    if (st.quitting) return;
    const w = getWin();
    if (!w || w.isDestroyed()) { revive(why); return; }

    let fixed = false;

    if (!w.isVisible()) {
      if (st.manualHide) {
        /* 老大自己收的。这里不出声，但 attach 里的 hide 日志会留一行，事后能对账 */
        return;
      }
      log('不可见（' + why + '）→ showInactive 拉回来');
      try { w.showInactive(); fixed = true; } catch (e) { log('show 失败：' + ((e && e.message) || e)); }
    }

    let b = null;
    try { b = w.getBounds(); } catch (e) { b = null; }
    const areas = getAreas() || [];
    if (b && areas.length && bestRatio(b, areas) < VISIBLE_RATIO) {
      const home = (getHome && getHome()) || areas[0];
      const nb = homeBounds(b, home);
      log('位置跑到屏幕外了 ' + JSON.stringify(b) + ' → ' + JSON.stringify(nb));
      try { w.setBounds(nb); fixed = true; } catch (e) { /* 位置修不了不算致命 */ }
    }

    if (fixed) repin(w);
  }

  /* ---- 探活：页面还认不认人 ---- */
  function probe(w) {
    if (!w || w.isDestroyed()) return;
    let wc = null;
    try { wc = w.webContents; } catch (e) { return; }
    if (!wc || wc.isDestroyed()) return;
    /* 正在加载就别探 —— 会把自己探成死循环（reload → 加载中 → 探活失败 → reload） */
    try { if (wc.isLoading()) return; } catch (e) { return; }
    /* 已经崩了还去 executeJavaScript，Electron 会往 stderr 甩一句
       "Render frame was disposed"，纯噪音。这里先看一眼，直接走重载。 */
    try {
      if (typeof wc.isCrashed === 'function' && wc.isCrashed()) {
        log('渲染进程已经是崩的（isCrashed）→ 直接重载');
        reloadSoon(w, 'already-crashed');
        return;
      }
    } catch (e) { /* 查不了就按正常的走 */ }

    let done = false;
    const finish = (okIt, why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (okIt) {
        if (st.fail) log('探活恢复正常了（之前连挂 ' + st.fail + ' 次）');
        st.fail = 0;
        return;
      }
      st.fail++;
      log('探活失败第 ' + st.fail + ' 次：' + why);
      if (st.fail >= PROBE_FAIL_LIMIT) {
        st.fail = 0;
        reloadSoon(w, 'probe-fail');
      }
    };

    const timer = setTimeout(() => finish(false, probeTimeout + 'ms 没回音'), probeTimeout);
    let p = null;
    try { p = wc.executeJavaScript('1'); } catch (e) { p = null; }
    if (!p || typeof p.then !== 'function') { clearTimeout(timer); return; }
    p.then(() => finish(true)).catch((e) => finish(false, '报错 ' + ((e && e.message) || e)));
  }

  /* ---- 定时那一圈 ---- */
  function tick() {
    if (st.quitting) return;
    const w = getWin();

    if (!w || w.isDestroyed()) {
      /* 连着一圈都没有窗口，才认定是真没了 —— 换窗口的瞬间不该被当成事故 */
      if (++st.missingTicks >= 2) { st.missingTicks = 0; revive('tick:no-window'); }
      return;
    }
    st.missingTicks = 0;

    if (st.manualHide) return;   // 老大自己收的：不动，也不探活

    /* 每圈都过一遍：藏了就拉回来，跑到屏幕外就挪回来。
       这里以前写成「只有 !isVisible() 才调 ensure」—— 于是窗口明明在
       (-5000,-5000)、isVisible() 却照样返回 true，位置那条永远查不到。
       真机探针（probe-win-guard.js）第一遍就把它照出来了。 */
    const wasVisible = w.isVisible();
    ensure('tick');
    if (!wasVisible) return;       // 刚救回来这一圈先不探活，等它缓过来

    if (st.probes++ % probeEvery === 0) probe(w);
  }

  /* ---- 挂事件：这些是"线索"，不是"修复" ---- */
  function attach(w) {
    if (!w || w.isDestroyed()) return;
    st.attachCount++;
    const tag = 'win#' + st.attachCount;

    w.on('hide', () => {
      log(tag + ' 被隐藏（' + (st.manualHide ? '老大自己收的' : '不是老大按的') + '）' + callerHint());
    });
    w.on('show', () => {
      log(tag + ' 显示出来了');
      st.fail = 0;
    });

    /* 关闭要拦：这个窗口没有任务栏入口，关掉之后只剩托盘，而托盘会直接 return。
       退出走的是 app.exit()（硬退，根本不过 close），所以拦下来不会挡着老大退出。 */
    w.on('close', (e) => {
      if (st.quitting) return;
      try { e.preventDefault(); } catch (err) { /* 老版本没有 preventDefault 就算了 */ }
      log(tag + ' 收到 close —— 拦下来了（这类窗口关掉就再也唤不回来）' + callerHint());
      setTimeout(() => ensure('close-blocked'), 0);
    });

    const wc = w.webContents;
    if (wc) {
      wc.on('render-process-gone', (_e, d) => {
        const reason = (d && d.reason) || '?';
        log(tag + ' 渲染进程没了：' + JSON.stringify(d || {}) + ' → ' + (reason === 'clean-exit' ? '正常退出，不动' : '重新加载'));
        if (reason !== 'clean-exit') reloadSoon(w, 'render-gone:' + reason);
      });
      wc.on('unresponsive', () => {
        log(tag + ' 页面无响应（unresponsive）');
        reloadSoon(w, 'unresponsive');
      });
      wc.on('responsive', () => log(tag + ' 页面又响应了'));
      wc.on('did-fail-load', (_e, code, desc, url) => {
        log(tag + ' 页面没加载成：' + code + ' / ' + desc + ' ' + (url || ''));
      });
      wc.on('preload-error', (_e, p, err) => {
        log(tag + ' preload 出错：' + p + ' / ' + ((err && err.message) || err));
      });
    }

    w.on('closed', () => log(tag + ' 窗口对象已销毁（下一圈看门狗会重建）'));
  }

  /* ---- 系统层面那几个"该踢一脚"的时刻 ---- */
  function kickSoon(why) {
    setTimeout(() => {
      ensure(why);
      /* 唤醒 / 换屏之后透明窗口最容易变成"看得见是空的"：hide + show 是把
         合成层整个重建一遍，比各种小动作都管用。只在上面这几个时刻做，
         免得平时闲着闪一下。 */
      const w = getWin();
      if (w && !w.isDestroyed() && w.isVisible() && !st.manualHide && !st.quitting) {
        try {
          w.hide();
          setTimeout(() => {
            const c = getWin();
            if (c && !c.isDestroyed() && !st.manualHide && !st.quitting) c.showInactive();
          }, 120);
        } catch (e) { /* 重建失败就算了，下一次 tick 还会查 */ }
      }
    }, 1200);
  }

  function hookSystem() {
    if (st.hooksDone) return;
    st.hooksDone = true;
    let el = null;
    try { el = require('electron'); } catch (e) { el = null; }
    if (!el || typeof el !== 'object') return;   // 普通 node 下 require('electron') 只是个路径字符串

    const pm = el.powerMonitor;
    if (pm && typeof pm.on === 'function') {
      try {
        pm.on('resume', () => { log('系统唤醒了 → 检查一遍'); kickSoon('系统唤醒'); });
        pm.on('unlock-screen', () => { log('解锁了 → 检查一遍'); kickSoon('解锁'); });
        pm.on('suspend', () => log('系统要睡了（窗口状态可能会丢）'));
      } catch (e) { log('电源事件挂不上：' + ((e && e.message) || e)); }
    }

    const sc = el.screen;
    if (sc && typeof sc.on === 'function') {
      try {
        sc.on('display-metrics-changed', () => kickSoon('显示器参数变了'));
        sc.on('display-added', () => { log('接了显示器 → 检查位置'); kickSoon('接了显示器'); });
        sc.on('display-removed', () => { log('拔了显示器 → 检查位置'); kickSoon('拔了显示器'); });
      } catch (e) { log('屏幕事件挂不上：' + ((e && e.message) || e)); }
    }
  }

  function start() {
    if (st.timer) return;
    st.timer = setInterval(tick, tickMs);
    hookSystem();
    log('看门狗起来了：每 ' + (tickMs / 1000) + 's 查可见性 / 位置，每 '
      + (tickMs * probeEvery / 1000) + 's 探一次活');
    setTimeout(() => {
      const w = getWin();
      if (!w || w.isDestroyed()) { revive('guard-start'); return; }
      log('起始状态：visible=' + w.isVisible() + ' bounds=' + JSON.stringify(w.getBounds()));
    }, 1500);
  }

  function stop() {
    if (st.timer) { clearInterval(st.timer); st.timer = null; }
  }

  return {
    attach,
    start,
    stop,
    ensure,
    revive,
    markManualHide,
    setQuitting,
    kick: kickSoon,
    status: () => ({
      running: !!st.timer,
      manualHide: st.manualHide,
      attached: st.attachCount,
      fail: st.fail,
    }),
  };
}

module.exports = {
  createGuard,
  TICK_MS,
  VISIBLE_RATIO,
  overlapArea,
  bestRatio,
  homeBounds,
};
