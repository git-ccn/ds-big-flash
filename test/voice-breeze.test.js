'use strict';

/* BreezeBlue 那一路的单测 —— **完全不联网**。
 *
 * 接口按它官方文档写：POST https://api.breeze.blue/v1/text-to-speech/{voice_id}
 * ?output_format=mp3，鉴权头是 xi-api-key，正文 { text, voice_settings:{speed} }，
 * **响应正文就是 mp3 裸二进制**（不是火山那种一行一个 base64 JSON）。
 *
 * 这一路跟火山最容易混、混了就静悄悄坏的两处，重点钉住：
 *   1. 成功时回的是二进制 → 必须原样收下，不能当 JSON 去 parse；
 *   2. 失败时正文反而是 JSON → 必须把 detail 翻出来，不能当成一段「0 字节音频」吞了。
 */

const http = require('http');
const voice = require('../voice');

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('pass ' + name); }
  else {
    fail++;
    console.log('FAIL ' + name + (extra === undefined ? '' : '  -> ' + extra));
  }
}
function eq(actual, expect, name) {
  ok(actual === expect, name, '期望 ' + JSON.stringify(expect) + '，实际 ' + JSON.stringify(actual));
}

/* ---------------------------- 供应商 / 音色 ---------------------------- */

eq(voice.normProvider('breeze'), 'breeze', 'normProvider: breeze');
eq(voice.normProvider('BreezeBlue'), 'breeze', 'normProvider: BreezeBlue');
eq(voice.normProvider('breezeblue'), 'breeze', 'normProvider: 小写连写');
eq(voice.normProvider('  BREEZE  '), 'breeze', 'normProvider: 前后空格 + 大写');
eq(voice.normProvider('蓝风'), 'breeze', 'normProvider: 中文别名');
eq(voice.normProvider('volcano'), 'volcano', 'normProvider: 火山没被带歪');
eq(voice.normProvider('edge'), 'edge', 'normProvider: edge 没被带歪');
eq(voice.normProvider('乱写的'), 'edge', 'normProvider: 认不出回 edge');

eq(voice.voicesOf('breeze'), voice.BREEZE_VOICES, 'voicesOf: breeze 给 Breeze 音色');
eq(voice.defaultVoiceOf('breeze'), voice.BREEZE_VOICES[0].name, 'defaultVoiceOf: Breeze 默认音色');
eq(voice.defaultVoiceOf('breeze'), 'voc_8yud7hz7c9q2', 'defaultVoiceOf: 就是大肥鱼那个 ID');
ok(voice.BREEZE_VOICES.every((v) => v.name && v.label), 'Breeze 音色每项都有 name + label');
ok(voice.BREEZE_VOICES.every((v) => /^voc_/.test(v.name)), 'Breeze 音色都是 voc_ 开头');

/* 原来是 eq(PROVIDERS.length, 3)：加了小米 MiMo 之后这条一直是红的。
   数「几家」本来就写不住，改成认「老的几家都还在」—— 那样再加一家不会再红一次。 */
ok(voice.PROVIDERS.length >= 3, 'PROVIDERS: 至少三家，实际 ' + voice.PROVIDERS.length);
ok(['edge', 'volcano', 'breeze'].every((x) => voice.PROVIDERS.indexOf(x) >= 0),
  'PROVIDERS: edge / volcano / breeze 都还在');
ok(voice.PROVIDERS.indexOf('breeze') >= 0, 'PROVIDERS: 里面有 breeze');

/* ---------------------------- belongsTo 三分 ---------------------------- */

ok(voice.belongsTo('voc_8yud7hz7c9q2', 'breeze'), 'belongsTo: voc_ 归 breeze');
ok(!voice.belongsTo('voc_8yud7hz7c9q2', 'volcano'), 'belongsTo: voc_ 不归火山');
ok(!voice.belongsTo('voc_8yud7hz7c9q2', 'edge'), 'belongsTo: voc_ 不归 edge');
ok(!voice.belongsTo('zh_female_vv_uranus_bigtts', 'breeze'), 'belongsTo: bigtts 不归 breeze');
ok(voice.belongsTo('zh-CN-XiaoxiaoNeural', 'edge'), 'belongsTo: Neural 归 edge');
ok(!voice.belongsTo('S_abc123', 'breeze'), 'belongsTo: 火山复刻的 S_ 不归 breeze');
ok(voice.belongsTo('S_abc123', 'volcano'), 'belongsTo: S_ 还是归火山');
eq(voice.belongsTo('', 'breeze'), false, 'belongsTo: 空串 false');
eq(voice.belongsTo(null, 'breeze'), false, 'belongsTo: null false');

/* ---------------------------- 凭据 ---------------------------- */

