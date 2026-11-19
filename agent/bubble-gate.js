'use strict';

/* 气泡上「这段正文该不该显示」的闸门。
 *
 * 老大要的是：干活的过程一句话都不说，只留最后那句答复。
 * 难点是流回来的第一秒还不知道这一轮是说话还是干活 —— 得等她吐出 tool_calls。
 * 所以正文先攒着：delayMs 内冒出 tool_calls 就整轮静音（攒的也扔掉）；
 * 没冒出来就当她在说人话，开始往外放，之后来一个字放一个字。
 *
 * 刻意不依赖 electron、也不直接用真实时钟（定时器可注入），
 * 这样这段逻辑能被单测跑到 —— 它以前长在 main.js 里，一跑就炸过一次。
 */

function createBubbleGate(opts) {
  const o = opts || {};
  const delayMs = Number.isFinite(o.delayMs) ? Math.max(0, o.delayMs) : 350;
  const onShow = typeof o.onShow === 'function' ? o.onShow : function () {};
  const setT = typeof o.setTimeout === 'function' ? o.setTimeout : setTimeout;
  const clrT = typeof o.clearTimeout === 'function' ? o.clearTimeout : clearTimeout;

  let pend = '';        // 攒着还没上屏的字
  let shown = false;    // 已经开始往外流了（之后来一个字放一个字）
  let isTool = false;   // 已确认干活轮 → 全程静音
  let timer = null;

  function cancel() {
    if (timer) { clrT(timer); timer = null; }
  }

  function flush() {
    cancel();
    if (!pend) return;
    const t = pend;
    pend = '';
    shown = true;
    onShow(t);
  }

  return {
    /* 流里来一段正文 */
    delta(d) {
      if (d === undefined || d === null || d === '') return;
      if (isTool) return;                 // 干活轮：吞掉
      pend += String(d);
      if (shown) { flush(); return; }      // 已经开口了，跟上
      if (!timer) {
        timer = setT(function () {
          timer = null;
          if (!isTool) flush();
        }, delayMs);
      }
    },

    /* 流里第一次出现 tool_calls：这一轮是干活，不是说话 */
    toolCallStart() {
      isTool = true;
      cancel();
      pend = '';
    },

    /* 这一轮结束。hasCalls = 真的调了工具吗（onToolCallStart 没响时的兜底） */
    done(hasCalls) {
      if (hasCalls) {
        isTool = true;
        cancel();
        pend = '';
        return;
      }
      flush();                            // 说话轮：尾巴一个字都不能丢
    },

    /* 出错 / 中止：这一轮的答复作废。
       已经上屏的留着（追不回来也不该抹掉），攒着没发的直接扔，
       免得残句留在积压里等下一次莫名其妙冒出来。 */
    fail() {
      cancel();
      pend = '';
    },

    /* 测试与排查用 */
    state() {
      return { pend: pend, shown: shown, isTool: isTool, pending: !!timer };
    },
  };
}

module.exports = { createBubbleGate };
