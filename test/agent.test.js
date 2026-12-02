/* 工具系统的纯函数单测：不联网、不起 Electron、不花钱。
 *
 * 为什么这些必须单独测（probe.js 已经端到端跑过一遍了）：
 * 这里盯的是「写错了不会报错、只会悄悄变坏」的那几处 ——
 *   · 流式 tool_calls 少拼一个分片 → 模型收到残缺 JSON，白重试一次，现象上看不出原因
 *   · 黑名单漏掉一个写法（带全路径 / 大写 / .exe）→ 那道门就不存在了
 *   · 信号合并（Node 18 没有 AbortSignal.any）→ 老大的机器上点停没反应
 *
 * 跑法：node test/agent.test.js
 */
const { makeToolAccumulator } = require('../agent/stream-acc.js');
const guard = require('../agent/guard.js');
const web = require('../agent/web.js');
const loop = require('../agent/loop.js');
const exec = require('../agent/exec.js');
const fs = require('fs');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

/* ============================================================ 1. 分片拼接 */
{
  console.log('-- 流式 tool_calls 分片拼接');

  /* 真实序列：第一个分片带 id + 函数名，后面只带一小截 arguments */
  const a = makeToolAccumulator();
  a.add([{ index: 0, id: 'call_a', type: 'function', function: { name: 'run_command', arguments: '' } }]);
  a.add([{ index: 0, function: { arguments: '{"program":' } }]);
  a.add([{ index: 0, function: { arguments: '"dir","args":["/b"]}' } }]);
  const one = a.collect();
  ok('三条分片拼成一次调用', one.length === 1, JSON.stringify(one));
  ok('函数名拼对了', one[0] && one[0].function.name === 'run_command', one[0] && one[0].function.name);
  ok('id 保留了', one[0] && one[0].id === 'call_a');
  let parsed = null;
  try { parsed = JSON.parse(one[0].function.arguments); } catch (e) { /* 下面断言会报 */ }
  ok('拼出来的 arguments 是合法 JSON', parsed !== null);
  ok('JSON 里 program 对了', parsed && parsed.program === 'dir', JSON.stringify(parsed));

  /* 两个调用交错到达：index 用错就会串成一条 */
  const b = makeToolAccumulator();
  b.add([{ index: 0, id: 'x0', function: { name: 'web_fetch', arguments: '{"url":"' } }]);
  b.add([{ index: 1, id: 'x1', function: { name: 'web_search', arguments: '{"query":"' } }]);
  b.add([{ index: 1, function: { arguments: '鲸鱼"}' } }]);
  b.add([{ index: 0, function: { arguments: 'https://a.com"}' } }]);
  const two = b.collect();
  ok('两个调用分开了', two.length === 2, String(two.length));
  ok('第 1 个是 web_fetch', two[0] && two[0].function.name === 'web_fetch');
  ok('第 2 个是 web_search', two[1] && two[1].function.name === 'web_search');
  ok('第 1 个 URL 对', two[0] && /a\.com/.test(two[0].function.arguments), two[0] && two[0].function.arguments);
  ok('第 2 个中文没坏', two[1] && /鲸鱼/.test(two[1].function.arguments), two[1] && two[1].function.arguments);

  /* index 缺失按 0；一个字符都没收到时给 '{}' 而不是空串 */
  const c = makeToolAccumulator();
  c.add([{ id: 'only', function: { name: 'now' } }]);
  const three = c.collect();
  ok('没有 index 也归位到 0', three.length === 1);
  ok('arguments 空时给 {}', three[0] && three[0].function.arguments === '{}', three[0] && three[0].function.arguments);

  /* 没有工具调用时必须是空数组 —— 循环靠 length 判断"她要不要伸手" */
  const d = makeToolAccumulator();
  ok('没有调用时是空数组', Array.isArray(d.collect()) && d.collect().length === 0);
  ok('count 是 0', d.count === 0);

  /* 不存在的分片（全是 undefined）不能凭空造出调用 */
  const e = makeToolAccumulator();
  e.add([undefined, null]);
  ok('垃圾分片不产生调用', e.collect().length === 0);
}

