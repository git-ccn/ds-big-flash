'use strict';
/* 端到端验证：完全照 main.js 的接法，确认 web_search 真的走 MCP，且后端挂了会回落。 */
const tools = require('../tools');
const { McpHub, loadConfig } = require('./index');

const line = (s) => console.log('\n=== ' + s + ' ===');

(async () => {
  const cfg = loadConfig();
  const hub = new McpHub({ reservedNames: tools.TOOLS.map((t) => t.name), onLog: (m) => console.log('  ' + m) });
  await hub.startAll(cfg.servers);
  if (hub.errors.length) console.log('错误：' + JSON.stringify(hub.errors));

  const st = hub.tools.find((t) => t && t.mcp && t.mcp.tool === 'search');
  if (!st) { console.log('!! 没拿到 search，后面的测试没意义'); process.exit(1); }

  line('1. 接上后端，走 tools.call("web_search")');
  tools.setSearchBackend(async (a) => {
    const r = await st.handler({ query: a.query, limit: a.limit });
    return { ok: !!(r && r.ok), text: String((r && r.text) || '') };
  });
  const t0 = Date.now();
  let r = await tools.call('web_search', JSON.stringify({ query: '2026年春节是哪一天', limit: 2 }), {});
  console.log('耗时 ' + (Date.now() - t0) + 'ms   ok=' + r.ok);
  console.log(r.text);
  console.log('\n[判断] 走了 MCP？' + (r.text.indexOf('来源：') >= 0 && !/bing 中国/.test(r.text) ? '是' : '看不出来，人工看图'));

  line('2. 后端抛异常 —— 应静默回落 bing，不炸');
  tools.setSearchBackend(async () => { throw new Error('故意炸的'); });
  r = await tools.call('web_search', JSON.stringify({ query: 'Electron 官网', limit: 2 }), {});
  console.log('ok=' + r.ok + '  （回落路径，允许能搜到也可能被墙，只要不抛就算过）');
  console.log(String(r.text).slice(0, 400));

  line('3. 后端返回垃圾（非 JSON） —— 也应回落');
  tools.setSearchBackend(async () => ({ ok: true, text: '这不是 json' }));
  r = await tools.call('web_search', JSON.stringify({ query: 'node 官网', limit: 2 }), {});
  console.log('ok=' + r.ok + '  没有把垃圾直接递给模型？' + (r.text.indexOf('这不是 json') < 0 ? '是' : '否 —— 有问题'));

  line('4. 摘掉后端 —— 回到纯内置');
  tools.setSearchBackend(null);
  console.log('setSearchBackend(null) 之后：' + (tools.setSearchBackend(null) ? '还挂着，有问题' : '已摘掉'));

  await hub.closeAll();
  process.exit(0);
})().catch((e) => { console.error('崩了：' + ((e && e.stack) || e)); process.exit(1); });
