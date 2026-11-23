'use strict';

/* 火山 / 方舟 v3 那一路的单测 —— **完全不联网**。
 *
 * 接口是按方舟文档写的：POST /api/v3/tts/unidirectional，鉴权 X-Api-Key（或旧版
 * 的 X-Api-App-Id + X-Api-Access-Key），响应是 chunked、一行一个 JSON，
 * 音频在 data 里是 base64，最后一行 code=20000000 收尾。
 *
 * 这里在 127.0.0.1 起一个假服务，把她实际发出去的东西逐字段拍下来，重点钉三件
 * 静态读代码看不出来的事：
 *   1. 请求头到底带了哪几个（X-Api-Key / Resource-Id / 两种凭据别混着上）
 *   2. **一行 JSON 被 TCP 切成两个 chunk 时还能不能拼回来**（最容易静悄悄坏的一处）
 *   3. code=0 的音频包是否全部累加、code>0 是否只丢这一句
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

eq(voice.normProvider('volcano'), 'volcano', 'normProvider: volcano');
eq(voice.normProvider('火山'), 'volcano', 'normProvider: 中文别名');
eq(voice.voicesOf('volcano'), voice.VOLCANO_VOICES, 'voicesOf: 火山给火山音色');
eq(voice.defaultVoiceOf('volcano'), voice.VOLCANO_VOICES[0].name, 'defaultVoiceOf: 火山默认音色');
ok(voice.VOLCANO_VOICES.every((v) => v.name && v.label), '火山音色每项都有 name + label');
ok(voice.VOLCANO_VOICES.every((v) => /_bigtts$/.test(v.name) || /^S_[A-Za-z0-9]+$/.test(v.name)), '火山音色是 2.0 官方音色（*_bigtts）或复刻音色（S_）');

ok(voice.belongsTo('zh_female_vv_uranus_bigtts', 'volcano'), 'belongsTo: bigtts 归火山');
ok(!voice.belongsTo('zh_female_vv_uranus_bigtts', 'edge'), 'belongsTo: bigtts 不归 edge');
ok(voice.belongsTo('my_custom_voice', 'volcano'), 'belongsTo: 手填的也算火山的');

/* ---------------------------- 凭据两种填法 ---------------------------- */

ok(voice.hasVolcanoKey({ apiKey: 'k' }), 'hasVolcanoKey: 只有 API Key 就行');
ok(voice.hasVolcanoKey({ appid: 'a', token: 't' }), 'hasVolcanoKey: 旧版 appid+token 也行');
ok(!voice.hasVolcanoKey({ appid: 'a' }), 'hasVolcanoKey: 只有 appid 不算');
ok(!voice.hasVolcanoKey({ token: 't' }), 'hasVolcanoKey: 只有 token 不算');
ok(!voice.hasVolcanoKey({}), 'hasVolcanoKey: 空的不算');
ok(!voice.hasVolcanoKey(undefined), 'hasVolcanoKey: undefined 不炸');

{
  const h1 = voice.volcanoHeaders({ apiKey: 'kk' }, 'req-1');
  eq(h1['X-Api-Key'], 'kk', 'headers: API Key 走 X-Api-Key');
  eq(h1['X-Api-App-Id'], undefined, 'headers: 有 API Key 就不带 App-Id');
  eq(h1['X-Api-Access-Key'], undefined, 'headers: 有 API Key 就不带 Access-Key');
  eq(h1['X-Api-Resource-Id'], voice.VOLCANO_RESOURCE_ID, 'headers: 默认 Resource-Id');
  eq(h1['X-Api-Request-Id'], 'req-1', 'headers: 带上 reqid');
  eq(h1['X-Control-Require-Usage-Tokens-Return'], '*', 'headers: 要 usage 回来');

  const h2 = voice.volcanoHeaders({ appid: 'aa', token: 'tt' }, 'req-2');
  eq(h2['X-Api-App-Id'], 'aa', 'headers: 旧版走 X-Api-App-Id');
  eq(h2['X-Api-Access-Key'], 'tt', 'headers: 旧版走 X-Api-Access-Key');
  eq(h2['X-Api-Key'], undefined, 'headers: 旧版不带 X-Api-Key');

  eq(voice.volcanoHeaders({ apiKey: 'k', resourceId: 'seed-tts-1.0' }, 'r')['X-Api-Resource-Id'], 'seed-tts-1.0', 'headers: resourceId 可覆盖');
}

