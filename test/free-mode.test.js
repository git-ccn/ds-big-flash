/* 审批两档的单测 —— 「正常」和「完全放开」。
 *
 * 为什么单独一个文件：这两档改的是**策略**，而且是一刀能改到"她想干什么就干什么"的
 * 那种策略。guard-bound.test.js 盯的是"正常档下哪些要问、哪些拒"；这里盯的是
 * 「按下完全放开之后，原来拒的那些**真的**放出去了」—— 而且要**两个口子一起通**：
 *   口子一：guard 那边的 blocked（连问都不问、直接拒）
 *   口子二：main.js 那边的 askApprove（问了但没人答）
 * 只通一个是最坏的结果：界面显示"已放开"，实际还堵着，老大找不到原因。
 *
 * main.js 没法在纯 node 下 require（它要 electron 的 app），所以口子二用
 * **读源码做结构断言** —— 能挡住的是"有人把短路挪到后面"或"忘了喂 guard"这类回归。
 *
 * 跑法：node test/free-mode.test.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const g = require('../agent/guard.js');
const tools = require('../agent/tools.js');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

const WS = os.homedir();
const c = (program, args, extra) => g.classify({ program, args }, Object.assign({ workspace: WS }, extra || {}));

/* 正常档下会被**直接拒**的那批。放开之后它们全都得变成 medium（=交出去跑）。 */
const WAS_BLOCKED = [
  ['format', ['d:'], '抹盘'],
  ['taskkill', ['/f', '/im', 'notepad.exe'], '杀进程'],
  ['cmd', ['/c', 'echo', 'hi'], '起别的 shell'],
  ['reg', ['add', 'HKCU\\x', '/v', 'y'], '写注册表'],
  ['rd', ['/s', '/q', 'D:\\'], '删整个盘'],
  ['rd', ['/s', '/q', os.homedir()], '删整个用户目录'],
  ['rd', ['/s', '/q', 'D:\\x\\*'], '通配符删除'],
];

/* 正常档下"要问一声"的（medium）。放开之后**语义不该变** —— 它们本来就不拦。 */
const WAS_MEDIUM = [
  ['npm', ['publish'], 'npm 发布（不在只读白名单里）'],
  ['node', ['-e', 'require("fs").writeFileSync("a","b")'], '内联代码里读写了文件'],
  ['powershell', ['-Command', 'Remove-Item -Recurse -Force D:\\company\\x'], 'powershell 递归删'],
  ['curl', ['http://example.com'], '下载器（2026-11 从硬拦降到问一次）'],
];

/* 正常档下免问的（low）。放开之后也不该被抬成 medium —— 否则状态条会突然开始刷。 */
const WAS_LOW = [
  ['dir', [], '列目录'],
  ['node', ['-e', 'console.log(1+1)'], '纯计算'],
];

/* ------------------------------------------------------------------ A. 正常档 */
{
  console.log('-- A. 正常档：该拒的拒，该问的问，该免的免');
  g.setFreeAll(false);
  ok('全局开关初始是关的', g.isFreeAll() === false, String(g.isFreeAll()));

  for (const [p, a, why] of WAS_BLOCKED) {
    const v = c(p, a);
    ok(p + ' 拒（' + why + '）', v.risk === 'blocked', v.risk + ' / ' + v.why);
    ok(p + ' 的 why 不带"放开模式"', !/放开模式/.test(v.why), v.why);
  }
  for (const [p, a, why] of WAS_MEDIUM) {
    const v = c(p, a);
    ok(p + ' 要问（' + why + '）', v.risk === 'medium', v.risk + ' / ' + v.why);
  }
  for (const [p, a, why] of WAS_LOW) {
    const v = c(p, a);
    ok(p + ' 免问（' + why + '）', v.risk === 'low', v.risk + ' / ' + v.why);
  }
}

