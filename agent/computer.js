/* ===========================================================================
 * 电脑操作桥（Node → PowerShell）
 *
 * 这个文件只负责**把一次请求安全地送进固定脚本**：
 *   · 请求写成临时 JSON 文件（不拼命令行，中文/引号/换行都不会出问题）；
 *   · spawn 的是 agent/ps/input.ps1 这个**固定脚本**，模型给不了任意 PowerShell；
 *   · stdout 只认最后一行 JSON，stderr 只拿来兜错误；
 *   · 超时 / 退出 / 临时文件清理都在这里做。
 *
 * wait 动作在 Node 里做：PowerShell 每次启动要几百毫秒，等 2 秒没必要再起进程。
 * ========================================================================= */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT = path.join(__dirname, 'ps', 'input.ps1');
const TIMEOUT_MS = 25_000;

function tmpFile() {
  return path.join(os.tmpdir(), 'ds-computer-' + process.pid + '-' + Date.now() + '-' +
    Math.random().toString(16).slice(2) + '.json');
}

function parseJsonLine(s) {
  const text = String(s || '').trim();
  if (!text) return null;
  /* 正常只有一行；万一有警告混在 stdout，从后往前找第一条能解析的 JSON */
  const lines = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const v = JSON.parse(lines[i]);
      if (v && typeof v === 'object') return v;
    } catch (e) { /* 继续往前找 */ }
  }
  return null;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    if (signal && typeof signal.addEventListener === 'function') {
      const h = () => { clearTimeout(t); resolve(); };
      signal.addEventListener('abort', h, { once: true });
    }
  });
}

/**
 * 跑一次电脑操作。
 * @param {object} req  { action, ... } —— 见 agent/ps/input.ps1 的 switch
 * @param {{signal?:AbortSignal, timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:boolean,text:string, [k:string]:any}>}
 */
async function run(req, opts) {
  const o = opts || {};
  const request = req || {};
  const action = String(request.action || '');

  /* wait 不启 PowerShell：她有时候只是等界面加载 */
  if (action === 'wait') {
    const ms = Math.min(Math.max(Number(request.ms) || 1000, 100), 30_000);
    await sleep(ms, o.signal);
    if (o.signal && o.signal.aborted) return { ok: false, text: '等待被取消了。' };
    return { ok: true, text: '等了 ' + ms + ' 毫秒。' };
  }

  if (!fs.existsSync(SCRIPT)) {
    return { ok: false, text: '电脑操作脚本不见了：' + SCRIPT };
  }

  const file = tmpFile();
  try {
    fs.writeFileSync(file, JSON.stringify(request), 'utf8');
  } catch (e) {
    return { ok: false, text: '写临时请求失败：' + String((e && e.message) || e) };
  }

  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      try { fs.unlinkSync(file); } catch (e) { /* 删不掉不影响结果 */ }
      resolve(r);
    };

    let child;
    try {
      child = spawn('powershell', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', SCRIPT, '-RequestFile', file,
      ], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      done({ ok: false, text: '启动 PowerShell 失败：' + String((e && e.message) || e) });
      return;
    }

    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.stderr.on('data', (c) => { err += c.toString('utf8'); });

    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) { /* 已经退出 */ }
      done({ ok: false, text: '电脑操作超时（' + Math.round(TIMEOUT_MS / 1000) + ' 秒），已经放弃这一步。' });
    }, Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : TIMEOUT_MS);

    if (o.signal && typeof o.signal.addEventListener === 'function') {
      if (o.signal.aborted) {
        try { child.kill(); } catch (e) { /* 忽略 */ }
      } else {
        o.signal.addEventListener('abort', () => {
          try { child.kill(); } catch (e) { /* 忽略 */ }
        }, { once: true });
      }
    }

    child.on('error', (e) => {
      clearTimeout(timer);
      done({ ok: false, text: '启动 PowerShell 失败：' + String((e && e.message) || e) });
    });

    child.on('close', () => {
      clearTimeout(timer);
      const j = parseJsonLine(out);
      if (j && typeof j.ok === 'boolean') {
        done({ ok: j.ok, text: String(j.text || ''), raw: j });
        return;
      }
      const detail = String(err || out || '').trim().slice(0, 300);
      done({ ok: false, text: '电脑操作没有返回结果' + (detail ? '：' + detail : '。') });
    });
  });
}

module.exports = { run, SCRIPT, TIMEOUT_MS };
