'use strict';

/* ===========================================================================
 * 声音复刻 —— 把你的一段人声变成能合成的声音（火山「声音复刻」V3 接口）
 *
 *   node clone-voice.js --audio=我的声音.wav
 *   node clone-voice.js --audio=我的声音.wav --demo-text="这句话用来试听"
 *   node clone-voice.js --audio=我的声音.wav --name=custom_zh_laoda   （后付费自定义代号）
 *   node clone-voice.js --activate=S_xxxxxx        （试听满意后，写进 config.json）
 *   node clone-voice.js --self-test                （本地假服务器跑全流程，不训练不花钱）
 *
 * 接口事实（官方《声音复刻API-V3》 tonal-training-http）：
 *   POST https://openspeech.bytedance.com/api/v3/tts/voice_clone
 *   头：Content-Type / X-Api-Key / X-Api-Request-Id
 *   体：{ speaker_id, audio:{data,format}, language, extra_params:{demo_text} }
 *   回：{ speaker_id, status, available_training_times,
 *         speaker_status:[{ demo_audio, model_type }] }
 *
 * 三条铁律（都写在文档里，吃过亏所以抄在这）：
 *   1. demo_audio 只有一小时有效 —— 拿到就立刻下载，等一会儿就没了。
 *   2. 试听文本（demo_text）按合成字符计费；**第一次真正合成才算「转正」，收音色槽位费**。
 *      所以这里默认只做「训练 + 拉试听」，写配置要你听完亲口 --activate 才动。
 *   3. 音频 ≤10MB，wav/mp3/ogg/m4a/aac/pcm；pcm 只能是 24k 单通道。
 *
 * 这个脚本**不重试**训练：每次上传都可能消耗一次训练次数，失败了先看错误码再决定。
 * ========================================================================= */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_ENDPOINT = 'https://openspeech.bytedance.com/api/v3/tts/voice_clone';
const AUDIO_EXTS = ['wav', 'mp3', 'ogg', 'm4a', 'aac', 'pcm'];
const MAX_BYTES = 10 * 1024 * 1024;         // 官方上限，超了服务端直接拒
const TRAIN_TIMEOUT = 120000;               // 训练是重活，给足两分钟
const DEMO_TIMEOUT = 30000;
const DEFAULT_LANGUAGE = 1;                 // 官方示例里中文用 1
const DEFAULT_DEMO_TEXT = '老大，这是刚复刻出来的声音，你听听像不像。';
const RULE = '─'.repeat(64);

/* ---------------------------------------------------------------- 小工具 */

function argOf(name, dflt) {
  const pre = '--' + name + '=';
  const hit = process.argv.slice(2).find((a) => a.startsWith(pre));
  return hit === undefined ? dflt : hit.slice(pre.length);
}

function hasFlag(name) {
  return process.argv.slice(2).includes('--' + name);
}

function mask(s) {
  const t = String(s || '');
  if (!t) return '(空)';
  if (t.length <= 8) return t.slice(0, 2) + '***';
  return t.slice(0, 4) + '***' + t.slice(-2);
}

/* 桌面版把 config.json 放在 Electron 的 userData 里。app name 是 package.json 的
   name（ds-whale-desktop），Windows 下就是 %APPDATA%\ds-whale-desktop。
   和 probe-voice.js 用同一套找法，两个脚本认的是同一份配置。 */
function cfgCandidates() {
  const out = [];
  const explicit = argOf('config', '');
  if (explicit) out.push(explicit);
  const appdata = process.env.APPDATA || '';
  if (appdata) {
    out.push(path.join(appdata, 'ds-whale-desktop', 'config.json'));
    out.push(path.join(appdata, 'DS鲸鱼娘', 'config.json'));
  }
  out.push(path.join(__dirname, 'config.json'));
  return out;
}

function loadCfg() {
  for (const p of cfgCandidates()) {
    try {
      if (fs.existsSync(p)) return { path: p, cfg: JSON.parse(fs.readFileSync(p, 'utf8')) || {} };
    } catch (e) { /* 坏的那份跳过，换下一个 */ }
  }
  return { path: '', cfg: {} };
}

