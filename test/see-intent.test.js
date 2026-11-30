/* 「老大说『你看这张图』，可她手上压根没有这张图」的单测：不联网、不起 Electron、不花钱。
 *
 * 老大报的现象（2026-11）：他在浏览器里刷图，说「你看这张图你馋不馋」，
 * 她一句「馋了」就回来了 —— 没截屏、没看图，纯顺着话往下接。
 *
 * 这不是偶发：模型这时候的注意力全在「他想让我撒个娇」，而不是
 * 「那张图我根本没看见」。所以提示词里必须**把落空这件事自己喊出来**，
 * 光写「要看图就 look_at_image」没用 —— 她不觉得自己「要看」，她觉得自己已经看了。
 *
 * 光有提示词还不够（实测：规则写了、她还是只肯反问「要不要我截屏」）。
 * 所以还有 seeHint()：把「他这块屏幕你能直接截到」当成**事实**补在这次请求的
 * system 尾部，而不是留在提示词里当假设。见 deepseek.js 那段注释。
 *
 * 钉死五件事：
 *   A. 指代落空时要先自问「这张图在我手上吗」，然后默认直接截、别反问
 *   B. 没看过就不许评价图（「我馋了」「挺好看的」这种）
 *   C. 「手上有没有」紧挨着截图那条；「不许评价」并进【绝对不能编】的通则（图和搜索同源）
 *   D. 条目编号仍然连续、总数仍然对得上（手改这段最容易把编号砸了；2026-02 分组后 21 -> 15）
 *   E. seeHint 只在该出的时候出（闲聊不该被塞这一坨）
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

/* 人格那段里也有一串 1~6 的编号（说话规矩），会跟工具条目串在一起。
   所以只从【动手能力】那段的开头往下切。 */
const SEG_START = P.indexOf('【动手能力');
ok('提示词里有【动手能力】那一段', SEG_START >= 0, String(SEG_START));
const SEG = SEG_START >= 0 ? P.slice(SEG_START) : P;

const items = SEG.split('\n')
  .filter((l) => /^\d+\. /.test(l))
  .map((l) => l.replace(/^(\d+)\. /, '$1\u0001'));
const nums = items.map((l) => parseInt(l.split('\u0001')[0], 10));
const texts = items.map((l) => l.split('\u0001')[1]);

/* ------------------------------------------------- A. 落空了要先自问 */
{
  const i = texts.findIndex((t) => t.includes('这张图在我手上吗'));
  ok('有「这张图在我手上吗」这一条', i >= 0, '提示词里找不到');
  const t = texts[i] || '';
  ok('点名了老大坐在电脑前那种场景', /刷网页|电脑前/.test(t), t.slice(0, 80));
  ok('第一件事定成 screenshot', /screenshot/.test(t) && /第一件事/.test(t), t.slice(0, 80));
  /* 这一条是实测出来的：光写「先截」她还是一句「要不要我截屏？」就把这一轮问掉了。 */
  ok('明写不许反问「要不要我截屏」', /别问「要不要我截屏」|别反问/.test(t), t.slice(0, 120));
  ok('也给了「看不到」这个出口', /我看不到你说的那张图/.test(t), t.slice(0, 80));
  /* 2026-11 改：原来这条断言的是「让他给路径 / 截图发我」—— 等于把 bug 锁进了测试。
     聊天窗压根没有发图入口，所以现在反过来断言：只许要路径，不许要图。 */
  ok('出口只要路径、不许要他发图', /路径/.test(t) && !/截图发我|发我一张图|发我张图/.test(t), t.slice(-70));
  ok('管的是「这张图」这一类的说法', /你看这张图/.test(t) && /你看这个/.test(t), t.slice(0, 80));
}

/* ------------------------------------------------- B. 没看过就不许评价 */
{
  const i = texts.findIndex((t) => t.includes('没真的看过那张图'));
  ok('有「没真的看过那张图，就不许评价它」这一条', i >= 0, '提示词里找不到');
  const t = texts[i] || '';
  ok('点名了老大报的那句「我馋了」', /我馋了/.test(t), t.slice(0, 80));
  ok('也堵了「看到了」这种假装', /看到了/.test(t), t.slice(0, 80));
  ok('堵了顺带描述图里内容', /描述图里有什么/.test(t), t.slice(0, 80));
}

/* ------------------------------------------------- C. 位置：紧挨着截图那条 */
{
  const shot = texts.findIndex((t) => t.includes('要看屏幕就 screenshot'));
  const self = texts.findIndex((t) => t.includes('这张图在我手上吗'));
  const never = texts.findIndex((t) => t.includes('没真的看过那张图'));
  ok('截图那条还在（没被挤掉）', shot >= 0, String(shot));
  ok('「手上有没有」排在截图那条后面一格', self === shot + 1, shot + ' -> ' + self);
  /* 2026-02 重组：这一条不再是「图片三连」里的第三格，而是并进了【绝对不能编】的
     通则（和「没搜过不许说搜过」一条）—— 原第 18 条自己就写着「是一回事」。
     改守更本质的东西：通则在，且两个场景都覆盖到了。 */
  const neverT = texts[never] || '';
  ok('「不许评价」并进了「没真的做过就不许说做过」的通则', /没真的做过/.test(neverT), neverT.slice(0, 60));
  ok('通则同时覆盖图（没真的看过那张图）和搜索（没真的调过 web_search）',
    /没真的看过那张图/.test(neverT) && /没真的调过 web_search/.test(neverT), neverT.slice(0, 120));
  /* 这两条必须落在【动手能力】那段里 —— 放到末尾去，模型按「人设」读，
     到对话后期就淡了，跟没写差不多。 */
  ok('落在【动手能力 · 什么时候该用工具】那段里面',
    SEG_START >= 0 && P.indexOf('这张图在我手上吗') > SEG_START, String(SEG_START));
}

/* ------------------------------------------------- D. 编号和总数没被砸 */
{
  ok('条目编号从 1 连续排到最后', nums.length > 0 && nums.every((n, i) => n === i + 1), nums.join(','));
  /* 这条计数是防条目被悄悄删掉的，改了提示词就该跟着改数字 —— 不是放宽条件。
     21 -> 19（2026-11 加搜索那条）-> 15（2026-02 按分组归位：合并了 6 组重复，
     删掉了 nowLine() 已经写了的日期条）。
     ⚠ 2026-11-24 校正：分组归位后实际一直是 16 条（原注释写的 15 与代码不符，
     这条断言因此一直是红的）。这里钉成实测值。
     ⚠ 2026-08 再校正：16 -> 17。新增的是「不知道文件叫什么先用 list_dir 看一眼、
     改已有文件用 edit_file 别整份重写」，配合本次新加的两件工具。
     这不是放宽条件 —— 总数继续钉死，删掉任何一条都得回来改这个数字。 */
  ok('条目总数是 17 条', nums.length === 17, '现在是 ' + nums.length + ' 条');
  ok('「图发到 DeepSeek 识别」那句仍在（没被顶掉）', /发到 DeepSeek 这边识别/.test(P));
  /* 2026-02：原第 15 条（「问日期看【现在】那行，别为这个跑命令」）删掉了 —— 它和
     nowLine() 结尾那句是同一句话。改守兜底那句还在：哪天 nowLine 被改了，这里要红。 */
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
