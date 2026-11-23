/* 诊断：「说话前瞥一眼屏幕」（cfg.proactiveLook）到底卡在哪一步。
 *
 * 为什么要有这个：那条路**任何一步失败都静默返回空串**（这是故意的 ——
 * 看不成就照常说话，不能因为没看清把话也憋回去）。代价是「开了但没生效」
 * 和「根本没开到」在他眼里长得一模一样。这个脚本把每一步摊开打印。
 *
 * 它和 main.js 里的 proactivePeek 走同一条路：同样的抓屏参数（index 0 /
 * maxWidth 1280）、同一个 vision.ask、同一个 cleanPeek。跑通就说明代码没问题，
 * 剩下的怀疑对象只能是「那一轮压根没触发主动搭话」。
 *
 * 要花一次 flash 视觉调用（几分钱），所以不进 npm test。
 * 跑法：node test/run-electron.js test/peek-doctor.js
 */
const { app, safeStorage, desktopCapturer, screen } = require('electron');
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

function readCfg() {
  const p = path.join(app.getPath('userData'), 'config.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) || {}; } catch (e) { return {}; }
}

/* 和 main.js:3359 那段 grab 逐行对齐 —— 诊断脚本一旦和真身不一致就没有意义了。 */
async function grab({ index, maxWidth }) {
  const displays = screen.getAllDisplays();
  if (!displays.length) return { ok: false, text: '没认出屏幕。' };
  const i = Math.min(Math.max(Number(index) || 0, 0), displays.length - 1);
  const d = displays[i];
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: {
      width: Math.round(d.size.width * d.scaleFactor),
      height: Math.round(d.size.height * d.scaleFactor),
    },
  });
  if (!sources.length) return { ok: false, text: '没抓到任何屏幕。' };
  const hit = sources.find((x) => String(x.display_id) === String(d.id)) || sources[i] || sources[0];
  let img = hit.thumbnail;
  if (!img || img.isEmpty()) return { ok: false, text: '抓到的那块屏是空的（没拿到像素）。' };
  if (maxWidth && img.getSize().width > maxWidth) {
    img = img.resize({ width: maxWidth, quality: 'good' });
  }
  return {
    ok: true,
    png: img.toPNG(),
    width: img.getSize().width,
    height: img.getSize().height,
    name: hit.name || '',
    count: sources.length,
    display: i + 1,
  };
}

async function main() {
  const proactive = require('../proactive');
  const visionLib = require('../agent/vision');
  let bad = 0;
  const fail = (m) => { bad++; console.log('  ✗ ' + m); };
  const ok = (m) => console.log('  ✓ ' + m);

  console.log('=== 1. 配置 ===');
  const cfg = readCfg();
  console.log('  proactive            = ' + cfg.proactive);
  console.log('  proactiveModel       = ' + cfg.proactiveModel);
  console.log('  proactiveLook        = ' + cfg.proactiveLook + (cfg.proactiveLook === true ? '' : '   ← 这里不是 true，proactivePeek 第一行就返回了'));
  console.log('  proactiveIdleMin     = ' + cfg.proactiveIdleMin);
  console.log('  proactiveQuietHours  = ' + JSON.stringify(cfg.proactiveQuietHours));
  if (cfg.proactiveLook !== true) fail('开关没开，后面的步骤真机上根本不会执行');

  console.log('=== 2. 三个前置条件（对应 proactivePeek 的 1639-1643 行）===');
  console.log('  cfg.proactiveLook === true   → ' + (cfg.proactiveLook === true));
  console.log('  cfg.proactiveModel !== false → ' + (cfg.proactiveModel !== false));
  const k = getKey();
  console.log('  dsai.getApiKey()             → ' + (k.key ? '有（' + k.from + '，' + k.key.length + ' 字符）' : '没有！' + k.from));
  if (!k.key) { fail('没有 key，proactivePeek 会静默返回空串'); }
  console.log('  screenGrab 是否赋值：只有 whenReady 里 setShotBackend 那段跑过才有，脚本里用同款 grab 代替');

  console.log('=== 3. 真抓屏（不落盘，和 proactivePeek 一样）===');
  let buf = null;
  try {
    const r = await grab({ index: 0, maxWidth: 1280 });
    if (!r || !r.ok || !Buffer.isBuffer(r.png) || !r.png.length) fail('抓屏失败：' + ((r && r.text) || '返回形状不对'));
    else {
      buf = r.png;
      ok('抓到 ' + r.width + 'x' + r.height + '，' + Math.round(r.png.length / 1024) + 'KB，'
        + '第 ' + r.display + '/' + r.count + ' 块屏「' + r.name + '」');
    }
  } catch (e) {
    fail('抓屏抛异常：' + ((e && e.message) || e));
  }

  if (buf && k.key) {
    console.log('=== 4. 真看图（会花钱，一次 flash 调用）===');
    console.log('  问句：' + proactive.peekQuestion());
    const t0 = Date.now();
    let v;
    try {
      v = await visionLib.ask({ image: buf, question: proactive.peekQuestion(), key: k.key, timeoutMs: 20000 });
    } catch (e) {
      v = { ok: false, text: '抛异常：' + ((e && e.message) || e) };
    }
    console.log('  耗时 ' + (Date.now() - t0) + 'ms，ok=' + (v && v.ok));
    if (!v || !v.ok) fail('看图失败：' + ((v && v.text) || '原因不明'));
    else {
      console.log('  模型原文：' + String(v.text || '').trim().split('\n').join('\n            '));
      const cleaned = proactive.cleanPeek(v.text);
      console.log('  cleanPeek 后：' + (cleaned ? '「' + cleaned + '」→ 会塞进提示词的 info.screen' : '(空串) → 走 B 档，她这次不会提屏幕'));
      if (!cleaned) fail('原文被判成「看不出来」，这一轮等于白看（但话还会照常说出来）');
    }
  } else {
    console.log('=== 4. 跳过真看图（前面某步已经断了）===');
  }

  console.log('=== 结果：' + (bad ? bad + ' 处断点' : '链路全通') + ' ===');
  if (!bad) console.log('  代码这条路没问题。如果你还是觉得「她没看屏幕」，那是这一轮压根没触发主动搭话 ——'
    + '\n  右键 →「她现在为什么不说」会告诉你卡在哪道闸。');
}

app.whenReady().then(main).then(() => app.exit(0)).catch((e) => { console.error('[peek-doctor] ' + (e && e.stack || e)); app.exit(1); });
