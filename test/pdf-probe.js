/* 真机验证：用 Electron 的 Chromium PDF 阅读器抽文字。
 * 跑法：node test/run-electron.js test/pdf-probe.js
 * 不联网、不弹窗（隐藏窗口），只验证 readPdfText 这条链路。
 */
'use strict';
const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const { readPdfText } = require('../agent/pdf-text');
const tools = require('../agent/tools');

function makePdf(text) {
  const objs = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>';
  objs[3] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
    '/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>';
  objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  const content = 'BT /F1 24 Tf 72 720 Td (' + text + ') Tj ET';
  objs[5] = '<< /Length ' + Buffer.byteLength(content) + ' >>\nstream\n' + content + '\nendstream';

  let pdf = '%PDF-1.4\n';
  const offsets = [];
  for (let i = 1; i <= 5; i += 1) {
    offsets[i] = Buffer.byteLength(pdf);
    pdf += i + ' 0 obj\n' + objs[i] + '\nendobj\n';
  }
  const xref = Buffer.byteLength(pdf);
  pdf += 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i += 1) pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  pdf += 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(pdf, 'latin1');
}

app.whenReady().then(async () => {
  const file = path.join(__dirname, '..', '.tmp-pdf-probe-' + process.pid + '.pdf');
  fs.writeFileSync(file, makePdf('Hello PDF 123'));
  const r = await readPdfText(file);
  console.log('PDFPROBE ' + JSON.stringify(r).slice(0, 600));

  /* 再走一遍真正的 read_document 工具（和 main.js 注入路径一致） */
  tools.setWorkspace(path.join(__dirname, '..'));
  tools.setDocumentPdfBackend((p) => readPdfText(p));
  const tool = await tools.call('read_document', JSON.stringify({ path: file }), {});
  console.log('PDFTOOL ' + JSON.stringify(tool).slice(0, 600));

  try { fs.unlinkSync(file); } catch (e) { /* 忽略 */ }
  const ok = r && r.ok && /Hello PDF 123/.test(r.text || '') && tool.ok && /Hello PDF 123/.test(tool.text || '');
  console.log(ok ? 'PDFPROBE PASS' : 'PDFPROBE FAIL');
  app.exit(ok ? 0 : 1);
}).catch((e) => {
  console.error('PDFPROBE ERROR ' + ((e && e.stack) || e));
  app.exit(1);
});
