/* ===========================================================================
 * 工具循环 —— 她那一次「想 → 伸手 → 看到结果 → 再说」的全过程
 *
 * ## 一轮对话长什么样
 *
 *   老大：帮我看看桌面上有什么
 *     → 模型调用 dir                （tool_calls，正文通常是空的）
 *     → 我们跑 dir，把输出塞回去     （role:'tool'）
 *     → 模型拿到输出，说「桌面上有…」 （没有 tool_calls 了 → 收工）
 *
 * ## 收口（wrap-up）：默认不限步，额度用尽就降级成「一次不带工具的调用」
 *
 * 唯一的**正常**终止路径是 4.5 那个「她不再请求工具」—— 那是她自己判断说完了。
 * 除此之外只可能被两件事打断：调用方显式传的 `maxSteps`、以及整轮的时间预算。
 * 两件事都**不硬掐**，而是把「下一步」降级成一次**收口轮**：
 *
 *   - 不带工具：`tools: null`（整支摘掉，不是留个空壳，见下面 ③）；
 *   - 在请求尾巴上追加一句 `WRAP_UP_MESSAGE`，明确告诉她「这一轮不能再调工具，
 *     用手上已有的结果给结论：先结论、后依据，缺什么就说什么，不要编」。
 *
 * ⚠️ 为什么必须「说给她听」，而不是只把工具摘掉：只摘工具她是不知道的 ——
 *    她会以为工具坏了、或者按老习惯再要一个早就没有的工具，这一轮就白烧了。
 *    参考实现在 D:\company\ai-agent\server\src\services\chatService.ts（约 1865-1931
 *    行那段注释），它的四条边界我们照抄：
 *
 *   ① 只在「额度用尽而她还想要工具」时发生，**最多一次**：
 *      正常答完的轮次在 4.5 就 break 了，压根到不了收口轮；
 *   ② 收口轮**不执行工具、也不回传结果**：照旧执行等于把额度限制绕过去了；
 *   ③ 收口轮**照常算一步**（`steps` 含它，所以可能比 `maxSteps` 大 1），
 *      也照常走完整条链路（流式、记账、界面上照样出字）；
 *   ④ 收口轮**给出了正文就是一次成功**：`capped` 只用来记账，不是错误，
 *      外面照常把那句话进历史、照常显示。
 *
 * ⚠️ `WRAP_UP_MESSAGE` **只加在本次请求的数组副本上，绝不 push 进 `convo`**：
 *    它是「这一次调用的临时指令」，不是对话历史的一部分。混进去的话，她会把
 *    「额度用完了」当成老大说过的话，下一次提问就带着一段来历不明的历史。
 *
 * ⚠️ 摘工具那一下必须**整支替换**成 `null`。参考实现踩过的坑是写成
 *    `{...req, tools: undefined}` —— `tools` 这个键会带着 `undefined` 一起留在
 *    对象上，下游只要有人写 `'tools' in req` 就会认为「这一轮有工具」。
 *    我们这条链路实测是通的：`tools: null` → main.js 的 ask 里
 *    `Array.isArray(null) === false` → deepseek.js 里 `toolsIn = null` →
 *    请求体里**根本没有 tools 这个键**。
 *
 * ## 两道时间闸：软截止负责收口，硬闸负责保命
 *
 *   SOFT_DEADLINE (70s)  到点后**下一步直接变收口轮**。已经拿到的工具结果都躺在
 *                        `convo` 里，足够她给个结论 —— 绝大多数「跑太久」落在这一档，
 *                        老大看到的是一句正常的话，而不是一片空白。
 *   TURN_TIMEOUT  (90s)  真的掐断（AbortController）。能到这一档说明连收口都来不及，
 *                        此时至少要把她已经流出来的半句话交出去（`lastText`），
 *                        不能让她凭空消失。
 *
 * ## ⚠️ 历史污染：这一条会让下一轮直接 400
 *
 * 带 `tool_calls` 的消息和 `role:'tool'` 的消息，**只活在本次 turn 的
 * `convo` 里**。turn 一结束，外面只拿走最终文本存进 history。
 * 如果把整个 convo 存进 history，下一轮再发出去，DeepSeek 会因为
 * 「工具消息夹在历史中间/找不到对应的 tool_call_id」整段拒绝。
 *
 * 同理，**每一个出现在 `tool_calls` 里的 id，都必须在同一个 convo 里有一条
 * `role:'tool'` 呼应**。所以中途被叫停时，没跑到的那些也要补一条「没执行」——
 * 这一条对应参考实现的 `backfillUnansweredToolCalls`。今天这些 convo 不会被发出去，
 * 但少补一条就是给以后留一颗 400 的雷。
 *
 * ## ⚠️ 为什么不用 AbortSignal.any
 *
 * `AbortSignal.any` 是 Node 20.3 才有的，而 Electron 28 带的是 Node 18.18。
 * 用了它的代码在老大的机器上会直接 `undefined is not a function`。
 * 所以下面手写了一个 `mergeSignals`。
 *
 * ## 为什么每次只跑一个工具
 *
 * 模型一次可以返回好几个 tool_call。串行执行，跟动作队列（useQueue）一个道理：
 * 两条命令并发会抢同一份状态（同一个缓存目录、同一个端口），出问题还查不出来。
 * 代价是慢一点，值得。
 * ========================================================================= */