/* ================================================================ 2. 安全闸 */
{
  console.log('-- 安全闸');

  const risk = (program, args) => guard.classify({ program, args }).risk;

  ok('format 直接拒', risk('format', ['c:']) === 'blocked');
  ok('带全路径也拒', risk('C:\\Windows\\System32\\format.exe', []) === 'blocked');
  ok('大写也拒', risk('FORMAT', []) === 'blocked');
  ok('cmd 直接拒', risk('cmd', ['/c', 'dir']) === 'blocked');
  ok('powershell 直接拒', risk('powershell', ['-c', 'x']) === 'blocked');
  ok('脚本文件拒', risk('run.bat', []) === 'blocked');

  ok('del 普通文件要问', risk('del', ['a.txt']) === 'medium');
  ok('del /f /s 直接拒', risk('del', ['/f', '/s', '/q', 'C:\\*']) === 'blocked');
  /* 2026-02 三改：删文件夹不再 blocked，改成问一声 —— 老大要的是"能删"。
     只剩"这条命令看不出删的是什么"的几种还拒。 */
  ok('rd /s /q D:\data → 问一声（以前直接拒）', risk('rd', ['/s', '/q', 'D:\data']) === 'medium');
  ok('rd /s /q 整块盘 → 直接拒', risk('rd', ['/s', '/q', 'D:\\']) === 'blocked');
  ok('rd /s 没给目标 → 直接拒', risk('rd', ['/s']) === 'blocked');
  ok('powershell Remove-Item → 问一声', risk('powershell', ['-Command', 'Remove-Item D:\data -Recurse -Force']) === 'medium');

  ok('dir 自动过', risk('dir', ['/b']) === 'low');
  ok('git status 自动过', risk('git', ['status']) === 'low');
  ok('git push 不问（2026-12 起的规矩：只有覆写和删除要问）', risk('git', ['push']) === 'low');
  ok('git branch -D 要问', risk('git', ['branch', '-D', 'main']) === 'medium');
  ok('date 不带参数只读', risk('date', []) === 'low');
  ok('date 带参数要问（它会改系统时间）', risk('date', ['2020-01-01']) === 'medium');
  ok('node -v 只读', risk('node', ['-v']) === 'low');
  ok('node 跑脚本要问', risk('node', ['app.js']) === 'medium');

  /* 进 cmd 的通道：参数里不许有元字符 */
  ok('& 拼接被拒', risk('dir', ['x&format c:']) === 'blocked');
  ok('| 管道被拒', risk('dir', ['x|whoami']) === 'blocked');
  ok('% 变量被拒', risk('dir', ['%PATH%']) === 'blocked');
  ok('> 重定向被拒', risk('echo', ['a>b']) === 'blocked');

  /* direct 通道不经过 shell，所以元字符只是普通字符 —— 但 "跑 node 等于跑任意代码"，
   * 它仍然是 medium（要老大点头），只是不该被当成注入而 blocked */
  const directRisk = risk('node', ['-e', 'a&&b']);
  ok('直接跑的通道不因元字符被拦（它不是 shell）', directRisk === 'low', directRisk);
  ok('纯计算的内联代码不弹窗', risk('node', ['-e', 'console.log(1+1)']) === 'low');
  ok('碰文件的内联代码照样要问', risk('node', ['-e', "require('fs').unlinkSync('a')"]) === 'medium');
  ok('内联代码里的子进程也要问', risk('node', ['-e', "require('child_process').exec('calc')"]) === 'medium');

  /* 2026-11 简化：常用只读命令放行、curl/wget 降成问一次、打开网址走 explorer/start 安全分支 */
  ok('curl 只问一次（不再直接拒）', risk('curl', ['https://example.com']) === 'medium');
  ok('wget 只问一次', risk('wget', ['https://example.com']) === 'medium');
  ok('findstr 只读免问', risk('findstr', ['/s', 'foo', '*.js']) === 'low');
  ok('tree 只读免问', risk('tree', ['/f']) === 'low');
  ok('ping 只读免问', risk('ping', ['127.0.0.1']) === 'low');
  ok('nslookup 只读免问', risk('nslookup', ['example.com']) === 'low');
  ok('netstat 只读免问', risk('netstat', []) === 'low');
  ok('set 只读免问', risk('set', []) === 'low');
  ok('explorer 打开文件夹免问', risk('explorer', [process.cwd()]) === 'low');
  ok('explorer 打开网址免问', risk('explorer', ['https://example.com']) === 'low');
  ok('explorer 打开文件要问', risk('explorer', ['package.json']) === 'medium');
  ok('start 一个网址免问', risk('start', ['https://example.com']) === 'low');
  ok('start "" 网址免问（cmd 常见写法）', risk('start', ['', 'https://example.com']) === 'low');
  ok('start 启动程序仍然拒', risk('start', ['notepad.exe']) === 'blocked');

  /* 环境白名单：key 必须不带出去 */
  const env = guard.buildEnv({ PATH: 'x', DEEPSEEK_API_KEY: 'sk-secret', HOME: 'h' });
  ok('env 不带 DEEPSEEK_API_KEY', env.DEEPSEEK_API_KEY === undefined);
  ok('env 保留了 PATH', env.PATH === 'x');
  ok('env 加了 NO_COLOR', env.NO_COLOR === '1');

  /* 路径判定 —— 2026-11 起全盘放开，不再夹在根目录里。
   * 这里守两件事：① 任意盘任意路径都放行（包括跳出根、包括别的盘符）
   *              ② DENY_UNDER 那几个密钥目录**仍然拦**，而且是在任意深度上拦。 */
  const inside = guard.resolveInside('D:\\work', 'a/b.txt');
  ok('路径：相对路径仍从根算起', /a[\\/]b\.txt$/.test(inside), inside);

  let threw = false;
  let escaped = '';
  try { escaped = guard.resolveInside('D:\\work', '..\\..\\windows\\system32'); } catch (e) { threw = true; }
  ok('路径：跳出根目录不再拒（全盘放开）', !threw, escaped);

  threw = false;
  try { guard.resolveInside('D:\\work', 'E:\\别的地方\\x.txt'); } catch (e) { threw = true; }
  ok('路径：别的盘符也放行', !threw);

  threw = false;
  try { guard.resolveInside('D:\\work', 'C:\\Users\\someone\\AppData\\Roaming\\x.json'); } catch (e) { threw = true; }
  ok('路径：深处的 AppData 仍然拦（不能只看第一段）', threw);

  threw = false;
  try { guard.resolveInside('D:\\work', '.ssh\\id_rsa'); } catch (e) { threw = true; }
  ok('路径：.ssh 仍然拦', threw);

  threw = false;
  try { guard.resolveInside('D:\\work', 'C:\\Users\\someone\\NTUSER.DAT'); } catch (e) { threw = true; }
  ok('路径：NTUSER.DAT 大小写都算，仍然拦', threw);

  threw = false;
  try { guard.resolveInside('D:\\work', 'appdata-笔记.txt'); } catch (e) { threw = true; }
  ok('路径：名字里带 appdata 的普通文件不误伤', !threw);

  threw = false;
  try { guard.resolveInside(null, 'C:\\anywhere\\a.md'); } catch (e) { threw = true; }
  ok('路径：没设工作区也能读写绝对路径', !threw);
}

