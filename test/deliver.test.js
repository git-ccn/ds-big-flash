/* 「她要给出去的东西该落在哪儿」的单测：不联网、不起 Electron、不花钱。
 *
 * 老大原话（2026-11）：「现在我让他把什么东西给我，比如我说给我一个网址链接，
 * 他直接在对话里显示出来，其实我是希望他写在他的工作区里面，我要告诉他写在
 * 工作区他才会写，优化一下」。
 *
 * 2026-11 精简之后，这条规则不在 system 里，而是写在 **write_file 的 description**
 * 里（工具描述也是 prompt，而且跟着工具走）。deliverHint() 仍然负责把
 * 「这一句是要一份能拿到手的东西」当成**当轮的事实**补在请求尾巴。
 * 真机验证在 test/deliver-live.js（花钱，不进 npm test）。
 *
 * 钉死六件事：
 *   A. write_file 说明里说清了落在工作文件夹、可建子目录、链接.md、append、气泡只说一句
 *   B. 例外也写清了：一句能说完的答案 / 闲聊 / 解释性回答不落盘
 *   C. system 只留一行【环境】，不再背交付细节
 *   D. 基础契约 + 默认风格的编号仍然连续、条数对得上（手改最容易砸编号）
 *   E. deliverHint 只在该出的时候出（闲聊、求解释的句式一律不出）
 *   F. 示例里不再钉死某个具体日期（真机照出来的：她会照抄那个日期）
 *
 * 跑法：node test/deliver.test.js
 */
'use strict';
const os = require('os');
const path = require('path');
const fs = require('fs');

/* 每次跑用独立目录，绝不碰真的 chat.json（照 see-intent.test.js 的做法） */
const TMP = path.join(os.tmpdir(), 'ds-deliver-' + process.pid);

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

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  → ' + extra : '')); }
};
const group = (t) => console.log('\n== ' + t);

const dsai = require('../deepseek.js');
const tools = require('../agent/tools.js');

const WS = 'D:\\company\\ai-agentDemo\\deepseekLive2d';
const SP = dsai.systemPrompt({ active: true, workspace: WS });
const SP_EMPTY = dsai.systemPrompt({ active: true, workspace: '' });
/* 2026-11 精简：交付规则不再进 system，而是写在 write_file 的 description 里 */
const WDESC = tools.byName('write_file').description;
/* 基础契约 + 默认风格那一整段（两段各自从 1 编号） */
const SEG = (() => {
  const a = SP.indexOf('【基础契约】');
  const b = SP.indexOf('【环境】');
  return (a >= 0 && b > a) ? SP.slice(a, b) : SP;
})();

/* ------------------------------------- A. 交付规则在 write_file 的 description 里 */
group('A. 交付规则落在哪个工具上');
{
  ok('说了落在工作文件夹（可建子目录，不固定套目录）',
    WDESC.indexOf('工作文件夹') >= 0 && WDESC.indexOf('子目录') >= 0 && WDESC.indexOf('她给的') < 0,
    WDESC.slice(0, 240));
  ok('说了链接累积到同一个 链接.md', WDESC.indexOf('链接.md') >= 0);
  ok('说了追加用 append:true', /append:true/.test(WDESC));
  ok('说了气泡里只留一句「放这儿了」', WDESC.indexOf('放这儿了') >= 0);
  ok('日期用消息末尾【现在】那行里的', /【现在】/.test(WDESC));
  ok('讲了为什么（废话 / 反而找不到）', /废话|反而找不到/.test(WDESC));
}

/* ----------------------------------------------------- B. 例外：这些不落盘 */
group('B. 例外写清了（别把每句回话都做成文件）');
{
  ok('一句能说完的答案不落盘', /一句能说完/.test(WDESC));
  ok('闲聊不落盘', /闲聊/.test(WDESC));
  ok('解释性回答不落盘', /解释性回答/.test(WDESC));
  ok('老大明说「就在这儿说」时听他的', WDESC.indexOf('就在这儿说') >= 0);
}

