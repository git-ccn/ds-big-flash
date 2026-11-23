/* 「光说不做」推动机制的回归测试：不联网、不花钱、不起 Electron、不碰老大的真文件。
 *
 * 为什么单独一个文件：
 *   这个 bug 的特征是**界面上看不出异常** —— 她回一句「我搜一下」，看起来在认真办事，
 *   实际 `web_search` 一次都没调，下一轮她又说一句「我看看」。老大看到的就是
 *   「说要搜、没搜、又说」，一句一句空转。
 *
 *   根因是判据太窄：原来只认「我来 / 我这就 / 稍等」这类**动手**承诺，
 *   而搜索场景里最常说的「我搜一下」「我查查」「我看看」一个都不在表里。
 *   另外原来还要求「整轮零工具执行」才推 —— 可她往往是看过屏幕、读过文件之后
 *   才说「我搜一下」，那条豁免正好把最常见的场景放过去了。
 *
 * 跑法：node test/promise-nudge.test.js
 */
const fs = require('fs');
const path = require('path');
const tools = require('../agent/tools.js');
const loop = require('../agent/loop.js');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

const hit = (s) => loop.looksLikePromiseOnly(s);

/* 从请求里取最后一条消息（那条推动提示就是它） */
function lastMsg(req) {
  const m = req.messages || [];
  return m[m.length - 1] || { role: '', content: '' };
}