/* ---------------------------------------------------------------- 音频校验
 * 全部在发请求之前做完。上传一次就是一次训练次数，参数错了再重传是纯浪费。 */

function pickAudio(file) {
  if (!file) throw new Error('没给音频。用法：node clone-voice.js --audio=你的录音.wav');
  const p = path.resolve(file);
  if (!fs.existsSync(p)) throw new Error('找不到这个文件：' + p);
  const st = fs.statSync(p);
  if (st.isDirectory()) throw new Error('这是个目录，不是音频文件：' + p);
  const ext = path.extname(p).slice(1).toLowerCase();
  if (!AUDIO_EXTS.includes(ext)) {
    throw new Error('格式不认：.' + ext + '（支持 ' + AUDIO_EXTS.join(' / ') + '）');
  }
  if (!st.size) throw new Error('音频是空文件：' + p);
  if (st.size > MAX_BYTES) {
    throw new Error('音频 ' + (st.size / 1024 / 1024).toFixed(1) + 'MB，超过 10MB 上限，先截短一点');
  }
  return {
    path: p,
    format: ext,
    bytes: st.size,
    data: fs.readFileSync(p).toString('base64'),
  };
}

/* ---------------------------------------------------------------- 请求体
 * 两种计费模式，字段填法完全不同：
 *   后付费（没买槽位）→ speaker_id 固定字符串 "custom_speaker_id"
 *                        custom_speaker_id 自己起名，规则 custom_zh_xxx
 *   预付费（买了槽位）→ speaker_id 直接填控制台拿到的 S_xxxxxxx，不带 custom_speaker_id
 *
 * ⚠️ speaker_id 传空串会 55000000（resource ID is mismatched with speaker related
 *    resource）—— 服务端拿空值去匹配预付费资源，对不上。踩过。
 * 官方示例里 demo_text 是塞进 extra_params 的，不是顶层。 */

function buildBody(audio, opts) {
  const o = opts || {};
  const demoText = String(o.demoText == null ? DEFAULT_DEMO_TEXT : o.demoText).trim();
  const lang = Number(o.language);
  const given = String(o.name == null ? '' : o.name).trim();

  const body = {
    audio: { data: audio.data, format: audio.format },
    language: Number.isFinite(lang) && lang >= 0 ? lang : DEFAULT_LANGUAGE,
    extra_params: {},
  };

  if (/^S_/.test(given)) {
    /* 预付费：直接用控制台发下来的音色 ID */
    body.speaker_id = given;
  } else {
    /* 后付费：没给代号就按文件名自动起一个，别留空 */
    let name = given;
    if (!name) {
      const p = String((audio && audio.path) || 'voice');
      const stem = path.basename(p, path.extname(p));
      const clean = stem.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'voice';
      name = 'custom_zh_' + clean;
    }
    body.speaker_id = 'custom_speaker_id';
    body.custom_speaker_id = name;
  }

  if (demoText) body.extra_params.demo_text = demoText;
  return body;
}

/* ---------------------------------------------------------- http 小工具
 * Node 16 没有全局 fetch（18 才有），而语音接口对 chunked 编码不友好 ——
 * 所以手动带上 Content-Length，一次把 body 写完。http/https 都认，
 * 自检里的本地假服务端走 http，真接口走 https。 */
function httpOnce(urlStr, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error("地址不合法：" + urlStr)); }
    const lib = u.protocol === "http:" ? require("http") : require("https");
    const req = lib.request(u, { method: o.method || "GET", headers: o.headers || {} }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.setTimeout(o.timeout || 30000, () => {
      req.destroy();
      const e = new Error("请求超时（" + (o.timeout || 30000) + "ms）");
      e.name = "TimeoutError";
      reject(e);
    });
    req.on("error", reject);
    if (o.body) req.write(o.body);
    req.end();
  });
}

async function postClone(endpoint, apiKey, body, timeoutMs) {
  const payload = JSON.stringify(body);
  const r = await httpOnce(endpoint || DEFAULT_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
      "X-Api-Key": apiKey,
      "X-Api-Request-Id": crypto.randomUUID(),   // 每个请求一个新 uuid，方便对方查日志
      // 官方《声音复刻API-V3》新版控制台只要 Content-Type / X-Api-Key / X-Api-Request-Id
      // 三个头。多发的 Resource-Id 会被当成资源声明，反而招来 55000000。别加。
    },
    body: payload,
    timeout: timeoutMs || TRAIN_TIMEOUT,
  });
  const text = r.buffer.toString("utf8");
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* 不是 json 就留着原文 */ }
  return { status: r.status, logid: String(r.headers["x-tt-logid"] || ""), json, text };
}

