/* ===========================================================================
 * 模型 / 服务商清单 —— 纯数据，不碰 Electron、不读文件
 *
 * 主对话、记忆压缩、主动搭话、看图都从这里拿同一份映射：
 *   model id → provider → host / path / key 环境变量 / 是否带 thinking
 *
 * 换模型 = 选一个 id；provider 由 id 决定，不另存一份状态，避免
 * 「模型是 GPT、但 provider 还写着 deepseek」这种能安静坏掉的情况。
 * ========================================================================= */
'use strict';

const PROVIDERS = {
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    keyEnv: 'DEEPSEEK_API_KEY',
    host: 'api.deepseek.com',
    path: '/chat/completions',
    /* DeepSeek 的 thinking 开关；OpenAI 没有这个字段，带上会 400 */
    thinking: true,
  },
  openai: {
    id: 'openai',
    label: 'GPT / OpenAI',
    keyEnv: 'OPENAI_API_KEY',
    host: 'api.openai.com',
    path: '/v1/chat/completions',
    thinking: false,
  },
};

const MODELS = [
  { id: 'deepseek-flash', provider: 'deepseek', label: 'deepseek-flash', desc: '快、便宜 · 闲聊首选' },
  { id: 'deepseek-v4-pro', provider: 'deepseek', label: 'deepseek-v4-pro', desc: '更聪明、贵一些' },
  { id: 'gpt-4o-mini', provider: 'openai', label: 'gpt-4o-mini', desc: 'GPT 快模型 · 便宜' },
  { id: 'gpt-4o', provider: 'openai', label: 'gpt-4o', desc: 'GPT 旗舰 · 更稳' },
];

const DEFAULT_MODEL = 'deepseek-flash';
const BY_ID = new Map(MODELS.map((m) => [m.id, m]));

function isModel(id) {
  return BY_ID.has(String(id || '').trim());
}

function modelMeta(id) {
  return BY_ID.get(String(id || '').trim()) || BY_ID.get(DEFAULT_MODEL);
}

function providerOf(id) {
  return modelMeta(id).provider;
}

/** 参数既可以是模型 id（gpt-4o-mini），也可以直接是服务商 id（openai）。 */
function providerInfo(id) {
  const key = String(id || '').trim();
  if (PROVIDERS[key]) return PROVIDERS[key];
  return PROVIDERS[providerOf(key)] || PROVIDERS.deepseek;
}

function modelList() {
  return MODELS.map((m) => Object.assign({}, m));
}

function providerList() {
  return Object.keys(PROVIDERS).map((id) => Object.assign({}, PROVIDERS[id]));
}

/** 看图用哪个模型：DeepSeek 只有 flash 看得见图片；GPT 用选中的那个。 */
function visionModel(id) {
  const meta = modelMeta(id);
  return meta.provider === 'openai' ? meta.id : 'deepseek-flash';
}

module.exports = {
  PROVIDERS, MODELS, DEFAULT_MODEL,
  isModel, modelMeta, providerOf, providerInfo, modelList, providerList, visionModel,
};
