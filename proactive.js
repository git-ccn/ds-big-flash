/* ===========================================================================
 * 她什么时候该自己开口 —— 纯决策，不碰 Electron、不联网，可以单测。见 deepseek.js 的 proactivePrompt。
 *
 * 为什么要有这个文件：闲置演出（idle.js）只解决「动手」，老大问的是「她怎么
 * 不主动跟我说话」。可「主动说话」这件事最怕的不是技术，是烦人 —— 一个每
 * 10 分钟准时冒一句的桌宠，两小时就会被右键关掉。所以这一层要判断的全是
 * 「现在**不**该说」：
 *     他在打游戏（窗口都没开）      → 不说
 *     她自己正说着 / 输入条开着     → 不说
 *     审批还挂在气泡上              → 不说（一开口就把审批那句顶掉了）
 *     凌晨三点                      → 不说
 *     今天已经说满次数了            → 不说
 *     上一条她问的没人回            → 隔远一点再说，连着三次就今天闭嘴
 *
 * 几句话的措辞不在这里（那要接人格和记忆，见 main.js 的 proactiveSpeak 和
 * deepseek.js 的 proactivePrompt）。这里只回答「能不能说」和「大概说什么类型」。
 * ========================================================================= */
'use strict';

const MIN = 60000;

/* 一整套默认值。main.js 里能从 config.json 改的只有「静默多久」和「一天几句」，
   其余是刻意不给调的 —— 调错了她会变得很烦，而烦了的人不会去翻配置文件，直接关掉。 */
const P = {
  IDLE_RANGE: [8 * MIN, 15 * MIN],   // 静默多久开始想开口（cfg 会把它按比例缩放）
  BACKOFF: [1, 3, 6],                // 上一条没人接时，下一次的间隔倍数
  MISS_GIVEUP: 3,                    // 连着三次没人接 → 她就不开口了，等老大主动说话才复活
  GIVEUP_WAIT: 30 * MIN,             // 闭嘴期间多久醒一次兜底（真正的解锁点是老大说话）
  MAX_PER_DAY: 10,
  QUIET: [23.5, 8],                  // 静音时段（小时，可跨零点）：只动手，不动嘴
  RETRY_MS: 90 * 1000,               // 被硬闸挡回来之后，隔多久再看一眼
  PENDING_TTL: 15 * MIN,             // 她说完这么久还没人接，就算「没被回应」
  LINES_KEEP: 6,                     // 最近说过的几句要躲开，别重复
  FRESH: 3 * 60 * MIN,               // 隔了这么久，就不算「还在聊」的同一段对话
};

const KINDS = ['greet_morning', 'greet_night', 'long_silence', 'ambient'];

/* [最小, 最大] → 一个随机毫秒数。rng 可注入，单测才能复现（跟 idle.js 同一套写法） */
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

const clamp01 = (x) => {
  const n = Number(x);
  return Number.isFinite(n) ? Math.min(0.999999, Math.max(0, n)) : 0;
};

/* 本地时间的小时（带小数）：13:45 → 13.75。用本地时间而不是 UTC，
   因为「凌晨三点别说话」说的是老大电脑上的三点。 */
function hourFloat(ts) {
  const d = new Date(Number(ts) || Date.now());
  const ms = d.getMinutes() * MIN + d.getSeconds() * 1000 + d.getMilliseconds();
  return d.getHours() + ms / 3600000;
}

function dayKey(ts) {
  const d = new Date(Number(ts) || Date.now());
  const p2 = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
}

/* ---------------------------------------------------------------- 时间感
 * 「昨天的事今天翻出来」是本项目最容易露馅的地方：history 里那几条原文
 * 喂给模型时**不带时间**，它只能当成「刚聊过」，于是今天头一句就接上昨天
 * 的话头，说「刚才你说的那个 bug」，很突兀。
 *
 * 光靠提示词治不了 —— 模型手里没有时间轴，你不告诉它，它就默认是刚才。
 * 所以端上先做硬判断：隔得超过 FRESH 就不当成「还在聊」的同一段对话。
 * 宁可让她今天重新起个话头，也不要她假装昨天是刚才。 */

