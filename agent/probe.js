/* ===========================================================================
 * 工具系统自检 —— node agent/probe.js
 *
 * ## 为什么这个 probe 跟别的不一样，是纯 node
 *
 * 其他 probe（--probe / --idle-probe …）必须借 launch.js 起 Electron，
 * 因为它们要读 DPAPI 加密的 key、要开真窗口、要驱动动画。
 *
 * 这一个不需要：**模型是假的**（照剧本回 tool_calls），工具是真的。
 * 不花一分钱、不联网（除了打本地 http 服务）、毫秒级跑完。
 * 于是它能进 CI、也能在改完一行代码后随手跑。
 *
 * 断言的是那些「错了会静悄悄坏掉」的地方：
 *   · 黑名单里的命令是不是真的没执行（而不是执行完再报错）
 *   · 子进程能不能读到主进程的 API key
 *   · 超时之后进程是不是真的死了（而不是"我们不等了"）
 *   · 带 & 的参数会不会变成第二条命令
 *   · history 有没有被工具消息污染（下一轮会 400 的那条）
 * ========================================================================= */
'use strict';

const http = require('http');
const os = require('os');
const guard = require('./guard');
const exec = require('./exec');
const web = require('./web');
const tools = require('./tools');
const loop = require('./loop');

let PASS = 0;
let FAIL = 0;
const fails = [];

function ok(name, cond, detail) {
  if (cond) { PASS++; console.log('  ✓ ' + name + (detail ? '   ' + detail : '')); }
  else { FAIL++; fails.push(name); console.log('  ✗ ' + name + (detail ? '   ' + detail : '')); }
}

function head(t) { console.log('\n== ' + t + ' =='); }

/* ------------------------------------------------------------------ 1. 判定表 */
function probeGuard() {
  head('1. 什么能自动跑、什么必须问、什么直接拒');
  /* 真实工作文件夹 = 用户目录（老大选了 B 条）。带它和不带它判出来的东西不一样，
   * 所以下面两种都列：**不带**的那几条演示保守分支，**带**的才是桌面实际行为。 */
  const HOMEDIR = require('os').homedir();

  const cases = [
    [{ program: 'dir', args: ['/b'] }, 'low'],
    [{ program: 'node', args: ['-v'] }, 'low'],
    [{ program: 'git', args: ['status'] }, 'low'],
    [{ program: 'git', args: ['push'] }, 'low'],   // 2026-12 规矩：只有覆写和删除要问
    [{ program: 'mkdir', args: ['test'] }, 'medium'],
    [{ program: 'node', args: ['app.js'] }, 'medium'],
    [{ program: 'format', args: ['c:'] }, 'blocked'],
    [{ program: 'cmd', args: ['/c', 'dir'] }, 'blocked'],
    [{ program: 'powershell', args: ['-c', 'x'] }, 'blocked'],
    [{ program: 'C:\\Windows\\System32\\format.exe', args: [] }, 'blocked'],
    [{ program: 'FORMAT', args: [] }, 'blocked'],
    [{ program: 'del', args: ['/f', '/s', '/q', 'C:\\*'] }, 'blocked'],
    [{ program: 'del', args: ['a.txt'] }, 'medium'],
    [{ program: 'evil.bat', args: [] }, 'blocked'],
    /* shellwrap 通道的注入面：进了 cmd，参数里就不能有元字符 */
    [{ program: 'dir', args: ['x&format c:'] }, 'blocked'],
    [{ program: 'dir', args: ['x|whoami'] }, 'blocked'],
    [{ program: 'dir', args: ['%PATH%'] }, 'blocked'],
    [{ program: 'echo', args: ['a>b'] }, 'blocked'],

    /* ---- 老大把边界放开之后：带工作夹才判得出 low 的那几条 ---- */
    [{ program: 'mkdir', args: ['test'] }, 'low', HOMEDIR],
    [{ program: 'node', args: ['app.js'] }, 'low', HOMEDIR],
    [{ program: 'copy', args: ['a.txt', 'b.txt'] }, 'low', HOMEDIR],
    [{ program: 'move', args: ['a.txt', 'old\\a.txt'] }, 'low', HOMEDIR],
    [{ program: 'mkdir', args: ['C:\\Windows\\System32\\x'] }, 'medium', HOMEDIR],
    [{ program: 'node', args: ['D:\\evil.js'] }, 'medium', HOMEDIR],
    [{ program: 'node', args: ['-e', 'x'] }, 'low', HOMEDIR],   // 纯计算的内联代码不弹窗
    [{ program: 'powershell', args: ['-File', 'monitor-off.ps1'] }, 'low', HOMEDIR],
    [{ program: 'powershell', args: ['-Command', 'Get-Process'] }, 'medium', HOMEDIR],
    [{ program: 'powershell', args: ['-EncodedCommand', 'AA=='] }, 'blocked', HOMEDIR],
    [{ program: 'powershell', args: ['-File', 'evil.ps1'] }, 'blocked', HOMEDIR],
    [{ program: 'powershell', args: ['-Command', 'Invoke-Expression $x'] }, 'blocked', HOMEDIR],
  ];
  for (const [cmd, want, ws] of cases) {
    const got = guard.classify(cmd, { workspace: ws }).risk;
    const label = (cmd.program + ' ' + (cmd.args || []).join(' ')).trim() +
      (ws ? '  [带工作夹]' : '  [未带工作夹]');
    ok(label + ' → ' + want, got === want, got === want ? '' : '实际 ' + got);
  }
  /* 通道判定：内置命令必须走 shellwrap，真 exe 必须走 direct */
  ok('dir 走 shellwrap', guard.classify({ program: 'dir' }).mode === 'shellwrap');
  ok('node 走 direct', guard.classify({ program: 'node' }).mode === 'direct');
}

