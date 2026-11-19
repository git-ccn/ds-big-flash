/* 临时端到端：真 key、真 Breeze 流、真 Electron 窗口，量「说话 → 出声」到底几毫秒。
   跟 stream-probe 的区别：那个喂的是本地 mp3 分块，这个是真的走完 speak() → 本地路由 → 页面。
   跑完可删。 */
'use strict';
const { app, BrowserWindow } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const voice = require('../voice');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.disableHardwareAcceleration();

const cfg = JSON.parse(fs.readFileSync(
  'C:/Users/qgsb-/AppData/Roaming/ds-whale-desktop/config.json', 'utf8'));

const TEXTS = [
  '老大，我在的，有事你说。',
  '这个音色延迟是不是有点高啊，我字都打完了声音还没出来。',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 页面里照 layer/voice.js 的样子播：AudioContext + 分析节点 + <audio> */
function pageScript(url) {
  return `(() => new Promise((resolve) => {
    const t0 = performance.now();
    const log = {};
    const a = new Audio(${JSON.stringify(url)});
    a.preload = 'auto';
    try {
      const ctx = window.__ctx || (window.__ctx = new (window.AudioContext || window.webkitAudioContext)());
      const src = ctx.createMediaElementSource(a);
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      src.connect(an);
      an.connect(ctx.destination);
      log.分析节点 = '接上了';
    } catch (e) { log.分析节点 = '没接上：' + e.message; }

    let done = false;
    const fin = (why, extra) => {
      if (done) return;
      done = true;
      log.结论 = why;
      resolve(JSON.stringify(Object.assign(log, extra || {})));
    };
    a.addEventListener('playing', () => {
      log.出声 = Math.round(performance.now() - t0);
      setTimeout(() => fin('播起来了'), 250);
    }, { once: true });
    a.addEventListener('error', () => fin('报错了', { 错误码: a.error && a.error.code }));
    a.play().catch((e) => fin('play 被拒', { 原因: e.message }));
    setTimeout(() => fin('超时', { readyState: a.readyState }), 25000);
  }))()`;
}

app.whenReady().then(async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><meta charset="utf-8"><body>e2e</body>');
    }
    if (!voice.route(req, res, req.url)) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  await win.loadURL('http://127.0.0.1:' + port + '/');
  await sleep(400);

  /* 照真实启动流程来：主进程先握手，页面先建 AudioContext，都热了再计时 */
  try { voice.warmup(); } catch (e) { /* ignore */ }
  await win.webContents.executeJavaScript('window.__ctx = new (window.AudioContext || window.webkitAudioContext)(); "ok"');
  await sleep(900);

  const opts = {
    provider: 'breeze',
    voice: cfg.voiceName,
    rate: cfg.voiceRate,
    breeze: { apiKey: cfg.breezeApiKey },
    fallbackToEdge: false,
  };

  let worst = 0;
  for (let i = 0; i < TEXTS.length; i++) {
    const t0 = Date.now();
    const r = await voice.speak(TEXTS[i], opts);
    const speakMs = Date.now() - t0;
    if (!r) { console.log('第' + (i + 1) + '句：没合成出来（限流或余额）'); continue; }

    const page = JSON.parse(await win.webContents.executeJavaScript(pageScript(r.url)));
    const total = speakMs + (page.出声 || 0);
    if (page.出声) worst = Math.max(worst, total);

    console.log('第' + (i + 1) + '句（' + TEXTS[i].length + ' 字）'
      + '  speak 返回 ' + speakMs + 'ms'
      + '  页面出声 ' + (page.出声 === undefined ? '-' : page.出声 + 'ms')
      + '  → 合计 ' + total + 'ms'
      + '  [' + page.结论 + (page.分析节点 ? ' / 分析节点' + page.分析节点 : '') + ']');

    await sleep(600);
  }

  console.log('\n最慢一句端到端：' + worst + 'ms');
  voice.dispose();
  srv.close();
  app.exit(0);
});
