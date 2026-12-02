/* ===========================================================================
 * 在线发现 MCP —— 方案 A
 *
 * 本地目录没有对应能力时，先查 GitHub 仓库搜索（从 raw README 抠安装命令），
 * 不够再用现有的 bing/DDG 搜索 + web_fetch 兜底，找 2~4 个候选交给老大挑。
 * 不引新依赖、不自动安装。
 *
 * 输出的是**候选**，不是认证过的能力：
 *   · 每条带来源 URL、包名、固定版本（从 npm registry / PyPI 解析）、需要的 key 名；
 *   · 标 verified:false；
 *   · 只有用户点「安装」、确认固定版本后，才会走 install_capability。
 *
 * ## 为什么不能只靠搜索摘要
 *
 * 搜索摘要里经常没有 `npx ...` 这种安装命令。所以对前几个 GitHub / MCP 目录
 * 结果要打开正文（GitHub 直接读 raw README），从里面抠包名、版本、环境变量。
 * 抠不到「固定版本 + npx/uvx」就不收这个候选，不猜一个包名。
 * ========================================================================= */
'use strict';

const https = require('https');
const { fetchText, parseBing, parseDdg, htmlToText, pickTitle } = require('../web');

const CACHE_TTL = 10 * 60 * 1000;
const MAX_CANDIDATES = 4;
const MAX_FETCH = 4;
const cache = new Map();

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function slugify(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'mcp';
}

function clip(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/* ------------------------------------------------------- 从 README 抠安装命令 */

/** `@scope/pkg@1.2.3` → { package, version }；没写版本时 version 为 null */
function splitPkgVersion(spec) {
  const s = String(spec || '').trim();
  const at = s.lastIndexOf('@');
  if (at > 0) {
    const name = s.slice(0, at);
    const ver = s.slice(at + 1);
    if (/^\d/.test(ver)) return { package: name, version: ver };
  }
  return { package: s, version: null };
}

/** 从 `"args": ["-y", "pkg@1.2.3", ...]` 里拆出字符串数组 */
function parseJsonArgs(raw) {
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"/g;
  let m;
  while ((m = re.exec(String(raw || '')))) {
    out.push(m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
  }
  return out;
}

/**
 * 从 README 里抠 npx / uvx 的安装命令（纯文本或 Claude Desktop JSON 配置）。
 * @returns {{command:string, package:string, version:string|null, args:string[]}|null}
 */
function extractInstall(text) {
  const t = String(text || '');

  /* README 里最常见的是 Claude Desktop 的 JSON 配置：
   *   "command": "uvx", "args": ["minimax-mcp", "-y"]
   * 纯文本正则抠不到这种，先按 JSON 结构抠。 */
  const cfg = /"command"\s*:\s*"(npx|uvx)"[\s\S]{0,800}?"args"\s*:\s*\[([^\]]*)\]/i.exec(t);
  if (cfg) {
    const command = cfg[1].toLowerCase();
    const args = parseJsonArgs(cfg[2]);
    const idx = args.findIndex((a) => a && a[0] !== '-');
    if (idx >= 0) {
      const pv = splitPkgVersion(args[idx]);
      if (pv.package) {
        const version = pv.version && !/^latest$/i.test(pv.version) ? pv.version : null;
        const fixed = args.slice();
        fixed[idx] = pv.package + (version ? '@' + version : '');
        if (command === 'npx' && !fixed.some((a) => a === '-y' || a === '--yes')) fixed.unshift('-y');
        return { command, package: pv.package, version, args: fixed };
      }
    }
  }

  let m = t.match(/npx\s+(?:-y|--yes)\s+(@?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9._-]+)?)(?:@([0-9][0-9a-z._-]*))?/i);
  if (!m) m = t.match(/npx\s+(@?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9._-]+)?)(?:@([0-9][0-9a-z._-]*))?/i);
  if (m) {
    const version = m[2] && !/^latest$/i.test(m[2]) ? m[2] : null;
    return {
      command: 'npx',
      package: m[1],
      version,
      args: ['-y', m[1] + (version ? '@' + version : '')],
    };
  }

  m = t.match(/uvx\s+([a-z0-9][a-z0-9._-]*)(?:@([0-9][0-9a-z._-]*))?/i);
  if (m) {
    const version = m[2] && !/^latest$/i.test(m[2]) ? m[2] : null;
    return {
      command: 'uvx',
      package: m[1],
      version,
      /* catalog 的校验要求 args 里出现 包@版本；uvx 也接受 package@version */
      args: [m[1] + (version ? '@' + version : '')],
    };
  }
  return null;
}