'use strict';

const tools = require('./tools');

const MAX_STEPS = Infinity;       // 一步 = 一次模型调用。默认不限步：靠她自己不再要工具来收口
const TURN_TIMEOUT = 90_000;      // 硬闸：到点真的掐断（保命用，不是收口手段）
const WRAPUP_RESERVE = 20_000;    // 留给收口轮的时间：不截这一步，让它有机会把话说完
const SOFT_DEADLINE = TURN_TIMEOUT - WRAPUP_RESERVE;  // 软截止：到点后下一步变成收口轮
const MAX_CALLS_PER_STEP = 4;     // 一步里最多接几个工具调用
const TOOL_TEXT_MAX = tools.RESULT_MAX;

/**
 * 收口轮那句提示。
 *
 * 加在**请求体的尾巴上**（最后一条 user 消息），不改 system prompt：
 * system 在头部，动它就是整段前缀缓存作废；加在尾巴上只作废尾巴那一点。
 *
 * 文案要点（每一条都对应一种真实的翻车）：
 *   - 「不能再调工具」：不说的话她会继续要工具，而这一轮确实没有；
 *   - 「先结论、后依据」：她的人设平时是短句聊天，收口时要的是答案，不是情绪；
 *   - 「缺什么就说什么」：不写这句，模型会用似是而非的话把空白填上（编造）；
 *   - 「一两句话」：她那套提示词里有字数限制，这里不能要求她长篇大论。
 *
 * ⚠️ 开头那句「系统提示，不是老大说的」很重要：它会以 `role:'user'` 发出去，
 *    而她的世界只有「老大」和「自己」，不点明来源她会当成老大在跟她说话。
 */
const WRAP_UP_MESSAGE = {
  role: 'user',
  content:
    '（这是系统提示，不是老大说的）这一轮的额度已经用完了，**接下来不能再调用任何工具**。' +
    '请直接用你手上已有的工具结果回答老大刚才的问题：先说结论，再讲关键依据。' +
    '确实还缺信息的，就说清楚缺的是什么、得换个法子查，不要编。一两句话，别长篇。',
};

/**
 * 「光说不动」时推她一次的那句提示。
 *
 * 真实翻车：老大让她在某个目录里做个页面，她回一句「我来实现」—— 却没有发出任何
 * `tool_calls`。旧逻辑在 4.5 把「没要工具 + 有正文」当成「她自己说完了」，于是一句
 * 承诺被当成成功交出去：界面上她答应了，磁盘上一个字节都没动。
 *
 * 判据不猜语义，只看硬证据：**正文短**，且带「我来 / 马上 / 这就」这类将来时动词，
 * 或者「我搜一下 / 我看看 / 我查查」这类检索意图。
 *
 * 原来还要求「整轮 `toolLog` 为空」（一个工具都没执行过）。2026-11 去掉了：
 * 她要搜的东西，往往是在**看过屏幕、读过文件之后**才说的 —— 「前面截过图」
 * 不等于「她答应的那次搜索做了」。用前一步做没做过事来豁免这一句，正好把
 * 最常见的翻车场景放过去。
 *
 * ⚠️ 和 `WRAP_UP_MESSAGE` 同一条纪律：**只加在请求副本上，不 push 进 `convo`**，
 *    所以它不会留在历史里，也不会污染下一次真实对话。
 *
 * ⚠️ 文案必须是**条件式**的（「该动手就动手，不该就忽略」）：纯闲聊里
 *    「我来帮你记一下」这种话也会命中判据，命令式会让她凭空乱调工具。
 */
const NUDGE_MESSAGE = {
  role: 'user',
  content:
    '（这是系统提示，不是老大说的）你上一条只是在说要做什么，并没有真的调用任何工具，' +
    '这一轮也就没有产生任何实际改动。' +
    '如果这件事现在就该动手（搜资料用 web_search、读某个网页用 web_fetch、' +
    '看屏幕用 screenshot、写文件改代码跑命令都有对应的工具），请立刻发出那个工具调用，' +
    '不要再用一句话表示「我来」。' +
    '**「我搜一下」「我看看」「我查查」尤其不算动作** —— 那是说了一句，不是搜过一次。' +
    '如果你那句话本来不是在承诺动手（比如只是回答问题，或者还得先问清楚要什么），' +
    '就忽略这条提示，按你的判断继续。',
};

