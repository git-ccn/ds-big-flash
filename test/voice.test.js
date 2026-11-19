'use strict';

/* 语音模块（voice.js）里**不联网**的那部分单测。
 *
 * 真正合成要走网络（而且是微软的非官方接口），不适合放进 npm test：
 * 断网、限流、接口改协议，任何一条都会让整套测试变红，可代码其实没问题。
 * 所以这里只钉两件事：
 *   1. clean() —— 送进语音引擎的那句话对不对，这直接决定她念出来像不像人话；
 *   2. normRate() —— 语速参数的写法容错。
 * 真·出声的验证见 README「说话」那一节的探针说明。
 */

const voice = require('../voice');

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('pass ' + name); }
  else {
    fail++;
    console.log('FAIL ' + name + (extra === undefined ? '' : '  -> ' + extra));
  }
}
function eq(actual, expect, name) {
  ok(actual === expect, name, '期望 ' + JSON.stringify(expect) + '，实际 ' + JSON.stringify(actual));
}

/* ---------------------------- clean：markdown 不能念出来 ---------------------------- */

eq(voice.clean('**重点**：这事`得`先做。'), '重点：这事得先做。', 'clean: 粗体和行内代码只留内容');
eq(voice.clean('这是_强调_和~~删除线~~'), '这是强调和删除线', 'clean: 单下划线斜体和删除线');
eq(voice.clean('调用 snake_case_name 这个'), '调用 snake_case_name 这个', 'clean: snake_case 不被下划线规则吃掉');
eq(voice.clean('看[这里](https://a.com/b)就行'), '看这里就行', 'clean: 链接只念文字');
eq(voice.clean('看 https://a.com/b 就行'), '看 就行', 'clean: 裸链接不念');
eq(voice.clean('![图](a.png)完了'), '完了', 'clean: 图片整个跳过');

eq(voice.clean('```js\nconsole.log(1)\n```好，说完了。'), '好，说完了。', 'clean: 代码块整段不念');
eq(voice.clean('```\n一大段\n```'), '', 'clean: 只有代码块 = 没话可说');

eq(voice.clean('# 标题\n正文'), '标题 正文', 'clean: 标题的 # 去掉');
eq(voice.clean('> 引用一句'), '引用一句', 'clean: 引用符号去掉');
eq(voice.clean('- 第一点\n- 第二点'), '第一点 第二点', 'clean: 列表符号去掉');
eq(voice.clean('1. 一\n2. 二'), '一 二', 'clean: 有序列表');
eq(voice.clean('| a | b |'), 'a b', 'clean: 表格竖线变空格');

/* ---------------------------- clean：什么都不该念的情况 ---------------------------- */

eq(voice.clean(''), '', 'clean: 空串');
eq(voice.clean(null), '', 'clean: null');
eq(voice.clean(undefined), '', 'clean: undefined');
eq(voice.clean('……'), '', 'clean: 只有省略号 = 不合成');
eq(voice.clean('！！？'), '', 'clean: 只有标点 = 不合成');
eq(voice.clean('```\ncode\n```\n\n  '), '', 'clean: 擦完是空白 = 不合成');

/* ---------------------------- clean：符号与长度 ---------------------------- */

eq(voice.clean('好开心🎉🎉'), '好开心', 'clean: emoji 去掉');
eq(voice.clean('点了→下一步'), '点了下一步', 'clean: 箭头去掉');
eq(voice.clean('  a\n\nb\tc  '), 'a b c', 'clean: 换行制表压成单个空格');
eq(voice.clean('英文 mixed 也行'), '英文 mixed 也行', 'clean: 中英混排原样保留');

eq(voice.clean('甲'.repeat(300)).length, 260, 'clean: 超长截到 260 字');
{
  const s = '甲'.repeat(250) + '。' + '乙'.repeat(50);
  eq(voice.clean(s).length, 251, 'clean: 超长时尽量切在句号上');
}

/* ---------------------------- normRate：语速写法容错 ---------------------------- */

eq(voice.normRate(undefined), '0%', 'normRate: 不传 = 正常');
eq(voice.normRate(''), '0%', 'normRate: 空串 = 正常');
eq(voice.normRate('+25%'), '+25%', 'normRate: 已经是百分比字符串');
eq(voice.normRate('-15%'), '-15%', 'normRate: 负的百分比字符串');
eq(voice.normRate('abc'), '0%', 'normRate: 乱写 = 正常');
eq(voice.normRate(1.2), '+20%', 'normRate: 倍数 1.2 = +20%');
eq(voice.normRate(0.85), '-15%', 'normRate: 倍数 0.85 = -15%');

/* ---------------------------- 空话不发请求 ---------------------------- */

(async () => {
  const a = await voice.speak('');
  eq(a, null, 'speak: 空串直接返回 null（不发请求）');
  const b = await voice.speak('……');
  eq(b, null, 'speak: 只有标点直接返回 null（不发请求）');

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
