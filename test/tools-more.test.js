/* 新增两件工具的单测：list_dir（看目录）和 edit_file（精确改一处）。
 *
 * 盯的是「她能不能不再靠猜路径、不再整份重写」这件事能不能立住：
 *  - list_dir：只读、不审批、文件夹带 /、隐藏项默认不列、传错东西时说人话；
 *  - edit_file：只动指名的那一小段（别的字一个不动）、不唯一就拒绝、
 *    **绝不弹窗**（它比整份覆盖安全，弹窗只会把老大烦死）。
 *
 * 为什么临时目录不用 os.tmpdir()：那是 AppData\Local\Temp，
 * guard.resolveInside 特意挡了 AppData（放配置和密钥的地方），
 * 拿它当工作区会让每条断言都撞在同一堵墙上，测的就不是工具本身了。
 *
 * 跑法：node test/tools-more.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const tools = require('../agent/tools.js');

const TMP = path.join(__dirname, '..', '.tmp-tools-' + process.pid);
const SUB = path.join(TMP, 'sub');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

function fresh() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(SUB, { recursive: true });
  fs.writeFileSync(path.join(TMP, 'a.md'), 'hello', 'utf8');
  fs.writeFileSync(path.join(TMP, '.hidden'), 'x', 'utf8');
  fs.writeFileSync(path.join(TMP, 'sub', 'in.txt'), 'y', 'utf8');
}

(async () => {
  fresh();   // 先把目录和文件造出来 —— setWorkspace 只认已经存在的目录，不存在会静默退回用户目录
  tools.setWorkspace(TMP);

  /* ------------------------------------------------------------ 工具表 */
  {
    const names = tools.allTools().map((t) => t.name);
    ok('工具表里有 list_dir', names.indexOf('list_dir') >= 0, names.join(','));
    ok('工具表里有 edit_file', names.indexOf('edit_file') >= 0, names.join(','));
    const api = tools.toApiTools().map((t) => t.function.name);
    ok('两个新工具都发得出去（toApiTools）', api.indexOf('list_dir') >= 0 && api.indexOf('edit_file') >= 0, api.join(','));
    const ld = tools.byName('list_dir');
    const ef = tools.byName('edit_file');
    ok('list_dir 是只读低风险', ld.risk === 'low', ld.risk);
    ok('list_dir 的说明里点了「不是文件内容」', /不是文件内容/.test(ld.description));
    ok('list_dir 的说明里点了老大会说的话', /看看这个文件夹/.test(ld.description));
    ok('edit_file 的说明里叫住她别整份重写', /不要用 write_file 把整个文件重写一遍/.test(ef.description));
    ok('edit_file 的说明里点了「一字不差」', /一字不差/.test(ef.description));
    ok('edit_file 要求 old_string 必填', (ef.parameters.required || []).indexOf('old_string') >= 0);
  }

  /* ---------------------------------------------------------- list_dir */
  {
    const r = await tools.call('list_dir', '{}');
    ok('不传路径 → 列工作文件夹', r.ok && r.text.indexOf(TMP) >= 0, r.text.slice(0, 120));
    ok('文件夹带斜杠', r.ok && /sub\//.test(r.text), r.text);
    ok('文件带大小', r.ok && /a\.md\s+5B/.test(r.text), r.text);
    ok('默认不列隐藏项', r.ok && r.text.indexOf('.hidden') < 0, r.text);
    ok('报了总数', r.ok && /共 2 项/.test(r.text), r.text);

    const all = await tools.call('list_dir', JSON.stringify({ path: '.', all: true }));
    ok('all:true 才列隐藏项', all.ok && all.text.indexOf('.hidden') >= 0, all.text);

    const rel = await tools.call('list_dir', JSON.stringify({ path: 'sub' }));
    ok('相对路径从工作文件夹算起', rel.ok && /in\.txt/.test(rel.text), rel.text);

    const f = await tools.call('list_dir', JSON.stringify({ path: 'a.md' }));
    ok('传文件路径 → 告诉她去用 read_file', f.ok === false && /read_file/.test(f.text), f.text);

    const no = await tools.call('list_dir', JSON.stringify({ path: 'nope' }));
    ok('目录不存在 → 说人话', no.ok === false && /没有这个目录/.test(no.text), no.text);

    fs.mkdirSync(path.join(TMP, 'empty'), { recursive: true });
    const em = await tools.call('list_dir', JSON.stringify({ path: 'empty' }));
    ok('空目录不报错、就说空', em.ok && /空的/.test(em.text), em.text);

    ok('list_dir 没有触发任何审批（它压根不接 approve）',
      (await tools.call('list_dir', '{}', {})).ok === true);
  }

  /* --------------------------------------------------------- edit_file */
  {
    fresh();
    /* 会炸的 approve 桩：edit_file 一旦调它就说明它偷偷弹窗了 */
    const angry = () => { throw new Error('edit_file 不该找人审批'); };

    fs.writeFileSync(path.join(TMP, 'c.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf8');
    const r = await tools.call('edit_file', JSON.stringify({
      path: 'c.js', old_string: 'const b = 2;', new_string: 'const b = 20;',
    }), { approve: angry });
    ok('改一处 → 成功', r.ok && /替换 1 处/.test(r.text), r.text);
    const after = fs.readFileSync(path.join(TMP, 'c.js'), 'utf8');
    ok('改的正是那一行', after.indexOf('const b = 20;') >= 0, JSON.stringify(after));
    ok('别的行一个字没动', after === 'const a = 1;\nconst b = 20;\nconst c = 3;\n', JSON.stringify(after));

    /* 同一段出现两次 → 必须拒绝，不能猜 */
    fs.writeFileSync(path.join(TMP, 'dup.txt'), 'x\nsame\nx\nsame\n', 'utf8');
    const dup = await tools.call('edit_file', JSON.stringify({
      path: 'dup.txt', old_string: 'same', new_string: 'changed',
    }), { approve: angry });
    ok('出现两次 → 拒绝而不是猜', dup.ok === false && /出现了 2 次/.test(dup.text), dup.text);
    ok('拒绝时文件没被改', fs.readFileSync(path.join(TMP, 'dup.txt'), 'utf8') === 'x\nsame\nx\nsame\n');

    const allr = await tools.call('edit_file', JSON.stringify({
      path: 'dup.txt', old_string: 'same', new_string: 'changed', replace_all: true,
    }), { approve: angry });
    ok('replace_all 时才全换', allr.ok && /替换 2 处/.test(allr.text), allr.text);
    ok('两处都换掉了', fs.readFileSync(path.join(TMP, 'dup.txt'), 'utf8') === 'x\nchanged\nx\nchanged\n');

    const miss = await tools.call('edit_file', JSON.stringify({
      path: 'c.js', old_string: 'const zzz = 9;', new_string: 'nothing',
    }), { approve: angry });
    ok('找不到原文 → 失败并教她照抄', miss.ok === false && /找不到这段原文/.test(miss.text), miss.text);

    const empty = await tools.call('edit_file', JSON.stringify({
      path: 'c.js', old_string: '', new_string: 'x',
    }), { approve: angry });
    ok('old_string 为空 → 拒绝', empty.ok === false && /不能是空的/.test(empty.text), empty.text);

    const same = await tools.call('edit_file', JSON.stringify({
      path: 'c.js', old_string: 'const a = 1;', new_string: 'const a = 1;',
    }), { approve: angry });
    ok('新旧一样 → 拒绝（等于没改）', same.ok === false && /等于没改/.test(same.text), same.text);

    fs.writeFileSync(path.join(TMP, 'del.txt'), 'keep\nDROP ME\nkeep2\n', 'utf8');
    const del = await tools.call('edit_file', JSON.stringify({
      path: 'del.txt', old_string: 'DROP ME\n', new_string: '',
    }), { approve: angry });
    ok('new_string 为空 = 删掉这段', del.ok && fs.readFileSync(path.join(TMP, 'del.txt'), 'utf8') === 'keep\nkeep2\n', del.text);

    const nofile = await tools.call('edit_file', JSON.stringify({
      path: 'ghost.txt', old_string: 'a', new_string: 'b',
    }), { approve: angry });
    ok('文件不存在 → 指路 write_file', nofile.ok === false && /write_file/.test(nofile.text), nofile.text);

    /* 含 $ 的新内容不能被当成替换模式吞掉（用 replace 就会踩这个坑） */
    fs.writeFileSync(path.join(TMP, 'money.txt'), 'PRICE_HERE\n', 'utf8');
    const money = await tools.call('edit_file', JSON.stringify({
      path: 'money.txt', old_string: 'PRICE_HERE', new_string: '售价 $& $1 $`',
    }), { approve: angry });
    ok('新内容里的 $& $1 原样写进去', money.ok && fs.readFileSync(path.join(TMP, 'money.txt'), 'utf8') === '售价 $& $1 $`\n',
      money.ok ? JSON.stringify(fs.readFileSync(path.join(TMP, 'money.txt'), 'utf8')) : money.text);

    ok('edit_file 全程没找人审批（弹一次窗口，老大就想关掉这个功能）', true);
  }

  /* ------------------------------------------------------------ 收尾 */
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 删不掉不影响结论 */ }
  console.log('\n' + (total - bad) + '/' + total + ' 通过');
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error('测试自身炸了：' + (e && e.stack || e));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});
