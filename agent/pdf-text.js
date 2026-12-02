/* ===========================================================================
 * PDF 文字层提取 —— 用 Electron 自带的 Chromium PDF 阅读器
 *
 * 做法：开一个隐藏 BrowserWindow 加载本地 PDF → selectAll → copy → 读剪贴板。
 * 不引 pdfjs，也不自己解析 PDF；文字版 PDF 能拿到正文，扫描版拿不到（正好用来
 * 判断「这是图片版」）。
 *
 * ⚠️ 这个模块只能在 Electron 主进程里 require（electron 的 BrowserWindow /
 *    clipboard）。纯 node 单测通过 document.js 注入假后端来测，不直接 require。
 * ⚠️ 剪贴板会被临时占用；读完尽量把原来的文本还回去（图片剪贴板拿不到文本，
 *    就只好留着新文字）。
 * ========================================================================= */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const DEFAULT_TIMEOUT = 20000;

/* ---------------------------------------------------------- pdftotext（优先）
 * 不引 npm 依赖。Git for Windows 自带 pdftotext.exe；一些 poppler 安装也有。
 * 它只读、参数固定、不走 shell —— 比让 Chromium 去选中/复制稳得多。
 * 找不到就回落 Chromium；两者都不行时，document.js 会按「没有文字层」处理。
 */
function findPdftotext() {
  const local = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'mingw64', 'bin', 'pdftotext.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'mingw64', 'bin', 'pdftotext.exe'),
    local ? path.join(local, 'Programs', 'Git', 'mingw64', 'bin', 'pdftotext.exe') : '',
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'poppler', 'bin', 'pdftotext.exe'),
    'C:\\msys64\\mingw64\\bin\\pdftotext.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (e) { /* 跳过 */ }
  }
  return 'pdftotext';   // 交给 PATH；spawn 会报 ENOENT
}

