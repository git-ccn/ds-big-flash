'use strict';

/* ===========================================================================
 * DS鲸鱼娘 —— 说话（语音合成）
 *
 * 两条路线，随时切换（右键 →「声音来源」），都留着：
 *
 *   edge    —— Edge 浏览器的「大声朗读」接口（msedge-tts 包）：不要 API key、
 *              不要信用卡、按量也不花钱，音色就是 Azure 那套神经语音（晓晓 / 云希…）。
 *              代价是**非官方**，微软随时可能改协议 —— 所以这里的每一层失败都只能
 *              静默降级成「这一句没声音」，绝不能让聊天因为语音挂掉。
 *
 *   volcano —— 火山引擎（字节）/ 方舟 Agent Plan 的语音合成，v3 单向流式：
 *              POST /api/v3/tts/unidirectional，一次把文本发完，音频按行流回来。
 *              要老大自己的 API Key（或者旧版控制台的 APPID + Access Token）。
 *              走官方接口，比 Edge 那条稳，音色也多。失败同样只丢这一句。
 *
 * 在这个文件里做四件事：
 *   1. 把模型吐出来的 markdown / 标记洗干净，变成能念的中文；
 *   2. 按 provider 分派合成（Edge 走 WebSocket，火山走 https POST）；
 *   3. 串行合成（Edge 同一个 WebSocket 上并发多路会串音），带 LRU 缓存；
 *   4. mp3 只留在内存里，由 main.js 的本地 http 服务按 id 吐给页面。
 *
 * 为什么不在页面里直接合成：那个接口要求 Edge 的 UA / Origin，浏览器这两样
 * 都改不了（改了也发不出去），请求会被挡回来。主进程里随便是因为走的是
 * 原生 WebSocket，头可以自己塞。见 msedge-tts README 的 Dec 2025 那条更新。
 *
 * 纯 node，不碰 electron —— 和 bubble-gate.js 一样，能单独 require 来测。
 * ========================================================================= */

/* Node 16（本机独立版）和 Electron 28 内置的 Node 18 都没有全局 WebCrypto，
   而 Sec-MS-GEC 签名要 crypto.subtle。先补上再说。 */
if (!globalThis.crypto || !globalThis.crypto.subtle) {
  try { globalThis.crypto = require('crypto').webcrypto; } catch (e) { /* 太老的 node 就认了 */ }
}

const https = require('https');
const http = require('http');
const nodeCrypto = require('crypto');
const { URL } = require('url');
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

/* ------------------------------------------------------------- 供应商（两选一） */

const PROVIDERS = ['edge', 'volcano', 'breeze', 'mimo'];

const DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural';

/* 菜单里给的几个音色。方言音色（晓北 / 晓妮）是 preview 状态，随时可能下线，
   所以不放菜单里 —— 真要试，手动写 cfg.voiceName 就行。 */
const VOICES = [
  { name: 'zh-CN-XiaoxiaoNeural', label: '晓晓 · 温柔女声（默认）' },
  { name: 'zh-CN-XiaoyiNeural', label: '晓伊 · 少女音' },
  { name: 'zh-CN-YunxiNeural', label: '云希 · 年轻男声' },
  { name: 'zh-CN-YunjianNeural', label: '云健 · 沉稳男声' },
  { name: 'zh-CN-YunyangNeural', label: '云扬 · 播音男声' },
];

/* 火山音色，都是「豆包语音合成 2.0」那批（X-Api-Resource-Id = seed-tts-2.0）。
   这张表里只放真机合成通过的 —— 别照名字猜，音色和资源 ID 绑死，对不上时服务端
   报 code=55000000 resource ID is mismatched with speaker related resource（moon 系列
   就是这么栽的：同一个 key 下 uranus 全通，moon 一个都不行）。
   控制台里看到别的 ID 想试，直接填 cfg.voiceName，菜单点不到也认。 */
const VOLCANO_VOICES = [
  { name: 'zh_female_vv_uranus_bigtts', label: 'VV · 女声（默认，还能说东北话）' },
  { name: 'zh_female_gaolengyujie_uranus_bigtts', label: '高冷御姐' },
  { name: 'zh_female_xiaohe_uranus_bigtts', label: '小何 · 女声' },
  { name: 'zh_male_yangguangqingnian_uranus_bigtts', label: '阳光青年 · 男声' },
  /* 老大自己复刻出来的音色，单独占一个槽位而不是只在菜单里临场露一下脸 ——
     否则一旦切到上面任何一个官方音色，它就再也选不回来了，只能手改 config.json。
     注意它和官方音色走的是**两套资源**：复刻音色配 seed-icl-2.0，官方配 seed-tts-2.0，
     配错服务端一律回 55000000「音色不匹配」。自动对齐在 main.js 的 volcanoResourceOf。
     以后再复刻新声音，把下面的 name 换成新的 S_xxx 即可。 */
  { name: 'S_l80ebQ7m2', label: '🐳 我的复刻音色（老大自己练的）' },
];

/* BreezeBlue（breezeblue.ai）的音色 —— 走它自己的开发者接口，不是火山也不是 Edge。
   voc_xxx 是它平台上的音色 ID（音色库里点开就有）。想换成别的音色，
   照抄页面上的 Voice ID 填 cfg.voiceName 就行，不用回来改这张表。
   界面菜单里只是为了有个默认值，免得第一次切过去时 voiceName 是空的。 */
const BREEZE_VOICES = [
  { name: 'voc_8yud7hz7c9q2', label: '大肥鱼（迷糊版）· 奶气少女音（默认）' },
];
const BREEZE_ENDPOINT = 'https://api.breeze.blue/v1/text-to-speech/';
const BREEZE_TIMEOUT = 30000;
/* 每句话都从头握手太贵：实测到 api.breeze.blue 是 DNS 43ms + TCP 244ms +
   TLS 203ms ≈ 0.45 秒（出口在 Cloudflare），而合成一句也才 0.5–3 秒。
   复用连接把这半秒省掉，第一句之后基本只花合成的钱。 */
const breezeAgent = new https.Agent({ keepAlive: true, maxSockets: 2, keepAliveMsecs: 30000 });
/* 流式端点（/stream）的看门狗：它只等「开始吐数据」，不等收完。 */
const BREEZE_STREAM_TIMEOUT = 30000;

/* ---------------------------------------------------- 小米 MiMo（语音合成）
 * 官方文档：https://mimo.mi.com/docs/zh-CN/api/audio/tts-post
 *
 * 它不按「TTS 专用端点」出牌：合成的请求打在 **Chat Completions** 上。
 *   POST https://api.xiaomimimo.com/v1/chat/completions
 *   头：api-key: sk-xxx   ← 不是 Authorization: Bearer，也不是 X-Api-Key
 *   体：{ model:'mimo-v2.5-tts',
 *        messages:[ {role:'user',      content:'<风格提示，可省>'},
 *                   {role:'assistant', content:'<要念的文本>'} ],   ← 文本必须放 assistant
 *        audio:{ format:'mp3', voice:'冰糖' } }
 *   回：choices[0].message.audio.data 是 **base64 音频**（不是裸二进制）。
 *
 * 三个坑（官方文档写明，实测也对得上）：
 *   1. messages 里没有 assistant 那条 → 400（TTS 模型只认这条是「要合成的内容」）；
 *   2. 不带 audio 字段 → 500；
 *   3. format 默认是 wav。本地服务一律按 audio/mpeg 吐（urlOf 也是 .mp3），
 *      所以这里显式要 mp3，免得拿 WAV 数据配错 MIME 播不出来。
 *
 * 音色就是中文名/英文名本身（voice 收的就是"冰糖"两个字），不像 Edge 的
 * *Neural、Breeze 的 voc_ 有前缀好认 —— belongsTo 里靠下面这张表查。
 */