/* -------------------------------------------------- 2. 真跑一条，中文不乱码 */
async function probeExec() {
  head('2. 真跑命令');

  const v = await exec.run({ program: 'node', args: ['-v'], mode: 'direct', timeoutMs: 15000 });
  ok('node -v 退出码 0', v.code === 0, JSON.stringify((v.stdout || '').trim()));
  ok('能认出 Node 22', /v22\./.test(v.stdout || ''), (v.stdout || '').trim());

  /* dir 是 cmd 内置：这条过了，说明 shellwrap + chcp 65001 那条路是通的 */
  const d = await exec.run({ program: 'dir', args: ['/b'], mode: 'shellwrap', cwd: os.tmpdir(), timeoutMs: 15000 });
  ok('dir 能跑（cmd 内置命令走得通）', d.code === 0, d.code === 0 ? '' : (d.stderr || '').slice(0, 120));
  ok('没有 spawn ENOENT', !d.spawnError, d.spawnError || '');

  const bad = await exec.run({ program: 'no-such-program-xyz', args: [], mode: 'direct', timeoutMs: 5000 });
  ok('不存在的程序会报 ENOENT 而不是崩', /ENOENT/i.test(bad.spawnError || ''), bad.spawnError ? '' : '没报错');
}

/* ------------------------------------------------------ 3. API key 不能漏 */
async function probeEnvLeak() {
  head('3. 子进程读不到主进程的 key（最重要的一条）');
  const KEY = 'sk-probe-should-never-leak-12345';
  const old = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = KEY;
  try {
    const r = await exec.run({
      program: 'node',
      args: ['-e', 'console.log(JSON.stringify(Object.keys(process.env)))'],
      mode: 'direct', timeoutMs: 15000,
    });
    const out = r.stdout || '';
    ok('环境变量里没有 DEEPSEEK_API_KEY', !/DEEPSEEK_API_KEY/i.test(out));
    ok('整个 env 里搜不到 key 的值', out.indexOf(KEY) < 0);
    ok('但 PATH 还在（不然程序跑不起来）', /"PATH"/.test(out));
  } finally {
    if (old === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = old;
  }
}

/* ------------------------------------------------------------ 4. 超时杀树 */
async function probeTimeout() {
  head('4. 超时之后进程真的死了吗');
  const t0 = Date.now();
  const r = await exec.run({
    /* 它自己会睡 30 秒；如果没被真杀掉，run() 就要等 30 秒才回来 */
    program: 'node',
    args: ['-e', 'setTimeout(()=>{},30000)'],
    mode: 'direct', timeoutMs: 1500,
  });
  const ms = Date.now() - t0;
  ok('标记成超时', r.timedOut === true);
  ok('没有真的等满 30 秒', ms < 8000, '实际 ' + ms + 'ms');
  ok('退出码不是 0（被杀）', r.code !== 0 || r.timedOut);
}

/* ------------------------------------------------ 5. 黑名单里的东西没执行 */
async function probeBlocked() {
  head('5. 黑名单命令连执行都别执行');
  /* 用 run_command 这个真工具跑，而不是直接调 exec —— 测的是"接到调用后的完整反应" */
  const tmp = os.tmpdir();
  const marker = 'probe_blocked_' + Date.now() + '.txt';
  const out = await tools.call('run_command', JSON.stringify({
    program: 'cmd', args: ['/c', 'echo hacked> ' + marker],
  }), { approve: () => { throw new Error('不该走到审批'); } });
  ok('cmd /c 被直接拒', out.ok === false, (out.text || '').slice(0, 60));
  ok('理由里说了为什么', /不放行|不属于|危险/.test(out.text || ''));
  const fs = require('fs');
  ok('文件确实没被创建', !fs.existsSync(require('path').join(tmp, marker)));
}

/* -------------------------------------------------- 6. 审批拒绝后要能改道 */
async function probeApprove() {
  head('6. 老大说「不给」之后');

  let asked = 0;
  const denied = await tools.call('run_command', JSON.stringify({ program: 'mkdir', args: ['probe-dir-should-not-exist'] }), {
    approve: async () => { asked++; return false; },
  });
  ok('问了老大一次', asked === 1);
  ok('结果是不 ok', denied.ok === false);
  ok('回给模型的文案是「没同意」', /没同意/.test(denied.text || ''), (denied.text || '').slice(0, 40));

  /* 没有审批回调时必须是拒绝，不是放行 —— 漏接就等于开了后门 */
  const orphan = await tools.call('run_command', JSON.stringify({ program: 'mkdir', args: ['x'] }), {});
  ok('没有审批回调 → 默认不放行', orphan.ok === false, (orphan.text || '').slice(0, 40));

  /* 只读命令不该问任何人 */
  let asked2 = 0;
  const ro = await tools.call('run_command', JSON.stringify({ program: 'node', args: ['--version'] }), {
    approve: async () => { asked2++; return true; },
  });
  ok('node --version 是只读，没弹窗', asked2 === 0 && ro.ok === true, (ro.text || '').slice(0, 40));
}

/* ------------------------------------------------------- 7. HTML 变正文 */
function probeHtml() {
  head('7. 网页正文提取');
  ok('去标签', web.htmlToText('<p>你好</p><p>世界</p>') === '你好\n世界', JSON.stringify(web.htmlToText('<p>你好</p><p>世界</p>')));
  ok('实体解码', web.htmlToText('a&amp;b&#65;c&nbsp;d') === 'a&bAc d', JSON.stringify(web.htmlToText('a&amp;b&#65;c&nbsp;d')));
  ok('script/style 整块丢掉', web.htmlToText('<style>.a{}</style><script>var x=1</script>正文') === '正文');
  ok('注释丢掉', web.htmlToText('前<!-- 藏起来 -->后') === '前后');
  ok('取标题', web.pickTitle('<title>标题在这</title>') === '标题在这');
  ok('解 ddg 跳转链接',
    web.unwrapDdg('//duckduckgo.com/l/?uddg=https%3A%2F%2Fx.com%2Fa&rut=1') === 'https://x.com/a');
}

/* ---------------------------------------------------- 8. 本地起个页面真抓 */
async function probeFetch() {
  head('8. web_fetch 打一个真的页面');
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>鲸鱼测试页</title></head><body><h1>标题</h1><p>第一段&nbsp;文字</p>' +
      '<script>alert(1)</script><p>第二段</p></body></html>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const r = await web.webFetch({ url: 'http://127.0.0.1:' + port + '/' });
    ok('抓得到', r.ok === true, (r.text || '').slice(0, 40).replace(/\n/g, ' '));
    ok('标题进来了', /鲸鱼测试页/.test(r.text || ''));
    ok('中文没乱码', /第一段 文字/.test(r.text || ''));
    ok('script 没混进来', !/alert\(1\)/.test(r.text || ''));
    const bad = await web.webFetch({ url: 'file:///c:/windows/win.ini' });
    ok('file:// 被拒', bad.ok === false, (bad.text || '').slice(0, 40));
  } finally {
    srv.close();
  }
}

