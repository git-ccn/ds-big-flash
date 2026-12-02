/* Phase 0a 文档适配器的单测：不联网、不弹浏览器、不花钱。
 *
 * 覆盖：
 *   · 类型识别：PDF / Office(zip) / 图片 / 文本 / 老 Office / 普通 zip
 *   · PDF 文字层：用假后端注入 (不启 Electron)
 *   · docx / pptx / xlsx：真的按 zip + XML 解出文字（测试里自己造 zip）
 *   · 扫描版 PDF：明确说「没有文字层」，不假装读到
 *   · read_document 工具 + 格式恢复推动：她说「读不了」时，loop 会推她换路
 *
 * 跑法：node test/document.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const tools = require('../agent/tools.js');
const documentLib = require('../agent/document.js');
const loop = require('../agent/loop.js');

const TMP = path.join(__dirname, '..', '.tmp-doc-' + process.pid);

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

/* 造一个最小的 stored zip（method 0）。CRC 写成 0 —— 我们的读取器不校验 CRC。 */
function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(content, 'utf8');

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);          // method 0 = stored
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, data);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);            // method 0
    cd.writeUInt32LE(0, 12);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    centrals.push(cd);

    offset += local.length + data.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat(locals.concat([cdBuf, eocd]));
}

(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });

  const docxXml = '<?xml version="1.0"?><w:document xmlns:w="w"><w:body>' +
    '<w:p><w:r><w:t>第一段</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>第二段 &amp; 符号</w:t></w:r></w:p>' +
    '</w:body></w:document>';
  const pptxXml = '<?xml version="1.0"?><p:sld xmlns:a="a"><a:p><a:r><a:t>第一页标题</a:t></a:r></a:p></p:sld>';
  const xlsxShared = '<?xml version="1.0"?><sst><si><t>姓名</t></si><si><t>年龄</t></si></sst>';
  const xlsxSheet = '<?xml version="1.0"?><worksheet><sheetData><row><c><v>张三</v></c><c><v>18</v></c></row></sheetData></worksheet>';

  const docx = path.join(TMP, 'a.docx');
  const pptx = path.join(TMP, 'a.pptx');
  const xlsx = path.join(TMP, 'a.xlsx');
  const pdf = path.join(TMP, 'a.pdf');
  const png = path.join(TMP, 'a.png');
  const txt = path.join(TMP, 'a.txt');
  const zip = path.join(TMP, 'a.zip');
  const ole = path.join(TMP, 'old.doc');

  fs.writeFileSync(docx, makeZip({ 'word/document.xml': docxXml }));
  fs.writeFileSync(pptx, makeZip({ 'ppt/slides/slide1.xml': pptxXml }));
  fs.writeFileSync(xlsx, makeZip({ 'xl/sharedStrings.xml': xlsxShared, 'xl/worksheets/sheet1.xml': xlsxSheet }));
  fs.writeFileSync(pdf, '%PDF-1.4\n% fake pdf for detect\n');
  fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
  fs.writeFileSync(txt, '这是文本文件', 'utf8');
  fs.writeFileSync(zip, makeZip({ 'readme.txt': 'hi' }));
  fs.writeFileSync(ole, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]));

  console.log('-- detect');
  ok('PDF 识别', documentLib.detect(pdf).kind === 'pdf');
  ok('docx 识别为 office', documentLib.detect(docx).kind === 'office');
  ok('pptx 识别为 office', documentLib.detect(pptx).kind === 'office');
  ok('xlsx 识别为 office', documentLib.detect(xlsx).kind === 'office');
  ok('png 识别为 image', documentLib.detect(png).kind === 'image');
  ok('txt 识别为 text', documentLib.detect(txt).kind === 'text');
  ok('普通 zip 与 office 分开', documentLib.detect(zip).kind === 'zip');
  ok('老 Office 识别为 office-old', documentLib.detect(ole).kind === 'office-old');

  console.log('-- Office zip / XML');
  const d = documentLib.readOffice(docx);
  ok('docx 抽出文字', d.kind === 'docx' && d.text.indexOf('第一段') >= 0 && d.text.indexOf('第二段') >= 0, d.text);
  ok('docx 实体解码', d.text.indexOf('& 符号') >= 0, d.text);
  const p = documentLib.readOffice(pptx);
  ok('pptx 抽出幻灯片文字', p.kind === 'pptx' && p.text.indexOf('第一页标题') >= 0, p.text);
  const x = documentLib.readOffice(xlsx);
  ok('xlsx 抽出共享字符串/单元格', x.kind === 'xlsx' && x.text.indexOf('姓名') >= 0 && x.text.indexOf('张三') >= 0, x.text);

  console.log('-- PDF 后端');
  documentLib.setPdfTextBackend(async () => ({ ok: true, text: '这是 PDF 正文', pages: 3 }));
  const r1 = await documentLib.readDocument(pdf);
  ok('PDF 文字版返回正文', r1.ok && r1.text.indexOf('这是 PDF 正文') >= 0, r1.text);

  documentLib.setPdfTextBackend(async () => ({ ok: true, text: '   ' }));
  const r2 = await documentLib.readDocument(pdf);
  ok('扫描版明确说抽不出文字', r2.ok && /抽不出文字/.test(r2.text) && /扫描版|没有.*pdftotext/.test(r2.text), r2.text);
  ok('扫描版不假装读到正文', r2.kind === 'pdf-scanned');

  documentLib.setPdfTextBackend(null);
  const r3 = await documentLib.readDocument(pdf);
  ok('没注入 PDF 后端 → 如实失败', !r3.ok && /没接 PDF/.test(r3.text), r3.text);

  console.log('-- read_document 工具');
  tools.setWorkspace(TMP);
  const td = await tools.call('read_document', JSON.stringify({ path: 'a.docx' }), {});
  ok('工具：docx 成功', td.ok && /第一段/.test(td.text), td.text);
  const ti = await tools.call('read_document', JSON.stringify({ path: 'a.png' }), {});
  ok('工具：图片指回 look_at_image', !ti.ok && /look_at_image/.test(ti.text), ti.text);
  const to = await tools.call('read_document', JSON.stringify({ path: 'old.doc' }), {});
  ok('工具：老 Office 给出替代方案', !to.ok && /另存为/.test(to.text), to.text);
  const tm = await tools.call('read_document', JSON.stringify({ path: 'ghost.pdf' }), {});
  ok('工具：文件不存在说人话', !tm.ok && /没有这个文件/.test(tm.text), tm.text);

  console.log('-- loop：格式读不了时推她换路');
  {
    documentLib.setPdfTextBackend(async () => ({ ok: true, text: '' }));
    let calls = 0;
    const seen = [];
    const out = await loop.runTurn({
      system: 'sys',
      history: [],
      ask: async (req) => {
        seen.push(req);
        calls += 1;
        if (calls === 1) {
          return {
            text: '',
            toolCalls: [{
              id: 'c1', type: 'function',
              function: { name: 'read_document', arguments: JSON.stringify({ path: 'a.pdf' }) },
            }],
          };
        }
        if (calls === 2) return { text: '这个格式读不了，没有工具支持', toolCalls: [] };
        return { text: '我用截图看过了，内容是……', toolCalls: [] };
      },
    });
    ok('读不了没有被当成任务完成', calls === 3, String(calls));
    const nudged = (seen[2] && seen[2].messages || []).map((m) => m.content || '').join('\n');
    ok('恢复提示里说了「不是任务结束」', /不是任务结束/.test(nudged), nudged.slice(-160));
    ok('恢复提示里教了 read_document / find_capability', /read_document/.test(nudged) && /find_capability/.test(nudged), nudged.slice(-220));
    ok('最终交出了换路后的结果', out.text === '我用截图看过了，内容是……', out.text);
    documentLib.setPdfTextBackend(null);
  }

  tools.setWorkspace(null);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  console.log('\n' + (total - bad) + '/' + total + ' 通过');
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error('测试自身炸了：' + ((e && e.stack) || e));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
  process.exit(1);
});
