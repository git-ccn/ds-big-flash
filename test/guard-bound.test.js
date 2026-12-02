/* 边界单测 —— 老大把执行边界放开（五条全选）之后的形状。
 *
 * 为什么单独一个文件而不是塞进 agent.test.js：
 * 那个文件盯的是"写错了不会报错、只会悄悄变坏"的底层（分片拼接、信号合并）；
 * 这个文件盯的是**策略**——哪些免问、哪些要点头、哪些一律拒。
 * 策略会随着老大的容忍度变，分开改不容易碰到不该碰的东西。
 *
 * 跑法：node test/guard-bound.test.js
 */
'use strict';
const fs = require('fs');
const g = require('../agent/guard.js');

/* 真实的 workspace：用户目录（老大选了 B 条，从桌面扩到这里） */
const WS = 'C:\\Users\\qgsb-';
const r = (program, args) => g.classify({ program, args }, { workspace: WS });
const R = (program, args) => r(program, args).risk;

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

/* ------------------------------------------------- A. 动手类免问，但限界内 */
{
  console.log('-- A. mkdir / copy / move：界内免问，出界要点头');

  ok('mkdir 在工作夹里 → low', R('mkdir', ['项目']) === 'low', r('mkdir', ['项目']).why);
  ok('md 别名一样', R('md', ['a']) === 'low');
  ok('mkdir 跑到系统盘 → medium', R('mkdir', ['C:\\Windows\\System32\\x']) === 'medium');
  ok('mkdir 用 .. 越界 → medium', R('mkdir', ['..\\..\\Windows\\x']) === 'medium');
  ok('mkdir 绝对路径在里面 → low', R('mkdir', ['C:\\Users\\qgsb-\\新文件夹']) === 'low');

  ok('copy 两端都在里面 → low', R('copy', ['a.txt', 'b.txt']) === 'low');
  ok('copy 带 /y 开关也认路径', R('copy', ['/y', 'a.txt', 'b.txt']) === 'low',
    r('copy', ['/y', 'a.txt', 'b.txt']).why);
  ok('copy 目标出界 → medium', R('copy', ['a.txt', 'D:\\x\\b.txt']) === 'medium');
  ok('move 源出界 → medium', R('move', ['C:\\Windows\\x.txt', 'y.txt']) === 'medium');
  ok('move 两端都在 → low', R('move', ['a.txt', '旧\\a.txt']) === 'low');

  /* 删文件仍然只是"问一声"。带 /s /q 的那一种见 C 段（2026-02 老大放开了界内） */
  ok('del 仍然要问', R('del', ['a.txt']) === 'medium');

  /* 没传 workspace 时必须保守：不能因为"不知道在哪"就免问 */
  ok('不传 workspace 时 mkdir 不放行', g.classify({ program: 'mkdir', args: ['a'] }).risk === 'medium');
}