const MIMO_ENDPOINT = 'https://api.xiaomimimo.com/v1/chat/completions';
const MIMO_MODEL = 'mimo-v2.5-tts';
/* 长句是现生成的，比 Edge 慢：实测 30 字 2~6 秒，留够 40 秒 */
const MIMO_TIMEOUT = 40000;
/* 预置音色（文档「预置音色列表」）。mimo_default 在中国集群 = 冰糖。 */
const MIMO_VOICES = [
  { name: 'mimo_default', label: 'MiMo 默认（冰糖 · 女声）' },
  { name: '冰糖', label: '冰糖 · 中文女声' },
  { name: '茉莉', label: '茉莉 · 中文女声' },
  { name: '苏打', label: '苏打 · 中文男声' },
  { name: '白桦', label: '白桦 · 中文男声' },
  { name: 'Mia', label: 'Mia · 英文女声' },
  { name: 'Chloe', label: 'Chloe · 英文女声' },
  { name: 'Milo', label: 'Milo · 英文男声' },
  { name: 'Dean', label: 'Dean · 英文男声' },
];
/* 跟 Breeze 一样挂一个复用连接：省掉每句的 DNS + TCP + TLS */
const mimoAgent = new https.Agent({ keepAlive: true, maxSockets: 2, keepAliveMsecs: 30000 });

/* 方舟 Agent Plan 和豆包语音控制台是两个入口，路径不一样（方舟那条多一段 /plan）。
   默认先试方舟那条 —— 文档给的就是它；不通再换通用的。老大从哪个控制台拿的 key
   都不用改代码。 */
const VOLCANO_ENDPOINTS = [
  'https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional',
  'https://openspeech.bytedance.com/api/v3/tts/unidirectional',
];
const VOLCANO_TIMEOUT = 30000;
const VOLCANO_RESOURCE_ID = 'seed-tts-2.0';

/* 供应商名字容错：config.json 里手写成 volc / 火山 / breeze / 蓝风 都认。
   认不出就回 edge —— 宁可回那个不要 key 的。 */
function normProvider(p) {
  const s = String(p == null ? '' : p).trim().toLowerCase();
  if (!s) return 'edge';
  if (/^(breeze|breezeblue|breeze-tts|blue|蓝风)$/.test(s)) return 'breeze';
  if (/^(mimo|mimo-tts|xiaomimimo|xiaomi|mi|小米)$/.test(s)) return 'mimo';
  if (/^(volcano|volc|bytedance|fire|火山)$/.test(s)) return 'volcano';
  return 'edge';
}

function voicesOf(provider) {
  const p = normProvider(provider);
  if (p === 'breeze') return BREEZE_VOICES;
  if (p === 'mimo') return MIMO_VOICES;
  return p === 'volcano' ? VOLCANO_VOICES : VOICES;
}

function defaultVoiceOf(provider) {
  const p = normProvider(provider);
  if (p === 'breeze') return BREEZE_VOICES[0].name;
  if (p === 'mimo') return MIMO_VOICES[0].name;
  return p === 'volcano' ? VOLCANO_VOICES[0].name : DEFAULT_VOICE;
}

/* 这个音色名是哪个来源的？三家各有各的命名习惯，按前缀分辨：
     Edge / Azure   → *Neural
     BreezeBlue     → voc_xxxxx
     火山            → *bigtts / BVxxx_streaming / 复刻出来的 S_xxx / custom_zh_xxx
   这样老大在 config.json 里手填一个不在菜单表里的音色，切来切去也不会被默认音色冲掉。
   注意顺序：先判 voc_（Breeze 的前缀是硬的），剩下的才归火山。 */
function belongsTo(name, provider) {
  const n = String(name == null ? '' : name).trim();
  if (!n) return false;
  const p = normProvider(provider);
  if (p === 'edge') return /Neural$/i.test(n);
  if (p === 'breeze') return /^voc_/i.test(n);
  if (p === 'mimo') return /^mimo_/i.test(n) || MIMO_VOICES.some((v) => v.name === n);
  /* 火山：剩下的都算它，但要把 MiMo 那几个名字摘出去 —— 否则从 MiMo 切到火山时
     会把「冰糖」当成火山的自定义音色留着，一问就 400。 */
  return !/Neural$/i.test(n) && !/^voc_/i.test(n) && !/^mimo_/i.test(n)
    && !MIMO_VOICES.some((v) => v.name === n);
}

/* 一句话最多念多少字。她自己聊天的正文很少超过这个数；
   真超了就是一大段，念到哪儿算哪儿，别让人干等。
   火山 v1 接口对文本有 1024 字节的限制，260 个汉字（GBK 约 520 字节）在里面。 */
const MAX_CHARS = 260;

/* 内存里最多留几段音频。24 条 × 二三十 KB，量级在 1MB 以内。 */
const CACHE_MAX = 24;

/* 单次合成的上限。实测 Edge 20 字的句子 0.4–1.7s 回来，给到 25s 已经很宽松；
   真卡住了要尽快放手，不然后面的句子全堵在队列里。 */
const SYNTH_TIMEOUT = 25000;

let tts = null;                 // Edge WebSocket 单例（复用连接，省掉每次握手）
let ttsVoice = '';              // 当前连接上的音色
let chain = Promise.resolve();  // 串行队列
let seq = 0;

const byId = new Map();         // id  -> Buffer
const byKey = new Map();        // key -> id
const lru = [];                 // 按写入顺序，用来淘汰
/* 正在流式合成的句子：id -> 会话。音频还没收完，但已经可以开始播了。
   收完就转正进 byId（同一个 id），之后走普通缓存那条路。 */
const streams = new Map();

