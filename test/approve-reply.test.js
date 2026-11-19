'use strict';

/* 聊天式审批（agent/approve-reply.js）的单测。
 *
 * 这里测的不是「话听起来像不像」，而是**会不会误放行**：
 * 老大的回答是自由文本，一旦「不行」被判成「行」，她就会直接动他的电脑。
 * 所以否定优先、判不出来返回 null（调用方不结案），是两个必须钉住的约定。
 *
 * 后半段是静态守卫：审批这条链路横跨 main.js 和三个页面，
 * 只测纯函数挡不住「有人把气泡弹回来」「有人把钉住删了」这类回归。 */

const fs = require('fs');
const path = require('path');

const { parseReply, askText } = require('../agent/approve-reply');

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

/* ---------------- 同意 ---------------- */
eq(parseReply('给'), 'yes', '给 → yes');
eq(parseReply('给吧'), 'yes', '给吧 → yes');
eq(parseReply('行'), 'yes', '行 → yes');
eq(parseReply('行，去吧'), 'yes', '行，去吧 → yes');
eq(parseReply('好'), 'yes', '好 → yes');
eq(parseReply('好的'), 'yes', '好的 → yes');
eq(parseReply('可以'), 'yes', '可以 → yes');
eq(parseReply('同意'), 'yes', '同意 → yes');
eq(parseReply('嗯'), 'yes', '嗯 → yes');
eq(parseReply('ok'), 'yes', 'ok → yes');
eq(parseReply('OK'), 'yes', 'OK（大写）→ yes');
eq(parseReply('yes'), 'yes', 'yes → yes');
eq(parseReply('y'), 'yes', 'y → yes');
eq(parseReply('1'), 'yes', '1 → yes');
eq(parseReply('跑吧'), 'yes', '跑吧 → yes');
eq(parseReply('给他'), 'yes', '给他 → yes');
eq(parseReply('没问题'), 'yes', '没问题 → yes');

/* ---------------- 拒绝：中文否定里藏着肯定词，这是最危险的一类 ------------- */
eq(parseReply('不给'), 'no', '不给 → no');
eq(parseReply('不行'), 'no', '不行 → no（不能被「行」骗过去）');
eq(parseReply('不好'), 'no', '不好 → no（不能被「好」骗过去）');
eq(parseReply('不要'), 'no', '不要 → no');
eq(parseReply('不准'), 'no', '不准 → no');
eq(parseReply('不批'), 'no', '不批 → no');
eq(parseReply('不用'), 'no', '不用 → no');
eq(parseReply('别跑'), 'no', '别跑 → no');
eq(parseReply('算了'), 'no', '算了 → no');
eq(parseReply('取消'), 'no', '取消 → no');
eq(parseReply('拒绝'), 'no', '拒绝 → no');
eq(parseReply('停'), 'no', '停 → no');
eq(parseReply('no'), 'no', 'no → no');
eq(parseReply('n'), 'no', 'n → no');
eq(parseReply('0'), 'no', '0 → no');

/* ---------------- 这一轮这类都行：比拒绝优先 ---------------- */
eq(parseReply('这类都行'), 'trust', '这类都行 → trust');
eq(parseReply('都行'), 'trust', '都行 → trust');
eq(parseReply('同类不用问'), 'trust', '同类不用问 → trust（「不用」不能被当成拒绝）');
eq(parseReply('以后别问这类'), 'trust', '以后别问这类 → trust（「别」不能被当成拒绝）');

/* ---------------- 没听懂：必须返回 null，不许猜 ---------------- */
eq(parseReply('等一下'), null, '等一下 → null');
eq(parseReply('这命令看着有点危险'), null, '模糊句子 → null');
eq(parseReply(''), null, '空串 → null');
eq(parseReply('   '), null, '纯空白 → null');
eq(parseReply(null), null, 'null → null');
eq(parseReply(undefined), null, 'undefined → null');
eq(parseReply(123), null, '数字 → null（别抛）');
eq(parseReply({}), null, '对象 → null（别抛）');

/* ---------------- 问句文案 ---------------- */
const t1 = askText({ program: 'npm', args: ['test'], mode: 'plain', why: '这个不是只读的' });
ok(t1.includes('npm test'), 'askText: 命令拼进问句', t1);
ok(t1.includes('这个不是只读的'), 'askText: 带上了理由');
ok(t1.includes('这类都行'), 'askText: 告诉老大怎么放行这一轮同类');
ok(t1.includes('\n'), 'askText: 有换行（气泡 pre-wrap 才排得好看）');

