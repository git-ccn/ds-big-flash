'use strict';

/* 把一次工具调用翻译成一句人话，贴在头顶气泡里。
 *
 * 为什么要有这个模块：干活轮原来是全程静音的 —— 气泡一个字都不出，
 * 看起来就像卡死了。让模型自己写旁白最像人，但每多一次工具往返就多一次
 * 模型输出（更慢更贵），而且很容易退回成刷屏（上一轮刚因为这个删掉过）。
 *
 * 这里的做法**一个 token 都不花**：从工具名和参数里把真实对象抠出来，
 * 拼成「我看看 main.js」「我跑一下 npm test」。
 * 因为播报的是**真实动作**，每次都不一样，所以不会像固定文案那样变成复读机。
 *
 * 纯函数、不碰 electron、不碰时钟 —— 和 bubble-gate.js 一样能被单测兜住。
 */

/* 目标名（文件名 / 命令 / 搜索词）最多显示多少字。
   气泡宽度就那么点，再长会折成两行，反而看不清。 */
const TARGET_MAX = 22;

/* 动作行的总长度上限（含「我看看 」这几个字） */
const BUSY_MAX = 30;

/**
 * 压平 + 截断。
 *
 * args 是**模型给的**，里面完全可能有换行、制表符、以及 U+202E 这类
 * 双向覆写符 —— 直接贴进气泡会把排版搞乱，甚至把后面的字倒过来显示。
 * 气泡用 textContent 渲染，没有 XSS 风险，但显示错乱这件事得自己挡。
 */
function clean(s, max) {
  let t = String(s == null ? '' : s)
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (max && t.length > max) t = t.slice(0, max - 1).replace(/\s+$/, '') + '…';
  return t;
}

/**
 * 参数解析。loop.js 传下来的是 tool_call 里的**原始 JSON 字符串**
 * （见 agent/loop.js 的 emit('tool:start', ...)），所以这里很可能要 parse。
 * 解析失败**不抛** —— 动作行是锦上添花，不能因为它把整轮搞崩。
 */
function parseArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  const t = String(raw == null ? '' : raw).trim();
  if (!t) return {};
  try {
    const v = JSON.parse(t);
    return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  } catch (e) {
    return {};
  }
}

