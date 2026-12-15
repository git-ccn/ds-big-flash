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
const fsp = fs.promises;
const path = require('path');
const guard = require('./guard');
const exec = require('./exec');
const web = require('./web');
const askAnswer = require('./ask-answer');
const documentLib = require('./document');

/* 老大的「工作文件夹」：**现在只用作相对路径的基准**（run_command 的 cwd 也用它）。
 * 2026-11 起读写不再夹在这个目录里 —— 全盘都能碰，见 guard.resolveInside。
 * 没设 → 退到用户目录当基准，不再回「还没选文件夹」把活推掉。 */
let WORKSPACE = null;
function setWorkspace(dir) {
  WORKSPACE = dir && fs.existsSync(dir) ? path.resolve(dir) : null;
  return WORKSPACE;
}
function getWorkspace() { return WORKSPACE; }

/* 项目规矩文件：跟 Claude Code 的 CLAUDE.md 一个意思，但**只读工作文件夹根目录**
 * 的那一份，最多 4000 字 —— 每轮都拼进 system，读太多会把提示词撑爆。
 * 没有这个文件时返回空串，老提示词一个字都不变。 */
const RULES_FILES = ['AGENTS.md', 'CLAUDE.md', '.agent.md'];
const RULES_MAX = 4000;

function projectRules(workspace) {
  const ws = workspace || WORKSPACE;
  if (!ws) return '';
  for (const name of RULES_FILES) {
    let abs;
    try { abs = guard.resolveInside(ws, name); } catch (e) { continue; }
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > 512 * 1024) continue;
      const t = fs.readFileSync(abs, 'utf8').trim();
      if (!t) continue;
      const cut = t.length > RULES_MAX;
      return '\n\n【这个项目的规矩 · 来自工作文件夹里的 ' + name + '】\n'
        + (cut ? t.slice(0, RULES_MAX) : t)
        + (cut ? '\n（后面还有 ' + (t.length - RULES_MAX) + ' 字没给，需要就自己 read_file）' : '');
    } catch (e) { /* 读不到就试下一个名字 */ }
  }
  return '';
}

/* 结果里正文的上限，交给 loop 统一裁 */
const RESULT_MAX = 8000;

/* run_command 最长等多久。默认 20 秒不变；装依赖 / 跑测试 / 构建这类
 * 正常的慢活原来被 120 秒卡死，装个包就超时，她只能回「这条命令没跑完」。
 * 上限放到 5 分钟，仍然有超时和「停」按钮兜底。 */
const MAX_CMD_TIMEOUT_S = 300;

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
/* 打开浏览器也要靠外壳：Electron 的 shell.openExternal 只在主进程里有。
 * 用专用工具而不是 run_command 拼 `start` / `explorer`，因为：
 *   · start 是 cmd 内置命令，shell:false 下没有 exe 可 spawn；
 *   · URL 里的 & / % 会被 shellwrap 的元字符闸挡掉；
 *   · 交给 cmd / powershell 去“打开”等于给了一个任意程序启动器。
 * 这里只接受 http/https，打开动作本身由操作系统完成。 */
let OPEN_URL = null;  // async (url) => void

/* ---- 电脑操作（鼠标 / 键盘 / 窗口 / 控件）----
 * 默认关闭。打开之后模型才**看得见** computer 这个工具（toApiTools 会过滤），
 * 也才允许执行。开关在右键菜单里，老大自己按。 */
let COMPUTER = null;      // async (req, {signal}) => { ok, text, raw }
let SCREEN_INFO = null;   // () => [{index,bounds,workArea,scaleFactor,size,primary}]
let COMPUTER_ON = false;

/* 能力网关（agent/capabilities/gateway.js）：长尾能力走这里，MCP 工具**不进 tools 数组** */
let CAPABILITY = null;
function setCapabilityGateway(g) {
  CAPABILITY = g && typeof g.find === 'function' && typeof g.call === 'function' ? g : null;
  return !!CAPABILITY;
}

/* 上一张截图。click_image 用它把「截图里的像素坐标」换算成屏幕坐标 ——
 * 模型只需要在图上找位置，不用自己算缩放和屏幕原点（它算这个经常错）。
 * 只记元信息，不记图本身。 */
let LAST_SHOT = null;
function rememberShot(r) {
  if (!r || !r.ok || !r.width || !r.height) return;
  LAST_SHOT = {
    path: r.path || '',
    width: Number(r.width) || 0,
    height: Number(r.height) || 0,
    display: Number(r.display) || 1,
  };
}

function setShotBackend(shot) { SHOT = shot && typeof shot.capture === 'function' ? shot : null; }
function setVisionBackend(fn) { VISION = typeof fn === 'function' ? fn : null; }
function setOpenUrlBackend(fn) { OPEN_URL = typeof fn === 'function' ? fn : null; return !!OPEN_URL; }
/* PDF 文字层要主进程的 BrowserWindow；document.js 只留口子。 */
function setDocumentPdfBackend(fn) { return documentLib.setPdfTextBackend(fn); }
function setComputerBackend(fn) { COMPUTER = typeof fn === 'function' ? fn : null; return !!COMPUTER; }
function setScreenInfoBackend(fn) { SCREEN_INFO = typeof fn === 'function' ? fn : null; return !!SCREEN_INFO; }
function setComputerUseEnabled(on) { COMPUTER_ON = !!on; return COMPUTER_ON; }
function isComputerUseEnabled() { return COMPUTER_ON; }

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

/* ---------------------------------------------------------- 找文件 / 搜内容
 * Claude Code 最常用的两件事是 Glob（按名字找文件）和 Grep（按内容搜）。
 * 之前她只能拿 run_command 跑 findstr，而且 findstr 不在 cmd 内置白名单里，
 * 每条都要弹审批 —— 于是「这个函数在哪儿用过」这种活她干脆不干，
 * 回头把问题推给老大。这两件工具都是**纯 Node 只读**，跟 read_file 同级：
 * 不审批、不碰 shell、结果里带行号。
 *
 * ⚠️ 遍历必须自己跳过 DENY_UNDER（AppData / .ssh / .gnupg …）：
 *    resolveInside 只检查起点，一旦走进用户目录就会把整棵 AppData 读出来。
 *    所以下面按**每一段目录名**挡，而不是只挡根。
 * ------------------------------------------------------------------------- */

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', '.idea', '.vscode',
  '__pycache__', '.venv', 'venv', '.cache', '.next', '.nuxt', '.turbo',
]);
const SCAN_MAX_FILES = 100000;      // 一次最多看多少个文件（够把中型仓库的源码树走一遍）
const SCAN_MAX_MS = 30000;          // 一次最多扫多久（兜底，防超大目录把主进程拖死）
/* 搜内容**不按文件大小跳过**：小文件整读、大文件走 scanFileLines 流式逐行读，
 * 所以 1MB 以上的日志 / 打包产物 / 大 JSON 一样能搜到。 */
const MAX_INMEM_SCAN = 1024 * 1024;   // 1MB 以内整读（快），超过走流式（不占内存）
/* 明确不可能含文本的扩展名：直接不打开。这不是「缩小搜索范围」，是省掉无谓的解码
 * —— 图片 / 音视频 / 压缩包 / 字体 / 可执行文件里本来就没有可读文本。跳过了几个会如实报出来。 */
const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif', '.tif', '.tiff',
  '.mp3', '.mp4', '.wav', '.ogg', '.flac', '.m4a', '.aac', '.webm', '.mov', '.avi', '.mkv',
  '.zip', '.gz', '.7z', '.rar', '.xz', '.bz2', '.tar', '.tgz',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.exe', '.dll', '.so', '.dylib', '.node', '.wasm', '.class', '.jar', '.pyc',
  '.db', '.sqlite', '.sqlite3', '.moc3', '.mtn', '.psd', '.sketch', '.lnk',
]);
const READ_MAX_BYTES = 4 * 1024 * 1024; // read_file 带 offset/limit 时单文件上限

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 极简 glob → 正则。支持 * / ** / ? / {a,b}，路径一律用 / 比。
 *
 * 只写 `*.js`（不带斜杠）时按**任意层级**匹配（等价于 `**\/*.js`）——
 * 老大的说法是「找一下所有 js 文件」，不是「只看当前目录」。
 * 写了斜杠就按相对路径精确匹配，`src/*.js` 不会串到 `src/a/b.js`。
 */
function globToRegExp(glob) {
  let g = String(glob || '').trim().replace(/\\/g, '/');
  if (!g) return /$^/;
  if (g.indexOf('/') < 0) g = '**/' + g;
  let out = '';
  for (let i = 0; i < g.length; i += 1) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        while (g[i + 1] === '*') i += 1;
        if (g[i + 1] === '/') { i += 1; out += '(?:[^/]+/)*'; }
        else out += '.*';
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '{') {
      const j = g.indexOf('}', i + 1);
      if (j > i) {
        out += '(?:' + g.slice(i + 1, j).split(',').map(escapeRe).join('|') + ')';
        i = j;
      } else {
        out += '\\{';
      }
    } else {
      out += escapeRe(c);
    }
  }
  return new RegExp('^' + out + '$', 'i');
}

function deniedName(name) {
  return guard.DENY_UNDER.has(String(name || '').toLowerCase());
}

/**
 * 从 root 往下走，收文件。跳过 node_modules / .git 这类依赖和版本库目录，
 * 默认也跳过隐藏项（all:true 才看）。遇到 DENY_UNDER 的目录**永远**跳过。
 * 有上限（文件数 + 时间），返回 truncated 让调用方如实告诉模型「没扫完」。
 */