const t2 = askText({ program: 'write_file', args: ['a.md'], mode: 'file', display: 'a.md', why: '覆盖' });
ok(t2.includes('a.md'), 'askText: 覆盖文件走 display 字段', t2);
ok(t2.includes('盖掉'), 'askText: 覆盖文件的文案是「盖掉」，不是「跑命令」', t2);

const t3 = askText({ program: 'cmd', args: ['/c', 'dir'], mode: 'shellwrap', why: '' });
ok(t3.includes('cmd /c dir'), 'askText: shellwrap 拼出完整命令行', t3);

/* 删除：第一行必须一眼看出是"删东西"，不能含糊成"跑一条命令"。
 * 老大是在看到「权限被拦了」之后才来问的 —— 问话本身得说清这一步要干什么。 */
const t4 = askText({
  program: 'rd', args: ['/s', '/q', '旧项目'], mode: 'shellwrap',
  why: '连子目录一起删掉工作文件夹里的 旧项目（删了不能恢复）',
});
ok(t4.includes('删东西'), 'askText: 删除说的是「删东西」，不是「跑一条命令」', t4);
ok(!t4.includes('跑一条命令'), 'askText: 删除不提「跑命令」');
ok(t4.includes('旧项目'), 'askText: 删的是哪个文件夹写在问话里', t4);
ok(t4.includes('不能恢复'), 'askText: 删除要讲清不可恢复');

const long = askText({ program: 'node', args: ['-e', 'x'.repeat(500)], mode: 'plain', why: '' });
ok(long.length < 400, 'askText: 超长命令被截断（气泡不能被铺满）', '长度 ' + long.length);
ok(long.includes('…'), 'askText: 截断处带省略号');

/* 模型给的参数可能是脏的：换行 / 制表 / 双向覆写符 */
const dirty = askText({ program: 'node', args: ['-e', 'a\nb\tc\u202ed'], mode: 'plain', why: '因\n为' });
ok(!dirty.includes('\u202e'), 'askText: 双向覆写符被清掉');
ok(dirty.split('\n').length <= 4, 'askText: 参数里的换行不会把排版冲散', JSON.stringify(dirty));

eq(askText(null).includes('命令是空的'), true, 'askText: 没有 req 也不抛');

/* ================= 静态守卫：整条链路必须真的接上 =================
 * 这些字符串检查不是「测实现细节」，每一条都对应一次会真出事的回归：
 * 弹窗回来了 / 气泡不再钉住 / 输入条被收走 / 回答没被拦下来。 */

