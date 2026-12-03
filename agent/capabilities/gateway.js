/* ===========================================================================
 * 能力网关 —— 模型通过固定工具使用「长尾能力」
 *
 *   find_capability(need)          → 本地短名单；本地没有就上网找候选（未验证）
 *   describe_capability(id)        → 需要时启动 MCP，返回工具名 + 参数 schema
 *   capability_call(id, tool, args) → 校验后转发给 MCP
 *   install_capability(id)         → 安装 find 返回的候选 / 已批准条目；必须用户确认
 *   propose_capability(spec)       → 手写提议（一般用不到；install 更常用）
 *
 * ## 为什么是网关，而不是把 MCP 工具直接塞进 tools
 *
 * tools 数组一旦增删，DeepSeek 的前缀缓存就从工具定义那里断开，整段 history
 * 都要重算。网关让 tools 数组**永远固定**，MCP 的增删只发生在后端注册表里；
 * 目录/已挂载能力的变化只体现在 find/describe 的 tool 结果（对话尾巴）里。
 *
 * ## 在线发现（方案 A）
 *
 * 本地目录没有覆盖时，find 会用现有 bing/DDG + web_fetch 去网上找 2~4 个候选，
 * 标 verified:false。候选**不会自动安装**：老大选完、确认固定版本、配好 key，
 * 才走 install_capability/describe/call。
 *
 * ## 谁写 capabilities.local.json
 *
 * 只有这里（用户批准「以后都用」之后）。模型只能提议/安装，不能写文件、
 * 也不能自己 npx。
 * ========================================================================= */
'use strict';

const { validateEntry } = require('./catalog');
const discoverLib = require('./discover');

function clip(s, n) {
  const t = String(s == null ? '' : s);
  return t.length > n ? t.slice(0, n) + '…' : t;
}

function schemaText(schema) {
  try { return JSON.stringify(schema || {}, null, 2); } catch (e) { return '{}'; }
}

/* 本地内置能力能覆盖的常见需求。命中了就不再上网搜（省时间/少噪音）。 */
const COVERAGE_HINTS = [
  { re: /pdf|word|excel|ppt|office|文档|表格|幻灯片/i, ids: ['read_document'] },
  { re: /图片|截图|屏幕|看图|照片|image|ocr/i, ids: ['screenshot'] },
  { re: /搜索|搜一下|查一下|查查|网页|网址|链接|资料|search/i, ids: ['web_search', 'open_url'] },
  { re: /软件|应用|窗口|鼠标|键盘|点击|点一下|操作|填表|输入|打开.*(程序|应用)|qq|微信|豆包|浏览器|剪映/i, ids: ['computer'] },
  { re: /文件|目录|文件夹|路径|代码|file|code/i, ids: ['read_document', 'computer'] },
];

/* 生成类能力：即使句子里提到“豆包/电脑”，也要去网上找 AI 服务候选，
 * 因为内置的 computer 只能操作界面，不能替代视频/图像模型。 */
const FORCE_DISCOVERY_RE = /生成.*(视频|图片|图像|音频|音乐)|文生视频|图生视频|视频模型|AI.*视频|视频生成|文生图|绘图模型|语音克隆|音乐生成/i;

class Gateway {
  /**
   * @param {object} opts
   * @param {object} opts.catalog                Catalog 实例
   * @param {Function} opts.startClient          async (entry, ctx) => { tools, callTool, close }
   * @param {Function} [opts.discover]           在线发现；测试可注入假实现
   * @param {Function} [opts.onLog]
   */
  constructor(opts) {
    const o = opts || {};
    this.catalog = o.catalog;
    this.startClient = typeof o.startClient === 'function' ? o.startClient : null;
    this.discover = typeof o.discover === 'function' ? o.discover : discoverLib.discover;
    this.onLog = typeof o.onLog === 'function' ? o.onLog : function () {};
    /* 环境变量取值器：默认只看 process.env；主进程会接上「本机保存的
     * GPT key 也算 OPENAI_API_KEY」，这样 key 小窗里填的 key 能直接给
     * 需要 OpenAI 的 MCP 用，而不必再手动 export。 */
    this.envValue = typeof o.envValue === 'function' ? o.envValue : (name) => process.env[name];
    /** 已挂载：id → { entry, client, tools, keep } */
    this.attached = new Map();
    /** 网上发现但还没安装的候选：id → entry */
    this.discovered = new Map();
  }

