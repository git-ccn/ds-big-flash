/* ===========================================================================
 * 没人理的时候，她自己找点事做 —— 纯「挑哪几件」的逻辑，不碰 Electron，可以单测
 *
 * 为什么不让模型来做：这不是聊天。老大要的是「放着不管也像活的」，
 * 每一轮都去调一次 API，既慢又费钱，还会在凌晨自己开口说话。随机摆弄
 * 身上的东西纯本地就能做到，一秒都不用等。
 *
 * 候选只有四类：动作 / 眼镜 / 小贴纸 / 道具。其余三类的理由：
 *   表情   —— 故意不进来。表情是对老大说的话的反应，没人说话时挂一张脸像在演；
 *             更要紧的是它和对话共用同一组 toggle（见 mood-state.js），两边都管会互相关掉。
 *   装扮   —— 不进来。单边马尾、桌布换上了几乎看不出来，等于白按一下。
 *   互动   —— 绝不进来。那个会真的去点老大的屏幕。
 * ========================================================================= */
'use strict';

const IDLE_CATS = ['动作', '眼镜', '小贴纸', '道具'];

/* 同一时刻只能有一样的两组东西。眼镜类的互斥 main.js 的 EXPR_EXCLUSIVE 里已经有一份，
 * 这里只补它管不到的：头上只能戴一对耳朵（猫耳 + 兔耳 = 四只耳朵，穿帮）。 */
const IDLE_EXCLUSIVE = [['猫猫贴纸', '兔兔贴纸']];

/* 1 分钟没人理就开始；这一身演 9~15 秒；两轮之间歇 25~45 秒。 */
const IDLE_FIRST_DELAY = 60000;
const IDLE_HOLD = [9000, 15000];
const IDLE_GAP = [25000, 45000];

/* [最小, 最大] → 一个随机毫秒数。rng 可注入，单测才能复现 */
function span(range, rng) {
  const r = typeof rng === 'function' ? rng : Math.random;
  const a = Number(range && range[0]);
  const b = Number(range && range[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const raw = Number(r());
  const f = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0;
  return Math.round(lo + f * (hi - lo));
}

/* 两件能不能同时上身 */
function canAdd(it, out) {
  for (const x of out) {
    /* 两个动作会互相打断：后播的那个把前一个顶掉，看起来像抽了一下筋 */
    if (x.cat === '动作' && it.cat === '动作') return false;
    /* 眼镜是独占组：戴两副等于白戴一副，还会在页面上叠出鬼脸 */
    if (x.cat === '眼镜' && it.cat === '眼镜') return false;
    /* 名字互为包含的一般是同一件的两种形态：鲸鱼 / 鲸鱼放桌上、魔爪 / 魔爪换色。
       同时开着会打架，也可能把对方的参数塞到自己身上。 */
    if (it.name.indexOf(x.name) >= 0 || x.name.indexOf(it.name) >= 0) return false;
    for (const pair of IDLE_EXCLUSIVE) {
      if ((it.name === pair[0] && x.name === pair[1]) || (it.name === pair[1] && x.name === pair[0])) return false;
    }
  }
  return true;
}

/* items : catalog.build() 出来的清单（{ name, cat, kind, label }）
 * opts  : { rng, count, avoid }   avoid = 现在已经挂着的名字，别再来一次（toggle 会摘掉）
 * 返回  : 2~3 件（清单太小时就少给，不会凑不够就报错） */
function pickIdleSet(items, opts) {
  const o = opts || {};
  const rng = typeof o.rng === 'function' ? o.rng : Math.random;
  const avoid = (Array.isArray(o.avoid) ? o.avoid : []).map(String);
  const wantNum = Number(o.count);
  const rawF = Number(rng());
  const f = Number.isFinite(rawF) ? Math.min(0.999999, Math.max(0, rawF)) : 0;

  const pool = [];
  for (const it of (items || [])) {
    if (!it || typeof it.name !== 'string' || !it.name) continue;
    if (IDLE_CATS.indexOf(it.cat) < 0) continue;
    if (avoid.indexOf(it.name) >= 0) continue;
    pool.push(it);
  }
  if (!pool.length) return [];

  /* 洗牌后按顺序挑，挑不进去就跳过 —— 这样道具（件数最多）自然更容易被选中，
     跟「随手摸一件」的感觉一致。用注入的 rng，单测才能复现。 */
  const deck = pool.slice();
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(Math.max(0, Math.min(0.999999, Number(rng()) || 0)) * (i + 1)));
    const t = deck[i];
    deck[i] = deck[j];
    deck[j] = t;
  }

  const want = Number.isFinite(wantNum) && wantNum >= 1
    ? Math.round(wantNum)
    : 2 + Math.floor(f * 2);   // 2 或 3

  const out = [];
  for (const it of deck) {
    if (out.length >= want) break;
    if (canAdd(it, out)) out.push(it);
  }
  return out;
}

module.exports = {
  IDLE_CATS,
  IDLE_EXCLUSIVE,
  IDLE_FIRST_DELAY,
  IDLE_HOLD,
  IDLE_GAP,
  span,
  canAdd,
  pickIdleSet,
};
