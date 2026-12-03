/* 看图单测：不联网、不起 Electron。只测「还没发请求就该拦下」的那些岔路 +
 * 请求层的重试逻辑（用注入的假 _post，一个字节都不出去）。
 *
 * 跑法：node test/vision.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const vision = require('../agent/vision.js');

let bad = 0;
function ok(cond, name, extra) {
  if (cond) console.log('  ✓ ' + name);
  else { console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); bad++; }
}

const FAKE_IMG = Buffer.from('89504e470d0a1a0a', 'hex');

function reply(content, finish, reasoning) {
  return {
    status: 200,
    text: JSON.stringify({
      choices: [{ message: { content: content, reasoning_content: reasoning || '' }, finish_reason: finish }],
    }),
  };
}

/* 假的上游：按顺序吐这些响应，并把每次的 payload 记下来。 */
function mockPost(responses) {
  const calls = [];
  const fn = async (payload) => {
    calls.push(payload);
    return responses[Math.min(calls.length - 1, responses.length - 1)];
  };
  fn.calls = calls;
  return fn;
}

(async () => {
  console.log('[1] 后缀判定');
  ok(vision.isImagePath('a.PNG') === true, '大写 .PNG 也认');
  ok(vision.isImagePath('a.jpeg') === true, '.jpeg 认');
  ok(vision.isImagePath('C:\\x\\y.webp') === true, '绝对路径 .webp 认');
  ok(vision.isImagePath('a.txt') === false, '.txt 不认');
  ok(vision.isImagePath('a.bmp') === false, '.bmp 不认（上游不支持）');
  ok(vision.isImagePath('') === false, '空串不认');
  ok(vision.isImagePath('没有后缀') === false, '没后缀不认');

  console.log('[2] 没 key');
  const r1 = await vision.ask({ filePath: 'whatever.png' });
  ok(r1.ok === false && /key/i.test(r1.text), '没 key 就直接拒绝', r1.text);

  console.log('[3] 路径问题（都在发请求之前返回）');
  const r2 = await vision.ask({ key: 'fake', filePath: path.join(os.tmpdir(), 'ds-not-exist-' + Date.now() + '.png') });
  ok(r2.ok === false && /读不到/.test(r2.text), '文件不存在', r2.text);

  const r3 = await vision.ask({ key: 'fake', filePath: 'package.json' });
  ok(r3.ok === false && /不是图片/.test(r3.text), '非图片后缀', r3.text);

  const tmp = path.join(os.tmpdir(), 'ds-empty-' + Date.now() + '.png');
  fs.writeFileSync(tmp, '');
  const r4 = await vision.ask({ key: 'fake', filePath: tmp });
  ok(r4.ok === false && /空文件/.test(r4.text), '空文件', r4.text);
  fs.unlinkSync(tmp);

  const r5 = await vision.ask({ key: 'fake' });
  ok(r5.ok === false && /没给图片/.test(r5.text), '什么都没给', r5.text);

  console.log('[4] 上限：800 那条路不许再回来（「认图额度用尽」的根）');
  const m1 = mockPost([reply('红色', 'stop')]);
  await vision.ask({ key: 'k', image: FAKE_IMG, _post: m1 });
  ok(m1.calls.length === 1, '正常一次就够');
  ok(m1.calls[0].max_tokens === vision.MAX_TOKENS, '用的是 MAX_TOKENS', String(m1.calls[0].max_tokens));
  ok(vision.MAX_TOKENS >= 4096, 'MAX_TOKENS 至少 4096（800 实测连一张界面图都不够）', String(vision.MAX_TOKENS));
  ok(vision.MAX_TOKENS !== 800, '不是 800 那个老值');
  ok(m1.calls[0].model === 'deepseek-flash', '模型还是 flash（只有它看得见图）');

  const mGpt = mockPost([reply('红色', 'stop')]);
  await vision.ask({ key: 'k', image: FAKE_IMG, provider: 'openai', model: 'gpt-4o', _post: mGpt });
  ok(mGpt.calls[0].model === 'gpt-4o', '选 GPT 时看图用 gpt-4o', mGpt.calls[0].model);

  console.log('[5] 正文被思考吃光 → 放大上限再试一次');
  const m2 = mockPost([reply('', 'length', '想了很久……'), reply('屏幕上是 VS Code', 'stop')]);
  const r6 = await vision.ask({ key: 'k', image: FAKE_IMG, _post: m2 });
  ok(r6.ok === true, '第二次拿到了结果', r6.text);
  ok(m2.calls.length === 2, '确实重试了一次');
  ok(m2.calls[1].max_tokens === vision.RETRY_TOKENS, '重试用的是 RETRY_TOKENS', String(m2.calls[1].max_tokens));
  ok(vision.RETRY_TOKENS > vision.MAX_TOKENS, '重试的上限更大');

  console.log('[6] 两次都空：说实话，且不许提「额度」');
  const m3 = mockPost([reply('', 'length', '还在想'), reply('', 'length', '还在想')]);
  const r7 = await vision.ask({ key: 'k', image: FAKE_IMG, _post: m3 });
  ok(r7.ok === false, '老实说没拿到');
  ok(m3.calls.length === 2, '只重试一次，不是死循环');
  ok(!/额度/.test(r7.text), '文案里没有「额度」两个字（她会理解成账户没钱）', r7.text);
  ok(/余额/.test(r7.text), '反过来讲清楚了跟账户余额没关系', r7.text);
  ok(/思考/.test(r7.text) || /想/.test(r7.text), '说清了是「想太久」', r7.text);

  console.log('[7] 有正文但被截断：照样用，不浪费一次请求');
  const m4 = mockPost([reply('屏幕左边是文件树，右边是代码', 'length')]);
  const r8 = await vision.ask({ key: 'k', image: FAKE_IMG, _post: m4 });
  ok(r8.ok === true, '拿到正文就算成功');
  ok(m4.calls.length === 1, '没有多余的重试');

  console.log('[8] 402 才是真没钱，得单独说清楚');
  const m5 = mockPost([{ status: 402, text: JSON.stringify({ error: { message: 'Insufficient Balance' } }) }]);
  const r9 = await vision.ask({ key: 'k', image: FAKE_IMG, _post: m5 });
  ok(r9.ok === false, '402 是失败');
  ok(/余额不足/.test(r9.text), '说的是余额不足', r9.text);
  ok(!/额度/.test(r9.text), '402 也不提「额度」', r9.text);

  console.log('[9] 其它上游错误的原话要带上');
  const m6 = mockPost([{ status: 400, text: JSON.stringify({ error: { message: 'unsupported image format' } }) }]);
  const r10 = await vision.ask({ key: 'k', image: FAKE_IMG, _post: m6 });
  ok(r10.ok === false && /读不了|换/.test(r10.text), '400 说读不了这张图', r10.text);

  const m7 = mockPost([{ status: 0, text: 'ECONNRESET' }]);
  const r11 = await vision.ask({ key: 'k', image: FAKE_IMG, _post: m7 });
  ok(r11.ok === false && /网络断了/.test(r11.text), '网络断了有话说', r11.text);

  console.log('[10] 请求体形状');
  const m8 = mockPost([reply('好', 'stop')]);
  await vision.ask({ key: 'k', image: FAKE_IMG, question: '数一下几个人', _post: m8 });
  const c = m8.calls[0];
  ok(c.stream === false, '非流式');
  const parts = c.messages[0].content;
  ok(parts[0].type === 'text' && parts[0].text === '数一下几个人', '问题带上了');
  ok(parts[1].type === 'image_url' && /^data:image\/png;base64,/.test(parts[1].image_url.url), '图是 png 的 data URL');

  console.log(bad ? '\n失败 ' + bad + ' 条' : '\n全过');
  process.exit(bad ? 1 : 0);
})();