/* ------------------------------------------------------------------ B. 放开档 */
{
  console.log('-- B. 完全放开：原来拒的全部交出去，其余语义不变');
  g.setFreeAll(true);
  ok('全局开关打开了', g.isFreeAll() === true);

  for (const [p, a, why] of WAS_BLOCKED) {
    const v = c(p, a);
    ok(p + ' 不再拒（' + why + '）', v.risk === 'medium', v.risk + ' / ' + v.why);
    /* why 还得留着：出事要能说清当时判的是什么，只是不再是死路 */
    ok(p + ' 的 why 标了"放开模式"', /（放开模式，照跑）$/.test(v.why), v.why);
    ok(p + ' 仍然带 mode', v.mode === 'direct' || v.mode === 'shellwrap', String(v.mode));
    if (p === 'rd') ok(p + ' 放开后走 shellwrap（cmd 内置命令没有 exe）', v.mode === 'shellwrap', String(v.mode));
  }

  for (const [p, a, why] of WAS_MEDIUM) {
    ok(p + ' 仍是 medium（' + why + '）', c(p, a).risk === 'medium', c(p, a).risk);
  }
  for (const [p, a, why] of WAS_LOW) {
    ok(p + ' 仍是 low（' + why + '）', c(p, a).risk === 'low', c(p, a).risk);
  }

  /* 空程序名这类"跑都跑不起来"的也放（交给 spawn 报错），但不能变成 low 混进免问 */
  ok('空程序名 → medium 而不是 low', c('', []).risk === 'medium', c('', []).risk);
  ok('脚本文件 → medium', c('C:\\x\\y.bat', []).risk === 'medium', c('C:\\x\\y.bat').risk);
  ok('shell 元字符 → medium', c('dir', ['a&b']).risk === 'medium', c('dir', ['a&b']).risk);
}

/* ------------------------------------------------- C. ctx.free 显式优先 */
{
  console.log('-- C. ctx.free 能单条覆盖全局（自检要能一条一条试）');
  g.setFreeAll(false);
  ok('全局关 + ctx.free=true → 放', c('format', ['d:'], { free: true }).risk === 'medium');
  g.setFreeAll(true);
  ok('全局开 + ctx.free=false → 拒', c('format', ['d:'], { free: false }).risk === 'blocked');
  g.setFreeAll(false);   // 收回来，进入下面全链路测试
}