/* ---------------------------- 语速换算 ---------------------------- */

eq(voice.volcanoSpeechRate('0%'), 0, '语速: 0% → 0');
eq(voice.volcanoSpeechRate('+25%'), 25, '语速: +25% → 25');
eq(voice.volcanoSpeechRate('-15%'), -15, '语速: -15% → -15');
eq(voice.volcanoSpeechRate(1.2), 20, '语速: 倍数 1.2 → 20');
eq(voice.volcanoSpeechRate('500%'), 100, '语速: 上限夹到 100');
eq(voice.volcanoSpeechRate('-99%'), -50, '语速: 下限夹到 -50');
eq(voice.volcanoSpeechRate('乱写'), 0, '语速: 乱写 = 原速');

/* ---------------------------- 假服务 ---------------------------- */

const A1 = Buffer.from('ID3-part-one-0123456789', 'utf8');
const A2 = Buffer.from('ID3-part-two-abcdefghij', 'utf8');

let hits = [];
let mode = 'ok';

const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { body = null; }
    hits.push({ url: req.url, headers: req.headers, body });

    if (mode === 'ok') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Tt-Logid': 'logid-abc' });
      const line1 = JSON.stringify({ code: 0, message: '', data: A1.toString('base64') });
      const line2 = JSON.stringify({ code: 0, message: '', data: A2.toString('base64') });
      const done = JSON.stringify({ code: 20000000, message: 'ok', data: null, usage: { text_words: 7 } });
      /* 故意从中间切开第一行：客户端要是「一个 chunk 当一行」，这里就会丢音频 */
      res.write(line1.slice(0, 12));
      setTimeout(() => {
        res.write(line1.slice(12) + '\n');
        /* 第二行也切一刀，但切在换行符后面，粘合逻辑要能吃住这两种 */
        res.write(line2 + '\n' + done.slice(0, 5));
        res.write(done.slice(5) + '\n');
        res.end();
      }, 10);
      return;
    }
    if (mode === 'code') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 45000001, message: 'invalid api key' }) + '\n');
      return;
    }
    if (mode === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"error":"unauthorized"}');
      return;
    }
    if (mode === 'empty') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 20000000, message: 'ok', data: null }) + '\n');
      return;
    }
    res.writeHead(500);
    res.end('boom');
  });
});

function listen() {
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)));
}