/* ========================================================== 3. 信号合并 */
{
  console.log('-- 信号合并（Node 18 没有 AbortSignal.any，所以是手写的）');

  const a = new AbortController();
  const m = loop.mergeSignals([a.signal]);
  ok('初始没中止', m.signal.aborted === false);
  a.abort();
  ok('其中一个中止，合并的也跟着中止', m.signal.aborted === true);
  m.cleanup();

  const b = new AbortController();
  b.abort();
  const m2 = loop.mergeSignals([null, b.signal]);
  ok('已经中止的信号能立刻传导', m2.signal.aborted === true);
  m2.cleanup();

  const m3 = loop.mergeSignals([]);
  ok('空列表也能用（永不中止）', m3.signal.aborted === false);
  m3.cleanup();

  /* 老大的机器上这一条要是 throw，点「停」就完全没反应 */
  let typeErr = null;
  try { loop.mergeSignals([a.signal, b.signal, undefined]); } catch (e) { typeErr = e; }
  ok('多个 + undefined 也不炸', typeErr === null, typeErr && String(typeErr.message));
}

/* ============================================================ 4. 兜底 id */
{
  console.log('-- tool_call 没有 id 时');
  const c = loop.ensureCallId({ function: { name: 'x', arguments: '{}' } }, 2, 1);
  ok('会兜一个 id', typeof c.id === 'string' && c.id.length > 0, c.id);
  ok('兜的 id 带步骤和序号（便于查）', c.id === 'call_2_1', c.id);
  ok('name 保留', c.function.name === 'x');
  const keep = loop.ensureCallId({ id: 'real', function: { name: 'y' } }, 1, 0);
  ok('有 id 就不动它', keep.id === 'real');
  ok('arguments 缺失给 {}', keep.function.arguments === '{}', keep.function.arguments);
}

