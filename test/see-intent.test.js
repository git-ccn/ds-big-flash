/* 「老大说『你看这张图』，可她手上压根没有这张图」的单测：不联网、不起 Electron、不花钱。
 *
 * 老大报的现象（2026-11）：他在浏览器里刷图，说「你看这张图你馋不馋」，
 * 她一句「馋了」就回来了 —— 没截屏、没看图，纯顺着话往下接。
 *
 * 2026-11 精简之后，这件事由两层守：
 *   A. 工具描述（agent/tools.js）：screenshot 要求「真拿到像素才说看到了什么」，
 *      look_at_image 写明「老大发不了图片，只能要文件路径」；
 *   B. seeHint()：老大提到图/屏幕时，把「这块屏幕你能直接截到」当成**事实**
 *      补在请求尾巴（tailNote），而不是留在 system 里当假设。
 *
 * 钉死四件事：
 *   A. 工具描述里有「真拿到像素才说话 / 截失败如实说 / 只能要路径」；
 *   B. 基础契约 + 默认风格共 10 条、两段各自从 1 连续；
 *   C. seeHint 只在该出的时候出（闲聊不该被塞这一坨）；
 *   D. 没把话说过头（还能撒娇、不是每句都先截图）。
 *
 * 跑法：node test/see-intent.test.js
 */
'use strict';
const os = require('os');
const path = require('path');

/* 每次跑用独立目录，绝不碰真的 chat.json（照 persona.test.js 的做法） */
const TMP = path.join(os.tmpdir(), 'ds-seeintent-' + process.pid);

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

const P = dsai.systemPrompt({ active: false, workspace: '' });
const tools = require('../agent/tools.js');
const SHOT = tools.byName('screenshot').description;
const LOOK = tools.byName('look_at_image').description;

/* ------------------------------------------------- A. 图片/屏幕的行为写在工具描述里
 *
 * 2026-11 精简：system 只留人格、情绪、基础契约、默认风格。
 * **工具怎么用全部下沉到 tools.js 的 description** —— 模型每次请求都能看到
 * tools，工具描述和 system 一样是 prompt。这里守的还是原来那几件事：
 * 真拿到像素才说看到了什么；截图失败如实说；老大发不了图片，只能要路径。
 */
{
  ok('screenshot 说明里写了「截完直接看」', /截完直接看/.test(SHOT), SHOT.slice(0, 80));
  ok('screenshot 说明里点了「别让他自己复制粘贴」', /别让他自己复制粘贴/.test(SHOT), SHOT.slice(0, 80));
  ok('screenshot 说明里要求真拿到像素才说话', /只有真的拿到了像素/.test(SHOT), SHOT.slice(0, 120));
  ok('screenshot 说明里截失败要如实说', /截失败/.test(SHOT) && /如实说/.test(SHOT), SHOT.slice(0, 120));
  ok('look_at_image 说明里写了「老大发不了图片」', /老大发不了图片/.test(LOOK), LOOK.slice(0, 120));
  ok('look_at_image 说明里只允许要文件路径', /文件路径/.test(LOOK), LOOK.slice(0, 120));
  ok('look_at_image 说明里写了图会发到 DeepSeek', /发到 DeepSeek/.test(LOOK), LOOK.slice(0, 120));
  ok('look_at_image 说明里认不出来就说认不出来', /认不出来就说认不出来/.test(LOOK), LOOK.slice(0, 120));
  ok('这些工具细节不再占 system 的篇幅', !/look_at_image|screenshot/.test(P), P.slice(-200));
}

/* ------------------------------------------------- B. 基础契约 / 默认风格没被砸 */
{
  const a = P.indexOf('【基础契约】');
  const b = P.indexOf('【环境】') >= 0 ? P.indexOf('【环境】') : P.indexOf('【现在】');
  const seg = a >= 0 && b > a ? P.slice(a, b) : P;
  const nums = (seg.match(/^\d+\. /gm) || []).map((s) => parseInt(s, 10));
  ok('基础契约 + 默认风格一共 10 条', nums.length === 10, nums.join(','));
  ok('两段各自从 1 连续',
    nums.slice(0, 5).join(',') === '1,2,3,4,5' && nums.slice(5).join(',') === '1,2,3,4,5',
    nums.join(','));
  /* 2026-02：原「问日期看【现在】那行」被合并进 nowLine 结尾，这里守兜底那句还在。 */
  ok('日期兜底仍在 nowLine 结尾（问日期就看这里）', /问日期就看这里/.test(P));
}

/* ------------------------------------------------- E. seeHint：该出才出 */
{
  const h = dsai.seeHint;
  ok('seeHint 是导出的函数', typeof h === 'function', typeof h);

  /* 该出的：这几种说法都指向「他屏幕上那张图」 */
  for (const t of ['你看这张图你馋不馋', '这个图里是什么', '这张图好看吗', '帮我截图看看', '你看这个屏幕']) {
    const r = h(t);
    ok('该出：' + t, typeof r === 'string' && r.length > 20, JSON.stringify(r));
  }

  /* 不该出的：闲聊占九成，不能每句都往提示词里塞这一坨 */
  for (const t of ['', '   ', '今天天气不错', '帮我把这个函数改成 async', null, undefined]) {
    ok('不该出：' + JSON.stringify(t), h(t) === '', JSON.stringify(h(t)));
  }

  /* 内容得说对：这是**事实**（他能截到），不是又一个「最好先看看」的建议 */
  const r = h('你看这张图你馋不馋');
  ok('说清了「这块屏幕你能直接截到」', /screenshot/.test(r) && /截/.test(r), r);
  ok('说了先截再回话、别反问', /先截/.test(r) && /别反问/.test(r), r);
  ok('留了「确实没有那张图」的退路', /没有那张图/.test(r), r);
  ok('以换行开头，能直接接在 system 后面', r.startsWith('\n'), JSON.stringify(r.slice(0, 10)));
  ok('同一句话两次调用结果一样', h('你看这张图') === h('你看这张图'));
}

/* ------------------------------------------------- F. 没把话说过头 */
{
  /* 她要还是能撒娇的 —— 只在**真看了**之后。不能改成「不许跟老大谈吃的」。 */
  ok('没有一刀切禁掉撒娇 / 情绪', !/不许(撒娇|打趣|开玩笑)/.test(P));
  ok('没要求每句都先截屏', !/每次.{0,6}都要?截图/.test(P));
  /* seeHint 是往 system 尾部加东西，不能把每句闲聊都变成「先截图」 */
  ok('闲聊不注入 seeHint', dsai.seeHint('今天有点累，早点睡') === '');
}

console.log('');
console.log((bad ? 'FAIL ' : 'pass ') + '共 ' + total + ' 项，失败 ' + bad + ' 项');
process.exit(bad ? 1 : 0);
