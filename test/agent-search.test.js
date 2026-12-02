/* 让 agent「完整干活」这批改动的单测：不联网、不起 Electron、不花钱。
 *
 * 盯的是四件最容易「看起来能用、实际悄悄坏掉」的事：
 *   · find_files / search_files：跳过 node_modules / .git / 隐藏项 / 二进制，
 *     不碰 DENY_UNDER（AppData、.ssh），结果带行号；
 *   · read_file 的 offset/limit：大文件能分段读，行号对得上；
 *   · edit_file 的 CRLF 对齐：Windows 文件 + 模型给的 LF old_string 也能改中；
 *   · run_command 的 cwd：命令真的在指定目录里跑；
 *   · loop：上下文压缩不破坏 tool 消息的配对、临时故障会重试、吐过字就不重试。
 *
 * 跑法：node test/agent-search.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const tools = require('../agent/tools.js');
const loop = require('../agent/loop.js');

const TMP = path.join(__dirname, '..', '.tmp-agent-search-' + process.pid);
const SRC = path.join(TMP, 'src');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}
const angry = () => { throw new Error('只读工具不该找人审批'); };

function fresh() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(SRC, { recursive: true });
  fs.mkdirSync(path.join(TMP, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(TMP, '.git'), { recursive: true });
  fs.writeFileSync(path.join(SRC, 'a.js'), 'const FOO = 1;\nfunction foo() { return FOO; }\n', 'utf8');
  fs.writeFileSync(path.join(SRC, 'b.md'), '# Title\nfoo bar\n', 'utf8');
  fs.writeFileSync(path.join(TMP, 'node_modules', 'pkg', 'index.js'), 'foo\n', 'utf8');
  fs.writeFileSync(path.join(TMP, '.git', 'config'), 'foo\n', 'utf8');
  fs.writeFileSync(path.join(TMP, '.hidden.js'), 'foo\n', 'utf8');
  fs.writeFileSync(path.join(TMP, 'binary.bin'), Buffer.from([0, 102, 111, 111]), 'utf8');
  fs.writeFileSync(path.join(TMP, 'lines.txt'), 'one\ntwo\nthree', 'utf8');
  fs.writeFileSync(path.join(TMP, 'crlf.txt'), 'one\r\ntwo\r\nthree\r\n', 'utf8');
  fs.writeFileSync(path.join(SRC, 'deep.txt'),
    'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\nl11\nl12\nl13\nl14\nl15\n', 'utf8');
  /* 每行都超过 100 字：用来验证单次结果不会超过 loop 的 8000 字上限，
   * 并且返回的「第 x–y 行」和下一次 offset 是真实、连续的。 */
  fs.writeFileSync(path.join(TMP, 'long.txt'),
    Array.from({ length: 300 }, (_, i) => 'L' + (i + 1) + ' ' + 'x'.repeat(100)).join('\n'), 'utf8');
}

