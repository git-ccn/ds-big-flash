/* ===========================================================================
 * agent/memory.js —— 她的长期记忆（跨会话）
 *
 * 解决的是三个问题，缺一个都不算"记得住"：
 *   1. 现在 history 只在内存里（main.js:235），关掉就没了；
 *   2. 超上限是 shift() **直接扔**（main.js:618），不是压缩；
 *   3. 重启后没有任何东西能被读回来。
 *
 * 设计取舍：
 *   - 文件用 gzip 存（memory.json.gz）。历史是中文闲聊，gzip 通常能压到
 *     原文字符的 1/4 ~ 1/6，再加上"要点化"这一步，几百轮对话也就是几十 KB。
 *     JSON 明文存的话，一年下来会变成几 MB 的垃圾堆。
 *   - 压缩（compact）是**混合**的：先试模型摘要，超时/报错就本地抽取兜底。
 *     这是老大选的方案 —— 退出时绝不能让网络把人卡在"关不掉"上。
 *   - 本模块**不 require electron / deepseek**，调模型的能力由外面用 `ask`
 *     注进来。这样它能被 node 直接跑测试（见 agent/memory.test.js），
 *     也不会和 deepseek.js 形成循环依赖。
 *   - 任何磁盘错误都吞掉：记忆坏了最多少记几句，绝不该让程序起不来。
 *
 * 数据结构：
 *   pins    老大亲口让她记住的事（每条 ≤ 100 字，最多 12 条）—— 进 system prompt，
 *           **不参与压缩**，只有 forget() 能清。
 *   points  长期要点（每条 ≤ 100 字，最多 30 条）—— 进 system prompt
 *   recent  最近几轮原文（≤ keepRecent 条）—— 重启时还原成 history
 *   三者分工：pins 负责"他交代过的"，points 负责"很久以前"，原文负责"刚才说了啥"。
 * ========================================================================= */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const VERSION = 1;
const FILE_NAME = 'memory.json.gz';

/* ---- 调参区：这几个数直接决定「她记得多少」和「提示词涨多少」 ---- */
const KEEP_RECENT = 8;        // 平时保留的原文条数（4 轮）
const KEEP_LIVE = 4;          // 压缩时**不参与**压缩的尾巴（2 轮），留点上下文
const COMPACT_AT = 10;        // recent 涨到这么多条就压
const MAX_POINTS = 30;        // 长期要点上限（30×100 字 ≈ 3k 字，提示词还扛得住）
const POINT_MAX = 100;        // 单条要点最多几个字
const MAX_PINS = 12;          // 「老大亲口让她记的」上限（和 points 分开数）
const SOFT_CHARS = 4000;      // recent 原文总字数超这个也压（防止几条超长消息绕过条数限制）
const FEED_MAX = 12000;       // 喂给模型的旧对话最多这么多字，多了砍最旧的
const MODEL_TIMEOUT = 2500;   // 模型摘要最多等这么久 —— 老大点退出时不能干等

/* 把一串文字截到 n 个字，别把 emoji / 生僻字切成半个代理对（会显示成方块） */
function clip(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  let cut = t.slice(0, n);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut + '…';
}

function blankStat() {
  return { turns: 0, charsIn: 0, charsOut: 0, modelOk: 0, modelFail: 0, local: 0 };
}

/* 从磁盘读回来的东西一律不信：类型不对就当没有，长度超了就截 */
function sanitizePoints(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((p) => typeof p === 'string' && p.trim())
    .map((p) => clip(p, POINT_MAX))
    .slice(-MAX_POINTS);
}

/* pins 是老大交代的，从磁盘读回来同样不信：类型不对、空的、超长的都收拾掉。
 * 兼容纯字符串（万一哪天有人手改过文件），当 t=0 收下，不丢内容。 */
function sanitizePins(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const p of arr) {
    const text = clip(typeof p === 'string' ? p : (p && p.text), POINT_MAX);
    if (!text) continue;
    out.push({ text, t: Number(p && p.t) || 0 });
  }
  return out.slice(-MAX_PINS);
}