  log(msg) {
    try { this.onLog(msg); } catch (e) { /* 日志失败不影响能力 */ }
  }

  _status(entry) {
    if (entry.kind === 'builtin' || entry.source === 'builtin') return '内置';
    return this.attached.has(entry.id) ? '已挂载' : '已批准';
  }

  _entryById(id) {
    const key = String(id || '').trim().toLowerCase();
    if (!key) return null;
    return (this.catalog && this.catalog.get(key)) || this.discovered.get(key) || null;
  }

  _onlineEntry(c) {
    if (!c) return null;
    const id = String(c.id || ('web-' + discoverLib.slugify(c.package || c.sourceUrl || c.title)))
      .toLowerCase().slice(0, 40);
    return {
      id,
      title: String(c.title || c.package || 'MCP 候选').slice(0, 120),
      kind: 'mcp',
      solves: Array.isArray(c.solves) ? c.solves : [],
      tags: Array.isArray(c.tags) ? c.tags : [],
      package: c.package || null,
      version: c.version || null,
      command: c.command || null,
      args: Array.isArray(c.args) ? c.args : [],
      requires: Array.isArray(c.requires) ? c.requires : [],
      sourceUrl: c.sourceUrl || '',
      snippet: c.snippet || '',
      verified: false,
      risk: 'medium',
      cleanup: 'detach',
      keep: false,
      status: 'online',
      source: 'web',
    };
  }

  _formatOnline(e, i) {
    const installable = !!(e.package && e.version && e.command && (e.args || []).length);
    const req = (e.requires || []).map((r) => r.env + (r.url ? '（' + r.url + '）' : '')).join('、');
    return (i + 1) + '. [网上·未验证] ' + e.id + ' — ' + e.title + '\n' +
      (installable ? '   包：' + e.package + '@' + e.version + '\n' : '   （没提取到固定安装命令，需要人工确认）\n') +
      (e.sourceUrl ? '   来源：' + e.sourceUrl + '\n' : '') +
      (req ? '   需要：' + req + '\n' : '') +
      (e.snippet ? '   摘要：' + clip(e.snippet, 160) + '\n' : '') +
      (installable ? '   安装：install_capability("' + e.id + '")' : '');
  }

