/* ===========================================================================
 * 工具清单 —— 她会用的 8 件东西
 *
 * ## 这里的 description 不是注释，是 prompt
 *
 * 模型只能看到 `name` / `description` / `parameters`。它决定"什么时候该伸手"，
 * 全靠这三样。所以每个 description 都写清三件事：
 *   1. 什么情况下用它（正面例子，用老大会说的话）；
 *   2. 什么情况下**别**用它（反面例子，不然她一有工具就想用）；
 *   3. 失败了怎么办。
 *
 * ## 为什么 handler 永远不抛异常
 *
 * 业务失败（文件不存在、命令退出码非 0、搜不到）**不是程序出错**，是模型
 * 下一步决策的依据 —— 要原样回给它。真抛出去的只有"代码写错了"这一类。
 * 所以每个 handler 都返回 `{ok, text}`，loop.js 统一转成 tool 消息。
 *
 * ## 为什么审批回调缺失时默认拒绝
 *
 * fail closed。`ctx.approve` 没接上（比如某个自检路径忘了传）时，
 * 宁可这条命令跑不成，也不能因为它"没人管"就自动放行 —— 这是这套东西里
 * 唯一一个"漏掉就等于开了后门"的地方。
 * ========================================================================= */
'use strict';

const fs = require('fs');
const path = require('path');
const guard = require('./guard');
const exec = require('./exec');
const web = require('./web');

/* 老大的「工作文件夹」：**现在只用作相对路径的基准**（run_command 的 cwd 也用它）。
 * 2026-11 起读写不再夹在这个目录里 —— 全盘都能碰，见 guard.resolveInside。
 * 没设 → 退到用户目录当基准，不再回「还没选文件夹」把活推掉。 */
let WORKSPACE = null;
function setWorkspace(dir) {
  WORKSPACE = dir && fs.existsSync(dir) ? path.resolve(dir) : null;
  return WORKSPACE;
}
function getWorkspace() { return WORKSPACE; }

/* 结果里正文的上限，交给 loop 统一裁 */
const RESULT_MAX = 8000;

/* ---------------------------------------------------------------- 外部注入
 * 截图和看图都要靠外壳，这里只留接口：
 *   - 抓屏要用 Electron 的 desktopCapturer，它只在主进程里存在；
 *   - 看图要用 API key，而 key 是加密存的，只有 deepseek.js 那边解得开。
 * 所以这两样在 main.js 启动时注入进来（setShotBackend / setVisionBackend），
 * 没注入 = 老老实实回「这个外壳没接」，**不降级成别的东西**（比如假装看清了）。
 *
 * 和 setSearchBackend 同一套路：工具名、description、参数一个字都不变，
 * 底下换实现。模型那边看不出区别。
 * ------------------------------------------------------------------------- */
let SHOT = null;      // agent/shot.js 的 createShot() 返回的对象
let VISION = null;    // async ({ filePath, question }) => { ok, text }

function setShotBackend(shot) { SHOT = shot && typeof shot.capture === 'function' ? shot : null; }
function setVisionBackend(fn) { VISION = typeof fn === 'function' ? fn : null; }

/* ---------------------------------------------------------------- 长期记忆
 * 记忆体的实例在 main.js 里创建（要用 app.getPath('userData')，只有那儿知道），
 * 这里只留一个口子。没注入 = 老实回「这个外壳没接记忆」，
 * **绝不**降级成「我记住了」—— 说了记住却什么都没存，比说记不住坏得多：
 * 老大下次还指望她记得，结果她连自己说过这句话都不算数了。
 * ---------------------------------------------------------------------- */
let MEM = null;

/** @param {object|null} mem agent/memory.js 的 createMemory() 返回值；传 null 摘掉 */
function setMemoryBackend(mem) {
  MEM = mem && typeof mem.remember === 'function' ? mem : null;
  return !!MEM;
}

