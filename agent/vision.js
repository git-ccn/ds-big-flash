/* ===========================================================================
 * 看图 —— 把一张本地图片 + 一个问题发给当前服务商（DeepSeek / OpenAI），拿文字回来
 *
 * ## 为什么模型写死 deepseek-flash，不跟老大选的那个走
 *
 * 2026-12 拿真 key 在 api.deepseek.com 上实测过（vision-probe3.js 那份）：
 *
 *   GET /models              → deepseek-flash, deepseek-v4-pro（就这两个）
 *   同一张纯红图问「什么颜色」
 *     deepseek-flash         → 「红色」   ✓ 真看见了
 *     deepseek-v4-pro        → 「」（空）  reasoning 里写着 "image unsupported"
 *   同一张纯蓝图问同一句
 *     deepseek-flash         → 「蓝色」   ✓
 *     deepseek-v4-pro        → 「无法确定」 ×
 *
 * 也就是说**能看图的只有 deepseek-flash**。所以这里不读 prefs 里的模型 ——
 * 老大选了 v4-pro，看图这一步也照样得走 flash，否则就是收到一张看不见的图。
 * （博客上说的 deepseek-v4-flash-vision-exp 这个名额在 /models 里根本不存在，
 *   传上去也只会被服务端映射回 deepseek-flash，别照抄博客。）
 *
 * ## 为什么不流式
 *
 * 工具调用本来就是「等结果」的一步，非流式最好写。代价是这几秒里没有任何
 * 中间反馈 —— 所以 tools.js 那边会先把「正在看图」的状态条挂出去。
 *
 * ## 为什么 max_tokens 从 800 提到 4096（2026-12 修的）
 *
 * 老大报的现象：她一直说「认图额度用尽」，但账户里明明有钱。
 *
 * 真相**跟钱一点关系都没有**：flash 是思考型模型，`reasoning_content` 和正文
 * 抢同一个 `max_tokens`。给 800 时实测一张 1600x900 的界面图：
 *
 *   max_tokens=800   finish=length  reasoning_tokens=608  completion=800（正好顶满）
 *   max_tokens=4096  finish=stop    reasoning_tokens=1043 completion=1281
 *   max_tokens=8192  finish=stop    reasoning_tokens=874  completion=1112
 *
 * 也就是说 800 连一张干净的界面图都不够。老大真实的屏幕上有字、有报错、
 * 有图表，思考更凶，顶满之后正文就是**空的** —— 上层拿到的是「没拿到结果」，
 * 而底下那句解释里带着「max_tokens 用尽」，她转述给老大就变成了「额度用尽」。
 *
 * 所以：上限提到 4096；正文为空且 `finish_reason === 'length'` 时用 8192 再来一次；
 * 报错文案里**不再出现「额度」两个字** —— 那是她误会的源头。
 * ========================================================================= */
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const providersLib = require('./providers');

/* DeepSeek 只有 flash 看得见图片；GPT 用选中的那个模型（gpt-4o / mini 都支持图片）。 */
const VISION_MODEL = 'deepseek-flash';

/* 单次回答的上限。实测出来的数，见文件头。 */
const MAX_TOKENS = 4096;
/* 顶满之后只再给一次机会（超大图 / 让她抄满屏文字）。正常情况一次就够，不额外花钱。 */
const RETRY_TOKENS = 8192;

/* 单图上限 32MB（服务端限制），请求体 48MB。手机拍的原图一般在 5MB 以内。 */
const MAX_BYTES = 32 * 1024 * 1024;

/* 服务端按**文件内容**判断格式，这里只用来拼 data URL 的 MIME。
 * 故意不收 .bmp：服务端只认 JPEG/PNG/GIF/WebP，bmp 上去必被拒。 */
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const DEFAULT_QUESTION =
  '把这张图里值得注意的东西说清楚：有文字就照原文念出来（别翻译、别概括），' +
  '有界面就说是什么界面、哪里是重点，有报错就一字不差地抄下来。看到什么说什么，没看到的别猜。';

function isImagePath(p) {
  return !!MIME[path.extname(String(p || '')).toLowerCase()];
}

function extList() {
  return 'png / jpg / jpeg / gif / webp';
}

/* 一个 POST，非流式。返回 { status, text }；网络错误也给 status:0，不抛。 */
function electronNet() {
  try {
    const e = require('electron');
    return e && e.net;
  } catch (err) { return null; }
}

