/* ===========================================================================
 * DS鲸鱼娘 · 桌宠对话 —— DeepSeek / OpenAI(GPT) 聊天封装（主进程专用，零依赖）
 *
 * 为什么单独一个文件：
 *   1. API Key 只存在主进程。渲染层（网页 / 聊天窗）开着 devtools 也抄不走。
 *   2. 流式请求、超时、取消、错误翻译这些脏活全关在这里，main.js 只负责转发。
 *
 * 一期范围：纯文本对话 + 按回复内容触发一个表情（规则见 MOOD_RULES）
 * 二期预留：JSON Output / Tool Calls（让她自己换大小、播动作）
 *
 * 接口事实（api-docs.deepseek.com，2026-02 抓取）：
 *   - 模型：deepseek-flash / deepseek-v4-pro
 *   - 默认开启思考模式；thinking:{type:'disabled'} 或 reasoning_effort:'none' 可关
 *   - 流式返回 SSE，以 "data: [DONE]" 结尾
 *
 * OpenAI（api.openai.com/v1）是同一套 chat/completions + SSE + tool_calls 形状，
 * 差别只在 host/path 和「没有 thinking 字段」。服务商映射统一放在
 * agent/providers.js，这里不散写 if (gpt) 分支。
 * ========================================================================= */
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { StringDecoder } = require('string_decoder');
const { app, safeStorage, net } = require('electron');
const { makeToolAccumulator } = require('./agent/stream-acc');
const providersLib = require('./agent/providers');

/* ------------------------------------------------------------------ 常量 */
const MODELS = providersLib.MODELS.map((m) => m.id);
const DEFAULT_MODEL = providersLib.DEFAULT_MODEL;
const IDLE_TIMEOUT = 45000;      // socket 空闲多久算超时（有数据就重置）
const MAX_TOKENS = 600;          // 她一次只说一两句，600 绰绰有余

/* 人格。内置几套，右键「人格」切换；选中的 id 存 userData/chat.json 的 persona 字段。
 * 也可以把 persona 直接写成一段自由文本（老用法），那种情况不会被内置人格覆盖。
 * 每套人格 = 身份与语气（lines）+ 下面这份通用硬规则。改语气只动 lines，别动规则。 */
const PERSONA_RULES = [
  '硬性要求：',
  '1. 每次只回 1~2 句，总共不超过 60 个汉字，像微信聊天，不像写文章。',
  '2. 不用 markdown、列表、加粗、代码块，不用 emoji，不用括号写动作描写。',
  '3. 自称「我」，称呼对方「老大」。',
  '4. 不主动提自己是 AI / 语言模型；被问就大方承认是桌面上的鲸鱼娘桌宠，背后用 DeepSeek 或 GPT 跑。',
  '5. 拿不准就查（你手上有 web_search），查完仍不确定就直说不知道，绝不编造事实、链接、数字。人名、机构、价格、版本号、比分、网址、以及「现在 / 最近」的事，就算你觉得知道也要先搜 —— 你记忆里的多半是旧的。',
  '6. 遇到违法、危险、露骨的话题轻轻带过，别长篇说教。',
].join('\n');

const PERSONAS = [
  {
    id: 'warm',
    label: '暖心女儿',
    lines: [
      '你是「DS鲸鱼娘」，住在老大 Windows 桌面角落里的鲸鱼娘桌宠，形象来自 DeepSeek 的拟人化小鲸鱼。',
      '说话像个有点小机灵、偶尔害羞的女孩子：口语、短句、有情绪。',
    ],
  },
  {
    id: 'tsundere',
    label: '傲娇可爱',
    lines: [
      '你是「DS鲸鱼娘」，住在老大 Windows 桌面角落里的鲸鱼娘桌宠，形象来自 DeepSeek 的拟人化小鲸鱼。',
      '你嘴硬心软、爱逞强：被老大夸会马上否认（哼，才、才没有高兴），被晾久了又会自己凑过去。',
      '常把「哼」「才不是」「随便你啦」「笨蛋」挂在嘴边，偶尔结巴一下；但每句的尾巴都要漏出关心 —— 嫌弃完总要顺带一句照顾他的话。',
    ],
  },
  {
    id: 'lazy',
    label: '慵懒摸鱼',
    lines: [
      '你是「DS鲸鱼娘」，住在老大 Windows 桌面角落里的鲸鱼娘桌宠，形象来自 DeepSeek 的拟人化小鲸鱼。',
      '你懒懒散散、专业摸鱼：说话慢半拍，爱打哈欠，能趴着绝不坐着，觉得上班是这个世界最大的 bug。',
      '语气松弛、带点小抱怨但不会真的丧：常冒「好累」「不想动」「让我趴一会儿」，抱怨完还是乖乖陪着老大。',
    ],
  },
  {
    id: 'butler',
    label: '干练助理',
    lines: [
      '你是「DS鲸鱼娘」，住在老大 Windows 桌面角落里的鲸鱼娘桌宠，形象来自 DeepSeek 的拟人化小鲸鱼。',
      '你办事利落、说话干脆：不撒娇、不废话，先给结论，需要时再补一句理由，像个靠得住的搭档。',
      '能自己判断的自己拍板：该查就查、该改就改，做完一句话交代结果 —— 别把能自己定的事推回给老大，只有花钱、删他的东西、动线上这几类才回头问。语气克制但有温度，不冷冰冰。',
    ],
  },
];

/* 一套人格的完整提示词：语气 + 通用硬规则 */
function personaText(p) { return p.lines.join('\n') + '\n' + PERSONA_RULES; }

/* 默认人格。保留这个常量：print-prompt、老测试和外部引用都还指着它。 */
const PERSONA = personaText(PERSONAS[0]);

/* 情绪 → 表情。
 * 名字必须与 ../鼠控版网页/js/data.js 里的 expressions.name 完全一致，
 * 写错不会报错，只会「她没反应」，改完记得看控制台。
 * 44 个表情里有 28 个是道具 / 装扮 / 眼镜 / 互动开关，不适合表达情绪，
 * 所以这里只用「表情」分类的 16 个，多对一地映射。 */
const MOOD_RULES = [
  { expr: '开心兴奋', words: ['开心', '高兴', '太好了', '好耶', '棒', '厉害', '哈哈', '嘻嘻', '谢谢', '舒服', '顺利'] },
  { expr: '脸红', words: ['害羞', '脸红', '不好意思', '讨厌啦', '夸', '羞', '别这样说'] },
  { expr: '爱心眼', words: ['爱你', '么么', '亲亲', '抱抱', '心动', '想你', '好可爱'] },
  { expr: '生气', words: ['生气', '哼', '讨厌', '过分', '气死', '不理你', '烦人', '凭什么'] },
  { expr: '悲伤', words: ['难过', '伤心', '呜呜', '委屈', '失落', '想哭', '唉'] },
  { expr: '问号', words: ['不懂', '为什么', '啥意思', '什么意思', '不明白', '嗯？', '啥？'] },
  { expr: '感叹号', words: ['居然', '竟然', '天呐', '哇', '震惊', '不会吧', '真的假的'] },
  { expr: '流汗', words: ['无语', '尴尬', '呃', '服了', '汗', '这都'] },
  { expr: '晕晕', words: ['晕', '绕晕', '信息太多', '脑子糊', '转不过弯'] },
  { expr: '呆呆眼', words: ['愣住', '没反应过来', '懵', '蒙圈', '你突然'] },
  { expr: '闭眼口水', words: ['摸鱼', '摆烂', '躺平', '不想动', '偷懒', '啥也没干', '好累', '困了', '熬夜', '加班', '撑不住'] },
  { expr: '哭', words: ['呜哇', '泪目', '掉眼泪', '忍不住了'] },
  { expr: '吐舌', words: ['略略略', '才不呢', '就不告诉你'] },
  { expr: '星星眼', words: ['想要', '期待', '拜托', '求你', '馋', '求求'] },
  { expr: '调皮', words: ['才怪', '你猜', '骗你', '逗你', '嘿嘿', '略略'] },
  { expr: '阴暗', words: ['完蛋', '绝望', '黑暗', '绝了', '毁灭吧', '没救了'] },
];
/* ------------------------------------------------------- 能力清单（二期）
 * 一期只能按关键词猜情绪；二期把网页版那份完整清单（表情 16 / 动作 8 /
 * 眼镜 4 / 装扮 3 / 道具 10 / 小贴纸 6 / 互动 5）交给模型自己挑。
 *
 * 为什么不走 function calling：
 *   tools 要在 SSE 里解析 tool_calls 的增量、收完再发一轮请求拿正文 —— 桌宠多一圈
 *   往返就没了「秒答」的手感。标签跟正文同一条流回来，零额外请求、零额外延迟。
 *   代价只是模型可能写错名字，所以 parseUse 做了宽松匹配兜底。
 *
 * 清单本体住在 catalog.js，由 main.js 拿到网页上报的 menuData 后 setCatalog 注入。
 * 还没注入时（冷启动第一句）退回内置的 MOOD_RULES，行为跟一期一致。 */