/** 「只表态、没动手」的意图词。故意的宽：宁可多推一次，也不要再交一句空承诺 */
const PROMISE_RE =
  /(我来|我这就|我马上|现在就|立刻|马上开始|这就开始|开始实现|动手做|我帮你|稍等|这就去|我现在去)/;

/**
 * 「说要去查，但压根没去查」的意图词。
 *
 * 真实翻车：老大让她查个东西，她回一句「我搜一下」—— 这一轮一个工具都没要，
 * 于是被 4.5 当成「她自己说完了」交出去。界面上她答应了，`web_search` 一次都没调；
 * 下一轮她又说「我看看」，看起来就是「说要搜、没搜、又说」，一句一句空转。
 *
 * 上面那条 PROMISE_RE 只认「我来 / 我这就 / 稍等」这类**动手**承诺，
 * 而搜索场景里最常说的恰是「我搜一下」「我查查」「我看看」—— 一个都不在表里，
 * 所以这个 bug 能一直活着。
 *
 * 前置必须带「我 / 让我 / 等我 / 咱」：光一个「看看」在「你看看这样行不行」里
 * 是**请求老大动手**，不是她的承诺，不能推她。
 */
const SEARCH_RE =
  /(?:我|让我|等我|咱)[^。！？\n]{0,8}?(?:去搜|去查|上网搜|上网查|搜一下|搜一搜|搜搜|搜下|查一下|查查|查下|找一下|找找|看一下|看看|瞅瞅|瞄一眼|翻一下|再翻|翻翻|翻两|翻几|翻页)/;

/**
 * 这句话是不是「只表态」。
 *
 * 长度上限：动手承诺 200 字、检索承诺 60 字。真正的实质回答（尤其带代码/步骤的）
 * 都长，一句承诺都很短。超过上限还判成空承诺的话，推她一次也只是多说一句，
 * 代价可接受 —— 所以这里不用更聪明的判据，聪明的判据反而更容易漏。
 */
function looksLikePromiseOnly(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (t.includes('```')) return false;
  /* 动手承诺：原来的判据，上限 200 字 */
  if (t.length <= 200 && PROMISE_RE.test(t)) return true;
  /* 检索承诺：短得多才认 —— 超过 60 字基本是在讲内容，不是在表态 */
  if (t.length <= 60 && SEARCH_RE.test(t)) return true;
  return false;
}

/**
 * 「已经做完了」的完成态声明。
 *
 * 上面两条正则只认**将来时**（我这就写 / 我搜一下），防不住这一类：
 * 老大让她写个文件，她一个 tool_calls 都没发，回一句「写好了，存在 notes/a.md」。
 * looksLikePromiseOnly 判 false → 4.5 当成「她自己说完了」交出去 → 界面上
 * 她答应了、磁盘上一个字节都没有。老大打开文件是空的，只能以为工具坏了。
 *
 * 实测（2026-02，用假的 ask 驱动 runTurn）：这一条以前确实一路放行。
 */
const CLAIM_DONE_RE =
  /(已经?(给你)?(写好|写完|创建|新建|建好|保存|存好|存到|改好|修改好|改完|生成|做好|跑完|执行完|搜完|查完|下载好|整理好|弄好)|(写好|写完|建好|创建好|保存好|存好|改好|改完|做好|搞定|弄好|画好)了|已(经)?保存|已(经)?创建|已(经)?写入|已(经)?新建|文件(已经)?(在|放在)|保存到|存到|放到)/;

/**
 * 老大这一句是不是在让她动手。
 *
 * 只用来给上面那条加个门：纯闲聊（「今天好累」「我记住了」）不命中，
 * 免得每次夸她一句都被推一轮、白烧一次调用。
 */
const ACTION_ASK_RE =
  /(写|建|创建|新建|保存|存到|存成|改|修改|删|移除|跑|运行|执行|搜|查|下载|生成|做|画|整理|重命名|复制|移动|截图|看看)/;

/**
 * 她是不是在**没动过手**的情况下声称做完了。
 *
 * 三个条件缺一不可：
 *   ① 这一轮一个工具都没有执行过（toolLog 为空）—— 真跑过的轮次不归这条管；
 *   ② 正文里有完成态声明；
 *   ③ 老大最后一句确实是在让她动手。
 *
 * @param {string} text     她这一轮的正文
 * @param {Array}  history  这一轮开始前的历史（role/content）
 */