function post(payload, key, timeoutMs, provider) {
  const pinfo = providersLib.providerInfo(provider);
  const net = electronNet();

  /* OpenAI 走 Electron net：它遵守 Windows 系统代理；Node https 直连
   * api.openai.com 在这台机器上会超时。DeepSeek 继续走 https 直连。 */
  if (provider === 'openai' && net && typeof net.request === 'function') {
    return new Promise((resolve) => {
      let req;
      try {
        req = net.request({ method: 'POST', url: 'https://' + pinfo.host + pinfo.path, redirect: 'follow' });
      } catch (e) {
        return resolve({ status: 0, text: String((e && e.message) || e) });
      }
      req.setHeader('Authorization', 'Bearer ' + key);
      req.setHeader('Content-Type', 'application/json');
      req.setHeader('Accept', 'application/json');

      let done = false;
      const fin = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
      const timer = setTimeout(() => {
        if (done) return;
        try { req.abort(); } catch (e) { /* 已经没了 */ }
        fin({ status: 0, text: 'TIMEOUT' });
      }, timeoutMs);

      req.on('response', (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => fin({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', (e) => fin({ status: res.statusCode, text: String((e && e.message) || e) }));
      });
      req.on('error', (e) => fin({ status: 0, text: String((e && e.message) || e) }));
      try {
        req.write(JSON.stringify(payload));
        req.end();
      } catch (e) {
        fin({ status: 0, text: String((e && e.message) || e) });
      }
    });
  }

  return new Promise((resolve) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = https.request({
      host: pinfo.host,
      path: pinfo.path,
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        'Content-Length': body.length,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (e) => resolve({ status: 0, text: String((e && e.message) || e) }));
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('TIMEOUT')); });
    req.write(body);
    req.end();
  });
}

/* 把上游的报错翻成人话。这里**不改写事实**：接口到底说了什么，原话带上。
 * 402 单独拎出来 —— 那是唯一一种「真的没钱」，跟 800 那个上限不是一回事。 */
function explain(status, raw, provider) {
  const pinfo = providersLib.providerInfo(provider);
  let msg = '';
  try {
    const j = JSON.parse(raw);
    msg = String((j && j.error && j.error.message) || '').trim();
  } catch (e) { msg = String(raw || '').slice(0, 200); }

  if (status === 401 || status === 403) return { ok: false, text: '看图时 key 被拒了（' + status + '）：' + (msg || '检查一下 API key') };
  if (status === 402) return { ok: false, text: '看图时 ' + pinfo.label + ' 说账户余额不足（402）——这个才是真没钱，去平台充一下。原话：' + (msg || '(没给原因)') };
  if (status === 429) {
    if (/insufficient_quota|no credits|credit_balance|quota|billing/i.test(msg)) {
      return { ok: false, text: '看图时 ' + pinfo.label + ' 说账户没有可用额度（429）：' + (msg || '去平台充值') };
    }
    return { ok: false, text: '看图时被限流了（429），过一会儿再试。' };
  }
  if (status === 400) {
    if (/unsupported image/i.test(msg)) return { ok: false, text: '上游说这张图它读不了（' + msg + '）。换个 png/jpg 再试。' };
    return { ok: false, text: '上游拒了这次看图请求（400）：' + (msg || raw.slice(0, 200)) };
  }
  if (status === 0) return { ok: false, text: '看图时网络断了：' + msg };
  return { ok: false, text: '看图失败（' + status + '）：' + (msg || String(raw || '').slice(0, 200)) };
}

/**
 * 看一张图。
 * @param {object} opts
 * @param {Buffer} [opts.image]     直接给 PNG/JPEG 的字节（截图走这条）
 * @param {string} [opts.filePath]  或者给一个本地图片路径
 * @param {string} [opts.question]  想问什么；不给就用默认那句「把值得注意的说清楚」
 * @param {string} opts.key         必填，API key
 * @param {number} [opts.timeoutMs] 默认 60s
 * @param {Function} [opts._post]   只在单测里用：替掉真的 HTTP，省老大的钱
 * @returns {Promise<{ok:boolean, text:string, bytes?:number, model?:string}>}
 */