/* 日历日差：今天=0，昨天=1，前天=2。按本地零点算，跨夏令时也不差一天。 */
function dayGap(ts, now) {
  const a = new Date(Number(ts) || 0);
  const b = new Date(Number(now) || Date.now());
  a.setHours(0, 0, 0, 0);
  b.setHours(0, 0, 0, 0);
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

/* 多久以前，说成人话。这是给它进提示词的，所以要短：
   「昨天」「今天早些时候」「刚才」—— 长了模型反而抓不住。 */
function agoText(ts, now) {
  const t = Number(ts);
  if (!t || !Number.isFinite(t)) return '';
  const n = Number(now) || Date.now();
  const d = n - t;
  if (d < 2 * MIN) return '刚才';        // 含时钟往回跳的情况，不值得在这纠结
  const days = dayGap(t, n);
  if (days <= 0) return d < 60 * MIN ? Math.round(d / MIN) + ' 分钟前' : '今天早些时候';
  if (days === 1) return '昨天';
  if (days === 2) return '前天';
  if (days < 30) return days + ' 天前';
  return '有一阵子了';
}

/* 只捞出「还算同一段对话」的最近 n 条。
 *
 * 从后往前收，碰到和上一条隔得比 freshMs 更远就停 —— 再往前就是另一场对话了。
 * 没有时间戳的消息一律当旧的（break）：拿不准年龄时宁可不说，
 * 也不能把「不知道多久以前的话」包装成「刚说的」。 */
function freshTurns(hist, n, now, freshMs) {
  const list = Array.isArray(hist) ? hist : [];
  const limit = Math.max(0, Math.round(Number(n) || 0));
  if (!limit) return [];
  const t = Number(now) || Date.now();
  const fresh = Math.max(MIN, Number(freshMs) || P.FRESH);
  const out = [];
  let prevAt = t;                        // 先和「现在」比：隔太久的旧账，一条都不喂
  for (let i = list.length - 1; i >= 0 && out.length < limit; i--) {
    const h = list[i];
    if (!h || !h.content) continue;
    const at = Number(h.at);
    if (!Number.isFinite(at) || at <= 0) break;
    if (prevAt - at > fresh) break;
    out.unshift(h);
    prevAt = at;
  }
  /* 开头如果是她自己的话，说明那条老大说的话落在断层之外、被截掉了。
     留着它，模型看到的就是一段没头没尾的独白，会把自己说过的话
     当成「刚聊的内容」接着往下说。宁可从老大那一侧起头。 */
  while (out.length && out[0].role === 'assistant') out.shift();
  return out;
}

const normHour = (h) => {
  const n = Number(h);
  if (!Number.isFinite(n)) return 0;
  return ((n % 24) + 24) % 24;
};

/* 现在是不是静音时段。区间可以跨零点（[23.5, 8] = 23:30 到次日 08:00）；
   两头相等当作「没有静音时段」，而不是「全天静音」—— 后者会让功能悄悄消失。 */
function inQuiet(range, hour) {
  if (!Array.isArray(range) || range.length < 2) return false;
  const a = normHour(range[0]);
  const b = normHour(range[1]);
  if (a === b) return false;
  const h = Number.isFinite(Number(hour)) ? normHour(hour) : hourFloat(Date.now());
  if (a < b) return h >= a && h < b;
  return h >= a || h < b;
}

/* 离静音结束还有多久（不在静音时段里就返回 0） */
function msUntilQuietEnd(range, ts) {
  const now = Number(ts) || Date.now();
  if (!inQuiet(range, hourFloat(now))) return 0;
  const b = normHour(range && range[1]);
  const t = new Date(now);
  t.setHours(Math.floor(b), Math.round((b % 1) * 60), 0, 0);
  if (t.getTime() <= now) t.setDate(t.getDate() + 1);
  return Math.max(0, t.getTime() - now);
}

function msUntilMidnight(ts) {
  const now = Number(ts) || Date.now();
  const t = new Date(now);
  t.setHours(24, 0, 0, 0);
  return Math.max(0, t.getTime() - now);
}

/* 下一次最早可以开口的时刻。
 *
 * anchor 取「老大最后一次有动静」和「她最后一次主动开口」里更晚的那个 ——
 * 少了后半句就会死循环：她刚说完，而 nextDue 还是按老大那边算出来的过去时刻，
 * 于是下一轮判定立刻又说，一分钟一句。
 *
 * missStreak 是连续没人接的次数，用来指数退避（1x / 3x / 6x）。只加这一条，
 * 烦人程度就能降一个数量级：她问了你没理，她自己会收敛，而不是接着追问。
 * 到 MISS_GIVEUP 次就不归这条管了 —— plan 会直接不让她开口。 */
function nextDueAt(o) {
  const c = o || {};
  const rng = typeof c.rng === 'function' ? c.rng : Math.random;
  const base = span(c.range || P.IDLE_RANGE, rng);
  const streak = Math.max(0, Math.round(Number(c.missStreak) || 0));
  const anchor = Math.max(Number(c.lastUserAt) || 0, Number(c.lastProactiveAt) || 0);

  const mult = P.BACKOFF[Math.min(P.BACKOFF.length - 1, streak)];
  return anchor + base * mult;
}

/* 这次开口属于哪一类。顺序是刻意排的：
 *   问候 > 太久没动静 > 随便念叨
 * 早上第一面就说「你还在么」会很怪，所以问候优先。
 *
 * 原来还有一档「接上次没聊完的线头」（topic_recall），2026-02 按老大要求拆掉了：
 * 她一开口就翻旧账，说的全是几天前那个 bug。现在话题只能现场找，不再从对话
 * 历史里捞 —— 别再把它加回来，那正是他嫌烦的那件事。 */
function pickKind(o) {
  const c = o || {};
  const hour = Number.isFinite(Number(c.hour)) ? Number(c.hour) : hourFloat(c.now);
  const since = Math.max(0, Number(c.sinceMs) || 0);

  if (!c.greetedToday) {
    if (hour >= 5 && hour < 10) return 'greet_morning';
    if (hour >= 21 || hour < 2) return 'greet_night';
  }
  if (since >= 45 * MIN) return 'long_silence';
  return 'ambient';
}

/* 能不能说。
 * ctx = {
 *   enabled, now, lastUserAt, dueAt, hour,
 *   todayCount, maxPerDay（0 = 不限）, missStreak, quiet,
 *   greetedToday,
 *   busy: { chat, approval, input, voice, idlePlaying, hidden }
 * }
 *
 * （原来还列了一个 rng —— 那是给「接旧话题」抽 45% 用的，那一档拆掉之后
 *   plan 已经不读它了。文档里留着会让人以为改 rng 有用。）
 * 返回 { speak, kind?, why, waitMs } —— waitMs 是「隔多久再看一眼」的建议值，
 * 调用方照它挂下一把闹钟；不照也能跑，只是会白醒几次。 */
function plan(ctx) {
  const c = ctx || {};
  const now = Number(c.now) || Date.now();
  const no = (why, waitMs) => ({
    speak: false,
    why: why,
    waitMs: Math.max(1000, Math.round(Number(waitMs) || P.RETRY_MS)),
  });

  if (c.enabled === false) return no('off', 12 * 60 * MIN);

  /* 硬闸：这些时候她连想都别想。审批那条最要紧 —— bubbleAsk 是钉住气泡的，
     她这时候开口会把「要你批什么」那句话顶掉，你就只能盲批。 */
  const b = c.busy || {};
  if (b.chat || b.approval || b.input || b.voice || b.idlePlaying || b.hidden) return no('busy', P.RETRY_MS);

  const quiet = Array.isArray(c.quiet) ? c.quiet : P.QUIET;
  const hour = Number.isFinite(Number(c.hour)) ? Number(c.hour) : hourFloat(now);
  if (inQuiet(quiet, hour)) return no('quiet', msUntilQuietEnd(quiet, now));

  /* maxPerDay = 0 是「不限」，不是「一句都不说」—— 别让 0 掉进 >= 比较里。 */
  const max = Number.isFinite(Number(c.maxPerDay)) ? Math.round(Number(c.maxPerDay)) : P.MAX_PER_DAY;
  const count = Math.max(0, Math.round(Number(c.todayCount) || 0));
  if (max > 0 && count >= max) return no('limit', msUntilMidnight(now));

  /* 连着 MISS_GIVEUP 次没人接：这回是真不说了。
     以前的做法是「封顶成一小时一探」，可一小时后还是自作主张再来一句 ——
     那正是老大说「没回就别问了」时最烦人的地方。
     解锁点只有一个：老大主动找她说话，noteUserActivity 会把 missStreak 清零。 */
  const streak = Math.max(0, Math.round(Number(c.missStreak) || 0));
  if (streak >= P.MISS_GIVEUP) return no('giveup', P.GIVEUP_WAIT);

  const dueAt = Number(c.dueAt);
  if (Number.isFinite(dueAt) && now < dueAt) return no('too_soon', dueAt - now);

  return {
    speak: true,
    why: 'ok',
    waitMs: 0,
    kind: pickKind({
      now: now,
      hour: hour,
      sinceMs: now - (Number(c.lastUserAt) || now),
      greetedToday: !!c.greetedToday,
    }),
  };
}

/* 她说完那句之后，是不是一直没人接 */
function isMiss(pending, now) {
  if (!pending) return false;
  const at = Number(pending.at) || 0;
  if (!at) return false;
  return (Number(now) || Date.now()) - at > P.PENDING_TTL;
}

/* ------------------------------------------------------------------ 兜底台词
 * 只在两种情况下出场：老大把 cfg.proactiveModel 关了（不想花 token），
 * 或者这一轮模型那边没给出话（没 key / 超时 / 她回了 [skip]）。
 *
 * 语气写成中性的口语，不押某一套人格 —— 人格差异交给模型那条路，
 * 台词池只保证「断网的时候她也不至于是个哑巴」。 */
const LINES = {
  greet_morning: [
    '早，老大。今天先干哪件？',
    '醒了呀。昨晚那个还没弄完吧？',
    '早上好。要我先把昨天的事翻出来看看么？',
    '早。今天别又忙到忘了吃饭。',
  ],
  greet_night: [
    '还醒着呢？我先趴一会儿了。',
    '这个点了，收个尾就睡吧。',
    '老大，明天再弄吧，眼睛不累么。',
    '夜深了，我在这儿陪着，你困了就说。',
  ],
  long_silence: [
    '老大，你还在么？',
    '好久没动静了，我看看你是不是睡着了。',
    '忙完记得喝口水。',
    '我就冒个头，你继续忙。',
    '坐太久了，起来走两步吧。',
  ],
  ambient: [
    '嗯……我在这儿呢。',
    '闲着也是闲着，问一句：进展顺利么？',
    '刚才想说什么来着，忘了。',
    '今天天气怎么样？我没法看窗外。',
    '你手边那件是不是卡住了？',
  ],
};

function pickLine(kind, o) {
  const c = o || {};
  const rng = typeof c.rng === 'function' ? c.rng : Math.random;
  const list = LINES[kind] || LINES.ambient;
  const avoid = (Array.isArray(c.avoid) ? c.avoid : []).map(String);
  const pool = list.filter((s) => avoid.indexOf(s) < 0);
  const use = pool.length ? pool : list;
  return use[Math.floor(clamp01(rng()) * use.length)] || '';
}

/* ------------------------------------------------------------------ 收尾清洗
 * 模型可能回「好的，那我就说一句：xxx」，也可能缠着 markdown 或者回一句
 * 她其实不想说。这里统一过滤：
 *   · 只回 [skip] 的 → 空串（调用方据此彻底不出声，这是「她有权不说」的出口）
 *   · 句子里夹带的 [skip] 一律抹掉（正文照留）
 *   · 剥掉引号 / 加粗 / 项目符号 / 括号动作
 *   · 只留第一行（她话多的时候后面那半截在气泡里很碍事）
 *   · 超长按标点截，别把一句话从中间砍断；实在没有标点才硬切 */
const SKIP_ONLY = /^[\[【(（]\s*skip\s*[\]】)）][。.!！?？]?$/i;
const SKIP_ANY = /[[【]\s*skip\s*[\]】]/gi;

function cleanSay(raw) {
  let s = String(raw == null ? '' : raw).replace(/\r/g, '').trim();
  if (!s) return '';
  if (SKIP_ONLY.test(s) || /^skip[。.!！]?$/i.test(s)) return '';

  s = s.split('\n').map((x) => x.trim()).filter(Boolean)[0] || '';
  s = s.replace(SKIP_ANY, ' ');                          // 句子里夹带的 skip 标记
  s = s.replace(/^\s*(?:[-*•>#]+\s*)+/, '');             // 项目符号 / 引用
  s = s.replace(/^\s*（[^）]{0,20}）|^\s*\([^)]{0,20}\)/, '');   // 开头的动作描写
  s = s.replace(/\*\*|__|`/g, '');                       // 加粗、行内代码
  s = s.replace(/^["'「『]+|["'」』]+$/g, '').trim();      // 整句被引号包着
  s = s.replace(/^[^：:]{0,6}[：:]\s*/, (m) => (/^(?:我说|她说|那就|好的)/.test(m) ? '' : m)).trim();
  s = s.replace(/\s{2,}/g, ' ').trim();
  if (!s || SKIP_ONLY.test(s)) return '';

  const MAXC = 60;
  if (s.length > MAXC) {
    const cut = s.slice(0, MAXC);
    const i = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'), cut.lastIndexOf('，'));
    /* i < 10 说明第一个标点来得太早（「老大，……然后一大串没标点的字」），
       照它截会只剩两个字，还不如老实切在 60 —— 那种 60 字不带标点的输出
       本身就是模型跑飞了，气泡里半句话也不影响什么。 */
    s = (i >= 10 ? cut.slice(0, i + 1) : cut).trim();
  }
  return s;
}

/* ------------------------------------------------------------------ 瞥一眼屏幕
 * C 档：开口前先看一眼屏幕，让那句话能落在地上（「那个报错框还没关呢」）。
 *
 * 这里只放两件**纯**事：问视觉模型什么、拿回来的话怎么收。真正抓屏和发请求
 * 都在 main.js（desktopCapturer 只有主进程能用），开关也是那边判的。
 *
 * 问句刻意只要「在干什么」，不要细节 —— 要得越具体，回来得越像监控报告。
 * 而这条链路的图是会真发到上游去的，不是本地识别，所以宁可少知道。 */
const PEEK_QUESTION = [
  '用不超过 30 个汉字说这个人现在大概在干什么：写代码、看文档、看网页、看视频、聊天、打游戏、开会，或者屏幕空着。',
  '只说他手上在做的那件事，不要念屏幕上任何具体文字（文件名、私信、密码、代码原文一律不许抄），不要评价，不要客套。',
  '看不出来就只回四个字：看不出来。',
].join('');

function peekQuestion() { return PEEK_QUESTION; }

/* 视觉模型回来的话，收成一句能塞进提示词的短句。
 * 收不出一句有用的话就返回**空串** —— 调用方据此照常走 B 档说话，
 * 不能因为「没看清屏幕」反而把话憋回去。 */
const PEEK_NOTHING = /^(?:看(?:不|不太)?(?:出(?:来)?|清(?:楚)?|到)|无法(?:判断|确定|识别|查看)|不确定|不知道|没有?(?:屏幕|内容)|空白|黑屏)[。.!！,，]?$/;

function cleanPeek(raw) {
  let s = String(raw == null ? '' : raw).replace(/\r/g, ' ').trim();
  if (!s) return '';
  s = s.split('\n').map((x) => x.trim()).filter(Boolean)[0] || '';
  s = s.replace(/^\s*(?:[-*•>#]+\s*)+/, '');
  s = s.replace(/^\s*（[^）]{0,20}）|^\s*\([^)]{0,20}\)/, '');
  s = s.replace(/\*\*|__|`/g, '');
  s = s.replace(/^["'「『]+|["'」』]+$/g, '').trim();
  s = s.replace(/\s{2,}/g, ' ').trim();
  if (PEEK_NOTHING.test(s)) return '';

  /* 提示词里给了 40 字的位置。超了按标点断，别从词中间砍。 */
  const MAXC = 40;
  if (s.length > MAXC) {
    const cut = s.slice(0, MAXC);
    const i = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('，'), cut.lastIndexOf('、'), cut.lastIndexOf(' '));
    s = (i >= 8 ? cut.slice(0, i) : cut).trim();
  }
  return s;
}

module.exports = {
  P,
  KINDS,
  LINES,
  MIN,
  span,
  hourFloat,
  dayKey,
  dayGap,
  agoText,
  freshTurns,
  inQuiet,
  msUntilQuietEnd,
  msUntilMidnight,
  nextDueAt,
  pickKind,
  plan,
  isMiss,
  pickLine,
  cleanSay,
  peekQuestion,
  cleanPeek,
};