  /**
   * 本地目录 → 没有覆盖就用在线发现。
   * @param {string} need
   * @param {{kind?:string, limit?:number, online?:boolean}} [opts]
   */
  async find(need, opts) {
    if (!this.catalog) return { ok: false, text: '能力目录没接。' };
    const q = String(need || '').trim();
    const o = opts || {};
    const list = this.catalog.find(q, o);
    const lower = q.toLowerCase();

    const localMcp = list.find((e) => e.kind === 'mcp' &&
      ((e.tags || []).some((t) => lower.includes(String(t).toLowerCase())) ||
        (e.solves || []).some((s) => lower.includes(String(s).toLowerCase()))));
    const forceOnline = FORCE_DISCOVERY_RE.test(q) && !localMcp;
    const builtinCovered = !forceOnline && COVERAGE_HINTS.some((h) => h.re.test(q));
    const covered = !forceOnline && (builtinCovered || !!localMcp);
    const kindAllowsOnline = !o.kind || String(o.kind).toLowerCase() === 'mcp';
    const wantOnline = q && kindAllowsOnline &&
      (o.online === true || (o.online !== false && !covered));

    let online = [];
    let onlineNote = '';
    if (wantOnline && this.discover) {
      let d;
      try {
        d = await this.discover(q, { max: 4 });
      } catch (e) {
        d = { ok: false, error: String((e && e.message) || e) };
      }
      online = (d && Array.isArray(d.candidates) ? d.candidates : [])
        .map((c) => this._onlineEntry(c)).filter(Boolean);
      for (const e of online) {
        /* 把这次的需求记进 solves：选「以后都用」落盘后，下次同样的话直接命中本地，
         * 不用再联网搜一遍。 */
        if (q && (e.solves || []).indexOf(q) < 0) e.solves = [q].concat(e.solves || []);
        this.discovered.set(e.id, e);
      }
      if (!online.length) onlineNote = (d && d.error) ? String(d.error) : '网上也没找到候选。';
    }

    const blocks = [];
    if (list.length) {
      const lines = list.map((e, i) => {
        const how = e.kind === 'builtin' || e.source === 'builtin'
          ? '内置，直接调用：' + (e.tools || []).join(' / ')
          : 'MCP，已批准但未挂载；describe_capability 时会自动启动';
        const solves = (e.solves || []).slice(0, 4).join('、');
        return (i + 1) + '. [' + this._status(e) + '] ' + e.id + ' — ' + e.title + '\n' +
          '   能解决：' + (solves || '（未写）') + '\n' +
          '   ' + how;
      });
      blocks.push('本地目录里的能力（内置优先）：\n\n' + lines.join('\n\n'));
    }

    if (online.length) {
      blocks.push('网上找到的候选（**未验证**；你选一个，确认固定版本/配置好 key 后才会安装）：\n\n' +
        online.map((e, i) => this._formatOnline(e, i)).join('\n\n') +
        '\n\n把候选列给老大挑；他选完用 install_capability(id)。不要自己 npx。');
    } else if (q && wantOnline && onlineNote) {
      blocks.push('本地没有、网上也没找到可用候选：' + onlineNote +
        '\n可以直接让老大给你具体的服务商/key，或者先用内置能力做能做的部分。');
    }

    if (!blocks.length) {
      blocks.push('目录里没有找到能力。\n' +
        '如果当前工具确实做不了，可以用 propose_capability 提议一个具体 MCP（必须固定版本，不能写 latest）。');
    }

    return {
      ok: true,
      text: blocks.join('\n\n') +
        '\n\n有内置的先用内置；本地没有就至少在候选里挑一个给老大，**不要直接说做不了**；' +
        '候选都不合适再用 propose_capability。',
    };
  }

  async _ensure(entry, ctx) {
    const existing = this.attached.get(entry.id);
    if (existing) return { ok: true, tools: existing.tools, via: '已挂载' };
    if (!this.startClient) return { ok: false, text: '这个外壳没接能力启动器（startClient）。' };
    if (entry.kind !== 'mcp') return { ok: false, text: '只有 MCP 能力需要挂载；内置能力直接调用。' };

    try {
      const client = await this.startClient(entry, ctx || {});
      const tools = Array.isArray(client && client.tools) ? client.tools : [];
      this.attached.set(entry.id, {
        entry,
        client,
        tools,
        keep: entry.keep === true,
      });
      this.log('[capability] 已挂载 ' + entry.id + '（' + tools.length + ' 个工具）');
      return { ok: true, tools, via: '刚挂载' };
    } catch (e) {
      const msg = String((e && e.message) || e);
      this.log('[capability] 挂载 ' + entry.id + ' 失败：' + msg);
      return { ok: false, text: '挂载能力「' + entry.id + '」失败：' + msg };
    }
  }