/* ------------------------------------------------------------------ 格式化 */
function formatExec(r, cmd) {
  const lines = [];
  const label = [cmd.program].concat(cmd.args || []).join(' ');

  if (r.spawnError) {
    const e = r.spawnError;
    if (/ENOENT/i.test(e)) {
      lines.push('找不到这个程序：' + cmd.program);
      lines.push('（可能名字写错了，或者它不在 PATH 里。想列目录用 dir，想跑代码用 node。）');
    } else {
      lines.push('启动失败：' + e);
    }
    return { ok: false, text: lines.join('\n') };
  }

  if (r.aborted) return { ok: false, text: '被老大叫停了（' + Math.round(r.ms / 1000) + ' 秒）' };
  if (r.timedOut) {
    return {
      ok: false,
      text: '这条命令跑了 ' + Math.round(r.ms / 1000) + ' 秒还没结束，我把它连着子进程一起杀掉了：' + label +
        '\n（如果是正常的慢活儿，下次可以多说一句大概要多久，或者换条更快的路。）',
    };
  }

  const out = (r.stdout || '').trim();
  const err = (r.stderr || '').trim();

  lines.push('$ ' + label + '   → 退出码 ' + (r.code === null ? '未知' : r.code) + '（' + Math.round(r.ms) + 'ms）');

  if (out) {
    lines.push('--- 输出 ---');
    lines.push(out);
    if (r.dropped && r.dropped.out) lines.push('（前面还丢了 ' + r.dropped.out + ' 字，只留了末尾）');
  }
  if (err) {
    lines.push('--- 错误输出 ---');
    lines.push(err);
    if (r.dropped && r.dropped.err) lines.push('（前面还丢了 ' + r.dropped.err + ' 字，只留了末尾）');
  }
  if (!out && !err) lines.push('（没有任何输出）');

  return { ok: r.code === 0, text: lines.join('\n') };
}

/* ------------------------------------------------------- 搜索后端可替换
 * web_search 的**实现**能被整个换掉，而名字和 description 一个字都不动。
 *
 * 为什么这么做：内置这条 description 写得最凶（"心里一冒出问号就先搜一次"），
 * 模型正是认着这句话决定伸手的。MCP 接上 my-websearch 之后，工具表里会多出
 * 一个描述平淡的 search —— 不管它的话，模型仍旧会走那条抓 bing HTML 的老路，
 * 换 MCP 就等于白换。所以这里把地基换掉，而不是去改两边的 description
 * （改描述会让提示缓存整段作废，代价比这大）。
 *
 * 没接后端（null）时，web_search 的行为和以前完全一致。
 */
let searchBackend = null;

/** @param {Function|null} fn  async ({query, limit}) => {ok, text}；传 null 摘掉 */
function setSearchBackend(fn) {
  searchBackend = typeof fn === 'function' ? fn : null;
  return !!searchBackend;
}

/* MCP 那边回的是 JSON（{outcome, engines, results[], directAnswer}）。
 * 转成 web_search 一向在用的人读格式，免得模型忽然面对另一种东西。
 * 转不动（不是 JSON / 没结果 / outcome 不是 ok）就返回 null，调用方回落 bing。 */
function formatSearchJson(q, raw) {
  let j;
  try { j = JSON.parse(String(raw)); } catch (e) { return null; }
  if (!j || typeof j !== 'object') return null;
  if (j.outcome && j.outcome !== 'ok') return null;

  const list = Array.isArray(j.results) ? j.results : [];
  if (!list.length) return null;

  const lines = list.map((h, i) => {
    const title = String((h && h.title) || '(无标题)');
    const url = String((h && h.url) || '');
    const snip = String((h && (h.description || h.snippet)) || '');
    const when = h && h.publishedAt ? '（' + h.publishedAt + '）' : '';
    return (i + 1) + '. ' + title + when + '\n   ' + url + (snip ? '\n   ' + snip : '');
  });

  const engines = Array.isArray(j.engines) && j.engines.length ? j.engines.join('/') : 'MCP';
  let text = '搜「' + q + '」的结果（来源：' + engines + '）：\n\n' + lines.join('\n\n');
  if (j.directAnswer) text += '\n\n直接答案：' + String(j.directAnswer).slice(0, 600);
  text += '\n\n（只是搜索摘要，不是全文。摘要里没有你要的数字 / 名字 / 结论时，下一步是换一个更窄的词再搜一次，或者 web_fetch 打开上面某一条看原文 —— 别在这儿说「我再翻两条看看」，工具没有翻页这个动作。）';
  return { ok: true, text: text, source: engines, count: list.length };
}

