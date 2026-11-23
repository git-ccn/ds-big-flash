/* ===========================================================================
 * 联网 —— web_fetch（读一个网址的正文）和 web_search（查关键词）
 *
 * ## 为什么 web_search 默认走 bing 而不是 duckduckgo
 *
 * 老大的机器在国内，`duckduckgo.com` 大概率直接超时。写一个"看起来很国际
 * 化"的默认值，结果是每次调工具都白等 15 秒再报错 —— 这不叫兜底，这叫装样子。
 * 所以默认顺序是 **bing（cn.bing.com）→ duckduckgo → 失败就如实说**。
 *
 * ## ⚠️ 抓网页这件事一定会有坏掉的一天
 *
 * 这里没有 API key，靠的是解析搜索结果页的 HTML。搜索引擎改一次版式，
 * 解析就废一次。所以：
 *   · 每一层失败都**继续往下试**，不是直接抛；
 *   · 全都失败时把"我试了什么、卡在哪"如实回给模型，让它改用 web_fetch
 *     直接读某个具体网址 —— 那条路不依赖任何页面版式，稳得多；
 *   · `web_fetch` 才是主力，`web_search` 只是"不知道网址时"的入口。
 *
 * ## 关于 body 大小
 *
 * 抓之前不知道多大，抓完立刻按 maxBytes 截断。不做这件事，一个 50MB 的
 * 页面就能把主进程的内存拖掉一大块 —— 而模型根本读不完 50MB，纯亏。
 * ========================================================================= */
'use strict';

const MAX_BYTES = 3 * 1024 * 1024;   // 单个页面最多收 3MB（正文早就够了）
const DEFAULT_CHARS = 8000;          // 交给模型的正文上限
const FETCH_TIMEOUT = 15_000;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/* Electron 28 带的 Node 18 有全局 fetch；万一某个环境没有，就如实报错，
 * 不要偷偷 require('undici') —— 那是新依赖，这个项目是零依赖的。 */
function hasFetch() {
  return typeof fetch === 'function';
}

function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (e) {
    return { error: '这不是一个能打开的网址：' + raw };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { error: '只支持 http / https，' + u.protocol + ' 不行' };
  }
  return { url: u };
}

/** 抓一个网址，返回文本。自带超时、体积上限、友好 UA。 */
async function fetchText(rawUrl, opts) {
  const o = opts || {};
  if (!hasFetch()) return { error: '这个环境里没有 fetch，联网功能用不了' };
  const c = checkUrl(rawUrl);
  if (c.error) return c;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), o.timeoutMs || FETCH_TIMEOUT);
  try {
    const res = await fetch(c.url.href, {
      method: 'GET',
      redirect: 'follow',
      signal: ctrl.signal,
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    });

    /* 只读文本类。图片 / 视频 / 二进制读了也没用，还白占内存。 */
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    const textual = ct === '' || /text\/|json|xml|javascript|x-www-form-urlencoded/.test(ct);
    if (!textual) {
      return { error: '这个网址返回的是 ' + (ct.split(';')[0] || '二进制') + '，不是能读的文字', status: res.status };
    }

    /* 边读边数，超了立刻停 —— 不要 res.text() 一把梭 */
    const reader = res.body && res.body.getReader ? res.body.getReader() : null;
    let buf = '';
    let bytes = 0;
    let cut = false;
    if (reader) {
      const dec = new TextDecoder('utf-8');
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        bytes += r.value.byteLength;
        buf += dec.decode(r.value, { stream: true });
        if (bytes >= (o.maxBytes || MAX_BYTES)) {
          cut = true;
          try { await reader.cancel(); } catch (e) { /* 关不掉就算了 */ }
          break;
        }
      }
      buf += dec.decode();
    } else {
      buf = await res.text();
    }

    return { status: res.status, url: res.url || c.url.href, type: ct, text: buf, truncated: cut, bytes };
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/abort/i.test(msg)) return { error: '等太久了（' + Math.round((o.timeoutMs || FETCH_TIMEOUT) / 1000) + ' 秒）没等到这个网址' };
    if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(msg)) return { error: '这个域名解析不出来，可能写错了或者连不上' };
    if (/ECONNREFUSED/i.test(msg)) return { error: '对方拒绝连接' };
    return { error: '抓取失败：' + msg };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------ HTML → 纯文本
 * 不用 cheerio / jsdom（新依赖）。这里只做"够模型读懂"的降级：
 * 砍掉不产生正文的块、块级标签变换行、去标签、解实体、压空白。 */

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  /* 各种空白：搜索结果摘要里 &ensp; 出现得极频繁（「2025年1月20日&ensp;·&ensp;」），
   * 表里没有它，几个 &xxx; 就会原样打进模型看到的正文 */
  ensp: ' ', emsp: ' ', thinsp: ' ', shy: '', zwj: '', zwnj: '',
  mdash: '—', ndash: '–', hellip: '…', middot: '·', times: '×',
  laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
  copy: '©', reg: '®', trade: '™', deg: '°', plusmn: '±', divide: '÷',
  bull: '•', sect: '§', para: '¶', dagger: '†', permil: '‰', prime: '′',
  ne: '≠', le: '≤', ge: '≥', infin: '∞', minus: '−', euro: '€', pound: '£',
};

