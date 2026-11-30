'use strict';

/* MiMo 语音识别（ASR）那一路的单测 —— **完全不联网**。
 *
 * 输入条按着麦克风说完，主进程要把那段 WAV 发到 api.xiaomimimo.com/v1/chat/completions，
 * body 长这样：
 *   { model:'mimo-v2.5-asr',
 *     messages:[{ role:'user', content:[{ type:'input_audio',
 *                 input_audio:{ data:'data:audio/wav;base64,…' } }] }],
 *     asr_options:{ language:'auto' } }
 * 文本在 choices[0].message.content（不是 audio 字段，那是合成那条线的）。
 *
 * 这里在 127.0.0.1 起假服务，把实际发出去的东西拍下来，重点钉三件静态读代码看不出的事：
 *   1. 请求体到底是「识别」的形状还是「合成」的形状（两套参数混了只会 400）
 *   2. 音频是不是带对了 data: 前缀（少了它服务端会当成坏 base64）
 *   3. content 是字符串 / 数组两种形状都能读出来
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

/* cs 是同步抛（缺 key 这类），要单独接住 */
function throwsSync(fn, name, needle) {
  try { fn(); }
  catch (e) {
    const m = String((e && e.message) || e);
    ok(!needle || m.includes(needle), name, '报错里没有「' + needle + '」：' + m);
    return;
  }
  ok(false, name, '本该抛，结果没抛');
}

/* 上面那个写法绕，换个直的：开服 → 给 url → 调用方 await done */
function openFake(reply) {
  return new Promise((resolve) => {
    const state = { req: null, body: null, raw: '', done: null };
    state.done = new Promise((resDone) => {
      const srv = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          state.req = req;
          state.raw = Buffer.concat(chunks).toString('utf8');
          try { state.body = JSON.parse(state.raw); } catch (e) { state.body = null; }
          reply(res);
          resDone();
          setTimeout(() => { try { srv.close(); } catch (e) { /* ignore */ } }, 30);
        });
      });
      srv.listen(0, '127.0.0.1', () => {
        state.url = 'http://127.0.0.1:' + srv.address().port + '/v1/chat/completions';
        resolve(state);
      });
    });
  });
}

function jsonReply(statusCode, obj) {
  return (res) => {
    const s = JSON.stringify(obj);
    res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
    res.end(s);
  };
}

const KEY = 'sk-test-not-a-real-key';

/* ------------------------------------------------------------------ 纯函数 */

eq(voice.pickAsrText('你好呀'), '你好呀', 'pickAsrText: 字符串原样返回');
eq(voice.pickAsrText([{ type: 'text', text: '你' }, { type: 'text', text: '好' }]), '你好', 'pickAsrText: 数组拼起来');
eq(voice.pickAsrText([{ type: 'text' }, { nope: 1 }]), '', 'pickAsrText: 数组里没 text 就是空');
eq(voice.pickAsrText(null), '', 'pickAsrText: null → 空');
eq(voice.pickAsrText(undefined), '', 'pickAsrText: undefined → 空');
eq(voice.pickAsrText(123), '', 'pickAsrText: 数字 → 空（不炸）');

eq(voice.MIMO_ASR_MODEL, 'mimo-v2.5-asr', '模型名就是 mimo-v2.5-asr');
eq(voice.MIMO_ASR_MAX_B64, 10 * 1024 * 1024, '10MB 上限（官方唯一的硬限制）');

/* ------------------------------------------------------------ 同步就该挡掉 */

throwsSync(() => voice.mimoAsr('AAAA'), '没 key：直接抛', 'key 还没填');
throwsSync(() => voice.mimoAsr('', { apiKey: KEY }), '空音频：直接抛', '没有音频');
throwsSync(() => voice.mimoAsr(Buffer.alloc(0), { apiKey: KEY }), '空 Buffer：直接抛', '没有音频');
throwsSync(
  () => voice.mimoAsr('A'.repeat(200), { apiKey: KEY, maxBytes: 100 }),
  '超过上限：直接抛（不浪费一次网络）',
  '太大了'
);

/* ------------------------------------------------------------------ 正常一路 */

