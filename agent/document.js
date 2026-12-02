/* ===========================================================================
 * 文档适配器 —— 让「读文件」不再只认识 txt
 *
 * 目标不是给每种格式加一个工具，而是给一个**通用入口**：
 *   · PDF（文字版）    → 隐藏 BrowserWindow 打开，Ctrl+A / Ctrl+C，读剪贴板
 *   · PDF（扫描版）    → 明确说「没有文字层」，下一步走截图/OCR，不要假装读到
 *   · docx/pptx/xlsx   → Office 文件本质是 zip，解出来抽 XML 里的文字，不需要装 Office
 *   · txt/md/json/...  → 直接按 utf8 读
 *   · 图片             → 指回 look_at_image
 *   · 未知二进制       → 说清「试过什么、下一步可以试什么」
 *
 * ## 为什么 PDF 用剪贴板而不是直接解析
 *
 * 不引 pdfjs 这类依赖，也不想自己写 PDF 解析器。Electron 自带 Chromium 的
 * PDF 阅读器，`selectAll + copy` 能拿到文字层；扫描版拿不到，正好可以据此判断
 * 「这是图片版」，再走视觉。代价是加密 PDF / 特殊编码可能拿不到，这时如实说。
 *
 * ## 为什么 Office 用 zip + XML
 *
 * .docx / .pptx / .xlsx 都是 OOXML 的 zip 包。Node 自带 zlib 就能解；不需要
 * 用户装 Office，也不需要引第三方库。老式 .doc/.xls/.ppt 是 OLE 二进制，不在
 * 这个范围里，会明确说「另存为 docx 或走能力目录」。
 *
 * ## 这个模块不碰 Electron
 *
 * PDF 那一步要主进程的 BrowserWindow，所以由 main.js 注入 `pdfTextBackend`。
 * 这样 document.js 能被纯 node 单测 require；没注入时如实失败，不假装能读。
 * ========================================================================= */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const MAX_FILE_BYTES = 50 * 1024 * 1024;    // 单文件上限
const MAX_OUTPUT = 50000;                   // 返回给模型的正文上限（tool 层还会再裁）
const MAX_ZIP_UNCOMPRESSED = 64 * 1024 * 1024;
const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.yaml', '.yml', '.csv', '.tsv',
  '.js', '.jsx', '.ts', '.tsx', '.css', '.scss', '.less', '.html', '.htm', '.xml',
  '.py', '.java', '.c', '.h', '.cpp', '.hpp', '.cs', '.go', '.rs', '.php', '.rb',
  '.sh', '.bat', '.cmd', '.ps1', '.sql', '.ini', '.cfg', '.conf', '.log', '.toml',
]);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

let PDF_TEXT = null;   // async (filePath) => { ok, text, pages?, error? }

/** @param {Function|null} fn */
function setPdfTextBackend(fn) {
  PDF_TEXT = typeof fn === 'function' ? fn : null;
  return !!PDF_TEXT;
}

function extOf(p) {
  return path.extname(String(p || '')).toLowerCase();
}

/**
 * 识别文件类型。只看前 8KB + 扩展名，够用且快。
 * @returns {{kind:string, ext:string, size:number, head:string}}
 */
function detect(filePath) {
  const st = fs.statSync(filePath);
  const fd = fs.openSync(filePath, 'r');
  let head = Buffer.alloc(0);
  try {
    const n = Math.min(8192, Math.max(0, st.size));
    head = Buffer.alloc(n);
    if (n > 0) fs.readSync(fd, head, 0, n, 0);
  } finally {
    try { fs.closeSync(fd); } catch (e) { /* 忽略 */ }
  }

  const ext = extOf(filePath);
  const magic = head.subarray(0, 8);
  const isPdf = magic.subarray(0, 5).toString('latin1') === '%PDF-';
  const isZip = magic[0] === 0x50 && magic[1] === 0x4b;
  const isOle = magic[0] === 0xd0 && magic[1] === 0xcf && magic[2] === 0x11 && magic[3] === 0xe0;
  const isPng = magic[0] === 0x89 && magic[1] === 0x50 && magic[2] === 0x4e && magic[3] === 0x47;
  const isJpg = magic[0] === 0xff && magic[1] === 0xd8;
  const isGif = magic.subarray(0, 3).toString('latin1') === 'GIF';
  const isWebp = magic.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP';

  let kind = 'binary';
  if (isPdf) kind = 'pdf';
  else if (isOle) kind = 'office-old';
  else if (isZip && ['.docx', '.pptx', '.xlsx'].includes(ext)) kind = 'office';
  else if (isZip) kind = 'zip';
  else if (isPng || isJpg || isGif || isWebp || IMAGE_EXT.has(ext)) kind = 'image';
  else if (TEXT_EXT.has(ext)) kind = 'text';
  else if (head.indexOf(0) < 0) kind = 'text';
  else kind = 'binary';

  return { kind, ext, size: st.size, head: head.subarray(0, 16).toString('latin1') };
}

