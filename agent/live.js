/* ===========================================================================
 * 真机探针 —— node launch.js --agent-live
 *
 * ## 为什么这个必须走 Electron，而 agent/probe.js 不用
 *
 * probe.js 的模型是假的，所以能纯 node 跑。这一个要连真 API，key 存在
 * DPAPI 里、只有 Electron 的 safeStorage 解得开 —— 跟 probe.js 一样的道理。
 *
 * ## 它到底在验什么（花钱买的那几分钱买到的东西）
 *
 * 假模型能验循环、能验工具、能验审批，**唯独验不了 DeepSeek 真实吐出来的
 * tool_calls 分片长什么样**：第一个分片到底带不带 id、arguments 是字符串
 * 还是对象、index 是不是每次都有。这些只要有一处跟我猜的不一样，
 * 分片就拼不起来，而现象只是「她好像不会用工具」—— 从外面完全看不出原因。
 *
 * 所以这里真发一次：「帮我看看 node 是什么版本」，让她自己决定调 run_command。
 * 只跑 1~3 步，花费极小。
 *
 * 退出码：0 = 她真的调了工具并且拿到了结果；1 = 没调 / 调错。
 * ========================================================================= */
const path = require('path');

const { app } = require('electron');

/* 直接 electron agent/live.js 起时 app name 是 "Electron"，userData 会指到别处、
 * 读不到 secret.json，所以先手动指回真实目录（与 probe.js 同一个坑）。 */
app.setPath('userData', path.join(process.env.APPDATA, 'ds-whale-desktop'));
app.disableHardwareAcceleration();
process.on('unhandledRejection', (e) => { console.error('[live] unhandled', e); app.exit(9); });

app.whenReady().then(async () => {
  const ds = require('../deepseek.js');
  const loop = require('./loop.js');
  const tools = require('./tools.js');

  const k = ds.getApiKey();
  if (!k.key) {
    console.error('[live] 没有可用的 key，先在界面里存一个');
    app.exit(2);
    return;
  }
  tools.setWorkspace(process.env.USERPROFILE || process.cwd());
  console.log('[live] model=' + ds.model() + '  key source=' + k.source);
  console.log('[live] 工具 ' + tools.TOOLS.map((t) => t.name).join(' / '));

  /* 工具轮的回复要放开 maxTokens，否则 tool_calls 会被截断成半截 JSON */
  const ask = (req) => new Promise((resolve) => {
    const toolRound = Array.isArray(req.tools) && req.tools.length > 0;
    ds.stream({
      apiKey: k.key,
      model: ds.model(),
      messages: req.messages,
      tools: toolRound ? req.tools : null,
      maxTokens: toolRound ? 8192 : 600,   // 与 main.js 的 AGENT_TOOL_MAX_TOKENS 保持一致，不然长文件探针会被截断
      onDone: (res) => resolve({ text: res.text, toolCalls: res.toolCalls, aborted: res.aborted }),
      onFail: (err) => resolve({ text: '', toolCalls: [], error: err }),
    });
  });

  const t0 = Date.now();
  let r;
  try {
    r = await loop.runTurn({
      ask,
      /* 故意写一个"能干活的助手"而不是鲸鱼娘的人设：这里验的是链路通不通，
         人设里的 60 字限制会把工具调用挤掉，测的就不是同一件事了 */
      system: '你能调用工具。老大让你查东西时直接调工具，不要靠猜。回答简短，一两句话。',
      history: [{ role: 'user', content: '帮我看看这台电脑 node 是什么版本' }],
      /* 自检里不能真弹窗卡住，所以自动给 —— 但要把每次审批打出来看 */
      approve: async (req) => {
        console.log('  [审批] ' + (req.why || '') + '  →  ' + [req.program].concat(req.args || []).join(' '));
        return true;
      },
      onEvent: (kind, p) => {
        if (kind === 'tool:start') console.log('  [调用] ' + p.name + ' ' + (p.args || '').slice(0, 160));
        if (kind === 'tool:done') console.log('  [结果] ' + (p.ok ? 'ok' : '失败') + '  ' + String(p.text || '').split('\n').slice(0, 2).join(' | ').slice(0, 300));
        if (kind === 'tool:note') console.log('  [提示] ' + p.text);
      },
      maxSteps: 3,
    });
  } catch (e) {
    console.error('[live] 循环崩了：' + ((e && e.stack) || e));
    app.exit(1);
    return;
  }

  const ms = Date.now() - t0;
  console.log('\n[live] 最终回话：' + (r.text || '（空）'));
  console.log('[live] ' + r.steps + ' 步 / ' + r.toolLog.length + ' 次工具调用 / ' + ms + 'ms');
  if (r.error) console.log('[live] 错误：' + JSON.stringify(r.error));

  if (r.toolLog.length > 0) {
    console.log('[live] ✓ 真 API 确实吐出了 tool_calls，而且拼起来了');
    app.exit(0);
  } else {
    console.log('[live] ✗ 她一次工具都没调 —— 要么模型不认这套 tools，要么提示词太软');
    app.exit(1);
  }
});
