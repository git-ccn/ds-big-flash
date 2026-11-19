/* 能力清单单测：不联网、不起 Electron，直接把 catalog.js 和 deepseek.js 拉出来打。
 *
 * 为什么单独测：清单是从网页版的 data.js 现场生成的。老大以后往模型里加个表情、
 * 改个名字，这边应该自动跟上；但「模型写错名字 → 她没反应」这种问题不会报错，
 * 只会静默失效，所以名字匹配、提示词完整性都得有人盯着。
 *
 * 跑法：node test/catalog.test.js
 */
const Module = require('module');
const orig = Module._load;
Module._load = function (req) {
  if (req === 'electron') {
    return {
      app: { getPath: () => require('os').tmpdir() },
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: () => Buffer.from(''),
        decryptString: () => '',
      },
    };
  }
  return orig.apply(this, arguments);
};

const fs = require('fs');
const path = require('path');
const catalog = require('../catalog.js');
const dsai = require('../deepseek.js');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

/* ---------------------------------------------- 从网页版真表里抽清单
 * data.js 是给浏览器用的全局脚本，不是 CommonJS，只能正则抓。
 * 抽不到就直接失败 —— 说明网页那边的数据结构变了，这边得跟着改。 */
function readMenuData() {
  const file = path.join(__dirname, '..', '..', '鼠控版网页', 'js', 'data.js');
  const d = fs.readFileSync(file, 'utf8');
  const expressions = [];
  const motions = [];
  let m;

  const re1 = /"name":\s*"([^"]+)",\s*\r?\n\s*"cat":\s*"([^"]+)"/g;
  while ((m = re1.exec(d))) expressions.push({ name: m[1], cat: m[2] });

  const re2 = /"name":\s*"([^"]+)",\s*\r?\n\s*"file":\s*"([^"]+)",\s*\r?\n\s*"label":\s*"([^"]+)"/g;
  while ((m = re2.exec(d))) motions.push({ name: m[1], file: m[2], label: m[3] });

  return { expressions: expressions, motions: motions };
}

const menuData = readMenuData();
const cat = catalog.build(menuData);

/* ------------------------------------------------------------------ 清单 */
ok('表达式抓到 44 个', menuData.expressions.length === 44, '实际 ' + menuData.expressions.length);
ok('动作抓到 8 个', menuData.motions.length === 8, '实际 ' + menuData.motions.length);
ok('清单 51 项（Idle 被剔除）', cat.count === 51, '实际 ' + cat.count);
ok('Idle 不在清单里', !cat.items.some((i) => i.name === 'Idle'));

/* 分类 → 行为 */
const kindOf = (n) => (cat.items.find((i) => i.name === n) || {}).kind;
ok('表情 → mood', kindOf('脸红') === 'mood');
ok('眼镜 → wear', kindOf('墨镜') === 'wear');
ok('道具 → wear', kindOf('巴菲') === 'wear');
ok('小贴纸 → wear', kindOf('吐魂') === 'wear');
ok('互动 → wear', kindOf('橡皮') === 'wear');
ok('动作 → act', kindOf('喷水') === 'act');

/* ------------------------------------------------------------ 名字匹配 */
const hit = (q) => {
  const r = cat.find(q);
  return r ? r.name : null;
};
ok('精确名', hit('墨镜') === '墨镜');
ok('带引号', hit('「墨镜」') === '墨镜');
ok('带空格', hit(' 墨 镜 ') === '墨镜');
ok('动作用中文显示名', hit('吹泡泡糖') === 'chuipaopao');
ok('动作写原名', hit('chuipaopao') === 'chuipaopao');
ok('动作用短名', hit('自拍') === '自拍');
ok('包含匹配取最短', hit('喵喵手') === '喵喵手~喵~动画', '实际 ' + hit('喵喵手'));
ok('鲸鱼不会误挑到鲸鱼放桌上', hit('鲸鱼') === '鲸鱼', '实际 ' + hit('鲸鱼'));
ok('瞎写的名字返回 null', hit('暴躁狂') === null);
ok('空串返回 null', hit('') === null);
/* 反向包含：模型常把「心跳」写成「心跳贴纸」—— 正向匹配对这种情况是空的，
   不兜住就变成「她写了标记，什么都没动」（线上实测抓到过） */