/* 试听地址藏在 speaker_status 数组里，按 model_type 可能有多条（1.0 / 2.0 各一份）。 */
function pickDemo(json) {
  const list = Array.isArray(json && json.speaker_status) ? json.speaker_status : [];
  const hits = list.filter((x) => x && x.demo_audio);
  return hits.length ? { url: hits[0].demo_audio, modelType: hits[0].model_type, all: hits } : null;
}

/* 试听链接一小时就过期，而且不带扩展名 —— 后缀按 content-type 补，双击才放得出来。 */
async function downloadDemo(url, dir) {
  const r = await httpOnce(url, { timeout: DEMO_TIMEOUT });
  if (r.status < 200 || r.status >= 300) throw new Error("下载试听音频失败：HTTP " + r.status);
  const ct = String(r.headers["content-type"] || "").toLowerCase();
  const ext = /wav/.test(ct) ? "wav" : /ogg/.test(ct) ? "ogg" : /aac/.test(ct) ? "aac" : "mp3";
  const buf = r.buffer;
  const out = path.join(dir || __dirname, "clone-demo." + ext);
  fs.writeFileSync(out, buf);
  return { path: out, bytes: buf.length };
}

/* ---------------------------------------------------------------- 报错翻译
 * 服务端的 message 是英文，而且 401 在这里的含义很容易被误解成「key 填错了」——
 * 实际上合成能用、复刻不能用是常态（两个服务分开授权）。 */

function explain(status, json, text, keyUsed) {
  const code = Number(json && json.code);
  const msg = String((json && json.message) || text || '').slice(0, 300);

  if (code === 45000010 || code === 45000001 || /invalid x-api-key/i.test(msg)) {
    const looksArk = /^ark-/i.test(String(keyUsed || ''));
    const head = ['这把 key 在「声音复刻」上没有权限 —— 和合成不是一回事。'];
    if (looksArk) {
      return head.concat([
        '你手里这把是 ark- 开头的**方舟** key：它能合成（走方舟 Agent Plan 通道，实测通过），',
        '但声音复刻只有**豆包语音控制台**签的 key 才调得动 —— 两边不通用。四步：',
        '  1) 打开 https://console.volcengine.com/speech/app ，左侧「API Key 管理」签一把新 key',
        '  2) 同页「开通管理」确认已开通「语音合成大模型」',
        '  3) 声音复刻要单独买「音色槽位」（付费项，价格看控制台，我没法替你确认）',
        '  4) 新 key 填进 config.json 的 volcanoCloneKey —— 合成继续用原本那把 ark-，互不影响',
        '  填好后重跑：node clone-voice.js --audio=你的录音.mp3',
      ]);
    }
    return head.concat([
      '同一把 key 合成能用、调复刻接口就是 401 Invalid X-Api-Key，这是实测过的。',
      '去 https://console.volcengine.com/speech/app 开通服务、确认这把 key 有复刻权限，',
      '声音复刻还要单独买音色槽位。开完再跑同一条命令。',
      '（不想花钱，右键菜单「音色」里挑一个现成的也行，零成本。）',
    ]);
  }
  if (code === 45001109 || /WER|wererror/i.test(msg)) {
    return [
      '音频跟文本对不上（WERError，识别出来的字和预期差太多）。',
      '常见原因：环境噪音大、口音重、录音里掺了别的声音、或者音频被截断。',
      '换一段安静环境下重录的、10–30 秒、一个人的连续说话，再试。',
    ];
  }
  if (code === 55000000) {
    return [
      '资源 ID 和音色对不上（resource ID is mismatched with speaker related resource）。',
      '按官方文档，最可能是 speaker_id 填错：',
      '  · 后付费 → speaker_id 固定写 "custom_speaker_id"，真名写 custom_speaker_id（脚本已这么发）',
      '  · 预付费 → speaker_id 必须是控制台买槽位后拿到的 S_xxxxxxx',
      '也可能是账号下没开通「声音复刻」、或没买音色槽位，回控制台「开通管理」确认。',
    ];
  }
  if (status === 404) {
    return ['接口路径不对（404）。检查 --endpoint，或者这个 key 走的不是新版控制台。'];
  }
  if (status === 429) {
    return ['被限流了（429）。等几分钟再试，别连着重传 —— 每次上传都可能算一次训练。'];
  }
  if (status >= 500) {
    return ['对面服务端出错了（' + status + '）。这跟你的参数无关，过一会儿再试。'];
  }
  return ['按 code/message 对着官方错误码表看：https://www.volcengine.com/docs/6561/2534853'];
}