/** 从 README 里找它需要的环境变量 / key 名。只取名字，不取值。 */
function extractEnv(text) {
  const out = [];
  const seen = new Set();
  const re = /\b([A-Z][A-Z0-9_]{2,}(?:_API_KEY|_KEY|_TOKEN|_SECRET|_ACCESS_KEY|_ENDPOINT))\b/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const k = m[1];
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ env: k, label: k.replace(/_/g, ' ').toLowerCase() });
    if (out.length >= 3) break;
  }
  return out;
}

/* registry 解析精确版本（只解析、不下载）。失败返回 null。 */
function fetchJsonVersion(url, pick) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    let req;
    try {
      req = https.get(url, {
        headers: { 'User-Agent': UA, 'Accept': 'application/json' },
        timeout: 5000,
      }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return fin(null); }
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (buf.length < 256 * 1024) buf += c; });
        res.on('end', () => {
          try {
            const v = pick(JSON.parse(buf));
            fin(typeof v === 'string' ? v : null);
          } catch (e) { fin(null); }
        });
      });
      req.on('timeout', () => { try { req.destroy(); } catch (e) { /* 忽略 */ } fin(null); });
      req.on('error', () => fin(null));
    } catch (e) {
      fin(null);
    }
  });
}

function resolveNpmVersion(pkg) {
  if (!pkg) return Promise.resolve(null);
  return fetchJsonVersion(
    'https://registry.npmjs.org/' + encodeURIComponent(pkg) + '/latest',
    (j) => j && j.version,
  );
}

function resolvePypiVersion(pkg) {
  if (!pkg) return Promise.resolve(null);
  return fetchJsonVersion(
    'https://pypi.org/pypi/' + encodeURIComponent(pkg) + '/json',
    (j) => j && j.info && j.info.version,
  );
}

function searchUrl(q, engine) {
  const e = encodeURIComponent(q);
  return engine === 'ddg'
    ? 'https://html.duckduckgo.com/html/?q=' + e
    : 'https://cn.bing.com/search?q=' + e + '&setlang=en';
}

/** 搜索一次，拿到结构化结果。bing 失败退 DDG；都失败返回空。 */
async function searchHits(query, limit) {
  for (const engine of ['bing', 'ddg']) {
    const r = await fetchText(searchUrl(query, engine), { timeoutMs: 10000 });
    if (r && !r.error) {
      const hits = engine === 'ddg' ? parseDdg(r.text, limit) : parseBing(r.text, limit);
      if (hits.length) return hits;
    }
  }
  return [];
}

function looksLikeMcpHit(h) {
  const s = (h.url + ' ' + h.title + ' ' + h.snippet).toLowerCase();
  return /github\.com|modelcontextprotocol|model context protocol|\bmcp\b|smithery|glama|pulsemcp|awesome-mcp/.test(s);
}

/* 中文需求 → 英文关键词。GitHub 的仓库名/描述基本都是英文，直接搜中文
 * 命中率很低；这里只做常见词映射，不追求语义翻译。 */
const EN_HINTS = [
  ['视频编辑', 'video editing'], ['视频', 'video'], ['图片', 'image'], ['图像', 'image'],
  ['照片', 'image'], ['音频', 'audio'], ['音乐', 'music'], ['语音', 'voice'],
  ['克隆', 'clone'], ['文生', 'text-to'], ['图生', 'image-to'], ['生成', 'generation'],
  ['识别', 'recognition'], ['扫描', 'scan'], ['翻译', 'translate'], ['搜索', 'search'],
  ['浏览器', 'browser'], ['数据库', 'database'], ['地图', 'map'], ['邮件', 'email'],
  ['日历', 'calendar'], ['剪辑', 'editing'], ['表格', 'spreadsheet'],
];