(async () => {
  {
    const f = await openFake(jsonReply(200, {
      choices: [{ message: { role: 'assistant', content: '帮我把窗口挪到右边' } }],
      usage: { seconds: 2 },
    }));
    const text = await voice.mimoAsr(Buffer.from('fake-wav-bytes'), {
      apiKey: KEY, format: 'wav', language: 'auto', endpoint: f.url,
    });
    await f.done;

    eq(text, '帮我把窗口挪到右边', '拿到转写文本');
    eq(f.req.headers['api-key'], KEY, '鉴权走 api-key 头（不是 Bearer）');
    eq(f.body && f.body.model, 'mimo-v2.5-asr', 'body.model 是识别模型，不是 mimo-v2.5-tts');
    ok(!f.body.audio, 'body 里没有 audio 字段（那是合成那条线的，混进来会 400）');

    const c = f.body && f.body.messages && f.body.messages[0] && f.body.messages[0].content;
    ok(Array.isArray(c) && c.length === 1, 'content 是数组，只有一段');
    eq(c && c[0] && c[0].type, 'input_audio', 'type 是 input_audio');
    const data = c && c[0] && c[0].input_audio && c[0].input_audio.data;
    ok(typeof data === 'string' && data.startsWith('data:audio/wav;base64,'),
      '音频带对了 data:audio/wav;base64, 前缀', data ? data.slice(0, 30) : String(data));
    eq(Buffer.from(String(data).split(',')[1], 'base64').toString('utf8'), 'fake-wav-bytes',
      'base64 解回来就是原字节（没被二次编码）');
    eq(f.body.asr_options && f.body.asr_options.language, 'auto', 'asr_options.language 传下去了');
  }

  /* mp3 走另一条 mime */
  {
    const f = await openFake(jsonReply(200, { choices: [{ message: { content: '嗯' } }] }));
    await voice.mimoAsr(Buffer.from('mp3'), { apiKey: KEY, format: 'mp3', endpoint: f.url });
    await f.done;
    const data = f.body.messages[0].content[0].input_audio.data;
    ok(data.startsWith('data:audio/mpeg;base64,'), 'format=mp3 时 mime 是 audio/mpeg', data.slice(0, 30));
  }

  /* 已经是 base64 的字符串也能喂，data: 前缀会先剥掉 */
  {
    const f = await openFake(jsonReply(200, { choices: [{ message: { content: '收到' } }] }));
    await voice.mimoAsr('data:audio/wav;base64,' + Buffer.from('abc').toString('base64'),
      { apiKey: KEY, endpoint: f.url });
    await f.done;
    const data = f.body.messages[0].content[0].input_audio.data;
    eq(Buffer.from(data.split(',')[1], 'base64').toString('utf8'), 'abc',
      '输入带 data: 前缀时会剥掉，不会套两层');
  }

  /* content 给数组（另一种形状） */
  {
    const f = await openFake(jsonReply(200, {
      choices: [{ message: { content: [{ type: 'text', text: '今天' }, { type: 'text', text: '几号' }] } }],
    }));
    const t = await voice.mimoAsr(Buffer.from('x'), { apiKey: KEY, endpoint: f.url });
    await f.done;
    eq(t, '今天几号', 'content 是数组时也能拼出完整句子');
  }

  /* -------------------------------------------------------------- 出错一路 */

  {
    const f = await openFake(jsonReply(401, { error: { message: 'invalid api key' } }));
    let msg = '';
    try { await voice.mimoAsr(Buffer.from('x'), { apiKey: KEY, endpoint: f.url }); }
    catch (e) { msg = String(e.message || e); }
    await f.done;
    ok(msg.includes('HTTP 401'), '非 200 报 HTTP 401', msg);
    ok(msg.includes('invalid api key'), '把服务端那句原话带出来了', msg);
  }

  {
    const f = await openFake(jsonReply(200, { choices: [{ message: { content: '   ' } }] }));
    let msg = '';
    try { await voice.mimoAsr(Buffer.from('x'), { apiKey: KEY, endpoint: f.url }); }
    catch (e) { msg = String(e.message || e); }
    await f.done;
    ok(msg.includes('没识别出字'), '200 但正文空白：当失败，别把空字符串当结果', msg);
  }

  {
    const f = await openFake(jsonReply(200, { choices: [] }));
    let msg = '';
    try { await voice.mimoAsr(Buffer.from('x'), { apiKey: KEY, endpoint: f.url }); }
    catch (e) { msg = String(e.message || e); }
    await f.done;
    ok(msg.includes('没识别出字'), 'choices 空数组也当失败', msg);
  }

  /* 端点写错：连都不要连，直接说地址不对 */
  {
    let msg = '';
    try { await voice.mimoAsr(Buffer.from('x'), { apiKey: KEY, endpoint: 'not a url' }); }
    catch (e) { msg = String(e.message || e); }
    ok(msg.includes('接口地址不对'), '地址不合法：明确报地址不对', msg || '（没报错）');
  }

  console.log('\n' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