ok('多写后缀能救回来：心跳贴纸 → 心跳', hit('心跳贴纸') === '心跳', '实际 ' + hit('心跳贴纸'));
ok('反向匹配取最长的那个', hit('鲸鱼放桌上陪我') === '鲸鱼放桌上', '实际 ' + hit('鲸鱼放桌上陪我'));
ok('反向匹配不要单字（一个「爱」能匹配半个清单）', (() => {
  const r = cat.find('爱');
  return !r || r.name.length > 1;
})());

/* ---------------------------------------------------------------- 提示词 */
const p = cat.prompt();
ok('提示词里有 [use: 格式', p.indexOf('[use:') >= 0);
ok('提示词里有示例', p.indexOf('示例') >= 0);
ok('提示词列出了每一个名字', cat.items.every((i) => p.indexOf(i.label) >= 0),
  cat.items.filter((i) => p.indexOf(i.label) < 0).map((i) => i.label).join(','));
ok('提示词控制在 2000 字内', p.length < 2000, '实际 ' + p.length + ' 字');
  ok('提示词带了行为说明', p.indexOf('跟表情走') >= 0 && p.indexOf('播一次') >= 0);
  ok('提示词说清了配饰跟表情一起散', p.indexOf('一条命') >= 0 && p.indexOf('自己就散') >= 0);
  ok('提示词说明配饰不是老大点的单', p.indexOf('不是老大点的单') >= 0);
  ok('提示词放开了成套搭配（最多再配 2 件）', p.indexOf('最多再配 2 件') >= 0);
ok('提示词教了怎么摘（[off: 语法）', p.indexOf('[off:') >= 0);
ok('提示词点名了做不到就直说', p.indexOf('直说做不了') >= 0);
ok('没穿戴时说素净', cat.prompt().indexOf('什么都没戴') >= 0);
ok('穿戴状态回填给模型', cat.prompt({ active: ['墨镜', '蝴蝶结贴纸'] }).indexOf('正戴着：墨镜、蝴蝶结贴纸') >= 0);
ok('动作不算穿戴，不进「正戴着」', cat.prompt({ active: ['chuipaopao'] }).indexOf('什么都没戴') >= 0);
ok('状态里的脏值不崩', cat.prompt({ active: [null, '', '墨镜'] }).indexOf('正戴着：墨镜') >= 0);
ok('提示词要求每句都写表情', p.indexOf('每次回复都得有一个') >= 0);
  ok('提示词把情绪和行头分成两段', p.indexOf('【你脸上的表情') >= 0 && p.indexOf('【配这一身的行头') >= 0);
/* 搭配例子必须全是清单里真有的名字 —— 曾经在这里写死过「开心就配心跳贴纸」，
   而清单里那件小贴纸叫「心跳」、根本没有「小爱心」。模型老老实实照抄，
   于是产出一条解析不出来的废标记。这类错看着是文案问题，代价是「她写了但没动」。 */
const pairs = cat.pairHints();
ok('搭配建议不是空的', pairs.length >= 3, JSON.stringify(pairs.map((x) => x.text)));
ok('搭配建议的每个名字都真存在', pairs.every((x) => cat.find(x.mood) && cat.find(x.wear)));
ok('搭配里的情绪是表情、配饰是穿戴',
  pairs.every((x) => cat.find(x.mood).kind === 'mood' && cat.find(x.wear).kind === 'wear'));
ok('提示词里没有清单外的名字（心跳贴纸 / 小爱心）',
  p.indexOf('心跳贴纸') < 0 && p.indexOf('小爱心') < 0);
ok('示例里的每个 [use:] 都能解析出来', (() => {
  const re = /\[use:([^\]]+)\]/g;
  const ex = p.slice(p.indexOf('示例'));
  let m;
  while ((m = re.exec(ex))) if (!cat.find(m[1])) return false;
  return true;
})(), '示例里有解析不出来的名字（模型照抄就是废标记）');

/* ------------------------------------------------- deepseek 侧的标签解析 */
dsai.setCatalog(cat);
const use = (q) => {
  const r = dsai.parseUse(q);
  return r ? r.kind + ':' + r.name : null;
};
ok('parseUse 表情', use('脸红') === 'mood:脸红');
ok('parseUse 穿戴', use('墨镜') === 'wear:墨镜');
ok('parseUse 动作', use('吹泡泡糖') === 'act:chuipaopao');
ok('parseUse 认不出 → null', use('瞎写的') === null);