/* ============================================================ 5. 正文提取 */
{
  console.log('-- 网页正文');
  ok('去标签', web.htmlToText('<p>你好</p><p>世界</p>') === '你好\n世界');
  ok('实体解码', web.htmlToText('a&amp;b&#65;c&nbsp;d') === 'a&bAc d');
  ok('script 丢', web.htmlToText('<script>alert(1)</script>正文') === '正文');
  ok('注释丢', web.htmlToText('前<!-- x -->后') === '前后');
  ok('乱码数字实体不炸', typeof web.htmlToText('&#999999999;') === 'string');
  ok('取标题', web.pickTitle('<title> 标题 在这 </title>') === '标题 在这');
  ok('解 ddg 跳转', web.unwrapDdg('//duckduckgo.com/l/?uddg=https%3A%2F%2Fx.com%2Fa&rut=1') === 'https://x.com/a');
}

/* ========================================================== 6. 引号规则 */
{
  console.log('-- shellwrap 的引号规则（踩了两次坑才定下来）');
  const sp = exec.buildSpawn({ program: 'dir', args: ['/b'], mode: 'shellwrap' });
  const line = sp.argv[2];
  ok('开关不加引号', line.indexOf('"/b"') < 0, line);
  ok('程序名不加引号', line.indexOf('"dir"') < 0, line);
  ok('带代码页切换', /chcp 65001/.test(line), line);
  ok('开了 verbatim', sp.verbatim === true);

  const sp2 = exec.buildSpawn({ program: 'dir', args: ['My Documents'], mode: 'shellwrap' });
  ok('含空格的参数加引号', sp2.argv[2].indexOf('"My Documents"') >= 0, sp2.argv[2]);

  const sp3 = exec.buildSpawn({ program: 'node', args: ['-v'], mode: 'direct' });
  ok('direct 通道不开 verbatim', sp3.verbatim === false);
  ok('direct 通道程序名原样', sp3.file === 'node');
  ok('direct 通道参数原样', sp3.argv[0] === '-v');
}

/* =============================================== 7. write_file 分片写
 *
 * 老大反馈「让她写文件，她老说会被截断」。根因是写文件的整份内容算在
 * tool_calls 的 arguments 里、一起吃 max_tokens —— 额度不够就从中间掐断，
 * 拼出来是残 JSON，模型只看到「参数不合法」，于是以为是自己写错，反复试、
 * 反复被掐，最后摆烂说「这个文件会被截断」。
 *
 * 两侧的修法：额度 1500→8192（见 main.js），加上这里测的 append 分片写。
 */
