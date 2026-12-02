/* ===========================================================================
 * 进程执行器 —— 起一个真的进程，然后把它连同子子孙孙一起收干净
 *
 * ## 这个文件里最重要的五件事
 *
 * 1. **`shell: false` 是默认，也是常态。** 除了 guard.js 里那一小撮 cmd 内置
 *    命令（它们没有 exe，不起 cmd 就跑不了），参数永远是原样交给程序的。
 *
 * 2. **中文 Windows 上 cmd 输出是 GBK。** 直接按 utf8 解码会得到一串乱码方块，
 *    模型看到的是垃圾、老大看到的是垃圾。所以 shellwrap 通道里先 `chcp 65001`
 *    把代码页切到 UTF-8 再跑命令。这一条不做，`dir` 的输出就废了。
 *
 * 3. **超时/取消必须自己杀进程树。** 调用方等不及了走掉，子进程照样在跑 ——
 *    那个"我们已经不等了"和"它真的停了"是两件事。所以这里监听 signal，
 *    触发时 `taskkill /T /F` 整棵树，然后 **`await close`** 才算数。
 *
 * 4. **输出留尾巴，不留头。** 命令输出里有用的东西（报错、失败的那一步）
 *    几乎都在最后，前面往往是进度条和「正在下载」。所以滚动保留末尾 64KB，
 *    并且**明写丢了多少**，模型才知道自己没看到开头。
 *
 * 5. **shellwrap 必须用 `windowsVerbatimArguments`。** 见下面那一大段 ——
 *    这是本项目踩得最深的一个坑。
 *
 * ## ⚠️ 坑一：为什么 shellwrap 非开 verbatim 不可
 *
 * Node 在 Windows 上拼命令行时，对含空格的参数加 `"`，对参数内部的 `"` 用
 * **`\"` 转义**。那是 C 运行库的规矩，**cmd 不认 `\"`**。
 * 于是我们自己写了 `dir "/b"`，Node 递过去变成 `"…dir \"/b\""`，
 * cmd 一看就报「指定的路径无效」—— 而且这个错误还是 GBK 乱码，查起来极难受。
 *
 * 开了 `windowsVerbatimArguments: true` 之后，Node 只做 `file + ' ' + args.join(' ')`，
 * 一个字节都不加工，引号怎么加全由我们负责。
 * 这个选项**只在 shellwrap 通道开**：direct 通道要让 Node 去处理含空格的路径。
 *
 * ## ⚠️ 坑二：开关不能加引号
 *
 * 光把引号也交给自己还不够。全加引号会变成 `dir "/b"`，而 dir 会把 `"/b"`
 * 当成**一个叫 /b 的文件**去找，然后报「找不到文件」。
 * 开关（`/b` `/s` `-v`）是位置敏感的裸词，加引号就不是开关了。
 *
 * 所以规则是：**只在参数为空或含空格时才加引号，其余裸写。**
 * 敢裸写是因为 guard.js 已经把引号和 shell 元字符全挡在门外了 ——
 * 能走到这里的参数，一定不含 `"` `&` `|` `<` `>` `%` `^`。
 *
 * ## spawn 到挂监听之间为什么不能有 await
 *
 * JS 是单线程的，只要那一段是同步的，abort 信号就不可能"插在中间"丢掉。
 * 挂之前还要**再判一次 aborted** —— 迟到的监听器收不到已经派发过的 abort 事件。
 * 这两条少一条，就会出现"点了停止但命令还在跑"。
 * ========================================================================= */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const { buildEnv, psScriptPath } = require('./guard');

const TAIL_LIMIT = 64 * 1024;     // 单路输出留多少字符
const DEFAULT_TIMEOUT = 20_000;   // 单条命令上限
const MAX_TIMEOUT = 300_000;      // 模型要更长也不给（装依赖 / 跑测试这类慢活要留够）

/* 滚动尾巴：只留最后 limit 个字符，但**记得**一共丢了多少。
 * 用字符串拼接是因为 setEncoding('utf8') 已经把多字节字符切好了，
 * 这里拿到的每个 chunk 都是完整的字符串，不会切坏汉字。 */