function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, g) => {
    if (g[0] === '#') {
      const code = g[1] === 'x' || g[1] === 'X'
        ? parseInt(g.slice(2), 16)
        : parseInt(g.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return m;
      try { return String.fromCodePoint(code); } catch (e) { return m; }
    }
    const v = ENTITIES[g.toLowerCase()];
    return v === undefined ? m : v;
  });
}

function htmlToText(html) {
  let s = String(html || '');
  /* 注释整个去掉，不是换成空格：`前<!--x-->后` 在中文里就是「前后」，
   * 留个空格会变成「前 后」 */
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<(script|style|noscript|svg|canvas|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  /* 块级标签与换行类标签变换行，避免整页挤成一行 */
  s = s.replace(/<\s*(br|hr)\b[^>]*>/gi, '\n');
  s = s.replace(/<\/\s*(p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|pre|dd|dt)\s*>/gi, '\n');
  s = s.replace(/<\s*(li|tr)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  /* 全角空格、NBSP 统一成普通空格；连续空白压成一个；连续空行压成两条 */
  s = s.replace(/[\u00a0\u3000]/g, ' ');
  s = s.replace(/[ \t\f\v]+/g, ' ');
  s = s.replace(/ *\n */g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/* 从 HTML 里取 <title>，搜索/抓取时给模型一个好认的标题 */
function pickTitle(html) {
  const m = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(String(html || ''));
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : '';
}

/* --------------------------------------------------------------- web_fetch */
async function webFetch(args) {
  const url = String((args && args.url) || '').trim();
  if (!url) return { ok: false, text: '没给网址' };
  const max = Math.min(Math.max(Number(args && args.max_chars) || DEFAULT_CHARS, 500), 20000);

  const r = await fetchText(url, {});
  if (r.error) return { ok: false, text: r.error };

  const title = pickTitle(r.text);
  const body = /html|xml/.test(r.type) ? htmlToText(r.text) : r.text;
  const cut = body.length > max;
  const shown = cut ? body.slice(0, max) : body;

  const head = [];
  if (title) head.push('标题：' + title);
  head.push('网址：' + r.url);
  if (r.status && r.status >= 400) head.push('⚠ HTTP ' + r.status);
  if (cut) head.push('⚠ 正文一共 ' + body.length + ' 字，只给了前 ' + max + ' 字');
  if (r.truncated) head.push('⚠ 页面太大，抓到 ' + Math.round(r.bytes / 1024) + 'KB 就停了');

  return {
    ok: true,
    text: head.join('\n') + '\n\n' + (shown || '（这个页面没有可读的正文）'),
    title, url: r.url, chars: body.length,
  };
}

/* 解 duckduckgo 的跳转链接：//duckduckgo.com/l/?uddg=<编码后的真地址> */
function unwrapDdg(href) {
  const s = String(href || '');
  const i = s.indexOf('uddg=');
  if (i < 0) return s;
  const raw = s.slice(i + 5).split('&')[0];
  try { return decodeURIComponent(raw); } catch (e) { return s; }
}

function stripTags(x) {
  return decodeEntities(String(x || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/* bing 结果页：<li class="b_algo"> ... <h2><a href="...">标题</a></h2> ... <p>摘要</p> */
function parseBing(html, limit) {
  const out = [];
  const re = /<li[^>]*class="[^"]*b_algo[^"]*"[\s\S]*?<\/li>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < limit) {
    const block = m[0];
    const a = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!a) continue;
    const href = decodeEntities(a[1]);
    if (!/^https?:/i.test(href)) continue;
    /* 摘要可能在 <p> 里，也可能在 div class="b_caption" 里 */
    const p = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    out.push({ title: stripTags(a[2]), url: href, snippet: p ? stripTags(p[1]) : '' });
  }
  return out;
}

/* duckduckgo html 版：<a class="result__a" href="...">标题</a> + <a class="result__snippet">摘要</a> */
function parseDdg(html, limit) {
  const out = [];
  const re = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < limit) {
    const href = unwrapDdg(decodeEntities(m[1]));
    if (!/^https?:/i.test(href)) continue;
    out.push({ title: stripTags(m[2]), url: href, snippet: '' });
  }
  /* 摘要单独扫一遍，按顺序贴给上面几条 */
  const snip = [];
  const re2 = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = re2.exec(html))) snip.push(stripTags(m[1]));
  for (let i = 0; i < out.length && i < snip.length; i++) out[i].snippet = snip[i];
  return out;
}

/* -------------------------------------------------------------- web_search
 * 三层降级，每层都记下"卡在哪"，最后一起告诉模型。 */
async function webSearch(args) {
  const q = String((args && args.query) || '').trim().slice(0, 200);
  if (!q) return { ok: false, text: '没给要查的词' };
  const limit = Math.min(Math.max(Number(args && args.limit) || 5, 1), 8);

  const attempts = [];
  const tries = [
    {
      name: 'bing 中国',
      url: 'https://cn.bing.com/search?q=' + encodeURIComponent(q) + '&setlang=zh-CN',
      parse: parseBing,
    },
    {
      name: 'duckduckgo',
      url: 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q),
      parse: parseDdg,
    },
  ];

  for (const t of tries) {
    const r = await fetchText(t.url, { timeoutMs: 12_000 });
    if (r.error) { attempts.push(t.name + '：' + r.error); continue; }
    const hits = t.parse(r.text, limit);
    if (!hits.length) {
      attempts.push(t.name + '：页面打开了但一条结果也没解析出来（版式可能变了）');
      continue;
    }
    const lines = hits.map((h, i) =>
      (i + 1) + '. ' + (h.title || '(无标题)') + '\n   ' + h.url + (h.snippet ? '\n   ' + h.snippet : ''));
    return {
      ok: true,
      text: '搜「' + q + '」的结果（来源：' + t.name + '）：\n\n' + lines.join('\n\n') +
        '\n\n（只是搜索摘要，不是全文。摘要里没有你要的数字 / 名字 / 结论时，下一步是换一个更窄的词再搜一次，或者 web_fetch 打开上面某一条看原文 —— 别在这儿说「我再翻两条看看」，工具没有翻页这个动作。）',
      source: t.name, count: hits.length,
    };
  }

  return {
    ok: false,
    text: '搜索没成功。试过：\n· ' + attempts.join('\n· ') +
      '\n\n换个说法再搜一次，或者直接给我一个具体网址，我用 web_fetch 去读。',
  };
}

module.exports = { webFetch, webSearch, fetchText, htmlToText, decodeEntities, pickTitle, parseBing, parseDdg, unwrapDdg };
