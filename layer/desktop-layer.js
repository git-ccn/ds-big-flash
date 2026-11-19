/* ===========================================================================
 * DS鲸鱼娘 · 鼠控版 —— 桌面外壳 · 页面注入层
 *
 * 这一层住在网页版页面里，干四件事：
 *   1. 把「网页」变成「桌面宠物」：背景透明、隐藏折叠按钮、面板默认收起
 *   2. 透明区域鼠标穿透 —— 按模型 alpha 做精确命中，只有落在角色身上才接管鼠标
 *   3. 拖模型 = 拖整个窗口；滚轮 = 缩放整个窗口
 *   4. 右键弹原生菜单（动作 / 表情 / 大小 / 穿透 / 置顶 / 退出）
 *
 * 依赖：网页版 js/main.js 暴露的 window.__ds.api（见该文件第 ~444 行）
 * ========================================================================= */
(() => {
  'use strict';

  const B = window.dsDesktop;
  if (!B) return;                       // 不是桌面外壳，什么都不做

  let app = null, model = null, api = null, D = null, ready = false;

  /* ------------------------------------------------ 1. 等网页版把模型加载好 */
  const t0 = Date.now();
  const waiter = setInterval(() => {
    const ds = window.__ds;
    if (ds && ds.model && ds.api && window.DS_DATA) {
      clearInterval(waiter);
      boot(ds);
    } else if (Date.now() - t0 > 120000) {
      clearInterval(waiter);
      console.error('[desktop] 120s 内没等到 __ds.api，桌面层放弃初始化');
    }
  }, 120);

  function boot(ds) {
    app = ds.app;
    model = ds.model;
    api = ds.api;
    D = window.DS_DATA;
    ready = true;

    // 桌面版固定透明背景、面板收起（要面板就右键菜单里开）
    ds.settings.transparent = true;
    document.body.classList.add('transparent');
    api.togglePanel(false);

    // 把动作 / 表情表交给主进程，用于生成原生菜单
    B.registerMenuData({
      motions: D.motions.map((m) => ({ name: m.name, label: m.label || m.name })),
      expressions: D.expressions.map((e) => ({ name: e.name, cat: e.cat || '' })),
      categories: D.categories || [],
    });

    B.onCommand(onCommand);
    setIgnore(false);

    refreshMask();
    setTimeout(refreshMask, 800);
    setTimeout(refreshMask, 2000);

    window.addEventListener('resize', () => setTimeout(refreshMask, 90));
    document.documentElement.addEventListener('pointerleave', () => {
      if (dragging) return;
      // 面板 / 按键表开着时必须保持可点：鼠标一旦划出窗口又回来，
      // 穿透状态下第一下点击会被系统吞掉，表现就是「按钮点不动」。
      if (helpOpen() || panelOpen()) return;
      setIgnore(true);
    });
    window.addEventListener('blur', () => endDrag(true));

    console.info('[desktop] 桌面层就绪');
  }

  /* ------------------------------------------------- 2. alpha 命中掩膜 */
  // 模型画布 4068×4068，四周大片透明是给鲸鱼 / 桌布的。若按包围盒判定，
  // 角色身边一大片空白都会吃掉鼠标点击 —— 所以隔一会儿抠一张低分辨率
  // alpha 掩膜，按像素透明度判断「这一下是不是点在角色身上」。
  let mask = null, maskW = 0, maskH = 0;
  let maskAt = 0, maskCost = 0, maskFails = 0, maskBusy = false;

  // 图由主进程截窗口给出（见 main.js 的 desktop:alpha-mask）：
  // 截图的 alpha 就是「这一点有没有角色」，且与 client 坐标 1:1，不用做世界坐标换算。
  async function refreshMask() {
    if (!ready || maskBusy) return;
    maskBusy = true;
    const t = performance.now();
    try {
      const r = await B.alphaMask();
      if (r && r.data) {
        const bin = atob(r.data);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        let any = false;
        for (let i = 0; i < arr.length; i++) if (arr[i] > 16) { any = true; break; }
        if (any) {
          mask = arr;
          maskW = r.w;
          maskH = r.h;
          maskFails = 0;
        } else {
          mask = null;
          maskFails++;
        }
      } else {
        maskFails++;
      }
    } catch (err) {
      maskFails++;
    }
    maskBusy = false;
    maskCost = performance.now() - t;
    maskAt = performance.now();
  }

  function hitModel(x, y) {
    if (!model) return false;
    const b = model.getBounds();
    if (!b.contains(x, y)) return false;
    if (!mask) return true;              // 掩膜没就绪时按包围盒兜底，宁可多吃一点鼠标也不能拖不动
    const mx = Math.floor(x / window.innerWidth * maskW);
    const my = Math.floor(y / window.innerHeight * maskH);
    if (mx < 0 || my < 0 || mx >= maskW || my >= maskH) return false;
    return mask[my * maskW + mx] > 16;
  }

  window.__dsHit = hitModel;        // 自检用

  // 自检用
  window.__dsDesktopDebug = () => ({ mask: !!mask, maskW, maskH, maskCost: Math.round(maskCost), fails: maskFails });

  /* 头顶锚点（主进程用它把气泡窗贴到她头上）
   * 为什么不用 model.getBounds()：Live2D 画布 4068×4068，四周一大片透明，
   * 包围盒顶边离真正的头顶可能差出小半个窗口，气泡会飘到半空去。
   * 掩膜是「窗口截图里哪些像素真的不透明」，所以最上面一行不透明像素就是
   * 她的头顶 —— 这是唯一可信的来源。掩膜没就绪时退回包围盒上沿往下两成。 */
  window.__dsHeadAnchor = () => {
    if (mask && maskW && maskH) {
      const need = Math.max(2, Math.round(maskW * 0.02));   // 至少两三个像素宽，滤掉一粒噪点
      let top = -1, topX0 = -1, topX1 = -1;
      for (let y = 1; y < maskH; y++) {                     // 从 1 开始：第 0 行可能是截图边界
        let x0 = -1, x1 = -1;
        for (let x = 0; x < maskW; x++) {
          if (mask[y * maskW + x] > 24) { if (x0 < 0) x0 = x; x1 = x; }
        }
        if (x0 >= 0 && x1 - x0 >= need) { top = y; topX0 = x0; topX1 = x1; break; }
      }
      if (top < 0) {
        const bb = model.getBounds();
        return { cx: bb.x + bb.width / 2, top: bb.y + bb.height * 0.18, headW: bb.width * 0.4, fromMask: false };
      }
      /* 水平中心别用最上面那一行：那儿常常只有一根呆毛或一侧发梢的两三个像素，
         偏得厉害（实测 headW 只有 9.5px，气泡会歪到一边）。往下扫一小截
         （约头高的十分之一），取最宽那一行的中线 —— 那才是「头正中间」。 */
      const span = Math.min(maskH - top, Math.max(3, Math.round(maskH * 0.10)));
      let bestW = topX1 - topX0, bestMid = (topX0 + topX1) / 2;
      for (let y = top; y < top + span; y++) {
        let x0 = -1, x1 = -1;
        for (let x = 0; x < maskW; x++) {
          if (mask[y * maskW + x] > 24) { if (x0 < 0) x0 = x; x1 = x; }
        }
        if (x0 >= 0 && x1 - x0 > bestW) { bestW = x1 - x0; bestMid = (x0 + x1) / 2; }
      }
      return {
        cx: (bestMid + 0.5) / maskW * window.innerWidth,
        top: (top + 0.5) / maskH * window.innerHeight,
        headW: (bestW + 1) / maskW * window.innerWidth,
        fromMask: true,
      };
    }
    const b = model.getBounds();
    return { cx: b.x + b.width / 2, top: b.y + b.height * 0.18, headW: b.width * 0.4, fromMask: false };
  };

  /* 脚底锚点（主进程用它把输入条贴到她脚边）
   * 和头顶同一个来源：掩膜最下面一行不透明像素，就是她站的地方。
   * 但水平中心不用最下面那一行 —— 最后一截常常只有一条腿、一片衣角或桌布，
   * 拿它居中会把输入条拉偏。改用「整个不透明区域的 x 包围盒中线」。 */
  window.__dsFootAnchor = () => {
    if (mask && maskW && maskH) {
      const need = Math.max(2, Math.round(maskW * 0.02));
      let bottom = -1;
      for (let y = maskH - 1; y >= 1; y--) {
        let x0 = -1, x1 = -1;
        for (let x = 0; x < maskW; x++) {
          if (mask[y * maskW + x] > 24) { if (x0 < 0) x0 = x; x1 = x; }
        }
        if (x0 >= 0 && x1 - x0 >= need) { bottom = y; break; }
      }
      if (bottom < 0) {
        const bb = model.getBounds();
        return { cx: bb.x + bb.width / 2, bottom: bb.y + bb.height * 0.92, fromMask: false };
      }
      let gx0 = -1, gx1 = -1;
      for (let y = 1; y < maskH; y++) {
        for (let x = 0; x < maskW; x++) {
          if (mask[y * maskW + x] > 24) {
            if (gx0 < 0 || x < gx0) gx0 = x;
            if (x > gx1) gx1 = x;
          }
        }
      }
      const mid = gx0 >= 0 ? (gx0 + gx1) / 2 : (maskW - 1) / 2;
      return {
        cx: (mid + 0.5) / maskW * window.innerWidth,
        bottom: (bottom + 0.5) / maskH * window.innerHeight,
        fromMask: true,
      };
    }
    const b = model.getBounds();
    return { cx: b.x + b.width / 2, bottom: b.y + b.height * 0.92, fromMask: false };
  };

  /* --------------------------------------------- 3. 穿透 / 拖动 / 点击 */
  let ignoring = null;
  function setIgnore(v) {
    if (ignoring === v) return;
    ignoring = v;
    B.setIgnore(v);
  }

  function overUI(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el) return false;
    return !!(el.closest('#panel') || el.closest('#help') || el.closest('#handle'));
  }
  const helpOpen = () => {
    const h = document.getElementById('help');
    return !!h && !h.classList.contains('hidden');
  };
  const panelOpen = () => {
    const p = document.getElementById('panel');
    return !!p && !p.classList.contains('hidden');
  };

  let dragging = null;

  async function endDrag(cancel) {
    if (!dragging) return;
    const localMoved = dragging.moved;
    dragging = null;
    let res = null;
    try { res = await B.dragEnd(); } catch (e) { /* 忽略 */ }
    // 页面里的 pointer 屏幕坐标在部分环境下恒为 0，所以「算不算拖动过」以主进程
    // 按全局鼠标位移的判断为准，页面这里只当兜底。
    const moved = (res && res.moved) || localMoved;
    if (!moved && !cancel) {
      try { api.onModelClick(); } catch (e) { /* 忽略 */ }
      /* 点她一下 = 想说话：唤出脚边输入条（已经开着就收起来） */
      try { B.sayOpen(); } catch (e) { /* 忽略 */ }
      setTimeout(refreshMask, 300);
      setTimeout(refreshMask, 1200);
    } else {
      setTimeout(refreshMask, 120);
    }
  }

  window.addEventListener('pointermove', (e) => {
    if (!ready) return;

    if (dragging) {
      // 窗口跟着鼠标走 → 鼠标相对窗口是静止的，clientX 变化极小；真实位移由主进程
      // 按全局鼠标坐标算。这里只做个兜底的心跳。
      const dx = e.clientX - dragging.sx;
      const dy = e.clientY - dragging.sy;
      if (!dragging.moved && Math.hypot(dx, dy) > 4) dragging.moved = true;
      B.dragMove();
      e.preventDefault();
      return;
    }

    // 面板 / 按键表开着的时候必须能点到
    if (helpOpen() || panelOpen()) { setIgnore(false); return; }

    const hit = hitModel(e.clientX, e.clientY) || overUI(e.clientX, e.clientY);
    setIgnore(!hit);

    // 只在还没拿到掩膜时重试；就绪后靠动作 / 表情 / resize / 拖动结束显式刷新，
    // 免得鼠标一悬停就每隔一下截一次图。
    if (hit && !mask && performance.now() - maskAt > 500) refreshMask();
  }, true);

  window.addEventListener('pointerdown', (e) => {
    if (!ready || e.button !== 0) return;
    if (helpOpen() || panelOpen() || overUI(e.clientX, e.clientY)) return;
    if (!hitModel(e.clientX, e.clientY)) return;

    e.preventDefault();
    e.stopPropagation();          // 拦下网页版「拖模型」的逻辑
    dragging = { sx: e.clientX, sy: e.clientY, moved: false };
    B.dragStart();
  }, true);

  window.addEventListener('pointerup', (e) => {
    if (!dragging) return;
    e.preventDefault();
    e.stopPropagation();
    endDrag(false);
  }, true);

  window.addEventListener('pointercancel', () => endDrag(true), true);

  window.addEventListener('wheel', (e) => {
    if (!ready || helpOpen() || panelOpen() || overUI(e.clientX, e.clientY)) return;
    e.preventDefault();
    e.stopPropagation();          // 不让网页版去缩放模型
    B.zoom(Math.exp(-e.deltaY * 0.0012));
  }, { capture: true, passive: false });

  window.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    B.openMenu(Math.round(e.clientX), Math.round(e.clientY));
  }, true);

  /* ------------------------------------------------------- 4. 菜单命令 */
  function onCommand(name, arg) {
    if (!ready) return;
    try {
      switch (name) {
        case 'motion':
          api.playMotion(arg);
          setTimeout(refreshMask, 400);
          setTimeout(refreshMask, 1500);
          break;
        case 'expr':
          api.toggleExpr(arg);
          setTimeout(refreshMask, 250);
          setTimeout(refreshMask, 1200);
          break;
        case 'clear':
          api.clearExprs();
          setTimeout(refreshMask, 300);
          break;
        case 'reset':
          api.resetView();
          setTimeout(refreshMask, 150);
          break;
        case 'help':
          api.showHelp(true);
          setIgnore(false);
          break;
        case 'panel':
          api.togglePanel();
          setIgnore(false);
          break;
        default:
          break;
      }
    } catch (err) {
      console.error('[desktop] 命令执行失败', name, err);
    }
  }
})();
