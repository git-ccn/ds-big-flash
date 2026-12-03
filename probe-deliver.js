/* 探针：看她这一轮真正拿到的提示词长什么样，以及 deliverHint 到底在哪些句子上出。
 * 用法：node probe-deliver.js
 * 不是单测（那些在 test/deliver.test.js），这个是给人眼看措辞的。 */
'use strict';
const os = require('os');
const path = require('path');

/* deepseek.js 顶层要 electron 的 app.getPath（存 chat.json 用）。
 * 照 test/see-intent.test.js 的做法挡掉，绝不碰真的 chat.json。 */
const TMP = path.join(os.tmpdir(), 'ds-deliver-probe-' + process.pid);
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

const dsai = require('./deepseek.js');
const tools = require('./agent/tools.js');

const WS = 'D:\\company\\ai-agentDemo\\deepseekLive2d';
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) console.log('  pass ' + name);
  else { console.log('  FAIL ' + name + (extra ? '  ' + extra : '')); fail++; }
};

console.log('\n=== 1. system 结构（有工作区）===');
const sp = dsai.systemPrompt({ active: true, workspace: WS });
/* 2026-11 精简：system 只留人格、情绪、基础契约、默认风格、环境一行 */
console.log(sp.split('\n').filter((l) => /^【/.test(l)).map((l) => '  ' + l.slice(0, 40)).join('\n'));
ok('有基础契约', sp.indexOf('【基础契约】') >= 0);
ok('有默认风格', sp.indexOf('【默认风格】') >= 0);
ok('有【环境】一行', sp.indexOf('【环境】') >= 0);
ok('把工作文件夹原样告诉她了', sp.indexOf(WS) >= 0);
ok('system 不再背交付细节', sp.indexOf('她给的') < 0);
const WDESC = tools.byName('write_file').description;
ok('交付规则在 write_file 说明里：工作文件夹 / 可建子目录',
  WDESC.indexOf('工作文件夹') >= 0 && WDESC.indexOf('子目录') >= 0 && WDESC.indexOf('她给的') < 0);
ok('交付规则在 write_file 说明里：链接.md', WDESC.indexOf('链接.md') >= 0);
ok('交付规则在 write_file 说明里：append:true', /append:true/.test(WDESC));
console.log('  --- write_file 说明（节选）---');
console.log('  ' + WDESC.slice(0, 360).replace(/\n/g, '\n  ') + '…');

console.log('\n=== 2. 没配工作区时环境整段省略 ===');
const sp2 = dsai.systemPrompt({ active: true, workspace: '' });
ok('空工作区 → 没有【环境】', sp2.indexOf('【环境】') < 0);
ok('空工作区 → 没有「她给的」', sp2.indexOf('她给的') < 0);
ok('空工作区 → 没有路径', sp2.indexOf(WS) < 0);
ok('有工作区只比空工作区长一行', sp.length > sp2.length && sp.length - sp2.length < 120, (sp.length - sp2.length) + ' 字');

console.log('\n=== 3. 基础契约 + 默认风格编号 ===');
const a = sp.indexOf('【基础契约】');
const b = sp.indexOf('【环境】');
const seg = (a >= 0 && b > a) ? sp.slice(a, b) : sp;
const nums = (seg.match(/^\d+\. /gm) || []).map((s) => parseInt(s, 10));
ok('一共 10 条（契约 5 + 风格 5）', nums.length === 10, JSON.stringify(nums));
ok('两段各自从 1 连续',
  nums.slice(0, 5).join(',') === '1,2,3,4,5' && nums.slice(5).join(',') === '1,2,3,4,5',
  JSON.stringify(nums));

console.log('\n=== 4. deliverHint：该出才出 ===');
const cases = [
  ['给我一个网址链接', true],
  ['给我个 DeepSeek 官网地址', true],
  ['帮我整理一下这几个链接', true],
  ['列个清单给我', true],
  ['把刚才那些网址存一下', true],
  ['导出成表格', true],
  ['今天有点累，早点睡', false],
  ['给我讲讲这个东西的原理', false],
  ['说说怎么回事', false],
  ['给我看看这个报错', false],
  ['为什么我的代码跑不起来', false],
  ['哈哈', false],
  ['', false],
];
for (const [t, want] of cases) {
  const h = dsai.deliverHint(t);
  const got = !!h;
  ok('「' + (t || '(空)') + '」→ ' + (want ? '出' : '不出'), got === want, got ? '却出了：' + h.slice(0, 80) : '却不出');
}

console.log('\n=== 5. 出的时候说了什么 ===');
const h = dsai.deliverHint('给我一个网址链接');
console.log('  ' + JSON.stringify(h));
ok('带上了老大原话片段', h.indexOf('给我一个网址链接') >= 0);
ok('点了工作文件夹（不固定套目录）', h.indexOf('工作文件夹') >= 0 && h.indexOf('她给的') < 0);
ok('点了别整段打在对话里', h.indexOf('别把内容整段打在对话里') >= 0);
ok('没有超长', h.length < 400, h.length + ' 字');

console.log('\n=== 6. 长度 ===');
console.log('  有工作区：' + sp.length + ' 字');
console.log('  无工作区：' + sp2.length + ' 字');
console.log('  差额：' + (sp.length - sp2.length) + ' 字（新增段落的长度）');

console.log(fail ? '\nFAIL ' + fail + ' 项' : '\n=== 全通过 ===');
process.exit(fail ? 1 : 0);
