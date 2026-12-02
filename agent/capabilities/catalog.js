/* ===========================================================================
 * 能力目录 —— 内置 + 本地已批准条目
 *
 * 这里只做「读、合并、校验、保存」，不启动任何进程。
 * 条目是给网关和主模型看的：id + 一句话 + 能解决什么 + 怎么装。
 *
 * ⚠️ 本地文件（capabilities.local.json）只由程序在用户批准后写；
 *    模型不能通过 write_file 碰它（在 AppData 下，文件工具本来就挡着）。
 * ========================================================================= */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ID_RE = /^[a-z][a-z0-9._-]{1,39}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9a-z.-]+)?$/i;
const RISKS = new Set(['low', 'medium', 'high']);
const KINDS = new Set(['builtin', 'mcp', 'cli', 'api']);

function asStringArray(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === 'string' && v.trim()) {
    return v.split(/[,，、;；]/).map((x) => x.trim()).filter(Boolean);
  }
  return [];
}

function validateEntry(raw, opts) {
  const o = opts || {};
  const e = raw && typeof raw === 'object' ? raw : {};
  const id = String(e.id || '').trim().toLowerCase();
  if (!ID_RE.test(id)) return { error: 'id 不合法（小写字母开头，2~40 位，a-z0-9._-）' };
  const kind = String(e.kind || '').trim().toLowerCase();
  if (!KINDS.has(kind)) return { error: 'kind 只能是 builtin / mcp / cli / api' };
  if (kind === 'builtin' && !Array.isArray(e.tools)) return { error: 'builtin 条目要有 tools 数组' };
  if (kind === 'cli' || kind === 'api') {
    return { error: kind + ' 这一类 v1 还不支持；先用 mcp，或者让老大手动加' };
  }

  const title = String(e.title || '').trim();
  if (!title) return { error: 'title 不能为空' };

  const entry = {
    id,
    title,
    kind,
    solves: asStringArray(e.solves),
    tags: asStringArray(e.tags).map((x) => x.toLowerCase()),
    examples: asStringArray(e.examples),
    tools: asStringArray(e.tools),
    risk: RISKS.has(String(e.risk || '').toLowerCase()) ? String(e.risk).toLowerCase() : 'medium',
    cleanup: e.cleanup === 'keep' ? 'keep' : 'detach',
    keep: e.keep === true || e.cleanup === 'keep',
    source: o.source || e.source || 'user',
  };
  if (typeof e.approvedAt === 'string') entry.approvedAt = e.approvedAt;

  /* 在线发现带回来的凭据要求：只存变量名/说明/获取地址，绝不存值。 */
  const requires = Array.isArray(e.requires)
    ? e.requires
      .filter((r) => r && typeof r.env === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(r.env))
      .slice(0, 5)
      .map((r) => ({
        env: r.env,
        label: String(r.label || r.env).slice(0, 80),
        url: r.url ? String(r.url).slice(0, 500) : '',
      }))
    : [];
  if (requires.length) entry.requires = requires;
  if (typeof e.sourceUrl === 'string' && e.sourceUrl) entry.sourceUrl = e.sourceUrl.slice(0, 500);
  if (e.verified === true) entry.verified = true;

  if (kind === 'mcp') {
    const command = String(e.command || '').trim();
    const version = String(e.version || '').trim();
    const pkg = String(e.package || '').trim();
    const args = asStringArray(e.args);
    if (!command) return { error: 'mcp 条目要有 command' };
    /* v1 只接受包管理器拉起；不让模型指定任意 exe */
    if (!/^(npx|uvx)$/i.test(command)) return { error: 'v1 只支持 npx / uvx 启动的 MCP' };
    if (!pkg) return { error: 'mcp 条目要有 package' };
    if (!VERSION_RE.test(version)) return { error: '必须固定版本（例如 1.2.3），不能是 latest / 空' };
    const spec = pkg + '@' + version;
    if (!args.some((a) => a === spec || a.endsWith('/' + spec))) {
      return { error: 'args 里要出现固定版本的包名：' + spec + '（不能写 latest）' };
    }
    if (args.some((a) => /(^|[/@])latest($|[:@])/i.test(a))) return { error: '不能使用 latest，必须固定版本' };
    entry.command = command;
    entry.package = pkg;
    entry.version = version;
    entry.args = args;
    entry.env = (e.env && typeof e.env === 'object' && !Array.isArray(e.env)) ? e.env : {};
    entry.timeout_ms = Number(e.timeout_ms) > 0 ? Number(e.timeout_ms) : 30000;
  }

  return { entry };
}

