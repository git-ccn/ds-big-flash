/* ===========================================================================
 * ask_user 的纯逻辑：选项校验、把老大的回答解析成"选了哪个"、把结果渲染给模型
 *
 * 这个模块**不碰 Electron、不碰输入条、不碰时钟**，只做三件能单独测的事：
 *   1. normalizeOptions —— 模型给的 options 值不值得信（数量、类型、长度）；
 *   2. parseAnswer      —— 老大在输入条里打的那句话，是"1"、"B"、"保留旧代码"、
 *                          "随便"，还是他自己写的一段话；
 *   3. renderResult     —— 把解析结果变成一条 role:'tool' 能直接读的话。
 *
 * ## 为什么参考项目里 ask_user 是工具，而不是前端按钮
 *
 * 因为"该不该问"这个判断只能由模型做：做成每轮弹一次，用户会在没问题的时候
 * 被拦下，而真正需要确认的那一次反而不显眼。这里沿用同一条：
 * 工具由模型主动调用，调用后这一轮**停在半路**等老大回话，回话作为工具结果
 * 回到模型手里，循环继续 —— 和 run_command 返回一句输出没有协议上的区别。
 *
 * ## 和"审批"不是一回事
 *
 *   审批：注册表/风险等级决定，问"允不允许执行"，只能给/不给；
 *   ask： 模型主动问，"A 还是 B"，老大可以选、可以自己写、也可以让模型自己定。
 * 所以它 risk:'low'，不再走审批闸门 —— 它本身就是一次"老大在场"的确认。
 * ========================================================================= */
'use strict';

/* 和参考项目对齐的上限：少于 2 个不是选择题；多于 6 个在气泡里要滚动，
 * 而人一看到要滚动就会随手点第一个。 */
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 6;
const MAX_QUESTION = 2000;
const MAX_LABEL = 200;
const MAX_DESCRIPTION = 1000;

const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };

/* "你定吧 / 随便 / 听你的" = 老大把决定权交回来。它不是自定义答案，
 * 而是一个明确的"让模型自己选"的出口。 */
const SKIP_RE = /^(?:那|还是|就|要不)?\s*(?:随便|都行|都中|你定|你决定|你看着办|你看着选|你自己决定|自行决定|听你的|按你(?:建议|说的|选的)来?|无所谓)[吧了的。.!！~～\s]*$/;

/* 看着像在"选第几个"，但数字/字母对不上任何一个选项 → 让老大重说，
 * 不能稀里糊涂当成一段自定义回答发给模型。 */
const LOOKS_LIKE_PICK_RE = /^(?:第?\s*[0-9一二三四五六]|选项\s*[0-9a-fA-F]|选\s*[0-9a-fA-F]|[a-fA-F]\s*方案|方案\s*[a-fA-F])/i;

/**
 * 校验并归一模型给的 options。
 * @returns {{options:Array<{id:string,label:string,description:string}>}|{error:string}}
 */
function normalizeOptions(raw) {
  if (!Array.isArray(raw)) {
    return { error: 'options 必须是一个数组，形如 [{"label":"方案 A"},{"label":"方案 B"}]。' };
  }
  if (raw.length < MIN_OPTIONS || raw.length > MAX_OPTIONS) {
    return {
      error: `options 要 ${MIN_OPTIONS}–${MAX_OPTIONS} 个，实际收到 ${raw.length} 个。` +
        '只有一个可选做法时不需要问老大，直接做。',
    };
  }
  const options = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: `options[${i}] 必须是一个对象，形如 {"label":"…","description":"…"}。` };
    }
    const label = String(item.label == null ? '' : item.label).trim();
    if (!label) return { error: `options[${i}].label 不能为空。` };
    if (label.length > MAX_LABEL) return { error: `options[${i}].label 太长（上限 ${MAX_LABEL} 字）。` };
    const description = item.description == null ? '' : String(item.description).trim();
    if (description.length > MAX_DESCRIPTION) {
      return { error: `options[${i}].description 太长（上限 ${MAX_DESCRIPTION} 字）。` };
    }
    /* id 由服务端生成，不用模型给的任何东西：两个选项同 id 会让
       "他选了 A" 和 "执行了 B" 静默发生。 */
    options.push({ id: 'o' + (i + 1), label, description });
  }
  return { options };
}

