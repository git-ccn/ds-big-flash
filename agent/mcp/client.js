/* ===========================================================================
 * 一条 MCP 连接 —— spawn 一个子进程，用 NDJSON 跟它说话
 *
 * ## 这个文件里每一条「多出来的」代码，都是踩过的坑
 *
 *   1. `stdin.on('error')` **必须挂监听**，哪怕什么都不做。
 *      命令不存在（ENOENT）时 spawn 不抛异常，而是异步 emit 'error'；
 *      而我们在那之前已经往 stdin 写过一帧了。对一个失败的管道写，
 *      它会在 stdin 上 emit 'error' —— 没有监听者的 stream error 会让整个进程崩。
 *      表现是「填错一个 command，整个应用就没了」。
 *
 *   2. `stderr` **必须被消费**，哪怕内容最终没人看。
 *      不消费的话管道写满 64KB 时子进程会**阻塞在写 stderr 上** ——
 *      现象是「握手偶尔卡死」，而它看起来跟 stderr 毫无关系。
 *
 *   3. stdout 按 `\n` 切，**最后一段没有 \n 的必须留在缓冲里**。
 *      一次数据块里可能就是半行 JSON。
 *
 *   4. 子进程退出时要把所有在飞的请求**立刻拒掉**，
 *      不然它们要各自等满超时（默认 20 秒 × N 个）。
 *
 *   5. 握手失败时把 **stderr 尾部**拼进错误信息。
 *      失败原因（找不到模块、用法不对）几乎全部只出现在 stderr 里。
 *
 * 参考实现：D:\company\ai-agent\server\src\services\mcp\client.ts
 * ========================================================================= */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const P = require('./protocol');

/** stderr 只留尾部这么多字。它是给报错用的线索，不是日志 */
const STDERR_TAIL_LIMIT = 4000;

/* ------------------------------------------------------------------ Windows
 * `shell: false` 的 spawn 起不了 `.cmd` / `.bat`（报 EINVAL）。
 * 而 `npx` / `npm` 在 Windows 上**正是** `.cmd` 外壳 —— 用户填 `npx` 是
 * 最自然的写法，不能让他去猜 `npx.cmd` 还是 `.exe`。
 * 所以这里自动过一层 cmd.exe，参数自己引号转义。
 */
function isWin() {
  return process.platform === 'win32';
}

/** 给 cmd.exe 拼一条命令时用的引号规则：含空白或元字符才包引号 */
function quoteWin(s) {
  const t = String(s);
  if (t === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(t)) return t;
  return '"' + t.replace(/"/g, '""') + '"';
}

/**
 * 在 PATH 里找这个名字真正对应哪个文件。
 *
 * 为什么要自己找：Windows 上 `npx` 实际是 `npx.cmd`，而 `.cmd` 在
 * `shell: false` 下起不来。与其让用户去猜该写 npx 还是 npx.cmd，
 * 不如这里替他把文件找出来 —— 找到 .exe 就走最快那条路，完全不经 cmd。
 *
 * ⚠️ .exe 必须排在 .cmd 前面：PATH 里同名时，.exe 才是能直接 spawn 的那个。
 */
function findOnPath(name) {
  if (!isWin()) return null;
  const exts = ['.exe', '.cmd', '.bat', '.com', ''];
  const dirs = String(process.env.PATH || '').split(';').filter(Boolean);
  for (let i = 0; i < dirs.length; i++) {
    for (let j = 0; j < exts.length; j++) {
      const p = path.join(dirs[i], name + exts[j]);
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
      } catch (e) {
        // 目录没权限 / 不存在，跳过
      }
    }
  }
  return null;
}

/**
 * 批处理外壳（.cmd / .bat）只能过 cmd.exe。
 *
 * ⚠️ 这里**不能**自己给整条命令再包一层引号：Node 已经会按 Windows 规则
 * 给含空格的参数加引号，再包一层的结果是 cmd 把 `"node xxx.js"` 当成
 * 一整个程序名，报「不是内部或外部命令」。第一版就是这么错的。
 */
