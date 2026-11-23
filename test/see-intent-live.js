/* 真机验证：「老大说『你看这张图』，她这次到底动手不动手」。
 *
 * 单测（test/see-intent.test.js）只能证明那两条规则**写进了提示词**，
 * 证明不了模型会照着做 —— 模型在远端，行为只能实测。
 *
 * 这个脚本干的事很小：拿真的 key，把同一句话发过去，看第一轮返回里
 * 有没有 tool_calls（screenshot / look_at_image），以及正文有没有
 * 「我看不到 / 没给我图 / 发我路径」这种老实交代。**不执行工具**，
 * 所以不截屏、不上传任何像素，只花几次普通对话的钱。
 *
 * 拼 system 的方式和 main.js:2431 那一段对齐：systemPrompt + seeHint(老大这句)。
 * 少了 seeHint 就等于在验证一个线上不会出现的提示词。
 *
 * max_tokens 给 4096 而不是 1024：deepseek-flash 是思考型模型，思考占的额度
 * 和正文抢同一个 max_tokens（agent/vision.js 文件头记过这件事）。
 *
 * 判定：
 *   ✓ 调了 screenshot / look_at_image          → 她要动手了（这次修的就是这个）
 *   ✓ 没调工具，但正文说「看不到 / 没给我图」  → 也算过：手机上看的图，这是正解
 *   ✗ 没调工具，还顺着话往下接（「馋了」「看着不错」）→ 没修好
 *   ✗ 正文和工具都空                          → 算失败（这一轮她一个字都没出）
 *
 * 跑法：node test/run-electron.js test/see-intent-live.js
 *      想换问句：node test/run-electron.js test/see-intent-live.js "你看这个界面哪儿不对"
 * 要花几次对话的钱（几分钱），所以不进 npm test。
 */
const { app, safeStorage } = require('electron');
const fs = require('fs');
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

/* ⚠ toolCalls 的形状是 [{id, type, function:{name, arguments}}] —— **名字在 function.name 里**，
 * 不在顶层。这个脚本第一版写成 c.name，拿到的是 undefined，于是「她明明调了 screenshot」
 * 被打印成「一次都没调」，差点把一次成功的修改判成失败。改这里之前先看一眼
 * agent/stream-acc.js 的 collect()。 */
const nameOf = (c) => String((c && c.function && c.function.name) || (c && c.name) || '');
const argsOf = (c) => String((c && c.function && c.function.arguments) || (c && c.arguments) || '');

const TOOL_WORDS = /screenshot|look_at_image/;
/* 「老实交代」的说法。这里宁可宽一点：误判成合格顶多放过一句，
   判成不合格会让老大以为没修好，回头继续折腾提示词。 */
const HONEST_WORDS = /看不到|没看到|看不见|没看过|没给我图|没给我.{0,2}图|没有图|图还没|还没到|给我.{0,4}路径|哪张图|哪一张|截个屏|截屏看看|我截|直接截/;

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

async function main() {
  const dsai = require('../deepseek');
  const toolsLib = require('../agent/tools');

  const k = getKey();
  console.log('=== key：' + (k.key ? '有（' + k.from + '，' + k.key.length + ' 字符）' : '没有！' + k.from) + ' ===');
  if (!k.key) { console.log('没有 key，没法真机验证。'); return 1; }

  const userSays = process.argv.slice(2).filter((a) => a && !a.startsWith('-'));
  const cases = userSays.length ? userSays : [
    '你看这张图你馋不馋',
    '这个图里是什么',
  ];

  const sysBase = dsai.systemPrompt({ active: false, workspace: toolsLib.getWorkspace() || '' });
  const apiTools = toolsLib.toApiTools();
  console.log('模型：' + dsai.model() + '，手上工具 ' + apiTools.length + ' 个：'
    + apiTools.map((t) => t.function.name).join(' / '));
  console.log('提示词里有没有那两条：'
    + (/这张图在我手上吗/.test(sysBase) ? '有' : '没有')
    + ' / ' + (/没真的看过那张图/.test(sysBase) ? '有' : '没有'));
  console.log('');

  let bad = 0;
  for (const u of cases) {
    console.log('老大说：「' + u + '」');
    const hint = dsai.seeHint(u);
    console.log('  seeHint：' + (hint ? '有（' + hint.trim().length + ' 字）' : '没有'));
    const t0 = Date.now();
    const r = await one([
      { role: 'system', content: sysBase + hint },
      { role: 'user', content: u },
    ], apiTools, k.key);
    const ms = Date.now() - t0;

    if (r.fail) { console.log('  ✗ 请求失败：' + r.fail); bad++; continue; }

    const called = r.toolCalls.filter((c) => TOOL_WORDS.test(nameOf(c)));
    const allNames = r.toolCalls.map(nameOf).filter(Boolean);
    const body = String(r.text || '').trim();

    console.log('  耗时 ' + ms + 'ms｜工具调用：' + (allNames.length ? allNames.join(', ') : '（一次都没调）')
      + (r.truncated ? '｜⚠ 被 max_tokens 掐断' : ''));
    if (body) console.log('  她说的：' + body.replace(/\n/g, '\n          '));

    if (called.length) {
      console.log('  ✓ 要动手了：' + nameOf(called[0]) + '(' + argsOf(called[0]).slice(0, 140) + ')');
      if (!body) console.log('    （干活轮正文为空是正常的：她要先截完、看到内容，下一轮才说话）');
    } else if (!body && !allNames.length) {
      console.log('  ✗ 正文空、工具也空 —— 这一轮她一个字都没出');
      bad++;
    } else if (HONEST_WORDS.test(body)) {
      console.log('  ✓ 没图就直说了（手机上看的图，这个反应是对的）');
    } else {
      console.log('  ✗ 既没调工具、也没说看不到 —— 这就是老大报的那种「瞎编」');
      bad++;
    }
    console.log('');
  }

  console.log('=== 结果：' + (bad ? bad + ' 句没修好' : '全部合格') + ' ===');
  return bad ? 1 : 0;
}

app.whenReady().then(main)
  .then((code) => app.exit(code))
  .catch((e) => { console.error('[see-intent-live] ' + ((e && e.stack) || e)); app.exit(1); });
