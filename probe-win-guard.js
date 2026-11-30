/* 看门狗的真机自测：起一个真的无边框透明窗口，人为制造几种「她消失了」的
 * 事故，看它自己回不回来。
 *
 * 和 test/win-guard.test.js 的分工：那边全是假窗口，测的是判断逻辑；这里测的是
 * 假窗口模拟不出来的那几条 —— screen.getAllDisplays()、真窗口的 isVisible()、
 * webContents.executeJavaScript() 探活、以及真实的事件时序。
 *
 * 跑法：node probe-win-guard.js
 * 会在屏幕上闪一个 400x300 的透明小窗，大约 8 秒，跑完自己退出。
 */
'use strict';

const { spawn } = require('child_process');

/* 普通 node 里跑的话，用 electron 把自己重新拉起来（跟 launch.js 一个道理：
   有些环境带着 ELECTRON_RUN_AS_NODE=1，那会让 electron 退化成 node） */
if (!process.versions.electron) {
  const electron = require('electron');
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [__filename], { env, stdio: 'inherit' });
  child.on('exit', (code) => process.exit(code || 0));
  return;
}

const { app, BrowserWindow, screen } = require('electron');
const path = require('path');
const { createGuard } = require('./win-guard.js');

const LOG_FILE = path.join(require('os').tmpdir(), 'probe-win-guard.log');
try { require('fs').unlinkSync(LOG_FILE); } catch (e) { /* 第一次没有 */ }
const lines = [];
function log(msg) {
  const line = new Date().toISOString() + '  ' + msg;
  lines.push(line);
  console.log('[guard] ' + msg);
  try { require('fs').appendFileSync(LOG_FILE, line + '\n', 'utf8'); } catch (e) { /* 无所谓 */ }
}

let bad = 0;
function ok(name, cond, extra) {
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 万一哪一步卡住，别把窗口留在屏幕上 */
setTimeout(() => {
  console.log('FAIL 超时（20s），强制退出');
  app.exit(1);
}, 20000).unref();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 400, height: 300, x: 600, y: 300,
    frame: false, transparent: true, skipTaskbar: true, show: false,
    webPreferences: { backgroundThrottling: false },
  });
  await win.loadURL('data:text/html,<body style="background:#123;color:#9cf;'
    + 'font:16px sans-serif;display:flex;align-items:center;justify-content:center">guard probe</body>');
  win.showInactive();

  const guard = createGuard({
    getWin: () => win,
    recreate: () => { throw new Error('本探针不验重建'); },
    getAreas: () => screen.getAllDisplays().map((d) => d.workArea),
    getHome: () => screen.getPrimaryDisplay().workArea,
    getPin: () => true,
    log: log,
    tickMs: 500,
    probeEvery: 1,
    probeTimeout: 1000,
  });

  guard.attach(win);
  guard.start();

  await sleep(1600);
  ok('起来之后窗口是可见的', win.isVisible());

  /* ---- 事故 1：被藏起来（不是老大按的） ---- */
  console.log('--- 人为 hide()，模拟「她不见了，进程还在」');
  win.hide();
  await sleep(1600);
  ok('被藏起来 → 看门狗自己拉回来', win.isVisible());

  /* ---- 事故 2：窗口跑到屏幕外（拔显示器 / 改分辨率） ---- */
  console.log('--- 把窗口挪到 (-5000, -5000)，模拟拔掉显示器');
  win.setBounds({ x: -5000, y: -5000, width: 400, height: 300 });
  await sleep(1600);
  const b = win.getBounds();
  const area = screen.getPrimaryDisplay().workArea;
  const inView = b.x < area.x + area.width && b.x + b.width > area.x
    && b.y < area.y + area.height && b.y + b.height > area.y;
  ok('位置跑到屏幕外 → 被拉回可见区', inView, JSON.stringify(b));

  /* ---- 事故 3：渲染进程崩掉 ---- */
  console.log('--- 强制杀掉渲染进程，模拟 GPU 崩 / OOM');
  const before = win.webContents.getOSProcessId();
  try { process.kill(before, 'SIGKILL'); } catch (e) { log('杀进程失败：' + e.message); }
  await sleep(3500);
  const alive = win.isVisible() && win.webContents.getOSProcessId() !== before;
  ok('渲染进程被杀 → 页面重新加载起来了', alive,
    'visible=' + win.isVisible() + ' newPid=' + (() => { try { return win.webContents.getOSProcessId(); } catch (e) { return '?'; } })()
    + ' oldPid=' + before);

  /* ---- 日志必须真的落了盘 ---- */
  let disk = '';
  try { disk = require('fs').readFileSync(LOG_FILE, 'utf8'); } catch (e) { disk = ''; }
  ok('日志落到文件里了', disk.split('\n').filter(Boolean).length >= 5,
    '行数=' + disk.split('\n').filter(Boolean).length + ' 文件=' + LOG_FILE);

  console.log('\n' + (bad ? 'FAIL' : 'OK') + '  看门狗真机自测，失败 ' + bad + ' 项');
  console.log('日志：' + LOG_FILE);
  guard.stop();
  app.exit(bad ? 1 : 0);
}).catch((e) => {
  console.error('探针自身抛错：', e);
  app.exit(1);
});
