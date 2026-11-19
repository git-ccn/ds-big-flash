/* 提示词体检器 —— 拿真实 key 连真 API，看她到底回了什么标记。
 *
 * 为什么要这么个东西：桌宠的「智能」几乎全在提示词里，而提示词是软约束，
 * 改一句话的行为变化根本没法靠读代码判断。这个脚本把一组常用说法真的发出去，
 * 把「她写的标记 → 解析成什么动作」并排打出来，改完提示词跑一遍就知道好坏。
 *
 *   node launch.js --probe                     跑内置的 13 句
 *   node launch.js --probe 戴个墨镜吧 转个圈    只跑这几句
 *
 * 注意：
 *   1. 会真的花钱（13 句约 1 万 tokens）；
 *   2. key 是 DPAPI 加密存的，只有 Electron 的 safeStorage 解得开，
 *      所以必须借 launch.js 起，不能直接 node 跑。
 */
const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const https = require('https');

/* 直接 electron probe.js 起时 app name 是 "Electron"，userData 会指到别处、读不到
 * secret.json，所以必须先手动指回真实目录。 */
app.setPath('userData', path.join(process.env.APPDATA, 'ds-whale-desktop'));
app.disableHardwareAcceleration();
process.on('unhandledRejection', (e) => { console.error('[probe] unhandled', e); app.exit(9); });

/* 覆盖：情绪 8 种 + 各类行头 + 明确做不到的 + 老大爱随口说的 */
const CASES = [
  '转个圈给我看看',
  '戴个墨镜吧',
  '给我贴张蝴蝶结贴纸',
  '把鲸鱼放桌上陪我',
  '挤点番茄酱',
  '帮我拍张自拍',
  '我好累啊，加班到十一点',
  '你今天好可爱',
  '在干嘛呢',
  '来，吹个泡泡',
  '我考试考了第一名！',
  '刚点的奶茶洒了一键盘…',
  '把那句话撤回来',
];

/* 和 deepseek.js 的 stream 用同一套参数 —— 参数不一样，测出来的行为就不作数 */
function rawAsk(key, model, messages) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({
      model,
      messages,
      stream: true,
      thinking: { type: 'disabled' },
      temperature: 1.0,
      max_tokens: 600,
    });
    const t0 = Date.now();
    const req = https.request({
      host: 'api.deepseek.com',
      port: 443,
      path: '/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + key,
        'Accept': 'text/event-stream',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      if (res.statusCode !== 200) {
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ fail: 'HTTP ' + res.statusCode + ' ' + body.slice(0, 300), ms: Date.now() - t0 }));
        return;
      }
      let buf = '';
      let text = '';
      res.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, '');
          buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const d = line.slice(5).trim();
          if (!d || d === '[DONE]') continue;
          try {
            const j = JSON.parse(d);
            const ch = j.choices && j.choices[0];
            const c2 = ch && ch.delta && ch.delta.content;
            if (c2) text += c2;
          } catch (e) { /* 心跳 / 坏行，忽略 */ }
        }
      });
      res.on('end', () => resolve({ text, ms: Date.now() - t0 }));
      res.on('error', (e) => resolve({ fail: String(e && e.message), ms: Date.now() - t0 }));
    });
    req.setTimeout(45000, () => { try { req.destroy(new Error('TIMEOUT')); } catch (e) {} });
    req.on('error', (e) => resolve({ fail: String(e && e.message), ms: Date.now() - t0 }));
    req.write(payload);
    req.end();
  });
}

app.whenReady().then(async () => {
  const ds = require('./deepseek.js');
  const cat = require('./catalog.js');

  /* 清单用网页版那份真数据，别写死 —— 不然测的是假清单 */
  const win = {};
  new Function('window', fs.readFileSync(path.join(__dirname, '..', '鼠控版网页', 'js', 'data.js'), 'utf8'))(win);
  const D = win.DS_DATA;
  const C = cat.build({
    motions: D.motions.map((m) => ({ name: m.name, label: m.label || m.name })),
    expressions: D.expressions.map((e) => ({ name: e.name, cat: e.cat || '' })),
    categories: D.categories || [],
  });
  ds.setCatalog(C);

  const k = ds.getApiKey();
  const model = ds.model();
  console.log('== 清单 ' + C.count + ' 项：' + C.categories.join(' / '));
  console.log('== key source=' + k.source + ' model=' + model);
  if (!k.key) { console.error('== 没有可用的 key，先在界面里存一个'); app.exit(2); return; }

  const sp = ds.systemPrompt();
  console.log('== 提示词 ' + sp.length + ' 字\n');

  const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  const cases = only.length ? only : CASES;

  for (let i = 0; i < cases.length; i++) {
    const text = cases[i];
    const r = await rawAsk(k.key, model, [{ role: 'system', content: sp }, { role: 'user', content: text }]);
    if (r.fail) {
      console.log('[#' + (i + 1) + '] 用户：' + text + '\n   ✗ ' + r.fail + '\n');
      continue;
    }
    const re = /\[(use|mood|off)[:：]\s*([^\]\n]{1,24})\]/gi;
    const tags = [];
    let m;
    while ((m = re.exec(r.text))) {
      const item = ds.parseTag(m[1], m[2]);
      tags.push('[' + m[1] + ':' + m[2].trim() + ']' + (item ? '→' + item.kind + ':' + item.name : '→✗沒解析出来'));
    }
    /* 正文里有没有裸方括号 —— 有就说明她又自创写法了，那串东西会原样打进气泡 */
    const body = r.text.replace(re, '').trim();
    const stray = (body.match(/\[[^\]\n]{1,24}\]/g) || []).join(' ');
    console.log('[#' + (i + 1) + '] 用户：' + text + '  (' + r.ms + 'ms)');
    console.log('   标记：' + (tags.length ? tags.join(' ') : '（一个都没有）'));
    if (stray) console.log('   ⚠ 正文里的裸方括号：' + stray);
    console.log('   正文：' + body.replace(/\s+/g, ' ').trim());
    console.log('');
  }

  app.exit(0);
});
