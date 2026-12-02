/* ===========================================================================
 * 工具安全闸 —— 谁来自动跑、谁必须先问老大、谁连问都不问直接拒
 *
 * ## 为什么单独一个文件，而且是纯函数
 *
 * 安全判定必须能**单独测**：不用起 Electron、不用真跑一条命令，只喂
 * `{program, args}` 进去，看它判成哪一档。这样「del /f /s」被拦这种事
 * 是 `npm test` 里的一个断言，而不是某次老大真点错了才发现。
 *
 * ## 三档，对应三种结局
 *
 *   blocked —— 直接拒，**连确认都不弹**。把理由回给模型，让它换条路。
 *              （弹了确认就等于给了老大一个"点错一次就没了"的机会）
 *   low     —— 只读命令 + 老大明确放开的"动手"类，直接跑，气泡上露一句。
 *   medium  —— 其余一切，**必须弹确认**，且给老大看完整 argv。
 *
 * ## 老大把边界放开了（五条全选），low 这一档因此变厚了
 *
 * 原来 low 只装"跑一万次也不改变机器状态"的只读命令。现在的 low 还包括：
 *
 *   1. `mkdir` / `md` —— 但**只能在 workspace 里**，跑到外面去仍然是 medium。
 *   2. `copy` / `move` —— 源和目标**都得在 workspace 里**。跨出去就 medium，
 *      因为 move 出界等于"把这个文件搬走"，和删掉没区别。
 *   3. `node <脚本>` —— 但脚本文件**必须在 workspace 里**。
 *      ⚠️ `node -e` / `-p` 仍然 medium：内联代码没有文件可审，
 *      而文件她写了老大随时能打开看。这条区分是有意的，不是漏了。
 *   4. `powershell -File <内置脚本>` —— 只认 `agent/ps/` 下那几个固定脚本
 *      （目前就 monitor-off.ps1 熄屏）。任意路径都会被 exec.js 改写成
 *      我们自己那份，所以"传个别的同名脚本进来"是无效的。
 *
 * 这些口子**不改变**的：`del` 仍是 medium（删文件要问）；`/f /s /q` 仍 blocked；
 * `cmd` / `rundll32` / `reg` / `sc` / `taskkill` 仍 blocked。
 *
 * ## powershell：从"见到名字就拒"改成"两扇窄门"
 *
 * powershell 原来在 HARD_BLOCK 里。放开的代价是它几乎等于无限制，
 * 所以没有整体放开，只开了两扇门：
 *
 *   · `-File <白名单脚本>` → low。脚本内容是我们写的、固定的。
 *   · `-Command <只读 cmdlet>` → **medium，仍然弹窗**。只放 Get-* / Test-Path
 *     那一类，且不许出现 `()` `$` `{}` 子表达式和 `&` `.` 调用运算符。
 *   · `-EncodedCommand` → blocked。base64 看不出里面是什么，这不是判断标准。
 *
 * 换句话说：**powershell 永远不会在老大没点头的情况下跑任意代码。**
 * 想看 Windows 上的东西（Get-Process / Get-Service）会弹一次窗，
 * 但老大点了「这一轮都行」之后，这一类就不再烦他。
 *
 * ## ⚠️ 两条执行通道，以及为什么必须有第二条
 *
 * 理想情况是永远 `shell:false`，参数一个字节都不被解释。但有个硬事实：
 * **`dir` / `type` / `echo` / `mkdir` / `del` 这些不是 exe，是 cmd 的内置函数**。
 * `shell:false` 下 spawn('dir') 直接 ENOENT —— 老大说「看看桌面上有什么」
 * 她就什么也办不成。把所有内置命令都划走，这个工具就废了一半。
 *
 * 所以分两条：
 *
 *   1. `direct`（默认）—— 真 exe（node / npm / git / where / tasklist / powershell …），
 *      `shell:false`，参数原样进出，零解释。
 *   2. `shellwrap` —— **只对 CMD_BUILTIN 这一小撮名字**，走
 *      `"$COMSPEC" /d /c "chcp 65001>nul & name "arg1" "arg2""`。代价是进了
 *      cmd 的世界，于是必须额外守住一件事：**参数里不许有任何 shell 元字符**
 *      （`& | < > ^ % ! 引号 换行`）。`del a.txt & format c:` 里的 `&`
 *      会把后半句变成一条新命令，这是唯一真正危险的缝。
 *
 * 每个**参数**在我们这边自己加引号，所以模型给不了引号，也就给不了
 * 「提前闭合引号再接一条命令」。**程序名反而不加引号** —— 加了 cmd 会把它
 * 当成外部程序去 PATH 里找，内置命令就全废了（exec.js 里那一行有注释）。
 *
 * ## ⚠️ 这个文件保证什么、不保证什么
 *
 * **保证**：上面两条通道的语义；黑名单程序名进不来（带全路径 / 大写 /
 * `.exe` 也绕不过，`progName` 会归一化）；`env` 是白名单，不含任何 API key；
 * workspace 夹紧会挡掉 `..` 和 AppData 那一类目录。
 *
 * **不保证**：这些判定**不防住一个存心作恶的程序**。老大点「给」放行
 * `node evil.js` 之后，那个 node 进程能做的事和一个终端里敲它完全一样 ——
 * 能读写整块磁盘、能联网。这里的白/黑名单是**减少误炸**，不是沙箱。
 * 说它是沙箱就是界面上说的和实际发生的不是一回事。
 *
 * 特别是：workspace 现在放在 `C:\Users\qgsb-`，**整个用户目录**。
 * 也就是说她的读写范围包含了桌面、下载、文档、图片，但 AppData 被
 * `DENY_UNDER` 挡在外面（配置文件里躺着加密后的 key，没必要让她碰）。
 * ========================================================================= */
