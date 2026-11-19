'use strict';

/* 审批的「怎么问」和「怎么听懂回答」。
 *
 * ## 为什么要从原生弹窗改成聊天
 *
 * 原来她一动电脑就弹一个模态对话框（给 / 这一轮这类都行 / 不给）。
 * 老大的原话是：「现在审批不要弹那个审批框了，就直接问我，我回答他作为同意或怎么样」——
 * 弹窗要把视线和鼠标从她身上挪开，而聊天式审批就是他平时说话的那个输入条，
 * 打完回车就算点头。
 *
 * ## 为什么要单独抽一个模块
 *
 * 「给」「不行」「这类都行」这种话是**开放式输入**，不是按钮：
 *   · 中文里「不行」「不要」「不好」都藏着肯定词（行 / 要 / 好），
 *     一个 includes('行') 就能把「不行」判成放行 —— 那是把门直接敞开；
 *   · 判不出来的时候必须**不结案**（再问一次），绝不能默认放行。
 * 这套规则直接决定「她能不能动电脑」，所以纯函数化、单测兜住，
 * 和 action-line.js / bubble-gate.js 一个路子（不碰 electron、不碰时钟）。
 */

const { clean } = require('./action-line');

/* 气泡只有 300px 宽（见 main.js 的 BUBBLE_W），命令再长也显示不下。
   截断而不是拒绝：老大要知道的是「大概要跑什么」，完整命令在工具日志里。 */
const CMD_MAX = 140;

/* 删除类命令：气泡第一行别再说「交给 cmd 跑一条命令」——
 * 老大要一眼看出这一步是**删东西**，不是"跑个命令"。 */
const DEL_LIKE = new Set(['del', 'erase', 'rd', 'rmdir', 'rm']);

/* 「她为什么想跑这条」那句解释最多留多少字 —— 它只是辅助，不能抢正文。 */
const WHY_MAX = 34;

/* ---- 一类怎么归 ------------------------------------------------------------
 * 和 main.js 的 trustKeyOf 是两回事：那边归的是**命令**，
 * 这边归的是老大说的**话**。 */

/* 「这一轮这类都行」：最长的意图，必须最先判 —— 里面往往还带着「不问」的「不」。 */
const RE_TRUST = /这类|同类|都行|都不用问|不用问|以后别问|别再问/;

/* 否认。放在肯定前面判：中文的否定式几乎都含肯定词（不行 / 不好 / 不要 / 不准），
   先判肯定就等于把「不行」当成「行」。 */
const RE_NO = /不给|不行|不好|不要|不用|不准|不批|不许|不跑|不动|不作|拒绝|拒|否决|否|取消|算了|反对|别|勿|停|no|nope|^n$|^0$|^false$/;

/* 同意。故意允许「行，去吧」「给吧」这种带后缀的说法。 */
const RE_YES = /给|行|好|可以|同意|准|批|放行|放|跑|去吧|继续|对|没问题|嗯|成|中|ok|okay|yes|^y$|^1$|^true$/;

/**
 * 把一句话判成审批结论。
 *
 * @param {string} raw 老大原话
 * @returns {'yes'|'no'|'trust'|null} null = 没听懂，调用方应当**不结案**、再问一次
 */
function parseReply(raw) {
  /* 全角转半角只处理最常见的那几个，剩下的交给下面的正则 */
  const s = String(raw == null ? '' : raw)
    .trim()
    .toLowerCase()
    .replace(/[！!？?。，,、；;：:～~\s]+$/g, '')
    .trim();
  if (!s) return null;

  /* 「这类都行」优先：这句话里同时有「行」和「不问」，先被否认规则吃掉就错了 */
  if (RE_TRUST.test(s)) return 'trust';
  if (RE_NO.test(s)) return 'no';
  if (RE_YES.test(s)) return 'yes';
  return null;
}

/**
 * 拼出气泡里那句问话。
 *
 * @param {{program?:string,args?:string[],mode?:string,display?:string,why?:string}} req
 * @returns {string} 多行文本（气泡是 white-space: pre-wrap，换行直接生效）
 */
function askText(req) {
  const r = req || {};
  const isFile = r.mode === 'file';
  const line = isFile
    ? String(r.display || '')
    : [r.program].concat(Array.isArray(r.args) ? r.args : []).join(' ');

  /* 删除类的判定不能只看程序名：powershell 的 Remove-Item 也是删东西，
     但 program 那一栏写的是 powershell —— 只看名字，气泡就会说成"跑一条命令"，
     老大一眼看不出这一步是删。 */
  const prog = String(r.program || '').trim().toLowerCase();
  const isDel = DEL_LIKE.has(prog) || /删除|删掉|删东西/.test(String(r.why || ''));

  let head;
  if (isFile) head = '我想把已经存在的这个文件整份盖掉';
  else if (isDel) head = '我想删东西';
  else if (r.mode === 'shellwrap') head = '我想交给 cmd 跑一条命令';
  else head = '我想跑一条命令';

  const why = clean(r.why, WHY_MAX);
  const body = clean(line, CMD_MAX) || '（命令是空的）';

  return '先问你一声：' + head + (why ? ' —— ' + why : '') + '：\n'
    + body
    + '\n\n回「给」我就动手；「不给」我就不动；「这类都行」这一轮不再问这类。';
}

module.exports = { parseReply, askText, CMD_MAX, WHY_MAX };
