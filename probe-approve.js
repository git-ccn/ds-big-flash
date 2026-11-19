'use strict';
/* 审批链路的渲染层探针：把 bubble.html / say.html **真的加载起来**，推消息，读 DOM。
 *
 * 为什么要有它：审批这条路横跨三层（main.js 的 askApprove → preload 的白名单 → 页面
 * 的事件处理），而中间那层最容易出事 —— `ipcRenderer` 对没人监听的 channel 完全静默，
 * 少写一个名字不报错、不警告，只表现成「页面明明写了处理逻辑，却一点反应都没有」。
 * 2026-11 就是这样漏掉了 `bubble:act`（动作行一句都显示不出来）。
 * 纯字符串的静态守卫挡不住这种回归，只有把页面真跑起来才测得到。
 *
 * 跑法：npm run approve-probe（= node launch.js --approve-probe）
 *   走 launch.js 是为了摘掉 ELECTRON_RUN_AS_NODE —— 带着它 electron.exe 会退化成
 *   普通 node，require('electron').app 直接是 undefined。
 *
 * ⚠️ 输出用 fs.writeSync(1)，不用 console.log：Windows 上 Electron 的 stdout 接到
 *    管道时，app.exit() 会把还没刷出去的内容一起带走（表现为「跑完了但一个字都没有」）。
 */

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

const results = [];
function ok(cond, name, extra) {
  results.push((cond ? 'pass ' : 'FAIL ') + name + (extra === undefined ? '' : '  -> ' + extra));
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* 中间要先 destroy 一个窗口再建下一个：不拦这个事件，最后一个窗口一关 app 就退出了 */
app.on('window-all-closed', () => { /* 什么都不做 */ });

app.whenReady().then(async () => {
  /* 气泡那边报上来的 resize / eos，用来验证「审批问句不算打完字」 */
  const evs = [];
  ipcMain.on('bubble:resize', () => evs.push('resize'));
  ipcMain.on('bubble:eos', () => evs.push('eos'));

  /* ---------------- 气泡：审批问句 ---------------- */
  const w = new BrowserWindow({
    show: false,                              // 不真显示：只看 DOM，别在老大屏幕上闪
    webPreferences: {
      preload: path.join(__dirname, 'bubble-preload.js'),
      contextIsolation: true,
      backgroundThrottling: false,            // 隐藏窗口默认会被节流，measure 就不跑了
    },
  });
  await w.loadFile(path.join(__dirname, 'layer', 'bubble.html'));
  await wait(400);

  w.webContents.send('bubble:start', {});
  w.webContents.send('bubble:ask', {
    text: '先问你一声：我想跑一条命令 —— 这个不是只读的：\n'
      + 'npm test\n\n回「给」我就动手；「不给」我就不动；「这类都行」这一轮不再问这类。',
  });
  await wait(400);

  const s1 = await w.webContents.executeJavaScript(
    "({cls:document.getElementById('bubble').className,"
    + " txt:document.getElementById('txt').textContent,"
    + " caret:getComputedStyle(document.getElementById('caret')).display})");

  ok(/ask/.test(s1.cls), '气泡加上了 ask 样式', JSON.stringify(s1.cls));
  ok(s1.txt.includes('npm test'), '问句整段上屏', s1.txt.slice(0, 24));
  ok(s1.txt.includes('回「给」'), '提示语也上屏了（老大知道怎么回）');
  ok(s1.caret === 'none', '审批问句不显示打字光标', s1.caret);
  ok(evs.filter((x) => x === 'eos').length === 0, '审批问句不发 eos（停留交给主进程的 pin）',
    JSON.stringify(evs));
  ok(evs.includes('resize'), '气泡高度报上去了（窗口会跟着长高）');

  /* 答完：主进程发一条空 text，问句要被擦掉 */
  w.webContents.send('bubble:ask', { text: '' });
  await wait(250);
  const s2 = await w.webContents.executeJavaScript(
    "({cls:document.getElementById('bubble').className,"
    + " txt:document.getElementById('txt').textContent})");
  ok(!/ask/.test(s2.cls), '答完后 ask 样式撤掉', JSON.stringify(s2.cls));
  ok(s2.txt === '', '答完后问句被擦掉', JSON.stringify(s2.txt));

  /* 动作行接着接管气泡（这一条就是 bubble:act 白名单那个坑的回归测试） */
  w.webContents.send('bubble:act', { text: '我跑一下 npm test' });
  await wait(250);
  const s3 = await w.webContents.executeJavaScript(
    "({cls:document.getElementById('bubble').className,"
    + " txt:document.getElementById('txt').textContent})");
  ok(/act/.test(s3.cls), '审批之后动作行能接上气泡', JSON.stringify(s3.cls));
  ok(!/ask/.test(s3.cls), '动作行来了会清掉审批样式', JSON.stringify(s3.cls));
  ok(s3.txt.includes('npm test'), '动作行文字也对', s3.txt);

  w.destroy();
  await wait(150);

  /* ---------------- 输入条：审批态的文案与按钮 ---------------- */
  const sw = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'say-preload.js'),
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  await sw.loadFile(path.join(__dirname, 'layer', 'say.html'));
  await wait(400);

  const read = () => sw.webContents.executeJavaScript(
    "({ph:document.getElementById('in').placeholder,"
    + " btn:document.getElementById('btn').textContent,"
    + " cls:document.getElementById('btn').className})");

  const a = await read();
  ok(a.ph.includes('和鲸鱼娘说句话'), '空闲态占位符正常', a.ph);
  ok(a.btn === '\u27A4', '空闲态按钮是发送', JSON.stringify(a.btn));

  sw.webContents.send('say:state', { busy: true, ask: true, note: '等你一句话' });
  await wait(200);
  const b = await read();
  ok(b.ph.includes('给') && b.ph.includes('不给'), '审批态占位符告诉老大怎么回', b.ph);
  ok(b.btn === '\u27A4', '审批态按钮是「发送」而不是「停下」', JSON.stringify(b.btn));
  ok(!/stop/.test(b.cls), '审批态按钮没有 stop 样式', JSON.stringify(b.cls));

  sw.webContents.send('say:state', { busy: true, ask: false, note: '我看看 main.js' });
  await wait(200);
  const c = await read();
  ok(c.btn === '\u25A0', '结案后按钮回到「停下」', JSON.stringify(c.btn));
  ok(/stop/.test(c.cls), '结案后按钮有 stop 样式', JSON.stringify(c.cls));
  ok(c.ph.includes('main.js'), '结案后占位符回到她的实时播报', c.ph);

  sw.destroy();
  done();
}).catch((e) => {
  ok(false, '探针中途崩了', (e && e.message) || String(e));
  done(2);
});

function done(code) {
  const bad = results.filter((r) => r.startsWith('FAIL')).length;
  const text = results.join('\n') + '\n\n'
    + (bad ? 'FAILED ' + bad + ' / ' + results.length : 'ALL PASS ' + results.length) + '\n';
  try { fs.writeSync(1, text); } catch (e) { /* 管道没了就算了 */ }
  app.exit(code || (bad ? 1 : 0));
}