/* -------------------------------------------------------------------- 工具表 */
const TOOLS = [
  {
    name: 'web_search',
    description:
      '联网搜索。当老大问的是「现在/最近/实时」的事、你不确定的事实、或者需要找网址时用它。' +
      '比如「黄文轩是谁」「现在几号」「某某最近怎么了」「帮我查一下这个报错」。' +
      '**只要你心里冒出「这是谁 / 这是真的吗 / 现在怎样了」，就先搜一次再说 —— 不要直接答不知道，也不要先反问老大。**' +
      '搜完还是不够再反问；别把「先问清楚」当成默认动作。' +
      '只有纯闲聊才不用它。**「上一轮搜过」不等于查清了** —— 搜回来的摘要里没有你要的那个数字 / 名字 / 结论，就换个更窄的词再搜一次，或者 web_fetch 打开其中一条看原文；实在搜不到就照实说「搜出来的是别的」。**别嘴上说「我再翻两条看看」然后收工 —— 工具没有「翻两条」这个动作，那句话等于没做。**也别在没问题时为了显得勤快乱搜 —— 但「凭印象觉得知道」不算数，那正是最该搜的时候。' +
      '它返回的是**搜索摘要**，不是全文；要看某一条的内容，再用 web_fetch 打开那个网址。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词，像在搜索框里打的那样' },
        limit: { type: 'integer', description: '要几条结果，1~8，默认 5' },
      },
      required: ['query'],
    },
    risk: 'low',
    timeout_ms: 30000,
    handler: async (args) => {
      const q = String((args && args.query) || '').trim().slice(0, 200);
      const limit = Math.min(Math.max(Number(args && args.limit) || 5, 1), 8);

      /* 先走换上的后端（有的话）。它出任何问题 —— 进程没了、回了看不懂的东西 ——
         都只是**这一次**回落，不影响下面那条老路。 */
      if (searchBackend && q) {
        try {
          const r = await searchBackend({ query: q, limit: limit });
          if (r && r.ok) {
            const nice = formatSearchJson(q, r.text);
            if (nice) return nice;
          }
        } catch (e) { /* 往下走内置的 bing/ddg */ }
      }

      const r = await web.webSearch(args);
      return { ok: r.ok, text: r.text };
    },
  },

  {
    name: 'web_fetch',
    description:
      '打开一个具体网址，把网页正文读回来。老大给了链接、或者你已经从 web_search 拿到网址、' +
      '或者需要看某个接口/文档页面时用它。' +
      '只能读网页文字；图片、PDF 里的图、视频读不了。' +
      '如果返回「等太久」「解析不出来」，就如实告诉老大打不开，不要猜里面写了什么。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整网址，要带 http:// 或 https://' },
        max_chars: { type: 'integer', description: '最多读多少字，默认 8000' },
      },
      required: ['url'],
    },
    risk: 'low',
    timeout_ms: 25000,
    handler: async (args) => {
      const r = await web.webFetch(args);
      return { ok: r.ok, text: r.text };
    },
  },

  {
    name: 'run_command',
    description:
      '在老大这台 Windows 电脑上跑一条命令。看目录、看进程、看网络配置、跑 git、跑 node 脚本都用它。' +
      'program 只写程序名（dir / node / git / npm / where），参数一条一条放进 args，' +
      '**不要**写成 "dir /b | findstr x" 这种一整串 —— 这里不走 shell，管道和重定向都不支持，' +
      '需要两步就分两次调用。' +
      '有些命令会先弹窗问老大给不给跑，被拒了就是「老大不让」，不要换个写法再试一次。' +
      'powershell 只能用内置脚本（例如 powershell -File monitor-off.ps1 熄屏），' +
      '或者只读查询（Get-Process / Get-Service 这类）；-Command 里带 () $ {} 或 Invoke- 的一律会被拒。',
    parameters: {
      type: 'object',
      properties: {
        program: { type: 'string', description: '程序名，例如 dir、node、git、where、tasklist' },
        args: { type: 'array', items: { type: 'string' }, description: '参数，一条一个元素' },
        timeout_s: { type: 'integer', description: '最多等几秒，默认 20，最大 120' },
      },
      required: ['program'],
    },
    risk: 'medium',
    timeout_ms: 125000,
    handler: async (args, ctx) => {
      /* 剥掉成对包裹的引号：guard 的 META_RE 见到 `"` 就拒，而模型爱给含空格的
       * 路径自己套引号。剥在这里（而不是只在 guard 里判），是为了让 guard 判的、
       * exec 跑的**是同一份值** —— 只在 guard 里剥的话，exec 仍会收到带引号的那份，
       * quoteArg 再套一层就变成 ""我的 文件夹"" 了。 */
      const cmd = {
        program: String((args && args.program) || '').trim(),
        args: Array.isArray(args && args.args) ? args.args.map(String).map(guard.unwrapQuote) : [],
      };
      const verdict = guard.classify(cmd, { workspace: WORKSPACE, cwd: WORKSPACE || undefined });

      if (verdict.risk === 'blocked') {
        return { ok: false, text: '这条不行：' + verdict.why };
      }

      /* 不是只读的，就一定要先问老大。没接审批回调 = 没人能批准 = 不放行。 */
      if (verdict.risk !== 'low') {
        if (typeof ctx.approve !== 'function') {
          return { ok: false, text: '这条得老大点头才能跑，但现在没有可以问的人，所以没跑。' };
        }
        const yes = await ctx.approve({
          program: cmd.program, args: cmd.args, mode: verdict.mode,
          why: verdict.why, risk: verdict.risk,
        });
        if (!yes) return { ok: false, text: '老大没同意，这条没跑。' };
      } else if (typeof ctx.onNote === 'function') {
        /* 免问的命令要露一句给老大看（他不知道她悄悄跑了什么）。
         * 截断：node -e 的内联代码可以很长，状态条不该被一行代码铺满。 */
        const shown = [cmd.program].concat(cmd.args).join(' ');
        ctx.onNote('我看看：' + (shown.length > 48 ? shown.slice(0, 48) + '…' : shown));
      }

      const timeoutMs = Math.min(Math.max(Number(args && args.timeout_s) || 20, 1), 120) * 1000;
      const r = await exec.run({
        program: cmd.program, args: cmd.args, mode: verdict.mode,
        cwd: WORKSPACE || undefined,
        timeoutMs,
        signal: ctx.signal,
      });
      return formatExec(r, cmd);
    },
  },

  {
    name: 'read_file',
    description:
      '读老大电脑上的一个文本文件（任意盘、任意路径都行）。改文件之前先用它看一眼原文，不要凭印象改。' +
      '只能读文字文件（txt / md / js / json / csv 这类），二进制读不了。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径，绝对（D:\\a\\b.md）或相对（相对路径从工作文件夹算起，如 notes/todo.md）都行' },
      },
      required: ['path'],
    },
    risk: 'low',
    timeout_ms: 10000,
    handler: async (args) => {
      let abs;
      try { abs = guard.resolveInside(WORKSPACE, args && args.path); } catch (e) { return { ok: false, text: e.message }; }
      try {
        const st = fs.statSync(abs);
        if (st.isDirectory()) return { ok: false, text: '那是个文件夹，不是文件。想看里面有啥用 run_command 跑 dir。' };
        if (st.size > 512 * 1024) return { ok: false, text: '这个文件 ' + Math.round(st.size / 1024) + 'KB，太大了，我只能读 512KB 以内的。' };
        const t = fs.readFileSync(abs, 'utf8');
        const cut = t.length > RESULT_MAX;
        return {
          ok: true,
          text: '文件：' + args.path + '（' + t.length + ' 字）\n\n' + (cut ? t.slice(0, RESULT_MAX) : t) +
            (cut ? '\n\n（后面还有 ' + (t.length - RESULT_MAX) + ' 字没给）' : ''),
        };
      } catch (e) {
        if (e.code === 'ENOENT') return { ok: false, text: '没有这个文件：' + args.path };
        return { ok: false, text: '读不了：' + String(e.message || e) };
      }
    },
  },

  /* ---------------------------------------------------------------- 看目录
   * 她"看目录"的需求一直在，但工具表里从来没有这一件：提示词写着"看目录"，
   * 实际只能拿 read_file 猜路径（报错让她改用 run_command 跑 dir），
   * 而 run_command 要弹审批 —— 多挨一次点头，她就干脆回头问老大了。
   * 只读、不审批、只回名字和大小（不回内容），风险跟 read_file 同级。 */
  {
    name: 'list_dir',
    description:
      '看一个目录里有什么：文件和文件夹的名字、大小。**回的不是文件内容** —— 要看内容再用 read_file。' +
      '老大说「看看这个文件夹」「项目里都有什么」「桌面上都有些啥」，' +
      '或者你要读某个文件却不确定它叫什么、放在哪儿时，先用它看一眼，别拿路径一个个猜。' +
      '不传 path 就列工作文件夹。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要看哪个目录。绝对（D:/a/b）或相对（相对工作文件夹）都行，不传就是工作文件夹' },
        all: { type: 'boolean', description: '为 true 时把隐藏项（以 . 开头的）也列出来，默认不列' },
      },
      required: [],
    },
    risk: 'low',
    timeout_ms: 10000,
    handler: async (args) => {
      const want = String((args && args.path) || '').trim();
      let abs;
      try { abs = guard.resolveInside(WORKSPACE, want || '.'); } catch (e) { return { ok: false, text: e.message }; }
      let st;
      try { st = fs.statSync(abs); } catch (e) {
        if (e.code === 'ENOENT') return { ok: false, text: '没有这个目录：' + (want || abs) };
        return { ok: false, text: '看不了：' + String(e.message || e) };
      }
      if (!st.isDirectory()) return { ok: false, text: '那是个文件，不是目录。要看内容用 read_file：' + (want || abs) };
      let names;
      try { names = fs.readdirSync(abs); } catch (e) { return { ok: false, text: '打不开这个目录：' + String(e.message || e) }; }
      const showAll = !!(args && args.all);
      const dirs = [];
      const files = [];
      for (const n of names) {
        if (!showAll && n.charAt(0) === '.') continue;
        let s = null;
        try { s = fs.lstatSync(path.join(abs, n)); } catch (e) { /* 读不到属性就只给名字 */ }
        if (s && s.isDirectory()) dirs.push(n + '/');
        else files.push(n + (s ? '  ' + (s.size < 1024 ? s.size + 'B' : Math.round(s.size / 1024) + 'KB') : ''));
      }
      dirs.sort();
      files.sort();
      const MAX = 200;
      const total = dirs.length + files.length;
      if (!total) return { ok: true, text: '目录是空的：' + abs };
      const shown = dirs.concat(files).slice(0, MAX);
      return {
        ok: true,
        text: '目录：' + abs + '（共 ' + total + ' 项：' + dirs.length + ' 个文件夹、' + files.length + ' 个文件）\n\n' +
          shown.join('\n') +
          (total > MAX ? '\n\n（还有 ' + (total - MAX) + ' 项没列 —— 太多了，想细看哪部分就把路径指窄一点）' : ''),
      };
    },
  },

  {
    name: 'write_file',
    description:
      '在老大电脑上新建或覆盖一个文本文件（任意盘、任意路径都行，目录不存在会自动建）。' +
      '老大让你写、存、改东西时就该用它，别只在嘴上说要写；' +
      '覆盖一个已经存在的文件时会先弹窗问老大（新建不会问）—— 覆盖没有备份，盖错了只能靠版本控制找回。' +
      '要写很长的内容（几千字以上）时不要一口气写：先写前半段，再用 append:true 追加后半段，' +
      '否则整份内容会被输出长度掐断，写进去的是半截。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径，绝对（D:\\a\\b.html）或相对（相对路径从工作文件夹算起）都行' },
        content: { type: 'string', description: '要写进去的完整内容' },
        append: {
          type: 'boolean',
          description: '为 true 时把 content 追加到文件末尾，不是覆盖。写长文件就靠它：'
            + '第一次不带它写前半段，第二次带上它写后半段。文件必须已经存在',
        },
      },
      required: ['path', 'content'],
    },
    risk: 'medium',
    timeout_ms: 10000,
    handler: async (args, ctx) => {
      let abs;
      try { abs = guard.resolveInside(WORKSPACE, args && args.path); } catch (e) { return { ok: false, text: e.message }; }
      const content = String((args && args.content) === undefined ? '' : args.content);
      /* 追加是给「一次写不完的长文件」用的。单份内容被 max_tokens 掐断时，
       * 拼出来的 arguments 是残 JSON —— 那不是模型写错字，是输出额度不够。
       * 拆成两段写就不会撞这个墙。 */
      const append = !!(args && args.append);
      const exists = fs.existsSync(abs);
      if (append && !exists) {
        return { ok: false, text: '要追加的文件还不存在：' + args.path + '（第一次得先不带 append，把它新建出来）' };
      }
      /* 覆盖已有文件 → 先问老大（2026-12 改的规矩：只有「覆写」和「删除」值得弹窗，
       * 其余别烦他）。新建和追加都不问。
       * 这里**没有备份**：盖掉的内容只能靠版本控制找回。 */
      if (exists && !append) {
        if (typeof ctx.approve !== 'function') {
          return { ok: false, text: '这个文件已经在了，盖掉它得老大点头，但现在没有可以问的人，所以没动它。' };
        }
        const yes = await ctx.approve({
          program: 'write_file', args: [args.path], mode: 'file', risk: 'medium',
          display: String(args.path),
          why: '这个文件已经在了，这一步会把它的内容整份换掉',
        });
        if (!yes) return { ok: false, text: '老大没同意，这个文件没动。' };
      }
      try {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        if (append) {
          fs.appendFileSync(abs, content, 'utf8');
          return {
            ok: true,
            text: '已追加：' + args.path + '（+' + content.length + ' 字，现在共 ' + fs.statSync(abs).size + ' 字节）',
          };
        }
        fs.writeFileSync(abs, content, 'utf8');
        return { ok: true, text: (exists ? '已覆盖' : '已新建') + '：' + args.path + '（' + content.length + ' 字）' };
      } catch (e) {
        return { ok: false, text: '写不了：' + String(e.message || e) };
      }
    },
  },


  /* ------------------------------------------------------------ 精确改一处
   * 为什么非要有它：改一行也得走 write_file 整份重写时，她要么被输出长度掐断、
   * 要么把别处顺手改坏，覆盖老文件还要弹窗问老大 —— 于是"改个配置"经常退化成
   * "你能告诉我该改哪儿吗"。精确替换把这三件事一起解决掉。
   * 不弹窗：它动的是**已经指名的那一小段**，比整份覆盖安全得多（覆盖才问）。 */
  {
    name: 'edit_file',
    description:
      '把文件里的一小段原文换成另一段 —— 只动指定的那点，别处一个字都不碰。' +
      '改配置项、改一行代码、修错字就用它，**不要用 write_file 把整个文件重写一遍**。' +
      'old_string 必须跟文件里的原文**一字不差**（空格、缩进、标点都算），而且在文件里只能出现一次；' +
      '找不到、或者出现多次，都会失败 —— 那就多带几行上下文，让它唯一。' +
      '动手前先用 read_file 看一眼原文。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要改哪个文件' },
        old_string: { type: 'string', description: '要被换掉的原文：一字不差，且在文件里唯一' },
        new_string: { type: 'string', description: '换成什么。空字符串 = 把这段删掉' },
        replace_all: { type: 'boolean', description: '为 true 时把所有出现的地方都换掉（默认要求唯一，更安全）' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    risk: 'medium',
    timeout_ms: 10000,
    handler: async (args) => {
      let abs;
      try { abs = guard.resolveInside(WORKSPACE, args && args.path); } catch (e) { return { ok: false, text: e.message }; }
      const oldS = String((args && args.old_string) === undefined ? '' : args.old_string);
      const newS = String((args && args.new_string) === undefined ? '' : args.new_string);
      if (!oldS) return { ok: false, text: 'old_string 不能是空的 —— 得把要换掉的那段原文写出来。' };
      if (oldS === newS) return { ok: false, text: 'old_string 和 new_string 一模一样，这等于没改。' };
      let t;
      try {
        const st = fs.statSync(abs);
        if (st.isDirectory()) return { ok: false, text: '那是个目录，不是文件。' };
        if (st.size > 512 * 1024) return { ok: false, text: '这个文件 ' + Math.round(st.size / 1024) + 'KB，太大了，改不动（只处理 512KB 以内的）。' };
        t = fs.readFileSync(abs, 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT') return { ok: false, text: '没有这个文件：' + args.path + '（要新建一个就用 write_file）' };
        return { ok: false, text: '读不了：' + String(e.message || e) };
      }
      const all = !!(args && args.replace_all);
      const hit = t.split(oldS).length - 1;
      if (!hit) {
        return { ok: false, text: '文件里找不到这段原文 —— 差一个字都算找不到（空格、缩进、换行也算）。先用 read_file 看一眼真正的那几行，照抄再来。' };
      }
      if (hit > 1 && !all) {
        return { ok: false, text: '这段原文在文件里出现了 ' + hit + ' 次，我不敢猜要改哪一处。多带几行上下文让它唯一，或者传 replace_all:true 全都换。' };
      }
      let out;
      if (all) {
        out = t.split(oldS).join(newS);
      } else {
        const i = t.indexOf(oldS);
        out = t.slice(0, i) + newS + t.slice(i + oldS.length);
      }
      try { fs.writeFileSync(abs, out, 'utf8'); } catch (e) { return { ok: false, text: '写不回去：' + String(e.message || e) }; }
      return {
        ok: true,
        text: '已改：' + args.path + '（替换 ' + (all ? hit : 1) + ' 处，' + t.length + ' → ' + out.length + ' 字，别处没动）',
      };
    },
  },

  /* ------------------------------------------------------------ 截屏 / 看图
   * 这两个工具的 description 里有一句必须留着：
   * 「图会发到 DeepSeek 那边识别」。它是这条链路的**事实**，不是免责声明 ——
   * 老大问「这图你看到了吗」的时候，她得能说清图去哪了。
   * ---------------------------------------------------------------------- */
  {
    name: 'screenshot',
    description:
      '截一张老大现在这块屏幕的图，并且（可选）顺便认一下。' +
      '他说「看看我屏幕」「你看一下这个界面」「我这儿报错了你瞧瞧」「屏幕上这行写的什么」时就用它 —— ' +
      '别让他自己复制粘贴或描述给你。' +
      '**带上 question 就是「截完直接看」**，一步拿到内容；不带就只截不认，返回一个本地路径，' +
      '接着要看得再调 look_at_image。' +
      '截图不弹窗、不用问老大同不同意，存一份在本地并且会告诉你路径。' +
      '多块屏时用 display 指定第几块。' +
      '**只有真的拿到了像素才说看到了什么**；截失败（锁屏、权限）就如实说没截到，不要凭空描述屏幕。',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '想从这张截图里知道什么。给了就直接看图回答；不给就只截不看' },
        display: { type: 'integer', description: '第几块屏，从 1 起，默认 1（主屏）' },
      },
    },
    risk: 'low',
    timeout_ms: 90000,
    handler: async (args) => {
      if (!SHOT) return { ok: false, text: '这个外壳没接截图能力，截不了。' };
      const r = await SHOT.capture({ display: args && args.display });
      if (!r || !r.ok) return { ok: false, text: (r && r.text) || '截屏失败了。' };

      const where = '存到：' + r.path + '（本地只留最近 8 张，旧的自动删）';
      const q = String((args && args.question) || '').trim();
      if (!q) {
        return { ok: true, text: r.text + '，' + where + '\n要看内容就接着调 look_at_image，path 用这个。' };
      }
      if (!VISION) {
        return { ok: true, text: r.text + '，' + where + '\n（外壳没接看图，所以只截到、没识别）' };
      }
      const v = await VISION({ filePath: r.path, question: q });
      if (!v || !v.ok) {
        return { ok: false, text: r.text + '，' + where + '\n但看图那步没成：' + ((v && v.text) || '原因不明') };
      }
      return { ok: true, text: r.text + '，' + where + '\n图里看到的：\n' + v.text };
    },
  },

  {
    name: 'look_at_image',
    description:
      '看一张本地图片，把里面的东西读出来：文字照原文念、界面说清是什么、图表说清在表达什么、照片说清有什么。' +
      '老大给了图片路径，或者问「这张图里是什么」「这截图写了啥」「帮我认一下这个报错截图」时用它。' +
      '只认图片（png / jpg / jpeg / gif / webp）；别的文件（txt、pdf、html）用 read_file。' +
      '刚截的屏，路径就在 screenshot 的返回里。' +
      '**图片会被发到 DeepSeek 那边做识别**（不是本地 OCR），所以图里有什么它就看见什么。' +
      '认不出来就说认不出来，别照着文件名猜内容。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '图片路径，绝对路径或相对工作文件夹都行' },
        question: { type: 'string', description: '想问这张图什么；不给就默认「把值得注意的都读出来」' },
      },
      required: ['path'],
    },
    risk: 'low',
    timeout_ms: 90000,
    handler: async (args) => {
      if (!VISION) return { ok: false, text: '这个外壳没接看图能力。' };
      const raw = String((args && args.path) || '').trim();
      if (!raw) return { ok: false, text: '得给一个图片路径。' };
      let abs = raw;
      if (!path.isAbsolute(abs)) {
        if (!WORKSPACE) {
          return { ok: false, text: '「' + raw + '」是相对路径，但现在没有工作文件夹当基准。给个完整路径吧。' };
        }
        abs = path.resolve(WORKSPACE, raw);
      }
      const r = await VISION({ filePath: abs, question: String((args && args.question) || '').trim() });
      if (!r || !r.ok) return { ok: false, text: (r && r.text) || '看图失败。' };
      return { ok: true, text: '（' + path.basename(abs) + '）\n' + r.text };
    },
  },

  /* ------------------------------------------------------------ 长期记忆
   * 这条工具的 description 是**收着写的**：别的工具怕她不用，这条怕她乱用。
   * pins 只有 12 个位置，乱记十几次就把老大真正交代的事挤掉了 ——
   * 那比没有这个功能更糟：她以为自己记得，其实早被自己的废话顶掉了。
   * 所以反面清单列得比正面还长。
   * -------------------------------------------------------------------- */
  {
    name: 'remember',
    description:
      '把一件事写进你的长期记忆。写进去就跨重启一直记得，不会被后面的对话压缩冲掉。' +
      '**只有这几种情况该用它**：老大明说「记住」「以后都用 XX」「别忘了」；' +
      '他说的是一个长期有效的偏好（怎么称呼他、说话习惯、他忌讳什么、喜欢什么）' +
      '或者一个以后还要用到的稳定事实（项目用什么包管理器、某台机器怎么连、常用路径在哪）。' +
      '**这些别记**：这次要做的事、临时的中间结果、你自己的猜测和情绪、' +
      '当天的安排、闲聊里随口提到的东西、能现查的（时间、股价、报错怎么修）。' +
      '只有 12 个位置，记满了会挤掉最旧的 —— 乱记等于把真正重要的话顶掉。' +
      '一次一条，写成一句**能独立看懂**的话（不要「这个」「上面那件事」这种指代），100 字以内。' +
      '同一句话重复记不会多占位置。' +
      '看返回值办事：成功了就自然说一句「记下了」，不用把写的内容念一遍；' +
      '返回失败就如实说没记住 —— **绝对不要**在失败的时候说「我记住了」。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要记住的那句话：一句、能独立看懂、100 字以内' },
      },
      required: ['text'],
    },
    risk: 'low',
    timeout_ms: 10000,
    handler: async (args) => {
      if (!MEM) return { ok: false, text: '这个外壳没接长期记忆，我记不下来（说了记住也是假的）。' };
      const t = String((args && args.text) || '').trim();
      if (!t) return { ok: false, text: '得给一句具体的话，不能是空的。' };

      let r;
      try {
        r = MEM.remember(t);
      } catch (e) {
        return { ok: false, text: '写记忆的时候出错了：' + String((e && e.message) || e) };
      }
      if (!r || !r.ok) return { ok: false, text: '没写进磁盘，这句没记住。别跟老大说记住了。' };

      return {
        ok: true,
        text: (r.dup ? '这句之前就记着，时间刷新成刚才：' : '记下了（已写进磁盘，重启也还在）：')
          + '「' + r.text + '」\n'
          + '现在一共记着 ' + r.count + ' 条他亲口交代的事，下次开口就能看到。',
      };
    },
  }];