function viaCmd(cmdPath, argv) {
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', cmdPath].concat(argv.map(String)),
    via: 'cmd',
  };
}

/**
 * 决定到底 spawn 什么。
 *
 * 优先级：**能找到 .exe 就绝不走 cmd.exe** —— 少一层 shell 就少一类
 * 「引号被谁吃掉了」的问题，而 .exe 也正是绝大多数情况下的答案。
 *
 * @returns {{file: string, args: string[], via: string}} `via` 只用于报错文案
 */
function resolveTarget(command, args) {
  const cmd = String(command || '');
  const argv = Array.isArray(args) ? args.map(String) : [];

  if (!isWin()) return { file: cmd, args: argv, via: 'direct' };

  if (/\.exe$/i.test(cmd)) return { file: cmd, args: argv, via: 'direct' };

  const hasSlash = /[\\/]/.test(cmd);
  if (hasSlash) {
    // 写的是完整路径：批处理外壳过 cmd，其余原样
    if (/\.(cmd|bat)$/i.test(cmd)) return viaCmd(cmd, argv);
    return { file: cmd, args: argv, via: 'direct' };
  }

  const found = findOnPath(cmd);
  if (found && /\.exe$/i.test(found)) return { file: found, args: argv, via: 'direct' };
  if (found && /\.(cmd|bat)$/i.test(found)) return viaCmd(found, argv);
  if (found) return { file: found, args: argv, via: 'direct' };

  // 哪儿都没有：还是交给 cmd，让它的「不是内部或外部命令」原样报出来
  return viaCmd(cmd, argv);
}

/* ----------------------------------------------------------------- 客户端 */

class McpClient {
  /**
   * @param {object} config {name, command, args, env, cwd, timeout_ms}
   * @param {object} [opts] {onLog(msg)}
   */
  constructor(config, opts) {
    const c = config || {};
    this.name = String(c.name || 'mcp');
    this.command = String(c.command || '');
    this.args = Array.isArray(c.args) ? c.args.map(String) : [];
    this.env = c.env && typeof c.env === 'object' ? c.env : {};
    this.cwd = c.cwd ? String(c.cwd) : undefined;
    this.timeoutMs = Number(c.timeout_ms) > 0 ? Number(c.timeout_ms) : 20000;
    /* 按需挂载的 MCP 用 restricted_env：只给 PATH/APPDATA 这类必需项，
     * 绝不把主进程里的 API key 递给一个从网上下载的 server。 */
    this.restrictedEnv = c.restricted_env === true;
    this.onLog = (opts && typeof opts.onLog === 'function') ? opts.onLog : function () {};

    this.child = null;
    this.t = null;                 // spawn 目标，报错时用
    this.stdoutBuffer = '';
    this.stderrTail = '';
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;

    this.serverInfo = null;
    this.protocolVersion = null;
    this.tools = [];
  }

  /* --------------------------------------------------------------- 启动 */

  /**
   * spawn + 握手 + 拉工具表。任一步失败都抛，且错误里带上 stderr 尾部。
   */
  async start() {
    if (!this.command) {
      throw new Error('MCP server「' + this.name + '」没有配 command');
    }

    this.t = resolveTarget(this.command, this.args);
    /* restricted_env：按需 MCP 只继承跑程序必需的环境变量（见 agent/guard.js 的
     * buildEnv），绝不把 API key 递出去。启动时配置的 MCP 保持原行为。 */
    const baseEnv = this.restrictedEnv ? require('../guard').buildEnv() : process.env;
    this.child = spawn(this.t.file, this.t.args, {
      cwd: this.cwd,
      env: Object.assign({}, baseEnv, this.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      // 显式写出来，让它成为一个「看见就会想为什么」的决定
      shell: false,
      windowsHide: true,
    });

    this.bindStdio();

    try {
      const init = await this.request('initialize', {
        protocolVersion: P.MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'live2d-mcp-client', version: '1.0.0' },
      }, this.timeoutMs);

      this.serverInfo = (init && init.serverInfo) || null;
      this.protocolVersion = (init && init.protocolVersion) || null;

      // 通知：没有 id，不等响应
      this.notify(P.initializedNotification());

      this.tools = await this.listTools();
      return {
        serverInfo: this.serverInfo,
        protocolVersion: this.protocolVersion,
        tools: this.tools,
      };
    } catch (err) {
      const tail = this.stderrTail.trim();
      const base = String((err && err.message) || err);
      await this.close();
      throw new Error(tail ? base + '\n--- 子进程 stderr ---\n' + tail : base);
    }
  }

