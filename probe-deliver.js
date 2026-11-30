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

const WS = 'D:\\company\\ai-agentDemo\\deepseekLive2d';
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) console.log('  pass ' + name);
  else { console.log('  FAIL ' + name + (extra ? '  ' + extra : '')); fail++; }
};

console.log('\n=== 1. 提示词里那一段（有工作区）===');
const sp = dsai.systemPrompt({ active: true, workspace: WS });
const i = sp.indexOf('—— 东西放哪儿 ——');
ok('拼进了「东西放哪儿」这一组', i >= 0);
if (i >= 0) {
  const j = sp.indexOf('—— 做完怎么说 ——');
  console.log(sp.slice(i, j > i ? j : i + 1200).replace(/^/gm, '  ').trim());
  console.log('  …');
}
ok('提到了「她给的」目录', sp.indexOf('她给的') >= 0);
ok('提到了链接累积到 链接.md', sp.indexOf('链接.md') >= 0);
ok('把工作文件夹原样告诉她了', sp.indexOf(WS) >= 0);

console.log('\n=== 2. 没配工作区时一个字都不加（老提示词不变）===');
const sp2 = dsai.systemPrompt({ active: true, workspace: '' });
ok('空工作区 → 没有这一段', sp2.indexOf('东西放哪儿') < 0);
ok('空工作区 → 没有「她给的」', sp2.indexOf('她给的') < 0);
ok('有工作区比没工作区长', sp.length > sp2.length, sp.length + ' vs ' + sp2.length);

console.log('\n=== 3. toolProtocol 自己的编号没被打乱（新段落是分组标题，不占号）===');
/* 人格规则里也有 1. 2. …，各自独立编号 —— 只看【动手能力】到【怎么接话】之间那一段 */
const a = sp.indexOf('【动手能力');
const b = sp.indexOf('【怎么接话');
const seg = (a >= 0 && b > a) ? sp.slice(a, b) : sp;
const nums = (seg.match(/^\d+\. /gm) || []).map((s) => parseInt(s, 10));
const seq = nums.every((v, k) => v === k + 1);
ok('工具规则编号 1..' + nums.length + ' 连续', seq && nums.length > 0, JSON.stringify(nums));
ok('新增的 4 条在里面（比原来的 16 条多）', nums.length === 20, nums.length + ' 条');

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
ok('点了「她给的」目录', h.indexOf('她给的') >= 0);
ok('点了别整段打在对话里', h.indexOf('别把内容整段打在对话里') >= 0);
ok('没有超长', h.length < 400, h.length + ' 字');

console.log('\n=== 6. 长度 ===');
console.log('  有工作区：' + sp.length + ' 字');
console.log('  无工作区：' + sp2.length + ' 字');
console.log('  差额：' + (sp.length - sp2.length) + ' 字（新增段落的长度）');

console.log(fail ? '\nFAIL ' + fail + ' 项' : '\n=== 全通过 ===');
process.exit(fail ? 1 : 0);