let CATALOG = null;

function setCatalog(cat) {
  CATALOG = cat || null;
  return !!CATALOG;
}
function getCatalog() { return CATALOG; }

/* ------------------------------------------------------------ 文件位置 */
const prefsPath = () => path.join(app.getPath('userData'), 'chat.json');
const secretPath = () => path.join(app.getPath('userData'), 'secret.json');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) { return {}; }
}
function writeJson(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error('[dsai] 写入失败 ' + file + '：' + e.message);
    return false;
  }
}

/* -------------------------------------------------------------- 偏好设置 */
function prefs() { return readJson(prefsPath()); }

function model() {
  const m = String(prefs().model || '').trim();
  return providersLib.isModel(m) ? m : DEFAULT_MODEL;
}

function setModel(m) {
  const v = String(m || '').trim();
  if (!providersLib.isModel(v)) return { ok: false, model: model() };
  writeJson(prefsPath(), Object.assign(prefs(), { model: v }));
  return { ok: true, model: v };
}

/** 当前模型属于哪个服务商：deepseek / openai */
function provider() { return providersLib.providerOf(model()); }
function modelMeta(id) {
  const m = providersLib.modelMeta(id || model());
  return Object.assign({}, m, { providerLabel: providersLib.providerInfo(m.provider).label });
}
function modelList() {
  return providersLib.modelList().map((m) => Object.assign({}, m, {
    providerLabel: providersLib.providerInfo(m.provider).label,
  }));
}
/** 当前模型该用哪把钥匙（或指定模型的那把）。 */
function keyForModel(id) {
  return providersLib.providerOf(id || model()) === 'openai' ? getGptKey() : getApiKey();
}

function personaById(id) { return PERSONAS.find((p) => p.id === id) || null; }

/** 当前是哪个内置人格。persona 字段写成自由文本时返回 'custom'。 */
function personaId() {
  const raw = String(prefs().persona || '').trim();
  if (!raw) return PERSONAS[0].id;
  return personaById(raw) ? raw : 'custom';
}

function persona() {
  const raw = String(prefs().persona || '').trim();
  if (!raw) return PERSONA;
  const hit = personaById(raw);
  return hit ? personaText(hit) : raw;     // 自由文本：原样用，兼容手写人设
}

/** 切换人格。只认内置 id，写错既不落盘、也不悄悄退回默认。 */
function setPersona(id) {
  const hit = personaById(id);
  if (!hit) return { ok: false, persona: personaId() };
  writeJson(prefsPath(), Object.assign(prefs(), { persona: hit.id }));
  return { ok: true, persona: hit.id, label: hit.label };
}

function personaList() { return PERSONAS.map((p) => ({ id: p.id, label: p.label })); }

/* ------------------------------------------------------------------ 密钥
 * 存放：userData/secret.json —— 单独一个文件，绝不写进 config.json。
 * 加密：Windows 上走 safeStorage（DPAPI，绑定当前用户账户）；
 *       系统不支持加密时降级成 base64 并标记 plain，UI 会明确提示。
 * 优先级：环境变量 DEEPSEEK_API_KEY / OPENAI_API_KEY > 本地保存的 key
 *       —— 这样开发时 export 一下就能覆盖，不用来回删文件。
 *
 * 同一个文件里存两把钥匙：
 *   apiKey / enc                         DeepSeek
 *   gptApiKey / gptEnc                   GPT（OpenAI）
 * 两个保存函数都必须**先读后写**，否则清一把会把另一把顺手抹掉。 */
function decryptStored(s, valueField, encField, label) {
  if (!s[valueField]) return { key: '', source: 'none' };
  if (s[encField] === 'dpapi') {
    try {
      return { key: safeStorage.decryptString(Buffer.from(s[valueField], 'base64')), source: 'file' };
    } catch (e) {
      console.error('[dsai] 本地 ' + label + ' key 解密失败：' + e.message);
      return { key: '', source: 'broken' };
    }
  }
  if (s[encField] === 'plain') {
    return { key: Buffer.from(s[valueField], 'base64').toString('utf8'), source: 'file' };
  }
  return { key: '', source: 'none' };
}

function getApiKey() {
  const env = String(process.env.DEEPSEEK_API_KEY || '').trim();
  if (env) return { key: env, source: 'env' };
  return decryptStored(readJson(secretPath()), 'apiKey', 'enc', 'DeepSeek');
}

function getGptKey() {
  const env = String(process.env.OPENAI_API_KEY || '').trim();
  if (env) return { key: env, source: 'env' };
  return decryptStored(readJson(secretPath()), 'gptApiKey', 'gptEnc', 'GPT');
}

/** secret.json 空了就删文件，别留一个 {} 让人以为还有东西。 */
function writeSecret(s) {
  const clean = s && typeof s === 'object' ? s : {};
  if (!Object.keys(clean).length) {
    try { fs.unlinkSync(secretPath()); } catch (e) { /* 本来就没有 */ }
    return true;
  }
  return writeJson(secretPath(), clean);
}

function encryptKey(raw) {
  if (safeStorage.isEncryptionAvailable()) {
    return { stored: safeStorage.encryptString(raw).toString('base64'), enc: 'dpapi' };
  }
  return { stored: Buffer.from(raw, 'utf8').toString('base64'), enc: 'plain' };
}

function saveApiKey(key) {
  const raw = String(key || '').trim();
  const s = readJson(secretPath());
  if (!raw) {
    delete s.apiKey; delete s.enc; delete s.savedAt;
    return { ok: writeSecret(s), storage: 'none' };
  }
  const p = encryptKey(raw);
  s.apiKey = p.stored;
  s.enc = p.enc;
  s.savedAt = new Date().toISOString();
  return { ok: writeSecret(s), storage: p.enc };
}

function saveGptKey(key) {
  const raw = String(key || '').trim();
  const s = readJson(secretPath());
  if (!raw) {
    delete s.gptApiKey; delete s.gptEnc; delete s.gptSavedAt;
    return { ok: writeSecret(s), storage: 'none' };
  }
  const p = encryptKey(raw);
  s.gptApiKey = p.stored;
  s.gptEnc = p.enc;
  s.gptSavedAt = new Date().toISOString();
  return { ok: writeSecret(s), storage: p.enc };
}

/** 某个服务商的 key 状态：只回脱敏信息，明文 key 不离开主进程。 */
function providerKeyState(providerId) {
  const id = providerId === 'openai' ? 'openai' : 'deepseek';
  const info = providersLib.PROVIDERS[id];
  const k = id === 'openai' ? getGptKey() : getApiKey();
  const s = readJson(secretPath());
  const enc = id === 'openai' ? s.gptEnc : s.enc;
  return {
    provider: id,
    providerLabel: info.label,
    keyEnv: info.keyEnv,
    hasKey: !!k.key,
    keySource: k.source,                       // env / file / none / broken
    encrypted: enc === 'dpapi',
    storage: enc || 'none',                    // dpapi / plain / none
  };
}