function makeTail(limit) {
  const parts = [];
  let total = 0;
  let dropped = 0;
  const trim = () => {
    while (total > limit && parts.length > 1) {
      const head = parts.shift();
      total -= head.length;
      dropped += head.length;
    }
    if (total > limit && parts.length === 1 && parts[0].length > limit) {
      const cut = parts[0].length - limit;
      parts[0] = parts[0].slice(cut);
      total -= cut;
      dropped += cut;
    }
  };
  return {
    push(s) {
      if (!s) return;
      total += s.length;
      parts.push(s);
      trim();
    },
    read() { return { text: parts.join(''), dropped }; },
  };
}

/* 杀掉整棵进程树。Windows 上 taskkill /T 是唯一可靠的方式 ——
 * child.kill() 只打死直接子进程，node 起的孙进程（比如 npm 起的 node）会留成孤儿。
 * 这个函数是**即发即忘**的：它报的是"已经叫去杀了"，不是"已经死了"。
 * 真正的"没了"由调用方 await close 来确认。 */
function killTree(child, opts) {
  const force = !!(opts && opts.force);
  return new Promise((resolve) => {
    /* force：调用方明确知道「主进程可能已经退了，但孙进程还在」时用
     * （MCP 的 npx/cmd 包装层比真正的 server 先退就是这种情况）。 */
    if (!child || (!force && (child.exitCode !== null || child.signalCode !== null))) return resolve();
    const pid = child.pid;
    if (!pid) return resolve();
    if (process.platform === 'win32') {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      try {
        const k = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          stdio: 'ignore', windowsHide: true,
        });
        k.on('close', fin);
        k.on('error', () => { try { child.kill('SIGKILL'); } catch (e) { /* 已经没了 */ } fin(); });
      } catch (e) {
        try { child.kill('SIGKILL'); } catch (e2) { /* 已经没了 */ }
        fin();
      }
      return;
    }
    /* 非 Windows：先请它自己退，不退再硬来。
     * ⚠️ 已知局限：只对直接子进程发信号，孙进程可能残留（与 ai-agent 那条路径同等保证）。 */
    try { child.kill('SIGTERM'); } catch (e) { /* 已经没了 */ }
    setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* 已经没了 */ } }, 1500);
    resolve();
  });
}

/* 给一个参数决定要不要套引号。规则见文件头「坑二」。
 * 能到这里，参数里一定没有 `"` 和 shell 元字符（guard 挡过了）。 */
function quoteArg(x) {
  const s = String(x);
  return (s === '' || /\s/.test(s)) ? '"' + s + '"' : s;
}

/* 把 {program,args,mode} 翻译成真正要 spawn 的东西。
 * shellwrap 那一段是**唯一**拼字符串的地方，所以它只接受
 * guard.js 已经验过"程序名在白名单里、参数无元字符"的输入。 */
function buildSpawn(cmd) {
  const program = String(cmd.program || '').trim();
  const args = (cmd.args || []).map(String);

  if (cmd.mode === 'shellwrap') {
    /* ⚠️ 程序名**绝对不能加引号**。
     * `cmd /c ""dir" "/b""` 里 cmd 会把 "dir" 当作一个叫 dir 的外部程序去 PATH 里找，
     * 然后吐一句「'dir' 不是内部或外部命令」。内置命令必须裸着写在 /c 后面。
     * 这里敢裸写，是因为能走到这一行的名字只可能是 guard.CMD_BUILTIN 里那些固定名字。 */
    const tailStr = args.map(quoteArg).join(' ');
    /* chcp 65001 放在同一条 /c 里，靠 `&` 串 —— 这个 `&` 是我们自己写的，
     * 不出自模型。切完代码页再跑，输出的中文才是 UTF-8。 */
    const line = 'chcp 65001>nul & ' + program + (tailStr ? ' ' + tailStr : '');
    return {
      /* COMSPEC 一般没有空格；万一有，自己套引号（verbatim 模式下 Node 不代劳） */
      file: / /.test(process.env.COMSPEC || '') ? '"' + process.env.COMSPEC + '"' : (process.env.COMSPEC || 'cmd.exe'),
      argv: ['/d', '/c', line],
      verbatim: true,
    };
  }
  /* ---- powershell -File：把脚本名换成 agent/ps/ 下那一份真文件 ---- */
  const ps = psFileTarget(program, args);
  if (ps) return ps;

  return { file: program, argv: args, verbatim: false };
}