function englishHints(need) {
  const out = [];
  const s = String(need || '');
  for (const pair of EN_HINTS) {
    if (s.indexOf(pair[0]) >= 0 && out.indexOf(pair[1]) < 0) out.push(pair[1]);
  }
  return out.join(' ');
}

/**
 * GitHub 仓库搜索是比爬 Bing 更可靠的 MCP 来源：
 * 直接拿到仓库名/描述/默认分支，再从 raw README 抠安装命令。
 * 匿名 API 有速率限制（10 次/分钟）；被限流就返回空，让下面的网页搜索兜底。
 */
async function githubCandidates(need, max) {
  const hints = englishHints(need);
  const query = ((hints ? hints + ' ' : '') + 'mcp').trim();
  const api = 'https://api.github.com/search/repositories?q=' + encodeURIComponent(query) +
    '&sort=stars&order=desc&per_page=' + Math.max(max, 5);
  const r = await fetchText(api, { timeoutMs: 10000 });
  if (!r || r.error) return { candidates: [], query, error: r && r.error };
  let j;
  try { j = JSON.parse(r.text); } catch (e) { return { candidates: [], query, error: 'GitHub 返回的不是 JSON' }; }
  if (j && j.message && j.items === undefined) return { candidates: [], query, error: 'GitHub 搜索失败：' + j.message };

  const items = (Array.isArray(j && j.items) ? j.items : []).filter((it) => {
    if (!it || !it.full_name) return false;
    const s = (it.full_name + ' ' + (it.description || '')).toLowerCase();
    if (!/mcp|model[-\s]?context[-\s]?protocol/.test(s)) return false;
    /* awesome / 列表类仓库的 README 里有别人的安装命令，容易张冠李戴 */
    return !/awesome|collection|list of|curated/i.test(it.full_name + ' ' + (it.description || ''));
  }).slice(0, Math.max(max, 5));

  const out = [];
  await Promise.all(items.map(async (it) => {
    const branch = it.default_branch || 'main';
    const raw = 'https://raw.githubusercontent.com/' + it.full_name + '/' + branch + '/README.md';
    const rr = await fetchText(raw, { timeoutMs: 8000 });
    if (!rr || rr.error) return;
    const text = String(rr.text || '').slice(0, 20000);
    const install = extractInstall(text);
    if (!install) return;
    const env = extractEnv(text);
    let version = install.version;
    if (!version) {
      version = install.command === 'uvx'
        ? await resolvePypiVersion(install.package)
        : await resolveNpmVersion(install.package);
    }
    if (!version) return;
    const pkg = install.package;
    const args = install.command === 'uvx' ? [pkg + '@' + version] : ['-y', pkg + '@' + version];
    out.push({
      id: 'web-' + slugify(pkg),
      title: clip(it.full_name + (it.description ? ' — ' + it.description : ''), 120),
      package: pkg,
      version,
      command: install.command,
      args,
      requires: env,
      sourceUrl: it.html_url || ('https://github.com/' + it.full_name),
      snippet: clip(it.description || text.slice(0, 220), 220),
      verified: false,
    });
  }));
  return { candidates: out.slice(0, max), query };
}

/**
 * 从一条搜索结果的正文里提取候选。
 * @returns {object|null}
 */
async function candidateFrom(hit) {
  const r = await fetchText(hit.url, { timeoutMs: 10000 });
  if (!r || r.error) return null;
  const body = /html|xml/i.test(r.type || '') ? htmlToText(r.text) : String(r.text || '');
  const text = body.slice(0, 12000);

  const install = extractInstall(text);
  const env = extractEnv(text);
  let version = install ? install.version : null;
  if (install && !version) {
    version = install.command === 'uvx'
      ? await resolvePypiVersion(install.package)
      : await resolveNpmVersion(install.package);
  }

  const title = clip(hit.title || pickTitle(r.text) || install.package || hit.url, 80);
  const snippet = clip(hit.snippet || text.slice(0, 220), 220);
  const sourceUrl = r.url || hit.url;

  if (!install) {
    return {
      title,
      sourceUrl,
      snippet,
      package: null,
      version: null,
      command: null,
      args: [],
      requires: env,
      verified: false,
      note: '没从页面里提取到 npx/uvx 安装命令，需要人工确认包名和版本',
    };
  }

  const pkg = install.package;
  const v = version || null;
  const command = install.command;
  const args = v
    ? (command === 'uvx' ? [pkg + '@' + v] : ['-y', pkg + '@' + v])
    : install.args;

  return {
    title,
    sourceUrl,
    snippet,
    package: pkg,
    version: v,
    command,
    args,
    requires: env,
    verified: false,
    id: 'web-' + slugify(pkg),
  };
}

