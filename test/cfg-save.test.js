'use strict';

/* saveCfg 合并规则的单测 —— 不碰 electron、不碰真的 config.json。
 *
 * 规则一句话：**菜单改过的字段听内存，没改过的听磁盘。**
 * 这条规则是老大踩坑换来的：开着程序手改 config.json 填 key，退出时被内存里的
 * 空串写回去，「填进去、关掉、再打开又没了」。
 *
 * 反过来那半也得钉住：手改文件把 key 删成空，内存里的旧值同样不许写回去。
 * 只判断「空值不覆盖」是修不好这两个方向的。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { mergeForSave } = require('../cfg-save');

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

/* --------------------- 方向一：手改文件填了东西，不许被冲掉 --------------------- */

{
  const disk = { breezeApiKey: 'brz_new', voiceRate: '0%' };
  const mem = { breezeApiKey: '', voiceRate: '0%' };
  const out = mergeForSave(disk, mem, new Set());
  eq(out.breezeApiKey, 'brz_new', '手改填的 key 不会被内存里的空串冲掉');
  eq(mem.breezeApiKey, 'brz_new', '顺带同步回内存（菜单不能再显示「还没填」）');
}

{
  /* 内存里连这个字段都没有（DEFAULT_CFG 里没定义、后来手加的） */
  const disk = { workspace: 'D:/work' };
  const mem = {};
  const out = mergeForSave(disk, mem, new Set());
  eq(out.workspace, 'D:/work', '内存里压根没有的字段，磁盘的留着');
}

/* --------------------- 方向二：手改文件删了东西，不许被写回去 --------------------- */

{
  const disk = { breezeApiKey: '' };          // 老大手改，把 key 删了
  const mem = { breezeApiKey: 'brz_old' };    // 内存里还留着启动时读到的旧值
  const out = mergeForSave(disk, mem, new Set());
  eq(out.breezeApiKey, '', '手改文件删掉的 key 不会被内存里的旧值写回去');
  eq(mem.breezeApiKey, '', '同步回内存，内存也别抱着旧值不放');
}

/* --------------------- 方向三：菜单改的，必须写得出去 --------------------- */

{
  const disk = { voiceRate: '0%' };
  const mem = { voiceRate: '+25%' };
  const out = mergeForSave(disk, mem, new Set(['voiceRate']));
  eq(out.voiceRate, '+25%', '菜单调的语速写得出去（这是原来那段代码唯一做对的事，别改坏）');
}

{
  /* 菜单主动清空也算改过：不能因为「空值」就退回磁盘的旧值 */
  const disk = { voiceName: 'voc_abc' };
  const mem = { voiceName: '' };
  const out = mergeForSave(disk, mem, new Set(['voiceName']));
  eq(out.voiceName, '', '菜单主动清空的字段，不该被磁盘旧值顶回来');
}

{
  const disk = { bounds: { x: 1, y: 2, width: 10, height: 10 } };
  const mem = { bounds: { x: 900, y: 300, width: 345, height: 465 } };
  const out = mergeForSave(disk, mem, new Set(['bounds']));
  eq(out.bounds.x, 900, '拖过窗口之后位置写得出去（不然下次开还在老地方）');
}

/* --------------------- 没改过的字段：磁盘赢，哪怕两边都有值 --------------------- */

{
  const disk = { voiceProvider: 'breeze' };   // 手改成 breeze
  const mem = { voiceProvider: 'edge' };      // 启动时读到的还是 edge
  const out = mergeForSave(disk, mem, new Set());
  eq(out.voiceProvider, 'breeze', '没动过的字段以磁盘为准（手改的切换不能被顶回去）');
}

/* --------------------- 边界 --------------------- */

{
  const mem = { a: 1 };
  const out1 = mergeForSave(null, mem, new Set());
  eq(out1.a, 1, '磁盘那份是 null（首次运行）不炸，内存的原样留着');

  const out2 = mergeForSave('坏东西', { a: 2 }, new Set());
  eq(out2.a, 2, '磁盘那份不是对象也不炸');

  const out3 = mergeForSave({ a: 1 }, null, new Set());
  eq(out3.a, 1, '内存那份是 null 也不炸');
}

{
  const out = mergeForSave({ a: 1 }, { a: 2 }, undefined);
  eq(out.a, 1, 'touched 没传 → 当成一个都没改过（磁盘赢），不抛');
}

{
  const touched = ['a'];
  const out = mergeForSave({ a: 1 }, { a: 2 }, touched);
  eq(out.a, 2, 'touched 传数组也认');
}

{
  const disk = { a: 1 };
  const mem = { b: 2 };
  mergeForSave(disk, mem, new Set());
  eq(disk.a, 1, '不修改传进来的磁盘对象（别把读出来的当草稿纸）');
  ok(!('b' in disk), '磁盘对象没被塞进内存里的字段');
}

{
  const disk = { list: [1, 2] };
  const mem = { list: [1, 2] };
  const out = mergeForSave(disk, mem, new Set());
  ok(out.list === disk.list, '磁盘赢的时候是原引用，没白拷贝');
}

/* --------------------- 端到端：把老大那天的操作原样走一遍 --------------------- */

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-save-'));
  const file = path.join(dir, 'config.json');

  /* 1) 程序启动：读到的是「还没填 key」 */
  fs.writeFileSync(file, JSON.stringify({ voiceProvider: 'breeze', breezeApiKey: '', voiceRate: '0%' }), 'utf8');
  const mem = JSON.parse(fs.readFileSync(file, 'utf8'));
  const touched = new Set();

  /* 2) 程序开着，老大手改文件把 key 填上 */
  fs.writeFileSync(file, JSON.stringify({ voiceProvider: 'breeze', breezeApiKey: 'brz_PLUMY', voiceRate: '0%' }), 'utf8');

  /* 3) 他拖了下窗口 → 触发 saveCfg({ bounds }) */
  Object.assign(mem, { bounds: { x: 1457, y: 147, width: 345, height: 465 } });
  touched.add('bounds');

  /* 4) 退出时落盘 */
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  const out = mergeForSave(disk, mem, touched);
  fs.writeFileSync(file, JSON.stringify(out, null, 2), 'utf8');

  /* 5) 重新打开：key 还在，窗口位置也记住了 */
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  eq(after.breezeApiKey, 'brz_PLUMY', '端到端：关掉再打开，手填的 key 还在（老大真正关心的事）');
  eq(after.bounds.x, 1457, '端到端：同一次保存里，拖窗口记的位置也写进去了');
  eq(after.voiceProvider, 'breeze', '端到端：其他字段没被动过');

  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
