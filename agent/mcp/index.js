/* ===========================================================================
 * MCP 总管 —— 读配置、起进程、把别人的工具并进我们的工具表
 *
 * ## 一个连不上的 server 不该让整次对话没有工具
 *
 * 所以每个 server 单独 try：起失败记进 `errors`，其余照常。这和 web.js 里
 * 「bing 失败就试 ddg」是同一个态度 —— 降级，而不是全崩。
 *
 * ## 工具名冲突怎么处理
 *
 * 内置工具**永远优先**。MCP 那边来了个同名的（比如也叫 web_search），
 * 就给它加 `server__` 前缀。理由：内置的 handler 是我们自己写的，
 * 行为确定；MCP 的是外部的，随时可能换人实现。让确定的那个占住名字。
 *
 * ## 配置在哪
 *
 *   agent/mcp.config.json   （默认）
 *   环境变量 LIVE2D_MCP_CONFIG 指向别的文件
 *
 * ⚠️ **这个文件绝对不能叫 `agent/mcp.json`**。main.js 里是
 *    `require('./agent/mcp')` —— Node 解析会先试文件、后试目录，于是
 *    `agent/mcp.json` 会抢在 `agent/mcp/index.js` 前面命中，require 拿到的是
 *    **配置对象** `{servers:[...]}` 而不是本模块。表现是启动第一屏一句
 *    `TypeError: agentMcp.boot is not a function`，看报错完全联想不到是配置
 *    文件名的锅。叫 mcp.config.json 就没这个歧义。
 *
 * 形状：
 *   { "servers": [ { "name": "x", "command": "npx", "args": [...], "enabled": true } ] }
 *
 * 没有这个文件 = 一个 MCP server 都不连，项目照原样跑（bing/ddg 兜底）。
 * ========================================================================= */
'use strict';

const fs = require('fs');
const path = require('path');
const { McpClient } = require('./client');

const DEFAULT_CONFIG_PATH = path.join(__dirname, '..', 'mcp.config.json');

/* ------------------------------------------------------------------ 配置 */

/**
 * 读配置。**任何错误都当成「没配」**，不抛 ——
 * 一个写坏的 mcp.config.json 不该让应用起不来。
 *
 * @returns {{servers: Array, source: string|null, reason: string|null}}
 */
function loadConfig(file) {
  const target = file || process.env.LIVE2D_MCP_CONFIG || DEFAULT_CONFIG_PATH;

  let raw;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch (e) {
    return { servers: [], source: null, reason: e.code === 'ENOENT' ? '没有 mcp.config.json（不连任何 MCP server）' : ('读不了 ' + target + '：' + e.code) };
  }

  let json;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    return { servers: [], source: target, reason: 'mcp.config.json 不是合法 JSON：' + String((e && e.message) || e) };
  }

  const list = Array.isArray(json) ? json : (json && Array.isArray(json.servers) ? json.servers : null);
  if (!list) {
    return { servers: [], source: target, reason: 'mcp.config.json 里没有 servers 数组' };
  }

  const servers = [];
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (!s || typeof s !== 'object') continue;
    if (s.enabled === false) continue;
    if (!s.command) {
      servers.push({ __bad: true, name: String(s.name || ('#' + i)), reason: '没有 command' });
      continue;
    }
    servers.push({
      name: String(s.name || ('server' + (i + 1))),
      command: String(s.command),
      args: Array.isArray(s.args) ? s.args.map(String) : [],
      env: s.env && typeof s.env === 'object' ? s.env : undefined,
      cwd: s.cwd ? String(s.cwd) : undefined,
      timeout_ms: Number(s.timeout_ms) > 0 ? Number(s.timeout_ms) : undefined,
      deny: Array.isArray(s.deny) ? s.deny.map(String) : [],
    });
  }

  return { servers: servers, source: target, reason: null };
}

/* -------------------------------------------------------------------- Hub */