/* ------------------------------------- C. system 只留一行环境，不再背交付规则 */
group('C. system 只留环境，交付细节已下沉');
{
  ok('有工作区：路径在 system 里（【环境】）', SP.indexOf(WS) >= 0 && SP.indexOf('【环境】') >= 0);
  ok('system 里没有交付细节（它们在 write_file 里）', SP.indexOf('她给的') < 0);
  ok('空工作区：没有【环境】', SP_EMPTY.indexOf('【环境】') < 0);
  ok('空工作区：没有路径', SP_EMPTY.indexOf(WS) < 0);
  ok('有工作区只比空工作区长一行（<120 字）',
    SP.length > SP_EMPTY.length && SP.length - SP_EMPTY.length < 120,
    (SP.length - SP_EMPTY.length) + ' 字');
}

/* --------------------------------------------------- D. 契约 / 风格的编号没被砸 */
group('D. 基础契约 + 默认风格的编号仍然连续');
{
  const nums = (SEG.match(/^\d+\. /gm) || []).map((s) => parseInt(s, 10));
  ok('一共 10 条（契约 5 + 风格 5）', nums.length === 10, nums.join(','));
  ok('两段各自从 1 连续',
    nums.slice(0, 5).join(',') === '1,2,3,4,5' && nums.slice(5).join(',') === '1,2,3,4,5',
    nums.join(','));
  ok('契约和风格都在 system 里', SP.indexOf('【基础契约】') >= 0 && SP.indexOf('【默认风格】') >= 0);
}

/* ------------------------------------------------ E. deliverHint 该出才出 */
group('E. deliverHint：要东西才出，求解释不出');
{
  const YES = [
    '给我一个网址链接',
    '给我个 DeepSeek 官网地址',
    '帮我整理一下这几个链接',
    '帮我整理一份清单：买牛奶、交电费',   // 真机照出来的漏网说法，别再漏
    '列个清单',
    '列一下明天要干的事',
    '把刚才那些网址存一下',
    '导出成表格',
    '来一份配置说明',
  ];
  for (const t of YES) {
    const h = dsai.deliverHint(t);
    ok('「' + t + '」→ 出', !!h, '没出');
    if (h) ok('  └ 指向工作文件夹（不固定套目录）', h.indexOf('工作文件夹') >= 0 && h.indexOf('她给的') < 0, h.slice(0, 100));
  }

  const NO = [
    '今天有点累，早点睡',
    '给我讲讲这个东西的原理',
    '说说怎么回事',
    '给我看看这个报错',
    '为什么我的代码跑不起来',
    '哈哈',
    '',
    '   ',
  ];
  for (const t of NO) {
    ok('「' + (t || '(空)') + '」→ 不出', !dsai.deliverHint(t), dsai.deliverHint(t));
  }
}

/* ------------------------------------------------------ F. 不当话说死 */
group('F. hint 本身不出错');
{
  ok('不是 undefined', typeof dsai.deliverHint('给我个链接') === 'string');
  ok('吃 null 不炸', dsai.deliverHint(null) === '');
  ok('吃非字符串不炸', dsai.deliverHint(123) === '');
  const h = dsai.deliverHint('给我一个网址链接');
  ok('带上了老大原话', h.indexOf('给我一个网址链接') >= 0);
  ok('明说了别整段打在对话里', h.indexOf('别把内容整段打在对话里') >= 0);
  ok('不太长（每轮都拼，别把提示词撑爆）', h.length < 400, h.length + ' 字');
  ok('超长输入被截断', dsai.deliverHint('给我' + '链'.repeat(300)).length < 500);
}

/* --------------------------------- G. 示例里不许钉死具体日期（会被照抄） */
group('G. 交付规则里没有写死的示例日期');
{
  ok('write_file 说明里没有 yyyy-mm-dd 形式的死日期', !/\d{4}-\d{2}-\d{2}/.test(WDESC),
    (WDESC.match(/\d{4}-\d{2}-\d{2}/g) || []).join(','));
  ok('但说了日期照【现在】那行来', /【现在】/.test(WDESC) && /【现在】/.test(SP));
}

/* ------------------------------------------------------------- 收尾 */
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }

console.log('\n=== ' + (fail ? 'FAIL ' + fail + ' 项' : '全通过') + '：' + pass + ' 项过' + (fail ? '，' + fail + ' 项挂' : '') + ' ===');
process.exit(fail ? 1 : 0);