  async describe(id, ctx) {
    if (!this.catalog) return { ok: false, text: '能力目录没接。' };
    const entry = this._entryById(id);
    if (!entry) {
      return {
        ok: false,
        text: '目录里没有「' + id + '」。先用 find_capability 看有哪些；要装新的用 install_capability / propose_capability。',
      };
    }
    if (entry.kind === 'builtin') {
      return {
        ok: true,
        text: '「' + entry.title + '」是内置能力，不需要安装，也不用 capability_call。\n' +
          '直接调用：' + (entry.tools || []).join(' / ') + '\n' +
          '能解决：' + (entry.solves || []).join('、'),
      };
    }
    if (entry.status === 'online' && !this.attached.has(entry.id)) {
      return {
        ok: false,
        text: '「' + entry.id + '」是网上发现的候选，**还没安装**。\n' +
          '先用 install_capability("' + entry.id + '") 让老大确认；安装后再 describe_capability。',
      };
    }
    if (entry.kind !== 'mcp') {
      return { ok: false, text: '「' + entry.id + '」不是可挂载的 MCP 能力。' };
    }
    const att = await this._ensure(entry, ctx);
    if (!att.ok) return att;
    const lines = (att.tools || []).map((t) => {
      const desc = clip(String(t.description || '').replace(/\s+/g, ' '), 200);
      return '· ' + t.name + (desc ? '：' + desc : '') + '\n  参数：' + clip(schemaText(t.inputSchema), 1200);
    });
    return {
      ok: true,
      text: '能力「' + entry.title + '」' + att.via + '，可用工具：\n\n' + lines.join('\n\n') +
        '\n\n用 capability_call({ capability: "' + entry.id + '", tool: "...", args: {...} }) 调用。',
    };
  }

  async call(id, tool, args, ctx) {
    if (!this.catalog) return { ok: false, text: '能力目录没接。' };
    const entry = this._entryById(id);
    if (!entry) {
      return {
        ok: false,
        text: '目录里没有「' + id + '」。先 find_capability / install_capability，不要直接猜。',
      };
    }
    if (entry.kind === 'builtin') {
      return {
        ok: false,
        text: '「' + entry.id + '」是内置能力，直接调用 ' + (entry.tools || []).join(' / ') +
          '，不要走 capability_call。',
      };
    }
    if (entry.status === 'online' && !this.attached.has(entry.id)) {
      return {
        ok: false,
        text: '「' + entry.id + '」还没安装。先用 install_capability("' + entry.id + '") 让老大确认。',
      };
    }
    if (entry.kind !== 'mcp') return { ok: false, text: '「' + entry.id + '」不是可调用的 MCP 能力。' };
    const att = await this._ensure(entry, ctx);
    if (!att.ok) return att;
    const t = (att.tools || []).find((x) => x && x.name === tool);
    if (!t) {
      return {
        ok: false,
        text: '能力「' + entry.id + '」没有工具「' + tool + '」。可用：' +
          (att.tools || []).map((x) => x.name).join(' / '),
      };
    }
    const obj = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {};
    const schema = (t.inputSchema && typeof t.inputSchema === 'object') ? t.inputSchema : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const missing = required.filter((k) => obj[k] === undefined || obj[k] === null);
    if (missing.length) {
      return {
        ok: false,
        text: '缺少参数：' + missing.join('、') + '。\n参数 schema：' + clip(schemaText(schema), 1200),
      };
    }
    try {
      const r = await this.attached.get(entry.id).client.callTool(tool, obj);
      return { ok: !!(r && r.ok), text: String((r && r.text) || '(没有输出)') };
    } catch (e) {
      return { ok: false, text: '调用 MCP 工具失败：' + String((e && e.message) || e) };
    }
  }

  _askLabel(answer) {
    if (!answer || answer.kind === 'aborted') return 'aborted';
    if (answer.kind === 'timeout') return 'timeout';
    if (answer.kind === 'custom') {
      const t = String(answer.text || '');
      if (/以后|都|记住|保存/.test(t)) return 'keep';
      if (/不|别|取消|算了/.test(t)) return 'no';
      return 'once';
    }
    if ((answer.kind === 'selected' || answer.kind === 'mixed') && Array.isArray(answer.selected)) {
      if (answer.selected.indexOf('o2') >= 0) return 'keep';
      if (answer.selected.indexOf('o3') >= 0) return 'no';
      if (answer.selected.indexOf('o1') >= 0) return 'once';
    }
    if (answer.kind === 'skip') return 'no';
    return '';
  }

  _missingRequires(entry) {
    const req = Array.isArray(entry && entry.requires) ? entry.requires : [];
    return req.filter((r) => r && r.env && !this.envValue(r.env));
  }

