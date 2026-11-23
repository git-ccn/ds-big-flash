/* ===========================================================================
 * agent/memory.test.js —— 长期记忆的单测（纯 node，不依赖 electron）
 *
 * 跑法：node agent/memory.test.js   （也挂进了 npm test）
 *
 * 重点验的是**失败路径**，不是成功路径：记忆这东西在正常时谁都不会去看，
 * 只有断电、断网、文件坏了那一刻才显出有没有写对。所以这里刻意造：
 *   - 模型超时 / 抛错 / 返废话 → 必须回落到本地，不能抛出去
 *   - 文件是半个 gzip（断电写一半）→ 必须能启动，并把坏文件留证
 *   - 落盘 → 重读 → 内容一致（这是"下次能取回来"的唯一证据）
 * ========================================================================= */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const assert = require('assert');
const M = require('./memory');

let pass = 0;
const fails = [];
function ok(name, fn) {
  try { fn(); pass += 1; console.log('  ok   ' + name); }
  catch (e) { fails.push(name); console.log('  FAIL ' + name + '  →  ' + (e && e.message)); }
}
async function okAsync(name, fn) {
  try { await fn(); pass += 1; console.log('  ok   ' + name); }
  catch (e) { fails.push(name); console.log('  FAIL ' + name + '  →  ' + (e && e.message)); }
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ds-mem-'));
}

function conv(n, prefix) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push({ role: 'user', content: (prefix || '第') + i + '个问题：今天要不要去楼下买点东西吃啊' });
    out.push({ role: 'assistant', content: '好啊老大，我陪你去，顺便把快递拿上来吧，别忘了带伞' });
  }
  return out;
}

/* 假 ask：模型摘要成功 */
function askModel(lines) {
  return async () => ({ text: (lines || ['老大喜欢喝冰美式', '- 老大住在这个城市', '3. 老大讨厌啰嗦']).join('\n') });
}
/* 假 ask：模型挂了 */
function askFail() {
  return async () => { throw new Error('ECONNREFUSED'); };
}
/* 假 ask：模型吐垃圾（没有可用要点） */
function askJunk() {
  return async () => ({ text: '\n\n#\n' });
}