/* ---------------------------------------------------------------- 写配置
 * 只动两个字段，其它（key、语速、别的设置）原样留着 —— saveCfg 那套合并逻辑
 * 是主程序的，这里单独跑，得自己保证不冲掉人家的东西。 */
function activate(speakerId, cfgPath) {
  const id = String(speakerId || '').trim();
  if (!id) throw new Error('--activate 后面要跟 speaker_id，比如 --activate=S_abc123');
  let p = cfgPath;
  if (!p) {
    const found = loadCfg();
    p = found.path || path.join(process.env.APPDATA || __dirname, 'ds-whale-desktop', 'config.json');
  }
  const dir = path.dirname(p);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  let cfg = {};
  if (fs.existsSync(p)) {
    const raw = fs.readFileSync(p, 'utf8');
    try { cfg = JSON.parse(raw) || {}; } catch (e) { throw new Error('config.json 不是合法 JSON，先修好它：' + p); }
    fs.writeFileSync(p + '.bak', raw, 'utf8');   // 改之前留一份，和主程序一个习惯
  }
  cfg.voiceProvider = 'volcano';
  cfg.voiceName = id;

  const tmp = p + '.tmp-write';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmp, p);                        // 原子写：中途断电也不会留半个文件
  return p;
}

/* ---------------------------------------------------------------- 自检
 * 起一个本地假服务端，把「读音频 → 发请求 → 抠试听地址 → 下载 → 写配置」
 * 整条链跑一遍。不碰真接口，不训练，不花钱。 */

function throws(fn) {
  try { fn(); return false; } catch (e) { return true; }
}