/* 只在 `-File <白名单脚本名>` 这一种形状上返回改写后的 argv；其余一律 null。
 *
 * 为什么执行层还要再改一次路径：guard 只认 basename，所以
 * `powershell -File C:\evil\monitor-off.ps1` 也能过 guard —— 它过得了是因为
 * 这里会把那个参数整个换成我们自己的文件，evil 那一份根本不会被执行。
 * 两层各管一段：guard 管「名字合不合法」，这里管「跑的是哪一份」。 */
function psFileTarget(program, args) {
  const n = String(program || '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|com)$/, '');
  if (n !== 'powershell' && n !== 'pwsh') return null;
  const low = args.map((x) => String(x).toLowerCase());
  const fi = low.findIndex((x) => x === '-file' || x === '-f');
  if (fi < 0) return null;
  const real = psScriptPath(args[fi + 1]);
  if (!real) return null;                 // 不在名单里：guard 会拒，这里不代劳
  const head = args.slice(0, fi);
  const tail = args.slice(fi + 2);
  return {
    file: program,
    argv: head.concat(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', real], tail),
    verbatim: false,
  };
}

/**
 * 跑一条命令。
 * @param {{program:string,args?:string[],mode?:'direct'|'shellwrap',
 *          cwd?:string, timeoutMs?:number, signal?:AbortSignal}} opts
 * @returns {Promise<{code:number|null, stdout:string, stderr:string,
 *                    dropped:{out:number,err:number}, timedOut:boolean,
 *                    aborted:boolean, ms:number, spawnError:string|null}>}
 */
function run(opts) {
  const o = opts || {};
  const timeoutMs = Math.min(Math.max(Number(o.timeoutMs) || DEFAULT_TIMEOUT, 1000), MAX_TIMEOUT);

  /* cwd 必须真的存在，否则 spawn 会报 ENOENT 而错误信息会指向程序名，很难查 */
  let cwd = o.cwd || process.cwd();
  try { if (!fs.statSync(cwd).isDirectory()) cwd = process.cwd(); } catch (e) { cwd = process.cwd(); }

  const t0 = Date.now();
  const { file, argv, verbatim } = buildSpawn({ program: o.program, args: o.args, mode: o.mode });

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, argv, {
        cwd,
        env: buildEnv(),          // 白名单：绝不把 API key 递给子进程
        shell: false,             // 就这一行的分量最重
        windowsHide: true,        // 别在老大屏幕上闪黑窗
        windowsVerbatimArguments: !!verbatim,   // 见文件头坑一
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({
        code: null, stdout: '', stderr: '', dropped: { out: 0, err: 0 },
        timedOut: false, aborted: false, ms: Date.now() - t0,
        spawnError: String((e && e.message) || e),
      });
      return;
    }

    const out = makeTail(TAIL_LIMIT);
    const err = makeTail(TAIL_LIMIT);
    child.stdout.setEncoding('utf8');   // 内部走 StringDecoder，不会切坏汉字
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));

    let timedOut = false;
    let aborted = false;
    let settled = false;
    /* spawn 到这里全是同步代码 —— 这中间不许插 await，否则信号会丢 */
    const onAbort = () => {
      if (settled) return;
      if (o.signal && o.signal.aborted) aborted = true; else timedOut = true;
      killTree(child);
    };

    const timer = setTimeout(() => { if (!settled) { timedOut = true; killTree(child); } }, timeoutMs);

    const done = (code, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (o.signal) o.signal.removeEventListener('abort', onAbort);
      const a = out.read();
      const b = err.read();
      resolve({
        code, stdout: a.text, stderr: b.text,
        dropped: { out: a.dropped, err: b.dropped },
        timedOut, aborted, ms: Date.now() - t0,
        spawnError: spawnError || null,
      });
    };

    child.on('error', (e) => done(null, String((e && e.message) || e)));
    /* close 才是"进程真的没了"。exit 只代表主进程结束，管道可能还有数据 */
    child.on('close', (code) => done(code, null));

    /* 迟到的监听器收不到已经派发过的 abort，所以这里再判一次 */
    if (o.signal) {
      if (o.signal.aborted) onAbort();
      else o.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

module.exports = { run, killTree, buildSpawn, makeTail, quoteArg, TAIL_LIMIT, DEFAULT_TIMEOUT, MAX_TIMEOUT };