/** 把输入按逗号/顿号/分号/空格切开。多个选择最常见的写法就是这些分隔符。 */
function splitTokens(text) {
  return String(text || '')
    .split(/[,，、;；\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 单个 token 能不能对上一个选项；返回 0-based 下标，对不上 -1。 */
function tokenToIndex(tok, count) {
  const t = String(tok || '').trim();
  if (!t) return -1;

  /* 1 / 第1个 / 选项1 / 1号 / 选1 / 第一个方案 */
  let m = t.match(/^(?:选\s*)?(?:第|选项)?\s*([1-9])\s*(?:个|号|项|条)?\s*(?:方案)?$/);
  if (m) {
    const k = Number(m[1]);
    return k >= 1 && k <= count ? k - 1 : -1;
  }

  /* 一 / 第一个 / 第二项 / 第三个方案 */
  m = t.match(/^(?:选\s*)?第?\s*([一二三四五六])\s*(?:个|号|项|条)?\s*(?:方案)?$/);
  if (m) {
    const k = CN_NUM[m[1]];
    return k && k <= count ? k - 1 : -1;
  }

  /* A / B方案 / 方案C / 选A —— 只认**单个字母**，不认 "api" 这种单词 */
  m = t.match(/^(?:选\s*)?(?:方案\s*([a-fA-F])|([a-fA-F])\s*(?:方案)?)$/);
  if (m) {
    const ch = m[1] || m[2];
    const k = ch.toUpperCase().charCodeAt(0) - 65;
    return k >= 0 && k < count ? k : -1;
  }

  return -1;
}

/**
 * 解析老大那句话。
 *
 * 返回五种之一：
 *   {kind:'selected', selected:[id…]}  明确选了某个/某几个
 *   {kind:'mixed', selected, text}     选了，但还带了补充说明（原话要一起交给模型）
 *   {kind:'skip'}                       "你定吧 / 随便"
 *   {kind:'custom', text}               自己写了一段答案（没对上任何选项）
 *   {kind:'unclear'}                    看着像在选，但指不到任何一个选项
 * 空输入由调用方先挡（它会提示老大再回一句），这里不处理。
 *
 * @param {string} text
 * @param {Array<{id:string,label:string,description?:string}>} options
 * @param {boolean} allowMultiple
 */
function parseAnswer(text, options, allowMultiple) {
  const t = String(text == null ? '' : text).trim();
  const opts = Array.isArray(options) ? options : [];
  if (!t) return { kind: 'empty' };
  if (SKIP_RE.test(t)) return { kind: 'skip' };

  /* 没有选项 = 开放式追问（当前工具不允许，但保持纯函数通用） */
  if (!opts.length) return { kind: 'custom', text: t };

  const picked = new Set();
  const lower = t.toLowerCase();

  /* ① 整句就是一个 label（label 里可能有空格，先别切） */
  const whole = opts.find((o) => o.label.toLowerCase() === lower);
  if (whole) picked.add(whole.id);

  /* ② 逐 token：数字 / 字母 / 完整 label。
   *
   * ⚠️ **只认完整匹配，不做子串匹配**。老大的原话可能是
   *    「**不要**保留旧代码」—— 子串匹配会把它选成「保留旧代码」，
   *    方向和意思正好反了。对不上任何一个选项时，整句作为 custom 原话回给模型，
   *    模型读得懂「不要…」，而猜错一次就是白干。 */
  const leftovers = [];
  let recognized = whole ? 1 : 0;
  if (!whole) {
    for (const tok of splitTokens(t)) {
      const idx = tokenToIndex(tok, opts.length);
      if (idx >= 0) { picked.add(opts[idx].id); recognized += 1; continue; }
      const exact = opts.findIndex((o) => o.label.toLowerCase() === tok.toLowerCase());
      if (exact >= 0) { picked.add(opts[exact].id); recognized += 1; continue; }
      leftovers.push(tok);
    }
  }

  if (picked.size) {
    /* 按选项原顺序返回，而不是按输入顺序 —— 下游渲染/日志都更稳定 */
    const selected = opts.filter((o) => picked.has(o.id)).map((o) => o.id);

    /* 单选题却回了两个：不能悄悄取第一个（另一个也是他想选的，取错就白干）。
     * 让他重说一次，比猜一个更便宜。 */
    if (!allowMultiple && selected.length > 1) {
      return { kind: 'unclear', reason: 'multiple' };
    }

    const ids = allowMultiple ? selected : [selected[0]];
    /**
     * 既有明确选择、又带了补充说明（「2，但只在开发环境」）—— 两样都要给模型。
     * 只回 selected 会把后半句悄悄丢掉，而那句话往往才是真正的约束。
     */
    if (recognized && leftovers.length) {
      return { kind: 'mixed', selected: ids, text: t };
    }
    return { kind: 'selected', selected: ids };
  }

  if (LOOKS_LIKE_PICK_RE.test(t)) return { kind: 'unclear' };
  return { kind: 'custom', text: t };
}

/* 气泡里显示的问题。气泡宽度有限，问题太长会折成一屏 —— 这里只做温和截断，
 * 完整的问题已经写进 tool_calls 的参数里，模型自己看得到。 */
function formatQuestion(question, options) {
  const q = String(question == null ? '' : question).trim().slice(0, 600);
  const opts = Array.isArray(options) ? options : [];
  const lines = ['【要你选一下】' + q];
  opts.forEach((o, i) => {
    lines.push((i + 1) + '. ' + o.label + (o.description ? ' —— ' + o.description : ''));
  });
  lines.push('回数字就行；也可以直接说你的想法，或者让我自己定。');
  return lines.join('\n').slice(0, 1200);
}

/**
 * 把老大的回答渲染成回给模型的那段话。
 * @param {string} question
 * @param {{kind:string, selected?:string[], text?:string, aborted?:boolean, timeout?:boolean}} answer
 * @param {Array<{id:string,label:string,description?:string}>} options
 * @param {number} [waitSeconds] 超时等了多久，用来把话说清楚
 */
function renderResult(question, answer, options, waitSeconds) {
  const a = answer || {};
  if (a.kind === 'aborted') {
    return '老大按了停，这个选择没等到回答。这一轮到此为止，不要再继续做了。';
  }
  if (a.kind === 'timeout') {
    /* 4th 参数和 answer.waitSeconds 都认：直接调用测试时通常写在 answer 里，
     * main.js 那边则是单独传（它知道 ASK_WAIT_MS）。 */
    const secs = Number(a.waitSeconds) > 0 ? Number(a.waitSeconds) : Number(waitSeconds);
    const s = secs > 0 ? secs + ' 秒' : '一会儿';
    return '等你回答等了 ' + s + ' 没等到（你可能不在）。\n' +
      '现在**按你认为最合理的一种继续做下去**，不要停在这里；做完在结果里说明「这一步是我替你定的，你回来后可以让我改」。';
  }
  if (a.kind === 'skip') {
    return '老大没有选具体方案，让你自己决定。\n' +
      '直接挑你认为最合适的一种继续，并在结果里说明你选了什么、为什么。不要再问一遍。';
  }
  if ((a.kind === 'selected' || a.kind === 'mixed') && Array.isArray(a.selected)) {
    const opts = Array.isArray(options) ? options : [];
    const picked = opts.filter((o) => a.selected.indexOf(o.id) >= 0);
    const lines = picked.map((o, i) =>
      (picked.length > 1 ? (i + 1) + '. ' : '') + '「' + o.label + '」' + (o.description ? ' —— ' + o.description : ''));
    const head = '老大对「' + String(question || '').slice(0, 80) + '」的选择是：\n' + lines.join('\n');
    if (a.kind === 'mixed' && String(a.text || '').trim()) {
      return head + '\n\n他同时还补充说：\n---\n' + String(a.text).trim() + '\n---\n\n' +
        '选项只是其中一部分，**以他的原话为准**（尤其注意「不要」「只在」「先别」这类限定）。按这个继续，不要再问一遍。';
    }
    return head + '\n\n' +
      '这是老大的**明确选择**，直接按它继续。不要再重复询问同一件事，也不要在回答里把它说成「你建议的」。';
  }
  /* custom */
  const txt = String(a.text || '').trim();
  return '老大没有选你给出的任何选项，而是自己写了一个回答。原话如下：\n---\n' + txt + '\n---\n\n' +
    '这是老大的**明确回答**，请按它继续。不要把它当成「让你自己决定」，' +
    '也不要只挑其中你认同的部分执行；如果原话和你的选项冲突，以原话为准。';
}

module.exports = {
  normalizeOptions, parseAnswer, formatQuestion, renderResult,
  MIN_OPTIONS, MAX_OPTIONS, MAX_QUESTION, MAX_LABEL, MAX_DESCRIPTION,
};