  async _startAndReport(entry, ctx, pick) {
    const att = await this._ensure(entry, ctx);
    if (!att.ok) return att;
    const tools = (att.tools || []).map((t) => t.name).join(' / ');
    return {
      ok: true,
      text: '已安装并挂载「' + entry.title + '」' +
        (pick === 'keep' ? '（以后都用，已记进本地能力目录）' : '（只这次，任务结束会卸）') + '。\n' +
        '可用工具：' + (tools || '（没有工具）') + '\n' +
        '先用 describe_capability 看参数，再 capability_call。',
    };
  }

  /**
   * 用户确认「只这次 / 以后都用 / 不装」→ 落盘（可选）→ 挂载。
   * @param {object} entry
   * @param {object} ctx {ask, signal}
   * @param {{online?:boolean}} [meta]
   */
  async _approveAndAttach(entry, ctx, meta) {
    if (!ctx || typeof ctx.ask !== 'function') {
      return { ok: false, text: '现在没有可以确认安装的人（输入条没接上），所以没有安装。' };
    }

    const cmd = [entry.command].concat(entry.args || []).join(' ');
    const lines = [
      '要安装能力「' + entry.title + '」吗？',
      '包：' + entry.package + '@' + entry.version,
      '命令：' + cmd,
      '风险：' + entry.risk,
      (entry.requires && entry.requires.length ? '需要：' + entry.requires.map((r) => r.env).join('、') : ''),
      (meta && meta.online ? '来源（未验证）：' + (entry.sourceUrl || '网络搜索') : ''),
      (entry.solves && entry.solves.length ? '用途：' + entry.solves.join('、') : ''),
      '安装后会以子进程运行，直到这次任务结束或你关掉。',
    ].filter(Boolean);

    let answer;
    try {
      answer = await ctx.ask({
        question: lines.join('\n').slice(0, 1800),
        options: [{ label: '只这次' }, { label: '以后都用' }, { label: '不装' }],
        allowMultiple: false,
        signal: ctx.signal,
      });
    } catch (err) {
      return { ok: false, text: '确认安装时出错：' + String((err && err.message) || err) };
    }

    const pick = this._askLabel(answer);
    if (pick === 'aborted') return { ok: false, text: '安装取消了。' };
    if (pick === 'timeout') return { ok: false, text: '没等到确认，所以没有安装。' };
    if (pick === 'no' || !pick) return { ok: false, text: '老大没有同意，所以没有安装。' };

    if (pick === 'keep') {
      const saved = this.catalog.saveLocal(Object.assign({}, entry, { keep: true, cleanup: 'keep' }));
      if (!saved.ok) return { ok: false, text: '批准了，但写本地目录失败：' + saved.error };
      entry.keep = true;
      entry.cleanup = 'keep';
    } else {
      entry.keep = false;
      entry.cleanup = 'detach';
    }

    const missing = this._missingRequires(entry);
    if (missing.length) {
      const detail = missing.map((r) => r.env + (r.url ? '（获取：' + r.url + '）' : '')).join('、');
      return {
        ok: false,
        text: (pick === 'keep' ? '能力已记进本地目录，但' : '这次还没装：') +
          '需要先配置环境变量：' + detail + '。配置后重启我，再 install_capability("' + entry.id + '")。',
      };
    }

    return this._startAndReport(entry, ctx, pick);
  }