/* off 是 wear 的逆操作：只对穿戴类有意义，其余当没写 */
const tag = (t, n) => {
  const r = dsai.parseTag(t, n);
  return r ? r.kind + ':' + r.name : null;
};
ok('parseTag off 穿戴 → off', tag('off', '墨镜') === 'off:墨镜', tag('off', '墨镜'));
ok('parseTag use 穿戴 → wear', tag('use', '墨镜') === 'wear:墨镜');
ok('parseTag off 表情 → 丢弃', tag('off', '脸红') === null);
ok('parseTag off 动作 → 丢弃', tag('off', '自拍') === null);
ok('parseTag off 瞎写 → null', tag('off', '暴躁狂') === null);
ok('parseTag OFF 大写照样认', tag('OFF', '圆眼镜') === 'off:圆眼镜');

/* 情绪别名在清单模式下也要活着 */
ok('parseUse 认别名「sad」', (() => {
  const r = dsai.parseUse('sad');
  return !!r && r.kind === 'mood' && r.name === '悲伤';
})(), JSON.stringify(dsai.parseUse('sad')));

/* 没清单时退回内置情绪，不能哑火 */
dsai.setCatalog(null);
ok('无清单时 [use:脸红] 仍能认出', use('脸红') === 'mood:脸红');
ok('无清单时 [use:墨镜] 认不出（清单外）', use('墨镜') === null);
ok('无清单时 systemPrompt 用回情绪协议', dsai.systemPrompt().indexOf('[mood:') >= 0);

/* ------------------------------------------------------ 流式分片：多标记 */
function chunks(s, size) {
  const out = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}
function run(full, size, withCatalog) {
  if (withCatalog) dsai.setCatalog(cat); else dsai.setCatalog(null);
  let raw = '';
  const fired = [];
  const sp = dsai.createMoodSplitter({
    onDelta: (d) => { raw += d; },
    onUse: (it) => { fired.push(it.kind + ':' + it.name); },
  });
  for (const c of chunks(full, size)) sp.feed(c);
  sp.flush();
  return { raw: raw, text: sp.text, mood: sp.mood, uses: sp.uses, fired: fired };
}

const multi = [
  { n: '两个标记连写', full: '[use:脸红][use:墨镜]\n老大好', text: '老大好', fired: ['mood:脸红', 'wear:墨镜'] },
  { n: '三个标记连写', full: '[use:墨镜][use:巴菲][use:自拍]\n出门啦', text: '出门啦', fired: ['wear:墨镜', 'wear:巴菲', 'act:自拍'] },
  { n: '换行分隔的标记', full: '[use:脸红]\n[use:墨镜]\n老大好', text: '老大好', fired: ['mood:脸红', 'wear:墨镜'] },
  { n: 'mood 和 use 混写', full: '[mood:生气][use:墨镜]\n哼', text: '哼', fired: ['mood:生气', 'wear:墨镜'] },
  { n: '夹一个认不出的', full: '[use:瞎写][use:墨镜]\n嗯', text: '嗯', fired: ['wear:墨镜'] },
  { n: 'use 和 off 混写', full: '[use:开心兴奋][off:墨镜]\n摘啦', text: '摘啦', fired: ['mood:开心兴奋', 'off:墨镜'] },
  { n: 'off 写在最前面', full: '[off:圆眼镜][use:脸红]\n好啦', text: '好啦', fired: ['off:圆眼镜', 'mood:脸红'] },
  { n: 'off 一个认不出的名字', full: '[off:暴躁狂][use:墨镜]\n嗯', text: '嗯', fired: ['wear:墨镜'] },
];

for (const c of multi) {
  for (const size of [1, 2, 3, 5, 7, 1000]) {
    total++;
    const r = run(c.full, size, true);
    const problems = [];
    if (r.text !== c.text) problems.push('text=' + JSON.stringify(r.text));
    if (JSON.stringify(r.fired) !== JSON.stringify(c.fired)) problems.push('fired=' + JSON.stringify(r.fired));
    if (r.raw !== c.text) problems.push('raw=' + JSON.stringify(r.raw));
    if (problems.length) { bad++; console.log('FAIL ' + c.n + ' @' + size + '  -> ' + problems.join(' ')); }
  }
}
console.log('pass 多标记 × 6 种切分（' + (multi.length * 6) + ' 条）');