async function walkFiles(root, opts) {
  const o = opts || {};
  const all = !!o.all;
  const maxFiles = Math.min(Math.max(Number(o.maxFiles) || SCAN_MAX_FILES, 1), 200000);
  const deadline = Date.now() + (Number(o.timeoutMs) || SCAN_MAX_MS);
  const files = [];
  let truncated = false;
  const stack = [{ dir: root, rel: '' }];

  while (stack.length) {
    if (Date.now() > deadline) { truncated = true; break; }
    const cur = stack.pop();
    let entries;
    try { entries = await fsp.readdir(cur.dir, { withFileTypes: true }); } catch (e) { continue; }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));

    for (const ent of entries) {
      const name = String(ent.name);
      if (deniedName(name)) continue;
      if (!all && name.charAt(0) === '.') continue;
      if (ent.isSymbolicLink()) continue;          // 防环
      const abs = path.join(cur.dir, name);
      const rel = cur.rel ? cur.rel + '/' + name : name;

      if (ent.isDirectory()) {
        if (!all && SKIP_DIRS.has(name.toLowerCase())) continue;
        stack.push({ dir: abs, rel });
      } else if (ent.isFile()) {
        if (files.length >= maxFiles) { truncated = true; break; }
        files.push({ abs, rel });
      }
    }
    if (truncated) break;
  }
  return { files, truncated, scanned: files.length };
}

function clipLine(s, max) {
  const t = String(s == null ? '' : s).replace(/\s+$/, '');
  return t.length > max ? t.slice(0, max) + '…' : t;
}

/**
 * 扫描一段「行序列」的核心循环 —— 整读和流式共用同一套命中/上下文逻辑，
 * 免得两条路径的行为对不上。
 *
 * @param {Iterable<string>|AsyncIterable<string>} src 行来源
 * @param {RegExp} re       要匹配的正则
 * @param {number} ctx      每处命中前后各带几行（0 = 只留命中行本身）
 * @param {number} budget   这次最多收几处命中
 * @param {number} deadline Date.now() 口径的截止时间，到点就停
 * @returns {Promise<{hits:Array, binary:boolean, error:boolean}>}
 */
async function scanLines(src, re, ctx, budget, deadline) {
  const out = { hits: [], binary: false, error: false };
  if (!(budget > 0)) return out;
  const pre = [];        // 最近 ctx 行（给命中行当上文）
  let pending = [];      // 已经命中、但后文还没补够 ctx 行的
  let n = 0;
  try {
    for await (const line of src) {
      n += 1;
      /* 前 50 行里出现 NUL 就当二进制（和 read_file 同一个判据） */
      if (n <= 50 && line.indexOf('\u0000') >= 0) { out.binary = true; break; }
      if ((n & 1023) === 0 && Date.now() > deadline) break;   // 每 1024 行看一次表，别每行都读时钟
      /* 当前行先补给它前面那些命中的「后文」 */
      if (ctx > 0 && pending.length) {
        for (const h of pending) if (h.post.length < ctx) h.post.push({ n, text: line });
        pending = pending.filter((h) => h.post.length < ctx);
      }
      if (out.hits.length >= budget && pending.length === 0) break;
      if (re.test(line)) {
        const h = { line: n, text: line, pre: pre.slice(), post: [] };
        out.hits.push(h);
        if (ctx > 0) pending.push(h);
      }
      if (ctx > 0) { pre.push({ n, text: line }); if (pre.length > ctx) pre.shift(); }
    }
  } catch (e) {
    out.error = out.hits.length === 0;   // 读到一半出错：已经搜到的留着，别整份丢
  }
  return out;
}

/**
 * 超大文件走流式逐行读，不把整个文件读进内存 —— 所以「按内容搜」不用设文件大小上限。
 */
async function scanFileLines(abs, re, ctx, budget, deadline) {
  const out = { hits: [], binary: false, error: false };
  if (!(budget > 0)) return out;
  const readline = require('readline');
  let stream;
  try { stream = fs.createReadStream(abs); } catch (e) { out.error = true; return out; }
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity, terminal: false });
  try {
    const r = await scanLines(rl, re, ctx, budget, deadline);
    out.hits = r.hits;
    out.binary = !!r.binary;
    out.error = r.error;
  } finally {
    try { rl.close(); } catch (e) { /* 忽略 */ }
    try { stream.destroy(); } catch (e) { /* 忽略 */ }
  }
  return out;
}

/**
 * 搜一个文件：1MB 以内整读（快），超过就流式（内存稳）。
 * 两条路都不设「文件太大就不搜」的闸门。
 */
async function scanAnyFile(abs, re, ctx, budget, deadline) {
  const out = { hits: [], binary: false, error: false };
  if (!(budget > 0)) return out;
  let s;
  try { s = await fsp.stat(abs); } catch (e) { out.error = true; return out; }
  if (s.size > MAX_INMEM_SCAN) return scanFileLines(abs, re, ctx, budget, deadline);
  let text;
  try { text = await fsp.readFile(abs, 'utf8'); } catch (e) { out.error = true; return out; }
  if (text.indexOf('\u0000') >= 0) { out.binary = true; return out; }
  const r = await scanLines(text.split(/\r?\n/), re, ctx, budget, deadline);
  out.hits = r.hits;
  out.error = r.error;
  return out;
}

/**
 * 打开一个网址。只放行 http/https —— file: / javascript: / cmd: 这类协议
 * 要么会读本机文件、要么能在浏览器里执行脚本，不该由一个「打开网页」的动作带进来。
 * @returns {Promise<{ok:boolean,text:string}>}
 */