/** 按给定顺序挑第一个有内容的字符串字段（不同工具、不同 MCP 服务商叫法不一样） */
function pickFirst(args, keys) {
  for (const k of keys) {
    const v = args[k];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

/** 取路径最后一段：D:\a\b\main.js → main.js */
function baseName(p) {
  const t = clean(p, 300);
  if (!t) return '';
  const parts = t.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : t;
}

/** 网址只要域名，全链接太长而且是噪音 */
function siteOf(u) {
  const t = clean(u, 300);
  if (!t) return '';
  try {
    const host = new URL(/^[a-z]+:\/\//i.test(t) ? t : 'https://' + t).hostname;
    return host.replace(/^www\./i, '');
  } catch (e) {
    return t;
  }
}

/**
 * 命令行参数里可能有密钥（--token=xxx、--api-key=xxx）。
 * 播报是给老大看的，不该把密钥顺带糊到屏幕上。
 */
function maskSecret(tok) {
  const s = String(tok);
  if (!/(?:token|secret|passw|pwd|apikey|api-key|auth|key)/i.test(s)) return s;
  const i = s.indexOf('=');
  if (i < 0) return s;
  return s.slice(0, i + 1) + '***';
}

/** run_command：program + 前几个参数拼成一行 */
function cmdOf(args) {
  const prog = clean(pickFirst(args, ['program', 'command', 'cmd', 'exe']), 40);
  const arr = Array.isArray(args.args) ? args.args : (Array.isArray(args.arguments) ? args.arguments : []);
  const rest = arr
    .filter((a) => a !== null && a !== undefined && String(a).trim())
    .slice(0, 3)
    .map((a) => clean(maskSecret(a), 30))
    .filter(Boolean)
    .join(' ');
  return clean(prog + (rest ? ' ' + rest : ''), TARGET_MAX);
}

/** 统一出口：保证三个字段都说得出口 */
function build(text, ok, fail) {
  const t = clean(text, BUSY_MAX);
  return {
    text: t || '我动一下手',
    ok: clean(ok, BUSY_MAX) || '这一步好了',
    fail: clean(fail, BUSY_MAX) || '这一步没成',
  };
}

/**
 * @param {string} name  工具名，可能是内置的也可能是 MCP 的（mcp__xxx__yyy）
 * @param {string|object} rawArgs  原始 JSON 字符串（或已解析的对象）
 * @returns {{text: string, ok: string, fail: string}}
 *          text=正在做，ok=做成了的短句，fail=没做成的短句
 */
function actLine(name, rawArgs) {
  const full = String(name == null ? '' : name);
  const args = parseArgs(rawArgs);

  /* MCP 工具名一般形如 mcp__server__tool，播报时只留最后那段才像人话 */
  const short = full.indexOf('__') >= 0 ? full.slice(full.lastIndexOf('__') + 2) : full;

  if (full === 'read_file' || short === 'read_file') {
    const f = baseName(pickFirst(args, ['path', 'file_path', 'file', 'filename', 'target']));
    if (f) return build('我看看 ' + f, f + ' 看完了', f + ' 没看成');
    return build('我翻一下文件', '看完了', '没翻成');
  }

  if (full === 'find_files' || short === 'find_files') {
    const p = clean(pickFirst(args, ['pattern', 'glob', 'name', 'path']), 18);
    if (p) return build('我找一下 ' + p, '找到了', '没找到');
    return build('我找一下文件', '找到了', '没找到');
  }

  if (full === 'search_files' || short === 'search_files') {
    const q = clean(pickFirst(args, ['pattern', 'query', 'q', 'keyword']), 14);
    if (q) return build('我搜一下代码「' + q + '」', '搜到了', '没搜到');
    return build('我搜一下代码', '搜到了', '没搜到');
  }

  if (full === 'list_dir' || short === 'list_dir') {
    const d = baseName(pickFirst(args, ['path', 'dir', 'directory', 'target']));
    if (d && d !== '.' && d !== '..') return build('我看看 ' + d, '看完了', '没看成');
    return build('我看看目录', '看完了', '没看成');
  }

  if (full === 'edit_file' || short === 'edit_file') {
    const f = baseName(pickFirst(args, ['path', 'file_path', 'file', 'filename', 'target']));
    if (f) return build('我改一下 ' + f, f + ' 改好了', f + ' 没改成');
    return build('我改一下文件', '改好了', '没改成');
  }

  if (full === 'write_file' || short === 'write_file') {
    const f = baseName(pickFirst(args, ['path', 'file_path', 'file', 'filename', 'target']));
    if (f) return build('我在写 ' + f, f + ' 写好了', f + ' 没写成');
    return build('我在写东西', '写好了', '没写成');
  }

  if (full === 'run_command' || short === 'run_command') {
    const c = cmdOf(args);
    if (c) return build('我跑一下 ' + c, '跑完了', '这条命令没成');
    return build('我去跑个命令', '跑完了', '这条命令没成');
  }

  if (full === 'web_search' || short === 'web_search') {
    const q = clean(pickFirst(args, ['query', 'q', 'keyword', 'keywords', 'search']), 16);
    if (q) return build('我搜一下「' + q + '」', '搜到了', '没搜到');
    return build('我搜一下', '搜到了', '没搜到');
  }

  if (full === 'web_fetch' || short === 'web_fetch') {
    const s = siteOf(pickFirst(args, ['url', 'href', 'link']));
    if (s) return build('我打开 ' + s + ' 看看', s + ' 看完了', s + ' 没打开');
    return build('我打开个网页看看', '看完了', '没打开');
  }

  if (full === 'open_url' || short === 'open_url') {
    const s = siteOf(pickFirst(args, ['url', 'href', 'link']));
    if (s) return build('我在浏览器打开 ' + s, '打开了', '没打开');
    return build('我打开个网页', '打开了', '没打开');
  }

  if (full === 'computer' || short === 'computer') {
    const action = clean(pickFirst(args, ['action']), 20);
    const target = clean(pickFirst(args, ['window', 'name', 'keys', 'text']), 14);
    const map = {
      list_windows: ['我看看有哪些窗口', '看完了', '没看成'],
      focus_window: ['我切到 ' + (target || '那个窗口'), '切好了', '没切成'],
      launch_app: ['我打开 ' + (target || '个软件'), '打开了', '没打开'],
      ui_tree: ['我看看界面', '看完了', '没看成'],
      ui_click: ['我点一下 ' + (target || '那个控件'), '点好了', '没点成'],
      ui_set_text: ['我填一下 ' + (target || '输入框'), '填好了', '没填成'],
      type_text: ['我打字', '打好了', '没打成'],
      press_key: ['我按 ' + (target || '个键'), '按好了', '没按成'],
      click: ['我点一下屏幕', '点好了', '没点成'],
      move: ['我移一下鼠标', '好了', '没动成'],
      scroll: ['我滚一下', '好了', '没滚成'],
      drag: ['我拖一下', '好了', '没拖成'],
      screen_info: ['我看看屏幕信息', '看完了', '没看成'],
      wait: ['我等一下', '好了', '没等到'],
    };
    const m = map[action] || ['我操作一下电脑', '好了', '没成'];
    return build(m[0], m[1], m[2]);
  }

  if (full === 'copy_file' || short === 'copy_file') {
    const f = baseName(pickFirst(args, ['from', 'path', 'file']));
    if (f) return build('我存一下 ' + f, f + ' 存好了', f + ' 没存成');
    return build('我存个文件', '存好了', '没存成');
  }

  if (full === 'screenshot' || short === 'screenshot') {
    const d = clean(pickFirst(args, ['display', 'screen', 'monitor']), 6);
    if (d) return build('我看看你屏幕（' + d + '）', '看完了', '没看清');
    return build('我看看你屏幕', '看完了', '没看清');
  }

  if (full === 'look_at_image' || short === 'look_at_image') {
    const f = baseName(pickFirst(args, ['path', 'file_path', 'file', 'image', 'filename']));
    if (f) return build('我仔细看看 ' + f, f + ' 看过了', f + ' 看不清');
    return build('我仔细看看这张图', '看过了', '看不清');
  }

  if (full === 'remember' || short === 'remember') {
    return build('我记一下', '记下了', '没记住');
  }

  if (full === 'ask_user' || short === 'ask_user') {
    const q = clean(pickFirst(args, ['question', 'q']), 14);
    if (q) return build('我问问你：' + q, '你回话了', '没等到你回话');
    return build('我问问你', '你回话了', '没等到你回话');
  }
  /* 未知工具（含 MCP）：退回「我调一下 xxx」，至少让人知道她没卡住 */
  const label = clean(short || '工具', 14);
  return build('我调一下 ' + label, '这一步好了', '这一步没成');
}

module.exports = { actLine, parseArgs, clean, baseName, TARGET_MAX, BUSY_MAX };