(async () => {
  /* ============================================================ 1. 判据 */
  {
    console.log('-- 判据：哪些话算「只表态、没动手」');

    const yes = [
      '我搜一下',
      '我去搜搜',
      '我上网搜一下',
      '我查一下',
      '我看看',
      '我瞅瞅',
      '让我搜一下',
      '我先搜一下',
      '我找找',
      '我先去搜一下这个问题',
      '我来搜一下',
      '稍等，我搜一下',
      '我这就搜',
      '我这就开始实现',
      '马上开始',
      '我得先搜一下现在的行情才敢说',   // 老大这次报的原话，一个字没改
      '我再翻两条看看',                 // 也是原话
      '我再翻两条',                     // 去掉「看看」也得拦住 —— 工具没有翻页这个动作
      '我再翻翻',
      '我翻两页资料看看',
    ];
    for (const s of yes) ok('要推：' + s, hit(s) === true, String(hit(s)));

    /* 这几句全是「请求老大动手」或者实质回答，推了就是瞎调工具 */
    ok('过去时，不推：我翻了翻记录，上次是 3200', hit('我翻了翻记录，上次是 3200') === false);
    ok('请求老大动手，不推：这价格你再去查查', hit('这价格你再去查查') === false);
    ok('已经拿到的结果，不推：我查到的资料说 3600 左右', hit('我查到的资料说 3600 左右') === false);
    const no = [
      '桌面上有三个文件：a.txt、b.txt、c.txt',
      '你看看这样行不行',
      '你先看看这个',
      '那个网页我打不开，返回 403',
      '好的我知道了',
      '我觉得这个方案可以，因为它的维护成本低、扩展性好，先按这个走，后面再说细节',
    ];
    for (const s of no) ok('不推：' + s, hit(s) === false, String(hit(s)));

    ok('超过 60 字的「我搜一下…」不推（那是陈述，不是表态）',
      hit('我搜一下你刚才说的那个问题，顺便把相关的几个版本号也一起确认了，然后回来把结论整理成一段话发给你，' +
          '如果有出入我再说明一下，免得你来回问好几遍。') === false);
    ok('带代码块的不推（有实质产出）',
      hit('我看看\n```js\nconst a = 1;\n```') === false);
    ok('空串不推', hit('') === false && hit('   ') === false);
  }

  /* ==================================================== 2. 装一个假工作区 */
  const dir = path.join(process.cwd(), '.test-tmp-nudge');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  tools.setWorkspace(dir);

  /* ============================== 3. 说了要搜、没搜 → 必须推一次 */
  {
    console.log('-- loop：她说「我搜一下」，一个工具都没调');
    const rounds = [];
    const notes = [];
    const out = await loop.runTurn({
      system: 'sys',
      history: [],
      approve: async () => true,
      onEvent: (k, p) => { if (k === 'tool:note') notes.push(p.text); },
      ask: async (req) => {
        rounds.push(req);
        if (rounds.length === 1) return { text: '我搜一下', toolCalls: [] };
        return { text: '搜到了三条：官网、一条新闻、一条去年的。', toolCalls: [] };
      },
    });

    ok('空承诺没被当成结论交出去 → 又问了一次', rounds.length === 2, String(rounds.length));
    const n = lastMsg(rounds[1]);
    ok('推动提示是 role:user（它要作为一句话发出去）', n.role === 'user', n.role);
    ok('推动提示点名了 web_search（不然她不知道用哪个工具）', /web_search/.test(n.content), n.content.slice(0, 60));
    ok('推动提示明说「我搜一下」不算动作', /我搜一下/.test(n.content), n.content.slice(0, 60));
    ok('第一轮的请求里没有这条提示（不是每轮都塞）',
      !rounds[0].messages.some((m) => /你上一条只是在说要做什么/.test(String(m.content || ''))));
    ok('最后交出去的是第二轮的话', /搜到了三条/.test(out.text), out.text);
    ok('界面上留了痕（tool:note）', notes.some((t) => /推她一次/.test(t)), JSON.stringify(notes));
  }

  /* ============================ 4. 推过就不再推（不许反复烧调用） */
  {
    console.log('-- loop：推了还是不动手');
    const rounds = [];
    const out = await loop.runTurn({
      system: 'sys',
      history: [],
      approve: async () => true,
      onEvent: () => {},
      ask: async (req) => {
        rounds.push(req);
        return { text: '我搜一下', toolCalls: [] };
      },
    });
    ok('最多推一次 → 一共两次调用', rounds.length === 2, String(rounds.length));
    ok('第二次仍没动手就照原样交出去（总比一片空白强）', out.text === '我搜一下', out.text);
  }

  /* ================== 5. 前面已经执行过工具，末尾的空承诺照样要推 */
  {
    console.log('-- loop：先读过文件，末尾又来一句「我搜一下」');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
    const rounds = [];
    const out = await loop.runTurn({
      system: 'sys',
      history: [],
      approve: async () => true,
      onEvent: () => {},
      ask: async (req) => {
        rounds.push(req);
        if (rounds.length === 1) {
          return {
            text: '',
            toolCalls: [{
              id: 'r1',
              type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify({ path: path.join(dir, 'a.txt') }) },
            }],
          };
        }
        if (rounds.length === 2) return { text: '我搜一下', toolCalls: [] };
        return { text: 'a.txt 里只有 hello，没别的。', toolCalls: [] };
      },
    });
    ok('前面读过文件，末尾那句空承诺照样推（旧判据在这里会放过）', rounds.length === 3, String(rounds.length));
    ok('交出去的是最后那句', /hello/.test(out.text), out.text);
  }

  /* ================================ 6. 实质回答不该被推 */
  {
    console.log('-- loop：本来就是实质回答');
    const rounds = [];
    const out = await loop.runTurn({
      system: 'sys',
      history: [],
      approve: async () => true,
      onEvent: () => {},
      ask: async (req) => {
        rounds.push(req);
        return { text: '桌面上有三个文件：a.txt、b.txt、c.txt', toolCalls: [] };
      },
    });
    ok('一次就收工（没白花第二次调用）', rounds.length === 1, String(rounds.length));
    ok('话原样交出去', /a\.txt/.test(out.text), out.text);
  }

  fs.rmSync(dir, { recursive: true, force: true });

  console.log('\n' + (bad ? 'FAILED ' + bad + ' / ' + total : 'all ' + total + ' passed'));
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.log('崩了：' + (e && e.stack || e));
  process.exit(1);
});