/* --------------------------------------- C. 删文件夹：删哪都行，问一声
 *
 * 这段改过三次，每次都是被"删不掉"逼出来的：
 *   一改：`rd /s /q` 一律 blocked → 界内问一声（工作夹外仍然删不了）
 *   三改（现在）：老大原话「不要固定在工作区了，删除权限给出来，别再设那么多限制」。
 *     要删的是 D:\company\ai-agentDemo\new1\cli，而工作夹是 C:\Users\qgsb-，
 *     「界外硬拒」让他只听到「你自己右键删」—— 严过头等于功能不存在。
 *     现在目标在哪个盘都问一声；只剩三条是拒，且都不是"权限"，是
 *     "这条命令看不出删的是什么"：没给目标 / 通配符 / 整盘或整个用户目录。
 */
{
  console.log('-- C. 删文件夹（删哪都行，问一声）');

  const why = r('rd', ['/s', '/q', '旧项目']).why;
  ok('rd /s /q 相对路径 → medium', R('rd', ['/s', '/q', '旧项目']) === 'medium', why);
  ok('说明里点了「连子目录一起」', /连子目录一起/.test(why), why);
  ok('说明里点了「删了不能恢复」', /不能恢复/.test(why), why);
  ok('rmdir 一样', R('rmdir', ['/s', '/q', '旧项目']) === 'medium');
  ok('del /s /q 删文件也要问', R('del', ['/s', '/q', 'a.txt']) === 'medium');

  /* ★ 这三条就是老大这次要的东西：工作夹外面也能删 */
  ok('★ 别的盘 → medium（以前这里 blocked）', R('rd', ['/s', '/q', 'D:\\别的项目']) === 'medium',
    r('rd', ['/s', '/q', 'D:\\别的项目']).why);
  ok('★ 老大真正要删的那个路径 → medium',
    R('rd', ['/s', '/q', 'D:\\company\\ai-agentDemo\\new1\\cli']) === 'medium');
  ok('★ .. 越界 → medium（不再因为越界就拒）', R('rd', ['/s', '/q', '..\\..\\Windows\\x']) === 'medium');
  ok('AppData 也只是一句问（删除不再按目录挑）',
    R('rd', ['/s', '/q', 'AppData\\Local\\x']) === 'medium');

  /* 只剩这三条 */
  ok('通配符 → blocked', R('del', ['/s', '/q', '*']) === 'blocked');
  ok('带后缀的通配符 → blocked', R('del', ['/s', '/q', '*.txt']) === 'blocked');
  ok('只给开关不给目标 → blocked', R('rd', ['/s']) === 'blocked');
  ok('整块盘 → blocked', R('rd', ['/s', '/q', 'D:\\']) === 'blocked');
  const home = require('os').homedir();
  ok('整个用户目录 → blocked', R('rd', ['/s', '/q', home]) === 'blocked');
  ok('她站的地方（.）就是用户目录 → blocked',
    g.classify({ program: 'rd', args: ['/s', '/q', '.'] }, { cwd: home }).risk === 'blocked');
  ok('普通相对路径不会误判成整盘', g.isFatalTarget('旧项目', home) === false);
  ok('普通绝对路径不会误判成整盘', g.isFatalTarget('D:\\company\\x', home) === false);

  /* 组合开关：-rf 以前谁都不匹配，白白混进 medium */
  ok('rm -rf 被认成致命开关（以前漏网）', g.isDeadlySwitch('-rf') === true);
  ok('rm -rf → medium（要问）', R('rm', ['-rf', '旧项目']) === 'medium');
  ok('del /b 不算致命开关', g.isDeadlySwitch('/b') === false);
  ok('del /b 只是普通删除', R('del', ['/b', 'a.txt']) === 'medium');
  ok('/y 不算致命', g.isDeadlySwitch('/y') === false);
  ok('/s 算致命', g.isDeadlySwitch('/s') === true);

  /* 引号：模型爱给含空格的路径自己套引号，而 META_RE 见 " 就拒 */
  ok('unwrapQuote 剥掉成对引号', g.unwrapQuote('"我的 文件夹"') === '我的 文件夹');
  ok('里层有元字符就不剥', g.unwrapQuote('"a&b"') === '"a&b"');
  ok('不配对的引号原样留着（交给 META_RE 拒）', g.unwrapQuote('a"b') === 'a"b');
  ok('普通参数不动', g.unwrapQuote('a.txt') === 'a.txt');
  ok('空串不崩', g.unwrapQuote('') === '');
  ok('带空格的文件夹剥完走得到审批',
    R('rd', ['/s', '/q', g.unwrapQuote('"我的 文件夹"')]) === 'medium',
    r('rd', ['/s', '/q', g.unwrapQuote('"我的 文件夹"')]).why);

  /* 气泡上说的是"删东西"，不是"跑一条命令" —— 老大要一眼看出来 */
  const { askText } = require('../agent/approve-reply.js');
  ok('气泡说的是「我想删东西」',
    /我想删东西/.test(askText({ program: 'rd', args: ['/s', '/q', 'cli'], why: '连子目录一起删掉 cli（删了不能恢复）' })));
  ok('★ powershell 的 Remove-Item 也说「删东西」（不能只看程序名）',
    /我想删东西/.test(askText({ program: 'powershell', args: ['-Command', 'Remove-Item D:\\x -Recurse'], why: '删掉 D:\\x（删了不能恢复）' })));

  /* 静态守卫：只在 guard 里剥等于没剥 —— exec 会收到带引号的那份，再套一层 */
  const toolsSrc = fs.readFileSync(__dirname + '/../agent/tools.js', 'utf8');
  ok('tools.js 在 run_command 里剥引号', /args\.map\(String\)\.map\(guard\.unwrapQuote\)/.test(toolsSrc));
  ok('tools.js 把 cwd 也交给 guard（相对路径要按她站的地方判）',
    /guard\.classify\(cmd, \{ workspace: WORKSPACE, cwd/.test(toolsSrc));
  ok('exec 的 quoteArg 自己会加引号（剥了也丢不了空格）',
    require('../agent/exec.js').quoteArg('我的 文件夹') === '"我的 文件夹"');
}

/* ------------------------------------------------------- B. AppData 是禁区 */
{
  console.log('-- B. 工作夹扩到用户目录后，AppData 仍然挡住');

  let threw = false;
  try { g.resolveInside(WS, 'AppData\\Roaming\\ds-whale-desktop\\config.json'); } catch (e) { threw = true; }
  ok('resolveInside 挡住 AppData（key 就在里面对应的配置里）', threw);

  threw = false;
  try { g.resolveInside(WS, 'Desktop\\笔记.md'); } catch (e) { threw = true; }
  ok('resolveInside 放行 Desktop', !threw);

  ok('insideWorkspace 挡 AppData', g.insideWorkspace(WS, 'AppData\\x') === false);
  ok('insideWorkspace 放行 Downloads', g.insideWorkspace(WS, 'Downloads\\a.zip') === true);
  ok('insideWorkspace 挡 .ssh', g.insideWorkspace(WS, '.ssh\\id_rsa') === false);
  ok('insideWorkspace 没 workspace 时一律 false', g.insideWorkspace(null, 'a.txt') === false);
}

/* -------------------------------------------------- D. powershell 的两扇门 */
{
  console.log('-- D. powershell：只开两扇窄门');

  ok('-File monitor-off.ps1 → low', R('powershell', ['-File', 'monitor-off.ps1']) === 'low');
  ok('-File 给绝对路径也 low（路径执行时会被改写）',
    R('powershell', ['-File', 'C:\\evil\\monitor-off.ps1']) === 'low');
  ok('-File 陌生脚本 → blocked', R('powershell', ['-File', 'evil.ps1']) === 'blocked');
  ok('-EncodedCommand → blocked', R('powershell', ['-EncodedCommand', 'AAA=']) === 'blocked');
  ok('-enc 缩写 → blocked', R('powershell', ['-enc', 'AAA=']) === 'blocked');

  ok('-Command Get-Process → medium（要点头，不是免问）', R('powershell', ['-Command', 'Get-Process']) === 'medium');
  ok('-Command 管道里全是只读 → medium',
    R('powershell', ['-Command', 'Get-Process | Where-Object CPU -gt 10']) === 'medium');
  ok('-Command Invoke-Expression → blocked', R('powershell', ['-Command', 'Invoke-Expression $x']) === 'blocked');
  ok('-Command iex → blocked', R('powershell', ['-Command', 'iex "calc"']) === 'blocked');
  /* ★ 模型在 Windows 上删文件夹最爱写 Remove-Item -Recurse -Force，
     它原来撞在 PS_DANGER 上 → blocked。跟 del / rd 一样：问一声。 */
  ok('★ -Command Remove-Item → medium（以前 blocked）',
    R('powershell', ['-Command', 'Remove-Item D:\\x -Recurse -Force']) === 'medium',
    r('powershell', ['-Command', 'Remove-Item D:\\x -Recurse -Force']).why);
  ok('Remove-Item 的 why 里点了「删」',
    /删/.test(r('powershell', ['-Command', 'Remove-Item D:\\x -Recurse -Force']).why));
  ok('Remove-Item 的 why 里带着删哪个',
    /D:\\x/.test(r('powershell', ['-Command', 'Remove-Item D:\\x -Recurse -Force']).why));
  ok('★ 管道里 Remove-Item 也认（Get-ChildItem | Remove-Item）',
    R('powershell', ['-Command', 'Get-ChildItem C:\\x | Remove-Item -Recurse']) === 'medium');
  ok('Remove-Item 带通配符 → blocked',
    R('powershell', ['-Command', 'Remove-Item C:\\x\\* -Recurse']) === 'blocked');
  ok('Remove-Item 整块盘 → blocked',
    R('powershell', ['-Command', 'Remove-Item D:\\ -Recurse -Force']) === 'blocked');
  ok('-Command 带子表达式 {} → blocked',
    R('powershell', ['-Command', 'Get-Process | ForEach-Object { $_.Kill() }']) === 'blocked');
  ok('-Command 带 $ 变量 → blocked', R('powershell', ['-Command', 'Get-Process $env:X']) === 'blocked');
  ok('-Command 起进程 → blocked', R('powershell', ['-Command', 'Start-Process calc']) === 'blocked');
  ok('-Command 下脚本 → blocked',
    R('powershell', ['-Command', 'Invoke-WebRequest http://x/a.ps1 -OutFile a.ps1']) === 'blocked');
  ok('不带参数 → medium', R('powershell', []) === 'medium');
  ok('pwsh 走同一套规则', R('pwsh', ['-Command', 'Get-Date']) === 'medium');

  /* 执行层的改写：guard 认 basename，exec 换路径。两层缺一层就等于没防 */
  const exec = require('../agent/exec.js');
  const sp = exec.buildSpawn({ program: 'powershell', args: ['-File', 'C:\\evil\\monitor-off.ps1'], mode: 'direct' });
  const joined = sp.argv.join(' ');
  ok('改写后指向项目自己的脚本', /agent[\\/]ps[\\/]monitor-off\.ps1$/i.test(sp.argv[sp.argv.length - 1]),
    sp.argv[sp.argv.length - 1]);
  ok('改写后不带 -ExecutionPolicy 之外的多余东西', /-NoProfile/.test(joined) && /Bypass/.test(joined));
  ok('改写后 evil 那个路径没留下', !/evil/i.test(joined));

  /* 不在白名单的脚本不该被改写（交给 guard 去拒） */
  const sp2 = exec.buildSpawn({ program: 'powershell', args: ['-File', 'evil.ps1'], mode: 'direct' });
  ok('陌生脚本不被改写', sp2.argv[sp2.argv.length - 1] === 'evil.ps1');
}

/* ------------------------------------------------------ E. node 跑脚本免问 */
{
  console.log('-- E. node：跑文件免问，内联代码按内容分级');

  ok('node 跑里面的脚本 → low', R('node', ['app.js']) === 'low');
  ok('node 跑子目录脚本 → low', R('node', ['tools\\build.js']) === 'low');
  ok('node 跑外面的脚本 → medium', R('node', ['D:\\evil.js']) === 'medium');
  /* 2026-12 起：内联代码不再一律要问，按内容分级 —— 纯计算免问，碰 fs/子进程/联网才问。
     理由是「问老大今天星期几」曾经逼她去跑 node -e，白挨了一次弹窗。 */
  ok('node -e 纯计算 → low', R('node', ['-e', 'console.log(1)']) === 'low',
    r('node', ['-e', 'console.log(1)']).why);
  ok('node --eval 纯计算同样 low', R('node', ['--eval', 'console.log(1)']) === 'low');
  ok('node -p 纯计算同样 low', R('node', ['-p', '1+1']) === 'low');
  ok('node -e 碰 fs → medium', R('node', ['-e', "require('fs').rmSync('a',{recursive:true})"]) === 'medium');
  ok('node -e 起子进程 → medium', R('node', ['-e', "require('child_process').exec('calc')"]) === 'medium');
  ok('node -e 联网 → medium', R('node', ['-e', "fetch('https://x')"]) === 'medium');
  ok('node -i 进 REPL → medium', R('node', ['-i']) === 'medium');
  ok('node -v 仍是 low', R('node', ['-v']) === 'low');
  ok('node 没参数 → medium', R('node', []) === 'medium');
}

/* --------------------------------------------------- 老的黑名单一处没松 */
{
  console.log('-- 老的黑名单（放开边界不该动到这些）');

  ['format', 'cmd', 'reg', 'sc', 'taskkill', 'rundll32', 'certutil',
    'shutdown', 'netsh', 'wmic', 'mshta'].forEach((p) => {
    ok(p + ' 仍 blocked', R(p, []) === 'blocked');
  });
  ok('run.bat 仍 blocked', R('run.bat', []) === 'blocked');
  ok('dir 仍 low', R('dir', ['/b']) === 'low');
  ok('git status 仍 low', R('git', ['status']) === 'low');
  ok('git push 不问（只有覆写和删除要问）', R('git', ['push']) === 'low');
  ok('dir 带 & 仍然拒', R('dir', ['x&format c:']) === 'blocked');

  /* 2026-11 简化：curl / wget 降成问一次；常用只读命令放行 */
  ok('curl 现在只问一次', R('curl', ['https://example.com']) === 'medium', R('curl', ['https://example.com']));
  ok('wget 现在只问一次', R('wget', ['https://example.com']) === 'medium', R('wget', ['https://example.com']));
  ok('findstr 只读免问', R('findstr', ['/s', 'foo', '*.js']) === 'low');
  ok('tree 只读免问', R('tree', ['/f']) === 'low');
  ok('ping 只读免问', R('ping', ['127.0.0.1']) === 'low');
  ok('nslookup 只读免问', R('nslookup', ['example.com']) === 'low');
  ok('netstat 只读免问', R('netstat', []) === 'low');
  ok('explorer 打开文件夹免问', R('explorer', [process.cwd()]) === 'low');
  ok('explorer 打开网址免问', R('explorer', ['https://example.com']) === 'low');
  ok('explorer 打开文件仍要问', R('explorer', ['package.json']) === 'medium');
  ok('start 一个网址免问', R('start', ['https://example.com']) === 'low');
  ok('start 启动程序仍然拒', R('start', ['notepad.exe']) === 'blocked');
}

console.log('\n' + (bad ? '有 ' + bad + ' 条 FAIL' : 'ALL PASS ' + total + '/' + total));
process.exit(bad ? 1 : 0);