class Catalog {
  /**
   * @param {{builtinPath?:string, localPath?:string}} opts
   */
  constructor(opts) {
    const o = opts || {};
    this.builtinPath = o.builtinPath || path.join(__dirname, 'builtin.json');
    this.localPath = o.localPath || null;
    this.errors = [];
  }

  setLocalPath(p) { this.localPath = p || null; return this.localPath; }

  readJson(file) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const j = JSON.parse(raw);
      const list = Array.isArray(j) ? j : (j && Array.isArray(j.entries) ? j.entries : []);
      return { list, error: null };
    } catch (e) {
      if (e && e.code === 'ENOENT') return { list: [], error: null };
      return { list: [], error: '读不了 ' + file + '：' + String((e && e.message) || e) };
    }
  }

  /**
   * 合并内置 + 本地。内置优先；本地条目 id 和内置撞了就丢弃。
   * @returns {Array}
   */
  list() {
    this.errors = [];
    const out = [];
    const seen = new Set();

    const builtin = this.readJson(this.builtinPath);
    if (builtin.error) this.errors.push(builtin.error);
    for (const raw of builtin.list) {
      const v = validateEntry(raw, { source: 'builtin' });
      if (v.error) { this.errors.push('内置条目 ' + (raw && raw.id) + '：' + v.error); continue; }
      v.entry.source = 'builtin';
      if (seen.has(v.entry.id)) continue;
      seen.add(v.entry.id);
      out.push(Object.assign({ status: 'builtin' }, v.entry));
    }

    if (this.localPath) {
      const local = this.readJson(this.localPath);
      if (local.error) this.errors.push(local.error);
      for (const raw of local.list) {
        const v = validateEntry(raw, { source: raw && raw.source });
        if (v.error) { this.errors.push('本地条目 ' + (raw && raw.id) + '：' + v.error); continue; }
        if (seen.has(v.entry.id)) {
          this.errors.push('本地条目 ' + v.entry.id + ' 与内置同名，已忽略');
          continue;
        }
        seen.add(v.entry.id);
        out.push(Object.assign({ status: 'approved' }, v.entry));
      }
    }
    return out;
  }

  get(id) {
    const key = String(id || '').trim().toLowerCase();
    return this.list().find((e) => e.id === key) || null;
  }

  /**
   * v1：目录小，直接返回全部（内置在前、本地在后）。
   * 大目录再按 tags 预筛；匹配主体仍是主模型。
   */
  find(need, opts) {
    const o = opts || {};
    const list = this.list();
    const kind = o.kind ? String(o.kind).toLowerCase() : '';
    const limit = Math.min(Math.max(Number(o.limit) || 20, 1), 50);
    const filtered = kind ? list.filter((e) => e.kind === kind) : list;
    return filtered.slice(0, limit);
  }

  /** 版本指纹：目录变了，路由器缓存才失效 */
  version() {
    const list = this.list();
    const h = crypto.createHash('sha1');
    h.update(JSON.stringify(list));
    return h.digest('hex').slice(0, 12);
  }

  /**
   * 用户批准后写本地目录。原子写；坏文件当空处理（不要因为目录坏了装不了东西）。
   * @param {object} entry
   * @returns {{ok:boolean, error?:string, entry?:object}}
   */
  saveLocal(entry) {
    if (!this.localPath) return { ok: false, error: '没有配置本地目录路径' };
    const v = validateEntry(entry, { source: entry && entry.source });
    if (v.error) return { ok: false, error: v.error };
    const e = v.entry;
    e.source = e.source === 'builtin' ? 'user' : (e.source || 'user');
    e.approvedAt = new Date().toISOString();

    /* 不允许覆盖内置 id */
    const builtinIds = new Set(this.readJson(this.builtinPath).list.map((x) => String(x && x.id).toLowerCase()));
    if (builtinIds.has(e.id)) return { ok: false, error: '这个 id 是内置能力，不能覆盖' };

    const existing = this.readJson(this.localPath).list || [];
    const kept = existing.filter((x) => x && String(x.id).toLowerCase() !== e.id);
    kept.push(e);

    const payload = { version: 1, entries: kept };
    const tmp = this.localPath + '.' + process.pid + '.tmp';
    try {
      fs.mkdirSync(path.dirname(this.localPath), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, this.localPath);
      return { ok: true, entry: e };
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch (e2) { /* 忽略 */ }
      return { ok: false, error: '写本地目录失败：' + String((err && err.message) || err) };
    }
  }
}

module.exports = { Catalog, validateEntry, ID_RE, VERSION_RE };
