/* 模型 / 服务商映射的纯单测：不联网、不读文件、不起 Electron。
 *
 * 盯的是「模型选 GPT、请求却还去 api.deepseek.com」这类不会报错、
 * 只会安静花错钱的问题。
 *
 * 跑法：node test/providers.test.js
 */
'use strict';
const p = require('../agent/providers.js');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

console.log('-- 模型 → 服务商');
ok('默认模型是 DeepSeek flash', p.DEFAULT_MODEL === 'deepseek-flash');
ok('DeepSeek flash → deepseek', p.providerOf('deepseek-flash') === 'deepseek');
ok('DeepSeek v4-pro → deepseek', p.providerOf('deepseek-v4-pro') === 'deepseek');
ok('gpt-4o-mini → openai', p.providerOf('gpt-4o-mini') === 'openai');
ok('gpt-4o → openai', p.providerOf('gpt-4o') === 'openai');
ok('未知模型回落到默认', p.providerOf('no-such-model') === 'deepseek' && p.modelMeta('no-such-model').id === 'deepseek-flash');

console.log('-- 服务商端点');
const ds = p.providerInfo('deepseek-flash');
const oa = p.providerInfo('gpt-4o-mini');
ok('DeepSeek host/path', ds.host === 'api.deepseek.com' && ds.path === '/chat/completions', JSON.stringify(ds));
ok('OpenAI host/path', oa.host === 'api.openai.com' && oa.path === '/v1/chat/completions', JSON.stringify(oa));
ok('providerInfo 也接受服务商 id', p.providerInfo('openai').host === 'api.openai.com' &&
  p.providerInfo('deepseek').host === 'api.deepseek.com');
ok('两家的 key 环境变量不同', ds.keyEnv === 'DEEPSEEK_API_KEY' && oa.keyEnv === 'OPENAI_API_KEY');
ok('只有 DeepSeek 带 thinking 字段', ds.thinking === true && oa.thinking === false);

console.log('-- 看图模型');
ok('DeepSeek 看图固定 flash（v4-pro 看不了）', p.visionModel('deepseek-v4-pro') === 'deepseek-flash');
ok('GPT 看图用选中的型号', p.visionModel('gpt-4o') === 'gpt-4o' && p.visionModel('gpt-4o-mini') === 'gpt-4o-mini');

console.log('-- 清单');
const list = p.modelList();
ok('至少 4 个模型', list.length >= 4, String(list.length));
ok('每个模型都有 provider/label/desc', list.every((m) => m.provider && m.label && m.desc));
ok('清单里两家都有', list.some((m) => m.provider === 'deepseek') && list.some((m) => m.provider === 'openai'));
ok('modelList 是副本，改它不影响内部', (() => {
  list[0].label = 'changed';
  return p.modelList()[0].label !== 'changed';
})());

console.log('\n' + (total - bad) + '/' + total + ' 通过');
process.exit(bad ? 1 : 0);