async function openUrlInBrowser(raw) {
  if (!OPEN_URL) return { ok: false, text: '这个外壳没接「打开浏览器」的能力，打不开。' };
  const rawU = String(raw == null ? '' : raw).trim();
  if (!rawU) return { ok: false, text: '得给一个网址，比如 https://example.com。' };
  if (rawU.length > 2000) return { ok: false, text: '网址太长了（超过 2000 字），不打开。' };

  let u = rawU;
  /* 模型常给裸域名（example.com）—— 补一个 https:// 比让它失败再重试划算 */
  if (!/^https?:\/\//i.test(u)) {
    if (/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:[/:?#].*)?$/i.test(u)) u = 'https://' + u;
    else return { ok: false, text: '只接受 http:// 或 https:// 的网址（收到：' + rawU.slice(0, 120) + '）。' };
  }

  let parsed;
  try { parsed = new URL(u); } catch (e) {
    return { ok: false, text: '网址不合法：' + rawU.slice(0, 120) + '。检查一下有没有拼错。' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, text: '只接受 http:// 或 https://，不打开 ' + parsed.protocol + ' 协议。' };
  }

  try {
    await OPEN_URL(parsed.href);
  } catch (e) {
    return { ok: false, text: '浏览器没打开：' + String((e && e.message) || e) };
  }
  return { ok: true, text: '已经在默认浏览器里打开：' + parsed.href };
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
      '在老大这台 Windows 电脑上跑一条命令。看目录、看进程、看网络配置、跑 git、跑测试、跑 node 脚本都用它。' +
      '**打开网页 / 在浏览器里打开链接用 open_url**（不是 run_command）；打开文件夹可以用 explorer 路径。' +
      '常用只读命令（findstr / find / tree / more / fc / ping / nslookup / netstat / tracert / set）免问；curl / wget 会问一次。' +
      'program 只写程序名（dir / node / git / npm / where），参数一条一条放进 args，' +
      '**不要**写成 "dir /b | findstr x" 这种一整串 —— 这里不走 shell，管道和重定向都不支持，' +
      '需要两步就分两次调用；找文件/找内容优先用 find_files / search_files，别用 findstr 拼。' +
      '**专用文件工具都读不了时**，先用它探一下本机有什么：`where pdftotext`、`python --version`、`where soffice`、`where pandoc`；' +
      '有就调用，没有再用 find_capability 找能力，不要直接说做不到。' +
      '**要在某个项目目录里跑就用 cwd 指定**（例：npm test 在 D:\\proj 下跑就传 cwd:"D:\\proj"），不用先 cd。' +
      '**要删东西也用它**（`rd /s /q 路径`，或 `powershell -Command Remove-Item 路径 -Recurse -Force`）：任何盘都能删，' +
      '会先在气泡里问老大一句，他回「给」就动手 —— 别自己先下结论说「这个我删不了 / 你自己右键删」。' +
      '有些命令会先弹窗问老大给不给跑，被拒了就是「老大不让」，不要换个写法再试一次。' +
      '装依赖 / 跑测试这类慢活可以把 timeout_s 放到 300 秒。' +
      'powershell 只能用内置脚本（例如 powershell -File monitor-off.ps1 熄屏），' +
      '或者只读查询（Get-Process / Get-Service 这类）；-Command 里带 () $ {} 或 Invoke- 的一律会被拒。',
    parameters: {
      type: 'object',
      properties: {
        program: { type: 'string', description: '程序名，例如 dir、node、git、where、tasklist' },
        args: { type: 'array', items: { type: 'string' }, description: '参数，一条一个元素' },
        cwd: { type: 'string', description: '在哪个目录里跑（绝对路径，或相对工作文件夹）。不传 = 工作文件夹' },
        timeout_s: { type: 'integer', description: '最多等几秒，默认 20，最大 300' },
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

      /* 在哪个目录跑：不传 = 工作文件夹（保持原行为）。
       * 传了就必须是**已经存在的目录**，并且过一遍 DENY_UNDER ——
       * cwd 会决定相对路径落在哪儿，不能让它把命令带进 AppData。 */
      let cwd = WORKSPACE || undefined;
      const wantCwd = String((args && args.cwd) || '').trim();
      if (wantCwd) {
        let abs;
        try { abs = guard.resolveInside(WORKSPACE, wantCwd); } catch (e) { return { ok: false, text: e.message }; }
        let st;
        try { st = fs.statSync(abs); } catch (e) {
          return { ok: false, text: e.code === 'ENOENT' ? '没有这个目录：' + wantCwd : '看不了这个目录：' + String(e.message || e) };
        }
        if (!st.isDirectory()) return { ok: false, text: 'cwd 得是目录，不是文件：' + wantCwd };
        cwd = abs;
      }

      /* 打开网页：`start https://…` / `start "" "https://…"` / `explorer https://…`
       * 直接走 shell.openExternal。这样既不受 shellwrap 的 & / % 限制，
       * 也不用给 cmd 开口子。其他形式的 start 仍然交给 guard 判
       * （它可以启动任意程序，不能放）。 */
      const pn = guard.progName(cmd.program);
      const urlArg = cmd.args.find((a) => /^https?:\/\//i.test(a));
      if (pn === 'start' && urlArg && cmd.args.every((a) => a === '' || a === urlArg)) {
        return openUrlInBrowser(urlArg);
      }
      if (pn === 'explorer' && cmd.args.length === 1 && urlArg) {
        return openUrlInBrowser(urlArg);
      }

      const verdict = guard.classify(cmd, { workspace: WORKSPACE, cwd });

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

      const timeoutMs = Math.min(Math.max(Number(args && args.timeout_s) || 20, 1), MAX_CMD_TIMEOUT_S) * 1000;
      const r = await exec.run({
        program: cmd.program, args: cmd.args, mode: verdict.mode,
        cwd,
        timeoutMs,
        signal: ctx.signal,
      });
      return formatExec(r, cmd);
    },
  },

  {
    name: 'read_file',
    description:
      '读老大电脑上的一个**纯文本**文件（任意盘、任意路径都行）。改文件之前先用它看一眼原文，不要凭印象改。' +
      '只能读文字文件（txt / md / js / json / csv 这类），二进制读不了。' +
      '**PDF / Word / PPT / Excel 不要用它** —— 用 read_document；图片用 look_at_image。' +
      '**文件很大时别一口气全读**：传 offset（从第几行起，从 1 开始）和 limit（读几行，默认 400，最多 2000），' +
      '它会带行号返回那一段，方便你接着用 edit_file 精确改。行号只是定位用，old_string 不要带行号。' +
      '**单次结果最多约 8000 字**：要的行数太多时会自动少给几行，并明确写出这次到第几行、下一次 offset 是多少；' +
      '照着返回的 offset 接着读，不要自己猜。只想找某段逻辑/某个函数，先用 **search_files** 定位，' +
      '不要为了找一处把整份长文档从头读到尾。' +
      '**读长项目/长文档时**：边读边把每段要点用 write_file（append:true）追加到工作区笔记文件，' +
      '最后按笔记写文章/总结 —— 这样即使较早的工具结果被上下文折叠，要点也不会丢。' +
      'AppData / .ssh 这类放配置和密钥的目录碰不了（会直接报错）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径，绝对（D:\\a\\b.md）或相对（相对路径从工作文件夹算起，如 notes/todo.md）都行' },
        offset: { type: 'integer', description: '从第几行开始读（从 1 开始）。大文件分几次读时用' },
        limit: { type: 'integer', description: '读多少行，默认 400，最多 2000' },
      },
      required: ['path'],
    },
    risk: 'low',
    timeout_ms: 10000,
    handler: async (args) => {
      let abs;
      try { abs = guard.resolveInside(WORKSPACE, args && args.path); } catch (e) { return { ok: false, text: e.message }; }
      const rawOffset = Number(args && args.offset);
      const rawLimit = Number(args && args.limit);
      const ranged = (Number.isFinite(rawOffset) && rawOffset > 0) || (Number.isFinite(rawLimit) && rawLimit > 0);
      try {
        const st = fs.statSync(abs);
        if (st.isDirectory()) return { ok: false, text: '那是个文件夹，不是文件。想看里面有啥用 list_dir。' };
        const capBytes = ranged ? READ_MAX_BYTES : 512 * 1024;
        if (st.size > capBytes) {
          return {
            ok: false,
            text: '这个文件 ' + Math.round(st.size / 1024) + 'KB，太大了（' + Math.round(capBytes / 1024) + 'KB 以内）。'
              + (ranged ? '' : '用 offset / limit 分段读。'),
          };
        }
        const buf = fs.readFileSync(abs);
        /* 二进制（或 UTF-16）文件按 utf8 读出来是一屏乱码，模型会拿它当原文
         * 继续推理。开头 8KB 里出现 NUL 就直接说读不了，别把垃圾喂进去。 */
        if (buf.subarray(0, 8192).includes(0)) {
          return {
            ok: false,
            text: '这个文件看着是二进制（或者是 UTF-16 编码），不是 utf8 文本，read_file 读不了。\n' +
              '如果是 PDF / Word / PPT / Excel，用 **read_document**；图片用 look_at_image；' +
              '扫描版 PDF 需要 OCR 能力（用 find_capability 找，或者截图后用 look_at_image）。',
          };
        }
        const t = buf.toString('utf8');

        /* 带 offset/limit：按行切，行号直接印出来。
         * Claude Code 的 Read 就是这个形状 —— 模型能说「第 42 行」，
         * 不用自己数换行，改大文件时也不会只看到开头那一截。 */
        if (ranged) {
          const lines = t.split(/\r?\n/);
          const total = lines.length;
          const offset = Math.max(1, Math.floor(rawOffset) || 1);
          const limit = Math.min(Math.max(Math.floor(rawLimit) || 400, 1), 2000);
          if (offset > total) {
            return {
              ok: true,
              text: '文件：' + args.path + '（共 ' + total + ' 行）\n\n（offset 超出文件末尾了，这个文件只有 ' + total + ' 行）',
            };
          }
          const start = offset;
          const wantedEnd = Math.min(total, start + limit - 1);
          const width = String(total).length;

          /* 单条工具结果最终还会被 loop 截到 RESULT_MAX（8000 字）。这里先按
           * 预算少给几行 —— 否则会出现「头部写第 151–550 行、正文只有一半」，
           * 模型以为读到了，实际后面的行被悄悄砍掉，接着 offset 就从错的位置续读。
           * 头部/尾部留 700 字余量，保证整个结果不超过 8000。 */
          const bodyBudget = RESULT_MAX - 700;
          const seg = [];
          let used = 0;
          let end = start - 1;
          for (let ln = start; ln <= wantedEnd; ln++) {
            const prefix = String(ln).padStart(width) + '│ ';
            const textLine = lines[ln - 1] == null ? '' : lines[ln - 1];
            const rendered = prefix + textLine;
            const cost = rendered.length + (seg.length ? 1 : 0);
            if (seg.length && used + cost > bodyBudget) break;
            if (!seg.length && rendered.length > bodyBudget) {
              /* 单行就超预算（压缩过的 JS / 超长 JSON）：只给前一段，
               * 并明确告诉模型这一行没给全。 */
              const keep = Math.max(1, bodyBudget - prefix.length - 40);
              seg.push(prefix + textLine.slice(0, keep) + '…（这一行太长，已截断）');
              used = bodyBudget;
              end = ln;
              break;
            }
            seg.push(rendered);
            used += cost;
            end = ln;
          }
          if (end < start) end = start;   // 空文件/空行也至少标一行，不让头部出现 1–0
          const body = seg.length ? seg.join('\n') : '（这一段是空的）';
          const footer = end < total
            ? '\n\n（' + (end < wantedEnd ? '单次结果有长度上限，这次只到第 ' + end + ' 行；' : '') +
              '后面还有 ' + (total - end) + ' 行，接着传 offset=' + (end + 1) + '）'
            : '';
          return {
            ok: true,
            text: '文件：' + args.path + '（共 ' + total + ' 行，第 ' + start + '–' + end + ' 行）\n'
              + '（行号只是给你定位用的，edit_file 的 old_string 不要带行号）\n\n' + body + footer,
          };
        }

        const cut = t.length > RESULT_MAX;
        return {
          ok: true,
          text: '文件：' + args.path + '（' + t.length + ' 字）\n\n' + (cut ? t.slice(0, RESULT_MAX) : t) +
            (cut ? '\n\n（只有前 ' + RESULT_MAX + ' 字，后面还有 ' + (t.length - RESULT_MAX) + ' 字没给。想看某一段就用 offset/limit）' : ''),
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

  /* ------------------------------------------------------------ 按名字找文件 */
  {
    name: 'find_files',
    description:
      '按文件名 / 路径找文件，类似「在整个项目里找所有 .js」。' +
      '不确定某个文件叫什么、放在哪个子目录时用它，**不要拿 read_file 一个路径一个路径地猜**。' +
      'pattern 用通配符：`**/*.js`（所有层级）、`src/*.ts`（只看 src 下一层）、`*.md`（不写斜杠 = 任意层级）。' +
      '默认跳过 node_modules / .git / 隐藏文件；要连隐藏项一起找就传 all:true。' +
      '**刚下载 / 刚生成的文件不知道叫什么**时传 newest:true：按修改时间倒序，第一条最新。' +
      '只返回文件名，不返回内容 —— 要看内容用 read_file，要按内容搜用 search_files。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '文件名模式，例如 **/*.js、src/**/*.ts、*.md' },
        path: { type: 'string', description: '从哪个目录开始找，默认工作文件夹' },
        all: { type: 'boolean', description: '为 true 时连隐藏文件和 node_modules 这类目录也找，默认跳过' },
        newest: { type: 'boolean', description: '为 true 时按修改时间倒序（第一条最新），并带上时间' },
        max: { type: 'integer', description: '最多返回几个，默认 200，最大 1000' },
      },
      required: ['pattern'],
    },
    risk: 'low',
    timeout_ms: 15000,
    handler: async (args) => {
      const pattern = String((args && args.pattern) || '').trim();
      if (!pattern) return { ok: false, text: '得给一个文件名模式，比如 **/*.js 或 *.md。' };
      let root;
      try { root = guard.resolveInside(WORKSPACE, (args && args.path) || '.'); } catch (e) { return { ok: false, text: e.message }; }
      let st;
      try { st = await fsp.stat(root); } catch (e) {
        return { ok: false, text: e.code === 'ENOENT' ? '没有这个目录：' + ((args && args.path) || root) : '看不了：' + String(e.message || e) };
      }
      if (!st.isDirectory()) return { ok: false, text: '那是个文件，不是目录。' };

      const re = globToRegExp(pattern);
      const max = Math.min(Math.max(Number(args && args.max) || 200, 1), 1000);
      const w = await walkFiles(root, { all: !!(args && args.all) });
      const hits = w.files.map((f) => f.rel).filter((rel) => re.test(rel)).sort((a, b) => a.localeCompare(b));

      if (!hits.length) {
        return { ok: true, text: '在 ' + root + ' 下没找到匹配「' + pattern + '」的文件。换个更宽的模式（比如 **/* 或 *），或者把 path 指到别的目录试试。' };
      }
      let rows = hits;
      let note = '';
      if (args && args.newest) {
        /* 刚下载/刚生成的文件：按修改时间倒序。stat 失败的项跳过，不让它毁掉整次查找。 */
        const withTime = [];
        for (const rel of hits.slice(0, 1000)) {
          try {
            const s2 = await fsp.stat(path.join(root, rel));
            withTime.push({ rel, mtime: s2.mtimeMs });
          } catch (e) { /* 读不到属性就跳过 */ }
        }
        withTime.sort((a, b) => b.mtime - a.mtime);
        if (withTime.length) {
          rows = withTime.map((x) => x.rel + '  ' + new Date(x.mtime).toLocaleString('zh-CN', { hour12: false }));
          note = '\n\n（按修改时间倒序，第一条最新）';
        }
      }
      const shown = rows.slice(0, max);
      return {
        ok: true,
        text: '在 ' + root + ' 下找到 ' + hits.length + ' 个匹配「' + pattern + '」的文件：\n\n' + shown.join('\n') +
          (hits.length > shown.length ? '\n\n（还有 ' + (hits.length - shown.length) + ' 个没列，把模式写窄一点或调大 max）' : '') +
          note +
          (w.truncated ? '\n\n（目录太大，只扫了前面的部分，可能有漏。把 path 指窄一点。）' : ''),
      };
    },
  },

  /* ------------------------------------------------------------ 按内容搜文件 */
  {
    name: 'search_files',
    description:
      '在文件内容里按**正则**搜索，返回「文件:行号: 那一行」。' +
      '找函数 / 变量 / 报错文案 / 某个字符串在哪儿定义、在哪儿被用，就用它 —— ' +
      '**不要拿 read_file 把整个项目一个个打开看**。' +
      '比如「那个报错是哪儿抛的」用 `throw new Error.*超时`，「谁调了 foo」用 `foo\\s*\\(`。' +
      '默认不分大小写、不限文件类型；可以用 glob 只看某类文件（例如 `*.js`）。' +
      '只搜文本文件（二进制跳过），**不按大小跳过** —— 几百 MB 的日志、打包产物也能扫；默认跳过 node_modules / .git / 隐藏文件（all:true 才看）。' +
      '找到之后要看上下文，用 read_file 带 offset 打开那一行附近。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '正则表达式。想按字面量搜就把特殊字符转义，例如 foo\\(\\)' },
        path: { type: 'string', description: '从哪个目录开始搜，默认工作文件夹' },
        glob: { type: 'string', description: '只搜匹配这个通配符的文件，例如 *.js、src/**/*.ts；不传 = 所有文本文件' },
        case_sensitive: { type: 'boolean', description: '为 true 时区分大小写，默认不区分' },
        context: { type: 'integer', description: '每处匹配前后多带几行，0~5，默认 0' },
        max_results: { type: 'integer', description: '最多返回几处匹配，默认 300，最大 5000' },
        all: { type: 'boolean', description: '为 true 时连隐藏文件和 node_modules 这类目录也搜，默认跳过' },
      },
      required: ['pattern'],
    },
    risk: 'low',
    timeout_ms: 45000,
    handler: async (args) => {
      const src = String((args && args.pattern) || '');
      if (!src) return { ok: false, text: '得给一个搜索内容（正则）。' };
      let re;
      try {
        re = new RegExp(src, (args && args.case_sensitive) ? '' : 'i');
      } catch (e) {
        return { ok: false, text: '正则写错了：' + String(e.message || e) + '。想按字面量搜就把 ( ) [ ] . * + ? 这些转义一下。' };
      }
      let root;
      try { root = guard.resolveInside(WORKSPACE, (args && args.path) || '.'); } catch (e) { return { ok: false, text: e.message }; }
      let st;
      try { st = await fsp.stat(root); } catch (e) {
        return { ok: false, text: e.code === 'ENOENT' ? '没有这个目录：' + ((args && args.path) || root) : '看不了：' + String(e.message || e) };
      }
      if (!st.isDirectory()) return { ok: false, text: '那是个文件，不是目录。' };

      const fileRe = args && args.glob ? globToRegExp(args.glob) : null;
      const maxResults = Math.min(Math.max(Number(args && args.max_results) || 300, 1), 5000);
      const ctx = Math.min(Math.max(Number(args && args.context) || 0, 0), 5);
      const deadline = Date.now() + SCAN_MAX_MS;   // walk 和逐文件搜索共用这一份预算

      const w = await walkFiles(root, { all: !!(args && args.all) });

      const hits = [];
      let scannedFiles = 0;       // 真读过的文件数
      let skippedBin = 0;         // 二进制，跳过
      let unreadable = 0;         // 权限 / 被占用，读不了
      let timedOut = false;       // 时间预算用完
      let stoppedByCap = false;   // 命中数到顶

      for (const f of w.files) {
        if (Date.now() > deadline) { timedOut = true; break; }
        if (fileRe && !fileRe.test(f.rel)) continue;
        if (BINARY_EXT.has(String(path.extname(f.rel) || '').toLowerCase())) { skippedBin += 1; continue; }
        scannedFiles += 1;
        const got = await scanAnyFile(f.abs, re, ctx, maxResults - hits.length, deadline);
        if (got.binary) { skippedBin += 1; continue; }
        if (got.error) { unreadable += 1; continue; }
        for (const h of got.hits) hits.push({ rel: f.rel, line: h.line, text: h.text, pre: h.pre, post: h.post });
        if (hits.length >= maxResults) { stoppedByCap = true; break; }
      }

      /* ------------------------------------------------------------ 输出
       * 统计数字和「这次没搜全」的告警一律写在**开头**：工具结果在 loop 里会被
       * clip() 裁到 8000 字，挂在末尾的提示会被裁掉，模型就会以为「搜到的就是全部」。
       * ---------------------------------------------------------------- */
      const byFile = new Map();
      for (const h of hits) {
        if (!byFile.has(h.rel)) byFile.set(h.rel, []);
        byFile.get(h.rel).push(h);
      }

      const warn = [];
      if (stoppedByCap) warn.push('命中上限（max_results=' + maxResults + '）到了，后面还有匹配没列出来');
      if (timedOut) warn.push('扫到 ' + Math.round(SCAN_MAX_MS / 1000) + ' 秒就停了，剩下的文件没扫');
      if (w.truncated) warn.push('目录里文件太多，走完 ' + scannedFiles + ' 个就停了');
      const skip = [];
      if (skippedBin) skip.push(skippedBin + ' 个二进制文件');
      if (unreadable) skip.push(unreadable + ' 个读不了的');
      const tail = (warn.length
        ? '\n⚠ 结果不全：' + warn.join('；') + '。想更全就把 pattern 写窄、或用 glob 限定文件类型再搜一次。'
        : '')
        + (skip.length ? '\n（跳过：' + skip.join('、') + '）' : '');

      if (!hits.length) {
        return {
          ok: true,
          text: '在 ' + root + ' 下没搜到「' + src + '」。扫了 ' + scannedFiles + ' 个文件' + tail
            + '\n换个更短的词、去掉转义，或者把 glob 放宽试试。',
        };
      }

      /* 按文件分组，读起来像 Claude Code 的搜索结果，而不是一串散行 */
      const blocks = [];
      for (const rel of Array.from(byFile.keys()).sort((a, b) => a.localeCompare(b))) {
        const rows = [];
        let lastShown = -1;
        for (const h of byFile.get(rel)) {
          const around = ctx > 0
            ? h.pre.concat([{ n: h.line, text: h.text, sel: true }], h.post)
            : [{ n: h.line, text: h.text, sel: true }];
          for (const r of around) {
            if (r.n <= lastShown) continue;        // 相邻两处匹配的上下文别重复印
            lastShown = r.n;
            rows.push(r.n + (r.sel ? ': ' : '- ') + clipLine(r.text, 300));
          }
        }
        blocks.push(rel + '\n' + rows.join('\n'));
      }

      return {
        ok: true,
        text: '在 ' + root + ' 下搜「' + src + '」：扫了 ' + scannedFiles + ' 个文件，'
          + byFile.size + ' 个文件里 ' + hits.length + ' 处' + tail + '\n\n' + blocks.join('\n\n'),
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
      '否则整份内容会被输出长度掐断，写进去的是半截。' +
      '**老大要一份能拿走的东西时，写成文件放进工作文件夹，不要只打在对话里，也不要固定塞进某个交付子目录**：' +
      '网址链接、代码、清单、步骤、文档、整理好的资料都算。可以按内容建合适的子目录（比如按项目 / 日期），默认直接放工作文件夹里。' +
      '链接追加进 链接.md（文件已存在就带 append:true），一行一条写成「- 日期 名称 网址」，日期用消息末尾【现在】那行里的；' +
      '气泡里只留一句「放这儿了：xxx.md」加一句说明。' +
      '一句能说完的答案、闲聊、解释性回答不要落盘（他明说「就在这儿说 / 别写文件」时也听他的）—— 不然工作文件夹里全是废话，他真正要的那份反而找不到。' +
      'AppData / .ssh 这类放配置和密钥的目录碰不了（会直接报错）。',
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
      '动手前先用 read_file 看一眼原文；read_file 带 offset 时给的行号只是定位用，**old_string 里不要带行号**。' +
      'Windows 文件常用的 CRLF 换行会自动按文件格式匹配，不用自己转。',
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

      /* 行尾格式对齐：Windows 上文件是 CRLF，而模型给的 old_string 几乎总是
       * LF（它看到的是文本，不分平台）。原来精确匹配直接落空，她只能反复
       * 「找不到这段原文」，最后退回去整份重写。
       *
       * ⚠️ 先按原文精确匹配，**只有匹配不到**才换行尾重试一次 ——
       *    混用行尾的文件里，目标那一段可能正好是 LF，不能一上来就全转成 CRLF。 */
      let needle = oldS;
      let repl = newS;
      let nlNote = '';
      let hit = t.split(needle).length - 1;

      if (!hit) {
        const fileCRLF = t.indexOf('\r\n') >= 0;
        let tried = false;
        if (fileCRLF && oldS.indexOf('\r') < 0 && oldS.indexOf('\n') >= 0) {
          needle = oldS.replace(/\r?\n/g, '\r\n');
          repl = newS.replace(/\r?\n/g, '\r\n');
          nlNote = '（按文件的 CRLF 行尾匹配）';
          tried = true;
        } else if (!fileCRLF && oldS.indexOf('\r\n') >= 0) {
          needle = oldS.replace(/\r\n/g, '\n');
          repl = newS.replace(/\r\n/g, '\n');
          nlNote = '（按文件的 LF 行尾匹配）';
          tried = true;
        }
        if (tried) hit = t.split(needle).length - 1;
      }
      if (!hit) {
        return { ok: false, text: '文件里找不到这段原文 —— 差一个字都算找不到（空格、缩进、换行也算）。先用 read_file 看一眼真正的那几行，照抄再来。' };
      }
      if (hit > 1 && !all) {
        return { ok: false, text: '这段原文在文件里出现了 ' + hit + ' 次，我不敢猜要改哪一处。多带几行上下文让它唯一，或者传 replace_all:true 全都换。' };
      }
      let out;
      const at = t.indexOf(needle);
      if (all) {
        out = t.split(needle).join(repl);
      } else {
        out = t.slice(0, at) + repl + t.slice(at + needle.length);
      }
      try { fs.writeFileSync(abs, out, 'utf8'); } catch (e) { return { ok: false, text: '写不回去：' + String(e.message || e) }; }
      const line = t.slice(0, at).split(/\r?\n/).length;
      return {
        ok: true,
        text: '已改：' + args.path + '（第 ' + line + ' 行，替换 ' + (all ? hit : 1) + ' 处，' + t.length + ' → ' + out.length + ' 字，别处没动）' + nlNote,
      };
    },
  },

  /* ------------------------------------------------------------ 截屏 / 看图
   * 这两个工具的 description 里有一句必须留着：
   * 「图会发到当前服务商那边识别」。它是这条链路的**事实**，不是免责声明 ——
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
      '多块屏时用 display 指定第几块；要看清小按钮就把 maxWidth 调大（最大 3840）。' +
      '**要精确点击时**：截完用 computer 的 click_image，把这张图上看到的像素坐标给它，' +
      '它会换算成屏幕坐标，不用你自己算缩放。' +
      '**只有真的拿到了像素才说看到了什么**；截失败（锁屏、权限）就如实说没截到，不要凭空描述屏幕。',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '想从这张截图里知道什么。给了就直接看图回答；不给就只截不看' },
        display: { type: 'integer', description: '第几块屏，从 1 起，默认 1（主屏）' },
        maxWidth: { type: 'integer', description: '截图最大宽度，默认 1600，最大 3840。小按钮看不清就调大' },
      },
    },
    risk: 'low',
    timeout_ms: 90000,
    handler: async (args) => {
      if (!SHOT) return { ok: false, text: '这个外壳没接截图能力，截不了。' };
      const r = await SHOT.capture({ display: args && args.display, maxWidth: args && args.maxWidth });
      if (!r || !r.ok) return { ok: false, text: (r && r.text) || '截屏失败了。' };
      rememberShot(r);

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
      '只认图片（png / jpg / jpeg / gif / webp）；文本用 read_file，PDF / Word / PPT / Excel 用 read_document。' +
      '**PDF 如果是扫描版**，read_document 会告诉你没有文字层；可以截图看当前页，或者用 find_capability 找 OCR 能力。' +
      '刚截的屏，路径就在 screenshot 的返回里。' +
      '**老大发不了图片给你**：这个聊天窗只能收文字，他说的图要么在屏幕上（先用 screenshot 截），要么给你文件路径 —— 别让他「发一张图」「截图发我」。' +
      '**图片会被发到当前选的服务商（DeepSeek / OpenAI）做识别**（不是本地 OCR），所以图里有什么它就看见什么。' +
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
  },

  /* ------------------------------------------------------------ 让老大选方案
   * 参考 ai-agent 项目的 ask_user：它是**工具**，不是前端开关 ——
   * 「该不该问」由模型判断。做成每轮都弹，用户会在没问题的时候被拦下。
   *
   * 和审批的区别：审批是风险等级决定的「允不允许执行」，只能给/不给；
   * 这里问的是「A 还是 B」，老大可以选、可以自己写、也可以让模型自己定。
   * 所以 risk 是 low，不再走审批闸门 —— 它本身就是一次「老大在场」的确认。
   *
   * ⚠️ 调用后这一轮会**停在半路**等老大回话；回答作为工具结果回到模型手里，
   *    循环继续。没有接 ctx.ask 的外壳（单测 / 子流程）一律拒绝，不能假装问过。
   * -------------------------------------------------------------------- */
  {
    name: 'ask_user',
    description:
      '在**动手之前**把可选的方案摆给老大，让他选一个（或几个）再继续。' +
      '适用：存在多种合理做法、差别明显、选错要返工 —— 例如改哪几个文件、' +
      '用哪种实现思路、保不保留旧代码、选哪套技术方案。' +
      '不适用：答案唯一、老大已经说清了要什么、或者只是你自己拿不准 —— 那些直接做。' +
      '调用后这次运行会**停住**，直到老大在输入条里回话；请把待选方案写清楚' +
      '（每个选项一句 label + 一句 description），这一轮不要再请求其它工具。' +
      '老大的回答会作为工具结果回到你手里；那之后按他选的做，不要换个说法再问一遍。' +
      '他也可能一个都不选、直接写一段自己的话，或者让你自己决定 —— 那都是明确回答。',
    parameters: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: '要问老大的那句话，一句能独立看懂的话最好，例如「这次要改哪一处？」。上限 2000 字。',
        },
        options: {
          type: 'array',
          description: `可选项，${askAnswer.MIN_OPTIONS}–${askAnswer.MAX_OPTIONS} 个。每个选项：label 是按钮上那句话，description 是一句补充说明（可选）。`,
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: '选项标题，上限 200 字' },
              description: { type: 'string', description: '一句补充说明，例如「改动小，但旧代码会留着」' },
            },
            required: ['label'],
          },
        },
        allow_multiple: {
          type: 'boolean',
          description: '是否允许多选。默认 false（单选）。',
        },
      },
      required: ['question', 'options'],
    },
    /* low：不弹审批。它没有副作用，且弹出的问题本身就是老大在场的证据。 */
    risk: 'low',
    timeout_ms: 0,
    handler: async (args, ctx) => {
      const question = String((args && args.question) || '').trim();
      if (!question) return { ok: false, text: '缺少参数 question —— 得写一句老大能独立看懂的问题。' };
      if (question.length > askAnswer.MAX_QUESTION) {
        return { ok: false, text: 'question 太长（' + question.length + ' 字，上限 ' + askAnswer.MAX_QUESTION + '）。缩短后重试。' };
      }
      const norm = askAnswer.normalizeOptions(args && args.options);
      if (norm.error) return { ok: false, text: norm.error };

      /* 没有输入条 / 不是真的对话：不能编一个"老大说……"出来 */
      if (typeof ctx.ask !== 'function') {
        return {
          ok: false,
          text: '这个外壳没有可以问老大的人（输入条没接上）。别假装问过了，' +
            '直接按你认为最合理的做法继续，并在结果里说明你替他做了什么决定。',
        };
      }

      let answer;
      try {
        answer = await ctx.ask({
          question,
          options: norm.options,
          allowMultiple: args && args.allow_multiple === true,
          /* 这一轮的取消信号：老大按停 / 总超时到了，输入条那边要立刻收掉，
           * 不能让她干等到自己的 2 分钟计时器。 */
          signal: ctx.signal,
        });
      } catch (e) {
        return { ok: false, text: '问老大的时候出错了：' + String((e && e.message) || e) + '。直接按最合理的做法继续。' };
      }

      const text = askAnswer.renderResult(question, answer, norm.options, answer && answer.waitSeconds);
      /* aborted 是"这一轮不要了"，不是"工具失败"；交给 loop 的取消分支处理。
       * 其余（选中 / 自己写 / 让你定 / 超时）都是有效结果，ok 为 true。 */
      return { ok: !(answer && answer.kind === 'aborted'), text };
    },
  },

  /* ------------------------------------------------------------ 打开浏览器
   * 老大说「打开这个网页 / 在浏览器里打开这个链接」时用它。
   * 和 web_fetch 的分工：web_fetch 只把正文读回来（不弹浏览器），
   * open_url 会真的在他屏幕上打开 —— 两个用途别混。
   *
   * 为什么不用 run_command 的 start / explorer：见文件上方 OPEN_URL 的注释。
   * 这个工具只接受 http/https，走 Electron 的 shell.openExternal，
   * 不经过 shell，也不受 URL 里 & / % 的影响。
   * -------------------------------------------------------------------- */
  {
    name: 'open_url',
    description:
      '在老大电脑的**默认浏览器里打开一个网址**。他说「打开这个网页 / 在浏览器里打开这个链接 / 帮我打开官网」时用它。' +
      '只是要读网页内容用 web_fetch —— 那个不会弹浏览器；这个会真的在他屏幕上打开。' +
      '只接受 http:// 或 https:// 的完整网址（裸域名也可以，会自动补 https://）；' +
      '打不开就如实说打不开，不要假装打开了。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整网址，例如 https://example.com/a?b=1' },
      },
      required: ['url'],
    },
    risk: 'low',
    timeout_ms: 10000,
    handler: async (args) => openUrlInBrowser(args && args.url),
  },

  /* ------------------------------------------------------------ 操作电脑
   * 默认关闭：没开时 toApiTools 根本不发这个工具，模型看不见。
   * 打开后是**自动执行**的（老大自己选的），不再逐次审批。
   *
   * 设计成**单个工具 + action 枚举**，而不是十几个小工具：
   *   · 工具表短，前缀缓存稳定；
   *   · 动作之间共享 window / pid / name 这些参数；
   *   · 以后加新动作不用再改工具顺序。
   * -------------------------------------------------------------------- */
  {
    name: 'computer',
    description:
      '**老大让你操作某个软件或网页（打开、切窗口、点按钮、填字、用某个软件做事）时，必须用这个工具**；' +
      '不要只用 run_command 猜命令，也不要直接说做不到。\n' +
      '**只有右键菜单「操作电脑（鼠标 / 键盘，全自动）」打开时你才看得到它**；打开后是自动执行的，不用再问。\n' +
      '典型流程：list_windows → focus_window / launch_app → screenshot 或 ui_tree 看界面 → ' +
      'ui_click（按控件名，最可靠）→ 或 screenshot 后 click_image（给截图里的像素坐标）→ ' +
      '操作完再 screenshot 确认。\n' +
      '动作：\n' +
      '· list_windows：列出可见窗口（标题 / pid / 位置）。\n' +
      '· focus_window：按 window（标题的一部分）或 pid 切到某个窗口。\n' +
      '· launch_app：按 name 从开始菜单 / PATH 启动软件，或给 path 直接启动。\n' +
      '· ui_tree：看窗口里有哪些控件（name / type / id），可用 query 过滤。\n' +
      '· ui_click：按 name 或 id 点控件（优先走程序化 Invoke，退到控件中心）；这是最精确的点法。\n' +
      '· ui_set_text：给支持填值的控件写文字。\n' +
      '· type_text：往当前焦点输入文字（中文走剪贴板，不会乱码）。\n' +
      '· press_key：按键，如 enter / tab / esc / ctrl+l / alt+tab；也接受 SendKeys 写法（^c）。\n' +
      '· click / move / scroll / drag：鼠标动作，x / y 是**逻辑屏幕坐标**（最后手段）。\n' +
      '· click_image：在**上一张 screenshot 的像素坐标**上点，自动换算屏幕坐标 —— 比 click 绝对坐标稳。\n' +
      '· screenshot：截一张屏（等同 screenshot 工具），返回本地路径。\n' +
      '· screen_info：各屏幕的逻辑 bounds / 物理大小 / 缩放。\n' +
      '· wait：等界面加载（最多 30 秒）。\n' +
      '⚠️ 精确度从高到低：**ui_click（按控件名）> click_image（截图坐标）> click（绝对坐标）**。' +
      '能用 ui_click 就别用坐标；坐标点击容易点到最小化 / 关闭按钮。\n' +
      '⚠️ **点偏、窗口被最小化、控件没点中不是任务结束，不要只汇报失败就停**：\n' +
      '   先 list_windows 看目标窗口还在不在（最小化的会标出来）→ focus_window 把它还原 / 切到前台\n' +
      '   → screenshot 重新看位置 → 优先 ui_click，其次 click_image；至少换一种办法试 2 次，真的过不去才说明卡在哪一步。\n' +
      '⚠️ 操作完用 screenshot 确认；生成 / 下载的文件用 copy_file 复制到工作区，不要只截一张图。\n' +
      '（action 也接受常见别名：open_app / focus / list / type / key / click_at 等。）',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list_windows', 'focus_window', 'launch_app', 'ui_tree', 'ui_click', 'ui_set_text',
            'type_text', 'press_key', 'click', 'click_image', 'move', 'scroll', 'drag',
            'screenshot', 'screen_info', 'wait'],
          description: '要做的动作（见工具说明）',
        },
        window: { type: 'string', description: '窗口标题，可只写一部分（先 list_windows 看）' },
        pid: { type: 'integer', description: '进程号；和 window 二选一' },
        name: { type: 'string', description: 'ui_click / ui_set_text 的控件名；launch_app 的软件名' },
        id: { type: 'string', description: '控件 AutomationId（ui_tree 里能看到）' },
        query: { type: 'string', description: 'ui_tree 只列名字/ID 含这个词的控件' },
        text: { type: 'string', description: 'type_text / ui_set_text 要输入的文字' },
        keys: { type: 'string', description: 'press_key 的按键，如 enter、ctrl+l、alt+tab、^c' },
        x: { type: 'integer', description: 'click / move / scroll 用屏幕逻辑坐标；click_image 用截图里的像素坐标' },
        y: { type: 'integer', description: 'click / move / scroll 用屏幕逻辑坐标；click_image 用截图里的像素坐标' },
        x2: { type: 'integer', description: 'drag 的终点横坐标' },
        y2: { type: 'integer', description: 'drag 的终点纵坐标' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'click / click_image 的键，默认 left' },
        count: { type: 'integer', description: 'click / click_image 次数，1~3，默认 1' },
        delta: { type: 'integer', description: 'scroll 滚动格数，正数向上、负数向下，默认 3' },
        ms: { type: 'integer', description: 'wait 等多少毫秒，最多 30000' },
        maxWidth: { type: 'integer', description: 'screenshot 的最大宽度，默认 1600，最大 3840' },
        path: { type: 'string', description: 'launch_app 直接启动的完整路径' },
      },
      required: ['action'],
    },
    risk: 'low',
    timeout_ms: 30000,
    handler: async (args, ctx) => {
      if (!COMPUTER_ON) {
        return { ok: false, text: '电脑操作没打开：右键她 →「操作电脑（鼠标 / 键盘）」打开后再来。' };
      }
      const rawAction = String((args && args.action) || '').trim();
      /* 模型偶尔会自创动作名（open_app / focus / type / key…）。这里做一层
       * 别名和缺省推断 —— 它多试一次的成本，比「她说做不到」低得多。 */
      const ALIAS = {
        open_app: 'launch_app', open: 'launch_app', launch: 'launch_app', start_app: 'launch_app',
        list: 'list_windows', windows: 'list_windows',
        focus: 'focus_window', activate: 'focus_window', switch: 'focus_window',
        tree: 'ui_tree', controls: 'ui_tree', ui: 'ui_tree',
        click_control: 'ui_click', press_control: 'ui_click',
        set_text: 'ui_set_text', fill: 'ui_set_text', input: 'ui_set_text',
        type: 'type_text', paste: 'type_text',
        key: 'press_key', hotkey: 'press_key',
        click_at: 'click', sleep: 'wait',
        info: 'screen_info', screens: 'screen_info',
      };
      let action = ALIAS[rawAction.toLowerCase()] || rawAction.toLowerCase();
      if (!action && args) {
        if (args.keys) action = 'press_key';
        else if (args.text !== undefined && args.x === undefined && args.y === undefined) action = 'type_text';
        else if (args.x !== undefined || args.y !== undefined) action = 'click';
        else if ((args.path || args.name) && !args.window) action = 'launch_app';
        else if (args.window) action = 'focus_window';
      }
      const ALLOWED = new Set(['list_windows', 'focus_window', 'launch_app', 'ui_tree', 'ui_click', 'ui_set_text',
        'type_text', 'press_key', 'click', 'click_image', 'move', 'scroll', 'drag', 'screenshot', 'screen_info', 'wait']);
      if (!ALLOWED.has(action)) {
        return {
          ok: false,
          text: '不认识的电脑操作：' + (rawAction || '(空)') +
            '。可用动作：' + Array.from(ALLOWED).join(' / ') + '。',
        };
      }

      if (action === 'screenshot') {
        if (!SHOT) return { ok: false, text: '这个外壳没接截图能力。' };
        const r = await SHOT.capture({ display: args && args.display, maxWidth: args && args.maxWidth });
        if (!r || !r.ok) return { ok: false, text: (r && r.text) || '截屏失败。' };
        rememberShot(r);
        return { ok: true, text: r.text + '，存到：' + r.path + '（要落工作区用 copy_file）' };
      }

      /* 在**上一张截图的像素坐标**上点。模型只需要在图上找位置，
       * 缩放、屏幕原点、DPI 都由这里换算 —— 这是坐标点击里最稳的一条。 */
      if (action === 'click_image') {
        if (!COMPUTER) return { ok: false, text: '这个外壳没接电脑操作能力。' };
        if (!LAST_SHOT) {
          return { ok: false, text: '还不知道是哪张截图：先调用 screenshot 截一张，再用 click_image 给图里的像素坐标。' };
        }
        if (!SCREEN_INFO) return { ok: false, text: '这个外壳没接屏幕信息。' };
        const ix = Number(args && args.x);
        const iy = Number(args && args.y);
        if (!Number.isFinite(ix) || !Number.isFinite(iy)) {
          return { ok: false, text: 'click_image 要 x / y（截图里的像素坐标）。' };
        }
        if (ix < 0 || iy < 0 || ix > LAST_SHOT.width || iy > LAST_SHOT.height) {
          return { ok: false, text: '坐标超出截图范围（' + LAST_SHOT.width + 'x' + LAST_SHOT.height + '）：(' + ix + ',' + iy + ')。' };
        }
        let ds;
        try { ds = SCREEN_INFO() || []; } catch (e) { return { ok: false, text: '拿屏幕信息失败：' + String((e && e.message) || e) }; }
        const d = ds[(LAST_SHOT.display || 1) - 1] || ds[0];
        if (!d || !d.bounds) return { ok: false, text: '找不到截图对应的屏幕信息。' };
        const sx = Math.round(d.bounds.x + (ix / LAST_SHOT.width) * d.bounds.width);
        const sy = Math.round(d.bounds.y + (iy / LAST_SHOT.height) * d.bounds.height);
        let r;
        try {
          r = await COMPUTER({ action: 'click', x: sx, y: sy, button: args && args.button, count: args && args.count }, { signal: ctx && ctx.signal });
        } catch (e) {
          return { ok: false, text: '点击出错：' + String((e && e.message) || e) };
        }
        if (!r || !r.ok) return { ok: false, text: (r && r.text) || '点击没成。' };
        return { ok: true, text: '已在截图坐标 (' + ix + ',' + iy + ') 点击（屏幕 ' + sx + ',' + sy + '）。' + (r.text ? ' ' + r.text : '') };
      }

      if (action === 'screen_info') {
        if (!SCREEN_INFO) return { ok: false, text: '这个外壳没接屏幕信息。' };
        let ds;
        try { ds = SCREEN_INFO() || []; } catch (e) { return { ok: false, text: '拿屏幕信息失败：' + String((e && e.message) || e) }; }
        const lines = ds.map((d) => '屏幕 ' + d.index + (d.primary ? '（主屏）' : '') +
          '：逻辑 ' + d.bounds.width + 'x' + d.bounds.height + ' @ (' + d.bounds.x + ',' + d.bounds.y + ')' +
          '，物理 ' + d.size.width + 'x' + d.size.height + '，缩放 ' + d.scaleFactor);
        return {
          ok: true,
          text: '屏幕信息：\n' + lines.join('\n') +
            '\n\nclick / move / scroll 用**逻辑坐标**。screenshot 默认缩到宽 1600：' +
            '截图上的像素 x 按「逻辑宽 / 截图宽」折算，再加上屏幕左上角。',
        };
      }

      if (!COMPUTER) return { ok: false, text: '这个外壳没接电脑操作能力（agent/computer.js 没注入）。' };

      const req = { action };
      const keys = ['window', 'pid', 'name', 'id', 'query', 'text', 'keys', 'x', 'y', 'x2', 'y2', 'button', 'count', 'delta', 'ms', 'path'];
      for (const k of keys) {
        if (args && args[k] !== undefined && args[k] !== null) req[k] = args[k];
      }

      let r;
      try {
        r = await COMPUTER(req, { signal: ctx && ctx.signal });
      } catch (e) {
        return { ok: false, text: '电脑操作出错：' + String((e && e.message) || e) };
      }
      if (!r || !r.ok) return { ok: false, text: (r && r.text) || '这一步没成。' };

      /* 把原始结构整理成人能读的清单，模型也更好接着用 */
      if (action === 'list_windows' && r.raw && Array.isArray(r.raw.windows)) {
        const ws = r.raw.windows;
        const lines = ws.map((w) => '[' + w.pid + '] ' + w.title +
          '\n    (' + w.x + ',' + w.y + ') ' + w.w + 'x' + w.h +
          (w.foreground ? '  ← 当前前台' : '') +
          (w.minimized ? '  （最小化，focus_window 会自动还原）' : ''));
        return { ok: true, text: '可见窗口 ' + ws.length + ' 个（focus_window 用 window 或 pid 指定）：\n' + lines.join('\n') };
      }
      if (action === 'ui_tree' && r.raw && Array.isArray(r.raw.controls)) {
        const cs = r.raw.controls;
        const lines = cs.map((c) => '- ' + c.type + ' 「' + (c.name || '(无名字)') + '」' +
          (c.id ? ' id=' + c.id : '') + (c.enabled === false ? '（不可用）' : '') +
          (c.rect ? ' @(' + c.rect.x + ',' + c.rect.y + ' ' + c.rect.w + 'x' + c.rect.h + ')' : ''));
        return {
          ok: true,
          text: '窗口「' + (r.raw.title || '') + '」的控件（' + cs.length + ' 个' +
            (r.raw.truncated ? '，已截断' : '') + '）：\n' + lines.join('\n') +
            '\n\n（用 ui_click 的 name / id 点；点不了再用 screenshot + click）',
        };
      }
      return { ok: true, text: r.text };
    },
  },

  /* ------------------------------------------------------------ 产物落工作区
   * 生成的图、下载的文件、截图，都可以用它复制进工作文件夹。
   * 不覆盖：同名自动加 -2 / -3；目标必须在工作区里（AppData/.ssh 也碰不了）。 */
  {
    name: 'copy_file',
    description:
      '把一张图 / 一个文件复制到工作文件夹（默认根目录，可以用 to 指定子目录）。生成、下载、截图得到的东西用它落盘。' +
      '源文件可以是任意路径（AppData / .ssh 这类配置目录除外）；目标必须在工作文件夹里；' +
      '同名不会覆盖，会自动加 -2 / -3。复制完返回相对工作区的路径。',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '源文件路径（绝对路径，或相对工作文件夹）' },
        to: { type: 'string', description: '目标目录或文件名；不传 = 工作文件夹/<原文件名>' },
      },
      required: ['from'],
    },
    risk: 'low',
    timeout_ms: 15000,
    handler: async (args) => {
      if (!WORKSPACE) return { ok: false, text: '还没设工作文件夹。右键她 →「她干活的地方」选一个再来。' };
      const rawFrom = String((args && args.from) || '').trim();
      if (!rawFrom) return { ok: false, text: '得给一个源文件路径。' };
      let src;
      try {
        src = guard.resolveInside(WORKSPACE, rawFrom);
      } catch (e) {
        /* 例外：她自己的截图存在 userData/shots（在 AppData 下）。那是程序自己的
         * 产物，允许复制到工作区；其余 AppData / .ssh 仍然拒绝。 */
        const abs = path.resolve(WORKSPACE || process.cwd(), rawFrom);
        const shotDir = SHOT && SHOT.dir ? path.resolve(SHOT.dir) : '';
        const underShot = shotDir && (abs.toLowerCase() === shotDir.toLowerCase() ||
          abs.toLowerCase().startsWith(shotDir.toLowerCase() + path.sep));
        if (!underShot) return { ok: false, text: e.message };
        src = abs;
      }
      let st;
      try { st = fs.statSync(src); } catch (e) {
        return { ok: false, text: e.code === 'ENOENT' ? '没有这个文件：' + rawFrom : '读不了：' + String(e.message || e) };
      }
      if (!st.isFile()) return { ok: false, text: '那是个目录，不是文件。' };
      if (st.size > 200 * 1024 * 1024) return { ok: false, text: '这个文件超过 200MB，先别复制（会占满工作区）。' };

      const base = path.basename(src);
      const rawTo = String((args && args.to) || '').trim();
      let dst;
      if (rawTo) {
        try { dst = guard.resolveInside(WORKSPACE, rawTo); } catch (e) { return { ok: false, text: e.message }; }
        if (!guard.insideWorkspace(WORKSPACE, dst)) {
          return { ok: false, text: '目标得在工作文件夹里：' + rawTo };
        }
        let isDir = false;
        try { isDir = fs.statSync(dst).isDirectory(); } catch (e) { isDir = /[\\/]$/.test(rawTo); }
        if (isDir) dst = path.join(dst, base);
      } else {
        dst = path.join(WORKSPACE, base);
      }

      /* 源文件本来就在目标位置：不复制、也不生成 -2 副本。 */
      if (path.resolve(src) === path.resolve(dst)) {
        return { ok: true, text: '已经在工作文件夹里了：' + path.relative(WORKSPACE, dst) };
      }

      try { fs.mkdirSync(path.dirname(dst), { recursive: true }); } catch (e) {
        return { ok: false, text: '目标目录建不出来：' + String(e.message || e) };
      }

      /* 不覆盖：同名就加 -2 / -3。生成图最怕把上一张悄悄盖掉。 */
      let final = dst;
      const ext = path.extname(dst);
      const stem = ext ? dst.slice(0, -ext.length) : dst;
      for (let i = 2; fs.existsSync(final) && i < 1000; i += 1) final = stem + '-' + i + ext;

      try { fs.copyFileSync(src, final); } catch (e) {
        return { ok: false, text: '复制失败：' + String(e.message || e) };
      }
      let rel = path.relative(WORKSPACE, final);
      if (rel.indexOf('..') === 0) rel = final;
      return { ok: true, text: '已保存到工作文件夹：' + rel + '（' + Math.max(1, Math.round(st.size / 1024)) + 'KB）' };
    },
  },

  /* ------------------------------------------------------------ 读文档
   * 通用入口，不是每个格式一个工具：PDF / docx / pptx / xlsx / 文本都走它。
   * PDF 文字层用隐藏 BrowserWindow + 剪贴板（见 agent/document.js），
   * 扫描版会明确说「没有文字层」，不会假装读到。
   * -------------------------------------------------------------------- */
  {
    name: 'read_document',
    description:
      '读文档：PDF（文字版）、Word（.docx）、PPT（.pptx）、Excel（.xlsx）、文本。' +
      '**PDF / Office 文件不要用 read_file** —— 它只读纯文本，会把它们当二进制拒掉。' +
      'PDF 是扫描版时，它会明确说「没有文字层」，并提示用截图 / OCR 能力；不会假装读到正文。' +
      '图片用 look_at_image；老版 .doc / .xls / .ppt 解不了（另存为新格式，或找 Office 转换能力）；普通 zip 先解压。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径，绝对或相对工作文件夹都行' },
        max_chars: { type: 'integer', description: '最多返回多少字，默认 20000，最大 50000' },
      },
      required: ['path'],
    },
    risk: 'low',
    timeout_ms: 60000,
    handler: async (args) => {
      let abs;
      try { abs = guard.resolveInside(WORKSPACE, args && args.path); } catch (e) { return { ok: false, text: e.message }; }
      let r;
      try {
        r = await documentLib.readDocument(abs, { maxChars: args && args.max_chars });
      } catch (e) {
        return { ok: false, text: '读文档时出错了：' + String((e && e.message) || e) };
      }
      return { ok: !!(r && r.ok), text: (r && r.text) || '读不出内容。' };
    },
  },

  /* ------------------------------------------------------------ 能力目录 / 网关
   * 固定的五个工具。MCP 的增删**不进 tools 数组**，所以不会因为装能力
   * 把前缀缓存整段作废；目录和 schema 都作为 tool 结果出现在对话尾巴。 */
  {
    name: 'find_capability',
    description:
      '当前工具做不了某件事时，先用它查能力目录（内置优先，其次你批准过的 MCP）。' +
      '本地目录没有覆盖时，它还会**联网找 2~4 个 MCP 候选**（标「未验证」），把来源、包名、需要的 key 一起给你。' +
      '它会返回短名单（id + 一句话 + 状态），由你判断哪个合适；候选不是安装好的，要老大确认后才装。' +
      '**不要自己 npx / 下载 / 安装**。' +
      '内置能力优先：能用 read_document / computer / web_search 解决的，不要装东西。',
    parameters: {
      type: 'object',
      properties: {
        need: { type: 'string', description: '要解决什么，例如「读扫描版 PDF 的文字」' },
        kind: { type: 'string', enum: ['builtin', 'mcp'], description: '只看某一类；不传就都看' },
        limit: { type: 'integer', description: '最多返回几条，默认 20' },
      },
      required: ['need'],
    },
    risk: 'low',
    timeout_ms: 60000,
    handler: async (args) => {
      if (!CAPABILITY) return { ok: false, text: '这个外壳没接能力目录。' };
      let r;
      try {
        r = await CAPABILITY.find(String((args && args.need) || '').trim(), {
          kind: args && args.kind,
          limit: args && args.limit,
        });
      } catch (e) {
        return { ok: false, text: '查能力目录时出错：' + String((e && e.message) || e) };
      }
      return { ok: !!r.ok, text: (r && r.text) || '目录里没有结果。' };
    },
  },

  {
    name: 'describe_capability',
    description:
      '拿到能力 id 后，用它看这个能力具体有哪些工具、参数 schema 是什么。' +
      '内置能力会告诉你「直接调用哪个内置工具，不用 capability_call」；' +
      '网上候选要先 install_capability；已批准的 MCP 会在这里**按需挂载**（可能等几秒）。' +
      '挂载失败会说明原因；不要假装已经挂上。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'find_capability 返回的能力 id' },
      },
      required: ['id'],
    },
    risk: 'low',
    timeout_ms: 60000,
    handler: async (args, ctx) => {
      if (!CAPABILITY) return { ok: false, text: '这个外壳没接能力目录。' };
      let r;
      try {
        r = await CAPABILITY.describe(String((args && args.id) || '').trim(), ctx || {});
      } catch (e) {
        return { ok: false, text: '查看能力时出错：' + String((e && e.message) || e) };
      }
      return { ok: !!r.ok, text: (r && r.text) || '没有结果。' };
    },
  },

  {
    name: 'capability_call',
    description:
      '调用一个 MCP 能力里的具体工具。capability 必须是目录里的 id，tool 必须是 describe_capability 列出的工具名，' +
      'args 是参数对象。**内置能力不要走这里** —— 直接调用 read_document / computer 这些内置工具。' +
      '调用失败会返回 MCP 的原始错误；照着改参数，不要换个名字乱试。',
    parameters: {
      type: 'object',
      properties: {
        capability: { type: 'string', description: '能力 id，例如 pdf-ocr' },
        tool: { type: 'string', description: '工具名，例如 ocr_pdf' },
        args: { type: 'object', description: '工具参数对象，按 describe_capability 的 schema 填', additionalProperties: true },
      },
      required: ['capability', 'tool'],
    },
    risk: 'low',
    timeout_ms: 120000,
    handler: async (args, ctx) => {
      if (!CAPABILITY) return { ok: false, text: '这个外壳没接能力目录。' };
      let a = args && args.args;
      if (typeof a === 'string' && a.trim()) {
        try { a = JSON.parse(a); } catch (e) {
          return { ok: false, text: 'args 不是合法 JSON：' + String(e.message || e) };
        }
      }
      if (a !== undefined && (a === null || typeof a !== 'object' || Array.isArray(a))) {
        return { ok: false, text: 'args 得是一个对象。' };
      }
      let r;
      try {
        r = await CAPABILITY.call(
          String((args && args.capability) || '').trim(),
          String((args && args.tool) || '').trim(),
          a || {},
          ctx || {},
        );
      } catch (e) {
        return { ok: false, text: '调用能力时出错：' + String((e && e.message) || e) };
      }
      return { ok: !!r.ok, text: (r && r.text) || '没有输出。' };
    },
  },

  {
    name: 'propose_capability',
    description:
      '目录里没有合适能力时，提议安装一个具体的 MCP。**必须固定版本**（不能 latest），command 只能是 npx / uvx，' +
      'args 里必须出现「包名@版本」。提交后会弹给老大选「只这次 / 以后都用 / 不装」；' +
      '**只有他同意才会安装**，同意后程序会写本地能力目录并挂载。' +
      '不要在这之前声称已安装；被拒绝就换方案或如实说做不了。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '能力 id，小写字母开头，例如 pdf-ocr' },
        title: { type: 'string', description: '一句人话标题' },
        solves: { type: 'string', description: '能解决什么，用顿号/逗号分几条' },
        tags: { type: 'string', description: '检索标签，逗号分隔，例如 pdf,ocr,scan' },
        package: { type: 'string', description: '包名，例如 @scope/pdf-ocr-mcp' },
        version: { type: 'string', description: '固定版本，例如 1.2.3；不能 latest' },
        command: { type: 'string', enum: ['npx', 'uvx'], description: '启动方式' },
        args: { type: 'array', items: { type: 'string' }, description: '启动参数；必须包含 包名@版本' },
        risk: { type: 'string', enum: ['low', 'medium', 'high'], description: '风险等级' },
        why: { type: 'string', description: '为什么需要它（给人看）' },
      },
      required: ['id', 'title', 'package', 'version', 'command', 'args'],
    },
    risk: 'medium',
    timeout_ms: 120000,
    handler: async (args, ctx) => {
      if (!CAPABILITY) return { ok: false, text: '这个外壳没接能力目录。' };
      const spec = {
        id: args && args.id,
        title: args && args.title,
        kind: 'mcp',
        solves: args && args.solves,
        tags: args && args.tags,
        package: args && args.package,
        version: args && args.version,
        command: args && args.command,
        args: args && args.args,
        risk: args && args.risk,
        why: args && args.why,
      };
      let r;
      try {
        r = await CAPABILITY.propose(spec, ctx || {});
      } catch (e) {
        return { ok: false, text: '提议安装时出错：' + String((e && e.message) || e) };
      }
      return { ok: !!r.ok, text: (r && r.text) || '没有结果。' };
    },
  },

  /* 追加在最后：插在中间会让后面的工具 schema 整体后移、前缀缓存整段作废 */
  {
    name: 'install_capability',
    description:
      '安装并挂载 find_capability 返回的候选（网上发现或已批准但还没挂载的 MCP）。' +
      '它会弹「只这次 / 以后都用 / 不装」让老大确认；需要 API key 的会先要求配置环境变量，不会把 key 暴露给你。' +
      '**只有确认后才会真的安装**；不要自己 npx，也不要假装已经装好。' +
      '装完用 describe_capability 看工具名和参数，再 capability_call。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'find_capability 返回的候选 id' },
      },
      required: ['id'],
    },
    risk: 'medium',
    timeout_ms: 120000,
    handler: async (args, ctx) => {
      if (!CAPABILITY) return { ok: false, text: '这个外壳没接能力目录。' };
      let r;
      try {
        r = await CAPABILITY.install(String((args && args.id) || '').trim(), ctx || {});
      } catch (e) {
        return { ok: false, text: '安装能力时出错：' + String((e && e.message) || e) };
      }
      return { ok: !!r.ok, text: (r && r.text) || '没有结果。' };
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

/* 发给 API 的形状：**只留模型该看见的**。handler / risk / timeout 留在本地。
 * computer 是受总开关控制的：没打开时根本不发给模型（不是发过去再拒绝）——
 * 模型看不见就不会去试，也不会在描述里留下「她本来能操作电脑」的错觉。 */
function toApiTools(list) {
  const src = (list || allTools()).filter((t) => COMPUTER_ON || t.name !== 'computer');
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
  setShotBackend, setVisionBackend, setMemoryBackend, setOpenUrlBackend,
  setComputerBackend, setScreenInfoBackend, setComputerUseEnabled, isComputerUseEnabled,
  setDocumentPdfBackend, setCapabilityGateway,
  registerDynamic, allTools, setSearchBackend,
  globToRegExp, walkFiles, MAX_CMD_TIMEOUT_S, projectRules,
};