async function ask(opts) {
  const o = opts || {};
  const key = String(o.key || '').trim();
  if (!key) return { ok: false, text: '没有 API key，看不了图。' };

  /* provider 可以由调用方指定；不指定就按传入的模型判断。
   * DeepSeek 看图固定 flash（v4-pro 明确不支持图片）；GPT 用选中的型号。 */
  const requestedMeta = providersLib.modelMeta(
    o.model || (o.provider === 'openai' ? 'gpt-4o-mini' : providersLib.DEFAULT_MODEL)
  );
  const provider = o.provider === 'openai' || o.provider === 'deepseek'
    ? o.provider : requestedMeta.provider;
  const model = provider === 'openai'
    ? (requestedMeta.provider === 'openai' ? requestedMeta.id : 'gpt-4o-mini')
    : VISION_MODEL;

  let buf = Buffer.isBuffer(o.image) ? o.image : null;
  let mime = 'image/png';

  if (!buf) {
    const filePath = String(o.filePath || '').trim();
    if (!filePath) return { ok: false, text: '没给图片：要么给路径，要么给图片字节。' };
    if (!isImagePath(filePath)) {
      const ext = path.extname(filePath) || '(没有后缀)';
      return { ok: false, text: '这个不是图片文件：' + ext + '。只认 ' + extList() + '。' };
    }
    mime = MIME[path.extname(filePath).toLowerCase()];
    let st;
    try {
      st = fs.statSync(filePath);
    } catch (e) {
      return { ok: false, text: '读不到这张图：' + filePath };
    }
    if (!st.isFile()) return { ok: false, text: '这不是一个文件：' + filePath };
    if (st.size === 0) return { ok: false, text: '这张图是空文件：' + filePath };
    if (st.size > MAX_BYTES) {
      return { ok: false, text: '这张图 ' + (st.size / 1024 / 1024).toFixed(1) + 'MB，超过 32MB 上限了，先压一下。' };
    }
    try {
      buf = fs.readFileSync(filePath);
    } catch (e) {
      return { ok: false, text: '读这张图时出错：' + String((e && e.message) || e) };
    }
  }

  if (buf.length > MAX_BYTES) {
    return { ok: false, text: '图片 ' + (buf.length / 1024 / 1024).toFixed(1) + 'MB，超过 32MB 上限了。' };
  }

  const question = String(o.question || '').trim() || DEFAULT_QUESTION;
  const timeoutMs = Math.min(Math.max(Number(o.timeoutMs) || 60000, 5000), 120000);
  const send = typeof o._post === 'function' ? o._post : post;

  const messages = [{
    role: 'user',
    content: [
      { type: 'text', text: question },
      { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + buf.toString('base64') } },
    ],
  }];

  /* 发一次；成功与否都归一成同一种形状，方便上面判断要不要重试。 */
  async function once(maxTokens) {
    const r = await send({
      model: model,
      stream: false,
      max_tokens: maxTokens,
      messages,
    }, key, timeoutMs, provider);

    if (r.status !== 200) return { fail: explain(r.status, r.text, provider) };

    let j;
    try {
      j = JSON.parse(r.text);
    } catch (e) {
      return { fail: { ok: false, text: '上游返回的不是 JSON：' + String(r.text || '').slice(0, 200) } };
    }
    const choice = (j.choices && j.choices[0]) || {};
    const m = choice.message || {};
    return {
      answer: String(m.content || '').trim(),
      finish: String(choice.finish_reason || ''),
      maxTokens,
    };
  }

  let out = await once(MAX_TOKENS);
  if (out.fail) return out.fail;

  /* 正文被思考吃光 + 是被长度掐断的：换更大的上限再来一次。
   * 只在这一个条件下重试 —— 普通失败（网络、400）重试只是多花钱。 */
  if (!out.answer && out.finish === 'length' && out.maxTokens < RETRY_TOKENS) {
    out = await once(RETRY_TOKENS);
    if (out.fail) return out.fail;
  }

  if (!out.answer) {
    /* 这里**不许出现「额度」两个字**：她一看到就会跟老大说「额度用尽」，
     * 老大再去查账户余额，两边都白折腾一场。说清楚是「想得太久没来得及写」。 */
    const why = out.finish === 'length'
      ? '模型把这次回答的长度上限全用在思考上了，正文一个字没写出来。' +
        '这不是账户余额的问题，再问一次通常就好了（问题问窄一点更稳）'
      : '模型这次什么也没说';
    return { ok: false, text: '看图没拿到结果：' + why + '。' };
  }
  return { ok: true, text: out.answer, bytes: buf.length, model: model };
}

module.exports = {
  ask, isImagePath, extList, MIME, VISION_MODEL, MAX_BYTES, MAX_TOKENS, RETRY_TOKENS, DEFAULT_QUESTION,
};
