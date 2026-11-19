/* ===========================================================================
 * 能力目录 —— 让模型自己挑「表情 / 动作 / 眼镜 / 装扮 / 道具 / 小贴纸 / 互动」
 *
 * 为什么单独一个文件：
 *   1. 清单是从网页版实时上报的 menuData（js/data.js）生成的，不在代码里写死 ——
 *      老大以后给模型加个表情，这里自动就有了，不用回来改。
 *   2. 纯函数，不碰 Electron，可以直接单测（test/catalog.test.js）。
 *
 * 四个行为，按标记决定，模型不用记：
 *   [use:情绪名]  → mood：独占组互斥、挂几秒自己散
 *   [use:动作名]  → act ：playMotion 播一次，播完回待机
 *   [use:物件名]  → wear：穿上，跟着这一轮的情绪一起散（见下面的「套装」）
 *   [off:物件名]  → off ：提前摘（幂等，没穿就什么都不做）
 *
 * 关于「套装」——老大定的语义：
 *   眼镜 / 小贴纸 / 道具 / 装扮不是「老大点单、她送货」的目录，而是她表达情绪的零件。
 *   开心了可以自己配上心跳贴纸，得意了架墨镜。所以它们和表情共用同一条命：
 *   一起亮、几秒后一起散。这样桌面永远干净，她也始终「在演」而不是「在执行」。
 *   代价是做不到「一直戴着墨镜陪你聊天」—— 老大明确接受了。
 *
 * 关于 [off:] 为什么还留着：
 *   原先穿戴靠「同一件写第二次 = 摘下来」来收，实测模型在老大说「好看」的时候
 *   会顺手把贴纸再写一遍（它以为是在确认还戴着），于是刚贴上的东西当场消失。
 *   toggle 语义对模型太反直觉。现在东西自己会散，[off:] 只在老大明说「摘了吧」时用。
 * ========================================================================= */
'use strict';

const KIND = { MOOD: 'mood', ACT: 'act', WEAR: 'wear', OFF: 'off' };

/* 提示词里每一类的标题 + 行为说明。语气要短，模型才不会当成任务清单去刷。 */
const GROUP_TITLE = {
  '表情': '情绪（挂几秒自己消失）',
  '动作': '动作（播一次就回待机）',
  '眼镜': '眼镜（跟表情走，几秒就散）',
  '装扮': '装扮（同上）',
  '道具': '道具（同上）',
  '小贴纸': '小贴纸（同上）',
  '互动': '互动小工具（会真的碰老大屏幕，他没明说别按）',
};
const GROUP_ORDER = ['表情', '动作', '眼镜', '装扮', '道具', '小贴纸', '互动'];

/* 情绪 → 配饰的搭配建议。只是「建议」，两个名字都得在清单里真的存在
 * 才会写进提示词（见 prompt 里的 pairs）。
 * 为什么不能直接写死字符串：这里曾经写过「开心就配心跳贴纸」，
 * 而清单里那件小贴纸叫「心跳」、根本不存在「心跳贴纸」「小爱心」——
 * 模型老老实实照抄，于是写出一条解析不出来的废标记（线上实测抓到过）。 */
const PAIR_HINTS = [
  ['开心兴奋', '情绪花花'],
  ['爱心眼', '心跳'],
  ['吐舌', '兔兔贴纸'],
  ['星星眼', 'love'],
  ['闭眼口水', '吐魂'],
  ['调皮', '墨镜'],
];

function kindOf(cat) {
  if (cat === '表情') return KIND.MOOD;
  if (cat === '动作') return KIND.ACT;
  return KIND.WEAR;
}