/* 单个标记的老行为不能被改坏 */
{
  total++;
  const r = run('[mood:开心]\n好耶', 2, false);
  const ok2 = r.text === '好耶' && r.mood === '开心兴奋';
  if (!ok2) bad++;
  console.log((ok2 ? 'pass ' : 'FAIL ') + '老的 [mood:] 协议不变  -> ' + JSON.stringify(r.text) + ' / ' + r.mood);
}

/* 断流：标记吐一半连接就没了，不能吞字 */
{
  total++;
  dsai.setCatalog(cat);
  const sp = dsai.createMoodSplitter({});
  sp.feed('[use:墨');
  const before = sp.text;
  sp.flush();
  const ok2 = before === '' && sp.text === '[use:墨';
  if (!ok2) bad++;
  console.log((ok2 ? 'pass ' : 'FAIL ') + '断流不吞字  -> 中途=' + JSON.stringify(before) + ' 收尾=' + JSON.stringify(sp.text));
}

/* 超长没闭合：不能一直卡着不吐 */
{
  total++;
  dsai.setCatalog(cat);
  const sp = dsai.createMoodSplitter({});
  sp.feed('[use:' + 'x'.repeat(80));
  const ok2 = sp.text.length > 0;
  if (!ok2) bad++;
  console.log((ok2 ? 'pass ' : 'FAIL ') + '超长标记不卡死  -> ' + JSON.stringify(sp.text.slice(0, 14)) + '…');
}


/* ------------- stream 有没有把 onUse 转发下去（回归）
 * 之前翻过车：main.js 传了 onUse，stream 内部没往下传，表情静默不出现，
 * 而直接调 createMoodSplitter 的测试完全看不出来。所以这里必须从 stream 这层进。 */