(async () => {
  const port = await listen();
  const endpoint = 'http://127.0.0.1:' + port + '/api/v3/tts/unidirectional';
  const volcano = { apiKey: 'key-abc', endpoint };

  /* --- 正常一句 --- */
  const r1 = await voice.speak('老大，这是火山的 v3 接口。', {
    provider: 'volcano', voice: 'zh_female_vv_uranus_bigtts', rate: '0%', volcano,
  });
  ok(r1 && r1.bytes === A1.length + A2.length, 'speak: 两个音频包都拼上了（被切开的行也接住了）',
    r1 && JSON.stringify({ bytes: r1.bytes, want: A1.length + A2.length }));
  ok(r1 && /^\/__voice\/[0-9a-z-]+\.mp3$/.test(r1.url), 'speak: 给的 url 能被本地服务路由');
  eq(hits.length, 1, 'speak: 一次合成只发一次请求');

  const h = hits[0] || {};
  eq(h.url, '/api/v3/tts/unidirectional', '请求路径（endpoint 由调用方给的时候就用它）');
  eq(h.headers['x-api-key'], 'key-abc', '请求头 X-Api-Key');
  eq(h.headers['x-api-resource-id'], 'seed-tts-2.0', '请求头 X-Api-Resource-Id');
  eq(h.headers['x-control-require-usage-tokens-return'], '*', '请求头 要 usage 回来');
  eq(h.headers['x-api-app-id'], undefined, '请求头 不该出现 X-Api-App-Id');
  ok(String(h.headers['x-api-request-id'] || '').length >= 8, '请求头 X-Api-Request-Id 有值');
  eq(h.headers['content-type'], 'application/json', '请求头 Content-Type');

  const b = h.body || {};
  eq(b.user && b.user.uid, 'ds-whale', 'body.user.uid');
  eq(b.req_params && b.req_params.text, '老大，这是火山的 v3 接口。', 'body.req_params.text');
  eq(b.req_params && b.req_params.speaker, 'zh_female_vv_uranus_bigtts', 'body.req_params.speaker');
  eq(b.req_params && b.req_params.audio_params && b.req_params.audio_params.format, 'mp3', 'audio_params.format=mp3');
  eq(b.req_params && b.req_params.audio_params && b.req_params.audio_params.sample_rate, 24000, 'audio_params.sample_rate=24000');
  eq(b.req_params && b.req_params.audio_params && b.req_params.audio_params.speech_rate, 0, 'audio_params.speech_rate=0');

  /* --- 缓存 --- */
  const r2 = await voice.speak('老大，这是火山的 v3 接口。', {
    provider: 'volcano', voice: 'zh_female_vv_uranus_bigtts', rate: '0%', volcano,
  });
  eq(hits.length, 1, 'speak: 同一句走缓存，不再发请求');
  ok(r2 && r2.cached === true, 'speak: 第二次标 cached');

  /* --- 换音色 + 语速 --- */
  hits = [];
  await voice.speak('换一个声音。', { provider: 'volcano', voice: 'zh_female_gaolengyujie_uranus_bigtts', rate: '+25%', volcano });
  eq(hits.length, 1, 'speak: 换音色 = 新请求');
  eq(hits[0].body.req_params.speaker, 'zh_female_gaolengyujie_uranus_bigtts', 'speak: speaker 跟着换');
  eq(hits[0].body.req_params.audio_params.speech_rate, 25, 'speak: +25% → speech_rate 25');

  /* --- 旧版凭据也能用同一条接口 --- */
  hits = [];
  await voice.speak('旧版控制台的凭据。', {
    provider: 'volcano', voice: 'zh_female_vv_uranus_bigtts',
    volcano: { appid: 'app-1', token: 'acc-1', endpoint },
  });
  eq(hits.length, 1, 'speak: appid+token 也发得出去');
  eq(hits[0].headers['x-api-app-id'], 'app-1', 'speak: 旧版走 X-Api-App-Id');
  eq(hits[0].headers['x-api-access-key'], 'acc-1', 'speak: 旧版走 X-Api-Access-Key');
  eq(hits[0].headers['x-api-key'], undefined, 'speak: 旧版不带 X-Api-Key');

  /* --- body 里报错：只丢这一句，不抛 --- */
  mode = 'code';
  hits = [];
  const r3 = await voice.speak('这一句会失败。', {
    provider: 'volcano', voice: 'zh_female_vv_uranus_bigtts', volcano, fallbackToEdge: false,
  });
  eq(r3, null, 'speak: code>0 返回 null（关掉 Edge 回退，也不抛给调用方）');
  ok(hits.length >= 1, 'speak: 至少真的发了请求');

  /* --- HTTP 4xx --- */
  mode = '401';
  hits = [];
  const r4 = await voice.speak('鉴权错的那句。', {
    provider: 'volcano', voice: 'zh_female_vv_uranus_bigtts', volcano, fallbackToEdge: false,
  });
  eq(r4, null, 'speak: HTTP 401 也返回 null（关掉回退）');
  ok(hits.length >= 1, 'speak: 401 也是真的发了请求');

  /* --- 说结束但没音频 --- */
  mode = 'empty';
  const r5 = await voice.speak('空音频那句。', {
    provider: 'volcano', voice: 'zh_female_vv_uranus_bigtts', volcano, fallbackToEdge: false,
  });
  eq(r5, null, 'speak: 说结束了但没音频包 → null（关掉回退）');

  /* --- 没凭据：一个请求都不该发 --- */
  mode = 'ok';
  hits = [];
  const r6 = await voice.speak('没凭据的一句。', {
    provider: 'volcano', voice: 'zh_female_vv_uranus_bigtts', volcano: { endpoint }, fallbackToEdge: false,
  });
  eq(r6, null, 'speak: 没凭据返回 null');
  eq(hits.length, 0, 'speak: 没凭据一个请求都不发');

  /* --- 连不上 --- */
  const r7 = await voice.speak('连不上的那句。', {
    provider: 'volcano', voice: 'zh_female_vv_uranus_bigtts', fallbackToEdge: false,
    volcano: { apiKey: 'k', endpoint: 'http://127.0.0.1:1/api/v3/tts/unidirectional' },
  });
  eq(r7, null, 'speak: 连不上也返回 null（关掉回退）');

  /* --- 该不该换另一个入口：只有「这个入口不认我」才值得换 ---
     真机上撞到过：音色和资源对不上（code=55000000），代码却去敲了另一个入口，
     换来一句 401，把真正的错因埋在了后面。 */
  const mkSrv = (body, status) => new Promise((resolve) => {
    const hit = [];
    const s = http.createServer((req, res) => {
      hit.push(req.url);
      req.resume();
      req.on('end', () => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(body);
      });
    });
    s.listen(0, '127.0.0.1', () => {
      resolve({ s, hit, url: 'http://127.0.0.1:' + s.address().port + '/ep' });
    });
  });

  /* 第一个入口已经走到业务层、报的音色问题 → 不该再去敲第二个 */
  {
    const a = await mkSrv(JSON.stringify({ code: 55000000, message: 'resource ID is mismatched with speaker related resource' }) + '\n', 200);
    const b = await mkSrv('{}\n', 401);
    const r = await voice.speak('音色对不上的那一句。', {
      provider: 'volcano', voice: 'zh_female_not_exist_bigtts', fallbackToEdge: false,
      volcano: { apiKey: 'k', endpoint: [a.url, b.url] },
    });
    eq(r, null, '业务错：这一句不出声');
    eq(a.hit.length, 1, '业务错：第一个入口敲了');
    eq(b.hit.length, 0, '业务错：没去敲第二个入口（真错因不会被一句 401 埋掉）');
    a.s.close();
    b.s.close();
  }

  /* 反过来：鉴权类错误就该换入口，换对了就该出声 */
  {
    const a = await mkSrv(JSON.stringify({ code: 45000010, message: 'Invalid X-Api-Key' }) + '\n', 200);
    const b = await mkSrv([
      JSON.stringify({ code: 0, data: Buffer.alloc(1200, 7).toString('base64') }),
      JSON.stringify({ code: 20000000, message: 'ok', usage: { text_words: 9 } }),
    ].join('\n') + '\n', 200);
    const r = await voice.speak('换个入口才通的那一句。', {
      provider: 'volcano', voice: 'zh_female_vv_uranus_bigtts', fallbackToEdge: false,
      volcano: { apiKey: 'k', endpoint: [a.url, b.url] },
    });
    ok(r && r.bytes > 0, '鉴权类错误：换到第二个入口就出声了');
    eq(a.hit.length, 1, '鉴权类错误：第一个入口敲了');
    eq(b.hit.length, 1, '鉴权类错误：第二个入口也敲了');
    a.s.close();
    b.s.close();
  }

  /* ---------- 音色和资源必须对上 ----------
     复刻音色（S_xxx）只能配 seed-icl-2.0，官方音色只能配 seed-tts-2.0。
     配错时服务端只回一句 55000000「resource ID is mismatched with speaker」，
     不告诉你是哪一项错了 —— 老大在菜单里换个音色就会踩到。
     规则写在 main.js 的 volcanoResourceOf 里，这里把它抽出来直接跑。 */
  {
    const fs2 = require('fs');
    const path2 = require('path');
    const src = fs2.readFileSync(path2.join(__dirname, '..', 'main.js'), 'utf8');
    const m = src.match(/function volcanoResourceOf\(voiceName, configured\) \{[\s\S]*?\n\}/);
    ok(!!m, 'main.js 里还有 volcanoResourceOf');
    const f2 = new Function(m[0] + '; return volcanoResourceOf;')();
    eq(f2('S_l80ebQ7m2', 'seed-tts-2.0'), 'seed-icl-2.0', '复刻音色：配置写错也掰到 seed-icl-2.0');
    eq(f2('S_l80ebQ7m2', ''), 'seed-icl-2.0', '复刻音色：空配置也给 seed-icl-2.0');
    eq(f2('zh_female_vv_uranus_bigtts', 'seed-icl-2.0'), 'seed-tts-2.0', '官方音色：残留的复刻资源要让开');
    eq(f2('zh_female_vv_uranus_bigtts', ''), 'seed-tts-2.0', '官方音色 + 空配置');
    eq(f2(null, 'seed-tts-1.0'), 'seed-tts-1.0', '没音色时尊重手填的配置');
    eq(f2('S_', 'seed-tts-2.0'), 'seed-tts-2.0', 'S_ 后面没字符不算复刻音色');
    ok(/resourceId:\s*volcanoResourceOf\(/.test(src), 'voiceSay 真的调用了它（别只定义不用）');
  }

  srv.close();
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试自己炸了：', e);
  try { srv.close(); } catch (e2) { /* ignore */ }
  process.exit(1);
});
