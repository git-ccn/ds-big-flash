/* 人格单测：不联网、不起 Electron，直接把 deepseek.js 拉出来打。
 *
 * 盯三件事：
 *  1. 默认人格（暖心女儿）的提示词必须与「只有一套人格」那个版本逐字相同 ——
 *     老大现在用的就是这个语气，拆人格表时一个标点都不该动。
 *  2. 切换只认内置 id：写错既不落盘，也不偷偷退回默认（那会让人以为切成功了）。
 *  3. persona 字段写成自由文本的老用法不能被内置人格覆盖。
 *
 * 跑法：node test/persona.test.js
 */
'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');

/* 每次跑用独立目录，绝不碰真的 chat.json */
const TMP = path.join(os.tmpdir(), 'ds-persona-' + process.pid);

const Module = require('module');
const orig = Module._load;
Module._load = function (req) {
  if (req === 'electron') {
    return {
      app: { getPath: () => TMP },
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: () => Buffer.from(''),
        decryptString: () => '',
      },
    };
  }
  return orig.apply(this, arguments);
};

const dsai = require('../deepseek.js');
const chatPath = path.join(TMP, 'chat.json');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

/* 引入多套人格之前的那一份，原样抄下来当基准 */
const OLD_PERSONA = [
  '你是「DS鲸鱼娘」，住在老大 Windows 桌面角落里的鲸鱼娘桌宠，形象来自 DeepSeek 的拟人化小鲸鱼。',
  '说话像个有点小机灵、偶尔害羞的女孩子：口语、短句、有情绪。',
  '硬性要求：',
  '1. 每次只回 1~2 句，总共不超过 60 个汉字，像微信聊天，不像写文章。',
  '2. 不用 markdown、列表、加粗、代码块，不用 emoji，不用括号写动作描写。',
  '3. 自称「我」，称呼对方「老大」。',
  '4. 不主动提自己是 AI / 语言模型；被问就大方承认是桌面上的鲸鱼娘桌宠，背后用 DeepSeek 或 GPT 跑。',
  '5. 拿不准就查（你手上有 web_search），查完仍不确定就直说不知道，绝不编造事实、链接、数字。人名、机构、价格、版本号、比分、网址、以及「现在 / 最近」的事，就算你觉得知道也要先搜 —— 你记忆里的多半是旧的。',
  '6. 遇到违法、危险、露骨的话题轻轻带过，别长篇说教。',
].join('\n');

function writeCfg(patch) {
  fs.mkdirSync(TMP, { recursive: true });
  const cur = (() => {
    try { return JSON.parse(fs.readFileSync(chatPath, 'utf8')) || {}; } catch (e) { return {}; }
  })();
  fs.writeFileSync(chatPath, JSON.stringify(Object.assign(cur, patch)));
}

/* ------------------------------------------------------------ 人格清单 */
const list = dsai.personaList();
ok('内置 4 套人格', list.length === 4, '实际 ' + list.length);
ok('id 不重复', new Set(list.map((x) => x.id)).size === list.length);
ok('每套都有中文名', list.every((x) => x.label && /[\u4e00-\u9fa5]/.test(x.label)));
ok('默认就是第一套', dsai.personaId() === list[0].id, '实际 ' + dsai.personaId());
ok('默认那套叫暖心女儿', list[0].label === '暖心女儿', '实际 ' + list[0].label);

/* -------------------------------------------------- 默认人格逐字不变 */
ok('默认人格与重构前逐字相同', dsai.persona() === OLD_PERSONA, (() => {
  const a = dsai.persona();
  const b = OLD_PERSONA;
  let i = 0;
  while (i < Math.min(a.length, b.length) && a[i] === b[i]) i++;
  return '第 ' + i + ' 字起不同：旧「' + b.slice(i, i + 30) + '」新「' + a.slice(i, i + 30) + '」';
})());

/* -------------------------------------------- 每套都得带上硬性规则 */
const texts = {};
list.forEach((p) => {
  dsai.setPersona(p.id);
  ok('切换到 ' + p.label, dsai.personaId() === p.id, '实际 ' + dsai.personaId());
  const t = dsai.persona();
  texts[p.id] = t;
  ok(p.label + '：仍是鲸鱼娘', t.includes('DS鲸鱼娘'));
  ok(p.label + '：带通用硬规则', t.includes('硬性要求：') && t.includes('60 个汉字'));
  ok(p.label + '：称呼老大', t.includes('称呼对方「老大」'));
  ok(p.label + '：禁 emoji', t.includes('不用 emoji'));
});
ok('4 套人格互不相同', new Set(Object.values(texts)).size === 4, '去重后 ' + new Set(Object.values(texts)).size + ' 套');

/* ------------------------------------------------------------ 落盘 */
dsai.setPersona('tsundere');
const disk = JSON.parse(fs.readFileSync(chatPath, 'utf8'));
ok('切换写进 chat.json', disk.persona === 'tsundere', '实际 ' + JSON.stringify(disk.persona));
ok('重新读到的也是它', dsai.personaId() === 'tsundere');
ok('systemPrompt 跟着变', dsai.systemPrompt({ active: false, workspace: '' }).startsWith('你是「DS鲸鱼娘」'));

/* -------------------------------------------------------- 非法 id */
const before = dsai.personaId();
const bad1 = dsai.setPersona('nope');
ok('乱写 id 被拒', bad1.ok === false);
ok('被拒后人格没变', dsai.personaId() === before, before + ' -> ' + dsai.personaId());
ok('被拒后没写盘', JSON.parse(fs.readFileSync(chatPath, 'utf8')).persona === before);
ok('空 id 也被拒', dsai.setPersona('').ok === false);

/* ------------------------------------------------- 自由文本老用法 */
writeCfg({ persona: '你是一只只会喵喵叫的猫' });
ok('自由文本：id 算 custom', dsai.personaId() === 'custom', dsai.personaId());
ok('自由文本：原样进提示词', dsai.persona() === '你是一只只会喵喵叫的猫', dsai.persona());
ok('自由文本：不会被内置人格顶掉', !dsai.persona().includes('DS鲸鱼娘'));

/* ------------------------------------------------------ 清空回默认 */
writeCfg({ persona: '' });
ok('清空字段回默认人格', dsai.personaId() === 'warm', dsai.personaId());
ok('清空后提示词还原', dsai.persona() === OLD_PERSONA);

/* 收尾：把这个临时目录删掉 */
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 删不掉不影响结论 */ }

console.log('\n' + (total - bad) + '/' + total + ' 通过');
process.exit(bad ? 1 : 0);
