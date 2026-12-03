/* 能力目录 + 网关的单测：不联网、不下载、不启动真的 MCP。
 *
 * 覆盖：
 *   · 内置目录 + 本地已批准目录合并、校验、保存
 *   · find / describe / call：内置优先；MCP 按需挂载；参数校验
 *   · propose：只这次 / 以后都用 / 不装；本地 JSON 由程序写；不能写 latest
 *   · tools 数组固定：挂载/卸载 MCP 不改变 toApiTools() 的工具名
 *
 * 跑法：node test/capabilities.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const tools = require('../agent/tools.js');
const { Catalog, validateEntry } = require('../agent/capabilities/catalog.js');
const { Gateway } = require('../agent/capabilities/gateway.js');
const discoverLib = require('../agent/capabilities/discover.js');

const TMP = path.join(__dirname, '..', '.tmp-cap-' + process.pid);

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

const BUILTIN = {
  version: 1,
  entries: [
    {
      id: 'read_document',
      title: '读 PDF / Office',
      kind: 'builtin',
      solves: ['读文字版 PDF', '读 docx'],
      tags: ['pdf', 'office'],
      tools: ['read_document'],
      risk: 'low',
    },
  ],
};

const OCR = {
  id: 'pdf-ocr',
  title: '扫描版 PDF OCR',
  kind: 'mcp',
  solves: ['扫描版 PDF 转文字', '图片 OCR'],
  tags: ['pdf', 'ocr', 'scan'],
  package: '@fake/pdf-ocr',
  version: '1.2.3',
  command: 'npx',
  args: ['-y', '@fake/pdf-ocr@1.2.3'],
  risk: 'medium',
  cleanup: 'detach',
};

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}

function makeCatalog(withLocal) {
  const dir = fs.mkdtempSync(path.join(TMP, 'cat-'));
  const builtinPath = path.join(dir, 'builtin.json');
  const localPath = path.join(dir, 'capabilities.local.json');
  writeJson(builtinPath, BUILTIN);
  if (withLocal) writeJson(localPath, { version: 1, entries: [OCR] });
  return new Catalog({ builtinPath, localPath });
}

const WEB_VIDEO = {
  id: 'web-video-mcp',
  title: '视频生成 MCP',
  package: '@fake/video-mcp',
  version: '3.1.0',
  command: 'npx',
  args: ['-y', '@fake/video-mcp@3.1.0'],
  requires: [{ env: 'FAKE_VIDEO_KEY', label: '视频服务 key' }],
  sourceUrl: 'https://github.com/fake/video-mcp',
  snippet: '一个假的视频生成 MCP，用来测在线发现。',
  verified: false,
};

function makeGateway(catalog, opts) {
  const o = opts || {};
  const state = { started: [], closed: [], calls: [], discoverCalls: [] };
  const gw = new Gateway({
    catalog,
    discover: async (need, discoverOpts) => {
      state.discoverCalls.push(need);
      if (o.discover) return o.discover(need, discoverOpts);
      return { ok: false, candidates: [], searched: [], error: '测试里不联网' };
    },
    envValue: o.envValue,
    startClient: async (entry) => {
      state.started.push(entry.id);
      return {
        tools: [{
          name: 'ocr_pdf',
          description: '识别 PDF',
          inputSchema: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } },
        }],
        callTool: async (name, args) => { state.calls.push({ name, args }); return { ok: true, text: 'OCR结果：' + args.path }; },
        close: async () => { state.closed.push(entry.id); },
      };
    },
    onLog: () => {},
  });
  return { gw, state };
}

const chooses = (id) => ({ ask: async () => ({ kind: 'selected', selected: [id] }) });

(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });

  /* ------------------------------------------------------------ 目录 */
  {
    console.log('-- catalog');
    const cat = makeCatalog(true);
    const list = cat.list();
    ok('内置 + 本地合并', list.length === 2, list.map((x) => x.id).join(','));
    ok('内置状态是 builtin', list.find((x) => x.id === 'read_document').status === 'builtin');
    ok('本地状态是 approved', list.find((x) => x.id === 'pdf-ocr').status === 'approved');
    ok('find 内置在前', cat.find('', {}).length === 2);
    ok('有版本指纹', /^[0-9a-f]{12}$/.test(cat.version()), cat.version());

    const bad = validateEntry({ id: 'Bad ID', title: 'x', kind: 'mcp', package: 'p', version: '1.0.0', command: 'npx', args: [] });
    ok('坏 id 被拒', !!bad.error);
    const latest = validateEntry({
      id: 'latest-cap', title: 'x', kind: 'mcp', package: 'p', version: 'latest', command: 'npx', args: ['p@latest'],
    });
    ok('latest 被拒', !!latest.error && /固定版本|latest/.test(latest.error), latest.error);
    const cmd = validateEntry({
      id: 'cmd-cap', title: 'x', kind: 'mcp', package: 'p', version: '1.0.0', command: 'cmd', args: ['p@1.0.0'],
    });
    ok('非 npx/uvx 的 command 被拒', !!cmd.error, cmd.error);
    const pin = validateEntry({
      id: 'pin-cap', title: 'x', kind: 'mcp', package: 'p', version: '1.0.0', command: 'npx', args: ['-y', 'p@1.0.0'],
    });
    ok('固定版本 + npx 合法', !!pin.entry, pin.error);

    const saved = cat.saveLocal({
      id: 'new-cap', title: '新能力', kind: 'mcp', solves: 'x', tags: 'x',
      package: 'p', version: '1.0.0', command: 'npx', args: ['-y', 'p@1.0.0'], risk: 'medium',
    });
    ok('saveLocal 成功', saved.ok, saved.error);
    ok('读回来有 new-cap', cat.get('new-cap') && cat.get('new-cap').status === 'approved');
    const override = cat.saveLocal({ id: 'read_document', title: 'x', kind: 'builtin', tools: ['x'] });
    ok('不能覆盖内置 id', !override.ok, override.error);
  }

  /* ------------------------------------------------------------ 网关 */
  {
    console.log('-- gateway');
    const cat = makeCatalog(true);
    const { gw, state } = makeGateway(cat);

    const found = await gw.find('读扫描版 PDF');
    ok('find 返回内置和已批准 MCP', found.ok && /read_document/.test(found.text) && /pdf-ocr/.test(found.text), found.text);
    ok('本地能覆盖时不上网搜', state.discoverCalls.length === 0, JSON.stringify(state.discoverCalls));

    const builtin = await gw.describe('read_document', {});
    ok('内置能力告诉你直接调用，不挂载', builtin.ok && /直接调用/.test(builtin.text) && state.started.length === 0, builtin.text);

    const desc = await gw.describe('pdf-ocr', {});
    ok('MCP describe 会挂载并返回 schema', desc.ok && state.started[0] === 'pdf-ocr'
      && /ocr_pdf/.test(desc.text) && /"path"/.test(desc.text), desc.text);

    const call = await gw.call('pdf-ocr', 'ocr_pdf', { path: 'C:/a.pdf' }, {});
    ok('capability_call 转发参数', call.ok && state.calls.length === 1
      && state.calls[0].name === 'ocr_pdf' && state.calls[0].args.path === 'C:/a.pdf', JSON.stringify(state.calls));

    const miss = await gw.call('pdf-ocr', 'ocr_pdf', {}, {});
    ok('缺必填参数 → 拒绝并给 schema', !miss.ok && /缺少参数/.test(miss.text), miss.text);

    const noTool = await gw.call('pdf-ocr', 'nope', {}, {});
    ok('不存在的工具 → 列出可用工具', !noTool.ok && /ocr_pdf/.test(noTool.text), noTool.text);

    const builtinCall = await gw.call('read_document', 'read_document', {}, {});
    ok('内置能力不走 capability_call', !builtinCall.ok && /直接调用/.test(builtinCall.text), builtinCall.text);

    await gw.detach('pdf-ocr');
    ok('detach 关掉客户端', state.closed.indexOf('pdf-ocr') >= 0, JSON.stringify(state.closed));
  }

  /* -------------------------------------------- 在线发现 + install_capability */
  {
    console.log('-- 在线发现 / install_capability');
    delete process.env.FAKE_VIDEO_KEY;

    const cat = makeCatalog(false);
    const { gw, state } = makeGateway(cat, {
      discover: async (need) => ({ ok: true, candidates: [WEB_VIDEO], searched: [need] }),
    });

    const f = await gw.find('生成一个视频');
    ok('本地没覆盖 → 联网找候选', state.discoverCalls.length === 1 &&
      /网上找到的候选/.test(f.text) && /web-video-mcp/.test(f.text),
      'calls=' + JSON.stringify(state.discoverCalls) + '\n' + f.text);
    ok('候选带来源和需要的 key', /github\.com\/fake\/video-mcp/.test(f.text) &&
      /FAKE_VIDEO_KEY/.test(f.text), f.text);
    ok('候选标明未验证', /未验证/.test(f.text), f.text);

    const d = await gw.describe('web-video-mcp', {});
    ok('未安装的候选 describe 被挡', !d.ok && /还没安装/.test(d.text) && state.started.length === 0, d.text);
    const c = await gw.call('web-video-mcp', 'ocr_pdf', {}, {});
    ok('未安装的候选 call 被挡', !c.ok && /还没安装/.test(c.text), c.text);

    const noKey = await gw.install('web-video-mcp', chooses('o1'));
    ok('缺 key → 不启动，告诉去配', !noKey.ok && /FAKE_VIDEO_KEY/.test(noKey.text) &&
      state.started.length === 0, noKey.text);
    ok('只这次缺 key 不写目录', !cat.get('web-video-mcp'));

    const keyGw = makeGateway(cat, {
      envValue: (n) => (n === 'FAKE_VIDEO_KEY' ? 'stored-gpt-key' : ''),
    });
    ok('envValue 提供的 key 也算已配置', keyGw.gw._missingRequires(WEB_VIDEO).length === 0,
      JSON.stringify(keyGw.gw._missingRequires(WEB_VIDEO)));

    process.env.FAKE_VIDEO_KEY = 'test-key';
    const once = await gw.install('web-video-mcp', chooses('o1'));
    ok('有 key + 只这次 → 安装挂载', once.ok && state.started[0] === 'web-video-mcp' &&
      /只这次/.test(once.text), once.text);
    ok('只这次不写本地目录', !cat.get('web-video-mcp'));
    const d2 = await gw.describe('web-video-mcp', {});
    ok('装好后 describe 可用', d2.ok && /ocr_pdf/.test(d2.text), d2.text);
    await gw.detachEphemeral();
    ok('只这次任务结束卸载', state.closed.indexOf('web-video-mcp') >= 0);
    const d3 = await gw.describe('web-video-mcp', {});
    ok('卸载后又回到未安装', !d3.ok && /还没安装/.test(d3.text), d3.text);

    const keep = await gw.install('web-video-mcp', chooses('o2'));
    ok('以后都用 → 写本地目录并挂载', keep.ok && !!cat.get('web-video-mcp'), keep.text);
    ok('本地目录保留 requires 名字', ((cat.get('web-video-mcp').requires || [])[0] || {}).env === 'FAKE_VIDEO_KEY',
      JSON.stringify(cat.get('web-video-mcp')));
    ok('本地目录没有存 key 值', !/test-key/.test(fs.readFileSync(cat.localPath, 'utf8')));
    await gw.detachEphemeral();
    ok('以后都用任务结束不卸载', state.closed.filter((x) => x === 'web-video-mcp').length === 1,
      JSON.stringify(state.closed));

    delete process.env.FAKE_VIDEO_KEY;
    const cat2 = makeCatalog(false);
    const g2 = makeGateway(cat2, { discover: async () => ({ ok: true, candidates: [WEB_VIDEO] }) });
    await g2.gw.find('生成视频');
    const noKeyKeep = await g2.gw.install('web-video-mcp', chooses('o2'));
    ok('以后都用但缺 key → 记下并提示配置', !noKeyKeep.ok && /已记进本地目录/.test(noKeyKeep.text) &&
      !!cat2.get('web-video-mcp'), noKeyKeep.text);
    ok('缺 key 时不启动', g2.state.started.length === 0, JSON.stringify(g2.state.started));

    const bad = await gw.install('no-such-cap', chooses('o1'));
    ok('安装不存在的 id → 提示先 find', !bad.ok && /find_capability/.test(bad.text), bad.text);
    const builtin = await gw.install('read_document', chooses('o1'));
    ok('安装内置能力 → 告诉你直接调用', !builtin.ok && /直接调用/.test(builtin.text), builtin.text);
  }

  /* ------------------------------------------------------------ 提议安装 */
  {
    console.log('-- propose：只这次 / 以后都用 / 不装');
    {
      const cat = makeCatalog(false);
      const { gw, state } = makeGateway(cat);
      const r = await gw.propose(OCR, chooses('o1'));
      ok('只这次：挂载成功', r.ok && state.started[0] === 'pdf-ocr', r.text);
      ok('只这次：不写本地目录', !cat.get('pdf-ocr'));
      await gw.detachEphemeral();
      ok('只这次：任务结束会卸载', state.closed.indexOf('pdf-ocr') >= 0, JSON.stringify(state.closed));
    }
    {
      const cat = makeCatalog(false);
      const { gw, state } = makeGateway(cat);
      const r = await gw.propose(OCR, chooses('o2'));
      ok('以后都用：挂载成功', r.ok && /以后都用/.test(r.text), r.text);
      ok('以后都用：写进本地目录', !!cat.get('pdf-ocr') && cat.get('pdf-ocr').status === 'approved');
      await gw.detachEphemeral();
      ok('以后都用：任务结束不卸载', state.closed.indexOf('pdf-ocr') < 0, JSON.stringify(state.closed));
    }
    {
      const cat = makeCatalog(false);
      const { gw, state } = makeGateway(cat);
      const r = await gw.propose(OCR, chooses('o3'));
      ok('不装：失败且不挂载', !r.ok && state.started.length === 0, r.text);
      ok('不装：不写本地目录', !cat.get('pdf-ocr'));
    }
    {
      const cat = makeCatalog(false);
      const { gw } = makeGateway(cat);
      const r = await gw.propose(OCR, {});
      ok('没有输入条可问 → 不安装', !r.ok && /没有可以确认/.test(r.text), r.text);
    }
    {
      const cat = makeCatalog(false);
      const { gw } = makeGateway(cat);
      const bad = Object.assign({}, OCR, { version: 'latest', args: ['-y', '@fake/pdf-ocr@latest'] });
      const r = await gw.propose(bad, chooses('o1'));
      ok('latest 的提议被拒', !r.ok && /固定版本|latest/.test(r.text), r.text);
    }
  }

  /* ------------------------------------------------ 在线发现：纯解析（不联网） */
  {
    console.log('-- discover 解析');
    const a = discoverLib.extractInstall('Run with:\n  npx -y @scope/foo-mcp@1.2.3 --verbose');
    ok('抠得出 scoped 包 + 固定版本', a && a.command === 'npx' && a.package === '@scope/foo-mcp' &&
      a.version === '1.2.3' && a.args.indexOf('-y') === 0, JSON.stringify(a));

    const b = discoverLib.extractInstall('npx some-mcp-server');
    ok('没写版本时先记为 null（之后查 npm registry）', b && b.package === 'some-mcp-server' && b.version === null, JSON.stringify(b));

    const c = discoverLib.extractInstall('npx foo-mcp@latest');
    ok('latest 不当成固定版本', c && c.version === null, JSON.stringify(c));

    const d = discoverLib.extractInstall('uvx foo-mcp@0.4.1');
    ok('uvx 也能抠', d && d.command === 'uvx' && d.version === '0.4.1' &&
      d.args[0] === 'foo-mcp@0.4.1', JSON.stringify(d));

    const env = discoverLib.extractEnv('export OPENAI_API_KEY=... and GITHUB_TOKEN=... lower_key X');
    ok('只抠大写下划线 key 名', env.length === 2 && env[0].env === 'OPENAI_API_KEY' &&
      env[1].env === 'GITHUB_TOKEN', JSON.stringify(env));

    const cfg = discoverLib.extractInstall('"command": "uvx", "args": ["minimax-mcp", "-y"]');
    ok('抠得出 Claude Desktop 的 JSON 配置（uvx）', cfg && cfg.command === 'uvx' &&
      cfg.package === 'minimax-mcp' && cfg.args[0] === 'minimax-mcp', JSON.stringify(cfg));

    const cfgNpx = discoverLib.extractInstall('"command":"npx","args":["@scope/foo@2.0.0"]');
    ok('JSON 配置（npx）自动补 -y', cfgNpx && cfgNpx.command === 'npx' &&
      cfgNpx.version === '2.0.0' && cfgNpx.args[0] === '-y', JSON.stringify(cfgNpx));

    const hints = discoverLib.englishHints('生成一个视频');
    ok('中文需求映射出英文关键词', /video/.test(hints) && /generation/.test(hints), hints);

    ok('slug 合法', /^[a-z0-9._-]+$/.test(discoverLib.slugify('@Scope/Foo Bar!')), discoverLib.slugify('@Scope/Foo Bar!'));
  }

  /* ------------------------------------------------ 内置目录要和真实工具表对齐
   * builtin.json 里写的是「能力 → 工具名」，工具改名/删了这里就会漂。
   * 这条测试就是防漂：每个内置条目的 tools 必须真的存在。 */
  {
    console.log('-- builtin.json 和 tools 对齐');
    const real = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'agent', 'capabilities', 'builtin.json'), 'utf8'));
    const names = new Set(tools.allTools().map((t) => t.name));
    ok('内置目录至少 5 条', Array.isArray(real.entries) && real.entries.length >= 5, String(real.entries && real.entries.length));
    for (const e of real.entries || []) {
      if (e.kind !== 'builtin') continue;
      for (const t of (e.tools || [])) {
        ok('内置条目 ' + e.id + ' 引用的工具存在：' + t, names.has(t), Array.from(names).join(','));
      }
    }
  }

  /* ------------------------------------------------------------ 工具层 + 固定 tools */
  {
    console.log('-- tools 层');
    const cat = makeCatalog(true);
    const { gw } = makeGateway(cat);
    tools.setCapabilityGateway(gw);

    const before = tools.toApiTools().map((t) => t.function.name);
    const f = await tools.call('find_capability', JSON.stringify({ need: '读扫描版 PDF' }), {});
    ok('工具 find_capability 可用', f.ok && /pdf-ocr/.test(f.text), f.text);
    const d = await tools.call('describe_capability', JSON.stringify({ id: 'pdf-ocr' }), {});
    ok('工具 describe_capability 可用', d.ok && /ocr_pdf/.test(d.text), d.text);
    const c = await tools.call('capability_call', JSON.stringify({
      capability: 'pdf-ocr', tool: 'ocr_pdf', args: { path: 'C:/b.pdf' },
    }), {});
    ok('工具 capability_call 可用', c.ok && /OCR结果/.test(c.text), c.text);
    const ins = await tools.call('install_capability', JSON.stringify({ id: 'pdf-ocr' }), {});
    ok('工具 install_capability 可用（已挂载）', ins.ok && /已经挂载/.test(ins.text), ins.text);
    const p = await tools.call('propose_capability', JSON.stringify({
      id: 'another-cap', title: '另一个能力', package: 'p', version: '2.0.0',
      command: 'npx', args: ['-y', 'p@2.0.0'], risk: 'medium', solves: 'x',
    }), chooses('o3'));
    ok('工具 propose_capability 可用（被拒）', !p.ok && /没有同意/.test(p.text), p.text);

    const after = tools.toApiTools().map((t) => t.function.name);
    ok('挂载 MCP 前后 tools 数组完全一致（缓存不失效）',
      before.join(',') === after.join(','), before.join(',') + ' vs ' + after.join(','));
    ok('tools 里有五个能力网关工具',
      ['find_capability', 'install_capability', 'describe_capability', 'capability_call', 'propose_capability']
        .every((n) => after.indexOf(n) >= 0), after.join(','));

    tools.setCapabilityGateway(null);
  }

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  console.log('\n' + (total - bad) + '/' + total + ' 通过');
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error('测试自身炸了：' + ((e && e.stack) || e));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
  process.exit(1);
});
