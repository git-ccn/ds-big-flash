/* ===========================================================================
 * MCP 自检 —— 用一个真的 MCP server 跑完「起进程 → 握手 → 拉工具 → 调工具」
 *
 * 跑法：node agent/mcp/selftest.js
 *
 * 它连的是 ai-agent 项目里自带的 demo server（两个工具，纯本地、不联网）。
 * 那个文件不在了也不影响功能，只是这个自检跑不了 —— 会明确告诉你缺哪个。
 * ========================================================================= */
'use strict';

const fs = require('fs');
const path = require('path');

const tools = require('../tools');
const { McpHub, loadConfig } = require('./index');

/** 拿一个现成的、确定能跑的 MCP server 来验协议。换掉它请保持「本地、不联网」 */
const DEMO = 'D:/company/ai-agent/server/src/services/mcp/servers/demo.mjs';

const builtinNames = tools.TOOLS.map((t) => t.name);
let failed = false;
function check(name, cond, detail) {
  console.log((cond ? '  pass  ' : '  FAIL  ') + name + (detail ? '   [' + detail + ']' : ''));
  if (!cond) failed = true;
}

(async () => {
  const t0 = Date.now();

  if (!fs.existsSync(DEMO)) {
    console.log('跳过：找不到 demo server\n  ' + DEMO);
    console.log('（这不是故障 —— 自检需要一个现成的 MCP server 当对端）');
    return;
  }

  console.log('== 1. 起进程 + 握手 + 拉工具表 ==');
  const hub = new McpHub({ reservedNames: builtinNames, onLog: (m) => console.log('        ' + m) });
  const conf = { name: 'demo', command: 'node', args: [DEMO], timeout_ms: 15000 };
  const res = await hub.startAll([conf]);

  check('连上了', hub.clients.size === 1, hub.errors.length ? JSON.stringify(hub.errors[0].error).slice(0, 160) : '');
  check('拿到了工具', res.tools.length > 0, res.tools.map((t) => t.name).join(', '));
  check('工具名没有被内置的占掉', res.tools.every((t) => builtinNames.indexOf(t.name) < 0));

  if (!res.tools.length) {
    console.log('\n工具表是空的，后面没法测了');
    process.exit(1);
  }

  console.log('\n== 2. 并进模型能看见的工具表 ==');
  const before = tools.toApiTools().length;
  const n = tools.registerDynamic(hub.tools);
  const names = tools.toApiTools().map((t) => t.function.name);
  check('注册进 tools', n === res.tools.length, before + ' → ' + names.length + ' 个');
  check('形状是 OpenAI function 那套',
    tools.toApiTools().every((t) => t.type === 'function' && t.function && t.function.name && t.function.parameters));

  console.log('\n== 3. 模型伸手（走 tools.call，和对话时同一条路） ==');
  const first = res.tools[0].name;
  const r = await tools.call(first, '{}', {});
  check('调用成功', r.ok === true);
  console.log('        ' + String(r.text).split('\n').join('\n        ').slice(0, 300));

  const bad = await tools.call(first, '{这不是 JSON', {});
  check('参数是坏 JSON 时回一句人话、不崩', bad.ok === false && /JSON/i.test(bad.text));

  console.log('\n== 4. 收尾 ==');
  tools.registerDynamic([]);
  await hub.closeAll();
  check('工具表回到只有内置的', tools.toApiTools().length === before);

  const cfg = loadConfig();
  console.log('\n配置文件：' + (cfg.source || '没有（项目按原样跑，一个 MCP server 都不连）'));
  if (cfg.reason) console.log('          ' + cfg.reason);

  console.log('\n耗时 ' + (Date.now() - t0) + 'ms   ' + (failed ? '✗ 有失败项' : '✓ 全过'));
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('\n崩了：' + ((e && e.stack) || e));
  process.exit(1);
});
