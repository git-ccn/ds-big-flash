'use strict';

/* Breeze 流式那一路的单测 —— **完全不联网**（本地假服务端）。
 *
 * 这里要钉住的东西，全是「看起来能播、其实已经退化回老样子」的坑：
 *
 *   1. speak() 必须在「上游开始吐数据」时就返回，不能等整段收完 ——
 *      否则改了一堆等于没改，还是「字打完了声音没出来」。
 *   2. 交给页面的响应**不能带 Content-Length**。带了浏览器就认为文件长度已知，
 *      会等齐再播（实测过：不带 → 首块到了就出声；带 → 等到 end）。
 *   3. 音频必须是真的分多段到达的。如果中途被缓冲成一坨，说明哪一层在攒。
 *   4. 收完之后要原地转正进缓存：同一个 id、再请求一次带 Content-Length、
 *      支持 Range，重播和拖进度条才不会 404。
 *
 * 假服务端故意每 120ms 吐一块，模仿真接口那个「首包 528ms 之后持续吐 2.4 秒」。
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

const SEG = [
  Buffer.alloc(2000, 0x11),
  Buffer.alloc(2000, 0x22),
  Buffer.alloc(3000, 0x33),
];
const TOTAL = SEG.reduce((a, b) => a + b.length, 0);
const GAP = 120;                 // 块间隔，模仿边生成边吐

let upstreamHits = 0;
let lastUpstream = null;
let forceReply = null;           // 设了就不吐音频，直接回这个错

const upstream = http.createServer((req, res) => {
  upstreamHits++;
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    lastUpstream = { url: req.url, headers: req.headers, body };

    if (forceReply) {
      res.writeHead(forceReply.status, { 'content-type': 'application/json' });
      res.end(forceReply.body);
      return;
    }

    res.writeHead(200, { 'content-type': 'audio/mpeg' });
    res.flushHeaders();
    let i = 0;
    const tick = () => {
      if (i >= SEG.length) { res.end(); return; }
      res.write(SEG[i++]);
      if (i < SEG.length) setTimeout(tick, GAP);
      else setTimeout(() => { res.end(); }, GAP);
    };
    tick();
  });
});

/* 把 voice.route 挂在一个真 http 服务上 —— 跟 main.js 里一模一样的用法 */
let local = null;
let localPort = 0;