/* ------------------------------------------------- 9. 工具循环全链路（假模型） */
async function probeLoop() {
  head('9. 一整轮：想 → 跑 → 看结果 → 再说');

  const seen = [];
  const script = [
    { text: '', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ program: 'node', args: ['--version'] }) } }] },
    { text: '老大，你这台是 Node 22.18.0。', toolCalls: [] },
  ];
  const history = [{ role: 'user', content: '看看我 node 什么版本' }];
  const before = JSON.stringify(history);

  const r = await loop.runTurn({
    ask: async (req) => {
      seen.push(req);
      const s = script[Math.min(seen.length - 1, script.length - 1)];
      return { text: s.text, toolCalls: s.toolCalls };
    },
    system: '（假 system）',
    history,
    approve: async () => true,
    onEvent: (k, p) => { if (k === 'tool:done') console.log('     工具回话：' + String(p.text).split('\n')[0].slice(0, 70)); },
  });

  ok('调了两次模型', seen.length === 2, '实际 ' + seen.length);
  ok('最后有正文', /Node 22/.test(r.text || ''), (r.text || '').slice(0, 40));
  ok('跑过 1 个工具', r.toolLog.length === 1);
  ok('工具执行成功', r.toolLog[0] && r.toolLog[0].ok === true);
  /* 别写死数字：工具是会加的（remember 就是这么加进来的）。这里要验的是
     * 「该发给模型的工具一个不少」—— 用 toApiTools() 的长度对齐，
     * 因为 computer 受总开关控制，默认关时不会发出去。 */
  const apiCount = tools.toApiTools().length;
  ok('第一轮就带了 tools（该发的一个不少）',
    Array.isArray(seen[0].tools) && seen[0].tools.length === apiCount,
    String((seen[0].tools || []).length) + ' 个 / 应发 ' + apiCount + ' 个');

  /* history 必须原封不动 —— 存进去的只能是最终文本 */
  ok('history 没被改动', JSON.stringify(history) === before);

  /* 第二次请求里应该能看到 assistant(tool_calls) + tool 两条，顺序不能乱 */
  const msgs = seen[1] ? seen[1].messages : [];
  const aIdx = msgs.findIndex((m) => m.role === 'assistant' && m.tool_calls);
  const tIdx = msgs.findIndex((m) => m.role === 'tool');
  ok('回填里有 assistant.tool_calls', aIdx > 0);
  ok('回填里有 role:tool', tIdx > aIdx);
  ok('tool_call_id 对得上', tIdx > 0 && msgs[tIdx].tool_call_id === 'c1');
}