class McpHub {
  /**
   * @param {object} [opts]
   * @param {string[]} [opts.reservedNames] 内置工具名 —— 它们占住名字，MCP 的让位
   * @param {function} [opts.onLog]
   */
  constructor(opts) {
    const o = opts || {};
    this.reserved = new Set(Array.isArray(o.reservedNames) ? o.reservedNames : []);
    this.onLog = typeof o.onLog === 'function' ? o.onLog : function () {};

    /** server 名 → McpClient */
    this.clients = new Map();
    /** 暴露给模型的工具：[{name, description, parameters, handler}] */
    this.tools = [];
    /** 出问题的 server：{name, error} */
    this.errors = [];
    /** 已占用的工具名 */
    this.used = new Set(this.reserved);
  }

  /**
   * 起所有 server 并把工具收进来。
   * @returns {Promise<{tools: Array, errors: Array, started: string[]}>}
   */
  async startAll(servers) {
    const list = Array.isArray(servers) ? servers : [];

    const jobs = list.map((s) => this.startOne(s));
    await Promise.all(jobs);

    return { tools: this.tools, errors: this.errors, started: Array.from(this.clients.keys()) };
  }

  /** 起一个。失败只记进 errors，不抛 */
  async startOne(config) {
    if (config && config.__bad) {
      this.errors.push({ name: config.name, error: config.reason });
      return;
    }

    const name = config.name;
    const client = new McpClient(config, { onLog: this.onLog });

    try {
      const info = await client.start();
      this.clients.set(name, client);
      this.collect(name, info.tools);
      this.onLog('[mcp] 已连上「' + name + '」（' + info.tools.length + ' 个工具，协议 ' + (info.protocolVersion || '?') + '）');
    } catch (e) {
      this.errors.push({ name: name, error: String((e && e.message) || e) });
      // 起失败时 client 内部已经 close 过了，这里不再动它
    }
  }

  /**
   * 把一个 server 的工具收进总表。
   *
   * 名字分配规则见文件头。还有一个容易漏的点：**加了前缀之后仍可能撞名**
   * （两个 server 都叫同一个工具名、名字也一样），所以最后还有一道序号兜底。
   */
  collect(serverName, tools) {
    const list = Array.isArray(tools) ? tools : [];

    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (!t || !t.name) continue;

      let name = String(t.name);
      if (this.used.has(name)) name = serverName + '__' + t.name;
      let n = 2;
      while (this.used.has(name)) {
        name = serverName + '__' + t.name + '_' + n;
        n++;
      }
      this.used.add(name);

      const schema = (t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema))
        ? t.inputSchema
        : { type: 'object', properties: {} };

      const desc = String(t.description || t.title || '').trim();
      const client = this.clients.get(serverName);
      const remoteName = String(t.name);

      const tool = {
        name: name,
        description: (desc || ('MCP 工具 ' + remoteName)) +
          '\n（来自 MCP server「' + serverName + '」，工具本名 ' + remoteName + '）',
        parameters: schema,
        risk: 'medium',           // 外部进程的工具，默认按需要留意处理
        timeout_ms: 30000,
        handler: async (args) => {
          try {
            const r = await client.callTool(remoteName, args || {});
            return { ok: r.ok, text: r.text };
          } catch (e) {
            return { ok: false, text: 'MCP 调用失败（server「' + serverName + '」）：' + String((e && e.message) || e) };
          }
        },
        mcp: { server: serverName, tool: remoteName },
      };

      this.tools.push(tool);
    }
  }

  /** 给调用方展示用的一行摘要 */
  summary() {
    const started = Array.from(this.clients.keys());
    if (started.length === 0 && this.errors.length === 0) return '没有连任何 MCP server';
    const parts = [];
    if (started.length) parts.push('已连：' + started.join('、'));
    if (this.errors.length) parts.push('失败：' + this.errors.map((e) => e.name).join('、'));
    return parts.join('；') + '（工具 ' + this.tools.length + ' 个）';
  }

  /** 一句话说清每个失败的 server 卡在哪 —— 给日志/设置页看 */
  errorText() {
    return this.errors.map((e) => '· ' + e.name + '：' + e.error).join('\n');
  }

  async closeAll() {
    const list = Array.from(this.clients.values());
    this.clients.clear();
    this.tools = [];
    /* 并发收：close 的第一件事是同步 spawn taskkill，串行会让应用退出时
     * 只来得及收掉第一个 server。 */
    await Promise.all(list.map((c) => c.close().catch(() => null)));
  }
}