function claimsDoneWithoutDoing(text, history) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (t.includes('```')) return false;
  if (!CLAIM_DONE_RE.test(t)) return false;
  const h = Array.isArray(history) ? history : [];
  for (let i = h.length - 1; i >= 0; i -= 1) {
    const m = h[i];
    if (m && m.role === 'user' && typeof m.content === 'string') return ACTION_ASK_RE.test(m.content);
  }
  return false;
}


/* 手写的信号合并（见文件头：Node 18 没有 AbortSignal.any） */
function mergeSignals(signals) {
  const ctrl = new AbortController();
  const handlers = [];
  for (const s of signals) {
    if (!s) continue;
    if (s.aborted) { ctrl.abort(s.reason); return { signal: ctrl.signal, cleanup: () => {} }; }
    const h = () => ctrl.abort(s.reason);
    try { s.addEventListener('abort', h, { once: true }); handlers.push([s, h]); } catch (e) { /* 不是信号 */ }
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      for (const [s, h] of handlers) {
        try { s.removeEventListener('abort', h); } catch (e) { /* 忽略 */ }
      }
    },
  };
}

function clip(s) {
  const t = String(s || '');
  return t.length > TOOL_TEXT_MAX ? t.slice(0, TOOL_TEXT_MAX) + '\n…（后面还有 ' + (t.length - TOOL_TEXT_MAX) + ' 字没给）' : t;
}

/* 模型偶尔不给 id。没有 id 就没法把结果对上号，这里兜一个。 */
function ensureCallId(call, step, i) {
  const c = call || {};
  return {
    id: c.id || ('call_' + step + '_' + i),
    type: 'function',
    function: { name: (c.function && c.function.name) || '', arguments: (c.function && c.function.arguments) || '{}' },
  };
}

/**
 * 跑一轮完整的对话（可能含多次工具调用）。
 *
 * @param {object} o
 * @param {(req:{messages:Array,tools:Array|null,signal:AbortSignal})=>Promise<{text:string,toolCalls:Array,aborted?:boolean,error?:any}>} o.ask
 *        调一次模型。故意做成参数：单测里塞个假的就能跑全链路，不花钱、不联网。
 * @param {string} o.system        拼好的 system prompt
 * @param {Array}  o.history       历史（role/content），**不会被改动**
 * @param {Function} o.approve     审批回调 (req)=>Promise<boolean>，缺失时工具侧按拒绝处理
 * @param {Function} [o.onEvent]   过程事件：step / tool:start / tool:done / tool:note
 * @param {AbortSignal} [o.signal] 老大按了停
 * @param {number} [o.maxSteps]    不传 = 不限步（Infinity）。只有自检探针会传。
 * @param {number} [o.timeoutMs]   整轮的时间预算，不传 = TURN_TIMEOUT（90s）。
 *                                 主动搭话会压到几十秒以内 —— 那是没人看着的时候在跑。
 * @param {string[]} [o.toolAllow] 工具白名单（按名字）。不传 = 全部（行为跟以前一致）。
 *                                 主动搭话只给搜索：**没人看着的时候**，能动手的选项每多一个
 *                                 就多一份风险，见 main.js 的 PROACTIVE_TOOLS。
 * @returns {Promise<{text:string, steps:number, aborted:boolean, capped:boolean,
 *                    wrapUp:boolean, exhausted:boolean, toolLog:Array, error:any}>}
 *          `capped`    = 这次收口是因为额度（步数/时间）用尽，而不是她自己说完了
 *          `wrapUp`    = 真进过收口轮
 *          `exhausted` = 连收口轮都没给出正文（真·没话说，外面会拿到兜底文案）
 */
