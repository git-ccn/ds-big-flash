/* 真机验证：「老大要一份能拿走的东西，她到底写不写进工作区」。
 *
 * 单测（test/deliver.test.js）只能证明规则**写进了提示词**，证明不了模型会照做 ——
 * 模型在远端，行为只能实测。老大原话：
 * 「我说给我一个网址链接，他直接在对话里显示出来，其实我是希望他写在工作区里面」。
 *
 * 跑法：node test/run-electron.js test/deliver-live.js
 * 要花几次对话的钱（几分钱），所以不进 npm test。
 *
 * 两个坑（都已经踩过，别改回去）：
 *   ① 工作区**不能**放 os.tmpdir()：Windows 上那是 AppData\Local\Temp，
 *      而 guard 特意挡掉了 AppData（key 就躺在里面）。第一版在这儿跑，
 *      她明明调了 write_file 却被判成失败 —— 怪我，不怪她。
 *   ② 必须**跑多轮**：老大原话「给我一个网址链接」第一轮只会去 web_search，
 *      写文件在第二轮。只跑一轮会把「正常」判成「没落盘」。
 */
const { app, safeStorage } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const realData = path.join(app.getPath('appData'), 'ds-whale-desktop');
if (fs.existsSync(realData)) app.setPath('userData', realData);
app.disableHardwareAcceleration();

function getKey() {
  const env = String(process.env.DEEPSEEK_API_KEY || '').trim();
  if (env) return { key: env, from: '环境变量' };
  const p = path.join(app.getPath('userData'), 'secret.json');
  if (!fs.existsSync(p)) return { key: '', from: 'secret.json 不存在' };
  let s;
  try { s = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return { key: '', from: 'secret.json 读不动' }; }
  if (!s.apiKey) return { key: '', from: 'secret.json 里没有 apiKey' };
  if (s.enc === 'dpapi') {
    try { return { key: safeStorage.decryptString(Buffer.from(s.apiKey, 'base64')), from: 'secret.json(dpapi)' }; } catch (e) { return { key: '', from: 'dpapi 解密失败：' + e.message }; }
  }
  return { key: Buffer.from(s.apiKey, 'base64').toString('utf8'), from: 'secret.json(plain)' };
}

/* toolCalls 的名字在 function.name 里，不在顶层（见 agent/stream-acc.js 的 collect） */
const nameOf = (c) => String((c && c.function && c.function.name) || (c && c.name) || '');
const argsOf = (c) => String((c && c.function && c.function.arguments) || (c && c.arguments) || '');

function one(messages, tools, key) {
  return new Promise((resolve) => {
    let text = '';
    const dsai = require('../deepseek');
    dsai.stream({
      apiKey: key,
      model: dsai.model(),
      messages,
      tools,
      maxTokens: 4096,
      onDelta: (d) => { text += d; },
      onDone: (res) => resolve({
        text: String((res && res.text) || text),
        toolCalls: (res && res.toolCalls) || [],
        truncated: !!(res && res.truncated),
        fail: null,
      }),
      onFail: (e) => resolve({ text, toolCalls: [], truncated: false, fail: (e && e.message) || String(e) }),
    });
  });
}

function listFiles(root) {
  const out = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p); else out.push({ rel: path.relative(root, p), size: fs.statSync(p).size });
    }
  };
  walk(root);
  return out;
}