async function selfTest() {
  const http = require('http');
  const os = require('os');
  let pass = 0;
  let fail = 0;
  const ok = (cond, msg) => {
    if (cond) { pass++; console.log('  ok   ' + msg); } else { fail++; console.log('  FAIL ' + msg); }
  };

  console.log('[1] 音频校验（都在发请求之前拦下）');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-selftest-'));
  const wavPath = path.join(tmp, 'sample.wav');
  fs.writeFileSync(wavPath, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4000, 7)]));
  const audio = pickAudio(wavPath);
  ok(audio.format === 'wav', '认出 wav 后缀');
  ok(audio.data.length > 100, 'base64 真的编出来了');
  ok(audio.bytes === 4004, '字节数对得上');

  const txt = path.join(tmp, 'x.txt');
  fs.writeFileSync(txt, 'hi');
  ok(throws(() => pickAudio(txt)), '.txt 被拒（不是音频格式）');
  ok(throws(() => pickAudio(path.join(tmp, 'nope.wav'))), '不存在的文件被拒');
  ok(throws(() => pickAudio(tmp)), '给个目录也被拒');
  const bigPath = path.join(tmp, 'big.wav');
  fs.writeFileSync(bigPath, Buffer.alloc(MAX_BYTES + 1));
  ok(throws(() => pickAudio(bigPath)), '超 10MB 被拒（别等对面回错）');
  ok(throws(() => pickAudio('')), '没给 --audio 的时候说清楚用法');

  console.log('\n[2] 请求体形状');
  const body = buildBody(audio, { demoText: '试听这一句', language: 1 });
  ok(body.speaker_id === 'custom_speaker_id', '不指定代号也传固定值 custom_speaker_id（空串会 55000000）');
  ok(body.audio.format === 'wav', 'format 跟着文件后缀走');
  ok(body.audio.data === audio.data, '音频原样进 data');
  ok(body.language === 1, 'language 默认中文=1（照官方示例）');
  ok(body.extra_params.demo_text === '试听这一句', 'demo_text 在 extra_params 里，不是顶层');
  ok(/^custom_zh_/.test(body.custom_speaker_id), '没指定名字时按文件名自动生成 custom_zh_*');
  const named = buildBody(audio, { name: 'custom_zh_laoda' });
  ok(named.speaker_id === 'custom_speaker_id', '后付费模式下 speaker_id 是固定值');
  ok(named.custom_speaker_id === 'custom_zh_laoda', '真名写在 custom_speaker_id');

  console.log('\n[3] 全链路（假服务端）');
  const demoBytes = Buffer.from('ID3-selftest-demo-audio');
  let seen = null;
  let base = '';
  const srv = http.createServer((req, res) => {
    if (req.url === '/clone') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        try { seen = { headers: req.headers, body: JSON.parse(raw) }; } catch (e) { seen = { headers: req.headers, body: null }; }
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Tt-Logid': 'selftest-logid' });
        res.end(JSON.stringify({
          speaker_id: 'S_SELFTEST',
          status: 2,
          available_training_times: 14,
          language: 1,
          speaker_status: [{ demo_audio: base + '/demo', model_type: 5 }],
        }));
      });
      return;
    }
    if (req.url === '/demo') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(demoBytes);
      return;
    }
    res.writeHead(404);
    res.end('no');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + srv.address().port;

  const res = await postClone(base + '/clone', 'fake-key-should-be-masked', body, 10000);
  ok(res.status === 200, '假服务端收下了');
  ok(seen && seen.body && seen.body.audio.data === audio.data, '发出去的音频字节和读到的完全一致');
  ok(seen && String(seen.headers['x-api-key']) === 'fake-key-should-be-masked', 'X-Api-Key 带上了');
  ok(seen && !!seen.headers['x-api-request-id'], 'X-Api-Request-Id 是个随机串');
  ok(seen && !('authorization' in seen.headers), '新版鉴权不带 Authorization（那是旧版控制台）');
  ok(seen && !('x-api-resource-id' in seen.headers) && !('resource-id' in seen.headers), '不额外发 Resource-Id（官方只认三个头，多了招 55000000）');
  ok(res.logid === 'selftest-logid', 'X-Tt-Logid 抓回来了（找客服对账要用）');
  ok(res.json && res.json.status === 2, 'status=2 表示能直接拿去合成');
  ok(res.json && res.json.available_training_times === 14, '剩余训练次数带回来了');
  ok(res.json && res.json.speaker_id === 'S_SELFTEST', 'speaker_id 抠出来了');

  const demo = pickDemo(res.json);
  ok(demo && /\/demo$/.test(demo.url), '从 speaker_status 里抠出了试听地址');
  ok(demo && demo.modelType === 5, 'model_type 也带回来了（5 = 声音复刻 2.0 的 ICL V3）');
  ok(pickDemo({}) === null, '没有 speaker_status 时不炸');

  const file = await downloadDemo(demo.url, tmp);
  ok(fs.existsSync(file.path), '试听音频落盘了');
  ok(fs.readFileSync(file.path).equals(demoBytes), '落盘的字节和下载的一致');
  ok(/\.mp3$/.test(file.path), '按 content-type 补了 .mp3 后缀（链接本身没后缀）');
  srv.close();

  console.log('\n[4] 报错翻译（别让人误以为是 key 填错了）');
  const t401 = explain(401, { code: 45000010, message: 'Invalid X-Api-Key' }, '').join('');
  ok(/声音复刻/.test(t401), '401 点明是「声音复刻」这个服务没授权');
  ok(/和合成不是一回事|不是一回事/.test(t401), '解释了为什么合成能用它不能用');
  const tWer = explain(400, { code: 45001109, message: 'WERError' }, '').join('');
  ok(/对不上/.test(tWer), '45001109 说清了是音频和文本对不上');
  ok(/重录|安静/.test(tWer), '给了能动手的建议，不是只说错了');
  ok(/资源/.test(explain(400, { code: 55000000, message: 'mismatched' }, '').join('')), '55000000 指向资源 ID 不匹配');
  ok(/限流/.test(explain(429, {}, '').join('')), '429 说是限流，别急着重传');
  ok(/服务端出错/.test(explain(503, {}, '').join('')), '5xx 说清跟参数无关');

  console.log('\n[5] 写配置（不许冲掉人家的字段）');
  const cfgPath = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    voiceProvider: 'edge',
    voiceName: 'zh-CN-XiaoxiaoNeural',
    voiceRate: '+25%',
    volcanoApiKey: 'ark-keep-me',
  }, null, 2));
  const written = activate('S_SELFTEST', cfgPath);
  const after = JSON.parse(fs.readFileSync(written, 'utf8'));
  ok(after.voiceName === 'S_SELFTEST', '音色换成了复刻出来的那个');
  ok(after.voiceProvider === 'volcano', '来源跟着切到火山');
  ok(after.volcanoApiKey === 'ark-keep-me', 'key 没被冲掉');
  ok(after.voiceRate === '+25%', '语速没被冲掉');
  ok(fs.existsSync(cfgPath + '.bak'), '改之前备份了 .bak');
  ok(JSON.parse(fs.readFileSync(cfgPath + '.bak', 'utf8')).voiceName === 'zh-CN-XiaoxiaoNeural', '备份里是改之前的内容');
  ok(!fs.existsSync(cfgPath + '.tmp-write'), '原子写的临时文件收干净了');
  ok(throws(() => activate('', cfgPath)), '--activate 空 id 直接拒');
  const fresh = path.join(tmp, 'sub', 'dir', 'config.json');
  activate('S_NEW', fresh);
  ok(fs.existsSync(fresh), '目录不存在时会自己建');

  console.log('\n' + RULE);
  console.log(pass + ' passed, ' + fail + ' failed');
  return fail === 0;
}