async function runTurn(o) {
  const opts = o || {};
  const ask = opts.ask;
  if (typeof ask !== 'function') throw new Error('runTurn 少给了 ask');
  const maxSteps = Number(opts.maxSteps) || MAX_STEPS;

  /* 时间预算允许调用方收紧。默认那套（90s 硬闸、20s 收口预留）对「她自己找话说」
   * 这种场景完全没意义：她在后台跑，老大不会盯着看，等 90 秒只会让一句话在半小时后
   * 突然冒出来。
   *
   * ⚠ 收口预留必须**跟着按比例缩**。硬套 20 秒的话，预算给 12 秒时软截止会算成
   *    「开始之前 8 秒」—— 第一步就直接是收口轮，工具一个都跑不了，而且没有任何报错。 */
  const budgetMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : TURN_TIMEOUT;
  const wrapReserve = Math.min(WRAPUP_RESERVE, Math.max(3000, Math.round(budgetMs * 0.25)));

  /* 工具白名单。两道闸：发出去的时候只发这几样（apiTools），执行的时候再核一遍
   * （下面的 allowSet）—— 理由见执行那段。 */
  const allowList = Array.isArray(opts.toolAllow) ? opts.toolAllow.filter(Boolean) : null;
  const allowSet = allowList ? new Set(allowList) : null;

  const emit = (kind, payload) => {
    if (typeof opts.onEvent !== 'function') return;
    try { opts.onEvent(kind, payload); } catch (e) { /* 界面出错不能连累对话 */ }
  };

  /**
   * 步数上限 → 收口轮的轮次。
   *
   * 默认 `maxSteps === Infinity`：`Infinity + 1` 仍是 `Infinity`，循环条件永远成立，
   * 于是**根本不存在收口轮**（`iteration > Infinity` 永远是 false），唯一的正常出口
   * 就是 4.5 那个「她不再请求工具」。这一步是有意的：用 Infinity 表示「没有上限」，
   * 就不需要额外分支，也没有「null 被转成 0」那类坑。
   */
  const maxToolRounds = maxSteps;
  const wrapUpIteration = maxToolRounds + 1;

  const startedAt = Date.now();
  const softDeadlineAt = startedAt + (budgetMs - wrapReserve);

  /* 整轮的自我约束：不只靠外面的超时，turn 自己也有一根表 */
  const turnCtrl = new AbortController();
  const timer = setTimeout(() => turnCtrl.abort(new Error('TURN_TIMEOUT')), budgetMs);
  const merged = mergeSignals([opts.signal, turnCtrl.signal]);
  const apiTools = allowSet
    ? tools.toApiTools(tools.allTools().filter((t) => allowSet.has(t.name)))
    : tools.toApiTools();

  const convo = [{ role: 'system', content: String(opts.system || '') }]
    .concat(Array.isArray(opts.history) ? opts.history : []);

  const toolLog = [];
  const ctx = {
    approve: opts.approve,
    signal: merged.signal,
    onNote: (t) => emit('tool:note', { text: t }),
  };

  let iteration = 0;
  let timeUp = false;            // 软截止到了：下一步不再给工具
  let sawWrapUp = false;         // 真进过收口轮（状态判定要用）
  let wrapUpIgnored = 0;         // 收口轮里她又要了几个工具（没执行）
  let lastText = '';             // 她最近一次真的说出过的话 —— 撞硬闸时唯一能交出去的东西
  let wrapUpSaid = '';           // **收口轮自己**说出的正文：末端判据只认它，见下面 5
  let pendingNudge = false;      // 下一轮要不要带上那句「你现在就动手」的提示
  let pendingNudgeMsg = null;    // 推她的具体那句话（不填就走 NUDGE_MESSAGE）
  let nudged = false;            // 推过了就不再推（只推一次，避免反复烧调用）
  let truncatedRetried = false;  // 被 max_tokens 截断后重给的那次机会用掉了没（同样只给一次）

  try {
    /* ReAct 主循环：默认不设轮数上限，跑到她不再请求工具为止 */
    while (iteration < wrapUpIteration) {
      iteration += 1;

      /**
       * ① 取消检查。
       *
       * 这是循环里**允许**读 `signal.aborted` 的位置（另一个是调 provider 时）——
       * 它恰好落在「调用 provider 之前」。
       *
       * ⚠️ 不要把它挪到循环**尾部**：那时她可能已经答完了，只是信号同时到了，
       *    于是一次**成功**的运行会被记成取消。
       */
      if (opts.signal && opts.signal.aborted) {
        return { text: lastText, steps: iteration - 1, aborted: true, capped: false, wrapUp: sawWrapUp, exhausted: false, toolLog, error: null };
      }

      /**
       * ② 软截止。
       *
       * 到点**不掐当前这一步**（掐掉等于把已经花掉的调用白扔），而是让**下一步**
       * 变成收口轮：已经拿到的工具结果都在 `convo` 里，足够她给个结论。
       * 只在这一步本来还有工具的情况下才提示，否则（已经是收口轮）那句话是噪音。
       */
      if (!timeUp && Date.now() >= softDeadlineAt) {
        timeUp = true;
        if (iteration <= maxToolRounds) {
          emit('tool:note', { text: '时间快到了，下一步不再给她工具，让她用手上的结果收口' });
        }
      }

      /**
       * 本轮是不是**收口轮**。循环体里所有与它有关的分支都以这一个布尔量为准 ——
       * 散成多处判断的话，以后加一个分支漏掉其中一处，现象是「收口轮突然又带上了
       * 工具」，而这不会有任何报错。
       */
      const isWrapUp = iteration > maxToolRounds || timeUp;
      if (isWrapUp) sawWrapUp = true;

      emit('step', { step: iteration, wrapUp: isWrapUp });

      /**
       * ③ 收口轮摘工具 + 追加提示。
       *
       * `convo.concat(...)` 是**新数组**，那句提示不会进 `convo`（见文件头那条纪律）。
       * 非收口轮也走 `slice()` 交出去，免得 ask 万一就地改了数组。
       */
      let messages = isWrapUp ? convo.concat([WRAP_UP_MESSAGE]) : convo.slice();
      /* 「光说不动」的推动提示：只在这一次请求的副本里，带上就清掉，绝不进 convo */
      if (pendingNudge) {
        pendingNudge = false;
        messages = messages.concat([pendingNudgeMsg || NUDGE_MESSAGE]);
        pendingNudgeMsg = null;
      }
      const r = await ask({
        messages,
        tools: isWrapUp ? null : apiTools,   // 整支摘掉，理由见文件头 ③
        signal: merged.signal,
      }) || {};

      /* 她流出来的话先记下 —— 后面任何一条异常出口都靠它兜底 */
      if (r.text) lastText = String(r.text);
      /*
       * 收口轮自己的正文单独记一份。
       *
       * ⚠️ 末端判据**只认它**，不认 `lastText`：工具轮里她常说过场话（"我看看"、
       *    "我查查"），把那种话当成结论交出去，界面上就会显示一句毫无信息量的
       *    口头禅，而真正该说的是「这事儿没办完」。参考实现那边判的也是
       *    「收口轮的正文」，不是整场的正文。
       */
      if (isWrapUp) wrapUpSaid = String(r.text || '');

      /**
       * ④ 出错 / 被掐。
       *
       * ⚠️ `text: lastText` 而不是空串：撞硬闸时她已经流出来的半句话在界面上
       *    早就显示了（main.js 的 onDelta 是边流边推的），这里再返回空，
       *    就等于「界面上刚说完，转头又被藏掉」。参考实现那边是同一个判据 ——
       *    **看正文，不看状态**。
       */
      if (r.error) {
        return { text: lastText, steps: iteration, aborted: !!r.aborted, capped: sawWrapUp, wrapUp: sawWrapUp, exhausted: false, toolLog, error: r.error };
      }
      if (r.aborted) {
        return { text: lastText, steps: iteration, aborted: true, capped: sawWrapUp, wrapUp: sawWrapUp, exhausted: false, toolLog, error: null };
      }

      let calls = Array.isArray(r.toolCalls) ? r.toolCalls.filter(Boolean) : [];
      /* id 要在「截断分支」之前兜好 —— 那条路也要往 convo 里塞 assistant + tool 消息，
         少一个 tool_call_id 上游直接 400。原来这句在下面 MAX_CALLS_PER_STEP 之后，
         这里提前到这里，下面那句就删了。 */
      /* （ensureCallId 已上移到 4.4 之前，这里不再重复） */

      /**
       * ---------- 4.4 这一轮的输出被 max_tokens 掐断了 ----------
       *
       * deepseek.js 把 finish_reason === 'length' 变成 `truncated` 传下来。
       * 带 tool_calls 时，被掐掉的正好是 arguments 的尾巴 —— 拿去执行只会得到
       * 「参数不是合法 JSON」，模型看不到真相，只会以为是自己写错了，于是重试、
       * 又被掐断，最后学会说「这个文件会被截断」然后摆烂。
       *
       * 所以这里**不执行**这些残缺调用，直接把它讲清楚，并给一次改成分片写的机会。
       * 只给一次（truncatedRetried），额度是防止它无限「我再试一次」。
       */
      if (r.truncated && calls.length) {
        emit('tool:note', { text: '上一轮输出被长度上限截断了，参数残缺，没有执行' });
        convo.push({ role: 'assistant', content: r.text ? String(r.text) : null, tool_calls: calls });
        const why = '上一轮输出被长度限制截断了：这次工具调用的参数是**残缺的**（JSON 都没收全），'
          + '所以没有执行，也没有改动任何文件。'
          + '如果是要写很长的文件，用 write_file 先写前半段，再用 append:true 追加后半段，'
          + '每次内容控制在三千字以内。别原样重发同一份超长内容。';
        for (const c of calls) {
          toolLog.push({ step: iteration, name: c.function && c.function.name, ok: false, text: '（截断，未执行）' });
          convo.push({ role: 'tool', tool_call_id: c.id, content: why });
        }
        if (!truncatedRetried) {
          truncatedRetried = true;
          continue;      // 给她一次改成分片写的机会
        }
        return { text: lastText, steps: iteration, aborted: false, capped: sawWrapUp, wrapUp: sawWrapUp, exhausted: false, toolLog, error: null };
      }

      /* ---------- 4.5 她不再请求工具 = 她自己判断说完了，收工 ---------- */
      if (!calls.length) {
        const said = String(r.text || '');
        /**
         * ⚠️ 一个字都没吐、也不要工具 —— 绝不能就这么返回空串。
         *
         * 这不是假想：思考吃掉整个输出额度时，一次 HTTP 200 的调用可以是**全空的**
         * （参考实现专门为它留了一条状态判定，注释原话是「收口轮本身成功却一个字都
         *  没吐出来是真实会发生的」）。返回空串的后果是老大等了 90 秒、气泡里什么都
         * 没有 —— 比给一句兜底的话糟糕得多。
         *
         * break 出去走末端兜底（那里会给一句「你再说细点」并标 exhausted）。
         */
        if (!said.trim()) break;
        /**
         * ⚠️ 只说要动手、却没真的动手 —— 不能当成成功交出去。
         *
         * 判据见 `looksLikePromiseOnly` 的注释：短句 + 将来时动词（或检索意图）。
         * 推她一次（最多一次），让她要么真的调用工具，要么把那句话变成实质回答。
         * 推不动也不要紧：下一轮再走到这里时 `nudged` 已经是 true，会照原样返回。
         */
        if (!isWrapUp && !nudged && looksLikePromiseOnly(said)) {
          nudged = true;
          pendingNudge = true;
          emit('tool:note', { text: '她只说了要做、没真的动手，推她一次' });
          continue;
        }
        /**
         * ⚠️ 「声称做完了、其实一个工具都没调」——和上面那条是一对，判据正好相反：
         *    上面防将来时，这条防**完成态**。以前只有前者，于是她说「写好了」
         *    就一路放行，老大打开文件是空的。
         *
         * 推一次的成本是**多一次模型调用**（闲聊判据已经拦过一道），
         * 换的是「她不会谎报干完了」，这个交换划算。
         */
        if (!isWrapUp && !nudged && toolLog.length === 0 && claimsDoneWithoutDoing(said, opts.history)) {
          nudged = true;
          pendingNudge = true;
          pendingNudgeMsg = {
            role: 'user',
            content:
              '（这是系统提示，不是老大说的）你说这件事已经做完了，但这一轮你**一个工具都没有调用**，'
              + '所以磁盘上、屏幕上什么都没有发生 —— 老大去看会是空的。\n'
              + '如果真的还没做，现在就把该调的工具调了（写文件是 write_file，跑命令是 run_command，'
              + '搜是 web_search，看屏幕是 screenshot）。\n'
              + '如果你刚才那句话只是口语（「懂了」「记住了」这种，并不涉及真的改动），'
              + '就忽略这条提示，把话说清楚即可，不要为了应付我去乱调工具。',
          };
          emit('tool:note', { text: '她说已经做完了，但这一轮一个工具都没跑过，让她核实或真的动手' });
          continue;
        }

        return { text: said, steps: iteration, aborted: false, capped: sawWrapUp, wrapUp: isWrapUp, exhausted: false, toolLog, error: null };
      }

      /**
       * ---------- 4.6 收口轮到此为止 ----------
       *
       * 走到这里只有一种可能：她在一个**明确告诉她没有工具**的轮次里又请求了工具。
       * 这些调用**不执行、不回传，也不 push 进 convo** —— 照旧执行等于把额度限制
       * 绕过去；push 进去则会留下一条永远等不到结果的 tool_calls。
       *
       * 然后 break 出去，走循环之后那段兜底。
       */
      if (isWrapUp) {
        wrapUpIgnored = calls.length;
        emit('tool:note', {
          text: '收口轮里她又要了 ' + calls.length + ' 个工具，这一轮按设计没给她工具，没有执行',
        });
        break;
      }

      if (calls.length > MAX_CALLS_PER_STEP) {
        emit('tool:note', { text: '一次给了 ' + calls.length + ' 个调用，只接前 ' + MAX_CALLS_PER_STEP + ' 个' });
        calls = calls.slice(0, MAX_CALLS_PER_STEP);
      }
      /* （ensureCallId 已上移到 4.4 之前，这里不再重复） */

      /* 她"边说要边做"时 content 也有内容；为 null 是合法的（OpenAI 规范） */
      convo.push({ role: 'assistant', content: r.text ? String(r.text) : null, tool_calls: calls });

      const doneIds = new Set();
      let stoppedMidway = false;
      for (const call of calls) {
        if (merged.signal.aborted) { stoppedMidway = true; break; }
        const name = call.function.name;
        emit('tool:start', { id: call.id, name, args: call.function.arguments });

        /* 白名单在**执行侧**再拦一道。模型看不见白名单外的工具，正常不会要；
         * 但撞上 max_tokens 截断、或者收口轮那句「用手上已有的结果」之后，它偶尔
         * 仍会硬要一个（run_command 这类）。这一层不能省 —— 主动搭话是老大不在看着
         * 的时候在跑，放行一次就等于让程序在他不知情时动他的电脑。 */
        const out = (allowSet && !allowSet.has(name))
          ? { ok: false, text: '这一轮没给你「' + name + '」这个工具，能用的只有：' + allowList.join(' / ') }
          : await tools.call(name, call.function.arguments, ctx);
        const content = clip(out.text || '(没有输出)');

        toolLog.push({ step: iteration, name, ok: out.ok, text: content });
        emit('tool:done', { id: call.id, name, ok: out.ok, text: content });
        convo.push({ role: 'tool', tool_call_id: call.id, content });
        doneIds.add(call.id);
      }

      /**
       * ⑤ 工具跑到一半被叫停。
       *
       * ⚠️ 补缺口这件事**不能省**：`convo` 里已经有一条带 N 个 tool_calls 的
       *    assistant 消息，但只跟了 M < N 条 `role:'tool'`。只要这个 convo 被发出去，
       *    上游就会因为「有 tool_call 没有呼应」整段 400 —— 而且它只会说 id 对不上，
       *    不会告诉你是哪一步少补的。（对应参考实现的 `backfillUnansweredToolCalls`。）
       *
       * 补完再 return：今天这些 convo 不会流出 turn 之外，但少这一步就是给以后留雷。
       */
      if (stoppedMidway) {
        for (const call of calls) {
          if (doneIds.has(call.id)) continue;
          convo.push({ role: 'tool', tool_call_id: call.id, content: '（这一轮被叫停了，没执行）' });
        }
        return { text: lastText, steps: iteration, aborted: true, capped: sawWrapUp, wrapUp: sawWrapUp, exhausted: false, toolLog, error: null };
      }

      /**
       * 「额度已经跑满」的告知，放在**循环体末尾**。
       *
       * 只有完整跑完这一步、且这一步正好是最后一个工具轮时才会到这里 ——
       * 中途 break（答完了、失败、取消、收口轮里又要工具）都不会顺路执行它。
       * 下一轮就是不带工具的收口轮，老大这时候看到一句交代，才不会以为卡死了。
       *
       * 状态判定不放在这里：收口轮的出口都会先 break，写在循环体末尾永远到不了。
       */
      if (maxToolRounds !== Infinity && iteration === maxToolRounds) {
        emit('tool:note', { text: '步数额度用完了，下一步不带工具，让她用手上的结果收口' });
      }
    }

    /* ---------- 5. 循环走完（或收口轮 break 出来）之后的唯一状态判定 ---------- */
    /**
     * 到这里的三种可能，全都意味着「她还没给出结论」：
     *   ① 收口轮里她还在要工具 → break 出来的；
     *   ② 软截止到点后收口轮也没说正文；
     *   ③ 显式 `maxSteps` 用尽 + 收口轮同样没给正文。
     *
     * ⚠️ 这里**不再补一次 ask**：收口轮就是那一次补充调用，它已经在循环里跑过了。
     *    旧代码在循环外再补一次，等于「额度用尽后还能再要一次模型」，跟收口轮重复。
     *
     * 兜底文案沿用旧的那句 —— 老大宁可看到她撒娇问一句，也不愿意看到一片空白。
     */
    emit('tool:note', {
      text: wrapUpIgnored
        ? '收口轮她还是想要工具，没给出结论'
        : (timeUp ? '时间到点了，她没给出结论' : '步数用完了，她没给出结论'),
    });

    const said = wrapUpSaid.trim();
    return {
      text: said || '这事儿绕了好几圈还没办完，老大你再给我说细点？',
      steps: iteration,
      aborted: false,
      capped: true,
      wrapUp: true,
      exhausted: !said,
      toolLog,
      error: null,
    };
  } finally {
    clearTimeout(timer);
    merged.cleanup();
  }
}

module.exports = {
  runTurn, mergeSignals, ensureCallId,
  MAX_STEPS, TURN_TIMEOUT, SOFT_DEADLINE, WRAPUP_RESERVE, WRAP_UP_MESSAGE, TOOL_TEXT_MAX,
  NUDGE_MESSAGE, looksLikePromiseOnly, claimsDoneWithoutDoing, CLAIM_DONE_RE,
};