function runPdftotext(filePath, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    let out = '';
    let err = '';
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      try { if (child) child.kill(); } catch (e) { /* 已经退出 */ }
      resolve(r);
    };
    try {
      child = spawn(findPdftotext(), ['-layout', '-enc', 'UTF-8', String(filePath), '-'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (e) {
      resolve({ ok: false, code: 'SPAWN', error: String((e && e.message) || e) });
      return;
    }
    const timer = setTimeout(() => done({ ok: false, code: 'TIMEOUT', error: 'pdftotext 超时' }), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => {
      clearTimeout(timer);
      done({ ok: false, code: (e && e.code) || 'ERROR', error: String((e && e.message) || e) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({
        ok: code === 0,
        code: code === 0 ? 'OK' : 'EXIT',
        text: out.replace(/^\uFEFF/, ''),
        error: String(err || '').trim().slice(-400),
      });
    });
  });
}

/**
 * @param {string} filePath
 * @param {{timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:boolean,text:string,pages?:number|null,via?:string}>}
 */
async function readPdfText(filePath, opts) {
  const timeoutMs = Math.min(Math.max(Number(opts && opts.timeoutMs) || DEFAULT_TIMEOUT, 3000), 60000);

  /* 1) pdftotext：有就用，快且稳 */
  const pd = await runPdftotext(filePath, timeoutMs);
  if (pd.ok) {
    const raw = String(pd.text || '');
    const pages = (raw.match(/\f/g) || []).length + (/\f\s*$/.test(raw) ? 0 : 1);
    /* pdftotext 在最后一页后面也会写一个 \f；先去掉尾部的，再把中间的分页换成人话 */
    const text = raw.replace(/\f\s*$/, '').replace(/\f/g, '\n\n--- 分页 ---\n\n').trim();
    return { ok: true, text, pages: Math.max(1, pages), via: 'pdftotext' };
  }
  /* 加密 / 损坏 / 超时：交给 Chromium 再试一次；ENOENT 也一样 */
  const chrome = await readPdfTextChromium(filePath, { timeoutMs });
  if (chrome.ok && String(chrome.text || '').trim()) return chrome;
  if (pd.code === 'ENOENT') {
    return { ok: true, text: '', pages: null, via: 'none' };   // 没有工具 + 没有文字层
  }
  return {
    ok: false,
    text: 'PDF 解析失败：' + (pd.error || pd.code || '未知原因') +
      (chrome.ok ? '' : '\n' + (chrome.text || '')),
  };
}

/* ---------------------------------------------------- Chromium 兜底（老路径） */
async function readPdfTextChromium(filePath, opts) {
  const { BrowserWindow, clipboard } = require('electron');
  const timeoutMs = Math.min(Math.max(Number(opts && opts.timeoutMs) || DEFAULT_TIMEOUT, 3000), 60000);
  const fileUrl = pathToFileURL(String(filePath)).toString();

  return new Promise((resolve) => {
    let win = null;
    let settled = false;
    let timer = null;

    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (win && !win.isDestroyed()) win.destroy(); } catch (e) { /* 已经没了 */ }
      resolve(r);
    };

    timer = setTimeout(() => finish({ ok: false, text: '读 PDF 超时了（' + Math.round(timeoutMs / 1000) + ' 秒）。' }), timeoutMs);

    try {
      win = new BrowserWindow({
        show: false,
        opacity: 0,                      // 透明：不挡老大，但 Chromium 会真的渲染
        skipTaskbar: true,
        width: 1200,
        height: 900,
        webPreferences: {
          plugins: true,                 // Chromium 内置 PDF 阅读器
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          backgroundThrottling: false,    // 隐藏窗口也要老老实实渲染
        },
      });
    } catch (e) {
      finish({ ok: false, text: '创建 PDF 读取窗口失败：' + String((e && e.message) || e) });
      return;
    }

    /* 只允许加载这一个本地 PDF；不让它跳走到别处、也不让开新窗口 */
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e, url) => {
      if (String(url) !== fileUrl) e.preventDefault();
    });

    win.webContents.once('did-fail-load', (_e, code, desc) => {
      finish({ ok: false, text: 'PDF 打不开：' + (desc || '加载失败') + '（' + code + '）' });
    });

    win.webContents.once('did-finish-load', async () => {
      try {
        /* PDF 阅读器是异步渲染的；did-finish-load 时文字层不一定就绪。
         * 透明窗口 showInactive 一下，让 Chromium 真的排版/渲染出文字层 ——
         * 纯 show:false 时实测 selectAll/copy 是空的。 */
        await new Promise((r) => setTimeout(r, 500));
        try { win.showInactive(); } catch (e) { /* 忽略 */ }
        try { win.webContents.focus(); } catch (e) { /* 忽略 */ }
        await new Promise((r) => setTimeout(r, 250));

        let oldText = '';
        try { oldText = clipboard.readText(); } catch (e) { /* 剪贴板里不是文本 */ }

        /* 先清空剪贴板，避免「复制没成功、读到上一次的旧内容」被当成 PDF 正文 */
        try { clipboard.clear(); } catch (e) { /* 忽略 */ }

        win.webContents.selectAll();
        win.webContents.copy();
        await new Promise((r) => setTimeout(r, 250));

        let text = '';
        try { text = clipboard.readText(); } catch (e) { text = ''; }

        /* 程序化 selectAll/copy 偶尔不生效：再补一次键盘 Ctrl+A / Ctrl+C */
        if (!String(text || '').trim()) {
          try { clipboard.clear(); } catch (e) { /* 忽略 */ }
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] });
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] });
          await new Promise((r) => setTimeout(r, 80));
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'C', modifiers: ['control'] });
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'C', modifiers: ['control'] });
          await new Promise((r) => setTimeout(r, 250));
          try { text = clipboard.readText(); } catch (e) { text = ''; }
        }

        /* 还原剪贴板里原来的文本（如果有） */
        if (oldText) {
          try { clipboard.writeText(oldText); } catch (e) { /* 忽略 */ }
        }

        finish({ ok: true, text: String(text || ''), pages: null });
      } catch (e) {
        finish({ ok: false, text: '从 PDF 复制文字失败：' + String((e && e.message) || e) });
      }
    });

    win.loadURL(fileUrl).catch((e) => {
      finish({ ok: false, text: '加载 PDF 失败：' + String((e && e.message) || e) });
    });
  });
}

module.exports = { readPdfText };
