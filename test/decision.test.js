/* 【基础契约 + 默认风格】的单测：不联网、不起 Electron，直接把提示词拉出来看。
 *
 * 2026-11 精简：system 只留四层 —— **人格 + 情绪 + 基础契约 + 默认风格**（外加一行环境）。
 * 工具怎么用全部下沉到 agent/tools.js 的 description；system 因此从 ~5.2k 字降到 ~1.8k。
 *
 * 这组断言守的是「精简之后行为没丢」：
 *   A. 人格、情绪、契约都在；旧的长工具段 / 【自己拍板】/【怎么接话】已经不在 system 里
 *   B. 四类不可逆例外（花钱 / 删除 / 线上 / 猜错会造成不可逆后果）一条不少
 *   C. 五句典型反问仍然被点名禁止；「我没把握」不是问的理由
 *   D. 接话节奏还在（别当答录机 / 留话头 / 不许用客套话收尾 / 干活轮不甩问句）
 *   E. 工具细节确实搬到了 tool description 里（不是删了）
 *   F. 工作区只留一行【环境】；没设就整段省略
 *   G. 长度明显变短，基础契约本身没有被稀释
 *   H. 动态内容（时间）仍然可以移出 system（前缀缓存）
 *
 * 跑法：node test/decision.test.js
 */
'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP = path.join(os.tmpdir(), 'ds-decision-' + process.pid);
fs.mkdirSync(TMP, { recursive: true });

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
const tools = require('../agent/tools.js');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

const WS = 'D:/company/ai-agentDemo/dafeiyueWork';
const build = (id) => {
  dsai.setPersona(id);
  return dsai.systemPrompt({ active: false, workspace: WS });
};
const warm = build('warm');
const empty = dsai.systemPrompt({ active: false, workspace: '' });

/* --------------------------------- A. 四层结构在，旧的长段不在 */
{
  ok('以人格开头', warm.indexOf('你是「DS鲸鱼娘」') === 0, warm.slice(0, 30));
  ok('情绪标记规则还在', warm.indexOf('【情绪标记规则') >= 0);
  ok('基础契约在', warm.indexOf('【基础契约】') >= 0);
  ok('默认风格在', warm.indexOf('【默认风格】') >= 0);
  ok('旧的【自己拍板】段已经并进契约（不再单独出现）', warm.indexOf('【自己拍板') < 0);
  ok('旧的【怎么接话】段已经并进默认风格（不再单独出现）', warm.indexOf('【怎么接话') < 0);
  ok('旧的长工具段【动手能力】不再进 system', warm.indexOf('【动手能力') < 0);
  ok('旧的「先确认再动手」没有回来', warm.indexOf('先确认再动手') < 0);
  /* 每一套人格都要有契约和风格 */
  dsai.personaList().forEach((p) => {
    const t = build(p.id);
    ok(p.label + '：有基础契约', t.indexOf('【基础契约】') >= 0);
    ok(p.label + '：有默认风格', t.indexOf('【默认风格】') >= 0);
  });
}

/* --------------------------------- B. 四类不可逆例外一条都不能少 */
{
  ok('例外①：花钱', /花钱/.test(warm));
  ok('例外②：删他的东西 / 覆盖没备份的重要文件', /删他的东西/.test(warm) && /覆盖没备份的重要文件/.test(warm));
  ok('例外③：线上 / 生产环境', /线上 \/ 生产环境/.test(warm));
  ok('例外④：猜错会造成不可逆后果的关键选择', /猜错会造成不可逆后果/.test(warm));
  ok('明写「我没把握」不算理由', /我没把握/.test(warm) && /不是问的理由/.test(warm));
  ok('点了先试一下再说', /先试一下的理由/.test(warm));
}

/* --------------------------------- C. 五种典型反问仍然被点名禁止 */
{
  const forbids = [
    '你想让我用 A 还是 B',
    '要不要我帮你做 X',
    '你能告诉我 XX 吗',
    '我需要更多信息',
    '你希望我怎么处理',
  ];
  forbids.forEach((s) => ok('点名禁掉反问：' + s, warm.indexOf(s) >= 0));
  ok('不在四类里的自己定', /不在那四类里的，自己定/.test(warm));
}