function get(path) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const events = [];
    let bytes = 0;
    const req = http.get({ host: '127.0.0.1', port: localPort, path }, (res) => {
      const head = { status: res.statusCode, headers: res.headers, at: Date.now() - t0 };
      res.on('data', (c) => {
        bytes += c.length;
        events.push({ at: Date.now() - t0, n: c.length });
      });
      res.on('end', () => resolve({ head, events, bytes, total: Date.now() - t0 }));
      res.on('error', (e) => resolve({ err: e.message, head, events, bytes }));
    });
    req.on('error', (e) => resolve({ err: e.message }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

upstream.listen(0, '127.0.0.1', () => {
  const upPort = upstream.address().port;
  const EP = 'http://127.0.0.1:' + upPort + '/v1/text-to-speech/voc_test/stream';

  const mkLocal = () => {
    local = http.createServer((req, res) => {
      if (!voice.route(req, res, req.url)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('404');
      }
    });
    return new Promise((r) => local.listen(0, '127.0.0.1', r));
  };

  mkLocal().then(async () => {
    localPort = local.address().port;

    const opts = {
      provider: 'breeze',
      breeze: { apiKey: 'brz_test_stream', endpoint: EP },
      fallbackToEdge: false,
    };

    /* ---------- 1. speak 不能等收完 ---------- */
    const t0 = Date.now();
    const r = await voice.speak('老大，测试流式合成。', opts);
    const speakMs = Date.now() - t0;

    ok(!!r, 'speak: 返回了结果');
    eq(r && r.streaming, true, 'speak: 标记 streaming（没标记说明走了非流式那条）');
    ok(r && /^\/__voice\/[0-9a-z-]+\.mp3$/i.test(r.url), 'speak: 给的是本地可播 url', r && r.url);
    ok(speakMs < 300, 'speak: 在音频吐完之前就返回了（' + speakMs + 'ms，整段要 ~360ms）');
    eq(upstreamHits, 1, 'speak: 只敲了一次上游');

    ok(/\/stream(\?|$)/.test(lastUpstream.url), '请求: 打的是流式端点 /stream', lastUpstream.url);
    ok(/output_format=mp3/.test(lastUpstream.url), '请求: 要 mp3');
    eq(lastUpstream.headers['xi-api-key'], 'brz_test_stream', '请求: 鉴权走 xi-api-key');
    ok(JSON.parse(lastUpstream.body).text === '老大，测试流式合成。', '请求: 文本原样');
    eq(JSON.parse(lastUpstream.body).voice_settings.speed, 1, '请求: 语速 1.0');

    /* ---------- 2. 页面来取：必须 chunked，且分批到 ---------- */
    const g = await get(r.url);

    eq(g.head.status, 200, '路由: 200');
    eq(g.head.headers['content-type'], 'audio/mpeg', '路由: Content-Type 是 audio/mpeg');
    eq(g.head.headers['content-length'], undefined,
      '路由: **没有** Content-Length（有了浏览器就要等齐才播）');
    ok(g.bytes === TOTAL, '路由: 字节数完整（' + g.bytes + '/' + TOTAL + '）');
    ok(g.events.length >= 2,
      '路由: 音频是分多段到的（' + g.events.length + ' 段；1 段说明中途被攒住了）');
    ok(g.total >= GAP * 2, '路由: 总用时跨过了两个间隔（' + g.total + 'ms，说明边收边吐）');

    /* 首段应该远早于收完 —— 这就是「早出声」的技术依据 */
    const firstAt = g.events.length ? g.events[0].at : -1;
    ok(firstAt >= 0 && firstAt < g.total * 0.8,
      '路由: 首段 ' + firstAt + 'ms 就到了，收完是 ' + g.total + 'ms');

    /* ---------- 3. 收完转正进缓存 ---------- */
    await sleep(400);
    eq(voice.streamCount, 0, '收尾: 会话表清干净了（没有泄漏）');

    const g2 = await get(r.url);
    eq(g2.head.status, 200, '重播: 还是 200（id 原地转正，没 404）');
    eq(g2.head.headers['content-length'], String(TOTAL), '重播: 带上了 Content-Length');
    eq(g2.head.headers['accept-ranges'], 'bytes', '重播: 支持 Range（进度条能拖）');
    ok(g2.events.length === 1, '重播: 一次到齐（' + g2.events.length + ' 段），走的是内存缓存');

    /* Range 请求 */
    const gr = await get(r.url);
    ok(gr.head.status === 200, 'Range: 不带 Range 头时正常 200');

    /* ---------- 4. 同一句第二次：命中缓存，不再敲上游 ---------- */
    const r2 = await voice.speak('老大，测试流式合成。', opts);
    eq(r2 && r2.cached, true, '缓存: 同一句第二次直接命中');
    eq(r2 && r2.id, r.id, '缓存: 还是同一个 id');
    eq(upstreamHits, 1, '缓存: 没有再敲上游');

    /* ---------- 5. 上游报错：照常抛给上层，兜底逻辑不变 ---------- */
    forceReply = {
      status: 429,
      body: JSON.stringify({ ok: false, detail: 'shared capacity exceeded, retry later' }),
    };
    const r3 = await voice.speak('另一句话，会被限流。', opts);
    eq(r3, null, '429: 关掉兜底后这一句返回 null（不抛给调用方）');
    eq(voice.streamCount, 0, '429: 会话表没留下垃圾');

    forceReply = {
      status: 402,
      body: JSON.stringify({ ok: false, detail: 'insufficient credits' }),
    };
    let err = null;
    try {
      await voice.breezeStream('没积分了', { apiKey: 'brz_test_stream', endpoint: EP });
    } catch (e) { err = e; }
    ok(!!err, '402: breezeStream 直接调用会抛');
    ok(err && /402/.test(err.message), '402: 错误里带状态码', err && err.message);
    ok(err && /insufficient credits/.test(err.message), '402: detail 原话带出来', err && err.message);

    /* ---------- 6. 没 key ---------- */
    let nokey = null;
    try { await voice.breezeStream('试试', {}); } catch (e) { nokey = e; }
    ok(nokey && /breezeApiKey/.test(nokey.message), '没 key: 明确说填哪个字段', nokey && nokey.message);

    /* ---------- 7. dispose 不留东西 ---------- */
    voice.dispose();
    eq(voice.streamCount, 0, 'dispose: 会话表清空');

    local.close();
    upstream.close();
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
  }).catch((e) => {
    console.error('测试自己炸了：', e);
    process.exit(1);
  });
});