(async () => {
  const https = require('https');
  const EventEmitter = require('events');
  const sse = (t) => 'data: ' + JSON.stringify({ choices: [{ delta: { content: t } }] }) + '\n\n';
  const chunks = [sse('[use:脸红]'), sse('\n老大好呀'), 'data: [DONE]\n\n'];

  https.request = (opt, cb) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.setTimeout = () => {};
    req.destroy = () => {};
    req.end = () => {
      setImmediate(() => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.setEncoding = () => {};
        cb(res);
        for (const c of chunks) res.emit('data', Buffer.from(c));
        res.emit('end');
      });
    };
    return req;
  };

  dsai.setCatalog(cat);
  const fired = [];
  const deltas = [];
  const r = await new Promise((resolve) => {
    dsai.stream({
      apiKey: 'sk-test',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: (t) => deltas.push(t),
      onUse: (item) => fired.push(item.kind + ':' + item.name),
      onDone: resolve,
      onFail: (e) => resolve({ fail: e && e.code }),
    });
  });

  ok('stream 把 onUse 转发给分片器', fired.length === 1 && fired[0] === 'mood:脸红',
    'fired=' + JSON.stringify(fired) + ' 失败=' + JSON.stringify(r.fail));
  ok('stream 正文里没有标记', r.text === '老大好呀', JSON.stringify(r.text));
  ok('stream 有逐段回调', deltas.length > 0, 'deltas=' + deltas.length);

  /* ------------- finish_reason / max_tokens：截断这条链路的源头 -------------
   *
   * 「让她写文件，她说会被截断」的真相在 deepseek.js 的 handleLine：
   * 以前它只取 delta.content，把 choices[0].finish_reason 整个丢了。于是
   * max_tokens 掐断时，调用方只看到「arguments 不是合法 JSON」——查不出是被截断。
   * 这几条盯的就是那个信号有没有被记下来、传出去。 */
  {
    const sseObj = (o) => 'data: ' + JSON.stringify({ choices: [o] }) + '\n\n';
    const runStream = (chunks, extra) => new Promise((resolve) => {
      let sent = '';
      https.request = (opt, cb) => {
        const req = new EventEmitter();
        req.write = (b) => { sent += String(b); };
        req.setTimeout = () => {};
        req.destroy = () => {};
        req.end = () => {
          setImmediate(() => {
            const res = new EventEmitter();
            res.statusCode = 200;
            res.setEncoding = () => {};
            cb(res);
            for (const c of chunks) res.emit('data', Buffer.from(c));
            res.emit('end');
          });
        };
        return req;
      };
      dsai.stream(Object.assign({
        apiKey: 'sk-test',
        messages: [{ role: 'user', content: 'hi' }],
        onDone: (r) => resolve({ r, sent }),
        onFail: (e) => resolve({ fail: e }),
      }, extra || {}));
    });

    // ① 正常结束：不是截断
    {
      const { r } = await runStream([
        sseObj({ delta: { content: '写好了' } }),
        sseObj({ delta: {}, finish_reason: 'stop' }),
        'data: [DONE]\n\n',
      ]);
      ok('finish_reason=stop → truncated 是 false', r.truncated === false, String(r.truncated));
      ok('正文照常拿到', r.text === '写好了', JSON.stringify(r.text));
    }

    // ② 被输出长度掐断：必须认出来
    {
      const { r } = await runStream([
        sseObj({ delta: { content: '' } }),
        sseObj({ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{"path":"D:\\a.html","content":"半截' } }] } }),
        sseObj({ delta: {}, finish_reason: 'length' }),
        'data: [DONE]\n\n',
      ]);
      ok('finish_reason=length → truncated 是 true（源头认得出被掐断）', r.truncated === true, String(r.truncated));
      ok('残缺的 arguments 照样收集上来（交给 loop 判断要不要执行）',
        r.toolCalls.length === 1 && r.toolCalls[0].function.name === 'write_file',
        JSON.stringify(r.toolCalls));
      let broken = false;
      try { JSON.parse(r.toolCalls[0].function.arguments); } catch (e) { broken = true; }
      ok('而且那份 arguments 确实是残 JSON（证明这个场景是真的）', broken);
    }

    // ③ onToolCallStart：第一次看到 tool_calls 就响，且只响一次
    {
      const hits = [];
      await runStream([
        sseObj({ delta: { content: '我先看看' } }),
        sseObj({ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] } }),
        sseObj({ delta: { tool_calls: [{ index: 0, function: { arguments: '"D:\\a.txt"}' } }] } }),
        sseObj({ delta: {}, finish_reason: 'tool_calls' }),
        'data: [DONE]\n\n',
      ], { onToolCallStart: () => hits.push(1) });
      ok('第一次出现 tool_calls → 通知界面「这一轮在干活」', hits.length === 1, '次数=' + hits.length);
    }

    // ④ 纯正文不该误报
    {
      const hits = [];
      await runStream([
        sseObj({ delta: { content: '好呀老大' } }),
        sseObj({ delta: {}, finish_reason: 'stop' }),
        'data: [DONE]\n\n',
      ], { onToolCallStart: () => hits.push(1) });
      ok('只说话不干活时不会误发干活信号', hits.length === 0, '次数=' + hits.length);
    }

    // ⑤ max_tokens 能不能真的到 8192（以前被 clamp 死在 4000）
    {
      const { sent } = await runStream(['data: [DONE]\n\n'], { maxTokens: 8192 });
      const p = JSON.parse(sent);
      ok('传 8192 就真的是 8192（写文件的额度不再被夹到 4000）', p.max_tokens === 8192, String(p.max_tokens));
    }
    {
      const { sent } = await runStream(['data: [DONE]\n\n'], { maxTokens: 99999 });
      ok('传超大值夹到 8192（不会超过 DeepSeek 上限）', JSON.parse(sent).max_tokens === 8192, String(JSON.parse(sent).max_tokens));
    }
    {
      const { sent } = await runStream(['data: [DONE]\n\n']);
      ok('不传还是 600（闲聊的短回复不受影响）', JSON.parse(sent).max_tokens === 600, String(JSON.parse(sent).max_tokens));
    }
  }

  console.log('\n' + (total - bad) + '/' + total + ' 通过' + (bad ? '，失败 ' + bad : ''));
  process.exit(bad ? 1 : 0);
})();