  /**
   * 安装一个 find_capability 返回的候选（网上/已批准）。
   * @param {string} id
   * @param {object} ctx {ask, signal}
   */
  async install(id, ctx) {
    const entry = this._entryById(id);
    if (!entry) {
      return { ok: false, text: '能力目录/网上候选里没有「' + id + '」。先用 find_capability。' };
    }
    if (entry.kind === 'builtin' || entry.source === 'builtin') {
      return { ok: false, text: '「' + entry.id + '」是内置能力，直接调用 ' + (entry.tools || []).join(' / ') + '，不用安装。' };
    }
    if (entry.kind !== 'mcp') return { ok: false, text: 'v1 只支持安装 MCP 能力。' };
    if (this.attached.has(entry.id)) return { ok: true, text: '「' + entry.id + '」已经挂载了。' };

    if (entry.status === 'online') {
      if (!entry.package || !entry.version || !entry.command || !(entry.args || []).length) {
        return {
          ok: false,
          text: '这个候选没提取到固定安装命令，不能自动装。来源：' + (entry.sourceUrl || '（无）') +
            '\n可以让老大确认包名/版本，或者用 propose_capability 手写一个固定版本。',
        };
      }
      const v = validateEntry(entry, { source: 'agent' });
      if (v.error) return { ok: false, text: '候选数据不完整：' + v.error };
      return this._approveAndAttach(v.entry, ctx, { online: true });
    }

    /* 已批准的本地条目：不再问安装，只检查 key 再挂载 */
    const missing = this._missingRequires(entry);
    if (missing.length) {
      const detail = missing.map((r) => r.env + (r.url ? '（获取：' + r.url + '）' : '')).join('、');
      return { ok: false, text: '「' + entry.id + '」需要先配置环境变量：' + detail + '。配置后重启我再 install_capability。' };
    }
    const att = await this._ensure(entry, ctx);
    if (!att.ok) return att;
    const tools = (att.tools || []).map((t) => t.name).join(' / ');
    return { ok: true, text: '已挂载「' + entry.title + '」。可用工具：' + (tools || '（没有工具）') + '。' };
  }

  /**
   * 手写提议（一般用不到；install_capability 更常用）。
   * @param {object} spec  {id,title,solves,tags,package,version,command,args,risk,requires}
   * @param {object} ctx   {ask, signal}
   */
  async propose(spec, ctx) {
    if (!this.catalog) return { ok: false, text: '能力目录没接。' };
    const v = validateEntry(spec, { source: 'agent' });
    if (v.error) return { ok: false, text: '这个提议不能装：' + v.error };
    const e = v.entry;
    if (e.kind !== 'mcp') return { ok: false, text: 'v1 只支持提议 MCP 能力。' };

    const existing = this._entryById(e.id);
    if (existing && (existing.kind === 'builtin' || existing.source === 'builtin')) {
      return { ok: false, text: '「' + e.id + '」是内置能力，直接用，不用安装。' };
    }
    if (existing && existing.status === 'approved') {
      const missing = this._missingRequires(existing);
      if (missing.length) {
        return { ok: false, text: '「' + existing.id + '」需要先配置环境变量：' + missing.map((r) => r.env).join('、') + '。' };
      }
      const att = await this._ensure(existing, ctx);
      if (!att.ok) return att;
      const tools = (att.tools || []).map((t) => t.name).join(' / ');
      return { ok: true, text: '「' + existing.id + '」之前已经批准过了，已挂载。可用工具：' + (tools || '（没有工具）') + '。' };
    }
    return this._approveAndAttach(e, ctx, { online: false });
  }

  async detach(id) {
    const key = String(id || '').toLowerCase();
    const item = this.attached.get(key);
    if (!item) return { ok: false, text: '这个能力没有挂载：' + id };
    this.attached.delete(key);
    try { await item.client.close(); } catch (e) { /* 已经死了 */ }
    this.log('[capability] 已卸载 ' + key);
    return { ok: true, text: '已卸载：' + key };
  }

  async detachEphemeral() {
    const keys = [];
    for (const [id, item] of this.attached) if (!item.keep) keys.push(id);
    /* 并发收：每个 close 都会先同步 spawn taskkill，再 await。
     * 串行的话，应用在收第一个时退出，后面的就没人管了。 */
    await Promise.all(keys.map((id) => this.detach(id).catch(() => null)));
    return keys;
  }

  async closeAll() {
    const keys = Array.from(this.attached.keys());
    await Promise.all(keys.map((id) => this.detach(id).catch(() => null)));
    return keys;
  }

  status() {
    return Array.from(this.attached.entries()).map(([id, x]) => ({
      id,
      title: x.entry && x.entry.title,
      keep: !!x.keep,
      tools: (x.tools || []).map((t) => t.name),
    }));
  }
}

module.exports = { Gateway };