  /** 绑定 stdin/stdout/stderr。stdout 按行切（半截行留缓冲），stderr 收进有界尾巴 */
  bindStdio() {
    const child = this.child;

    // ⚠️ 见文件头第 1 条：不挂监听，一个 ENOENT 就能崩掉整个进程
    child.stdin.on('error', () => undefined);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onStdout(chunk));

    // ⚠️ 见文件头第 2 条：必须消费，否则 64KB 写满后子进程阻塞
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });

    child.on('exit', (code, signal) => {
      this.handleExit(new Error(
        'MCP server「' + this.name + '」已退出（code=' + (code == null ? '-' : code) +
        ', signal=' + (signal == null ? '-' : signal) + '）' + this.helpHint(),
      ));
    });

    // spawn 本身失败（命令不存在）：这一条常常先于 'exit' 触发
    child.on('error', (err) => {
      this.handleExit(new Error(
        '无法启动 MCP server「' + this.name + '」：' + String((err && err.message) || err) + this.helpHint(),
      ));
    });
  }

  /** 出错时补一句「下一句该干什么」，而不是只给一个裸错误码 */
  helpHint() {
    if (!this.t || this.t.via !== 'direct' || !isWin()) return '';
    if (/\.(cmd|bat)$/i.test(this.command)) {
      return '\n⚠️「' + this.command + '」是批处理外壳，Windows 上 shell:false 起不了它 —— 去掉扩展名重试（填 npx 而不是 npx.cmd）';
    }
    return '\n（检查 command 写对没有：是程序名就只写名字，是路径就写完整路径；参数一条一条放进 args）';
  }

  /* ------------------------------------------------------------ 收报文 */

  onStdout(chunk) {
    this.stdoutBuffer += chunk;
    let nl;
    while ((nl = this.stdoutBuffer.indexOf('\n')) >= 0) {
      const line = this.stdoutBuffer.slice(0, nl).replace(/\r$/, '');
      this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
      if (line.trim()) this.handleLine(line);
    }
  }

  handleLine(line) {
    const parsed = P.parseFrame(line);
    if (!parsed.ok || !parsed.message) {
      // 对端手滑打了日志 —— 记一笔继续读，不要因此断连
      this.onLog('[mcp:' + this.name + '] 收到一条读不懂的行，已跳过：' + parsed.error + ' | ' + line.slice(0, 200));
      return;
    }

    const message = parsed.message;

    // 只有响应才需要归位到某个 pending 上。对端发来的请求（sampling 等）我们没声明支持，忽略
    if (!P.isResponse(message)) {
      if (P.isNotification(message)) this.onLog('[mcp:' + this.name + '] 通知：' + message.method);
      return;
    }

    const rawId = message.id;
    const id = typeof rawId === 'number' ? rawId : null;
    if (id === null) {
      if (message.error) {
        this.stderrTail += '\n[对端返回了无 id 的错误] ' + line.slice(0, 500) + '\n';
      }
      return;
    }
    this.settle(id, message);
  }

  /** 把一条响应交给对应的 pending */
  settle(id, message) {
    const p = this.pending.get(id);
    if (!p) return; // 已经被超时摘掉了，晚到的响应直接忽略
    clearTimeout(p.timer);
    this.pending.delete(id);

    if (message.error) {
      const e = message.error;
      p.reject(new Error('MCP 协议错误 ' + (e.code == null ? '?' : e.code) + '：' + (e.message || '') +
        (e.data === undefined ? '' : '（' + JSON.stringify(e.data).slice(0, 300) + '）')));
    } else {
      p.resolve(message.result);
    }
  }

  /** 子进程结束 / spawn 失败时的收尾：把所有在飞的请求拒掉 */
  handleExit(err) {
    if (this.closed) return; // 主动 close() 之后触发的退出，不该再报错
    this.closed = true;
    for (const entry of this.pending) {
      const id = entry[0];
      const p = entry[1];
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(err);
    }
  }

  /* ------------------------------------------------------------ 发报文 */

  request(method, params, timeoutMs) {
    if (this.closed || !this.child) {
      return Promise.reject(new Error('MCP server「' + this.name + '」未连接'));
    }

    const id = this.nextId++;
    const msg = { jsonrpc: '2.0', id: id, method: method };
    if (params !== undefined) msg.params = params;

    const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.timeoutMs;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('MCP ' + method + ' 超时（' + ms + ' ms）' + (this.stderrTail.trim() ? '\n--- 子进程 stderr ---\n' + this.stderrTail.trim() : '')));
      }, ms);

      this.pending.set(id, { resolve: resolve, reject: reject, timer: timer, method: method });

      try {
        this.child.stdin.write(P.encodeFrame(msg));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('写给 MCP server 失败：' + String((e && e.message) || e)));
      }
    });
  }

  /** 通知：只写不等 */
  notify(message) {
    if (this.closed || !this.child) return;
    try {
      this.child.stdin.write(P.encodeFrame(message));
    } catch (e) {
      // 通知丢了不影响主流程，但要留个痕迹
      this.onLog('[mcp:' + this.name + '] 通知发送失败：' + String((e && e.message) || e));
    }
  }

  /* ------------------------------------------------------------ 能力面 */

  /** 拉工具表。真实 server 可能分页（回 nextCursor），所以带一个翻页循环 */
  async listTools() {
    const all = [];
    let cursor = null;
    for (let guard = 0; guard < 20; guard++) {
      const res = await this.request('tools/list', cursor ? { cursor: cursor } : {}, this.timeoutMs);
      const list = res && Array.isArray(res.tools) ? res.tools : [];
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (t && t.name) all.push(t);
      }
      cursor = res && res.nextCursor;
      if (!cursor) break;
    }
    return all;
  }

  /**
   * 调一个工具。
   *
   * 两种失败要分清楚：
   *   · 协议级（-32602 之类）→ `request` 会 reject，抛出来
   *   · 工具自己没干成 → resolve，但 result.isError 是 true
   * 两者对模型的意义不同，所以这里都如实往回带。
   */
  async callTool(name, args, timeoutMs) {
    const res = await this.request('tools/call', { name: name, arguments: args || {} }, timeoutMs || this.timeoutMs);
    const text = P.contentToText(res);
    const isError = !!(res && res.isError);
    return {
      ok: !isError,
      text: text || (isError ? '（工具报错了，但没给错误内容）' : '（工具没有返回内容）'),
      raw: res,
    };
  }

  /* --------------------------------------------------------------- 收尾 */

  async close() {
    const child = this.child;
    if (!child) {
      this.closed = true;
      return;
    }

    if (!this.closed) {
      this.closed = true;
      for (const entry of this.pending) {
        clearTimeout(entry[1].timer);
        this.pending.delete(entry[0]);
        entry[1].reject(new Error('连接已关闭'));
      }
    }

    try { child.stdin.end(); } catch (e) { /* 已经关了 */ }
    /* Windows 上 child.kill() 只杀直接子进程；npx → cmd → node server 这三层里
     * 死掉的可能只是最外层，孙进程会留下来占内存。用 taskkill /T /F 收整棵树。
     * force：即使 cmd 已经退了，也要按 pid 把可能残留的子进程一起收掉。 */
    try {
      const { killTree } = require('../exec');
      await killTree(child, { force: true });
    } catch (e) {
      try { child.kill(); } catch (e2) { /* 已经死了 */ }
    }
    this.child = null;
  }
}

module.exports = { McpClient, resolveTarget, quoteWin };