(async () => {
  {
    console.log('-- write_file：长文件分片写');
    const tools = require('../agent/tools.js');
    const os = require('os');
    const pathm = require('path');
    /* 注意：不能用 os.tmpdir() —— 它在 AppData 下，被 guard 的 DENY_UNDER 挡着，
       这是**故意的**（那里面是配置和密钥）。测试就在项目目录里建临时夹。 */
    const dir = pathm.join(process.cwd(), '.test-tmp-wf');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    tools.setWorkspace(dir);
    const p = pathm.join(dir, 'big.html');

    const r1 = await tools.call('write_file', JSON.stringify({ path: p, content: '<html>前半段' }));
    ok('第一段：已新建', r1.ok && /已新建/.test(r1.text), r1.text);

    const r2 = await tools.call('write_file', JSON.stringify({ path: p, content: '后半段</html>', append: true }));
    ok('第二段：已追加（不是覆盖）', r2.ok && /已追加/.test(r2.text), r2.text);
    ok('两段拼起来是一整份',
      fs.readFileSync(p, 'utf8') === '<html>前半段后半段</html>',
      JSON.stringify(fs.readFileSync(p, 'utf8')));

    const p2 = pathm.join(dir, 'never.html');
    const r3 = await tools.call('write_file', JSON.stringify({ path: p2, content: 'x', append: true }));
    ok('append 到不存在的文件：报错而不是默默新建', !r3.ok && /不存在/.test(r3.text), r3.text);
    ok('而且真的没建出文件', !fs.existsSync(p2));

    const r4 = await tools.call('write_file', JSON.stringify({ path: p, content: '整份重写' }), {
      approve: async () => true,
    });
    ok('不带 append 仍然是覆盖（老大点头之后）', r4.ok && /已覆盖/.test(r4.text), r4.text);
    ok('覆盖后只剩新内容', fs.readFileSync(p, 'utf8') === '整份重写');

    /* 2026-12 的规矩：覆盖已有文件要先问。没人可问 → fail closed，不动它。 */
    const noAsk = await tools.call('write_file', JSON.stringify({ path: p, content: '不该写进去' }), {});
    ok('没人可问时不覆盖', !noAsk.ok && /没动它/.test(noAsk.text), noAsk.text);
    ok('文件还是老内容', fs.readFileSync(p, 'utf8') === '整份重写');

    const denied = await tools.call('write_file', JSON.stringify({ path: p, content: '老大不同意的' }), {
      approve: async () => false,
    });
    ok('老大拒绝时不覆盖', !denied.ok, denied.text);
    ok('被拒之后文件仍然没变', fs.readFileSync(p, 'utf8') === '整份重写');
  }

  /* ============================================ 8. loop：被截断的那一轮不执行
   *
   * 掐断时 arguments 是残 JSON。以前会照常拿去执行 → tools.call 的 JSON.parse 失败
   * → 模型收到「参数不是合法 JSON」→ 它以为是自己的锅，原样重发 → 又被掐断。
   * 现在要：不执行、明确说「是被长度限制了」、并给一次分片写的机会。
   */
  {
    console.log('-- loop：输出被截断时');
    const tools = require('../agent/tools.js');
    const os = require('os');
    const pathm = require('path');
    const dir = pathm.join(process.cwd(), '.test-tmp-tr');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    tools.setWorkspace(dir);
    const target = pathm.join(dir, 'half.html');

    const full = JSON.stringify({ path: target, content: '这份内容本来很长很长' });
    const cut = full.slice(0, Math.max(10, full.length - 6));   // 模拟被 max_tokens 掐掉尾巴

    const askedRounds = [];
    const out = await loop.runTurn({
      system: 'sys',
      history: [],
      approve: async () => true,
      onEvent: () => {},
      ask: async (req) => {
        askedRounds.push(req);
        if (askedRounds.length === 1) {
          return {
            text: '',
            truncated: true,                       // ← deepseek.js 从 finish_reason==='length' 传下来的
            toolCalls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: cut } }],
          };
        }
        return { text: '我分段写好了', toolCalls: [], aborted: false };
      },
    });

    ok('残缺的那次调用没有被执行（文件没被写坏）', !fs.existsSync(target));
    ok('给模型重新来过的机会 → 一共问了 2 轮', askedRounds.length === 2, String(askedRounds.length));

    const toolMsg = askedRounds[1].messages.filter((m) => m.role === 'tool');
    ok('回给模型的 tool 消息说清了是「截断」',
      toolMsg.length === 1 && /截断/.test(toolMsg[0].content),
      toolMsg[0] && toolMsg[0].content.slice(0, 50));
    ok('并且教了怎么分片写', toolMsg.length === 1 && /append/.test(toolMsg[0].content));
    ok('tool_call_id 对得上（不然上游直接 400）',
      toolMsg.length === 1 && toolMsg[0].tool_call_id === 'c1',
      toolMsg[0] && toolMsg[0].tool_call_id);
    ok('最终交出了她的话', out.text === '我分段写好了', out.text);
    ok('toolLog 里留了痕（方便排查）',
      out.toolLog.length === 1 && /截断/.test(out.toolLog[0].text),
      JSON.stringify(out.toolLog));
  }

  console.log('\n' + (bad ? 'FAILED ' + bad + ' / ' + total : 'all ' + total + ' passed'));
  process.exit(bad ? 1 : 0);
})();