/* ---------------------------------------------------------------- CLI */

(async () => {
  try {
    if (hasFlag('self-test')) {
      const ok = await selfTest();
      process.exit(ok ? 0 : 1);
    }

    /* 只写配置这一步：听完试听满意之后用的 */
    const activateId = argOf('activate', '');
    if (activateId) {
      const p = activate(activateId);
      console.log('✓ 写好了：' + p);
      console.log('  来源：volcano   音色：' + activateId);
      console.log('  改之前的版本留在 config.json.bak')
      console.log('');
      console.log('注意：从这里开始，**第一次真正合成就会收「音色转正费」**（官方文档原话：');
      console.log('首次调用合成接口即视为转正并收取音色槽位费）。想先白听，就别急着让它说话。');
      console.log('想立刻确认能出声：重启 app，右键 →「试听一句」。');
      process.exit(0);
    }

    const found = loadCfg();
    const cfg = found.cfg || {};
    /* 两个 key 别混：合成走方舟 Agent Plan，ark- 那把就够；复刻必须用
       豆包语音控制台签的那把。所以单独留 volcanoCloneKey，没填才退回旧行为。
       优先级：命令行 --api-key > volcanoCloneKey > volcanoApiKey（向后兼容） */
    const cliKey = argOf('api-key', '');
    const cloneKey = String(cfg.volcanoCloneKey == null ? '' : cfg.volcanoCloneKey).trim();
    const apiKey = cliKey || cloneKey || cfg.volcanoApiKey || '';
    const keyFrom = cliKey ? '命令行 --api-key'
      : (cloneKey ? 'config 的 volcanoCloneKey' : 'config 的 volcanoApiKey（方舟 ark- key，复刻会 401）');
    const endpoint = argOf('endpoint', DEFAULT_ENDPOINT);
    const audioArg = argOf('audio', '');
    const name = argOf('name', '');
    const demoText = argOf('demo-text', DEFAULT_DEMO_TEXT);
    const language = argOf('language', String(DEFAULT_LANGUAGE));

    console.log('配置来源：' + (found.path || '(没找到 config.json)'));
    console.log('API Key：' + mask(apiKey) + (apiKey ? '   ← 来自 ' + keyFrom : ''));
    console.log('接口：   ' + endpoint);
    console.log('音频：   ' + (audioArg || '(没给)'));
    console.log('代号：   ' + (name || '(不指定，让服务端分配)'));
    console.log('试听文本：' + demoText);

    if (!apiKey) {
      console.log('');
      console.log('没找到火山 key。两种给法：');
      console.log('  1) 填进 config.json 的 volcanoCloneKey（豆包语音控制台签的那把）');
      console.log('  2) 命令行直接给：node clone-voice.js --api-key=xxxx --audio=录音.mp3');
      console.log('注意：合成用的 ark- 方舟 key 在复刻接口上是 401，别直接拿它填。');
      process.exit(2);
    }

    let audio;
    try {
      audio = pickAudio(audioArg);
    } catch (e) {
      console.log('');
      console.log('音频这关没过：' + e.message);
      console.log('');
      console.log('录音建议（直接影响复刻像不像）：');
      console.log('  · 10–30 秒，一个人连续说话，别拼接');
      console.log('  · 安静环境、不加混响、别开美颜式的降噪');
      console.log('  · 正常语速和音量，别刻意播音腔');
      process.exit(2);
    }
    console.log('音频大小：' + (audio.bytes / 1024).toFixed(0) + 'KB，格式 ' + audio.format);

    const body = buildBody(audio, { name, demoText, language });
    console.log('');
    console.log(RULE);
    console.log('开始上传（这一次可能消耗一次训练次数，脚本不会自动重试）...');

    const t0 = Date.now();
    const res = await postClone(endpoint, apiKey, body, TRAIN_TIMEOUT);
    const ms = Date.now() - t0;

    if (res.status !== 200 || !res.json || !res.json.speaker_id) {
      console.log('');
      console.log('失败 ✗  HTTP ' + res.status + '，' + ms + 'ms');
      if (res.logid) console.log('logid：' + res.logid + '（找客服时带上这行）');
      if (res.json) {
        console.log('code：' + res.json.code + '    message：' + res.json.message);
      } else {
        console.log('原始返回：' + String(res.text || '').slice(0, 300));
      }
      console.log('');
      for (const line of explain(res.status, res.json, res.text, apiKey)) console.log(line);
      process.exit(1);
    }

    const j = res.json;
    const demo = pickDemo(j);
    console.log('');
    console.log('训练请求成功 ✓  ' + ms + 'ms');
    console.log('speaker_id：' + j.speaker_id);
    console.log('status：    ' + j.status + (j.status === 2 || j.status === 4
      ? '   ← 2/4 表示可以直接拿去合成'
      : '   ← 还不是 2/4，等一会儿回控制台看状态，别反复重传'));
    if (j.available_training_times != null) {
      console.log('剩余次数：  ' + j.available_training_times);
    }
    if (res.logid) console.log('logid：     ' + res.logid);

    if (demo) {
      console.log('');
      console.log(RULE);
      console.log('试听地址只有一小时有效，正在下载...');
      try {
        const f = await downloadDemo(demo.url, __dirname);
        console.log('✓ 试听已存到：' + f.path + '（' + (f.bytes / 1024).toFixed(0) + 'KB，双击听听）');
        console.log('  model_type=' + demo.modelType + '（5 = 复刻 2.0 的 ICL V3）');
        if (demo.all.length > 1) {
          console.log('  另外还有 ' + (demo.all.length - 1) + ' 个试听地址（不同 model_type），没下。');
        }
      } catch (e) {
        console.log('✗ 试听没下下来：' + e.message);
        console.log('  链接一小时后失效，想要就趁现在手动存：' + demo.url);
      }
    }

    console.log('');
    console.log(RULE);
    console.log('下一步：');
    console.log('  听完觉得像 → node clone-voice.js --activate=' + j.speaker_id);
    console.log('  （写进配置后，第一次真正合成会收音色槽位费；不写就只是存着）');
    console.log('  觉得不像 → 换一段更好的录音重跑，同一个代号可以再复刻');
    process.exit(0);
  } catch (e) {
    console.log('');
    console.log('出错 ✗  ' + ((e && e.message) || e));
    if (e && e.name === 'TimeoutError') {
      console.log('超时了。训练是重活，网络差的时候会慢；换个时间再试。');
    }
    process.exit(1);
  }
})();