const ROOT = path.join(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const bubbleHtml = fs.readFileSync(path.join(ROOT, 'layer', 'bubble.html'), 'utf8');
const sayHtml = fs.readFileSync(path.join(ROOT, 'layer', 'say.html'), 'utf8');
const chatHtml = fs.readFileSync(path.join(ROOT, 'layer', 'chat.html'), 'utf8');

function between(text, start, end) {
  const i = text.indexOf(start);
  if (i < 0) return '';
  const j = text.indexOf(end, i + start.length);
  return j < 0 ? '' : text.slice(i, j);
}

/* ---- main.js：审批本身 ---- */
ok(mainSrc.includes("require('./agent/approve-reply')"), 'main.js 真的 require 了 approve-reply');

const askBody = between(mainSrc, 'function askApprove(', '\nfunction settleApprove(');
ok(askBody.length > 200, 'main.js 里能找到 askApprove 的函数体', '长度 ' + askBody.length);
ok(!askBody.includes('showMessageBox'), '审批不再弹原生对话框（老大要的是「直接问我」）');
ok(askBody.includes('bubbleAsk('), '审批会在头顶气泡里问');
ok(askBody.includes('sayOpen()'), '审批会把脚边输入条翻出来（不然没地方回话）');
ok(askBody.includes('APPROVE_WAIT_MS'), '审批有超时兜底（不设的话那一轮永远挂在 await 上）');

const settleBody = between(mainSrc, 'function settleApprove(', '\nfunction tryAnswerApprove(');
ok(settleBody.includes('p.timer'), '结案时会清掉超时计时器');
ok(settleBody.includes('bubbleAskEnd()'), '结案时会解除气泡钉住');
ok(settleBody.includes('p.resolve(!!yes)'), '结案时才 resolve（唯一出口）');

const tryBody = between(mainSrc, 'function tryAnswerApprove(', '\n/* 一次完整的对话');
ok(tryBody.includes('parseReply'), 'tryAnswerApprove 走的是 parseReply');
ok(tryBody.includes("return null"), '不是审批时返回 null，让这句话照常当聊天发出去');
ok(/unclear/.test(tryBody), '判不出来时回 unclear（不结案，再问一次）');

/* ---- main.js：气泡钉住 / 输入条不许被收走 ---- */
const hideBody = between(mainSrc, 'function bubbleHide()', '\nfunction repositionBubble');
ok(hideBody.includes('bubblePin > 0'), 'bubbleHide 在钉住期间不散');

const holdBody = between(mainSrc, 'function bubbleHold(', '\nfunction bubbleDone');
ok(holdBody.includes('bubblePin > 0'), 'bubbleHold 在钉住期间不收摊');

const sayHideBody = between(mainSrc, 'function sayHide()', '\nfunction sayToggle');
ok(sayHideBody.includes('pendingApprove'), '审批期间输入条不许被关掉（Esc 也不行）');

const blurBody = between(mainSrc, "sayWin.on('blur'", "sayWin.on('closed'");
ok(blurBody.includes('pendingApprove'), '审批期间点别处不会把输入条收走');

/* ---- main.js：三个入口都接住了 ---- */
ok(/say:submit[\s\S]{0,500}tryAnswerApprove/.test(mainSrc), 'say:submit 先看是不是审批回答');
ok(/chat:send[\s\S]{0,500}tryAnswerApprove/.test(mainSrc), 'chat:send 也认审批回答');
ok(/chat:abort[\s\S]{0,300}settleApprove/.test(mainSrc), '点停时把那一问按不给收掉');
ok(mainSrc.includes("if (pendingApprove) settleApprove(false, '');"), '轮末兜底：残留的审批会被收掉');

/* ---- 三个页面 ---- */
ok(bubbleHtml.includes("name === 'bubble:ask'"), '气泡页面处理 bubble:ask');
ok(bubbleHtml.includes('#bubble.ask'), '审批问句有单独样式（和正文/动作行分得开）');
ok(bubbleHtml.includes("bubble.classList.remove('ask')"), '正文或动作行来了会把审批样式清掉');

ok(sayHtml.includes('asking'), '输入条认得审批态');
ok(sayHtml.includes('s.ask'), '输入条从 say:state 里读 ask');
ok(sayHtml.includes('PLACE_ASK'), '审批时有专门的占位符文案（告诉老大怎么回）');
ok(/busy && !asking/.test(sayHtml), '审批时按钮是「发送」而不是「停下」');

ok(/if \(busy\) \{[\s\S]{0,400}dsChat\.send/.test(chatHtml), '对话窗在她忙时也会把话发过去（可能是审批回答）');

/* ---- preload 白名单：与页面处理的事件逐一比对 ----
 * ipcRenderer 对没人监听的 channel 是**完全静默**的：漏一个名字不报错、不警告，
 * 只表现成「页面写了处理逻辑却毫无反应」。bubble:act 就这样漏过一次（动作行显示不出来）。 */
const preloadSrc = fs.readFileSync(path.join(ROOT, 'bubble-preload.js'), 'utf8');
const handled = [...new Set([...bubbleHtml.matchAll(/name === '(bubble:[a-z]+)'/g)].map((m) => m[1]))];
const listed = new Set([...preloadSrc.matchAll(/'(bubble:[a-z]+)'/g)].map((m) => m[1]));
ok(handled.length >= 5, '气泡页面里找得到事件处理分支', handled.join(','));
const missing = handled.filter((n) => !listed.has(n));
ok(missing.length === 0, '页面处理的每个事件都进了 preload 白名单', missing.join(',') || '全都在');
ok(listed.has('bubble:ask'), 'preload 白名单里有 bubble:ask（审批问句）');
ok(listed.has('bubble:act'), 'preload 白名单里有 bubble:act（漏了动作行就不显示）');

console.log('\n' + pass + ' pass / ' + fail + ' fail');
process.exit(fail ? 1 : 0);