ok(voice.hasBreezeKey({ apiKey: 'brz_abc' }), 'hasBreezeKey: 有 key');
ok(!voice.hasBreezeKey({ apiKey: '   ' }), 'hasBreezeKey: 全是空格不算');
ok(!voice.hasBreezeKey({}), 'hasBreezeKey: 空对象不算');
ok(!voice.hasBreezeKey(undefined), 'hasBreezeKey: undefined 不炸');

/* ---------------------------- 语速换算 ---------------------------- */

eq(voice.breezeSpeed('0%'), 1, '语速: 0% → 1.0');
eq(voice.breezeSpeed(''), 1, '语速: 空 → 1.0');
eq(voice.breezeSpeed('+25%'), 1.25, '语速: +25% → 1.25');
eq(voice.breezeSpeed('-15%'), 0.85, '语速: -15% → 0.85');
eq(voice.breezeSpeed('-50%'), 0.5, '语速: -50% → 0.5（正好下限）');
eq(voice.breezeSpeed('+100%'), 2, '语速: +100% → 2.0（正好上限）');
eq(voice.breezeSpeed('+500%'), 2, '语速: 上限夹到 2.0');
eq(voice.breezeSpeed('-99%'), 0.5, '语速: 下限夹到 0.5');
eq(voice.breezeSpeed(1.2), 1.2, '语速: 倍数 1.2 → 1.2');
eq(voice.breezeSpeed('乱写'), 1, '语速: 乱写 = 原速');

/* ---------------------------- 假服务端 ---------------------------- */

let seen = null;          // 最近一次请求
let reply = null;         // 这次要回什么

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { body = null; }
    seen = { method: req.method, url: req.url, headers: req.headers, body };
    const r = reply || { status: 200, body: Buffer.from([0x49, 0x44, 0x33, 1, 2, 3]) };
    res.writeHead(r.status, r.headers || { 'content-type': 'audio/mpeg' });
    res.end(r.body);
  });
});

function baseUrl() {
  const a = server.address();
  return 'http://127.0.0.1:' + a.port + '/v1/text-to-speech/';
}

const MP3 = Buffer.from([0x49, 0x44, 0x33, 4, 0x00, 0xff, 0xfb]);   // "ID3" + 一点帧头