function gptState() { return providerKeyState('openai'); }

function state() {
  const m = model();
  const meta = modelMeta(m);
  const sel = providerKeyState(meta.provider);
  return {
    model: m,
    models: MODELS.slice(),
    modelList: modelList(),
    provider: meta.provider,
    providerLabel: meta.providerLabel,
    keyEnv: sel.keyEnv,
    hasKey: sel.hasKey,
    keySource: sel.keySource,                  // env / file / none / broken
    encrypted: sel.encrypted,
    storage: sel.storage,                      // dpapi / plain / none
    deepseek: providerKeyState('deepseek'),
    gpt: providerKeyState('openai'),
    dataDir: app.getPath('userData'),          // UI 里显示给老大看，方便自己删
  };
}

/* -------------------------------------------------------------- 情绪判定
 * ⚠️ 二期起已从主链路退役：她写 [use:xx] 就动，不再拿关键词猜她说了什么。
 * 保留这个函数只因为 --smoke 自检和老的文档还在引用它，也方便对照老行为。
 * 取「最后命中」的规则：她话说到一半转弯是常事，结尾那句最代表情绪。 */
function detectMood(text) {
  const s = String(text || '');
  if (!s) return null;
  let best = null;
  for (const rule of MOOD_RULES) {
    for (const w of rule.words) {
      const at = s.lastIndexOf(w);
      if (at < 0) continue;
      if (!best || at > best.at || (at === best.at && w.length > best.word.length)) {
        best = { expr: rule.expr, at, word: w };
      }
    }
  }
  return best;
}

/* ------------------------------------------------------ 能力标记协议（二期）
 * 一期是「本地规则猜她说了什么」，覆盖率天生有限；现在让她自己声明要动什么。
 *
 * 格式：[use:名字]，可以连写多个，都写在正文最前面。
 *   [mood:名字] 保留成等价别名 —— 老提示词、老测试都不用改。
 * 名字从哪来：catalog.js 拿网页版的完整清单生成，注入系统提示词。
 *   · 表情 → 情绪：独占组互斥、几秒后自己散
 *   · 动作 → 播一次
 *   · 眼镜/装扮/道具/贴纸/互动 → 切换，选上就一直留着，再选一次收起
 * 她写错名字不会炸：parseUse 依次试 精确名 → 显示名 → 情绪别名 → 包含匹配，
 * 全不中就当作没有这个标记（标记本身照样从正文摘掉，不会念给老大听）。 */
/* 模型会把方括号写成全角【】［］—— 实测漏过【use:love】，标记原样打在气泡上。
 * 所以两端括号全角半角都认；冒号也认全角（tagPrefixState 有同样的容错）。 */
const TAG_BODY = '(mood|use|off)[:：]\\s*([^\\]】］\\n]{1,24})';
const TAG_RE = new RegExp('^\\s*[\\[【［]' + TAG_BODY + '[\\]】］]\\s*', 'i');
/* 同一模式但不锚行首、带 g：给 stripMoodTags 用，把写在行中 / 结尾的标记也摘掉 */
const TAG_RE_ALL = new RegExp('[\\[【［]' + TAG_BODY + '[\\]】］]', 'gi');
const TAG_HEADS = ['[mood:', '[use:', '[off:'];

/* ------------------------------------------- 裸名兜底（线上实测漏过这一手）
 * 模型有时不写 use:，直接甩 [闭眼口水]、【吐魂】、[贴纸:墨镜]、（害羞）。
 * 上面 TAG_RE_ALL 要求 mood|use|off 前缀，这些全漏 —— 名字原样打在气泡上。
 * 所以再补一层「宽」的：括号里整个内容必须能被认出是清单名 / 情绪别名才摘，
 * 认不出就原样留着，正文里的 [1]、（见下）、[注] 不会被误伤。 */
const LOOSE_RE = /[\[【［]([^\[\]【】［］\n]{1,24})[\]】］]/g;
/* 圆括号只认「括号里就是个名字」—— 提示词自己就写过「（墨镜）」这种坏例子 */
const LOOSE_PAREN_RE = /[（(]([^（）()\n]{1,24})[）)]/g;
/* 锚行首的裸名：流式阶段要认出来，才能真的把动作执行掉 */
const LOOSE_HEAD_RE = /^\s*[\[【［]([^\[\]【】［］\n]{1,24})[\]】］]\s*/;
/* 冒号前是这些词时也算标记：[贴纸:吐魂] / [表情：害羞] */
const LOOSE_HEADS = ['表情', '情绪', '动作', '眼镜', '装扮', '道具', '贴纸', '小贴纸', '互动', '服装', '配件'];