(async () => {
  fresh();
  tools.setWorkspace(TMP);

  /* ------------------------------------------------------ 工具表 / glob */
  {
    console.log('-- 工具表');
    const names = tools.allTools().map((t) => t.name);
    ok('有 find_files', names.indexOf('find_files') >= 0, names.join(','));
    ok('有 search_files', names.indexOf('search_files') >= 0, names.join(','));
    const ff = tools.byName('find_files');
    const sf = tools.byName('search_files');
    ok('find_files 是只读低风险', ff.risk === 'low', ff.risk);
    ok('search_files 是只读低风险', sf.risk === 'low', sf.risk);
    ok('find_files 说明里教了 pattern 怎么写', /\*\*\/\*\.js/.test(ff.description));
    ok('search_files 说明里点了「结果带行号」', /行号/.test(sf.description));

    console.log('-- glob');
    ok('**/*.js 匹配根层', tools.globToRegExp('**/*.js').test('a.js'));
    ok('**/*.js 匹配深层', tools.globToRegExp('**/*.js').test('src/x/a.js'));
    ok('**/*.js 不匹配别的后缀', !tools.globToRegExp('**/*.js').test('a.ts'));
    ok('*.md 不带斜杠 = 任意层级', tools.globToRegExp('*.md').test('docs/a.md'));
    ok('src/*.js 不串到更深的层', !tools.globToRegExp('src/*.js').test('src/a/b.js'));
    ok('src/*.js 匹配一层', tools.globToRegExp('src/*.js').test('src/a.js'));
    ok('{a,b} 花括号', tools.globToRegExp('*.{js,md}').test('x.md'));
    ok('? 只吃一个字符', tools.globToRegExp('a?.js').test('ab.js') && !tools.globToRegExp('a?.js').test('abc.js'));
  }

  /* -------------------------------------------------------- 项目规矩文件 */
  {
    console.log('-- projectRules');
    const rulesPath = path.join(TMP, 'AGENTS.md');
    fs.writeFileSync(rulesPath, '# 项目规矩\n- 包管理器用 pnpm\n', 'utf8');
    const r = tools.projectRules(TMP);
    ok('读到 AGENTS.md', r.indexOf('包管理器用 pnpm') >= 0, r);
    ok('注明来源文件', r.indexOf('AGENTS.md') >= 0, r);
    ok('加了分隔标题', r.indexOf('这个项目的规矩') >= 0, r);

    fs.writeFileSync(path.join(TMP, 'AGENTS.md'), 'x'.repeat(5000), 'utf8');
    const cut = tools.projectRules(TMP);
    ok('超长规矩被截到 4000 字左右', cut.length < 4600, cut.length);
    ok('截断时提示还能 read_file 看后面', /read_file/.test(cut), cut.slice(-80));

    fs.rmSync(rulesPath);
    ok('没有规矩文件时返回空串（老提示词不变）', tools.projectRules(TMP) === '');
    tools.setWorkspace(null);
    ok('没设工作区也不炸', tools.projectRules('') === '');
    tools.setWorkspace(TMP);   // 后面的用例还要用
  }

  /* ---------------------------------------------------------- find_files */
  {
    console.log('-- find_files');
    const r = await tools.call('find_files', JSON.stringify({ pattern: '**/*.js' }), { approve: angry });
    ok('找得到 src/a.js', r.ok && r.text.indexOf('src/a.js') >= 0, r.text);
    ok('跳过 node_modules', r.text.indexOf('node_modules') < 0, r.text);
    ok('默认跳过隐藏项', r.text.indexOf('.hidden.js') < 0, r.text);

    const all = await tools.call('find_files', JSON.stringify({ pattern: '**/*.js', all: true }), { approve: angry });
    ok('all:true 连 node_modules 一起找', all.ok && all.text.indexOf('node_modules') >= 0, all.text);
    ok('all:true 也看隐藏项', all.ok && all.text.indexOf('.hidden.js') >= 0, all.text);

    const md = await tools.call('find_files', JSON.stringify({ pattern: '*.md' }), { approve: angry });
    ok('*.md 不带斜杠也找得到 src/b.md', md.ok && md.text.indexOf('src/b.md') >= 0, md.text);

    /* 刚下载/刚生成的文件：按时间倒序 */
    const older = path.join(TMP, 'newest-a.txt');
    const newer = path.join(TMP, 'newest-b.txt');
    fs.writeFileSync(older, 'a', 'utf8');
    fs.writeFileSync(newer, 'b', 'utf8');
    const now = Date.now() / 1000;
    fs.utimesSync(older, now - 300, now - 300);
    fs.utimesSync(newer, now, now);
    const fresh = await tools.call('find_files', JSON.stringify({ pattern: 'newest-*.txt', newest: true }), { approve: angry });
    ok('newest:true 按修改时间倒序（最新的在前）',
      fresh.ok && fresh.text.indexOf('newest-b.txt') < fresh.text.indexOf('newest-a.txt'), fresh.text);
    ok('newest:true 带上修改时间', /newest-b\.txt\s+\d/.test(fresh.text), fresh.text);

    const miss = await tools.call('find_files', JSON.stringify({ pattern: '**/*.rs' }), { approve: angry });
    ok('找不到时说清楚，不是空串', miss.ok && /没找到/.test(miss.text), miss.text);

    const noPat = await tools.call('find_files', '{}', { approve: angry });
    ok('没给 pattern → 说人话', noPat.ok === false && /模式/.test(noPat.text), noPat.text);
  }

  /* -------------------------------------------------------- search_files */
  {
    console.log('-- search_files');
    const r = await tools.call('search_files', JSON.stringify({ pattern: 'foo' }), { approve: angry });
    ok('默认不分大小写：FOO 也命中', r.ok && /2 个文件里 3 处/.test(r.text), r.text);
    ok('结果按文件分组', r.text.indexOf('src/a.js') >= 0 && r.text.indexOf('src/b.md') >= 0, r.text);
    ok('结果带行号', /2: function foo/.test(r.text), r.text);
    ok('跳过 node_modules', r.text.indexOf('node_modules') < 0, r.text);
    ok('跳过隐藏文件', r.text.indexOf('.hidden.js') < 0, r.text);
    ok('跳过二进制', r.text.indexOf('binary.bin') < 0, r.text);

    const cs = await tools.call('search_files', JSON.stringify({ pattern: 'FOO', case_sensitive: true }), { approve: angry });
    ok('区分大小写时只命中 FOO', cs.ok && /1 个文件里 2 处/.test(cs.text), cs.text);

    const g = await tools.call('search_files', JSON.stringify({ pattern: 'foo', glob: '*.md' }), { approve: angry });
    ok('glob 限定只搜 md', g.ok && /1 个文件里 1 处/.test(g.text) && g.text.indexOf('src/a.js') < 0, g.text);

    const ctx = await tools.call('search_files', JSON.stringify({ pattern: 'foo bar', context: 1 }), { approve: angry });
    ok('context 带前后行', ctx.ok && /1- # Title/.test(ctx.text) && /2: foo bar/.test(ctx.text), ctx.text);

    const bin = await tools.call('search_files', JSON.stringify({ pattern: 'zzz-not-here' }), { approve: angry });
    ok('没搜到时报告跳过了二进制', bin.ok && /没搜到/.test(bin.text) && /二进制/.test(bin.text), bin.text);

    const badRe = await tools.call('search_files', JSON.stringify({ pattern: '([' }), { approve: angry });
    ok('坏正则会说人话，不抛', badRe.ok === false && /正则写错了/.test(badRe.text), badRe.text);
  }

  /* ------------------------------------------------------- read_file 分段 */
  {
    console.log('-- read_file offset/limit');
    const r = await tools.call('read_file', JSON.stringify({ path: 'lines.txt', offset: 2, limit: 1 }), {});
    ok('范围读成功', r.ok, r.text);
    ok('报总行数', /共 3 行/.test(r.text), r.text);
    ok('带对行号', /2│ two/.test(r.text), r.text);
    ok('没把范围外的行带出来', r.text.indexOf('one') < 0 && r.text.indexOf('three') < 0, r.text);
    ok('提示 old_string 不要带行号', /不要带行号/.test(r.text), r.text);

    const all = await tools.call('read_file', JSON.stringify({ path: 'lines.txt' }), {});
    ok('不传 offset 仍是原文（兼容旧行为）', all.ok && all.text.indexOf('one\ntwo\nthree') >= 0, all.text);
    ok('全文读不带行号前缀', all.text.indexOf('│') < 0, all.text);

    const tail = await tools.call('read_file', JSON.stringify({ path: 'lines.txt', offset: 9 }), {});
    ok('offset 超过总行数不崩', tail.ok && /超出文件末尾/.test(tail.text), tail.text);

    const deep = await tools.call('read_file', JSON.stringify({ path: 'src/deep.txt', offset: 11, limit: 3 }), {});
    ok('大文件从中间读', deep.ok && /11│ l11/.test(deep.text) && /13│ l13/.test(deep.text) && deep.text.indexOf('l10') < 0, deep.text);
    ok('后面还有时给下一段 offset', /offset=14/.test(deep.text), deep.text);

    const binRead = await tools.call('read_file', JSON.stringify({ path: 'binary.bin' }), {});
    ok('二进制文件如实说读不了（不喂乱码）', binRead.ok === false && /二进制/.test(binRead.text), binRead.text);
  }

  /* ------------------------------------------- read_file：单次结果的长度上限 */
  {
    console.log('-- read_file 自动少给几行，不静默截断');
    const first = await tools.call('read_file', JSON.stringify({ path: 'long.txt', offset: 1, limit: 300 }), {});
    const m = first.text.match(/第 (\d+)–(\d+) 行/);
    ok('返回真实的行范围，不假装读到 300 行', first.ok && m && Number(m[1]) === 1 && Number(m[2]) < 300,
      first.text.slice(0, 160));
    ok('单次结果不超过 loop 的 8000 字上限', first.text.length <= 8000, String(first.text.length));
    ok('末尾给出下一次 offset', m && first.text.indexOf('offset=' + (Number(m[2]) + 1)) >= 0, first.text.slice(-160));

    /* 连续读到尾：所有行号必须恰好覆盖 1..300，不能有洞、不能重复。
     * 这是「头部说读了 151–550，正文被砍掉一半」那个 bug 的回归测试。 */
    const seen = [];
    let off = 1;
    let guard = 0;
    while (off <= 300 && guard < 20) {
      const r = await tools.call('read_file', JSON.stringify({ path: 'long.txt', offset: off }), {});
      const mm = r.text.match(/第 (\d+)–(\d+) 行/);
      if (!mm) break;
      const s = Number(mm[1]);
      const e = Number(mm[2]);
      for (let i = s; i <= e; i++) seen.push(i);
      off = e + 1;
      guard++;
    }
    ok('分段读能连续覆盖 1..300 行，没有洞', seen.length === 300 &&
      seen.every((v, i) => v === i + 1), '共 ' + seen.length + ' 行，guard=' + guard);
  }

  /* ---------------------------------------------------- edit_file 的 CRLF */
  {
    console.log('-- edit_file 行尾对齐');
    const r = await tools.call('edit_file', JSON.stringify({
      path: 'crlf.txt', old_string: 'two\nthree', new_string: 'TWO\nTHREE',
    }), { approve: angry });
    ok('LF 的 old_string 能改中 CRLF 文件', r.ok && /替换 1 处/.test(r.text), r.text);
    ok('改完仍是 CRLF，没有混进裸 LF', fs.readFileSync(path.join(TMP, 'crlf.txt'), 'utf8') === 'one\r\nTWO\r\nTHREE\r\n',
      JSON.stringify(fs.readFileSync(path.join(TMP, 'crlf.txt'), 'utf8')));
    ok('返回里说了按 CRLF 匹配', /CRLF/.test(r.text), r.text);
    ok('返回了行号', /第 2 行/.test(r.text), r.text);

    const single = await tools.call('edit_file', JSON.stringify({
      path: 'lines.txt', old_string: 'two', new_string: 'TWO',
    }), { approve: angry });
    ok('单行替换不受行尾逻辑影响', single.ok && fs.readFileSync(path.join(TMP, 'lines.txt'), 'utf8') === 'one\nTWO\nthree', single.text);

    /* 混用行尾：目标那段正好是 LF，必须**先按原文精确匹配**，不能一上来就转 CRLF */
    fs.writeFileSync(path.join(TMP, 'mixed.txt'), 'one\r\ntwo\nthree\r\n', 'utf8');
    const mix = await tools.call('edit_file', JSON.stringify({
      path: 'mixed.txt', old_string: 'two\nthree', new_string: 'X',
    }), { approve: angry });
    ok('混用行尾时精确匹配优先', mix.ok && fs.readFileSync(path.join(TMP, 'mixed.txt'), 'utf8') === 'one\r\nX\r\n', mix.text);
  }

  /* --------------------------------------------------- run_command 的 cwd */
  {
    console.log('-- run_command cwd');
    const r = await tools.call('run_command', JSON.stringify({
      program: 'node', args: ['-e', 'console.log(process.cwd())'], cwd: 'src', timeout_s: 20,
    }), { approve: async () => true });
    ok('命令跑成功了', r.ok, r.text);
    ok('真的在 src 里跑', r.text.indexOf(SRC) >= 0, r.text);
    ok('没有落在工作区根目录', r.text.indexOf(TMP + '\n') < 0, r.text);

    const no = await tools.call('run_command', JSON.stringify({
      program: 'node', args: ['-e', 'console.log(1)'], cwd: 'not-here',
    }), { approve: async () => true });
    ok('cwd 不存在 → 直接报错，不跑', no.ok === false && /没有这个目录/.test(no.text), no.text);

    const file = await tools.call('run_command', JSON.stringify({
      program: 'node', args: ['-e', 'console.log(1)'], cwd: 'lines.txt',
    }), { approve: async () => true });
    ok('cwd 是文件 → 拒绝', file.ok === false && /得是目录/.test(file.text), file.text);
  }

  /* ------------------------------------------------------ 上下文压缩 */
  {
    console.log('-- loop 上下文压缩');
    const mk = () => {
      const c = [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }];
      for (let i = 0; i < 10; i += 1) {
        c.push({ role: 'assistant', content: null, tool_calls: [{ id: 'c' + i, type: 'function', function: { name: 'x', arguments: '{}' } }] });
        c.push({ role: 'tool', tool_call_id: 'c' + i, content: 'X'.repeat(5000) });
      }
      return c;
    };

    const c1 = mk();
    const r1 = loop.compactConvo(c1, 30000);
    ok('超线时确实折叠了', r1.compacted && r1.omitted === 6, JSON.stringify(r1));
    ok('消息条数没变（tool_call 和 tool 仍一一对应）', c1.length === 22, c1.length);
    ok('最旧的工具结果换成了占位', /省略/.test(c1[3].content), c1[3].content.slice(0, 60));
    ok('最近 4 条保持原文', c1[c1.length - 1].content.length === 5000, c1[c1.length - 1].content.length);
    ok('tool_call_id 原样保留', c1[3].tool_call_id === 'c0', c1[3].tool_call_id);
    ok('system / user 没被动', c1[0].content === 'S' && c1[1].content === 'U');

    const c2 = mk();
    const r2 = loop.compactConvo(c2, 10000);
    ok('压到很低时会继续截短最近的结果', r2.truncated >= 1, JSON.stringify(r2));
    ok('最新那条也被截到 2000 字上下', c2[c2.length - 1].content.length < 2200, c2[c2.length - 1].content.length);
    ok('截短后仍带省略说明', /省略/.test(c2[c2.length - 1].content));

    const c3 = [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }];
    const r3 = loop.compactConvo(c3, 30000);
    ok('没超线时一个字节都不动', !r3.compacted && c3.length === 2);
  }

  /* --------------------------------------------------------- 重试策略 */
  {
    console.log('-- loop 临时故障重试');
    let calls = 0;
    const okOut = await loop.runTurn({
      system: 'sys', history: [], retryDelayMs: 1,
      ask: async () => {
        calls += 1;
        if (calls < 3) return { text: '', toolCalls: [], error: { code: 'rate', message: '慢点' } };
        return { text: '重试成功了', toolCalls: [] };
      },
    });
    ok('429 会重试，第三次成功', calls === 3 && okOut.text === '重试成功了' && !okOut.error, calls + ' / ' + okOut.text);

    calls = 0;
    const authOut = await loop.runTurn({
      system: 'sys', history: [], retryDelayMs: 1,
      ask: async () => { calls += 1; return { text: '', toolCalls: [], error: { code: 'auth', message: 'key 不对' } }; },
    });
    ok('鉴权错误不重试', calls === 1 && authOut.error && authOut.error.code === 'auth', calls + ' / ' + JSON.stringify(authOut.error));

    calls = 0;
    const partial = await loop.runTurn({
      system: 'sys', history: [], retryDelayMs: 1,
      ask: async () => { calls += 1; return { text: '半句话', toolCalls: [], error: { code: 'network', message: '断了' } }; },
    });
    ok('已经吐过字就不重试（避免气泡重复）', calls === 1, calls);
    ok('已吐出的半句话仍然交出去', partial.text === '半句话', partial.text);

    calls = 0;
    const bounded = await loop.runTurn({
      system: 'sys', history: [], retryDelayMs: 1, maxRetries: 1,
      ask: async () => { calls += 1; return { text: '', toolCalls: [], error: { code: 'server', message: '500' } }; },
    });
    ok('重试次数有上限（maxRetries:1 → 一共 2 次）', calls === 2, calls);
    ok('最终还是失败时把错误交出去', bounded.error && bounded.error.code === 'server');
  }

  /* ------------------------------------------------------------ 收尾 */
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 删不掉不影响结论 */ }
  console.log('\n' + (total - bad) + '/' + total + ' 通过');
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error('测试自身炸了：' + ((e && e.stack) || e));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
  process.exit(1);
});
