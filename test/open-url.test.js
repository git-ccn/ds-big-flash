/* open_url 的单测：不联网、不弹浏览器、不起 Electron。
 *
 * 为什么单独一个工具：run_command 的 cmd 通道里
 *   · start 是 cmd 内置命令，shell:false 下没有 exe 可 spawn；
 *   · URL 里的 & / % 会被 shellwrap 的元字符闸挡掉；
 *   · 交给 cmd / powershell 去“打开”等于给了一个任意程序启动器。
 * 所以浏览器打开走 Electron 的 shell.openExternal，只接受 http/https。
 *
 * 盯的是：
 *   · 只接受 http/https；file: / javascript: / cmd: 一律拒绝；
 *   · 裸域名补 https://，query 里的 & 原样保留；
 *   · 没接后端 / 后端抛错时如实失败，不假装打开了；
 *   · run_command 里 `start/explorer 一个 http(s) 网址` 会转到这个后端，
 *     不经过 cmd、也不弹审批；`start notepad.exe` 仍然拦。
 *
 * 跑法：node test/open-url.test.js
 */
'use strict';
const tools = require('../agent/tools.js');
const guard = require('../agent/guard.js');
const actionLine = require('../agent/action-line.js');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}
const angry = () => { throw new Error('open_url 不该找人审批'); };

(async () => {
  const tool = tools.byName('open_url');
  ok('工具表里有 open_url', !!tool);
  ok('open_url 是低风险（不弹审批）', tool && tool.risk === 'low', tool && tool.risk);
  ok('说明里点了「只读内容用 web_fetch」', tool && /web_fetch/.test(tool.description));

  /* ------------------------------------------------------ 没接后端 */
  {
    tools.setOpenUrlBackend(null);
    const r = await tools.call('open_url', JSON.stringify({ url: 'https://example.com' }), { approve: angry });
    ok('没接后端 → 如实说打不开', !r.ok && /没接|打不开/.test(r.text), r.text);
  }

  /* ------------------------------------------------------ 正常打开 */
  {
    const calls = [];
    tools.setOpenUrlBackend(async (u) => { calls.push(u); });
    const r = await tools.call('open_url', JSON.stringify({ url: 'https://example.com/a?b=1&c=2' }), { approve: angry });
    ok('https 地址打开成功', r.ok, r.text);
    ok('后端收到完整 URL（& 没被拆）', calls[0] === 'https://example.com/a?b=1&c=2', JSON.stringify(calls));
    ok('回话里说清已经打开', /已经.*打开/.test(r.text), r.text);

    const bare = await tools.call('open_url', JSON.stringify({ url: 'example.com' }), { approve: angry });
    ok('裸域名自动补 https', bare.ok && calls[1] === 'https://example.com/', JSON.stringify(calls));
  }

  /* ------------------------------------------------------ 协议白名单 */
  {
    const calls = [];
    tools.setOpenUrlBackend(async (u) => { calls.push(u); });
    const bads = [
      ['file:///C:/Windows/win.ini', 'file:'],
      ['javascript:alert(1)', 'javascript:'],
      ['cmd:calc', 'cmd:'],
      ['ftp://example.com/x', 'ftp:'],
      ['https://', '残缺'],
      ['', '空'],
    ];
    for (const [u, why] of bads) {
      const r = await tools.call('open_url', JSON.stringify({ url: u }), { approve: angry });
      ok('拒绝 ' + why, !r.ok, r.text);
    }
    ok('被拒的地址一个都没送到后端', calls.length === 0, JSON.stringify(calls));

    const long = await tools.call('open_url', JSON.stringify({ url: 'https://example.com/' + 'a'.repeat(2100) }), { approve: angry });
    ok('超长网址拒绝', !long.ok && /太长/.test(long.text), long.text);
  }

  /* ------------------------------------------------------ 后端出错 */
  {
    tools.setOpenUrlBackend(async () => { throw new Error('no browser'); });
    const r = await tools.call('open_url', JSON.stringify({ url: 'https://example.com' }), { approve: angry });
    ok('后端抛错 → 如实说没打开', !r.ok && /浏览器没打开/.test(r.text), r.text);
  }

  /* ------------------------------------- run_command 的 start/explorer 转接 */
  {
    const calls = [];
    tools.setOpenUrlBackend(async (u) => { calls.push(u); });
    const r1 = await tools.call('run_command', JSON.stringify({
      program: 'start', args: ['https://example.com/x?a=1&b=2'],
    }), { approve: angry });
    ok('start 一个网址 → 走 open_url', r1.ok && calls[0] === 'https://example.com/x?a=1&b=2', r1.text);

    /* cmd 的常见写法：第一个空串是窗口标题占位 */
    const r1b = await tools.call('run_command', JSON.stringify({
      program: 'start', args: ['', 'https://example.com/z'],
    }), { approve: angry });
    ok('start "" 网址 → 也走 open_url', r1b.ok && calls[1] === 'https://example.com/z', r1b.text);

    const r2 = await tools.call('run_command', JSON.stringify({
      program: 'explorer', args: ['https://example.com/y'],
    }), { approve: angry });
    ok('explorer 一个网址 → 也走 open_url', r2.ok && calls[2] === 'https://example.com/y', r2.text);
    ok('这几次都没有走审批', true);

    const r3 = await tools.call('run_command', JSON.stringify({
      program: 'start', args: ['notepad.exe'],
    }), { approve: angry });
    ok('start 启动程序仍然拒（不会启动 notepad）', !r3.ok && /不行|任意程序/.test(r3.text), r3.text);
    ok('start notepad 没有送到浏览器后端', calls.length === 3, JSON.stringify(calls));
  }

  /* ------------------------------------------------------ 动作行 */
  {
    const a = actionLine.actLine('open_url', '{"url":"https://www.example.com/a/b"}');
    ok('动作行只说域名', /example\.com/.test(a.text) && a.text.length <= 30, a.text);
    ok('完成句可读', /打开了/.test(a.ok), a.ok);
    ok('失败句可读', /没打开/.test(a.fail), a.fail);
  }

  /* ------------------------------------------------------ guard 不误伤 */
  {
    ok('guard：start 一个网址是 low', guard.classify({ program: 'start', args: ['https://example.com'] }).risk === 'low');
    ok('guard：start "" 网址也是 low', guard.classify({ program: 'start', args: ['', 'https://example.com'] }).risk === 'low');
    ok('guard：start 启动程序 blocked', guard.classify({ program: 'start', args: ['notepad.exe'] }).risk === 'blocked');
    ok('guard：explorer 网址 low', guard.classify({ program: 'explorer', args: ['https://example.com'] }).risk === 'low');
  }

  tools.setOpenUrlBackend(null);
  console.log('\n' + (total - bad) + '/' + total + ' 通过');
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error('测试自身炸了：' + ((e && e.stack) || e));
  process.exit(1);
});