/* --------------------------------------------------------------- zip 读取
 * OOXML 是 zip。这里只实现「中央目录 → 本地文件头 → inflate」这一段，
 * 不处理 zip64 / 加密 / 多卷；Office 文件正常不会用到。 */

function findEocd(buf) {
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

/**
 * @param {Buffer} buf
 * @returns {Map<string, Buffer>}
 */
function readZipEntries(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('不是一个有效的 zip（找不到中央目录）');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (!count || cdOffset >= buf.length) return new Map();

  const out = new Map();
  let total = 0;
  let p = cdOffset;
  for (let i = 0; i < count; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;

    if (!name || uncompSize > MAX_ZIP_UNCOMPRESSED || total + uncompSize > MAX_ZIP_UNCOMPRESSED) continue;
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) continue;
    const raw = buf.slice(dataStart, dataStart + compSize);

    let data;
    try {
      if (method === 0) data = raw;
      else if (method === 8) data = zlib.inflateRawSync(raw);
      else continue;
    } catch (e) { continue; }
    total += data.length;
    out.set(name, data);
  }
  return out;
}

/* ------------------------------------------------------------- xml → 文本 */
function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function xmlToText(xml) {
  const t = String(xml || '')
    .replace(/<w:br\s*\/>/g, '\n')
    .replace(/<w:tab\s*\/>/g, '\t')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/a:p>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(t)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 从 Office zip 里抽文字。
 * @returns {{kind:string, text:string, sheets?:string[]}}
 */
function readOffice(filePath) {
  const buf = fs.readFileSync(filePath);
  const entries = readZipEntries(buf);
  const ext = extOf(filePath);
  const get = (name) => {
    const b = entries.get(name);
    return b ? b.toString('utf8') : '';
  };

  if (ext === '.docx') {
    const xml = get('word/document.xml');
    if (!xml) throw new Error('docx 里找不到 word/document.xml');
    return { kind: 'docx', text: xmlToText(xml) };
  }

  if (ext === '.pptx') {
    const slides = Array.from(entries.keys())
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
      .sort((a, b) => {
        const na = Number((a.match(/slide(\d+)/i) || [])[1]) || 0;
        const nb = Number((b.match(/slide(\d+)/i) || [])[1]) || 0;
        return na - nb;
      });
    const parts = [];
    slides.forEach((name, i) => {
      const t = xmlToText(get(name));
      if (t) parts.push('--- 第 ' + (i + 1) + ' 页 ---\n' + t);
    });
    return { kind: 'pptx', text: parts.join('\n\n') };
  }

  if (ext === '.xlsx') {
    const shared = xmlToText(get('xl/sharedStrings.xml'));
    const sheets = Array.from(entries.keys())
      .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
      .sort();
    const parts = [];
    if (shared) parts.push('--- 共享字符串 ---\n' + shared);
    sheets.forEach((name, i) => {
      const t = xmlToText(get(name));
      if (t) parts.push('--- 工作表 ' + (i + 1) + ' ---\n' + t);
    });
    return { kind: 'xlsx', text: parts.join('\n\n'), sheets };
  }

  throw new Error('不认识的 Office 扩展名：' + ext);
}

/* --------------------------------------------------------------- 统一入口 */

function clip(text, max) {
  const t = String(text == null ? '' : text);
  const cap = Math.min(Math.max(Number(max) || 20000, 1000), MAX_OUTPUT);
  return {
    text: t.length > cap ? t.slice(0, cap) : t,
    truncated: t.length > cap,
    chars: t.length,
  };
}

function scannedMessage(filePath, extra) {
  return [
    '文件：' + filePath + '（PDF）',
    (extra ? extra + '\n' : '') +
      '**抽不出文字**：可能是扫描版 / 图片版，也可能是本机没有 pdftotext 这类解析工具。',
    '下一步可以：',
    '1. 用 screenshot 看当前打开的那一页；',
    '2. 用 find_capability 找一个 OCR 能力（比如 pdf-ocr），批准后挂载；',
    '3. 如果只是某一页，可以让老大把那一页截给你，用 look_at_image 读。',
    '不要假装自己读到了正文。',
  ].join('\n');
}

/**
 * 读一个文档。
 * @param {string} filePath
 * @param {{maxChars?:number}} [opts]
 * @returns {Promise<{ok:boolean,kind:string,text:string,truncated?:boolean,chars?:number}>}
 */
async function readDocument(filePath, opts) {
  const p = String(filePath || '').trim();
  if (!p) return { ok: false, kind: 'error', text: '得给一个文件路径。' };

  let d;
  try { d = detect(p); } catch (e) {
    return { ok: false, kind: 'error', text: e.code === 'ENOENT' ? '没有这个文件：' + p : '读不了：' + String(e.message || e) };
  }
  if (d.size > MAX_FILE_BYTES) {
    return { ok: false, kind: d.kind, text: '这个文件 ' + Math.round(d.size / 1024 / 1024) + 'MB，超过 50MB，先别整份读。' };
  }

  if (d.kind === 'pdf') {
    if (!PDF_TEXT) {
      return { ok: false, kind: 'pdf', text: '这个外壳没接 PDF 文字读取（pdfTextBackend 没注入）。' };
    }
    let r;
    try { r = await PDF_TEXT(p); } catch (e) {
      return { ok: false, kind: 'pdf', text: '读 PDF 时出错了：' + String((e && e.message) || e) };
    }
    if (!r || !r.ok) {
      return { ok: false, kind: 'pdf', text: (r && r.text) || 'PDF 打不开或读不出文字。' };
    }
    const text = String(r.text || '').trim();
    if (!text) return { ok: true, kind: 'pdf-scanned', text: scannedMessage(p, r.pages ? '共 ' + r.pages + ' 页。' : '') };
    const c = clip(text, opts && opts.maxChars);
    return {
      ok: true,
      kind: 'pdf',
      text: '文件：' + p + '（PDF' + (r.pages ? '，' + r.pages + ' 页' : '') + '，文字版，' + c.chars + ' 字）\n\n' +
        c.text + (c.truncated ? '\n\n（后面还有 ' + (c.chars - c.text.length) + ' 字没给）' : ''),
      truncated: c.truncated,
      chars: c.chars,
    };
  }

  if (d.kind === 'office') {
    let r;
    try { r = readOffice(p); } catch (e) {
      return { ok: false, kind: d.ext.slice(1), text: '解 Office 文件失败：' + String((e && e.message) || e) };
    }
    const text = String(r.text || '').trim();
    if (!text) return { ok: false, kind: r.kind, text: '这个 ' + r.kind + ' 里没抽出文字（可能全是图片/图表）。' };
    const c = clip(text, opts && opts.maxChars);
    return {
      ok: true,
      kind: r.kind,
      text: '文件：' + p + '（' + r.kind + '，' + c.chars + ' 字）\n\n' +
        c.text + (c.truncated ? '\n\n（后面还有 ' + (c.chars - c.text.length) + ' 字没给）' : ''),
      truncated: c.truncated,
      chars: c.chars,
    };
  }

  if (d.kind === 'text') {
    let t;
    try { t = fs.readFileSync(p, 'utf8'); } catch (e) {
      return { ok: false, kind: 'text', text: '读不了：' + String(e.message || e) };
    }
    const c = clip(t, opts && opts.maxChars);
    return {
      ok: true,
      kind: 'text',
      text: '文件：' + p + '（文本，' + c.chars + ' 字）\n\n' + c.text +
        (c.truncated ? '\n\n（后面还有 ' + (c.chars - c.text.length) + ' 字没给）' : ''),
      truncated: c.truncated,
      chars: c.chars,
    };
  }

  if (d.kind === 'image') {
    return {
      ok: false,
      kind: 'image',
      text: '这是图片，不是文本。用 look_at_image 看图：' + p,
    };
  }

  if (d.kind === 'office-old') {
    return {
      ok: false,
      kind: 'office-old',
      text: '这是老版 Office 二进制（.doc/.xls/.ppt），read_document 解不了。\n' +
        '让老大另存为 .docx / .xlsx / .pptx，或者用 find_capability 找一个 Office 转换能力。',
    };
  }

  if (d.kind === 'zip') {
    return {
      ok: false,
      kind: 'zip',
      text: '这是一个普通 zip 压缩包，不是 Office 文档。\n' +
        '可以先用 run_command 解压（或让老大解压）再看里面的文件。',
    };
  }

  return {
    ok: false,
    kind: d.kind,
    text: '这个文件（' + d.kind + '）不是文本/PDF/Office/图片，read_document 读不了。\n' +
      '可以试：run_command 找本机工具 / find_capability 找对应能力 / 让老大说一下这是什么文件。',
  };
}

module.exports = {
  setPdfTextBackend,
  detect,
  readDocument,
  readOffice,
  readZipEntries,
  xmlToText,
  MAX_FILE_BYTES,
  MAX_OUTPUT,
};