(async function run() {
  console.log('\n[memory] 空启动');
  {
    const dir = tmpDir();
    const m = M.createMemory({ dir });
    const r = m.load();
    ok('第一次跑：fresh，不报错', () => {
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.fresh, true);
    });
    ok('空记忆时 promptBlock 是空串', () => assert.strictEqual(m.promptBlock(), ''));
    ok('needsCompact 空时不成立', () => assert.strictEqual(m.needsCompact(), false));
  }

  console.log('\n[memory] 落盘 → 重读（下次还取得回来）');
  {
    const dir = tmpDir();
    const a = M.createMemory({ dir });
    a.load();
    a.push('user', '我叫你鲸鱼娘，你叫我老大');
    a.push('assistant', '好的老大，我记住啦');
    a.push('user', '');
    const s = a.saveSync();
    ok('写入成功且不是空文件', () => {
      assert.strictEqual(s.ok, true);
      assert.ok(s.bytes > 0);
      assert.ok(fs.existsSync(a.file));
    });
    ok('空消息被拒绝，不占位', () => assert.strictEqual(a.recent.length, 2));

    const b = M.createMemory({ dir });
    const r = b.load();
    ok('重读：条数一致、内容一致', () => {
      assert.strictEqual(r.ok, true);
      assert.strictEqual(b.recent.length, 2);
      assert.strictEqual(b.recent[0].content, '我叫你鲸鱼娘，你叫我老大');
      assert.strictEqual(b.recent[1].role, 'assistant');
    });
    ok('recentSnapshot 给的是 role/content，不带时间戳', () => {
      const snap = b.recentSnapshot();
      assert.deepStrictEqual(Object.keys(snap[0]).sort(), ['content', 'role']);
    });
    ok('没有要点时 promptBlock 仍然为空（别塞空占位）', () => assert.strictEqual(b.promptBlock(), ''));
  }

  console.log('\n[memory] gzip + 原子写');
  {
    const dir = tmpDir();
    const m = M.createMemory({ dir });
    m.load();
    for (const x of conv(6, '很长的问题')) m.push(x.role, x.content);
    const s = m.saveSync();
    ok('真的是 gzip 压缩过的（能 gunzip 回来）', () => {
      const gz = fs.readFileSync(m.file);
      const obj = JSON.parse(zlib.gunzipSync(gz).toString('utf8'));
      assert.strictEqual(obj.v, 1);
      assert.ok(Array.isArray(obj.recent));
      assert.ok(Array.isArray(obj.points));
    });
    ok('压缩后比明文小（这才叫省地方）', () => {
      assert.ok(s.raw > s.bytes, '明文 ' + s.raw + 'B，落盘 ' + s.bytes + 'B');
    });
    ok('没有 .tmp 残留（原子写收尾干净）', () => {
      const left = fs.readdirSync(dir).filter((f) => /\.tmp$/.test(f));
      assert.deepStrictEqual(left, []);
    });
  }

  console.log('\n[memory] 模型摘要成功的那条路');
  await okAsync('via=model，要点来自模型', async () => {
    const dir = tmpDir();
    const m = M.createMemory({ dir, keepRecent: 4, compactAt: 5 });
    m.load();
    for (const x of conv(4)) m.push(x.role, x.content);
    const r = await m.compact(askModel());
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.via, 'model');
    const pts = m.points;
    assert.strictEqual(pts.length, 3);
    assert.ok(pts[0].indexOf('冰美式') >= 0, '序列前缀被剥掉了：' + pts[0]);
    assert.ok(pts.some((p) => p.indexOf('3.') !== 0), '编号没被剥干净');
    const blk = m.promptBlock();
    assert.ok(blk.indexOf('【你记得的事') > 0, '记忆块前面该留空行再拼：' + JSON.stringify(blk.slice(0, 12)));
    assert.ok(blk.indexOf('- ') > 0, '要点没加成列表项');
  });

  await okAsync('重写而非追加：旧要点也喂进去了，条数不会膨胀', async () => {
    const dir = tmpDir();
    const m = M.createMemory({ dir, keepRecent: 2, compactAt: 3 });
    m.load();
    let seen = null;
    const ask = async (req) => {
      seen = req.messages[1].content;
      return { text: '新的要点一\n新的要点二' };
    };
    for (const x of conv(3)) m.push(x.role, x.content);
    await m.compact(ask);
    for (const x of conv(3, '又来')) m.push(x.role, x.content);
    await m.compact(ask);
    assert.ok(seen.indexOf('【已经记着的要点】') >= 0);
    assert.ok(seen.indexOf('新的要点一') >= 0, '第二次压缩没把旧要点带进去');
    assert.strictEqual(m.points.length, 2);
  });

  console.log('\n[memory] 模型挂掉 → 本地兜底（老大退出时不能卡、不能丢）');
  await okAsync('ask 抛错：回落 local，不抛出', async () => {
    const dir = tmpDir();
    const m = M.createMemory({ dir, keepRecent: 2, compactAt: 3 });
    m.load();
    for (const x of conv(5)) m.push(x.role, x.content);
    const r = await m.compact(askFail());
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.via, 'local');
    assert.ok(m.points.length > 0);
    assert.ok(m.points[0].indexOf('老大说') >= 0, '本地摘要没生成：' + m.points[0]);
  });

  await okAsync('模型超时：在 timeout 内回落，不会等到天荒地老', async () => {
    const dir = tmpDir();
    const m = M.createMemory({ dir, keepRecent: 2, compactAt: 3, timeout: 300 });
    m.load();
    for (const x of conv(4)) m.push(x.role, x.content);
    const slow = () => new Promise((res) => setTimeout(() => res({ text: '迟到的要点' }), 3000));
    const t0 = Date.now();
    const r = await m.compact(slow);
    const ms = Date.now() - t0;
    assert.strictEqual(r.via, 'local');
    assert.ok(ms < 1500, '耗时太久：' + ms + 'ms');
    assert.ok(m.points.some((p) => p.indexOf('老大说') >= 0));
  });

  await okAsync('模型吐垃圾（没要点）：也回落本地，points 不会是空的', async () => {
    const dir = tmpDir();
    const m = M.createMemory({ dir, keepRecent: 2, compactAt: 3 });
    m.load();
    for (const x of conv(3)) m.push(x.role, x.content);
    const r = await m.compact(askJunk());
    assert.strictEqual(r.via, 'local');
    assert.ok(m.points.length > 0);
  });

  await okAsync('没有 ask 也能压（离线也能收尾）', async () => {
    const dir = tmpDir();
    const m = M.createMemory({ dir, keepRecent: 2, compactAt: 3 });
    m.load();
    for (const x of conv(3)) m.push(x.role, x.content);
    const r = await m.compact(null);
    assert.strictEqual(r.via, 'local');
  });

  console.log('\n[memory] 压完的账要对得上');
  await okAsync('原文降下来、要点涨上去、最近 KEEP_LIVE 条留下', async () => {
    const dir = tmpDir();
    const m = M.createMemory({ dir, keepRecent: 2, compactAt: 3 });
    m.load();
    for (const x of conv(6)) m.push(x.role, x.content);   // 12 条
    const before = m.recent.length;
    const r = await m.compact(askModel());
    assert.strictEqual(before, 12);
    assert.strictEqual(r.pushed, 12 - M.KEEP_LIVE);
    assert.strictEqual(m.recent.length, M.KEEP_LIVE);
  });

  await okAsync('要点封顶在 MAX_POINTS，超了丢最旧', async () => {
    const dir = tmpDir();
    const m = M.createMemory({ dir, keepRecent: 2, compactAt: 3 });
    m.load();
    const many = [];
    for (let i = 0; i < 80; i += 1) many.push('第' + i + '条');
    for (const x of conv(3)) m.push(x.role, x.content);
    await m.compact(async () => ({ text: many.join('\n') }));
    assert.strictEqual(m.points.length, M.MAX_POINTS);
    assert.ok(m.points[m.points.length - 1].indexOf('79') >= 0, '留下来的应该是最新的');
  });

  console.log('\n[memory] flush：先压再存，一步都不能少');
  await okAsync('flush 返回 compacted + saved，文件在', async () => {
    const dir = tmpDir();
    const m = M.createMemory({ dir, keepRecent: 2, compactAt: 3 });
    m.load();
    for (const x of conv(5)) m.push(x.role, x.content);
    const r = await m.flush(askFail());
    assert.strictEqual(r.compacted, true);
    assert.strictEqual(r.saved, true);
    assert.ok(r.bytes > 0);
    assert.strictEqual(m.dirty, false);
  });

  await okAsync('压缩失败也必须落盘（宁可存大的，不能丢）', async () => {
    const dir = tmpDir();
    const m = M.createMemory({ dir, keepRecent: 2, compactAt: 3 });
    m.load();
    m.push('user', '这一句必须活下来');
    /* 直接给一个必然抛错的 compact：问 ask 非函数以外的坑都挡不住，那就不给 ask，
       同时把 recent 造得能压；重点是 saveSync 一定会被调用 */
    const r = await m.flush(null);
    assert.strictEqual(r.saved, true);
    const b = M.createMemory({ dir });
    b.load();
    assert.ok(b.recent.some((x) => x.content.indexOf('这一句必须活下来') >= 0)
      || b.points.join('').indexOf('这一句必须活下来') >= 0);
  });

  console.log('\n[memory] 坏文件不能把程序带崩');
  {
    const dir = tmpDir();
    const m0 = M.createMemory({ dir });
    m0.load();
    m0.push('user', '先写一份正常的');
    m0.saveSync();

    /* 模拟断电：文件写了一半 */
    const raw = fs.readFileSync(m0.file);
    fs.writeFileSync(m0.file, raw.slice(0, Math.floor(raw.length / 2)));

    const m = M.createMemory({ dir });
    const r = m.load();
    ok('半个 gzip：不抛、当新记忆启动', () => {
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.corrupt, true);
      assert.deepStrictEqual(m.recent, []);
      assert.strictEqual(m.promptBlock(), '');
    });
    ok('坏文件被留证成 .bad-*，不直接毁掉', () => {
      const bad = fs.readdirSync(dir).filter((f) => f.indexOf('.bad-') >= 0);
      assert.strictEqual(bad.length, 1);
    });
    ok('坏完之后还能正常写新的', () => {
      m.push('user', '重新开始');
      assert.strictEqual(m.saveSync().ok, true);
      const again = M.createMemory({ dir });
      assert.strictEqual(again.load().ok, true);
      assert.strictEqual(again.recent.length, 1);
    });
  }

  console.log('\n[memory] 清空对话 vs 彻底忘');
  await okAsync('reset 只清 recent，长期要点留着', async () => {
    const dir = tmpDir();
    const m = M.createMemory({ dir, keepRecent: 2, compactAt: 3 });
    m.load();
    for (const x of conv(4)) m.push(x.role, x.content);
    await m.compact(askModel());
    assert.ok(m.points.length > 0);
    m.reset();
    assert.strictEqual(m.recent.length, 0);
    assert.ok(m.points.length > 0, '清空对话把长期记忆也抹了，太狠');
    const b = M.createMemory({ dir });
    b.load();
    assert.strictEqual(b.recent.length, 0);
    assert.ok(b.points.length > 0);
  });

  await okAsync('forget 才是真忘（连文件内容一起清）', async () => {
    const dir = tmpDir();
    const m = M.createMemory({ dir, keepRecent: 2, compactAt: 3 });
    m.load();
    for (const x of conv(3)) m.push(x.role, x.content);
    await m.compact(askModel());
    m.forget();
    assert.strictEqual(m.points.length, 0);
    assert.strictEqual(m.promptBlock(), '');
  });

  console.log('\n[memory] 解析器');
  ok('parsePoints：剥编号/星号/井号，去空行', () => {
    const p = M.parsePoints('- 一条\n* 二条\n3. 三条\n4、四条\n# 标题\n\n  \n五条');
    assert.deepStrictEqual(p, ['一条', '二条', '三条', '四条', '五条']);
  });
  ok('clip：超长截断带省略号，长 emoji 不被切一半', () => {
    assert.strictEqual(M.clip('abc', 10), 'abc');
    assert.ok(M.clip('a'.repeat(50), 10).endsWith('…'));
    const emo = M.clip('😀😀😀😀', 3);   // 每个 emoji 占 2 个 code unit
    assert.ok(!/[\ud800-\udbff]$/.test(emo.slice(0, -1)), '切出了半个代理对');
  });

  console.log('\n[memory] 端到端：关掉再打开（老大真正关心的那一件事）');
  await okAsync('A 用完 → 退出落盘 → B 启动能接着说上话', async () => {
    const dir = tmpDir();
    /* ---- 这一次运行 ---- */
    const a = M.createMemory({ dir, keepRecent: 4, compactAt: 6 });
    a.load();
    const lines = [];
    for (let i = 0; i < 8; i += 1) lines.push('第' + i + '轮：老大问我能不能帮他看文件');
    for (let i = 0; i < 8; i += 1) {
      a.push('user', lines[i]);
      a.push('assistant', '能啊老大，我这就去看，你别急');
      if (a.needsCompact()) await a.compact(async () => ({ text: '老大常让我帮他看文件\n他不太喜欢等人' }));
    }
    assert.strictEqual(a.dirty, true, '这时应该还有没落盘的东西');
    const out = await a.flush(async () => ({ text: '老大常让我帮他看文件\n他不太喜欢等人' }));
    assert.strictEqual(out.saved, true);
    assert.strictEqual(a.dirty, false);

    /* ---- 关掉，再打开 ---- */
    const b = M.createMemory({ dir });
    const r = b.load();
    assert.strictEqual(r.ok, true);
    assert.ok(r.points > 0, '要点没读回来，等于没记住');
    assert.ok(b.recent.length > 0, '最近几轮原文也该还原成 history');
    const blk = b.promptBlock();
    assert.ok(blk.indexOf('老大常让我帮他看文件') >= 0);
    /* 还原出来的必须能直接当 history 喂给 runTurn（只有 role/content） */
    const snap = b.recentSnapshot();
    assert.ok(snap.every((m) => m.role === 'user' || m.role === 'assistant'));

    /* ---- 体积账：这是『极致压缩』的唯一证据 ---- */
    const rawChars = a.describe().stat.charsIn;
    const bytes = fs.statSync(b.file).size;
    console.log('        原文 ' + rawChars + ' 字 → 落盘 ' + bytes + 'B（'
      + (bytes / Math.max(1, rawChars * 3)).toFixed(2) + ' 倍于原文 UTF-8 最小体积）');
    assert.ok(bytes < rawChars * 3, '落盘比原文还大就白压了');
  });
  console.log('\n[memory] 老大亲口让她记的事（pins）');
  {
    const dir = tmpDir();
    const m = M.createMemory({ dir });
    m.load();

    let first = null;
    ok('remember 写进去：当场就能在 promptBlock 里看到', () => {
      first = m.remember('老大要我一直叫他老大，不要用「您」');
      assert.strictEqual(first.ok, true);
      assert.strictEqual(first.count, 1);
      const blk = m.promptBlock();
      assert.ok(blk.indexOf('老大要我一直叫他老大') >= 0, blk);
      assert.ok(blk.indexOf('老大亲口让你记住的') >= 0, 'pins 该单独成段');
    });

    ok('主动记的**当场落盘**，不用等 flush（说记住了就是真记住了）', () => {
      assert.strictEqual(m.describe().dirty, false, '还是 dirty 就说明没写下去');
      assert.ok(fs.existsSync(m.file));
      assert.ok(first.bytes > 0);
    });

    ok('关掉再打开：还在', () => {
      const b = M.createMemory({ dir });
      const r = b.load();
      assert.strictEqual(r.pins, 1);
      assert.ok(b.promptBlock().indexOf('老大要我一直叫他老大') >= 0);
    });

    ok('同样的话说两遍不占新位置（只刷新时间）', () => {
      const r = m.remember('老大要我一直叫他老大，不要用「您」');
      assert.strictEqual(r.dup, true);
      assert.strictEqual(m.pins.length, 1);
    });

    ok('空话拒收（不许拿一条没用的记忆占位置）', () => {
      assert.strictEqual(m.remember('').ok, false);
      assert.strictEqual(m.remember('   ').ok, false);
      assert.strictEqual(m.remember('好').ok, false);
      assert.strictEqual(m.pins.length, 1);
    });

    ok('超长的收到 100 字以内（别让一条记忆吃掉整个提示词）', () => {
      m.remember('很长的一句话'.repeat(60));
      const last = m.pins[m.pins.length - 1].text;
      assert.ok(last.length <= M.POINT_MAX + 1, '长度 ' + last.length);
    });
  }

  console.log('\n[memory] pins 与自动压缩互不干扰（这条不做，功能等于假的）');
  {
    const dir = tmpDir();
    const m = M.createMemory({ dir, keepRecent: 4, compactAt: 6 });
    m.load();
    m.remember('老大说这个项目一律用 pnpm，不用 npm');

    /* 聊够几条，逼它压一次 —— 这次模型会**整版重写** points */
    for (const line of conv(4)) m.push(line.role, line.content);
    const r = await m.compact(async () => ({ text: '老大最近在折腾桌面宠物\n他喜欢简短的回答' }));

    ok('压缩确实走了模型重写那条路（前提得成立）', () => {
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.via, 'model');
      assert.ok(m.points.length > 0, '前提不成立，下面的断言就没意义');
    });

    ok('模型整版重写之后，pins 一条不少', () => {
      assert.strictEqual(m.pins.length, 1, '压缩把老大交代的事冲掉了，等于没记');
      assert.ok(m.pins[0].text.indexOf('pnpm') >= 0);
      const blk = m.promptBlock();
      assert.ok(blk.indexOf('pnpm') >= 0);
      assert.ok(blk.indexOf('桌面宠物') >= 0, '自动要点也该在');
      /* 可信的先读：pins 段在 points 段前面 */
      assert.ok(
        blk.indexOf('老大亲口让你记住的') < blk.indexOf('之前跟老大聊过、被压缩下来的'),
        '两段的顺序反了',
      );
    });

    ok('pins 也进磁盘了（重启还在）', () => {
      const b = M.createMemory({ dir });
      const rr = b.load();
      assert.strictEqual(rr.pins, 1);
      assert.ok(b.promptBlock().indexOf('pnpm') >= 0);
    });

    ok('reset 只清对话，老大交代的事留着', () => {
      m.reset();
      assert.strictEqual(m.recent.length, 0);
      assert.strictEqual(m.pins.length, 1);
    });

    ok('forget 才是真忘：连 pins 一起清', () => {
      m.forget();
      assert.strictEqual(m.pins.length, 0);
      assert.strictEqual(m.promptBlock(), '');
      const b = M.createMemory({ dir });
      b.load();
      assert.strictEqual(b.pins.length, 0, '忘了却没写进磁盘，下次又冒出来');
    });
  }

  console.log('\n[memory] pins 封顶');
  {
    const dir = tmpDir();
    const m = M.createMemory({ dir });
    m.load();
    for (let k = 0; k < M.MAX_PINS + 5; k += 1) m.remember('第' + k + '条：老大交代的事');
    ok('超过 MAX_PINS 丢最旧的（新的比旧的值钱）', () => {
      assert.strictEqual(m.pins.length, M.MAX_PINS);
      const all = m.pins.map((p) => p.text).join('|');
      assert.ok(all.indexOf('第0条') < 0, '最旧的该被挤掉');
      assert.ok(all.indexOf('第' + (M.MAX_PINS + 4) + '条') >= 0, '最新的必须在');
    });
  }

  console.log('\n[memory] 升级前的老记忆文件（没有 pins 字段）');
  {
    const dir = tmpDir();
    const a = M.createMemory({ dir });
    a.load();
    a.push('user', '以前的一句对话');
    a.saveSync();
    /* 手动抹掉 pins 字段，模拟加这个功能之前存下来的文件 */
    const obj = JSON.parse(zlib.gunzipSync(fs.readFileSync(a.file)).toString('utf8'));
    delete obj.pins;
    fs.writeFileSync(a.file, zlib.gzipSync(Buffer.from(JSON.stringify(obj), 'utf8')));

    const b = M.createMemory({ dir });
    const r = b.load();
    ok('没有 pins 字段：当空读，不报错、旧内容不丢', () => {
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.pins, 0);
      assert.ok(b.recent.length > 0, '升级不该把老记忆读丢');
    });
  }

  console.log('\n============================');
  console.log('通过 ' + pass + ' 项，失败 ' + fails.length + ' 项');
  if (fails.length) {
    console.log('失败清单：\n  - ' + fails.join('\n  - '));
    process.exit(1);
  }
})();
