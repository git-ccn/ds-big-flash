/* 端到端：真的删掉一个文件夹。
 *
 * 单测只能证明「判成了 medium」，证明不了「cmd 那层真删得掉」——
 * 而老大遇到的正是"以为能删、其实没删"。
 * 这里在系统临时目录里搭目录，走完整的 run_command 链路：
 *   classify → approve 回调 → exec(shellwrap / powershell) → 文件真的没了
 *
 * ⚠️ 2026-02 三改：老大原话「不要固定在工作区了，删除权限给出来」。
 * 所以第 5 段从「界外连问都不问」改成了「界外照样问、照样删」——
 * 这正是他要删 D:\company\ai-agentDemo\new1\cli 的那个场景。
 *
 * 跑法：node test/delete-e2e.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const tools = require('../agent/tools.js');

/* 工作文件夹 = 一个临时目录；OUTSIDE 故意放在它外面，用来验"外面也能删"。 */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'del-e2e-'));
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), 'del-outside-'));
tools.setWorkspace(ROOT);

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

/* 造一棵树：dir/sub/file.txt */
function tree(root, name) {
  const d = path.join(root, name);
  fs.mkdirSync(path.join(d, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(d, 'sub', 'file.txt'), 'x');
  fs.writeFileSync(path.join(d, 'a.txt'), 'y');
  return d;
}
const exists = (p) => fs.existsSync(p);

async function run(program, args, approveAnswer) {
  const asked = [];
  const r = await tools.call('run_command', JSON.stringify({ program, args }), {
    approve: async (req) => { asked.push(req); return approveAnswer; },
    signal: null,
  });
  return { r, asked };
}

(async () => {
  try {
    /* ---- 1. 界内 + 给 ---- */
    const d1 = tree(ROOT, '旧项目');
    const { r: r1, asked: a1 } = await run('rd', ['/s', '/q', '旧项目'], true);
    ok('界内删除：问过老大一次', a1.length === 1, 'approve 被调了 ' + a1.length + ' 次');
    ok('问的时候带了「删」的意思', /删/.test(a1[0] ? a1[0].why : ''), a1[0] && a1[0].why);
    ok('问的时候走的是 cmd 那条（shellwrap）', a1[0] && a1[0].mode === 'shellwrap');
    ok('真删掉了（含子目录里的文件）', !exists(d1));
    ok('工具报告成功', r1.ok === true, r1.text);
    ok('报告里没有蹦出错误', !/不是内部或外部命令|系统找不到|拒绝访问/.test(r1.text), r1.text);

    /* ---- 2. 界内 + 不给 ---- */
    const d2 = tree(ROOT, '别删我');
    const { r: r2 } = await run('rd', ['/s', '/q', '别删我'], false);
    ok('拒绝之后文件夹还在', exists(path.join(d2, 'sub', 'file.txt')));
    ok('拒绝之后没跑命令', r2.ok === false);
    ok('话说的是「没同意」', /没同意|没跑/.test(r2.text), r2.text);

    /* ---- 3. 带空格的文件夹 ---- */
    const d3 = tree(ROOT, '我的 文件夹');
    const { r: r3, asked: a3 } = await run('rd', ['/s', '/q', '我的 文件夹'], true);
    ok('带空格的文件夹也要问', a3.length === 1);
    ok('带空格的文件夹真删掉了', !exists(d3), r3.text);

    /* ---- 4. 模型自己给路径套了引号 ---- */
    const d4 = tree(ROOT, '引号 测试');
    const { r: r4, asked: a4 } = await run('rd', ['/s', '/q', '"引号 测试"'], true);
    ok('带引号的路径没被 META 直接拒掉', a4.length === 1, r4.text);
    ok('带引号的路径也真删掉了', !exists(d4), r4.text);

    /* ---- 5. ★ 界外（工作文件夹外面）：问一声，给了就删 ----
     * 这就是老大这次真正的场景：工作夹在 C 盘用户目录，要删的在 D 盘。 */
    const outside = tree(OUTSIDE, '外面的');
    const { r: r5, asked: a5 } = await run('rd', ['/s', '/q', outside], true);
    ok('★ 界外删除也会问老大一次（以前一次都不问）', a5.length === 1, a5.length + ' 次');
    ok('★ 界外删除真删掉了', !exists(outside), r5.text);
    ok('★ 报告成功', r5.ok === true, r5.text);

    /* 界外 + 不给：一个文件都不许少 */
    const outside2 = tree(OUTSIDE, '外面别删我');
    const { r: r6 } = await run('rd', ['/s', '/q', outside2], false);
    ok('★ 界外拒绝之后文件夹还在', exists(path.join(outside2, 'sub', 'file.txt')));
    ok('★ 界外拒绝之后没跑命令', r6.ok === false);

    /* ---- 6. 通配符：不问、不删 ---- */
    const d7 = tree(ROOT, '别被通配');
    const { r: r7, asked: a7 } = await run('del', ['/s', '/q', '*'], true);
    ok('通配符删除没问', a7.length === 0);
    ok('通配符删除被拒', r7.ok === false);
    ok('通配符删除没伤到东西', exists(path.join(d7, 'a.txt')));

    /* ---- 7. ★ powershell Remove-Item 也要真删得掉 ----
     * 模型在 Windows 上删文件夹，除了 rd 就是这条。以前它撞在 PS_DANGER 上。 */
    const d8 = tree(ROOT, 'ps 删我');
    const { r: r8, asked: a8 } = await run('powershell',
      ['-Command', 'Remove-Item "' + d8 + '" -Recurse -Force'], true);
    ok('★ Remove-Item 问了老大一次', a8.length === 1, a8.length + ' 次');
    ok('★ Remove-Item 真删掉了', !exists(d8), r8.text);

    /* ---- 8. 整块盘 / 整个用户目录：拒，且不问 ---- */
    const { r: r9, asked: a9 } = await run('rd', ['/s', '/q', os.homedir()], true);
    ok('整个用户目录 → 拒，且一次都没问', r9.ok === false && a9.length === 0);
    ok('拒的理由说清了是"整片地方"', /整片地方|整个用户目录/.test(r9.text), r9.text);
  } finally {
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { fs.rmSync(OUTSIDE, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  console.log('\n' + (bad ? '有 ' + bad + ' 条 FAIL' : 'ALL PASS ' + total + '/' + total));
  process.exit(bad ? 1 : 0);
})();