'use strict';

const path = require('path');
const os = require('os');
const fs = require('fs');

/* 参数上限：不是为了防溢出，是为了防「一条命令塞 200 个参数」把确认框刷成一屏 */
const MAX_ARGS = 24;
const MAX_ARG_LEN = 512;

/* workspace 里**不许碰**的子目录（相对路径首段，小写比对）。
 * AppData 里有配置和缓存，key 就躺在里面 —— 老大要的是"下载/文档/图片能读"，
 * 不包括这些。挡在这里而不是靠模型自觉。 */
const DENY_UNDER = new Set(['appdata', '.ssh', '.gnupg', 'ntuser.dat', 'ntuser.ini']);

/* cmd 内置命令：没有对应的 exe，必须走 shellwrap 才跑得起来。
 * 这份名单同时也是**白名单** —— 不在里面的东西绝不会被塞进 cmd。 */
const CMD_BUILTIN = new Set([
  'dir', 'type', 'echo', 'ver', 'vol', 'date', 'time', 'cls', 'set',
  'mkdir', 'md', 'copy', 'move', 'del', 'erase', 'rd', 'rmdir',
]);

/* shell 元字符：进了 cmd 之后这些会被解释，一律不许出现在参数里。
 * `%` 是变量展开（%PATH%）、`!` 是延迟展开、`^` 是转义符，都算。 */