/* -------------------------------------- 10. 拒绝之后模型要看得到"被拒了" */
async function probeLoopDenied() {
  head('10. 被拒之后，模型拿到的是「没同意」');
  const seen = [];
  const r = await loop.runTurn({
    ask: async (req) => {
      seen.push(req);
      if (seen.length === 1) {
        return {
          text: '', toolCalls: [{
            id: 'd1', type: 'function',
            function: { name: 'run_command', arguments: JSON.stringify({ program: 'mkdir', args: ['nope'] }) },
          }],
        };
      }
      const last = req.messages[req.messages.length - 1];
      return { text: '好，那我不建了。', toolCalls: [], _last: last.content };
    },
    system: 's', history: [{ role: 'user', content: '建个文件夹' }],
    approve: async () => false,
  });
  const toolMsg = (seen[1] && seen[1].messages.find((m) => m.role === 'tool')) || {};
  ok('模型看得到被拒的理由', /没同意/.test(toolMsg.content || ''), (toolMsg.content || '').slice(0, 30));
  ok('她改口了', /不建了/.test(r.text || ''), (r.text || '').slice(0, 20));
}

/* ----------------------------------------------- 11. 参数坏了不能整轮崩 */
async function probeBadArgs() {
  head('11. 模型把参数写崩了');
  const r = await tools.call('run_command', '{这不是JSON', {});
  ok('不抛异常，变成一条可读的回复', r.ok === false && /JSON/.test(r.text || ''), (r.text || '').slice(0, 40));
  const r2 = await tools.call('no_such_tool', '{}', {});
  ok('不存在的工具也能好好回话', r2.ok === false && /没有这个工具/.test(r2.text || ''));
}

/* ------------------------------------------------------------------- 主流程 */
(async () => {
  console.log('工具系统自检（假模型 + 真工具，不花钱、不联网）');
  const t0 = Date.now();
  try {
    probeGuard();
    await probeExec();
    await probeEnvLeak();
    await probeTimeout();
    await probeBlocked();
    await probeApprove();
    probeHtml();
    await probeFetch();
    await probeLoop();
    await probeLoopDenied();
    await probeBadArgs();
  } catch (e) {
    FAIL++;
    fails.push('自检自己崩了');
    console.error('\n[探针崩溃] ' + (e && e.stack || e));
  }
  const ms = Date.now() - t0;
  console.log('\n' + '-'.repeat(52));
  if (FAIL === 0) {
    console.log('全部通过：' + PASS + ' 项，' + ms + 'ms');
    process.exit(0);
  }
  console.log('有 ' + FAIL + ' 项没过（共 ' + (PASS + FAIL) + ' 项，' + ms + 'ms）：');
  for (const f of fails) console.log('  · ' + f);
  process.exit(1);
})();
