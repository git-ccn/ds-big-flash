/* 主对话 stream 的服务商路由单测：不联网、不花钱。
 *
 * 盯的是三件「换模型后不会报错、但会安静花错钱」的事：
 *   · gpt-* 的请求必须去 api.openai.com/v1/chat/completions；
 *   · deepseek-* 仍去 api.deepseek.com/chat/completions；
 *   · OpenAI 请求体里不能带 DeepSeek 专有的 thinking 字段。
 *
 * 跑法：node test/stream-provider.test.js
 */
'use strict';
const Module = require('module');
const orig = Module._load;
Module._load = function (req) {
  if (req === 'electron') {
    return {
      app: { getPath: () => require('os').tmpdir() },
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: (s) => Buffer.from(String(s)),
        decryptString: (b) => Buffer.from(b).toString(),
      },
    };
  }
  return orig.apply(this, arguments);
};

const { EventEmitter } = require('events');
const https = require('https');
const dsai = require('../deepseek.js');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

const captured = [];
https.request = (opt, cb) => {
  const req = new EventEmitter();
  let body = '';
  req.write = (b) => { body += String(b); };
  req.setTimeout = () => {};
  req.destroy = () => {};
  req.end = () => {
    captured.push({ host: opt.host, path: opt.path, body: body });
    setImmediate(() => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.setEncoding = () => {};
      cb(res);
      res.emit('data', Buffer.from(
        'data: ' + JSON.stringify({ choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] }) + '\n\n' +
        'data: [DONE]\n\n'
      ));
      res.emit('end');
    });
  };
  return req;
};

function run(model) {
  return new Promise((resolve) => {
    dsai.stream({
      apiKey: 'sk-test',
      model: model,
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: () => {},
      onDone: (r) => resolve(r),
      onFail: (e) => resolve({ fail: e }),
    });
  });
}

(async () => {
  console.log('-- GPT 模型');
  const r1 = await run('gpt-4o-mini');
  const c1 = captured[0] || {};
  const b1 = (() => { try { return JSON.parse(c1.body || '{}'); } catch (e) { return {}; } })();
  ok('gpt-4o-mini 走 api.openai.com', c1.host === 'api.openai.com', c1.host);
  ok('路径是 /v1/chat/completions', c1.path === '/v1/chat/completions', c1.path);
  ok('请求体 model 是 gpt-4o-mini', b1.model === 'gpt-4o-mini', b1.model);
  ok('OpenAI 请求体不带 thinking', b1.thinking === undefined, JSON.stringify(b1.thinking));
  ok('流式正文正常收下', r1 && r1.text === '好', JSON.stringify(r1 && r1.text));

  console.log('-- DeepSeek 模型');
  const r2 = await run('deepseek-flash');
  const c2 = captured[1] || {};
  const b2 = (() => { try { return JSON.parse(c2.body || '{}'); } catch (e) { return {}; } })();
  ok('deepseek-flash 走 api.deepseek.com', c2.host === 'api.deepseek.com', c2.host);
  ok('路径是 /chat/completions', c2.path === '/chat/completions', c2.path);
  ok('DeepSeek 请求体保留 thinking 关闭', b2.thinking && b2.thinking.type === 'disabled', JSON.stringify(b2.thinking));
  ok('第二路流式也正常', r2 && r2.text === '好', JSON.stringify(r2 && r2.text));

  console.log('-- 切换与 state');
  {
    const before = dsai.model();
    const r = dsai.setModel('gpt-4o-mini');
    const st = dsai.state();
    ok('setModel 切到 GPT', r.ok && dsai.model() === 'gpt-4o-mini', JSON.stringify(r));
    ok('provider 跟着模型走', dsai.provider() === 'openai' && st.provider === 'openai', JSON.stringify(st.provider));
    ok('state 同时给出两把 key 的状态', !!st.deepseek && !!st.gpt && st.gpt.provider === 'openai',
      JSON.stringify({ ds: st.deepseek, gpt: st.gpt }));
    process.env.DEEPSEEK_API_KEY = 'ds-env';
    process.env.OPENAI_API_KEY = 'gpt-env';
    ok('keyForModel 按服务商取钥匙',
      dsai.keyForModel('gpt-4o-mini').key === 'gpt-env' &&
      dsai.keyForModel('deepseek-flash').key === 'ds-env');
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.OPENAI_API_KEY;
    dsai.setModel(before || 'deepseek-flash');
  }

  console.log('\n' + (total - bad) + '/' + total + ' 通过');
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error('测试自身炸了：' + ((e && e.stack) || e));
  process.exit(1);
});