/* --------------------------------- D. 接话节奏还在（人格情绪的一部分） */
{
  ok('别当答录机', /别当答录机/.test(warm));
  ok('留个话头，把话递回去', /留个话头/.test(warm));
  ok('别每次都提问 / 别连着两轮问号', /别每次都提问/.test(warm) && /问号结尾/.test(warm));
  ok('不许用客套话收尾', /不许用「好的/.test(warm));
  ok('干活轮不甩问句', /不甩问句/.test(warm) && /用陈述句/.test(warm));
  ok('他不想聊就别硬追', /别硬追/.test(warm));
}

/* --------------------------------- E. 工具细节确实搬进了 tool description */
{
  const desc = (name) => (tools.byName(name) || {}).description || '';
  ok('system 里不再出现工具名', !/(find_files|search_files|read_file|edit_file|write_file|run_command|screenshot|look_at_image|list_dir)/.test(warm), warm);
  ok('find_files 描述里教了「不确定文件叫什么」', /文件叫什么/.test(desc('find_files')));
  ok('search_files 描述里教了按正则搜', /正则/.test(desc('search_files')));
  ok('read_file 描述里教了 offset/limit', /offset/.test(desc('read_file')) && /limit/.test(desc('read_file')));
  ok('edit_file 描述里叫住她别整份重写', /不要用 write_file 把整个文件重写一遍/.test(desc('edit_file')));
  ok('write_file 描述里写了工作文件夹交付规则',
    /工作文件夹/.test(desc('write_file')) && /子目录/.test(desc('write_file')) &&
    !/她给的/.test(desc('write_file')));
  ok('run_command 描述里写了 cwd', /cwd/.test(desc('run_command')));
  ok('run_command 描述里写了删除也走它', /要删东西也用它/.test(desc('run_command')));
  ok('screenshot 描述里写了截完直接看', /截完直接看/.test(desc('screenshot')));
  ok('look_at_image 描述里写了只能要文件路径', /文件路径/.test(desc('look_at_image')));
}

/* --------------------------------- F. 工作区只留一行环境 */
{
  ok('有工作区：写明了路径', warm.indexOf(WS) >= 0, warm.slice(-300));
  ok('有工作区：有【环境】', warm.indexOf('【环境】') >= 0);
  ok('空工作区：没有【环境】', empty.indexOf('【环境】') < 0);
  ok('空工作区：没有路径', empty.indexOf(WS) < 0);
  ok('空工作区：契约照样在（它跟工作区无关）', empty.indexOf('【基础契约】') >= 0);
  ok('有工作区比没工作区长（只差环境那一行）', warm.length > empty.length, warm.length + ' vs ' + empty.length);
  ok('只差一行，不是差一大段', warm.length - empty.length < 120, String(warm.length - empty.length));
}

/* --------------------------------- G. 长度：明显变短，契约没被稀释 */
{
  ok('整份 system 在 4000 字以内（精简后应该 ~1.8k）', warm.length < 4000, warm.length + ' 字');
  const a = warm.indexOf('【基础契约】');
  const b = warm.indexOf('【默认风格】');
  const len = b - a;
  ok('基础契约在 400~1600 字之间（够约束，又不臃肿）', len > 400 && len < 1600, len + ' 字');
  ok('默认风格在 200~1000 字之间', (warm.length - b) > 200 && (warm.length - b) < 1000, (warm.length - b) + ' 字');
}

/* --------------------------- H. 动态内容移出 system（前缀缓存，参考 ai-agent） */
{
  /* 提示词正文里可能还有「【现在】」这个词的引用 —— 要查的是**真正的时间行**。 */
  const TIME_LINE = /【现在】\s*\d{4}\s*年/;
  dsai.setPersona('warm');   // 和 warm 用同一个人格，长度才可比
  const stable = dsai.systemPrompt({ active: false, workspace: WS, includeNow: false });
  ok('includeNow:false 时 system 里没有真正的时间行', !TIME_LINE.test(stable), stable.slice(-80));
  ok('默认仍然带时间行（老调用方 / 单测不变）', TIME_LINE.test(warm));
  ok('nowLine() 仍然给得出时间', TIME_LINE.test(dsai.nowLine()));
  ok('稳定的 system 比默认短（只少了时间那一行）', stable.length < warm.length, stable.length + ' vs ' + warm.length);
}

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
console.log('\n' + (total - bad) + '/' + total + ' 通过');
process.exit(bad ? 1 : 0);