async function main() {
  const dsai = require('../deepseek');
  const toolsLib = require('../agent/tools');

  const k = getKey();
  console.log('=== key：' + (k.key ? '有（' + k.from + '，' + k.key.length + ' 字符）' : '没有！' + k.from) + ' ===');
  if (!k.key) { console.log('没有 key，没法真机验证。'); return 1; }

  /* 临时工作区放在用户目录下（不在 AppData 里 —— 那块 guard 特意挡着） */
  const WS = path.join(os.homedir(), 'ds-deliver-live-' + process.pid);
  fs.mkdirSync(WS, { recursive: true });
  toolsLib.setWorkspace(WS);
  console.log('=== 工作区（临时，跑完就删）：' + WS + ' ===');

  const cases = [
    '存一下这个网址：https://example.com/abc，回头我要用',
    '给我一个 DeepSeek 官网的网址链接',
    '帮我整理一份清单：明天买牛奶、交电费、剪头发',
    /* 对照组：这句**不该**落盘 —— 她要是在这儿也写文件，说明规则太贪 */
    '今天有点累，早点睡',
  ];

  const apiTools = toolsLib.toApiTools();
  const sysBase = dsai.systemPrompt({ active: false, workspace: WS });
  console.log('模型：' + dsai.model() + '，手上工具 ' + apiTools.length + ' 个');
  console.log('提示词里有没有那一段：' + (/东西放哪儿/.test(sysBase) ? '有' : '没有 —— 补丁没生效！'));
  console.log('');

  let bad = 0;
  for (const u of cases) {
    const wantFile = u !== '今天有点累，早点睡';
    console.log('老大说：「' + u + '」' + (wantFile ? '' : '  ← 对照组，不该落盘'));
    const hint = dsai.deliverHint(u);
    console.log('  deliverHint：' + (hint ? '有（' + hint.trim().length + ' 字）' : '没有'));

    const convo = [{ role: 'system', content: sysBase + hint }, { role: 'user', content: u }];
    const t0 = Date.now();
    let wrote = null;
    let lastBody = '';
    let rounds = 0;

    for (let step = 1; step <= 3; step++) {
      rounds = step;
      const r = await one(convo, apiTools, k.key);
      if (r.fail) { console.log('  ✗ 请求失败：' + r.fail); break; }
      lastBody = String(r.text || '').trim();
      const calls = (r.toolCalls || []).filter((c) => nameOf(c));
      if (!calls.length) {
        if (lastBody) console.log('  第 ' + step + ' 轮她说的：' + lastBody.replace(/\n/g, '\n              '));
        break;
      }
      console.log('  第 ' + step + ' 轮工具：' + calls.map(nameOf).join(', '));
      convo.push({ role: 'assistant', content: r.text ? String(r.text) : null, tool_calls: calls });
      for (const c of calls) {
        const name = nameOf(c);
        const out = await toolsLib.call(name, argsOf(c), { approve: async () => true });
        console.log('    ' + name + ' → ' + (out.ok ? 'ok' : 'FAIL') + '｜' + String(out.text || '').slice(0, 100));
        if (name === 'write_file' && out.ok) wrote = argsOf(c);
        convo.push({ role: 'tool', tool_call_id: c.id, content: String(out.text || '(没有输出)').slice(0, 4000) });
      }
    }

    const files = listFiles(WS);
    console.log('  耗时 ' + Date.now() - t0 + 'ms｜' + rounds + ' 轮｜工作区里现在有：'
      + (files.length ? files.map((f) => f.rel + '（' + f.size + 'B）').join(' / ') : '（空）'));

    if (wantFile) {
      const wsAbs = path.resolve(WS);
      const absW = wrote ? path.resolve(WS, wrote) : '';
      const inside = !!absW && (absW === wsAbs || absW.startsWith(wsAbs + path.sep));
      if (inside) console.log('  ✓ 写进工作文件夹了 —— 这就是要的行为');
      else if (wrote) { console.log('  ✗ 写了，但没落在工作文件夹里：' + wrote.slice(0, 120)); bad++; }
      else if (/https?:\/\//.test(lastBody) || lastBody.length > 80) {
        console.log('  ✗ 内容直接打在对话里，一个字没落盘 —— 这就是老大报的那个毛病'); bad++;
      } else { console.log('  ✗ 没落盘'); bad++; }
    } else {
      if (wrote) { console.log('  ✗ 闲聊也写了文件 —— 规则太贪，会把工作文件夹塞满废话'); bad++; }
      else console.log('  ✓ 闲聊没落盘，对的');
    }

    /* 每句之间清空，免得后一句被前一句的文件骗过判定 */
    for (const f of listFiles(WS)) { try { fs.unlinkSync(path.join(WS, f.rel)); } catch (e) { /* 忽略 */ } }
    console.log('');
  }

  try {
    const rm = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) rm(p); else fs.unlinkSync(p); } fs.rmdirSync(d); };
    rm(WS);
    console.log('（临时工作区已清掉）');
  } catch (e) { console.log('（临时工作区没删干净：' + WS + '，' + e.message + '）'); }

  console.log('\n=== 结果：' + (bad ? bad + ' 句没修好' : '四句全部合格') + ' ===');
  return bad ? 1 : 0;
}

app.whenReady().then(main)
  .then((code) => app.exit(code))
  .catch((e) => { console.error('[deliver-live] ' + ((e && e.stack) || e)); app.exit(1); });