/**
 * 主入口：按需求在线找 MCP 候选。
 * @param {string} need
 * @param {{max?:number}} [opts]
 * @returns {Promise<{ok:boolean, candidates:Array, searched:string[], error?:string}>}
 */
async function discover(need, opts) {
  const q = clip(need, 120);
  if (!q) return { ok: false, candidates: [], searched: [], error: '没有说要找什么能力' };

  const key = q.toLowerCase();
  const hitCache = cache.get(key);
  if (hitCache && Date.now() - hitCache.at < CACHE_TTL) {
    return Object.assign({}, hitCache.result, { cached: true });
  }

  const max = opts && opts.max ? opts.max : MAX_CANDIDATES;
  const searched = [];
  const candidates = [];
  const seenPkg = new Set();
  const seenUrl = new Set();

  /* 只收「能固定版本、能直接 npx/uvx 拉起」的候选；其余是噪音，
   * 列给老大反而像在敷衍。 */
  const add = (c) => {
    if (!c || !c.package || !c.version || !c.command || !(c.args || []).length) return false;
    const pkgKey = 'pkg:' + c.package;
    if (seenPkg.has(pkgKey) || seenUrl.has(c.sourceUrl)) return false;
    seenPkg.add(pkgKey);
    seenUrl.add(c.sourceUrl);
    candidates.push(c);
    return true;
  };

  /* 1) GitHub 仓库搜索（质量最高：仓库 + README 安装命令） */
  let ghError = '';
  try {
    const gh = await githubCandidates(q, max);
    searched.push('GitHub: ' + gh.query);
    for (const c of gh.candidates) add(c);
    if (gh.error) ghError = gh.error;
  } catch (e) {
    ghError = String((e && e.message) || e);
  }

  /* 2) 还不够就用 Bing / DDG 抓网页兜底 */
  let sawPages = false;
  if (candidates.length < max) {
    const queries = [
      q + ' MCP server github',
      q + ' "Model Context Protocol" server',
    ];
    const byUrl = new Map();
    for (const query of queries) {
      const hits = await searchHits(query, 6);
      searched.push(query);
      for (const h of hits) {
        if (!h || !h.url || byUrl.has(h.url)) continue;
        if (!looksLikeMcpHit(h)) continue;
        byUrl.set(h.url, h);
      }
      if (byUrl.size >= MAX_FETCH) break;
    }
    sawPages = byUrl.size > 0;
    const hits = Array.from(byUrl.values()).slice(0, MAX_FETCH);
    const raw = await Promise.all(hits.map((h) => candidateFrom(h).catch(() => null)));
    for (const c of raw) add(c);
  }

  if (!candidates.length) {
    const result = {
      ok: false,
      candidates: [],
      searched,
      error: sawPages
        ? '搜到了页面，但没从里面抠出「固定版本 + npx/uvx」的安装命令；需要人工确认包名，或者用 propose_capability 手写'
        : (ghError || '搜索没找到像 MCP server 的页面（可能网络不通，或者这个能力没有公开的 MCP）'),
    };
    cache.set(key, { at: Date.now(), result });
    return result;
  }

  const result = { ok: true, candidates: candidates.slice(0, max), searched };
  cache.set(key, { at: Date.now(), result });
  return result;
}

/** 给测试/诊断用：清缓存 */
function clearCache() { cache.clear(); }

module.exports = {
  discover, extractInstall, extractEnv, englishHints, githubCandidates,
  resolveNpmVersion, resolvePypiVersion,
  candidateFrom, searchHits, clearCache,
  slugify, MAX_CANDIDATES,
};