/* 比对时统一去掉引号 / 空白：模型爱写「[use: 墨镜 ]」或者加个引号 */
function norm(s) {
  return String(s || '').replace(/[「」『』"'“”‘’\s]/g, '');
}

/* ---------------------------------------------------------------- 构建
 * menuData 形状（来自 layer/desktop-layer.js 的 registerMenuData）：
 *   { motions: [{ name, label, duration }], expressions: [{ name, cat, params }], categories: [] }
 * motions 里的 Idle 是待机循环，不该让她主动挑，直接剔除。 */
function build(menuData) {
  const md = menuData || {};
  const items = [];

  const add = (name, cat, label) => {
    const n = String(name || '').trim();
    if (!n) return;
    const c = String(cat || '').trim();
    items.push({
      name: n,
      cat: c,
      label: String(label || n).trim() || n,
      kind: kindOf(c),
    });
  };

  for (const e of (md.expressions || [])) add(e && e.name, e && e.cat, e && e.name);
  for (const m of (md.motions || [])) {
    if (String((m && m.name) || '').trim() === 'Idle') continue;
    add(m && m.name, '动作', m && m.label);
  }

  const byCat = {};
  for (const it of items) (byCat[it.cat] = byCat[it.cat] || []).push(it);

  const byName = new Map(items.map((i) => [norm(i.name), i]));

  /* 名字 → 条目。依次试：
   *   1. 精确名 / 精确显示名
   *   2. 输入里含某个名字（正向包含），取最短的 —— 「鲸鱼」不会误挑「鲸鱼放桌上」
   *   3. 某个名字里含输入（反向包含），取最长的 —— 治模型多写的后缀：
   *      它常把「心跳」写成「心跳贴纸」、把「爱心眼」写成「爱心眼睛」。
   *      正向匹配对这种情况是空的，不兜住就是「她写了标记，什么都没动」。 */
  function find(raw) {
    const t = norm(raw);
    if (!t) return null;

    const exact = byName.get(t) || items.find((i) => norm(i.label) === t);
    if (exact) return exact;

    const subs = items.filter((i) => i.name.indexOf(t) >= 0 || norm(i.label).indexOf(t) >= 0);
    if (subs.length) {
      subs.sort((a, b) => (a.name.length - b.name.length));
      return subs[0];
    }

    /* 单字名字不放进来：一个「爱」能匹配掉半个清单 */
    const rev = items.filter((i) => {
      const n = norm(i.name);
      return n.length >= 2 && t.indexOf(n) >= 0;
    });
    if (rev.length) {
      rev.sort((a, b) => (norm(b.name).length - norm(a.name).length));
      return rev[0];
    }
    return null;
  }

  /* 只认「一字不差」的名字，给 deepseek.js 的裸名兜底用。
   * 为什么不用 find：find 会做包含匹配，正文里随手一个 [好] 都可能被吃掉。
   * 这条路处理的是「我们本来没打算认的写法」，宁可漏摘，也不能误删她的台词。 */
  function findExact(raw) {
    const t = norm(raw);
    if (!t) return null;
    return byName.get(t) || items.find((i) => norm(i.label) === t) || null;
  }

  /* 穿戴类（眼镜 / 装扮 / 道具 / 小贴纸）的名字集合 —— 判「现在还戴着什么」用。
   * 动作和表情不算穿戴，它们不会常驻。 */
  const WEAR_NAMES = items.filter((i) => i.kind === KIND.WEAR).map((i) => i.name);

  /* 真正能用的搭配：情绪必须是表情，配饰必须是穿戴，缺一个就整条不用 */
  function pairHints() {
    const out = [];
    for (const [m, w] of PAIR_HINTS) {
      const im = find(m);
      const iw = find(w);
      if (im && iw && im.kind === KIND.MOOD && iw.kind === KIND.WEAR) {
        out.push({ mood: im.label, wear: iw.label, text: im.label + ' 配 ' + iw.label });
      }
    }
    return out;
  }

  /* ---------------------------------------------------------- 提示词
   * runtime.active：页面此刻的活动表情集合 —— 有了它，模型才知道自己身上
   * 已经戴着墨镜，不会在老大随口夸一句时把墨镜又「穿」一次。 */
  function prompt(runtime) {
    const rt = runtime || {};
    const active = Array.isArray(rt.active) ? rt.active : [];
    const cats = GROUP_ORDER.filter((c) => byCat[c] && byCat[c].length)
      .concat(Object.keys(byCat).filter((c) => GROUP_ORDER.indexOf(c) < 0 && byCat[c].length));
    const moods = (byCat['表情'] || []).map((i) => i.label);
    const others = cats.filter((c) => c !== '表情');
    const worn = active.filter((n) => WEAR_NAMES.indexOf(n) >= 0);
    const pairs = pairHints();

    const lines = [];
    lines.push('【你脸上的表情 · 每次回复都得有一个】');
    lines.push('回复第一行写一个表情标记，格式严格是 [use:情绪名]，第二行开始才是对老大说的话。');
    lines.push('情绪名只能从下面挑一个，逐字照抄，不能自创、不能改写法：');
    lines.push(moods.join('／'));
    lines.push('表情挂几秒就散，所以每句都重新给一个，挑你此刻的真实反应，别照抄老大话里的词。参照：');
    lines.push('被夸/不好意思→脸红；对某人某事的真心喜欢→爱心眼；雀跃→开心兴奋；期待/仰慕→星星眼；');
    lines.push('得意/想逗他→调皮；耍赖/俏皮→吐舌；被惹到→生气；惊讶→感叹号；没听清要追问→问号；');
    lines.push('信息太乱、脑子糊成一团→晕晕；猛地一下没反应过来→呆呆眼；无语到脱力→流汗；');
    lines.push('委屈想解释→悲伤；真的被伤到了→哭；说不出缘由就是闷→阴暗；累/困/不想动想摸鱼→闭眼口水。');
    lines.push('同族别混用：悲伤=想解释、哭=真伤心、阴暗=闷着说不上来；晕晕=信息太乱、呆呆眼=一下没接住；爱心眼=真心喜欢、脸红=被夸害羞。');
    lines.push('⚠️ 上面这些词只活在方括号里。你说话时别把「脸红」「害羞」「调皮」当旁白写进正文，也别写（脸红）这种括号提示 —— 那是舞台提示，不是台词，代码会擦掉它，老大一个字都看不见。');
    lines.push('');

    if (others.length) {
      lines.push('【配这一身的行头 · 跟着情绪自己搭】');
      lines.push('表情那行之后，最多再配 2 件，格式同样是 [use:名字]，方括号里只有名字本身：');
      for (const c of others) {
        const title = GROUP_TITLE[c] || (c + '（跟表情走）');
        lines.push('· ' + title + '：' + byCat[c].map((i) => i.label).join('／'));
      }
      lines.push('这些不是老大点的单，是你表达情绪的一部分 —— 成套出来才像活的。');
      if (pairs.length) lines.push('顺手就能配：' + pairs.map((p) => p.text).join('、') + '。');
      if ((byCat['小贴纸'] || []).length) {
        lines.push('小贴纸不是纯装饰：兔兔贴纸/猫猫贴纸=头上冒耳朵、装可爱撒娇；蝴蝶结贴纸=乖乖的、想被看顺眼；情绪花花=开心到冒花；心跳=心动；吐魂=累到灵魂出窍。');
        lines.push('猫耳和兔耳头上只能戴一对，想换先写 [off:旧的那个]。');
      }
      lines.push('它们跟表情一条命：挂几秒自己就散，不用你收，也别每句重写。');
      lines.push('老大明说要戴什么（「戴个墨镜」）就照办；他让你摘（「摘了吧」）才写 [off:名字]。');
      lines.push('只有 [use:墨镜] / [off:墨镜] 这两种写法算数。[墨镜]、[贴纸:墨镜]、（墨镜）这种漏写 use: 的，代码会把名字擦掉、动作也不会发生，等于白写；把名字塞进话里就更没用了。');
      lines.push('');
    }

    lines.push('【你现在身上】');
    lines.push(worn.length
      ? '正戴着：' + worn.join('、') + '。别重复写。'
      : '什么都没戴，素净的。');
    lines.push('');

    lines.push('【分寸】');
    lines.push('· 上表没有的东西（转圈、跳舞、变魔术）你做不到：直说做不了，或者用最接近的顶一个并讲明换成了什么。');
    lines.push('· 嘴上说要做的，就得真做：说「给你吹个泡泡」就在话前面写 [use:吹泡泡糖]。');
    lines.push('  说了却没写标记 = 什么都没发生，老大看得见，一次两次就不信你了。');
    lines.push('· 老大正难过的时候不用硬表演，表情到位就够了。');
    lines.push('');

    /* 示例一律用清单里的真名字拼 —— 名字不在清单里就整条跳过，宁可不给例子，
       也不教她写一条解析不出来的标记（这个坑踩过：提示词里写「心跳贴纸」） */
    const pushEx = (want, text) => {
      const got = want.map((n) => find(n));
      if (got.some((i) => !i)) return;
      lines.push('');
      lines.push(got.map((i) => '[use:' + i.label + ']').join(''));
      lines.push(text);
    };
    lines.push('示例：');
    pushEx(['脸红'], '老大你今天怎么这么会说话…');
    if (pairs.length) pushEx([pairs[0].mood, pairs[0].wear], '真的假的！老大你再说一遍！');
    pushEx(['调皮', '自拍'], '拍一张给你看，就一张哦。');
    return lines.join('\n');
  }

  return {
    items: items,
    byCat: byCat,
    categories: cats(),
    count: items.length,
    find: find,
    findExact: findExact,
    prompt: prompt,
    pairHints: pairHints,
  };

  function cats() { return Object.keys(byCat); }
}

module.exports = { KIND, GROUP_ORDER, GROUP_TITLE, PAIR_HINTS, kindOf, norm, build };