/* --------------------------------------- D. 全链路：tools.call 真的跑起来 */
(async () => {
  console.log('-- D. 全链路：run_command 走完 guard → 审批 → exec');

  tools.setWorkspace(WS);
  const ran = [];
  /* 记一次有没有被问（main.js 在放开档下让 askApprove 直接 true，这里用同样的语义模拟） */
  const approve = (asked) => async (req) => { asked.push(req); return true; };

  /* D1. 正常档：cmd 被拒，一步都不跑 */
  {
    const asked = [];
    const r = await tools.call('run_command',
      JSON.stringify({ program: 'cmd', args: ['/c', 'echo', 'hi'] }),
      { approve: approve(asked) });
    ok('正常档：cmd 没跑', r.ok === false, JSON.stringify(r).slice(0, 120));
    ok('正常档：回话里说了"这条不行"', /这条不行/.test(r.text), r.text);
    ok('正常档：压根没问老大（直接拒，不是问了才拒）', asked.length === 0, String(asked.length));
  }

  /* D2. 放开档：同一条命令真的跑出 hi */
  {
    const asked = [];
    g.setFreeAll(true);
    const r = await tools.call('run_command',
      JSON.stringify({ program: 'cmd', args: ['/c', 'echo', 'hi'] }),
      { approve: approve(asked) });
    ok('放开档：cmd 跑起来了', r.ok === true, JSON.stringify(r).slice(0, 160));
    ok('放开档：输出里有 hi', /hi/.test(JSON.stringify(r)), JSON.stringify(r).slice(0, 160));
    ok('放开档：确实进了审批（medium 才交出去）', asked.length === 1, String(asked.length));
    ok('放开档：交给审批的 why 标了放开', /放开模式/.test(asked[0] && asked[0].why), asked[0] && asked[0].why);
    g.setFreeAll(false);
  }

  /* D3. 放开档下 low 的仍然不问（不然每次跑 dir 都要过一次审批回调） */
  {
    const asked = [];
    g.setFreeAll(true);
    const r = await tools.call('run_command',
      JSON.stringify({ program: 'node', args: ['-e', 'console.log(6*7)'] }),
      { approve: approve(asked) });
    ok('放开档：纯计算的 node 免问', asked.length === 0, String(asked.length));
    ok('放开档：它确实跑了', /42/.test(JSON.stringify(r)), JSON.stringify(r).slice(0, 120));
    g.setFreeAll(false);
  }

  /* ------------------------------------------------- E. main.js 那两口子 */
  console.log('-- E. main.js 的结构断言（它 require 不了，只能读源码）');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

  ok('默认档是 normal', /approveMode:\s*'normal'/.test(main));
  ok('有 approveIsOpen()', /function approveIsOpen\(\)/.test(main));

  /* 短路必须是 askApprove 的**第一句**：挪到 pendingApprove 之后就漏了"旧问话还挂着" */
  const fnBody = main.slice(main.indexOf('function askApprove(req) {'));
  const lines = fnBody.split('\n').slice(1).map((x) => x.trim());
  let li = 0;
  while (li < lines.length && (!lines[li] || /^(\/\*|\*|\/\/)/.test(lines[li]))) li++;
  const firstLine = lines[li] || '';
  ok('askApprove 第一句就是放开判断', /^if \(approveIsOpen\(\)\) return Promise\.resolve\(true\);/.test(firstLine), firstLine);

  ok('启动时把档位喂给了 guard', /agentGuard\.setFreeAll\(approveIsOpen\(\)\)/.test(main));
  ok('setApproveMode 里也喂了 guard', /setApproveMode[\s\S]{0,800}?agentGuard\.setFreeAll/.test(main));
  ok('切档会落盘', /saveCfg\(\{\s*approveMode:\s*m\s*\}\)/.test(main));
  ok('切档会清掉上一档的"这类都行"', /setApproveMode[\s\S]{0,900}?approveTrust\.clear\(\)/.test(main));
  ok('挂着的那一问会按新档结案', /setApproveMode[\s\S]{0,900}?settleApprove\(/.test(main));

  const menuHits = (main.match(/\n\s*approveMenuItem\(\),/g) || []).length;
  ok('右键和托盘两处菜单都挂上了', menuHits === 2, String(menuHits));


  /* ------------------------------------------------- F. 作用域 */
  /* 老大点菜单弹出的那个红框（ReferenceError: sayNote is not defined）就是这一节要拦的东西：
     局部函数名写进顶层函数，语法检查查得出来分号，查不出这个，只有点下去才知道。 */
  console.log('-- F. 作用域（顶层的活儿不许偷用别人家的局部变量）');

  /* 从 `function xxx(` 那行的 { 开始括号计数，取出整个函数体 */
  const bodyOf = (src, header) => {
    const at = src.indexOf(header);
    if (at < 0) return null;
    const i = src.indexOf('{', at);
    if (i < 0) return null;
    let depth = 0;
    for (let j = i; j < src.length; j++) {
      if (src[j] === '{') depth++;
      else if (src[j] === '}') { depth--; if (depth === 0) return src.slice(i, j + 1); }
    }
    return null;
  };

  const smBody = bodyOf(main, 'function setApproveMode(mode)');
  ok('拿得到 setApproveMode 的函数体', !!smBody);
  ok('★ setApproveMode 里没有 sayNote（它是 runAgentTurn 的局部函数）',
    !/sayNote\s*\(/.test(smBody || ''));
  ok('切档提示改走 saySend，且只发 note（别动 busy/ask）',
    /saySend\('say:state',\s*\{\s*note:/.test(smBody || ''));
  ok('切档提示的两种文案都在',
    /全放开了/.test(smBody || '') && /收回来了/.test(smBody || ''));

  /* 通用一条：main.js 里缩进 ≥2 格定义的 const 函数全是局部货，顶层函数体一个都不许点名 */
  const localFns = [...new Set(
    main.split('\n')
      .map((l) => (l.match(/^\s{2,}(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\(|function|async)/) || [])[1])
      .filter(Boolean)
  )];
  ok('扫到了局部函数（说明这条检查真的在跑）', localFns.length > 0, String(localFns.length));

  const topFns = [...main.matchAll(/^function\s+([A-Za-z_$][\w$]*)\s*\(/gm)].map((m) => m[1]);
  ok('扫到了顶层函数', topFns.length > 20, String(topFns.length));

  /* 只盯「罕见又够长」的局部名：s / pick / bye 这种到处飞的短名，硬判会把几十个正常函数
     全标红。真正会出事的是 sayNote 这种 —— 只在某一个函数里定义过一次，别处却点了它的名。 */
  const rareLocal = localFns.filter((n) => n.length >= 5 && (main.split(n).length - 1) <= 12);
  ok('罕见局部名扫到了（这条不是空转）', rareLocal.length > 0, String(rareLocal.length));

  const leaks = [];
  for (const name of topFns) {
    const b = bodyOf(main, 'function ' + name + '(');
    if (!b) continue;
    for (const loc of rareLocal) {
      if (loc === name) continue;
      /* 自己体内定义过的（memoryAsk 里的 finish 那种）不算偷用 */
      const declared = ['const ', 'let ', 'var ', 'function '].some((k) => b.includes(k + loc));
      if (!declared && b.includes(loc + '(')) leaks.push(name + ' -> ' + loc);
    }
  }
  ok('★ 没有顶层函数偷用别人的局部变量', leaks.length === 0, leaks.join(', '));
  console.log('');
  console.log(bad ? 'FAILED ' + bad + ' / ' + total : 'ALL PASS ' + total);
  process.exit(bad ? 1 : 0);
})();