server.listen(0, '127.0.0.1', async () => {
  const EP = baseUrl() + 'voc_8yud7hz7c9q2?output_format=mp3';
  const KEY = 'brz_test_key_123';

  /* ---- 正常一次 ---- */
  seen = null;
  reply = { status: 200, headers: { 'content-type': 'audio/mpeg' }, body: MP3 };
  let got = await voice.breezeSynth('老大，我是大肥鱼。', { apiKey: KEY, voice: 'voc_8yud7hz7c9q2', rate: '0%', endpoint: EP });

  ok(Buffer.isBuffer(got), 'breezeSynth: 回来的是 Buffer');
  eq(got.length, MP3.length, 'breezeSynth: 字节数一致');
  ok(got.equals(MP3), 'breezeSynth: 二进制原样，没被当 JSON 解析');
  eq(seen.method, 'POST', '请求: 是 POST');
  eq(seen.url, '/v1/text-to-speech/voc_8yud7hz7c9q2?output_format=mp3', '请求: 路径带音色 ID 和 output_format');
  eq(seen.headers['xi-api-key'], KEY, '请求头: 走 xi-api-key');
  eq(seen.headers.authorization, undefined, '请求头: 没有 Authorization');
  eq(seen.headers['x-api-key'], undefined, '请求头: 没有 X-Api-Key（那是火山那套）');
  eq(seen.body.text, '老大，我是大肥鱼。', '请求体: text 原样');
  eq(seen.body.voice_settings && seen.body.voice_settings.speed, 1, '请求体: 语速 1.0');
  eq(seen.body.instructions, undefined, '请求体: 不带 instructions（语气钉在音色里）');

  /* ---- 语速 25% ---- */
  seen = null;
  await voice.breezeSynth('快一点', { apiKey: KEY, voice: 'voc_8yud7hz7c9q2', rate: '+25%', endpoint: EP });
  eq(seen.body.voice_settings.speed, 1.25, '请求体: +25% 传成 1.25');

  /* ---- 401：正文是 JSON，detail 要翻出来 ---- */
  reply = {
    status: 401,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ ok: false, code: 'invalid_api_key', detail: 'API key 无效或已撤销' }), 'utf8'),
  };
  let err = null;
  try { await voice.breezeSynth('试试', { apiKey: 'brz_bad', voice: 'voc_8yud7hz7c9q2', endpoint: EP }); }
  catch (e) { err = e; }
  ok(!!err, 'breezeSynth: 401 会抛');
  ok(err && /401/.test(err.message), 'breezeSynth: 错误里带状态码', err && err.message);
  ok(err && /API key 无效/.test(err.message), 'breezeSynth: 把 detail 原话带出来了', err && err.message);

  /* ---- 402 积分用完 ---- */
  reply = {
    status: 402,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ ok: false, detail: 'insufficient credits' }), 'utf8'),
  };
  err = null;
  try { await voice.breezeSynth('试试', { apiKey: KEY, voice: 'voc_8yud7hz7c9q2', endpoint: EP }); }
  catch (e) { err = e; }
  ok(err && /insufficient credits/.test(err.message), 'breezeSynth: 402 的 detail 也带出来', err && err.message);

  /* ---- 200 但空正文：不能当成「合成成功但没声音」塞进缓存 ---- */
  reply = { status: 200, headers: { 'content-type': 'audio/mpeg' }, body: Buffer.alloc(0) };
  err = null;
  try { await voice.breezeSynth('试试', { apiKey: KEY, voice: 'voc_8yud7hz7c9q2', endpoint: EP }); }
  catch (e) { err = e; }
  ok(err && /空音频/.test(err.message), 'breezeSynth: 200 空正文报错', err && err.message);

  /* ---- 非 JSON 的错正文也不能炸 ---- */
  reply = { status: 502, headers: { 'content-type': 'text/html' }, body: Buffer.from('<html>bad gateway</html>', 'utf8') };
  err = null;
  try { await voice.breezeSynth('试试', { apiKey: KEY, voice: 'voc_8yud7hz7c9q2', endpoint: EP }); }
  catch (e) { err = e; }
  ok(err && /502/.test(err.message), 'breezeSynth: 非 JSON 错正文也能报出来', err && err.message);

  /* ---- 没填 key：同步抛，且不发请求 ---- */
  seen = null;
  err = null;
  try { await voice.breezeSynth('试试', { voice: 'voc_8yud7hz7c9q2', endpoint: EP }); }
  catch (e) { err = e; }
  ok(err && /breezeApiKey/.test(err.message), 'breezeSynth: 没 key 时明确说填哪个字段', err && err.message);
  eq(seen, null, 'breezeSynth: 没 key 时一个请求都没发出去');

  /* ---- speak 端到端：成功 ---- */
  reply = { status: 200, headers: { 'content-type': 'audio/mpeg' }, body: MP3 };
  const r1 = await voice.speak('这句走 Breeze', {
    provider: 'breeze',
    rate: '0%',
    breeze: { apiKey: KEY, endpoint: EP },
  });
  ok(!!r1, 'speak: breeze 成功返回结果');
  ok(r1 && r1.bytes === MP3.length, 'speak: 字节数对', r1 && r1.bytes);
  ok(r1 && /^\/__voice\/.+\.mp3$/.test(r1.url), 'speak: 给了可播放的本地 url', r1 && r1.url);
  eq(r1 && r1.cached, false, 'speak: 第一次不是缓存');
  eq(seen.body.text, '这句走 Breeze', 'speak: 发出去的文本对');
  eq(seen.url, '/v1/text-to-speech/voc_8yud7hz7c9q2?output_format=mp3', 'speak: 用的是默认音色 voc_8yud7hz7c9q2');

  /* ---- speak 第二次同文本：命中缓存，不再敲服务端 ---- */
  seen = null;
  const r2 = await voice.speak('这句走 Breeze', {
    provider: 'breeze',
    rate: '0%',
    breeze: { apiKey: KEY, endpoint: EP },
  });
  eq(r2 && r2.cached, true, 'speak: 同文本第二次走缓存');
  eq(seen, null, 'speak: 缓存命中时没有再发请求');

  /* ---- speak：Breeze 挂了，且不让兜底 → 返回 null（这一句不出声），不抛 ---- */
  reply = {
    status: 500,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ ok: false, detail: 'boom' }), 'utf8'),
  };
  const r3 = await voice.speak('这句要失败', {
    provider: 'breeze',
    rate: '0%',
    fallbackToEdge: false,
    breeze: { apiKey: KEY, endpoint: EP },
  });
  eq(r3, null, 'speak: 失败且关掉兜底 → null，不抛');

  /* ---- 自定义音色：手填一个不在菜单表里的 voc_ ID 也认 ---- */
  seen = null;
  reply = { status: 200, headers: { 'content-type': 'audio/mpeg' }, body: MP3 };
  await voice.speak('换个音色', {
    provider: 'breeze',
    voice: 'voc_someothervoice',
    rate: '0%',
    breeze: { apiKey: KEY, endpoint: baseUrl() + 'voc_someothervoice?output_format=mp3' },
  });
  eq(seen.url, '/v1/text-to-speech/voc_someothervoice?output_format=mp3', 'speak: 手填的 voiceName 生效');

  server.close();
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
});
