/* 截图单测：抓屏用假的 grab 顶掉（真抓屏要 Electron），只测存盘/撞名/清理/错误传递。
 *
 * 跑法：node test/shot.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const shot = require('../agent/shot.js');

let bad = 0;
function ok(cond, name, extra) {
  if (cond) console.log('  ✓ ' + name);
  else { console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); bad++; }
}

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');   // 只要是一段字节，存盘逻辑不管内容

function freshDir(tag) {
  const d = path.join(os.tmpdir(), 'ds-shot-' + tag + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
  return d;
}

(async () => {
  console.log('[1] 正常截一张');
  const dir = freshDir('ok');
  const s = shot.createShot({
    dir,
    grab: async () => ({ ok: true, png: PNG, width: 1920, height: 1080, display: 1, count: 1, name: '整个屏幕' }),
  });
  const r = await s.capture({});
  ok(r.ok === true, 'ok');
  ok(fs.existsSync(r.path), '文件真的写下来了', r.path);
  ok(r.width === 1920 && r.height === 1080, '尺寸带回来了');
  ok(/^shot-\d{8}-\d{6}(-\d+)?\.png$/.test(path.basename(r.path)), '文件名是时间戳', path.basename(r.path));

  console.log('[2] 同一秒连截两次不撞名');
  const r2 = await s.capture({});
  ok(r2.ok === true, '第二张也成功');
  ok(r2.path !== r.path, '路径不同', r2.path);
  ok(fs.existsSync(r.path) && fs.existsSync(r2.path), '两张都还在');

  console.log('[3] 只留最近 N 张');
  const keep3 = freshDir('keep');
  const s3 = shot.createShot({
    dir: keep3, keep: 3,
    grab: async () => ({ ok: true, png: PNG, width: 10, height: 10 }),
  });
  for (let i = 0; i < 6; i++) await s3.capture({});
  const left = fs.readdirSync(keep3).filter((x) => x.endsWith('.png'));
  ok(left.length === 3, '6 张截完只剩 3 张', '实际 ' + left.length);
  ok(left.sort().join('|') === left.slice().sort().join('|'), '留下的是最后几张（文件名有序）');

  console.log('[4] display 是从 1 起的，传下去要减 1');
  let seen = null;
  const s4 = shot.createShot({
    dir: freshDir('disp'),
    grab: async (a) => { seen = a; return { ok: true, png: PNG, width: 1, height: 1 }; },
  });
  await s4.capture({ display: 2 });
  ok(seen && seen.index === 1, 'display:2 → index:1', JSON.stringify(seen));
  await s4.capture({});
  ok(seen && seen.index === 0, '不传 display → index:0');
  await s4.capture({ display: 0 });
  ok(seen && seen.index === 0, 'display:0 也当第 1 块');

  console.log('[5] 各种失败');
  const fail = shot.createShot({ dir: freshDir('fail'), grab: async () => ({ ok: false, text: '锁屏了，截不到' }) });
  const f1 = await fail.capture({});
  ok(f1.ok === false && f1.text === '锁屏了，截不到', 'grab 的失败原因原样带出来', f1.text);

  const boom = shot.createShot({ dir: freshDir('boom'), grab: async () => { throw new Error('抓到一半炸了'); } });
  const f2 = await boom.capture({});
  ok(f2.ok === false && /抓到一半炸了/.test(f2.text), 'grab 抛异常被接住', f2.text);

  const empty = shot.createShot({ dir: freshDir('empty'), grab: async () => ({ ok: true, png: Buffer.alloc(0) }) });
  const f3 = await empty.capture({});
  ok(f3.ok === false && /空/.test(f3.text), '空图不当成功', f3.text);

  const none = shot.createShot({ dir: freshDir('none') });
  const f4 = await none.capture({});
  ok(f4.ok === false && /没接截图/.test(f4.text), '没注入 grab 时老实说', f4.text);

  console.log(bad ? '\n失败 ' + bad + ' 条' : '\n全过');
  process.exit(bad ? 1 : 0);
})();