/* ---------------------------------------------------------------- 动态工具
 * MCP 来的工具不在上面这张表里 —— 它们属于**别的进程**，启动之后才知道
 * 有哪些、叫什么。所以在 TOOLS 之外挂一份 DYNAMIC，读的时候两者合一。
 *
 * 为什么不直接 push 进 TOOLS：
 *   TOOLS 是写死的常量表，byName 的查找和发给 API 的顺序都依赖它内容稳定。
 *   把外部进程来的东西混进去，重连一次就可能多出一份重复项，
 *   而重复的工具名会让上游直接 400。
 * ------------------------------------------------------------------------- */
let DYNAMIC = [];

/**
 * 用 MCP 拉到的那批工具替换动态表。传空数组 = 一个都不挂。
 * @returns {number} 实际挂上去几个
 */
function registerDynamic(list) {
  DYNAMIC = Array.isArray(list) ? list.filter((t) => t && t.name && typeof t.handler === 'function') : [];
  return DYNAMIC.length;
}

/** 内置 + 动态。顺序固定：内置在前、动态在后 —— 顺序变了，提示缓存就整段作废 */
function allTools() {
  return DYNAMIC.length ? TOOLS.concat(DYNAMIC) : TOOLS;
}

/* 发给 API 的形状：**只留模型该看见的**。handler / risk / timeout 留在本地。 */
function toApiTools(list) {
  const src = list || allTools();
  return src.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

function byName(name) {
  return allTools().find((t) => t.name === name) || null;
}

/* 执行一个 tool_call 的 arguments 字符串。解析失败**不抛**，当业务失败回给模型 ——
 * 它下次就知道要把 JSON 写对，而不是整轮崩掉。 */
async function call(name, rawArgs, ctx) {
  const tool = byName(name);
  if (!tool) return { ok: false, text: '没有这个工具：' + name };
  let args = {};
  if (rawArgs && String(rawArgs).trim()) {
    try {
      args = JSON.parse(rawArgs);
    } catch (e) {
      return { ok: false, text: '参数不是合法 JSON（' + String(e.message || e).slice(0, 80) + '），检查一下再发一次' };
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, text: '参数得是一个对象' };
  }
  try {
    const r = await tool.handler(args, ctx || {});
    return { ok: !!(r && r.ok), text: String((r && r.text) || '') };
  } catch (e) {
    return { ok: false, text: '工具内部出错：' + String((e && e.message) || e) };
  }
}

module.exports = {
  TOOLS, toApiTools, byName, call, setWorkspace, getWorkspace, RESULT_MAX,
  setShotBackend, setVisionBackend, setMemoryBackend,
  registerDynamic, allTools, setSearchBackend,
};