/* ---------------------------------------------------------------- 文本清洗 */
function clean(input) {
  let t = String(input == null ? '' : input);
  if (!t) return '';

  t = t.replace(/```[\s\S]*?```/g, ' ');          // 代码块整段跳过：念出来是一串噪音
  t = t.replace(/~~~[\s\S]*?~~~/g, ' ');
  t = t.replace(/`([^`]*)`/g, '$1');              // 行内代码留内容
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');    // 图片整个不要
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');  // 链接只念文字
  t = t.replace(/https?:\/\/\S+/g, ' ');          // 裸链接不念
  t = t.replace(/\*\*([^*]+)\*\*/g, '$1');
  t = t.replace(/__([^_]+)__/g, '$1');
  t = t.replace(/\*([^*]+)\*/g, '$1');
  t = t.replace(/~~([^~]+)~~/g, '$1');
  /* 单下划线斜体：只在两侧都不是字母数字时才当强调 ——
     否则 snake_case / __proto__ 这类会被吃掉半截。 */
  t = t.replace(/(?<![A-Za-z0-9])_([^_\n]{1,80})_(?![A-Za-z0-9])/g, '$1');
  t = t.replace(/^\s{0,3}#{1,6}\s*/gm, '');       // 标题的 #
  t = t.replace(/^\s*>\s?/gm, '');                // 引用
  t = t.replace(/^\s*[-*+]\s+/gm, '');            // 列表符号
  t = t.replace(/^\s*\d+[.)、]\s+/gm, '');
  t = t.replace(/\|/g, ' ');                      // 表格竖线
  /* emoji / 箭头 / 勾叉这类符号：念不出来，还会让引擎在中间莫名停顿 */
  t = t.replace(/[\u{1F000}-\u{1FAFF}\u{2190}-\u{21FF}\u{2300}-\u{23FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}]/gu, '');
  t = t.replace(/[ \t\u00a0]+/g, ' ').replace(/\n+/g, ' ').trim();

  if (!t) return '';
  /* 只剩标点（她回了个「……」或者「！！」）就别浪费一次合成了 */
  if (!/[\u4e00-\u9fa5A-Za-z0-9]/.test(t)) return '';

  if (t.length > MAX_CHARS) {
    const cut = t.slice(0, MAX_CHARS);
    const m = cut.match(/^[\s\S]*[。！？!?…]/);    // 尽量切在句末，别切半个词
    t = (m ? m[0] : cut).trim();
  }
  return t;
}

/* 语速：配置里写 '0%' / '+25%' 都行，手写成 1.2 这种倍数也认（= +20%） */
function normRate(r) {
  const s = String(r == null ? '' : r).trim();
  if (!s) return '0%';
  if (/^[+-]?\d+%$/.test(s)) return s;
  const v = Number(s);
  if (!Number.isFinite(v)) return '0%';
  return (v >= 1 ? '+' : '') + Math.round((v - 1) * 100) + '%';
}

/* 火山的语速是个整数：[-50,100]，100 = 2.0 倍，-50 = 0.5 倍 —— 正好等于百分比数值。
   '0%' → 0，'+25%' → 25，'-15%' → -15。越界会被判参数错，先夹住。 */
function volcanoSpeechRate(rate) {
  const n = Number(String(normRate(rate)).replace('%', '')) || 0;
  return Math.round(Math.min(100, Math.max(-50, n)));
}

/* ------------------------------------------------- Edge：连接与合成 */
function resetTts() {
  if (tts) { try { tts.close(); } catch (e) { /* 已经在关了 */ } }
  tts = null;
  ttsVoice = '';
}

function ensure(voice) {
  if (tts && ttsVoice === voice) return Promise.resolve(tts);
  resetTts();
  const inst = new MsEdgeTTS({ connectionTimeoutMs: 8000, synthesisTimeoutMs: 20000 });
  return inst.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3)
    .then(() => { tts = inst; ttsVoice = voice; return inst; })
    .catch((err) => { try { inst.close(); } catch (e) { /* ignore */ } throw err; });
}

function synthOnce(text, voice, rate) {
  return ensure(voice).then((inst) => new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    const timer = setTimeout(() => finish(reject, new Error('合成超时')), SYNTH_TIMEOUT);

    let audioStream;
    try {
      /* 注意 ProsodyOptions 没有默认值，不传 rate 模板里会写 rate="undefined"。
         实测服务器当默认值处理，但这里一律显式给，少一个变量。 */
      ({ audioStream } = inst.toStream(text, { rate }));
    } catch (e) {
      return finish(reject, e);
    }

    const chunks = [];
    audioStream.on('data', (c) => chunks.push(Buffer.from(c)));
    audioStream.on('error', (e) => finish(reject, e));
    audioStream.on('end', () => finish(resolve, Buffer.concat(chunks)));
    audioStream.on('close', () => finish(resolve, Buffer.concat(chunks)));
  }));
}

/* 连接闲置一阵会被微软那头掐掉，签名也有 5 分钟窗口。
   第一次失败就重建连接重试一次 —— 比把「今天她突然不说话了」丢给老大强。 */
function synthWithRetry(text, voice, rate) {
  return synthOnce(text, voice, rate).catch(() => {
    resetTts();
    return synthOnce(text, voice, rate).catch((e2) => { resetTts(); throw e2; });
  });
}

/* ------------------------------- 火山 / 方舟：v3 单向流式（HTTP chunked） */

/* 鉴权两种，按填了什么自动选（文档 2.1 鉴权 Request Headers）：
   · 新版控制台 / 方舟 Agent Plan：只填 API Key → X-Api-Key
   · 旧版控制台：APPID + Access Token → X-Api-App-Id + X-Api-Access-Key
   同一个接口，区别只在头。 */
function hasVolcanoKey(o) {
  const opt = o || {};
  if (String(opt.apiKey == null ? '' : opt.apiKey).trim()) return true;
  return !!(String(opt.appid == null ? '' : opt.appid).trim() && String(opt.token == null ? '' : opt.token).trim());
}

function volcanoHeaders(o, reqid) {
  const opt = o || {};
  const h = {
    'X-Api-Resource-Id': String(opt.resourceId == null ? '' : opt.resourceId).trim() || VOLCANO_RESOURCE_ID,
    'X-Api-Request-Id': reqid,
    /* 带上它，服务端在最后那一包里多给一个 usage（计费字符数）。
       合成成功时打进日志，老大想知道今天念了多少字不用再翻控制台。 */
    'X-Control-Require-Usage-Tokens-Return': '*',
  };
  const apiKey = String(opt.apiKey == null ? '' : opt.apiKey).trim();
  const appid = String(opt.appid == null ? '' : opt.appid).trim();
  const token = String(opt.token == null ? '' : opt.token).trim();
  if (apiKey) h['X-Api-Key'] = apiKey;
  else if (appid && token) { h['X-Api-App-Id'] = appid; h['X-Api-Access-Key'] = token; }
  return h;
}

/* 发一包，把回来的 chunked 一行一行吃掉。服务端一行一个 JSON：
     {code:0, data:"<base64音频片段>"} … 最后 {code:20000000, message:"ok", usage:{...}}
   **一次 data 事件不一定正好是一行**，所以自己留个 buf 切 —— 这是最容易坏的一处，
   切错了表现是「有时能出声有时不能」，很难查。 */
function postTtsStream(endpoint, headers, bodyObj, timeout) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(endpoint); } catch (e) { return reject(new Error('火山接口地址不对：' + endpoint)); }
    const lib = u.protocol === 'http:' ? http : https;
    const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const audio = [];
    let buf = '';
    let usage = null;
    let logid = '';
    let settled = false;
    const ok = (v) => { if (!settled) { settled = true; resolve(v); } };
    const bad = (e) => { if (!settled) { settled = true; reject(e); } };

    function take(line) {
      if (settled) return;
      let j = null;
      try { j = JSON.parse(line); } catch (e) { return; }        // 空行 / 杂包，跳过
      const code = Number(j.code);
      if (code === 20000000) {                                   // 合成结束
        if (j.usage) usage = j.usage;
        if (!audio.length) return bad(new Error('火山说合成完了，但一个音频包都没给'));
        return ok({ buf: Buffer.concat(audio), usage, logid });
      }
      if (code > 0) {
        const e = new Error('火山合成失败 code=' + code + ' ' + (j.message || '') + (logid ? '（logid ' + logid + '）' : ''));
        /* 只有「这个入口不认我」才值得换另一个入口再试。已经走到业务层、报的是
           「音色和资源对不上」这种，说明入口和 key 都是对的 —— 换条路径只会多一句
           401，把真正的错因埋在后面。 */
        e.tryNextEndpoint = looksLikeWrongEndpoint(j.message);
        try { res.destroy(); } catch (e2) { /* 已经在关了 */ }
        return bad(e);
      }
      if (j.data) {
        try { audio.push(Buffer.from(String(j.data), 'base64')); } catch (e) { /* 坏包丢掉，别整句作废 */ }
      }
    }

    let req;
    try {
      req = lib.request({
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: (u.pathname || '/') + (u.search || ''),
        method: 'POST',
        headers: Object.assign({
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
        }, headers || {}),
      }, (res) => {
        logid = String(res.headers['x-tt-logid'] || '');
        if (res.statusCode !== 200) {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { if (raw.length < 1000) raw += c; });
          res.on('end', () => {
            const e = new Error('火山 HTTP ' + res.statusCode + (logid ? '（logid ' + logid + '）' : '') + '：' + String(raw).replace(/\s+/g, ' ').slice(0, 220));
            e.tryNextEndpoint = true;
            bad(e);
          });
          return;
        }
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (line) take(line);
          }
        });
        res.on('end', () => {
          if (buf.trim()) take(buf.trim());
          if (settled) return;
          if (!audio.length) return bad(new Error('火山说合成完了，但一个音频包都没给'));
          ok({ buf: Buffer.concat(audio), usage, logid });
        });
        res.on('error', bad);
      });
    } catch (e) {
      return bad(e);
    }

    req.on('error', bad);
    req.setTimeout(timeout || VOLCANO_TIMEOUT, () => {
      const e = new Error('火山合成超时（' + Math.round((timeout || VOLCANO_TIMEOUT) / 1000) + ' 秒）');
      e.noRetryOther = true;
      try { req.destroy(); } catch (e2) { /* ignore */ }
      bad(e);
    });
    req.end(payload);
  });
}

/**
 * 合成一段。成功给 Buffer，失败 throw（speak 会兜住，只丢这一句）。
 * @param {string} text 已经 clean 过的
 * @param {{apiKey?:string, appid?:string, token?:string, resourceId?:string,
 *          voice?:string, rate?:string, endpoint?:string, timeout?:number}} o
 */
function volcanoSynth(text, o) {
  const opt = o || {};
  if (!hasVolcanoKey(opt)) {
    throw new Error('火山的凭据还没填：新版控制台填 volcanoApiKey（API Key）；旧版填 volcanoAppId + volcanoToken');
  }
  const voiceType = String(opt.voice == null ? '' : opt.voice).trim() || VOLCANO_VOICES[0].name;
  const reqid = (typeof nodeCrypto.randomUUID === 'function')
    ? nodeCrypto.randomUUID()
    : (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10));

  const body = {
    user: { uid: 'ds-whale' },
    req_params: {
      text,
      speaker: voiceType,
      audio_params: {
        format: 'mp3',
        sample_rate: 24000,
        /* 语速 [-50,100]，0 是原速 */
        speech_rate: volcanoSpeechRate(opt.rate),
      },
    },
  };

  /* endpoint 可以只给一条，也可以给一串（测试要同时盯着两个入口的行为） */
  const eps = Array.isArray(opt.endpoint)
    ? opt.endpoint.map((x) => String(x == null ? '' : x).trim()).filter(Boolean)
    : (String(opt.endpoint == null ? '' : opt.endpoint).trim() ? [String(opt.endpoint).trim()] : []);
  const list = eps.length ? eps : VOLCANO_ENDPOINTS;
  return tryEndpoints(list, volcanoHeaders(opt, reqid), body, opt.timeout).then((r) => {
    /* 服务端按 X-Control-Require-Usage-Tokens-Return 把计费字符数带回来了，
       顺手记一行 —— 想知道今天念了多少字不用再翻控制台 */
    if (r && r.usage && r.usage.text_words) console.log('[voice] 火山用量：' + r.usage.text_words + ' 字');
    return r.buf;
  });
}

/* ------------------------------------------- BreezeBlue：一次 POST 拿整段 mp3
 *
 * 接口跟前一家完全不是一路：
 *   POST https://api.breeze.blue/v1/text-to-speech/{voice_id}?output_format=mp3
 *   头：xi-api-key（不是 Authorization，也不是 X-Api-Key）/ content-type
 *   体：{ text, voice_settings:{ speed } }
 *   回：**正文就是 mp3 裸二进制**，不是 chunked 的 base64 JSON 行。
 *       所以这里不能用上面那个 postTtsStream，两边一个字节都不能抄错。
 * 出错时正文反而是 JSON：{ ok:false, code, detail } —— detail 直接带出来，
 * 它说的是「key 不对 / 积分用完 / 这个音色不属于你的账号」，比 HTTP 状态码有用。
 */

function hasBreezeKey(o) {
  const opt = o || {};
  return !!String(opt.apiKey == null ? '' : opt.apiKey).trim();
}

/* 它的语速是倍率，0.5–2.0，1.0 原速。咱们配置里用的是百分比（'0%' / '+25%'），
   正好一一对应：1 + n/100。越界它直接报参数错，所以先夹住。
   注意这跟 Edge 的 rate 语义一致，跟火山那个 speech_rate 也一致，三家可以共用一套配置。 */
function breezeSpeed(rate) {
  const n = Number(String(normRate(rate)).replace('%', '')) || 0;
  const v = 1 + n / 100;
  return Math.round(Math.min(2, Math.max(0.5, v)) * 100) / 100;
}

/**
 * 合成一段，成功给 Buffer，失败 throw。
 * @param {string} text 已经 clean 过的
 * @param {{apiKey?:string, voice?:string, rate?:string|number,
 *          endpoint?:string, timeout?:number}} o
 */
function breezeSynth(text, o) {
  const opt = o || {};
  const apiKey = String(opt.apiKey == null ? '' : opt.apiKey).trim();
  if (!apiKey) {
    throw new Error('BreezeBlue 的 key 还没填：config.json 里的 breezeApiKey（在 breezeblue.ai 控制台 → API 密钥 页创建）');
  }
  const voiceId = String(opt.voice == null ? '' : opt.voice).trim() || BREEZE_VOICES[0].name;
  const endpoint = String(opt.endpoint == null ? '' : opt.endpoint).trim()
    || (BREEZE_ENDPOINT + encodeURIComponent(voiceId) + '?output_format=mp3');
  const timeout = opt.timeout || BREEZE_TIMEOUT;

  /* 只动语速，不传 instructions：角色性格已经钉死在那个音色里了，
     每句再叠一段表演指令只会让语气飘。要临时改语气再手动加。 */
  const body = { text, voice_settings: { speed: breezeSpeed(opt.rate) } };

  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(endpoint); } catch (e) { return reject(new Error('Breeze 接口地址不对：' + endpoint)); }
    const lib = u.protocol === 'http:' ? http : https;
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    let settled = false;
    const ok = (v) => { if (!settled) { settled = true; resolve(v); } };
    const bad = (e) => { if (!settled) { settled = true; reject(e); } };

    let req;
    try {
      req = lib.request({
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: (u.pathname || '/') + (u.search || ''),
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': payload.length,
          'xi-api-key': apiKey,
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('error', bad);
        res.on('end', () => {
          if (settled) return;
          const buf = Buffer.concat(chunks);
          if (res.statusCode === 200) {
            if (!buf.length) return bad(new Error('Breeze 说成功，但回了个空音频'));
            return ok(buf);
          }
          let detail = '';
          try {
            const j = JSON.parse(buf.toString('utf8'));
            detail = j.detail || j.error || j.message || j.code || '';
          } catch (e) {
            detail = buf.toString('utf8');
          }
          bad(new Error('Breeze HTTP ' + res.statusCode
            + (detail ? '：' + String(detail).replace(/\s+/g, ' ').slice(0, 220) : '（回了空正文）')));
        });
      });
    } catch (e) {
      return bad(e);
    }

    req.on('error', bad);
    req.setTimeout(timeout, () => {
      bad(new Error('Breeze 合成超时（' + Math.round(timeout / 1000) + ' 秒）'));
      try { req.destroy(); } catch (e) { /* ignore */ }
    });
    req.end(payload);
  });
}

/* ------------------------------------------------- Breeze：流式合成
 *
 * 为什么要单开一条：非流式那个接口（breezeSynth）是把整段音频合完才甩回来的，
 * 实测一句 30 字 —— 响应头 3553ms 才到、4051ms 收完。页面又是「拿到完整 mp3
 * 才 new Audio 播」，两头一叠，字打完三四秒没声音就是这么来的。
 *
 * 同一个 key、同一句话，走 /stream 是：响应头 528ms、首包 528ms、2926ms 收完。
 * 也就是说音频在 0.5 秒时就已经开始往外吐了，只是以前非等它吐完不可。
 *
 * 所以这里不再攒完再给：resolve 的时机是「上游 200 且开始吐数据」。
 *  - 那时状态码已知，401/402/429/502 照常 reject，上面那层换 Edge 兜底不变；
 *  - 音频块进 chunks，页面来取（routeStream）就先吐已到的、再订阅后面的；
 *  - 收完 adopt 进缓存，同一个 id 原地转正，重播还是这条 url。
 *
 * 浏览器那边验证过：不带 Content-Length 的 chunked mp3，<audio> 会边下边解码
 * （首块 100ms 到 → 951ms 出声；服务端先卡 1500ms → 2376ms 出声，跟着首包走，
 * 不是等 res.end）。AnalyserNode 在这种流上照样有波形，口型不受影响。
 */
/* 流式端点：*默认输出的是 pcm*（文档里 output_format 的 default 就写着 pcm）。
   裸 PCM 没有容器头，<audio> 直接播不了，体积还是 mp3 的三倍
   —— 实测同一句话 mp3 95KB / pcm 283KB。所以缺省补 mp3，显式写了 wav 之类的就不动。 */
function streamEndpoint(endpoint, voiceId) {
  const raw = String(endpoint == null ? '' : endpoint).trim()
    || (BREEZE_ENDPOINT + encodeURIComponent(voiceId) + '/stream');
  const u = new URL(raw);
  if (!u.searchParams.get('output_format')) u.searchParams.set('output_format', 'mp3');
  return u.toString();
}

function breezeStream(text, o) {
  const opt = o || {};
  const apiKey = String(opt.apiKey == null ? '' : opt.apiKey).trim();
  if (!apiKey) {
    return Promise.reject(new Error('BreezeBlue 的 key 还没填：config.json 里的 breezeApiKey（在 breezeblue.ai 控制台 → API 密钥 页创建）'));
  }
  const voiceId = String(opt.voice == null ? '' : opt.voice).trim() || BREEZE_VOICES[0].name;
  let endpoint = '';
  try {
    endpoint = streamEndpoint(opt.endpoint, voiceId);
  } catch (e) {
    return Promise.reject(new Error('Breeze 接口地址不对：' + opt.endpoint));
  }
  const timeout = opt.timeout || BREEZE_STREAM_TIMEOUT;

  /* 跟非流式一样：只动语速，不传 instructions —— 性格已经钉在音色里了 */
  const body = { text, voice_settings: { speed: breezeSpeed(opt.rate) } };

  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(endpoint); } catch (e) { return reject(new Error('Breeze 接口地址不对：' + endpoint)); }
    const lib = u.protocol === 'http:' ? http : https;
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    let settled = false;

    const id = (++seq).toString(36) + '-' + Date.now().toString(36);
    const s = {
      __breezeStream: true,
      id, chunks: [], bytes: 0,
      done: false, err: null, buf: null,
      subs: new Set(), req: null,
      t0: Date.now(),
    };

    const finish = (err) => {
      if (s.done) return;
      s.done = true;
      if (err) s.err = err;
      const buf = Buffer.concat(s.chunks);
      s.buf = buf.length ? buf : null;
      /* 半截音频不进缓存：下次还得重合成，总比让人听到一句断在中间的好 */
      if (s.buf && !err) adopt(opt.cacheKey, id, s.buf);
      for (const sub of s.subs) { try { sub.end(); } catch (e) { /* 对面已经走了 */ } }
      s.subs.clear();
      /* 会话表不留人：完整的那份已经在 byId 里（同一个 id）；
         残留半截的更不该留着让后面的请求当成可播音频。 */
      streams.delete(id);
    };

    let req;
    try {
      req = lib.request({
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: (u.pathname || '/') + (u.search || ''),
        method: 'POST',
        agent: u.protocol === 'http:' ? undefined : breezeAgent,
        headers: {
          'content-type': 'application/json',
          'content-length': payload.length,
          'xi-api-key': apiKey,
        },
      }, (res) => {
        if (res.statusCode !== 200) {
          /* 失败的正文反而是 JSON（成功时才是 mp3 二进制）—— 别搞反了 */
          const bads = [];
          res.on('data', (c) => bads.push(Buffer.from(c)));
          res.on('end', () => {
            if (settled) return;
            settled = true;
            const raw = Buffer.concat(bads).toString('utf8');
            let detail = '';
            try {
              const j = JSON.parse(raw);
              detail = j.detail || j.error || j.message || j.code || '';
            } catch (e) { detail = raw; }
            reject(new Error('Breeze HTTP ' + res.statusCode
              + (detail ? '：' + String(detail).replace(/\s+/g, ' ').slice(0, 220) : '（回了空正文）')));
          });
          return;
        }

        s.req = req;
        streams.set(id, s);
        if (!settled) { settled = true; resolve(s); }

        res.on('data', (c) => {
          const b = Buffer.from(c);
          s.chunks.push(b);
          s.bytes += b.length;
          for (const sub of s.subs) sub.write(b);
        });
        res.on('end', () => finish(null));
        res.on('error', (e) => finish(e));
        res.on('aborted', () => finish(new Error('Breeze 的流被中断')));
      });
    } catch (e) {
      return reject(e);
    }

    req.on('error', (e) => {
      if (!settled) { settled = true; return reject(e); }
      finish(e);
    });
    req.setTimeout(timeout, () => {
      const e = new Error('Breeze 流式合成超时（' + Math.round(timeout / 1000) + ' 秒）');
      if (!settled) { settled = true; reject(e); }
      try { req.destroy(); } catch (e2) { /* ignore */ }
      finish(e);
    });
    req.end(payload);
  });
}

/* 把一条正在流的会话转给页面的 <audio>。
   关键：不写 Content-Length。写了浏览器就认为「文件有确定长度」，
   非要等齐才播 —— 那这一整套改造就白做了。 */
/* ------------------------------------------------- MiMo：非流式合成
 *
 * 跟火山 / Breeze 都不是一路：回来的是一整个 JSON，音频藏在 base64 字段里，
 * 所以没有「首包」可等，只能等整段 —— 这是它目前唯一的短板。
 * （它是 Chat Completions，开 stream:true 时 SSE 的 delta.audio.data 是 base64
 *  分块，真想削首包延迟可以照 breezeStream 再补一条；先把「能出声、不报错」做稳。）
 */

function hasMimoKey(o) {
  const opt = o || {};
  return !!String(opt.apiKey == null ? '' : opt.apiKey).trim();
}

/* MiMo 没有 rate 参数：快慢靠那条 user「风格提示」带。沿用另外三家那套
   '0%' / '-15%' / '+25%' 的配置，听着差不多就行，不额外给菜单加项。 */
function mimoStyle(rate) {
  const n = Number(String(normRate(rate)).replace('%', '')) || 0;
  if (n <= -10) return '语速稍慢一点，语气放松，句子之间留一点自然的停顿。';
  if (n >= 15) return '语速稍快一点，语气轻快一些。';
  return '';
}

/**
 * 合成一段，成功给 Buffer，失败 throw。
 * @param {string} text 已经 clean 过的
 * @param {{apiKey?:string, voice?:string, rate?:string|number,
 *          endpoint?:string, timeout?:number}} o
 */
function mimoSynth(text, o) {
  const opt = o || {};
  const apiKey = String(opt.apiKey == null ? '' : opt.apiKey).trim();
  if (!apiKey) {
    throw new Error('MiMo 的 key 还没填：config.json 里的 mimoApiKey'
      + '（platform.xiaomimimo.com → 控制台 → API Keys，形如 sk-xxxxxxxx）');
  }
  const voice = String(opt.voice == null ? '' : opt.voice).trim() || MIMO_VOICES[0].name;
  const endpoint = String(opt.endpoint == null ? '' : opt.endpoint).trim() || MIMO_ENDPOINT;
  const timeout = opt.timeout || MIMO_TIMEOUT;

  const messages = [];
  const style = mimoStyle(opt.rate);
  if (style) messages.push({ role: 'user', content: style });
  /* 文本必须在 assistant 里。放 user 会 400: messages must contain an assistant role */
  messages.push({ role: 'assistant', content: text });

  const body = { model: MIMO_MODEL, messages, audio: { format: 'mp3', voice } };

  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(endpoint); } catch (e) { return reject(new Error('MiMo 接口地址不对：' + endpoint)); }
    const lib = u.protocol === 'http:' ? http : https;
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    let settled = false;
    const ok = (v2) => { if (!settled) { settled = true; resolve(v2); } };
    const bad = (e) => { if (!settled) { settled = true; reject(e); } };

    let req;
    try {
      req = lib.request({
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: (u.pathname || '/') + (u.search || ''),
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': payload.length,
          'api-key': apiKey,
        },
        agent: u.protocol === 'https:' ? mimoAgent : undefined,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('error', bad);
        res.on('end', () => {
          if (settled) return;
          const buf = Buffer.concat(chunks);
          let j = null;
          try { j = JSON.parse(buf.toString('utf8')); } catch (e) { /* 下面按原文报 */ }

          if (res.statusCode !== 200) {
            let detail = '';
            if (j && j.error) detail = j.error.message || j.error.code || JSON.stringify(j.error);
            else if (j && j.message) detail = j.message;
            else detail = buf.toString('utf8');
            return bad(new Error('MiMo HTTP ' + res.statusCode
              + (detail ? '：' + String(detail).replace(/\s+/g, ' ').slice(0, 220) : '（回了空正文）')));
          }

          const audio = j && j.choices && j.choices[0] && j.choices[0].message
            && j.choices[0].message.audio;
          const b64 = audio && audio.data;
          if (!b64) {
            return bad(new Error('MiMo 说成功，但没给音频：'
              + JSON.stringify(j || buf.toString('utf8')).slice(0, 220)));
          }
          const out = Buffer.from(b64, 'base64');
          if (!out.length) return bad(new Error('MiMo 的 base64 解出来是空的'));
          return ok(out);
        });
      });
    } catch (e) {
      return bad(e);
    }

    req.on('error', bad);
    req.setTimeout(timeout, () => {
      bad(new Error('MiMo 合成超时（' + Math.round(timeout / 1000) + ' 秒）'));
      try { req.destroy(); } catch (e) { /* ignore */ }
    });
    req.end(payload);
  });
}

/* ------------------------------------------------- MiMo：语音识别（听老大说话）
 *
 * 和上面的 mimoSynth 共用同一个端点、同一个 api-key，但 body 完全不是一回事：
 *   合成 → audio:{format,voice}，要念的文本放 assistant
 *   识别 → messages[].content 里塞 {type:'input_audio'}，结果在 choices[0].message.content
 * 两套参数混着传只会 400，别图省事合成一份。
 *
 * 官方文档：https://mimo.mi.com/docs/zh-CN/api/audio/Speech-Recognition-post
 * 音频只认 wav / mp3，必须 base64 内联（不收远程 URL），base64 后 <=10MB。
 * 本机实测：20 秒 mp3（319KB → base64 416KB）1.59 秒返回、逐字准确，
 * usage.seconds=20（按音频时长计费，¥0.5/小时）。
 * 1 秒 mp3 约 16KB，10MB 的帽子够说 8 分钟 —— 按着说话够不着。
 */

const MIMO_ASR_MODEL = 'mimo-v2.5-asr';
const MIMO_ASR_TIMEOUT = 60000;
const MIMO_ASR_MAX_B64 = 10 * 1024 * 1024;

/* content 有时候是字符串，有时候是 [{type:'text',text:'…'}] 这种数组，
   别假设只有一种形状 —— 另一种形状直接 .trim() 会抛。 */
function pickAsrText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('');
  }
  return '';
}

/**
 * 一段音频 → 一段文字。成功给字符串，失败 throw。
 * @param {Buffer|string} audio Buffer，或者已经是 base64 的字符串（可带 data: 前缀）
 * @param {{apiKey?:string, format?:string, language?:string,
 *          endpoint?:string, timeout?:number, maxBytes?:number}} o
 */
function mimoAsr(audio, o) {
  const opt = o || {};
  const apiKey = String(opt.apiKey == null ? '' : opt.apiKey).trim();
  if (!apiKey) {
    throw new Error('MiMo 的 key 还没填：config.json 里的 mimoApiKey'
      + '（platform.xiaomimimo.com → 控制台 → API Keys，形如 sk-xxxxxxxx）');
  }

  let b64 = '';
  if (typeof audio === 'string') b64 = audio.trim().replace(/^data:[^,]*,/, '');
  else if (Buffer.isBuffer(audio) && audio.length) b64 = audio.toString('base64');
  if (!b64) throw new Error('没有音频可识别');

  const cap = opt.maxBytes || MIMO_ASR_MAX_B64;
  if (b64.length > cap) {
    throw new Error('这段音频太大了（base64 后 ' + Math.round(b64.length / 1024 / 1024)
      + 'MB，上限 ' + Math.round(cap / 1024 / 1024) + 'MB），说短一点');
  }

  const fmt = String(opt.format == null ? '' : opt.format).toLowerCase() === 'mp3' ? 'mp3' : 'wav';
  const mime = fmt === 'mp3' ? 'audio/mpeg' : 'audio/wav';
  const endpoint = String(opt.endpoint == null ? '' : opt.endpoint).trim() || MIMO_ENDPOINT;
  const timeout = opt.timeout || MIMO_ASR_TIMEOUT;
  const lang = String(opt.language == null ? '' : opt.language).trim();

  const body = {
    model: MIMO_ASR_MODEL,
    messages: [{
      role: 'user',
      content: [{ type: 'input_audio', input_audio: { data: 'data:' + mime + ';base64,' + b64 } }],
    }],
  };
  if (lang) body.asr_options = { language: lang };

  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(endpoint); } catch (e) { return reject(new Error('MiMo 接口地址不对：' + endpoint)); }
    const lib = u.protocol === 'http:' ? http : https;
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    let settled = false;
    const ok = (v) => { if (!settled) { settled = true; resolve(v); } };
    const bad2 = (e) => { if (!settled) { settled = true; reject(e); } };

    let req;
    try {
      req = lib.request({
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: (u.pathname || '/') + (u.search || ''),
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': payload.length,
          'api-key': apiKey,
        },
        agent: u.protocol === 'https:' ? mimoAgent : undefined,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('error', bad2);
        res.on('end', () => {
          if (settled) return;
          const buf = Buffer.concat(chunks);
          let j = null;
          try { j = JSON.parse(buf.toString('utf8')); } catch (e) { /* 下面按原文报 */ }

          if (res.statusCode !== 200) {
            let detail = '';
            if (j && j.error) detail = j.error.message || j.error.code || JSON.stringify(j.error);
            else if (j && j.message) detail = j.message;
            else detail = buf.toString('utf8');
            return bad2(new Error('MiMo 识别 HTTP ' + res.statusCode
              + (detail ? '：' + String(detail).replace(/\s+/g, ' ').slice(0, 220) : '（回了空正文）')));
          }

          const msg = j && j.choices && j.choices[0] && j.choices[0].message;
          const text = pickAsrText(msg && msg.content).trim();
          if (!text) {
            return bad2(new Error('MiMo 说成功，但没识别出字：'
              + JSON.stringify(j || buf.toString('utf8')).slice(0, 220)));
          }
          return ok(text);
        });
      });
    } catch (e) {
      return bad2(e);
    }

    req.on('error', bad2);
    req.setTimeout(timeout, () => {
      bad2(new Error('MiMo 识别超时（' + Math.round(timeout / 1000) + ' 秒）'));
      try { req.destroy(); } catch (e) { /* ignore */ }
    });
    req.end(payload);
  });
}

function routeStream(req, res, s) {
  if (s.buf) return serveBuf(req, res, s.buf);

  if (s.err && !s.chunks.length) {
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: String((s.err && s.err.message) || s.err) }));
    return true;
  }

  res.writeHead(200, {
    'Content-Type': 'audio/mpeg',
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'none',
  });

  for (const c of s.chunks) { try { res.write(c); } catch (e) { /* 对面已经关了 */ } }
  if (s.done) { try { res.end(); } catch (e) { /* ignore */ } return true; }

  const sub = {
    write: (c) => { try { res.write(c); } catch (e) { /* ignore */ } },
    end: () => { try { res.end(); } catch (e) { /* ignore */ } },
  };
  s.subs.add(sub);
  const bye = () => { s.subs.delete(sub); };
  res.on('close', bye);
  res.on('error', bye);
  return true;
}

/* 这个错是「入口或凭据不对」还是「请求内容不对」？
   前者换另一条路径还有救，后者换一百个入口也是同一个错。 */
function looksLikeWrongEndpoint(msg) {
  return /api[ _-]?key|access[ _-]?token|app[ _-]?id|unauthor|unauthent|permission|forbidden|not found|invalid.*(key|token)|认证|鉴权|未授权/i
    .test(String(msg == null ? '' : msg));
}

/* 方舟和豆包控制台是两个入口，路径不同。鉴权错 / 路径错（401、403、404，或者 body 里
   带 code 的错误）就换下一条 —— 这样老大不管从哪个控制台拿的 key 都不用改代码。
   两条都失败就把两条的原话一起抛出来，免得只看到一句「失败」猜半天。 */
function tryEndpoints(list, headers, body, timeout) {
  const errs = [];
  const step = (i) => {
    if (i >= list.length) throw new Error(errs.join(' ／ '));
    return Promise.resolve(postTtsStream(list[i], headers, body, timeout))
      .catch((e) => {
        errs.push((list.length > 1 ? '[' + list[i].replace(/^https:\/\/[^/]+/, '') + '] ' : '') + String((e && e.message) || e));
        if (e && e.tryNextEndpoint && !e.noRetryOther) return step(i + 1);
        throw new Error(errs.join(' ／ '));
      });
  };
  return step(0);
}

/* ------------------------------------------------------------------ 缓存 */
/* 把一个已经完整的 buffer 记进缓存。id 可以由调用方指定 —— 流式那条路
   在开始合成时就把 id 给了页面（url 里带着），收完必须原地转正，不能换 id。 */
function adopt(key, id, buf) {
  byId.set(id, buf);
  if (key) byKey.set(key, id);
  if (lru.indexOf(id) < 0) lru.push(id);
  while (lru.length > CACHE_MAX) {
    const old = lru.shift();
    if (old === id) continue;
    byId.delete(old);
    for (const [k, v] of byKey) { if (v === old) { byKey.delete(k); break; } }
  }
  return id;
}

function remember(key, buf) {
  return adopt(key, (++seq).toString(36) + '-' + Date.now().toString(36), buf);
}

function touch(id) {
  const i = lru.indexOf(id);
  if (i >= 0) { lru.splice(i, 1); lru.push(id); }
}

/* ---------------------------------------------------------------- 对外接口 */
/**
 * 合成一句话。永远 resolve（失败给 null），调用方不用 try。
 * @param {string} text
 * @param {{provider?: string, voice?: string, rate?: string|number,
 *          volcano?: {appid?: string, token?: string, cluster?: string, endpoint?: string}}} [opts]
 * @returns {Promise<{id: string, url: string, bytes: number, cached: boolean, ms: number}|null>}
 */
function speak(text, opts) {
  const o = opts || {};
  const t = clean(text);
  if (!t) return Promise.resolve(null);

  const provider = normProvider(o.provider);
  const voice = o.voice || defaultVoiceOf(provider);
  const rate = normRate(o.rate);
  /* key 里带 provider：两个来源同一个音色名撞车（都叫默认）时不会互相串 */
  const key = provider + '|' + voice + '|' + rate + '|' + t;

  if (byKey.has(key)) {
    const id = byKey.get(key);
    const buf = byId.get(id);
    if (buf) {
      touch(id);
      return Promise.resolve({ id, url: urlOf(id), bytes: buf.length, cached: true, ms: 0 });
    }
    byKey.delete(key);
  }

  const t0 = Date.now();
  /* 火山那边挂了（额度用完、限流、断网）不该让她整个哑掉 —— 这一句换本机 Edge 念。
     Edge 的声音不是老大选的，所以日志里说清楚，别让人以为火山还在正常用。
     想关掉这条兜底：speak(text, { fallbackToEdge: false })。 */
  const run1 = () => {
    if (provider !== 'volcano' && provider !== 'breeze' && provider !== 'mimo') return synthWithRetry(t, voice, rate);
    /* 两家都是「联网、要 key、可能没钱了」。兜底策略一致：这一句换本机 Edge 念，
       日志里点名是哪家挂了 —— 别让人以为还在正常用自己那个音色。 */
    const whose = provider === 'breeze' ? 'Breeze' : provider === 'mimo' ? 'MiMo' : '火山';
    /* Breeze 走流式：不等整段音频，等「上游开始吐数据」就把 url 交出去。
       cacheKey 带过去 —— 收完要用同一个 id 转正进缓存，不然重播就 404。 */
    const net = Promise.resolve().then(() => {
      if (provider === 'breeze') {
        return breezeStream(t, Object.assign({}, o.breeze, { voice, rate, cacheKey: key }));
      }
      if (provider === 'mimo') return mimoSynth(t, Object.assign({}, o.mimo, { voice, rate }));
      return volcanoSynth(t, Object.assign({}, o.volcano, { voice, rate }));
    });
    return net.catch((err) => {
      if (o.fallbackToEdge === false) throw err;
      console.warn('[voice] ' + whose + '没合成出来，这一句改用本机 Edge 念：' + ((err && err.message) || err));
      return synthWithRetry(t, defaultVoiceOf('edge'), '0%');
    });
  };
  /* 串行：Edge 那个实例上并发 toStream 会把两句话的音频搅在一起；
     火山其实能并发，但跟着排一下队也没多花时间，还省得自己数并发数 */
  const run = chain.then(run1, run1);
  chain = run.then(() => {}, () => {});

  return run.then((r) => {
    /* 流式：音频还在路上，但已经能播了 —— 先把 url 交出去，页面自己边下边播。
       在这儿等它收完，就是改之前那个「字打完了声音还没出来」。 */
    if (r && r.__breezeStream) {
      return {
        id: r.id, url: urlOf(r.id),
        bytes: r.bytes, cached: false,
        ms: Date.now() - t0, streaming: true,
      };
    }
    const buf = r;
    if (!buf || !buf.length) return null;
    const id = remember(key, buf);
    return { id, url: urlOf(id), bytes: buf.length, cached: false, ms: Date.now() - t0 };
  }).catch((err) => {
    console.warn('[voice] 合成失败（这一句就不出声了）：', (err && (err.message || err)) || err);
    return null;
  });
}

function urlOf(id) { return '/__voice/' + id + '.mp3'; }

/**
 * 本地 http 服务的一个路由。main.js 的 startServer 里碰到 /__voice/ 就转进来。
 * 支持 Range：<audio> 有时会先探一下，不给 206 也就算了，但给了更省事。
 */
function route(req, res, rel) {
  const m = /^\/__voice\/([0-9a-z-]+)\.mp3$/i.exec(String(rel || ''));
  const id = m ? m[1] : '';

  /* 还在合成中：先把手上的吐出去，剩下的边收边转（见 routeStream） */
  const s = id ? streams.get(id) : null;
  if (s && !byId.has(id)) return routeStream(req, res, s);

  const buf = id ? byId.get(id) : null;
  if (!buf) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('404 voice');
    return true;
  }
  return serveBuf(req, res, buf);
}

/* 完整音频：带 Content-Length，支持 Range（重播、拖进度条都靠它） */
function serveBuf(req, res, buf) {
  const total = buf.length;
  const range = String(req.headers.range || '');
  const rm = /^bytes=(\d*)-(\d*)$/.exec(range);

  if (rm) {
    const tail = rm[1] === '';
    let start = tail ? total - Number(rm[2] || 0) : Number(rm[1]);
    let end = (rm[2] === '') ? total - 1 : Number(rm[2]);
    if (!Number.isFinite(start) || start < 0) start = 0;
    if (!Number.isFinite(end) || end >= total) end = total - 1;
    if (start > end) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + total });
      res.end();
      return true;
    }
    res.writeHead(206, {
      'Content-Type': 'audio/mpeg',
      'Content-Range': 'bytes ' + start + '-' + end + '/' + total,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Cache-Control': 'no-store',
    });
    res.end(buf.subarray(start, end + 1));
    return true;
  }

  res.writeHead(200, {
    'Content-Type': 'audio/mpeg',
    'Accept-Ranges': 'bytes',
    'Content-Length': total,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
  return true;
}

/* 预热一条到 Breeze 的连接。
 *
 * 为什么要单独做：实测第一句 speak 要 1045ms、第二句只要 604ms，差的 440ms
 * 全在 DNS + TCP + TLS 握手上（出口在 Cloudflare，TCP 244ms + TLS 203ms）。
 * keepAlive 能让第二句之后复用，但第一句永远是冷的。程序启动时先握一次手，
 * 这条连接就躺在池子里等着，第一句话直接省掉那半秒。
 *
 * 故意打 GET /：它会回 404，但连接已经建成了 —— 只看握手，不看内容。
 * 不消耗积分（没有合成），失败也完全无所谓。 */
let warmed = false;
function warmup() {
  if (warmed) return;
  warmed = true;
  try {
    const u = new URL(BREEZE_ENDPOINT);
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: '/',
      method: 'GET',
      agent: breezeAgent,
    }, (res) => { res.resume(); });
    req.on('error', () => { /* 启动时没网/被墙都不影响后面 */ });
    req.setTimeout(8000, () => { try { req.destroy(); } catch (e) { /* ignore */ } });
    req.end();
  } catch (e) { /* 地址写坏了也不该拦着启动 */ }
}

/** 退出前把连接关掉，别留一个 dangling 的 WebSocket 拖着进程 */
function dispose() {
  resetTts();
  /* 复用连接要显式关，不然进程退不干净 */
  try { breezeAgent.destroy(); } catch (e) { /* ignore */ }
  for (const s of streams.values()) {
    if (s.req) { try { s.req.destroy(); } catch (e) { /* ignore */ } }
  }
  streams.clear();
}

module.exports = {
  speak, route, clean, normRate, dispose,
  DEFAULT_VOICE, VOICES, VOLCANO_VOICES, BREEZE_VOICES, MIMO_VOICES, PROVIDERS,
  /* MiMo 那一路：hasMimoKey 给菜单判「key 填没填」，mimoSynth 给 test-mimo.js 直调 */
  hasMimoKey, mimoSynth, mimoStyle, MIMO_ENDPOINT, MIMO_MODEL,
  /* 语音识别那一路：输入条按着说话用完就调它（见文件上部 MiMo ASR 那段） */
  mimoAsr, pickAsrText, MIMO_ASR_MODEL, MIMO_ASR_MAX_B64,
  normProvider, voicesOf, defaultVoiceOf, belongsTo, volcanoSpeechRate,
  hasVolcanoKey, volcanoHeaders,
  /* 自检脚本和测试要用：把火山的合成单独拿出来，别走缓存 / 队列 */
  volcanoSynth, VOLCANO_ENDPOINTS, VOLCANO_RESOURCE_ID,
  /* 同上，Breeze 那一路 */
  breezeSynth, breezeStream, breezeSpeed, hasBreezeKey, BREEZE_ENDPOINT, warmup,
  get streamCount() { return streams.size; },
  get voice() { return ttsVoice || DEFAULT_VOICE; },
  get cacheSize() { return byId.size; },
};