const META_RE = /[&|<>^%!"\r\n\t]/;

/* 程序名归一化：去引号、去路径只留文件名、去扩展名、转小写。
 *   "C:\\Windows\\System32\\cmd.exe" → "cmd"
 * 这一步必须做，否则换个写法（带全路径 / 大写 / 带 .exe）就绕过黑名单了。 */
function progName(p) {
  let s = String(p || '').trim().replace(/^["']|["']$/g, '');
  s = s.split(/[\\/]/).pop() || s;
  return s.toLowerCase().replace(/\.(exe|com)$/, '');
}

/* 脚本类一律拒。理由：.bat/.cmd/.ps1 里面藏了什么，判不出来 ——
 * 判不出来的东西不能靠"弹个确认"糊过去，老大看不懂也一样会点「给」。
 * ⚠️ powershell 的 `-File` 通道是**例外**：那里只认 agent/ps/ 下我们自己写的
 * 固定脚本，路径由 exec.js 改写，模型给不了自己的 .ps1。 */
const SCRIPT_EXT = /\.(bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|hta|scr|msi|reg)$/i;

/* 硬黑名单：这些程序本身就是"改系统 / 清数据 / 起别的 shell"。
 * 不是"危险参数才拒"，是**见到名字就拒** —— 它们没有一个安全的常用用法。
 *
 * ⚠️ powershell / pwsh 已经从这份名单里移走了，改走下面的"两扇窄门"。
 * 挪走的是名字，不是戒备：门窄到只有固定脚本和只读 cmdlet。 */
const HARD_BLOCK = new Set([
  // 抹盘 / 分区
  'format', 'diskpart', 'diskperf', 'mkfs', 'fdisk', 'dd',
  // 关机 / 重启 / 注销
  'shutdown', 'logoff',
  // 注册表 / 启动项 / 引导
  'reg', 'regedit', 'bcdedit', 'bootrec', 'msconfig',
  // 权限 / 加密 / 所有权
  'cipher', 'cacls', 'icacls', 'takeown', 'attrib', 'subinacl',
  // 计划任务 / 服务 / 账户 / 网络配置
  'schtasks', 'sc', 'net', 'net1', 'wmic', 'netsh',
  // 起 shell / 执行任意脚本
  // ⚠️ curl / wget 2026-11 从硬拦降到 medium：它们能下载、能发请求，但不至于
  //    像 format / reg 一样一碰就回不来。需要用时让老大点一次头即可。
  'cmd', 'wscript', 'cscript', 'mshta',
  'rundll32', 'regsvr32', 'msiexec', 'bitsadmin', 'certutil',
  // 进程终止：她能把自己这个桌面外壳一起 kill 掉
  'taskkill', 'tskill', 'pkill', 'killall',
]);

/* 递归/强制删除这类**参数**才致命：`del a.txt` 和 `del /f /s /q C:\*` 差着一条命。
 *
 * ⚠️ 2026-02 修：原来只认「一个字母」的形状（/^[/-](s|f|q|r|a|p|d)$/），
 * 于是 `rm -rf x` 里的 `-rf` 谁都不匹配，被判成普通删除、混进 medium ——
 * 一个组合开关就把递归删除的警报绕过去了。现在先认形状，再按字母逐个判。 */
const DEL_LIKE = new Set(['del', 'erase', 'rd', 'rmdir', 'rm']);
const DEADLY_SHAPE = /^[/-][a-z]{1,6}$/i;
const DEADLY_LETTER = /[sfqrapd]/i;
/* 老名字留着：外面按形状用的地方不受影响 */
const DEADLY_FLAG = DEADLY_SHAPE;

/* 建目录 / 复制移动：名字进 low 的前提是**路径全在 workspace 里**（见 classify） */
const MKDIR_LIKE = new Set(['mkdir', 'md']);
const COPY_LIKE = new Set(['copy', 'move']);

/* 开关长这样：/y、/b、-v。判路径时要把它剔掉，否则 /y 会被当成一个文件名。 */
const SWITCH_RE = /^[/-][a-z]+$/i;

/* powershell 里"删东西"的那几个 cmdlet / 别名。
 * `ri` 是 Remove-Item 的官方别名；`rd` / `del` 在 PowerShell 里也认。 */
const PS_DEL = /\b(remove-item|remove-itemproperty|clear-content|ri|rd|rmdir|del|erase)\b/i;

/* 从 powershell 的 -Command 里把"要删的那些东西"抠出来：
 * 按 `;` `|` 切段，丢掉开关（`-Recurse`）和 cmdlet 名本身。 */
function psTargets(body) {
  const out = [];
  const segs = String(body || '').split(/[;|]/);
  for (const seg of segs) {
    for (const t of seg.trim().split(/\s+/).filter(Boolean)) {
      if (t.startsWith('-')) continue;
      if (/^(remove-item|remove-itemproperty|clear-content|ri|rd|rmdir|del|erase)$/i.test(t)) continue;
      out.push(t.replace(/^["']|["']$/g, ''));
    }
  }
  return out;
}

/* 这条路径是不是"一整片地方"而不是"一个东西"：盘符根（D:\）或整个用户目录。
 *
 * 为什么只留这两条：老大要去掉的是 workspace 那道夹子，不是把命交出去。
 * `rd /s /q D:\` 和 `rd /s /q C:\Users\qgsb-` 都不是"删一个东西"，
 * 一旦回「给」就再也回不来了 —— 而他要删的东西永远长得比这个具体。 */
function isFatalTarget(p, cwd) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return false;
  let abs;
  try { abs = path.resolve(cwd || process.cwd(), s); } catch (e) { return false; }
  if (abs === path.parse(abs).root) return true;
  let home = '';
  try { home = os.homedir(); } catch (e) { home = ''; }
  if (home && abs.toLowerCase() === path.resolve(home).toLowerCase()) return true;
  return false;
}

/* 这个参数是不是**致命开关**：形状像开关（/s、/q、-rf），并且字母里带
 * s（子目录）/ f（强制）/ q（静默）/ r（递归）/ a（属性、全部）/ p / d。
 * `del /b` 不致命；`rm -rf` 致命。 */
function isDeadlySwitch(x) {
  const s = String(x == null ? '' : x).trim();
  return DEADLY_SHAPE.test(s) && DEADLY_LETTER.test(s.slice(1));
}

/* 剥掉参数外面**成对包裹的双引号**。
 *
 * 为什么要有这一步：模型给含空格的路径时爱自己套引号（`"我的 文件夹"`），
 * 而 META_RE 对 `"` 是一律拒的 —— 于是「删一个带空格的文件夹」这件正常事
 * 连问都不问就被挡了，老大看到的就是「权限被拦了」。
 *
 * 敢剥的理由：只在**整段被同一对双引号包住、且里面不含任何元字符**时才剥；
 * 剥完的值后面还会过一遍 META_RE，并且 exec 的 quoteArg 会按需重新加引号
 * —— 引号变成我们自己决定加不加，而不是照抄模型写的。
 * 单引号不剥：cmd 不把它当引号，它就是文件名里的合法字符。 */
function unwrapQuote(x) {
  const s = String(x == null ? '' : x);
  if (s.length < 2 || s[0] !== '"' || s[s.length - 1] !== '"') return s;
  const inner = s.slice(1, -1);
  if (META_RE.test(inner)) return s;
  return inner;
}

/* ------------------------------------------------------- powershell 的两扇门 */

/* 内置固定脚本。只有这几个名字能进 `-File` 通道，且 exec.js 会把路径改写成
 * agent/ps/ 下的真文件 —— 所以模型写 `C:\evil\monitor-off.ps1` 也没用，
 * 它最终跑到的是我们那一份。 */
const PS_SCRIPT_DIR = path.join(__dirname, 'ps');
const PS_SCRIPTS = new Set(['monitor-off.ps1']);

function psScriptPath(name) {
  const base = String(name || '').split(/[\\/]/).pop().toLowerCase();
  return PS_SCRIPTS.has(base) ? path.join(PS_SCRIPT_DIR, base) : null;
}

/* 只读 cmdlet 白名单：不带参数的动词 + 常见只读动词。 */
const PS_READ_VERB = /^(get-[a-z]+|test-path|measure-object|select-object|where-object|sort-object|format-[a-z]+|out-string|out-host|convertto-[a-z]+|convertfrom-[a-z]+|write-output|write-host|resolve-path|join-path|split-path)$/i;

/* 明确危险的东西：写一眼就拒，不必再往下判。 */
const PS_DANGER = /(\biex\b|invoke-expression|invoke-command|invoke-webrequest|invoke-restmethod|downloadstring|add-type|new-object|start-process|stop-process|set-executionpolicy|remove-item|\bdel\b|\brm\b|\breg\s+add|schtasks|\bnet\s+user|\bset-item)/i;

/* 子表达式 / 变量 / 调用运算符：这些都是"把别的命令拼出来"的手段。
 * `[` `]` 也挡 —— 通配符用不了，但换来的是一条干净的边界，值得。 */
const PS_EXPR = /[()${}[\]]|&\s*[\w$.]|\.\s*[A-Za-z_]\w*\s*\(/;

/**
 * `powershell -Command` 后面那一段是不是只读查询。
 * 按 `;` 和 `|` 切成段，每段首词都必须在只读白名单里。
 * 注意：这里返回 true 也**只是 medium**，还得老大点头 —— 它是"减少弹窗噪音"，
 * 不是"放行依据"。真正的保证在弹窗那一步。
 */
function isSafePsBody(body) {
  const s = String(body || '').trim();
  if (!s) return false;
  if (PS_DANGER.test(s)) return false;
  if (PS_EXPR.test(s)) return false;
  const segs = s.split(/[;|]/).map((x) => x.trim()).filter(Boolean);
  if (!segs.length) return false;
  return segs.every((seg) => {
    const verb = String(seg.split(/\s+/)[0] || '');
    return PS_READ_VERB.test(verb);
  });
}

/* node -e 的内联代码里出现这些字样 = 它会碰文件 / 起别的进程 / 联网。
 * 纯算日期、算数、拼字符串都不会命中，所以那类代码直接跑、不弹窗。
 * 宁可多弹一次（误判成危险），也不能把 rm 之类的字眼放过去。 */
const NODE_INLINE_DANGER =
  /\b(require|import\(|fs\.|child_process|execsync|exec|spawn|fork|eval|unlink|rmSync|rmdir|rename|writeFile|appendFile|createWriteStream|copyFile|openSync|mkdir|chmod|process\.|http|https|fetch|net\.|socket|zlib|dgram)\b/i;

/* 只读白名单：程序 → 参数判据。返回 true 才归 low。
 * 判据是「跑一万次也不会改变这台机器的状态」，不是「跑起来快不快」。 */
const READONLY = {
  /* dir 全放行：/b 只是窄、/s 只是慢。慢有超时兜底（20 秒杀掉），
   * 但不能因为"可能慢"就把它降成要弹窗 —— 那是老大最常让人干的事。 */
  dir: () => true,
  type: (a) => a.length >= 1,
  echo: () => true,
  ver: () => true,
  vol: () => true,
  cls: () => true,
  set: () => true,          // 只打印环境变量（buildEnv 白名单里没有 key）
  /* 常用只读查询：2026-11 按「命令行的限制别太多」放开的一批。
   * 它们只读、不写盘、不起别的进程 —— 慢的由 20 秒超时兜底。 */
  findstr: (a) => a.length >= 1,
  find: (a) => a.length >= 1,
  tree: () => true,
  more: (a) => a.length >= 1,
  fc: (a) => a.length >= 2,
  ping: (a) => a.length >= 1,
  nslookup: (a) => a.length >= 1,
  netstat: () => true,
  tracert: (a) => a.length >= 1,
  date: (a) => a.length === 0,                            // date 带参数会改系统时间
  time: (a) => a.length === 0,
  where: () => true,
  tasklist: () => true,
  ipconfig: () => true,
  systeminfo: () => true,
  whoami: () => true,
  hostname: () => true,
  /* npm：只读那几种之外，把老大开发时天天要用的也放进来了。
   * install 会写 node_modules（那不是老大的文档，是包自己的地盘），
   * run 跑的是他自己 package.json 里的脚本 —— 每次都弹一遍纯属噪音。 */
  npm: (a) => [
    'ls', 'list', 'view', 'outdated',
    'install', 'i', 'ci', 'run', 'run-script', 'test', 'start', 'uninstall', 'rm', 'update',
  ].includes(String(a[0] || '').toLowerCase()),
  python: (a) => a.length === 1 && /^--?v(ersion)?$/.test(String(a[0])),
  py: (a) => a.length === 1 && /^--?v(ersion)?$/.test(String(a[0])),
  node: (a) => a.length === 1 && /^(-v|--version)$/.test(String(a[0])),
  git: (a) => {
    const sub = String(a[0] || '').toLowerCase();
    if (['status', 'log', 'diff', 'show', 'remote', 'rev-parse', 'blame', 'shortlog'].includes(sub)) return true;
    /* git config 能写、git branch -D 能删 —— 只放行"看一眼"的那几种 */
    if (sub === 'config') return a.length >= 2 && /^--(get|list)$/i.test(String(a[1] || ''));
    /* clean / reset 会删文件、丢掉没提交的改动 —— 归"删除"，留在 medium。 */
    if (sub === 'clean' || sub === 'reset') return false;
    if (sub === 'branch') return !a.some((x) => /^-[dDmM]$/.test(x));
    /* 日常开发的写操作：原来全归 medium，等于老大每提一次代码就挨一次弹窗。
     * git clean / reset 不在这里 —— 它们会真的删掉工作区里的文件。 */
    if (['add', 'commit', 'push', 'pull', 'fetch', 'clone', 'checkout', 'switch',
      'stash', 'merge', 'rebase', 'tag', 'init', 'mv', 'restore'].includes(sub)) return true;
    return false;
  },
};

/**
 * 路径是不是落在 workspace 里（并且不在 AppData 那一类敏感目录下）。
 * ws 为空 → 一律 false（没设工作文件夹时，任何"在文件夹里"的判断都不成立）。
 */
function insideWorkspace(ws, p) {
  if (!ws) return false;
  const abs = path.resolve(ws, String(p === undefined || p === null ? '' : p));
  const rel = path.relative(ws, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const first = rel.split(/[\\/]/)[0].toLowerCase();
  return !DENY_UNDER.has(first);
}

/* 目标是不是一个**已经存在的文件**。
 * copy 到一个已存在的目录 = 往里放新文件，不算覆盖；只有目标是文件才盖得掉东西。 */
function fileExists(p) {
  if (!p) return false;
  try { return fs.statSync(p).isFile(); } catch (e) { return false; }
}

/**
 * 判一档。
 * @param {{program:string, args?:string[]}} cmd
 * @param {{workspace?:string, cwd?:string, free?:boolean}} [ctx]
 *        workspace 用来判"路径在不在文件夹里"（不传 → 路径相关的放宽全不生效，保守回 medium）。
 *        free 不传就跟模块级放开开关走（见 setFreeAll）。
 * @returns {{risk:'blocked'|'low'|'medium', why:string, mode:'direct'|'shellwrap'}}
 */
/* ---------------------------------------------------------------- 放开模式
 * 老大的右键菜单里两档：「正常」和「完全放开」。放开的意思是**连 blocked 都不拦** ——
 * 不只是"不问"，是那些原本直接拒掉的东西（format、cmd、taskkill、通配符删除、
 * 盘符根、AppData…）也照样交出去跑。
 *
 * 为什么开关放模块级，而不是每次调用从 ctx.free 传进去：判定的入口有三个
 * （run_command / write_file / 自检脚本），分散着传就一定有一天漏掉一个 ——
 * 漏掉的那个还在偷偷拦，而界面上显示"已放开"，那是最坏的一种状态：
 * 老大以为给了，实际没给，还找不到原因。
 *
 * 降级成 medium 而不是 low：medium 仍会走一次审批回调，而 main.js 在放开模式下
 * 让审批**立即通过**。于是"拦"和"问"由同一个开关管，不会出现一边通一边堵。
 * why 原样留着（加上"放开模式，照跑"），出了事还能说清当时判的是什么。 */
let FREE_ALL = false;
function setFreeAll(v) { FREE_ALL = !!v; return FREE_ALL; }
function isFreeAll() { return FREE_ALL; }

function classify(cmd, ctx) {
  const raw = String((cmd && cmd.program) || '').trim();
  const args = Array.isArray(cmd && cmd.args) ? cmd.args.map((x) => String(x)) : [];
  const ws = (ctx && ctx.workspace) || null;
  /* 相对路径按"她跑命令时站在哪"来解析 —— 和 exec 的 cwd 是同一个值 */
  const cwd = (ctx && ctx.cwd) || process.cwd();
  const inside = (p) => insideWorkspace(ws, p);
  /* ctx.free 显式给了就按它（自检要能单条试），没给就跟全局开关走 */
  const free = ctx && typeof ctx.free === 'boolean' ? ctx.free : FREE_ALL;
  const no = (why, mode) => (free
    ? { risk: 'medium', why: why + '（放开模式，照跑）', mode: mode || 'direct' }
    : { risk: 'blocked', why, mode: mode || 'direct' });

  if (!raw) return no('没给程序名');
  if (SCRIPT_EXT.test(raw)) {
    return no('不接受脚本文件（' + raw + '）—— 里面藏了什么判不出来，让老大自己在终端跑');
  }
  if (args.length > MAX_ARGS) return no('参数太多（' + args.length + ' 个，上限 ' + MAX_ARGS + '）');
  const tooLong = args.find((x) => x.length > MAX_ARG_LEN);
  if (tooLong) return no('有个参数长到不像话（' + tooLong.length + ' 字）');

  const name = progName(raw);
  if (!name) return no('程序名看不懂：' + raw);
  if (HARD_BLOCK.has(name)) {
    return no(name + ' 属于「改系统 / 起别的 shell / 能清数据」这一类，一律不放行');
  }

  /* 走不走 shellwrap，在这里就定下来。 */
  const mode = CMD_BUILTIN.has(name) ? 'shellwrap' : 'direct';
  if (mode === 'shellwrap') {
    const bad = args.find((x) => META_RE.test(x));
    if (bad) {
      return no('参数里有 shell 特殊符号（' + JSON.stringify(bad) + '）—— 这类命令是交给 cmd 跑的，' +
        '带符号就有可能变成第二条命令，不能放行', mode);
    }
  }

  /* ---------------------------------------------------- powershell 的两扇窄门 */
  if (name === 'powershell' || name === 'pwsh') {
    const low = args.map((x) => x.toLowerCase());

    /* -EncodedCommand 是 base64，看不出里面是什么 → 不解码就没有判断依据 */
    if (low.some((x) => x === '-e' || x === '-ec' || x === '-enc' || x === '-encodedcommand' ||
      x.startsWith('-encodedcommand:'))) {
      return no('powershell 的 -EncodedCommand 是 base64 —— 看不出里面是什么，不放行');
    }

    const fi = low.findIndex((x) => x === '-file' || x === '-f');
    if (fi >= 0) {
      const target = args[fi + 1] || '';
      const base = String(target).split(/[\\/]/).pop().toLowerCase();
      if (PS_SCRIPTS.has(base)) return { risk: 'low', why: '跑内置固定脚本 ' + base, mode };
      return no('powershell 只能跑内置脚本，' + (target || '（没给文件）') + ' 不在名单里');
    }

    const ci = low.findIndex((x) => x === '-command' || x === '-c');
    if (ci >= 0) {
      const body = args.slice(ci + 1).join(' ');
      /* 删东西的 cmdlet：和 del / rd 一个待遇 —— 问一声，不是不许。
       * 模型在 Windows 上删文件夹最爱写 Remove-Item -Recurse -Force，
       * 它原来落在 PS_DANGER 里 → blocked → 老大看到的又成了「权限被拦了」。 */
      if (PS_DEL.test(body)) {
        if (/[*?]/.test(body)) {
          return no('powershell 删东西带了通配符（' + body.slice(0, 80) + '）—— 一下删一批，不是老大要的那一个');
        }
        const tgt = psTargets(body);
        if (!tgt.length) {
          return no('powershell 说删东西，却看不出删哪个：' + body.slice(0, 80));
        }
        const fatal = tgt.find((p) => isFatalTarget(p, cwd));
        if (fatal) {
          return no('目标看着是 ' + fatal + '（整块盘 / 整个用户目录）—— 老大你自己来');
        }
        return { risk: 'medium', why: '删掉 ' + tgt.join(' ') + '（删了不能恢复）', mode };
      }
      if (isSafePsBody(body)) {
        return { risk: 'medium', why: 'powershell 只读查询（要点一次头，点「这一轮都行」之后就不再问）', mode };
      }
      return no('这条 powershell 不在只读白名单里：' + body.slice(0, 120));
    }

    return { risk: 'medium', why: 'powershell（没带 -Command / -File）', mode };
  }

  /* ---------------------------------------------------- explorer / start
   * explorer：打开文件夹 / 网址是低风险的窗口动作；打开文件会交给系统默认程序，
   * 可能执行 .exe，所以仍然 medium（问一次）。
   * start：只放行“打开一个 http(s) 网址”（tools.js 会直接走 open_url）；
   * 其余形式等于任意程序启动器，仍然拦。 */
  if (name === 'explorer') {
    const target = args.find((x) => x && !/^[/-]/.test(x)) || '';
    if (!target) return { risk: 'low', why: '打开资源管理器', mode };
    if (/^https?:\/\//i.test(target)) return { risk: 'low', why: '在默认浏览器里打开网址', mode };
    const abs = path.resolve(cwd, target);
    try {
      if (fs.statSync(abs).isDirectory()) return { risk: 'low', why: '打开文件夹', mode };
    } catch (e) { /* 不存在就按未知目标处理 */ }
    return { risk: 'medium', why: 'explorer 打开文件 / 未知目标（会交给系统默认程序）', mode };
  }

  if (name === 'start') {
    /* 只放行“打开一个网址”：`start https://…` 或 cmd 常见的 `start "" "https://…"` */
    const urlArgs = args.filter((a) => /^https?:\/\//i.test(a));
    const others = args.filter((a) => a !== '' && !/^https?:\/\//i.test(a));
    if (urlArgs.length === 1 && others.length === 0) {
      return { risk: 'low', why: '在默认浏览器里打开网址', mode };
    }
    return no('start 可以启动任意程序；打开网页用 open_url（或 start 一个 http(s) 网址），启动程序请直接写程序名');
  }

  /* curl / wget：从硬拦降到“问一次”。它们能下载、能发请求，但不至于像 format
   * 一样一碰就回不来 —— 需要用时让老大点头，而不是直接判死。 */
  if (name === 'curl' || name === 'wget') {
    return { risk: 'medium', why: '联网下载 / 发送请求（会碰网络和磁盘）', mode };
  }

  if (DEL_LIKE.has(name)) {
    const paths = args.filter((x) => !SWITCH_RE.test(x)).map(unwrapQuote);
    const deadly = args.filter(isDeadlySwitch);
    const flagTxt = deadly.join(' ');

    /* 不带致命开关（`del a.txt` / `rd 空目录`）：问一次。 */
    if (!deadly.length) return { risk: 'medium', why: '删除操作', mode };

    /* ---- 带 /s /q /rf 的删除：问一声，不再看在哪 ------------------------
     * 2026-02 老大第三次拍板：「不要固定在工作区了，删除权限给出来，别再设
     * 那么多限制了」。前两版都把目标夹在 workspace 里，后果是她要删
     * D:\company\ai-agentDemo\new1\cli、而工作夹是 C:\Users\qgsb-，
     * 于是判成「界外 → 硬拒」，她只能说「你自己右键删」——严过头等于功能不存在。
     *
     * 现在剩下的三条都不是"权限"，而是"这条命令看不出删的是什么"：
     *   · 没给目标（`rd /s`）—— 判不出会删掉什么；
     *   · 通配符（`del *`）—— 一下删一批，不是一个东西；
     *   · 整块盘 / 整个用户目录 —— 那不是删东西，是把这片地方抹掉。
     * 其余一律 medium：问老大一声，他回「给」就真删。 */
    if (!paths.length) {
      return no(name + ' 带了 ' + flagTxt + ' 却没给删哪个 —— 判不出它会删掉什么', mode);
    }
    if (paths.some((p) => /[*?]/.test(p))) {
      return no(name + ' 带了通配符（' + paths.join(' ') + '）—— 一下删掉的是一批，不是一个东西', mode);
    }
    const fatal = paths.find((p) => isFatalTarget(p, cwd));
    if (fatal) {
      return no('目标是 ' + fatal + '（整块盘 / 整个用户目录）—— 抹掉的是整片地方，老大你自己来', mode);
    }
    return {
      risk: 'medium',
      why: '连子目录一起删掉 ' + paths.join(' ') + '（删了不能恢复）',
      mode,
    };
  }

  /* 建目录：路径都在 workspace 里就免问。跑到外面去还是要问一次。 */
  if (MKDIR_LIKE.has(name)) {
    const paths = args.filter((x) => !SWITCH_RE.test(x));
    if (paths.length && paths.every(inside)) {
      return { risk: 'low', why: '在工作文件夹里建目录', mode };
    }
    return { risk: 'medium', why: '建目录（目标在工作文件夹外面）', mode };
  }

  /* 复制 / 移动：源和目标都得在 workspace 里。出界就等于"把文件搬走"。
   * 目标**已经存在**也要问一次 —— 那就是覆盖，旧内容被盖掉就没了。
   * 老大定的规矩（2026-12）：只有「覆写」和「删除」值得弹窗，其余别烦他。 */
  if (COPY_LIKE.has(name)) {
    const paths = args.filter((x) => !SWITCH_RE.test(x));
    const allIn = paths.length >= 2 && paths.every(inside);
    const dst = allIn ? path.resolve(ws, paths[paths.length - 1]) : '';
    if (allIn && !fileExists(dst)) {
      return { risk: 'low', why: '在工作文件夹里复制/移动（不覆盖已有文件）', mode };
    }
    if (allIn) {
      return { risk: 'medium', why: '这一步会盖掉已经存在的 ' + paths[paths.length - 1], mode };
    }
    return { risk: 'medium', why: '复制/移动（有路径在工作文件夹外面）', mode };
  }

  const judge = READONLY[name];
  if (judge && judge(args)) return { risk: 'low', why: '只读命令', mode };

  /* node 跑 workspace 里的脚本文件 → 免问。
   *
   * 内联代码（-e / -p）按**内容**分级，不再一律弹窗：
   * 「今天星期几」「算个数」这类纯计算的代码里没有 require、没有 fs、没有进程，
   * 弹一次窗纯属添乱。一旦出现读写文件 / 起进程 / 联网的字样，还是老实问一次。
   *
   * ⚠ 这不是沙箱：字符串能拼出来（'fs' 拆成两半照样能 require），
   * 这里挡的是「模型顺手写错」，不是「有人存心绕过」。真正的边界是
   * HARD_BLOCK 和「删除一律要问」。 */
  if (name === 'node') {
    const a0 = String(args[0] || '');
    const inlineEval = /^(-e|--eval|-p|--print)$/i.test(a0) || /^--(eval|print)=/i.test(a0);
    if (inlineEval) {
      const code = args.slice(1).join(' ');
      if (code && !NODE_INLINE_DANGER.test(code)) {
        return { risk: 'low', why: 'node 跑一段纯计算的内联代码', mode };
      }
      return { risk: 'medium', why: 'node 的内联代码里出现了读写文件 / 起进程 / 联网的字样', mode };
    }
    /* REPL（-i）没有代码可看，进去之后敲什么都行 —— 仍然是 medium。 */
    if (a0 && !a0.startsWith('-') && inside(a0)) {
      return { risk: 'low', why: '跑工作文件夹里的脚本', mode };
    }
    return { risk: 'medium', why: '跑 node 等于跑任意代码', mode };
  }

  return { risk: 'medium', why: '会改动这台机器上的东西', mode };
}

/* 环境变量白名单。
 *
 * ⚠ 这一条是**必须**的，不是讲究：主进程内存里躺着解密后的 DeepSeek Key，
 * 子进程如果继承整份 process.env，模型只要跑一句
 * `node -e "console.log(process.env)"` 就把 key 读出来打进输出、再进聊天记录。
 * 所以这里只放行"跑程序必需的"那些。 */
const ENV_ALLOW = [
  'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'COMSPEC',
  'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'COMPUTERNAME', 'USERNAME',
  'LANG', 'LC_ALL', 'PWD', 'HOME', 'SHELL', 'TERM',
];

function buildEnv(src) {
  const from = src || process.env;
  const out = {};
  for (const k of ENV_ALLOW) {
    if (typeof from[k] === 'string') out[k] = from[k];
  }
  out.NO_COLOR = '1';            // 别让工具的 ANSI 颜色混进聊天记录
  return out;
}

/* 目录夹紧：文件工具用。真要落到盘上的路径必须在这个根里面。
 * 说明白：这里挡的是「参数写错 / 模型犯迷糊」，不是「敌人」——
 * 真要绕，一个软链接就够了，而那时对方已经能在本机建软链接了。
 *
 * workspace 现在放在用户目录下，所以额外挡掉 AppData 那一类（见 DENY_UNDER）：
 * 她读下载、文档、图片都没问题，但没理由去翻配置和密钥缓存。 */
/* 路径判定：文件工具用。
 *
 * ⚠️ 2026-11 老大把边界彻底放开了：read_file / write_file 可以到任意盘任意路径。
 *
 * 为什么要放开：这堵墙**从来就不是安全边界**（挡的是参数写错，不是敌人 ——
 * 一个软链接就绕过去了），夹在用户目录里只是历史残留。而它每天都在制造一个
 * 更实际的问题：模型撞墙后不会改用 run_command 绕，只会得出「这个盘我够不着」，
 * 然后一本正经地编理由拒绝干活。防不住坏事，却把正常活挡住，净负收益。
 *
 * 留下的唯一硬边界是 DENY_UNDER：配置、加密后的 key、ssh 私钥不该被模型翻到。
 * 注意检查的是**整条路径的每一段**而不是相对第一段 —— 现在路径不再有共同的根，
 * 只查第一段等于没查（C:\Users\...\AppData\... 的第一段是 C:）。 */
function resolveInside(root, p) {
  const base = root || os.homedir();
  const abs = path.resolve(base, String(p || '.'));
  const segs = abs.split(/[\\/]+/).filter(Boolean);
  const baseName = (segs[segs.length - 1] || '').toLowerCase();
  for (const s of segs.slice(0, -1)) {
    if (DENY_UNDER.has(s.toLowerCase())) {
      throw new Error('这个目录是特意挡住的（' + s + '），里面是配置和密钥缓存，不给碰');
    }
  }
  if (DENY_UNDER.has(baseName)) {
    throw new Error('这个文件是特意挡住的（' + baseName + '），里面是配置和密钥缓存，不给碰');
  }
  return abs;
}

module.exports = {
  classify, progName, buildEnv, resolveInside, insideWorkspace,
  setFreeAll, isFreeAll,
  isSafePsBody, psScriptPath,
  HARD_BLOCK, READONLY, DEL_LIKE, CMD_BUILTIN, META_RE,
  ENV_ALLOW, MAX_ARGS, MAX_ARG_LEN, SCRIPT_EXT, DEADLY_FLAG,
  MKDIR_LIKE, COPY_LIKE, PS_SCRIPTS, PS_SCRIPT_DIR, DENY_UNDER, unwrapQuote, isDeadlySwitch, isFatalTarget, psTargets,
};