function sanitizeRecent(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((m) => m && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content),
      t: Number(m.t) || 0,
    }));
}

/* 模型摘要的输出解析：一行一条，允许 "- / * / 1. / 1、" 这类前缀，
 * 拒绝标题行和空行。它偶尔会多话，多出来的废话按行丢掉就行，不必报错。
 *
 * 注意：这里**不封顶**。封顶统一交给 compact() 的 slice(-MAX_POINTS) —— 取尾部
 * 才能保住「最新」那几条。早先在这里 slice(0, MAX_POINTS) 截的是头部，模型一多吐
 * 就把刚发生的事全扔了、只剩陈年旧账，方向是反的。 */
function parsePoints(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*·•—]|\d+\s*[.)、:])\s*/, '').trim())
    .filter((l) => l && !/^#/.test(l) && l.length > 1)
    .map((l) => clip(l, POINT_MAX));
}

function withTimeout(p, ms) {
  return new Promise((resolve, reject) => {
    const wait = Math.max(200, Number(ms) || MODEL_TIMEOUT);
    const t = setTimeout(() => reject(new Error('COMPACT_TIMEOUT')), wait);
    Promise.resolve(p).then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

/**
 * 建一个记忆体。一个进程一个就够了（main.js 里只有一份 history）。
 * @param {{dir:string, keepRecent?:number, compactAt?:number, timeout?:number}} opts
 */
function createMemory(opts) {
  const o = opts || {};
  const dir = String(o.dir || '.');
  const file = path.join(dir, FILE_NAME);
  const keepRecent = Math.max(2, Number(o.keepRecent) || KEEP_RECENT);
  const compactAt = Math.max(3, Number(o.compactAt) || COMPACT_AT);
  const modelTimeout = Math.max(300, Number(o.timeout) || MODEL_TIMEOUT);

  let points = [];
  let pins = [];      // 老大亲口让她记的（不参与压缩，见 remember）
  let recent = [];
  let stat = blankStat();
  let lastCompactAt = 0;
  let dirty = false;        // 内存里有没落盘的东西
  let busy = false;         // 正在压缩（并发保护）
  let lastError = null;

  /* ---------------------------------------------------------------- 读 */
  function load() {
    let raw = null;
    try {
      raw = fs.readFileSync(file);
    } catch (e) {
      if (e && e.code === 'ENOENT') return { ok: true, fresh: true };   // 第一次跑，正常
      lastError = e;
      return { ok: false, fresh: true, error: e };
    }
    let obj = null;
    try {
      obj = JSON.parse(zlib.gunzipSync(raw).toString('utf8'));
    } catch (e) {
      /* 文件坏了（断电写一半 / 被手改坏）：留一份 .bad 备查，然后当新记忆启动。
         这里绝不能抛 —— 记忆坏了导致程序打不开，是本末倒置。 */
      lastError = e;
      try { fs.renameSync(file, file + '.bad-' + Date.now()); } catch (e2) { /* 改名也失败就算了 */ }
      return { ok: false, corrupt: true, error: e };
    }
    points = sanitizePoints(obj && obj.points);
    pins = sanitizePins(obj && obj.pins);
    recent = sanitizeRecent(obj && obj.recent);
    stat = Object.assign(blankStat(), (obj && obj.stat) || {});
    lastCompactAt = Number(obj && obj.lastCompactAt) || 0;
    dirty = false;
    return { ok: true, points: points.length, pins: pins.length, recent: recent.length };
  }

  /* ---------------------------------------------------------------- 写 */
  function saveSync() {
    const payload = {
      v: VERSION,
      updatedAt: new Date().toISOString(),
      lastCompactAt,
      points,
      pins,
      recent,
      stat,
    };
    const json = JSON.stringify(payload);
    let gz;
    try {
      gz = zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 9 });
    } catch (e) {
      lastError = e;
      return { ok: false, error: e, raw: Buffer.byteLength(json) };
    }
    /* 原子写：先写 .tmp 再 rename。直接往正式文件上写，写到一半断电就是半个 gzip，
       下次启动只能当损坏处理 —— 一次意外赔掉全部记忆，不能这么赌。 */
    const tmp = file + '.' + process.pid + '.tmp';
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmp, gz);
      fs.renameSync(tmp, file);
      dirty = false;
      stat.charsOut = gz.length;
      return { ok: true, bytes: gz.length, raw: Buffer.byteLength(json) };
    } catch (e) {
      lastError = e;
      try { fs.unlinkSync(tmp); } catch (e2) { /* 清不掉就留着 */ }
      return { ok: false, error: e, raw: Buffer.byteLength(json) };
    }
  }

  /* -------------------------------------------------------------- 写入历史 */
  function push(role, text) {
    const t = String(text == null ? '' : text).trim();
    if (!t) return false;
    recent.push({ role: role === 'assistant' ? 'assistant' : 'user', content: t, t: Date.now() });
    stat.turns += 1;
    stat.charsIn += t.length;
    dirty = true;
    /* 落盘不在这里做：每说一句话都写一次盘，SSD 都能听出动静。
       拖到「压缩触发」和「退出」两个时机统一写。 */
    return true;
  }

  function recentChars() {
    let n = 0;
    for (const m of recent) n += m.content.length + 8;
    return n;
  }

  function needsCompact() {
    if (recent.length >= compactAt) return true;
    return recentChars() >= SOFT_CHARS;
  }

  /* -------------------------------------------------- 老大让她自己记住的 */
  /* 和 points 的分工（这块是整个记忆里最容易做错的地方）：
   *   points = 聊着聊着**自动压出来**的，下一次模型摘要会**整版重写**它；
   *   pins   = 她当场写下的，**永不参与压缩**，只有老大能让她忘掉。
   * 要是把两者合成一个数组，那老大刚交代完「以后叫我老大」，下次压缩
   * 模型一重写就可能把它洗掉 —— 功能看着能用，实际一次都不该指望。
   * 所以宁可多一个字段，也要把「他亲口说的」和「你自己总结的」分开。 */
  function remember(text) {
    const t = clip(text, POINT_MAX);
    if (!t || t.length < 2) return { ok: false, reason: 'empty' };

    /* 同样的话说两遍（模型偶尔会）不占新位置，只把时间刷新成最近这次 */
    for (const p of pins) {
      if (p.text === t) {
        p.t = Date.now();
        dirty = true;
        const s0 = saveSync();
        return { ok: s0.ok, dup: true, count: pins.length, text: t };
      }
    }

    pins.push({ text: t, t: Date.now() });
    /* 超上限丢最旧的 —— 和 points 一个方向：新的比旧的值钱 */
    if (pins.length > MAX_PINS) pins = pins.slice(-MAX_PINS);
    dirty = true;
    /* 主动记的**当场落盘**。自动压缩那条路可以攒着一起写（省 SSD），
     * 这条路不行：她刚说完「我记住了」下一秒崩了，那句承诺就是空话。 */
    const s1 = saveSync();
    return { ok: s1.ok, dup: false, count: pins.length, text: t, bytes: s1.bytes || 0 };
  }

  /* ------------------------------------------------------- 本地兜底压缩 */
  /* 不用模型的那条路。质量一般，但它是**离线**的、**零成本**的、**不可能失败**的，
     所以模型那条路一挂，退出也不至于无脑把原文全存下来（那样等于没压缩）。 */
  function localDigest(msgs) {
    const lines = [];
    let q = '';
    for (const m of msgs) {
      if (m.role === 'user') { q = clip(m.content, 40); continue; }
      const a = clip(m.content, 40);
      if (q) { lines.push('老大说「' + q + '」，我答「' + a + '」'); q = ''; }
      else lines.push('我说「' + a + '」');
    }
    if (q) lines.push('老大说「' + q + '」（还没答上）');
    /* 每 3 行并成一条：条数不合并的话，压缩完要点只会换个形式继续膨胀 */
    const out = [];
    for (let i = 0; i < lines.length; i += 3) {
      out.push(clip(lines.slice(i, i + 3).join('；'), POINT_MAX));
    }
    return out;
  }

  /* ----------------------------------------------------- 模型摘要那条路 */
  function buildDigestRequest(olds, msgs) {
    const hist = msgs
      .map((m) => (m.role === 'user' ? '老大：' : '我：') + clip(m.content, 220))
      .join('\n')
      .slice(-FEED_MAX);
    const prev = olds.length ? olds.map((p) => '- ' + p).join('\n') : '（还没有）';
    const body = [
      '【已经记着的要点】',
      prev,
      '',
      '【这次要压进去的对话】',
      hist,
      '',
      /* 这一段参考 ai-agent 的 prompts/compaction.ts：摘要最容易失败的地方
       * 不是「不够短」，而是把具体值概括成一段读起来很对、却没法用的空话。
       * 所以必须显式要求保留文件名 / 路径 / 数字，并注明已经被否定的方向。 */
      '把上面两部分**合并成一版**新的要点，供你以后回忆；不要把旧要点和新内容两段并列写。规则：',
      '1. 只输出要点，一行一条。不要编号、不要 markdown、不要任何解释。',
      '2. 3~10 行，每行不超过 50 字。',
      '3. 优先留住：老大是什么样的人、他的偏好和习惯、聊过的事和结论、答应过他的事；具体的名字、路径、数字、文件名能留就留。',
      '4. 已经被否定的做法要注明（「A 试过不行，改用 B」），免得以后又走回去。',
      '5. 记不住的细节直接丢，不要编，也不要写「无法确定」。',
      '6. 不要输出情绪标记（[mood:...] / [use:...]），你只是在整理记忆。',
    ].join('\n');
    return {
      messages: [
        { role: 'system', content: '你是一个记忆压缩器。你只压缩，不聊天，不寒暄，不加情绪。' },
        { role: 'user', content: body },
      ],
      maxTokens: 500,
    };
  }

  /**
   * 压缩：把 recent 里较早的部分（不含最近 KEEP_LIVE 条）压成 points。
   * @param {(req:{messages:Array,maxTokens:number})=>Promise<{text?:string,error?:any}>} ask
   * @returns {Promise<{ok:boolean, via?:'model'|'local', reason?:string}>}
   */
  async function compact(ask, o2) {
    if (busy) return { ok: false, reason: 'busy' };
    const cut = Math.max(0, recent.length - KEEP_LIVE);
    /* 最后 KEEP_LIVE 条**永远不压**，退出时也不压。
     *
     * 一开始我让 flush 把剩下的也全压成要点，结果重启后 points 有、recent 空 ——
     * 她"记得"老大常让她看文件，却不知道刚才聊到哪，接不上话。
     * 这两轮原文撑死几百字节，留着比压掉值钱得多。
     * 所以 recent 本来就不够 KEEP_LIVE 条时，这里直接说没得压（flush 照样落盘）。 */
    if (cut === 0) return { ok: false, reason: 'nothing' };
    const pending = recent.slice(0, cut);
    const keep = recent.slice(cut);

    busy = true;
    let via = 'local';
    let fresh = null;
    try {
      if (typeof ask === 'function' && pending.length) {
        try {
          const req = buildDigestRequest(points, pending);
          const r = await withTimeout(ask(req), Number(o2 && o2.timeout) || modelTimeout);
          const got = r && r.text ? parsePoints(r.text) : null;
          if (got && got.length) { fresh = got; via = 'model'; }
          else { stat.modelFail += 1; }
        } catch (e) {
          lastError = e;
          stat.modelFail += 1;      // 超时 / 断网 / 没 key 都走这儿，回落本地
        }
      }

      if (via === 'model') {
        /* 模型是**重写**整版要点（旧要点也喂进去了），所以条数天然收敛，
           不会像本地那样只增不减。这是"极致压缩"真正的来源。 */
        points = fresh.slice(-MAX_POINTS);
        stat.modelOk += 1;
      } else {
        points = sanitizePoints(points.concat(localDigest(pending))).slice(-MAX_POINTS);
        stat.local += 1;
      }

      recent = keep;
      lastCompactAt = Date.now();
      dirty = true;
      return { ok: true, via, kept: keep.length, pushed: pending.length };
    } catch (e) {
      lastError = e;
      return { ok: false, reason: 'error', error: e };
    } finally {
      busy = false;
    }
  }

  /**
   * 退出 / 清空时用：压一次，然后**无论如何**都落盘。
   * 压缩失败也要存 —— 宁可存一份大的原文，也不能因为"没压成功"把历史丢光。
   */
  async function flush(ask, o2) {
    const out = { ok: true, compacted: false, via: null, saved: false, bytes: 0 };
    try {
      if (recent.length || points.length) {
        const r = await compact(ask, o2);
        out.compacted = !!r.ok;
        out.via = r.via || null;
      }
    } catch (e) {
      lastError = e;
      out.ok = false;
    }
    const s = saveSync();
    out.saved = !!s.ok;
    out.bytes = s.bytes || 0;
    out.raw = s.raw || 0;
    if (!s.ok) out.ok = false;
    return out;
  }

  /* ------------------------------------------------------------ 给外面用 */
  function recentSnapshot() {
    return recent.map((m) => ({ role: m.role, content: m.content }));
  }

  /* 拼进 system prompt 的那一段。没有记忆时返回空串 ——
     空着就别往提示词里塞「（空）」，那只会白白占字。

     两段分开列，因为**可信度不一样**：pins 是老大亲口让她记的，points 是
     模型自己压出来的二手总结。冲突时得让她听 pins 的，混成一段就分不出了。
     只有 points 时输出和以前**逐字一致** —— 提示缓存和已有单测都靠这条。 */
  function promptBlock() {
    if (!pins.length && !points.length) return '';
    const out = ['', ''];
    if (pins.length) {
      out.push('【老大亲口让你记住的 · 最优先，和下面那段冲突时以这里为准】');
      out.push(pins.map((p) => '- ' + p.text).join('\n'));
      out.push('这些是他明确交代过要你记着的，当成你本来就知道的事就行，不用刻意提起「你记过」。');
    }
    if (points.length) {
      if (pins.length) out.push('');
      out.push('【你记得的事 · 之前跟老大聊过、被压缩下来的】');
      out.push(points.map((p) => '- ' + p).join('\n'));
      out.push('这些是旧记忆，不是这次对话。别主动复述、别当成刚发生的事；跟这次说的冲突时，以这次为准。');
    }
    return out.join('\n');
  }

  /* 清空对话：忘掉这次聊的（recent），但**保留** points。
     理由：老大点「清空对话」是要重新开始这一段，不是要把她彻底洗脑 ——
     长期记忆是跨会话攒下来的，顺手抹掉太狠。要彻底忘 = 删掉那个 .gz 文件。 */
  function reset() {
    recent = [];
    dirty = true;
    return saveSync();
  }

  function forget() {
    points = [];
    pins = [];
    recent = [];
    stat = blankStat();
    lastCompactAt = 0;
    dirty = true;
    return saveSync();
  }

  function describe() {
    return {
      file,
      points: points.length,
      pins: pins.length,
      recent: recent.length,
      recentChars: recentChars(),
      bytes: stat.charsOut || 0,
      stat: Object.assign({}, stat),
      lastCompactAt,
      dirty,
      busy,
      error: lastError ? String(lastError.message || lastError) : null,
    };
  }

  return {
    load, saveSync, push, remember, needsCompact, compact, flush,
    recentSnapshot, promptBlock, reset, forget, describe,
    get points() { return points.slice(); },
    get pins() { return pins.slice(); },
    get recent() { return recent.slice(); },
    get file() { return file; },
    get dirty() { return dirty; },
  };
}

module.exports = {
  createMemory, parsePoints, clip,
  FILE_NAME, KEEP_RECENT, KEEP_LIVE, COMPACT_AT, MAX_POINTS, MAX_PINS, POINT_MAX, MODEL_TIMEOUT,
};
