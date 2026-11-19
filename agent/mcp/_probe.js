'use strict';
/* 连通性探针：用真实的 agent/mcp.config.json 连 my-websearch，能跑就说明链路是通的 */
const tools = require('../tools');
const { McpHub, loadConfig } = require('./index');

(async () => {
  const cfg = loadConfig();
  console.log('配置来源：' + (cfg.source || '无') + (cfg.reason ? '   ' + cfg.reason : ''));
  console.log('servers：' + JSON.stringify(cfg.servers));
  if (!cfg.servers.length) process.exit(1);

  const t0 = Date.now();
  const hub = new McpHub({ reservedNames: tools.TOOLS.map((t) => t.name), onLog: (m) => console.log('  ' + m) });
  const res = await hub.startAll(cfg.servers);
  console.log('\n== 启动耗时 ' + (Date.now() - t0) + 'ms ==');
  if (hub.errors.length) {
    console.log('!! 错误：');
    console.log(JSON.stringify(hub.errors, null, 1).slice(0, 2000));
  }
  console.log('连上 ' + hub.clients.size + ' 个 server');
  console.log('工具：' + res.tools.map((t) => t.name).join(', '));

  const before = tools.toApiTools().length;
  tools.registerDynamic(hub.tools);
  console.log('工具表：' + before + ' → ' + tools.toApiTools().length);

  if (res.tools.some((t) => t.name === 'search')) {
    console.log('\n== 调 search（走 tools.call，和对话时同一条路）==');
    const t1 = Date.now();
    const r = await tools.call('search', JSON.stringify({ query: 'Electron 41 稳定版发布时间', limit: 3 }), {});
    console.log('耗时 ' + (Date.now() - t1) + 'ms   ok=' + r.ok);
    console.log(String(r.text).slice(0, 900));
  }

  tools.registerDynamic([]);
  await hub.closeAll();
  console.log('\n收尾完成，工具表回到 ' + tools.toApiTools().length + ' 个');
  process.exit(0);
})().catch((e) => {
  console.error('崩了：' + ((e && e.stack) || e));
  process.exit(1);
});