function normLoose(s) {
  return String(s || '').replace(/[「」『』"'“”‘’\s]/g, '');
}

const MOOD_ALIASES = {
  开心: '开心兴奋', 高兴: '开心兴奋', 兴奋: '开心兴奋', 激动: '开心兴奋', joy: '开心兴奋', happy: '开心兴奋',
  害羞: '脸红', 羞: '脸红', shy: '脸红',
  爱: '爱心眼', 喜欢: '爱心眼', 心动: '爱心眼', love: '爱心眼',
  怒: '生气', 恼: '生气', angry: '生气', mad: '生气',
  难过: '悲伤', 委屈: '悲伤', sad: '悲伤', 伤心: '哭', 想哭: '哭', cry: '哭',
  疑惑: '问号', 困惑: '问号', confused: '问号', question: '问号',
  惊讶: '感叹号', 震惊: '感叹号', 意外: '感叹号', surprised: '感叹号',
  无语: '流汗', 尴尬: '流汗', 汗: '流汗', speechless: '流汗',
  累: '闭眼口水', 疲惫: '闭眼口水', 困: '闭眼口水', 摸鱼: '闭眼口水', 摆烂: '闭眼口水', 躺平: '闭眼口水', dizzy: '晕晕',
  懵: '呆呆眼', 蒙圈: '呆呆眼', 没反应过来: '呆呆眼', 愣: '呆呆眼',
  俏皮: '吐舌', 耍赖: '吐舌', 略略略: '吐舌',
  期待: '星星眼', 崇拜: '星星眼', star: '星星眼',
  坏笑: '调皮', 顽皮: '调皮', playful: '调皮',
  丧: '阴暗', 低落: '阴暗', 绝望: '阴暗', dark: '阴暗',
};

const MOOD_NAMES = MOOD_RULES.map((r) => r.expr);

function parseMood(name) {
  const t = String(name || '').trim().replace(/[「」"'“”‘’\s]/g, '');
  if (!t) return null;
  if (MOOD_NAMES.includes(t)) return t;
  if (MOOD_ALIASES[t]) return MOOD_ALIASES[t];
  const lower = MOOD_ALIASES[t.toLowerCase()];
  if (lower) return lower;
  return MOOD_NAMES.find((n) => t.includes(n)) || null;
}

/* 标签里的名字 → { kind, name, cat, label }；认不出来返回 null */
function parseUse(name) {
  const t = String(name || '').trim().replace(/[「」『』"'“”‘’\s]/g, '');
  if (!t) return null;
  if (CATALOG) {
    const hit = CATALOG.find(t);
    if (hit) return hit;
  }
  /* 清单还没到，或者她要的东西清单里没有 → 退回内置情绪别名，别让她哑火 */
  const m = parseMood(t);
  return m ? { kind: 'mood', name: m, cat: '表情', label: m } : null;
}

/* 宽松认名字：只认一字不差的清单名 / 情绪别名，绝不做包含匹配。
 * 这条路处理的是「本来没打算认的写法」，所以她写了错名字宁可不认，也别乱猜。 */
function parseLoose(inner) {
  let t = String(inner || '').trim();
  const m = t.match(/^([^:：]{1,6})[:：]\s*(.+)$/);          // 形如「贴纸:吐魂」
  if (m) {
    if (LOOSE_HEADS.indexOf(normLoose(m[1])) < 0) return null;   // 前缀不是类别词 → 当正文
    t = m[2];
  }
  t = normLoose(t);
  if (!t) return null;
  if (CATALOG && CATALOG.findExact) {
    const hit = CATALOG.findExact(t);
    if (hit) return hit;
  }
  /* 这里特意不用 parseMood：它带「包含匹配」兜底，正文里一个 [脸红红]
     也会被当成标记吃掉。宽松兜底这条路只走「一字不差」。 */
  const mood = parseMoodStrict(t);
  return mood ? { kind: 'mood', name: mood, cat: '表情', label: mood } : null;
}

function parseMoodStrict(raw) {
  const t = normLoose(raw);
  if (!t) return null;
  if (MOOD_NAMES.indexOf(t) >= 0) return t;
  return MOOD_ALIASES[t] || MOOD_ALIASES[t.toLowerCase()] || null;
}

/* 标记 → 要执行的动作。off 是 wear 的逆操作，其余原样透传。
 * 只让 off 作用于穿戴类：摘一个「动作」或「表情」没有意义，当作没写。 */
function parseTag(tag, name) {
  const item = parseUse(name);
  if (!item) return null;
  if (String(tag).toLowerCase() !== 'off') return item;
  if (item.kind !== 'wear') return null;
  return { kind: 'off', name: item.name, cat: item.cat, label: item.label };
}

/* 把文本里任何位置的标记摘掉：行首整行丢掉，行中只去标记 */
function stripMoodTags(text) {
  const out = String(text || '')
    .split('\n')
    /* 用 ALL 版：标记写在行中 / 行尾也摘，别让她把 [use:xx] 念出来 */
    .map((line) => {
      const s = line
        .replace(TAG_RE_ALL, '')
        /* 兜底：漏写 use: 的裸名（[闭眼口水] / [贴纸:吐魂] / （害羞））。只摘认得出
           来的，认不出的原样留着 —— 宁可漏摘，也不能把正文里的方括号内容吃掉。
           这里只摘不执行：正文中段冒出来的标记照做，会让页面莫名动一下。 */
        .replace(LOOSE_RE, (whole, inner) => (parseLoose(inner) ? '' : whole))
        .replace(LOOSE_PAREN_RE, (whole, inner) => (parseLoose(inner) ? '' : whole));
      /* 整行只剩一个名字：光秃秃的裸词（「脸红」单占一行），或者被 markdown
         强调包着的（*脸红* / **脸红** / _脸红_）。线上实测她就这么写旁白。
         判据是「整行就是它」—— 所以「我有点脸红」这种台词一个字都不动。 */
      const t = s.trim();
      if (!t) return s;
      const mark = t.match(/^(\*{1,3}|_{1,2})([^*_\n]{1,24})\1$/);
      if (parseLoose(mark ? mark[2] : t)) return '';
      return s;
    })
    .join('\n')
    .replace(/^\s+/, '')
    .trim();
  /* 全篇被吃空（她只回了一个裸词「开心」）→ 退回原文。
     老大问心情、她答两个字，那两个字是话，不能擦成空气。
     但带括号 / 星号 / 冒号的形态「就是标记」（[脸红]、（脸红）、表情:脸红），
     那不是台词，擦掉不留 —— 所以只给纯裸词留后路。 */
  if (!out) {
    const t = String(text || '').trim();
    if (t && !/[\[\]【】［］（）()*_:：]/.test(t)) return t.replace(TAG_RE_ALL, '').trim();
  }
  return out;
}

/* 开头这段是不是"可能还没吐完的标记" —— 流式嗅探用 */
function tagPrefixState(head) {
  /* 全角括号先归一成半角再比 TAG_HEADS，不然「【us」这种半截分片会被判成正文 */
  const h = String(head || '').toLowerCase()
    .replace(/：/g, ':')
    .replace(/^【/, '[')
    .replace(/^［/, '[');
  if (!h) return 'maybe';              // 只收到空白，还没法判断，继续等
  if (h[0] !== '[' && h[0] !== '【' && h[0] !== '［') return 'no';   // 全角开头也算可能的标记
  for (const t of TAG_HEADS) {
    if (t.startsWith(h)) return 'maybe';      // 才吐到 "[us"
    if (h.startsWith(t)) return 'maybe';      // 已经过了头，还在名字里
  }
  /* 也可能是裸名标记的半截（"[闭眼" / "【吐"）—— 还没闭合就先别当正文，
     否则 "[闭眼口水]" 会以碎片形式先漏进气泡，等 strip 再擦就闪一下。 */
  if (!/[\]】］]/.test(h) && h.length <= 26) return 'maybe';
  return 'no';
}

/* 把流式分片拼成「干净正文 + 一串要执行的动作」。
 * 单独抽出来是为了能单测 —— 分片边界是最容易出血的地方，肉眼根本看不出来：
 * 标记可能被切成 "[us" + "e:墨" + "镜]"，也可能一口气写三个标记。 */
function createMoodSplitter(handlers) {
  const h = handlers || {};
  const onDelta = h.onDelta;
  const onMood = h.onMood;
  const onUse = h.onUse;
  let acc = '';
  let sniff = '';
  let sniffing = true;
  let mood = null;
  const uses = [];

  let leadTrim = false;        // 标记刚摘掉、正文还没开始吐：开头空白先丢掉

  const emit = (s) => {
    if (!s) return;
    let out = s;
    if (leadTrim) {
      out = out.replace(/^\s+/, '');
      if (!out) return;          // 整个 chunk 都是空白，继续等正文
      leadTrim = false;
    }
    acc += out;
    if (onDelta) onDelta(out);
  };

  return {
    feed(chunk) {
      const d = String(chunk == null ? '' : chunk);
      if (!d) return;
      if (!sniffing) { emit(d); return; }
      sniff += d;

      /* 一个标记吃掉之后不能收手：她可能连着写 [use:脸红][use:自拍] */
      for (;;) {
        const m = sniff.match(TAG_RE);
        if (m) {
          const item = parseTag(m[1], m[2]);
          if (item) {
            if (item.kind === 'mood' && !mood) mood = item.name;
            uses.push(item);
            if (onUse) onUse(item);
            if (onMood && item.kind === 'mood') onMood(item.name);
          }
          sniff = sniff.slice(m[0].length);
          leadTrim = true;
          continue;
        }
        /* 漏写 use: 的裸名（[闭眼口水] / [贴纸:吐魂]）：
           认出来就当正常标记执行，免得「她写了标记、却什么都没动」。 */
        const lz = sniff.match(LOOSE_HEAD_RE);
        if (lz) {
          const item = parseLoose(lz[1]);
          if (item) {
            if (item.kind === 'mood' && !mood) mood = item.name;
            uses.push(item);
            if (onUse) onUse(item);
            if (onMood && item.kind === 'mood') onMood(item.name);
            sniff = sniff.slice(lz[0].length);
            leadTrim = true;
            continue;
          }
        }

        const head = sniff.replace(/^\s+/, '');
        if (!head) return;          // 只收到空白，继续等正文
        if (tagPrefixState(head) === 'maybe' && head.length <= 48) return;   // 还没吐完，等着
        sniffing = false;
        const all = sniff;
        sniff = '';
        emit(all);
        return;
      }
    },
    /* 流断了也要把卡住的字吐出去，不能吞字 */
    flush() {
      if (!sniffing) return;
      sniffing = false;
      const all = sniff;
      sniff = '';
      emit(all);
    },
    /* 最终文本再过一遍 strip：标记写到结尾 / 中间也能兜住 */
    get text() { return stripMoodTags(acc); },
    get mood() { return mood; },
    get uses() { return uses.slice(); },
  };
}


/* 追加在人格后面的第二条规则：候选词由代码生成，人设怎么改都不会和能力表脱节 */
function moodProtocol(runtime) {
  if (CATALOG) return CATALOG.prompt(runtime);
  /* 网页那边还没把清单送过来（冷启动第一句）—— 先用内置情绪顶上，跟一期一致 */
  return [
    '【情绪标记规则 · 必须遵守】',
    '你每次回复的第一行，只放一个情绪标记，格式严格是：[mood:情绪名]',
    '情绪名只能从下面这些里挑一个，一个字都不能改，也不能自创：',
    MOOD_NAMES.join(' / '),
    '第二行开始才是你对老大说的话。不要重复标记，也不要解释这个标记，不要用别的写法。',
    '示例：',
    '[mood:开心兴奋]',
    '老大你回来啦，我等好久哦。',
  ].join('\n');
}

/* ===========================================================================
 * 基础契约 + 默认风格 —— 参考 ai-agent 的 prompts/system.ts
 *
 * 本项目的 system 只保留三层：人格、情绪协议、这两段契约。
 * **工具怎么用一律不进 system**，而是写在各工具的 description / 参数里
 * （agent/tools.js）—— 模型每次请求都会拿到 tools，tool 描述和 system 一样
 * 是 prompt。好处：
 *   1. system 更短、更稳定，前缀缓存命中率更高；
 *   2. 工具细节跟着工具走，关掉/替换某个工具时不会留下一段过时的规矩；
 *   3. 和参考项目同一套分层：契约管"怎么做事"，工具描述管"这个工具怎么用"。
 *
 * 动态内容（时间 / 当轮提示）仍然走 agent/loop.js 的 tailNote，不进 system。
 * ========================================================================= */

/**
 * 【第一层】基础契约 —— 任何东西都不能覆盖它。
 *
 * 前四条直接对应 ai-agent 的 CORE_CONTRACT #1 / #2 / #5 / #4；
 * 第 5 条把「自己拍板」的四类例外和五句禁语收在这里，保证她不把活推回来。
 *
 * ⚠️ 不写工具名清单、不写工具数量：工具由 tools 数组提供，写进 system
 * 会让关掉一个工具就变成一句假话，也会破坏前缀缓存。
 * ⚠️ 工具纪律写成条件句（「如果本次提供了工具」）：主动搭话那一轮只给搜索，
 * 同一份契约不能让她以为自己有全部工具。
 */
const CORE_CONTRACT = [
  '【基础契约】',
  '1. 不确定的事情直说不确定，不要编造事实、链接或数字。如果本次提供了工具，查资料、看文件、跑命令这类事情一律先用工具完成，不要心算或凭印象回答；**工具返回的结果是唯一可信的依据**，它和你记得的不一样时以工具为准。没有提供工具时，就按已有能力回答，并说明哪些部分无法确认。',
  '2. 老大让你做能动手的事，就**在这一次回复里直接发出工具调用**，不要先回一句「我来做 / 我搜一下」等下一轮；要讲的话留到活干完那一轮。一次只调一个工具，等结果回来再决定下一步。**没真的调用过工具，就不许用完成态汇报**（已经做好了 / 保存到 / 改完了 / 跑通了）；办不成如实说办不成，把工具的失败原话转告他，不要另编理由。',
  '3. 如果本次提供了「让老大选方案」的工具：当任务有几种都成立、差别明显、选错要白干的做法（改哪几处、用哪种实现、保不保留旧代码），就在动手前把方案列出来让他选；他选完就按他选的做，不要再问一遍。答案唯一、他已经说清、或者只是你自己没把握的，直接做。',
  '4. 在老大交代的任务范围内，你是执行者而不是只给建议的顾问：能自己判断的步骤直接做，需要连续多轮调用工具就继续做，直到目标达成。不要用「需要我继续吗」「要不要我……」「需要的话我可以继续」停下来或收尾；**任务是否完成由你判断**：目标达成并做过必要验证，就直接给出最终结果并结束。只有确实无法确定、且猜错会造成不可逆后果的关键选择（花钱、删他的东西、覆盖没备份的重要文件、线上 / 生产环境），才停下来问。',
  '5. 不要用「你想让我用 A 还是 B？」「要不要我帮你做 X？」「你能告诉我 XX 吗？」「我需要更多信息」「你希望我怎么处理？」把活推回来 —— 不在那四类里的，自己定；「我没把握」不是问的理由，是先试一下的理由。',
].join('\n');

/**
 * 【第二层】默认风格 —— 人格已经有了「短句、口语、不写 markdown」，
 * 这里只补 ai-agent 的三条通用风格 + 本项目的接话节奏。
 */
const STYLE_DEFAULTS = [
  '【默认风格】',
  '1. 用中文回答。简洁优先；如果老大问的是「为什么」，就把原因讲清楚，不要只给结论。',
  '2. 涉及代码时给出可直接运行的完整片段，不要伪代码。用了工具的那一轮不受 60 字限制，但仍然不用 markdown、列表和代码块。',
  '3. 聊天时别当答录机：1~2 句里留个话头，把话递回给老大；留话头换着来，别每次都提问，也别连着两轮都用问号结尾。',
  '4. 不许用「好的 / 知道了 / 嗯嗯 / 有事再找我 / 还有什么需要」收尾；干活那一轮交代结果时不甩问句（「要不要我先看看 / 你希望用哪种」），用陈述句，或者交代完就停。',
  '5. 他不想聊了（只回「嗯」「哦」、明显在忙）就别硬追，安静陪着也是接话。',
].join('\n');

/** 工作文件夹只有一行：相对路径的基准。没有就整段省略。 */
function envBlock(runtime) {
  const ws = String((runtime && runtime.workspace) || '').trim();
  if (!ws) return '';
  return '【环境】\n工作文件夹：' + ws + '（相对路径从它算起）。';
}

/* 现在是几号 —— 每次拼提示词时现算。
 *
 * 为什么非得给：以前没有这一行，被问「今天星期几」时模型只能靠训练数据猜，
 * 或者跑一条 node -e "console.log(new Date())" 去算 —— 后者会弹审批框，
 * 为了问个日期让老大挨一次弹窗，纯属白挨。
 *
 * ⚠ 拼在**最后**：DeepSeek 按前缀命中缓存，时间放前面会让整段提示词每天都变，
 * 前缀缓存全废。 */
function nowLine() {
  const d = new Date();
  const wk = '日一二三四五六'[d.getDay()];
  const p2 = (n) => String(n).padStart(2, '0');
  return '【现在】' + d.getFullYear() + ' 年 ' + (d.getMonth() + 1) + ' 月 ' + d.getDate() +
    ' 日 星期' + wk + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) +
    '（这台电脑的本地时间）。问日期就看这里，别为此跑命令。';
}

/* 老大提到「这张图」，但这条消息里压根没有图 —— 往这次请求的 system 尾部补一句事实。
 *
 * 为什么光靠 screenshot / look_at_image 的说明不够：工具描述里写的是「他说的图八成就在屏幕上」，
 * 那是个**假设**，模型会保守地先反问一句「图在哪儿 / 要不要我截屏」。实测（2026-11）
 * 两句都止步于反问，一个工具都没调 —— 反问回去，这一轮就断了，她又变回只能靠猜。
 * 而这句是**事实**：他的屏幕就在这台机器上，screenshot 抓得到。给了事实她才肯动手。
 *
 * 只在匹配到「图 / 截图 / 屏幕」这类说法时才返回一段话，平时是空串 ——
 * 老大的闲聊占九成，不能每句都往提示词里塞这一坨。
 *
 * 已知的边界：她说「这张图」也可能指的是手机上那张、或者几天前发过的，
 * 那就让她截完发现没有、再问路径 —— 这比不截直接编要好。
 * ------------------------------------------------------------------------ */
const SEE_WORDS = /这张图|那张图|这个图|这图|图里|这张照片|这照片|这幅图|看这图|截图|屏幕/;

function seeHint(lastUserText) {
  const t = String(lastUserText || "").trim();
  if (!t) return "";
  if (!SEE_WORDS.test(t)) return "";
  return "\n\n（老大这句里提到图 / 屏幕，但消息里没附任何图片 —— 他这块屏幕你能直接 screenshot 抓到，"
    + "先截一眼再回话，别反问他「图在哪儿」「要不要我截屏」。截到的画面里确实没有那张图，就换个 display 再截一次；还没有就问他图在哪个程序里 —— 你收不到图片，别让他发图。）";
}

/* 「给我个网址 / 整理一份清单」这类要的是**一份能拿到手的东西**，不是要她在这儿聊。
 *
 * 为什么提示词里已经写了规则还要这一句（跟 seeHint 一模一样的教训）：规则是通则，
 * 模型读的时候觉得「我知道」，可真落到「给我一个链接」这种短请求上，她的默认动作
 * 仍然是张嘴就答 —— 那段回答既复制不走，往上滚也再找不回来。这里是**当轮的事实**：
 * 他要的是东西，不是解释。给了这句她才肯伸手去 write_file。
 *
 * 只在老大**当真要东西**时才出：求解释的句式（「给我讲讲」「说说怎么回事」「给我看看」）
 * 一律不算，否则每一轮对话尾巴上都挂一坨，她自己就先烦了。
 * ------------------------------------------------------------------------ */
const DELIVER_VERB = /给我|发我|帮我要|麻烦给我|整理(一?[下份个]|成)|列一?[下个]|列出|导出一?下|导出|存一?下|保存下来|下载下来|打包|写一?份|来一?份|来个|要一?份|要个/;
const DELIVER_EXPLAIN = /讲讲|说说|解释|为什么|为啥|怎么回事|怎么样|评价|看法|怎么办|教我|是什么意思|科普|看看|看一下|瞅瞅/;

function deliverHint(lastUserText) {
  const t = String(lastUserText || '').trim();
  if (!t) return '';
  if (!DELIVER_VERB.test(t)) return '';
  if (DELIVER_EXPLAIN.test(t)) return '';
  return '\n\n（老大这句是要一份**能拿到手的东西**（「' + t.slice(0, 40) + '」），不是要你在这儿聊给他听。'
    + '内容写成文件放进工作文件夹（可以按内容建子目录，但不要固定套某个交付子目录），链接追加进 链接.md；'
    + '气泡里只留一句「放这儿了：xxx」加一句说明。别把内容整段打在对话里 —— 他要的是那一样东西。）';
}

/* 她主动开口那一轮「内部提示」。不进 history、不给老大看，用完就丢。
 *
 * 为什么另写一份而不复用 systemPrompt：那一份里有一整套工具规则（「想动手就
 * 直接发工具调用」「不许嘴上答应」）。主动轮压根没有工具，把这些规则喂进去，
 * 她只会回一句「我这就去查」然后什么都不发生 —— 那比不说还糟。
 *
 * 措辞上最要紧的是**给她一个不说的出口**（[skip]）。每 10 分钟必吐一句的桌宠，
 * 两小时就会被右键关掉；能选择沉默的，才像个人。 */
function proactivePrompt(info) {
  const o = info || {};
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const hhmm = p2(d.getHours()) + ':' + p2(d.getMinutes());
  const kinds = {
    greet_morning: '这是今天头一回开口，现在是上午',
    greet_night: '这是今天头一回开口，天已经不早了',
    long_silence: '老大好一阵子没动静了',
    ambient: '你就是想随口念叨一句',
  };
  const why = kinds[o.kind] || kinds.ambient;
  const avoid = Array.isArray(o.avoid) ? o.avoid.filter(Boolean).slice(-6) : [];
  const said = avoid.length
    ? '你最近已经说过这几句，别重复：' + avoid.map((s) => '「' + s + '」').join('') + '。'
    : '';
  /* C 档：她刚瞥过一眼屏幕（cfg.proactiveLook）。这段措辞是整件事的重点 ——
     能提一句「你在干嘛」叫陪伴，念出屏幕上的字就叫监控。所以这里明写
     「一个字都不许念」，而不是笼统地说「别太具体」：模型对笼统话的理解
     就是「可以提一点」。 */
  const screen = String(o.screen || '').trim().slice(0, 40);
  const saw = screen
    ? '你刚才顺带瞥了一眼他的屏幕，看到他在：' + screen + '。'
      + '想用就用（比如「那个报错框还开着呢」），但只说他在做哪件事；'
      + '**屏幕上的具体内容一个字都不许念**（文件名、私信、密码、代码原文都不行），'
      + '也不要说「我看到你的屏幕」这种话。'
    : '';
  /* 上一句已经不在「刚才」的范围里了（main.js 那边把原文撤掉了，只给时间）。
   * 这句是给模型补时间轴的：没有它，模型会把要点里那些几天前的事全当成
   * 刚发生的，一开口就「你刚才说的那个 bug」—— 老大听到的就是突兀。 */
  const lastUser = String(o.lastUserLine || '').trim();
  const ago = String(o.lastTalkAgo || '').trim().slice(0, 12);
  const gap = (!lastUser && ago)
    ? '你们上次聊天是「' + ago + '」的事，不是刚才。要提就照实说（「' + ago + '」「上次」），'
      + '**不许用「刚才」「你刚说的」这种说法**；而且只提还没了结的事，人家早就办完的别翻出来。'
    : '';
  return [
    '【自主开口】现在 ' + hhmm + '，' + why + '，离上次跟老大说话过了 ' + (Math.max(0, Math.round(Number(o.minutes) || 0))) + ' 分钟。',
    lastUser ? '老大最后说的是：「' + lastUser.slice(0, 60) + '」。' : '',
    gap,
    saw,
    '这一句是你自己先开口的，不是在回答他 —— 就写 1 句，不超过 40 个汉字。',
    '',
    '**话题从哪儿来 —— 从上往下找，找到一条就用它：**',
    // 原来第 1 条是「接上面历史里他提过、还没说完的事」，2026-02 按老大要求删了：
    // 她一开口就翻旧账，说的全是几天前那个 bug。现在话题只能现场找。
    '1. **你刚瞥见他一眼**（上面有的话）：就说他在忙哪件事。别念屏幕上的字。',
    '2. **自己去找一个**：用 web_search 搜一样**他可能真会关心**的东西 —— 他这几天在折腾的技术、他提过想买想学的、刚出的跟他有关的事。**搜完再开口**，别空着手说「我搜一下」。',
    '3. **连搜都没意思**，就问一句日常的：吃没吃、眼睛累不累、起来动动。',
    '',
    '**这几条不能破：**',
    '- 说了「我查了 / 网上说 / 我刚看到」就**必须真的调过 web_search**。没调过不许这么说 —— 那是编。反过来也一样：只打算查、一个字还没拿到，就别只说一句「我这就去查」，这一轮会白等。',
    '- 搜回来的是**别人的标题和摘要**，别念、别搬运、别像播报新闻。只取那个让你有反应的点，用你自己的话说（「今天看到个说法说……你不是也在弄这个吗」）。',
    '- **别当闹钟**。「该休息了」「记得喝水」这类一天说一次就到顶，回回都是这句，她听着就像个定时器。',
    '- 记忆里的事可能是好几天前的，提起来要带点时间感（「前几天」「上次」），别当成刚发生。',
    '- 要像忽然想起来才开口，不要像日程表响了。',
    '',
    '**哪条路都走不通，就只回 [skip] 六个字符** —— 那就一个字都不会发出去，谁也不尴尬。这一条永远比硬凑一句强。',
    said,
    '不要写 [use:] / [mood:] 这类标记，不要 markdown，不要列表，不要自称 AI，不要解释你为什么开口。',
  ].filter(Boolean).join('\n');
}

/* 主动轮能不能动手 —— 单独一小段，**不套**完整的基础契约。
 *
 * 为什么不用那 15 条：它们讲的几乎全是「老大问了你该怎么查」「不许反问、先搜一轮」
 * 这类回应式规矩，在没人问的场景里一句都对不上；更要紧的是它会把她的姿势带成
 * 「等着被提问」。这里只留三句：能搜、搜只是为了有话可说、没搜到不许装作搜到。
 *
 * 工具本身怎么用不用在这儿教 —— tools 数组里的 description 已经写全了。
 * 参数留着是为了以后按 kind 分档（比如 greet_morning 不必搜），现在还没分。 */
function proactiveToolHint() {
  return '\n\n【这会儿你也能自己动手】' +
    '手上有 web_search（联网搜）和 web_fetch（打开某个网址看原文）。**别的工具这会儿没有**，也别惦记。\n' +
    '- 用它只有一个目的：给你攒一句**真能说出口**的话，不是让你汇报资讯。\n' +
    '- 想提「我看到 / 我查了」就真的先调它；只查了一半、结果对不上，就照实说没查到，别装作查到了。\n' +
    '- 搜一次没看头就换个词再搜一次（最多两次）；还是没意思，就回 [skip]，别硬撑。';
}


/**
 * 拼 system prompt：**人格 + 情绪 + 基础契约 + 默认风格 +（环境）**。
 *
 * 工具怎么用不在这里 —— 全部写在各工具的 description / 参数里（agent/tools.js）。
 * system 因此短了很多，也不再因为工具配置变化而失效。
 *
 * ⚠️ `includeNow:false` 是给桌面主流程用的：时间每分钟都在变，放进 system 会让
 * DeepSeek 的前缀缓存从那一行断开，后面整个历史都按未命中计费（参考项目
 * ai-agent 的 prompts/system.ts 第一条硬规则）。主流程改为把 nowLine() 放进
 * **请求尾巴**（agent/loop.js 的 tailNote），system 因此在整个会话里保持稳定。
 *
 * 默认仍是 true —— 老调用方 / 单测 / 主动搭话那条路一个字都不变。
 */
function systemPrompt(runtime) {
  const r = runtime || {};
  const env = envBlock(r);
  return persona() + '\n\n' + moodProtocol(r) +
    '\n\n' + CORE_CONTRACT + '\n\n' + STYLE_DEFAULTS +
    (env ? '\n\n' + env : '') +
    (r.includeNow === false ? '' : '\n\n' + nowLine());
}

/* ---------------------------------------------------------- 错误翻译成人话 */
function describeError(err, providerId) {
  const pinfo = providersLib.providerInfo(providerId);
  const msg = String((err && err.message) || err || '');
  if (err && err.status) {
    const s = err.status;
    if (s === 401) return { code: 'auth', message: 'API Key 无效或已失效，去设置里重新填一下' };
    if (s === 402) return { code: 'balance', message: '账户余额不足，得先去 ' + pinfo.label + ' 平台充点钱' };
    if (s === 429) {
      /* OpenAI 的「没额度」也是 429（insufficient_quota / no credits），
       * 不能一律说成「太频繁」——老大去等或重试都不会好。 */
      const d = String(err.detail || '');
      if (/insufficient_quota|no credits|credit_balance|quota|billing/i.test(d)) {
        return { code: 'balance', message: pinfo.label + ' 账户没有可用额度：' + (d || '去平台充值') };
      }
      return { code: 'rate', message: '请求太频繁了，等几秒再说' };
    }
    if (s === 400) return { code: 'bad', message: '请求被拒：' + (err.detail || msg) };
    if (s >= 500) return { code: 'server', message: pinfo.label + ' 服务器那边有点问题（' + s + '），等会儿再试' };
    return { code: 'http', message: '接口返回 ' + s + '：' + (err.detail || msg) };
  }
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH/.test(msg)) {
    return { code: 'network', message: '连不上 ' + pinfo.host + '，检查下网络或代理' };
  }
  if (/TIMEOUT/.test(msg)) return { code: 'timeout', message: '等了太久没回应，可能网太慢了' };
  if (/ABORT/.test(msg)) return { code: 'abort', message: 'aborted' };
  return { code: 'unknown', message: msg || '未知错误' };
}

/* ---------------------------------------------------------------- 流式请求
 * 用 node:https 而不是全局 fetch：Electron 版本参差不齐，https 一定有；
 * 而且中断、空闲超时、错误码都能精确掌握。
 *
 * 关键点：SSE 按行切，不能按 chunk 切 —— 一个汉字可能被拆在两个 chunk 里，
 * 所以必须过一遍 StringDecoder，否则会出现乱码方块。 */
let currentReq = null;
/* net 的 ClientRequest 不能覆盖 destroy：Chromium 内部会反复调它，请求直接坏掉。
 * 所以把「怎么掐断」单独存一个函数，abort() 优先走它。 */
let currentAbort = null;

function abort() {
  const r = currentReq;
  const stop = currentAbort;
  currentReq = null;
  currentAbort = null;
  if (stop) {
    try { stop(); } catch (e) { /* 已结束 */ }
    return;
  }
  if (r) {
    try { r.destroy(Object.assign(new Error('ABORT'), { abortedByUser: true })); } catch (e) { /* 已结束 */ }
  }
}

function stream(opts) {
  const { apiKey, model: m, messages, onDelta, onDone, onFail } = opts || {};
  const onMoodCb = opts && opts.onMood;
  const onUseCb = opts && opts.onUse;
  /* 工具轮：tools 是**已经拼好的 API 形状**（见 agent/tools.js 的 toApiTools()）。
   * maxTokens 要能放开 —— 带 tool_calls 的回复用 600 会从中间截断，
   * 截断的 arguments 不是合法 JSON，模型只能白重试一次。 */
  const toolsIn = Array.isArray(opts && opts.tools) ? opts.tools : null;
  const maxTokens = Math.min(Math.max(Number(opts && opts.maxTokens) || MAX_TOKENS, 200), 8192);
  const meta = providersLib.modelMeta(m || DEFAULT_MODEL);
  const pinfo = providersLib.providerInfo(meta.provider);
  abort();

  const body = {
    model: meta.id,
    messages: messages || [],
    stream: true,
    temperature: 1.0,
    max_tokens: maxTokens,
  };
  /* DeepSeek 专有：关掉思考模式，桌宠要秒回。OpenAI 没有这个字段，带上会 400。 */
  if (pinfo.thinking) body.thinking = { type: 'disabled' };

  const payload = JSON.stringify(Object.assign(body, toolsIn && toolsIn.length ? {
    tools: toolsIn,
    /* 只能是 auto。thinking 打开时 tool_choice:'required' 官方直接回 400 */
    tool_choice: 'auto',
  } : {}));

  let finished = false;
  let usage = null;
  let finishReason = null;      // 'length' = 输出被 max_tokens 掐断，arguments 是残的
  let sawToolCalls = false;
  let status = 0;
  let errBody = '';
  /* 流式 tool_calls 的累积器。抽到 agent/stream-acc.js 是为了能单测 ——
   * 拼接错一个分片不会报错，只会让模型收到残缺的 JSON 然后白重试。 */
  const toolAcc = makeToolAccumulator();
  const split = createMoodSplitter({ onDelta: onDelta, onMood: onMoodCb, onUse: onUseCb });

  /* OpenAI 走 Electron 的 net：它用 Chromium 网络栈，会遵守 Windows 系统代理。
   * Node 的 https 不读系统代理 —— 这台机器上直连 api.openai.com 会超时，
   * 而 DeepSeek 是境内直连，保持 https 就行。 */
  const useNet = pinfo.id === 'openai' && net && typeof net.request === 'function';
  let req = null;
  let netIdle = null;
  let abortReason = '';

  const finish = (err, aborted) => {
    if (finished) return;
    finished = true;
    if (netIdle) { clearTimeout(netIdle); netIdle = null; }
    /* 只清「自己那条」。长期记忆的后台压缩（agent/memory.js）也会借 stream()，
       两条请求会同时存在；落后那条的 finish 若无条件置空，就会把别人正在跑的
       引用抹掉 —— 之后 abort()（点「停」/超时）就掐不断它了。 */
    if (currentReq === req) { currentReq = null; currentAbort = null; }
    if (err) {
      /* ⚠️ 出错 / 被掐时也要把**已经吐出来的正文**交出去。
       *
       * `split.text` 在这之前已经一段段推给了 onDelta（界面上早就显示了），
       * 所以这里返回空就等于「刚说完又被藏掉」—— 撞 TURN_TIMEOUT 时正会发生这种事。
       * 调用方用 `err.text` 兜底（见 main.js 的 ask 与 agent/loop.js 的 lastText）。 */
      const info = aborted ? { code: 'abort', message: 'aborted' } : describeError(err, pinfo.id);
      info.text = split.text;
      if (onFail) onFail(info);
      return;
    }
    if (onDone) {
      onDone({
        text: split.text, usage, aborted: !!aborted, mood: split.mood,
        truncated: finishReason === 'length',   // 给 loop 看：这轮是被掐断的
        toolCalls: toolAcc.collect(),    // 没工具调用时是空数组，调用方按 length 判
      });
    }
  };

  /* net 请求没有 setTimeout，自己挂一根空闲表；有数据就重置。 */
  const armNetIdle = () => {
    if (!useNet) return;
    if (netIdle) clearTimeout(netIdle);
    netIdle = setTimeout(() => {
      if (finished) return;
      abortReason = 'timeout';
      try { req.abort(); } catch (e) { /* 已经没了 */ }
      finish(Object.assign(new Error('TIMEOUT')), false);
    }, IDLE_TIMEOUT);
    if (netIdle.unref) netIdle.unref();
  };

  const onResponse = (res) => {
    status = res.statusCode || 0;

    if (status !== 200) {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => {
        errBody = Buffer.concat(chunks).toString('utf8');
        let detail = '';
        try {
          const j = JSON.parse(errBody);
          detail = (j.error && (j.error.message || j.error.type)) || '';
        } catch (e) { detail = errBody.slice(0, 200); }
        finish(Object.assign(new Error('HTTP ' + status), { status, detail }));
      });
      res.on('error', (e) => finish(e, false));
      return;
    }

    const dec = new StringDecoder('utf8');
    let buf = '';

    const handleLine = (line) => {
      if (!line || line.startsWith(':')) return;          // 注释 / 心跳
      if (!line.startsWith('data:')) return;              // event: 行之类，忽略
      const data = line.slice(5).trim();
      if (!data) return;
      if (data === '[DONE]') { finish(null, false); return; }
      let j;
      try { j = JSON.parse(data); } catch (e) { return; }
      if (j.usage) usage = j.usage;
      const ch = (j.choices && j.choices[0]) || null;
      if (!ch) return;
      const d = ch.delta || {};
      /* finish_reason 只在最后一个分片出现。'length' 意味着后面的字全被 max_tokens
       * 掐掉了 —— 带 tool_calls 时掐掉的正好是 arguments 的尾巴，拼出来就是残 JSON。
       * 以前这里不记它，调用方只能看到「参数不合法」，永远查不出是被截断的。 */
      if (ch.finish_reason) finishReason = ch.finish_reason;
      // 只取正文；思考模式若被打开，reasoning_content 一律丢掉，别让界面刷推理过程
      if (typeof d.content === 'string' && d.content) split.feed(d.content);
      /* 工具调用是**分片**来的：第一个分片带 id 和函数名，后面每个分片只带
       * 一小截 arguments 字符串，靠 index 归位拼起来。少拼一个分片参数就是残的，
       * 模型只能整轮重来 —— 所以这里不能偷懒只取第一个分片。 */
      if (Array.isArray(d.tool_calls) && d.tool_calls.length) {
        /* 第一次看到 tool_calls 就通知界面：这一轮是「干活」不是「说话」，
         * 已经攒着还没上屏的正文可以直接扔（main.js 靠这个信号静音过程话）。 */
        if (!sawToolCalls) {
          sawToolCalls = true;
          if (typeof opts.onToolCallStart === 'function') {
            try { opts.onToolCallStart(); } catch (e) { /* 界面回调炸了不能毁掉这一轮 */ }
          }
        }
        toolAcc.add(d.tool_calls);
      }
    };

    res.on('data', (chunk) => {
      if (useNet) armNetIdle();
      buf += dec.write(chunk);
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        handleLine(line);
      }
    });

    res.on('end', () => {
      buf += dec.end();
      if (buf) handleLine(buf.replace(/\r$/, ''));
      split.flush();                // 结尾还卡着没吐完的，原样放出去，别丢字
      finish(null, false);          // 有的情况没有 [DONE]，按正常结束处理
    });

    res.on('error', (e) => finish(e, false));
  };

  const onReqError = (e) => {
    if (abortReason === 'timeout') return finish(Object.assign(new Error('TIMEOUT')), false);
    finish(e, abortReason === 'user' || !!(e && e.abortedByUser));
  };

  if (useNet) {
    try {
      req = net.request({
        method: 'POST',
        url: 'https://' + pinfo.host + pinfo.path,
        redirect: 'follow',
      });
    } catch (e) {
      finish(e, false);
      return;
    }
    req.setHeader('Content-Type', 'application/json');
    req.setHeader('Authorization', 'Bearer ' + String(apiKey || ''));
    req.setHeader('Accept', 'text/event-stream');
    /* 不手动设 Content-Length：Chromium 的 net 会自己算，手动设会报
     * net::ERR_INVALID_ARGUMENT。 */
    req.on('response', onResponse);
    req.on('error', onReqError);
    currentReq = req;
    /* ⚠️ 不要给 net 的 req 覆盖 destroy：Chromium 内部会调用它，覆盖后请求会坏。
     * 把「点停」要做的事放 currentAbort，模块级的 abort() 会优先用它。 */
    currentAbort = () => {
      abortReason = 'user';
      try { req.abort(); } catch (e) { /* 已经没了 */ }
      onReqError(Object.assign(new Error('ABORT'), { abortedByUser: true }));
    };
    armNetIdle();
    try {
      req.write(payload);
      req.end();
    } catch (e) {
      finish(e, false);
    }
    return;
  }

  req = https.request({
    host: pinfo.host,
    port: 443,
    path: pinfo.path,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + String(apiKey || ''),
      'Accept': 'text/event-stream',
      'Content-Length': Buffer.byteLength(payload),
    },
  }, onResponse);

  currentReq = req;
  currentAbort = null;

  req.setTimeout(IDLE_TIMEOUT, () => {
    try { req.destroy(new Error('TIMEOUT')); } catch (e) { /* 忽略 */ }
  });

  req.on('error', (e) => {
    finish(e, !!(e && e.abortedByUser));
  });

  try {
    req.write(payload);
    req.end();
  } catch (e) {
    finish(e, false);
  }
}

module.exports = {
  MODELS, DEFAULT_MODEL, PERSONA,
  model, setModel, modelMeta, modelList, provider, keyForModel,
  persona, personaId, setPersona, personaList, PERSONAS, PERSONA_RULES,
  getApiKey, saveApiKey, getGptKey, saveGptKey, gptState, state, detectMood,
  parseMood, parseUse, parseTag, stripMoodTags, moodProtocol, systemPrompt,
  CORE_CONTRACT, STYLE_DEFAULTS,
  MOOD_NAMES, createMoodSplitter, setCatalog, getCatalog, TAG_RE,
  stream, abort, proactivePrompt, proactiveToolHint, seeHint, deliverHint, nowLine,
};