/* ------------------------------------------------------------------ boot */

/**
 * 一步到位：读配置 → 起进程 → 把工具注册进来。
 *
 * 调用方不用关心细节，失败也不该影响主流程 —— 这里自己吞掉异常并返回 null。
 *
 * ⚠️ **故意不阻塞启动**：一个配坏的 server 有自己的超时（默认 20 秒），
 *    让它拖住整个应用起来是不可接受的。所以调用方拿到的是一个 Promise，
 *    而不是一个已经连好的 hub。工具在这之前不在表里 —— 那也没关系，
 *    模型少看见几个工具，不会因此答错话。
 *
 * @param {object} opts
 * @param {string[]} [opts.reservedNames] 内置工具名，占住名字给 MCP 让位
 * @param {function} [opts.register]     接受工具数组、返回挂上几个
 * @param {string} [opts.configPath]     指定配置文件（默认 agent/mcp.config.json）
 * @param {function} [opts.onLog]
 * @returns {Promise<McpHub|null>}
 */
async function boot(opts) {
  const o = opts || {};
  const log = typeof o.onLog === 'function' ? o.onLog : function (m) { console.log(m); };

  const cfg = loadConfig(o.configPath);
  if (!cfg.servers.length) {
    log('[mcp] ' + (cfg.reason || '没有启用的 MCP server'));
    return null;
  }

  const hub = new McpHub({ reservedNames: o.reservedNames, onLog: log });
  try {
    await hub.startAll(cfg.servers);
  } catch (e) {
    log('[mcp] 启动过程出错：' + String((e && e.message) || e));
    return null;
  }

  /* 哪些工具不该给模型看：配置里的 deny，按「server 名 + 工具本名」匹配。
   *
   * 只影响**注册**这一步，hub.tools 里仍然是完整的 —— 因为调用方还要靠
   * hub.tools 里那条 search 去换掉 web_search 的地基（见 main.js）。
   * 要是连 hub.tools 都滤掉，web_search 就会悄悄回落成抓 bing HTML 的老路，
   * 而日志上看着一切正常：这正是最难查的那种坏法。
   *
   * 为什么要有 deny：MCP 也带 search / fetchWebContent，和内置的 web_search /
   * web_fetch 干同一件事。多挂一份的代价不是多几个字，而是模型会挑错那个 ——
   * 内置的 description 是反复调过的（"心里一冒出问号就先搜一次"），模型认它；
   * MCP 那个直接把 JSON 原文丢回来，没经过 formatSearchJson，模型读着更费劲。 */
  const denyByServer = new Map();
  for (let i = 0; i < cfg.servers.length; i++) {
    const sv = cfg.servers[i];
    if (sv && sv.name) denyByServer.set(sv.name, new Set(sv.deny || []));
  }

  const skipped = [];
  const visible = hub.tools.filter((t) => {
    const d = t && t.mcp ? denyByServer.get(t.mcp.server) : null;
    if (d && d.has(t.mcp.tool)) { skipped.push(t.mcp.server + '/' + t.mcp.tool); return false; }
    return true;
  });

  let registered = 0;
  if (typeof o.register === 'function') {
    try {
      registered = o.register(visible);
    } catch (e) {
      log('[mcp] 工具注册失败：' + String((e && e.message) || e));
    }
  }

  log('[mcp] ' + hub.summary() + '，已挂 ' + registered + ' 个工具');
  if (skipped.length) log('[mcp] 按配置跳过：' + skipped.join('、'));
  if (hub.errors.length) log('[mcp] 没连上的：\n' + hub.errorText());
  return hub;
}

module.exports = { McpHub, loadConfig, boot, DEFAULT_CONFIG_PATH };
