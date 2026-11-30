/* 【自己拍板】那一段的单测：不联网、不起 Electron，直接把提示词拉出来看。
 *
 * 这一段是 2026-08 按老大原话加的 ——「不想着给我解决问题，总是把问题抛给我」。
 * 病根是三处措辞互相打架，所以这组断言盯的也正是那三处：
 *   ① butler 人设里的「先确认再动手」—— 不许回来；
 *   ② CHAT_RHYTHM 里「抛一个具体的小问题」—— 必须限定成只顾闲聊；
 *   ③ 示范里那句「你要不要先扫一眼再定」—— 不许回来。
 * 再加一条底线：四类例外（花钱 / 删除 / 线上 / 真歧义）必须一条不少。
 * 少了它们，她就不只是「敢拍板」，而是敢动钱和删东西了。
 *
 * ⚠ 为什么这几条要钉死而不是靠人眼：提示词是十几段拼起来的，
 * 谁改别处顺手删一行，表现是「她好像又开始问了」，一两周都未必有人发现。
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

/* ------------------------------------------------- A. 三处病根都不许回来 */
{
  ok('接话节奏里，「抛具体小问题」被限定成只顾闲聊', warm.indexOf('**只管闲聊**') >= 0);
  ok('干活那一轮明确不许用问句收尾', warm.indexOf('不许用问句收尾') >= 0);
  ok('干活轮那条点了「你要不要先看看」这类', warm.indexOf('你要不要先看看') >= 0);
  ok('示范里那句请示不见了', warm.indexOf('你要不要先扫一眼') < 0);
  ok('示范换成直接交代（而且承诺回滚）', warm.indexOf('看着不对我马上回滚') >= 0);
  /* 每一套人格都不许再有「先确认再动手」 */
  const list = dsai.personaList();
  list.forEach((p) => {
    const t = build(p.id);
    ok(p.label + '：没有「先确认再动手」', t.indexOf('先确认再动手') < 0);
    ok(p.label + '：有【自己拍板】那一段', t.indexOf('【自己拍板') >= 0);
  });
}

/* --------------------------------------------- B. 四类例外一条都不能少 */
{
  ok('例外①：花钱 / 账号密钥', /要花钱/.test(warm) && /账号或密钥/.test(warm));
  ok('例外②：删东西 / 覆盖没备份的', /要删他的东西/.test(warm) && /覆盖没有备份的重要文件/.test(warm));
  ok('例外③：线上 / 生产环境', /线上 \/ 生产环境/.test(warm));
  ok('例外④：真的两种意思（而不是没把握）', /两种完全不同的意思/.test(warm));
  ok('明写「我没把握」不算理由', /我没把握/.test(warm) && /不是问的理由/.test(warm));
  ok('点了先试一下再说', warm.indexOf('先试一下的理由') >= 0);
}

/* ------------------------------------- C. 五种典型反问被逐一点名禁止 */
{
  const forbids = [
    ['想让我用 A 还是 B', warm.indexOf('你想让我用 A 还是 B') >= 0],
    ['要不要我帮你做 X', warm.indexOf('要不要我帮你做 X') >= 0],
    ['你能告诉我 XX 吗', warm.indexOf('你能告诉我 XX 吗') >= 0],
    ['我需要更多信息', warm.indexOf('我需要更多信息') >= 0],
    ['你希望我怎么处理', warm.indexOf('你希望我怎么处理') >= 0],
  ];
  forbids.forEach(([n, hit]) => ok('点名禁掉反问：' + n, hit));
  ok('每种反问都配了「那该怎么做」', /自己挑更合适的那个/.test(warm) && /先自己查/.test(warm) && /先按最合理的假设动手试一轮/.test(warm));
}

/* ------------------------------------------- D. 位置与顺序（前缀缓存 + 语义） */
{
  const iDecide = warm.indexOf('【自己拍板');
  const iRhythm = warm.indexOf('【怎么接话');
  /* lastIndexOf：正文里有一句「日期照提示词末尾【现在】那行里的来」，
     indexOf 先撞上的是那句引用，不是末尾真正那一行。 */
  const iNow = warm.lastIndexOf('【现在】');
  ok('【自己拍板】在【怎么接话】之前', iDecide >= 0 && iRhythm > iDecide);
  ok('两者都在【现在】之前（时间每次现算，放最后才不砸前缀缓存）', iNow > iRhythm, iDecide + ',' + iRhythm + ',' + iNow);
  ok('提示词还是以人格开头（没被新段挤到最前）', warm.indexOf('你是「DS鲸鱼娘」') === 0);
  ok('末尾仍然是【现在】（nowLine 最后一格）', /【现在】[\s\S]*问日期就看这里/.test(warm.slice(-120)), warm.slice(-80));
}

/* --------------------------------- E. 新工具在她的视野里（两处都要提到） */
{
  ok('工具清单里说了列目录', warm.indexOf('**列目录**') >= 0);
  ok('工具清单里说了精确改一处', warm.indexOf('精确改文件里的一处') >= 0);
  ok('规则里叫她先 list_dir 再动手（别猜路径）', warm.indexOf('先用 list_dir 看一眼') >= 0);
  ok('规则里叫她用 edit_file 别整份重写', warm.indexOf('edit_file 精确改那一处') >= 0);
  ok('写明 list_dir 的用途是「不知道叫什么」', /不知道文件叫什么/.test(warm));
}

/* --------------------------- F. 没设工作区时：该省的省、该留的留 */
{
  const empty = dsai.systemPrompt({ active: false, workspace: '' });
  ok('空工作区：交付那一段整段省略', empty.indexOf('== 东西放哪儿') < 0);
  ok('空工作区：【自己拍板】照样在（它跟工作区无关）', empty.indexOf('【自己拍板') >= 0);
  ok('空工作区：比有工作区短（没有路径和交付段）', empty.length < warm.length, empty.length + ' vs ' + warm.length);
}

/* ------------------------------------------------ G. 长度没失控 */
{
  ok('整份提示词在 7000 字以内（别一路膨胀下去）', warm.length < 7000, warm.length + ' 字');
  ok('【自己拍板】那段在 200~700 字之间（太短没约束力，太长稀释别处）', (() => {
    const a = warm.indexOf('【自己拍板');
    const b = warm.indexOf('【怎么接话');
    const len = b - a;
    return len > 200 && len < 700;
  })(), String(warm.indexOf('【怎么接话') - warm.indexOf('【自己拍板')));
}

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
console.log('\n' + (total - bad) + '/' + total + ' 通过');
process.exit(bad ? 1 : 0);
