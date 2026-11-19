'use strict';
/* 小米 MiMo TTS 接入自检。
 *
 * 前半段不联网：验来源识别、音色归属、语速映射、没 key 时的报错文案。
 * 后半段有 key 才跑：真调一次 mimo-v2.5-tts，把音频存成 _mimo-test.mp3。
 *
 * key 从这两处找（先环境变量）：
 *   1. 环境变量 MIMO_API_KEY
 *   2. config.json 里的 mimoApiKey（项目根，或 %APPDATA% 下本程序的 config.json）
 *
 * 用法：node test-mimo.js
 */
const fs = require('fs');
const path = require('path');
const voice = require('./voice.js');

const out = [];
let fails = 0;
const ok = (cond, msg) => {
  if (!cond) fails++;
  out.push((cond ? 'PASS  ' : 'FAIL  ') + msg);
};

/* ------------------------------ 1. 来源识别 ------------------------------ */
ok(voice.normProvider('mimo') === 'mimo', 'normProvider("mimo")');
ok(voice.normProvider('小米') === 'mimo', 'normProvider("小米")');
ok(voice.normProvider('xiaomi') === 'mimo', 'normProvider("xiaomi")');
ok(voice.normProvider('MiMo-TTS') === 'mimo', 'normProvider("MiMo-TTS") 大小写无所谓');
ok(voice.normProvider('edge') === 'edge', 'edge 没被抢走');
ok(voice.normProvider('breeze') === 'breeze', 'breeze 没被抢走');
ok(voice.normProvider('volcano') === 'volcano', 'volcano 没被抢走');
ok(voice.PROVIDERS.join(',') === 'edge,volcano,breeze,mimo', 'PROVIDERS = ' + voice.PROVIDERS.join(','));

/* ------------------------------ 2. 音色表 ------------------------------- */
ok(voice.defaultVoiceOf('mimo') === 'mimo_default', 'mimo 默认音色 = ' + voice.defaultVoiceOf('mimo'));
ok(voice.voicesOf('mimo').length === 9, 'mimo 预置音色 ' + voice.voicesOf('mimo').length + ' 个');
ok(voice.belongsTo('冰糖', 'mimo'), '"冰糖" 算 mimo 的');
ok(voice.belongsTo('Mia', 'mimo'), '"Mia" 算 mimo 的');
ok(voice.belongsTo('冰糖', 'volcano') === false, '"冰糖" 不算火山的（不摘出去的话，从 MiMo 切火山会 400）');
ok(voice.belongsTo('zh_female_vv_uranus_bigtts', 'volcano'), '火山音色仍归火山');
ok(voice.belongsTo('zh-CN-XiaoxiaoNeural', 'edge'), 'Neural 仍归 edge');
ok(voice.belongsTo('voc_8yud7hz7c9q2', 'breeze'), 'voc_ 仍归 breeze');

/* ---------------------------- 3. 语速 / 无 key --------------------------- */
ok(voice.mimoStyle('0%') === '', '正常语速不加风格提示（不干扰她的语气）');
ok(/慢/.test(voice.mimoStyle('-15%')), '慢档 → ' + voice.mimoStyle('-15%'));
ok(/快/.test(voice.mimoStyle('+25%')), '快档 → ' + voice.mimoStyle('+25%'));

let noKeyErr = '';
try { voice.mimoSynth('测试', {}); } catch (e) { noKeyErr = e.message || String(e); }
ok(/mimoApiKey/.test(noKeyErr), '没 key 时点出了字段名：' + String(noKeyErr).slice(0, 34) + '…');
ok(voice.hasMimoKey({ apiKey: '  sk-x  ' }), 'hasMimoKey 认带空格的 key');
ok(!voice.hasMimoKey({}) && !voice.hasMimoKey({ apiKey: '   ' }), 'hasMimoKey 不认空值');

console.log(out.join('\n'));
console.log((fails ? '本地自检：' + fails + ' 项 FAIL' : '本地自检：全部通过'));

/* ------------------------------- 4. 真调 -------------------------------- */
function scanAppData() {
  const root = process.env.APPDATA;
  if (!root) return [];
  try {
    return fs.readdirSync(root)
      .filter((n) => /whale|鲸|ds-/i.test(n))
      .map((n) => path.join(root, n, 'config.json'))
      .filter((f) => { try { return fs.statSync(f).isFile(); } catch (e) { return false; } });
  } catch (e) { return []; }
}

function findKey() {
  const env = String(process.env.MIMO_API_KEY || '').trim();
  if (env) return { key: env, from: '环境变量 MIMO_API_KEY' };
  const cands = [path.join(__dirname, 'config.json')].concat(scanAppData());
  for (const f of cands) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      const k = String(j.mimoApiKey || '').trim();
      if (k) return { key: k, from: f };
    } catch (e) { /* 下一个 */ }
  }
  return null;
}

function kindOf(buf) {
  const h = buf.subarray(0, 4).toString('hex');
  if (h === '494433') return 'MP3（ID3 头）';
  if (h === 'fffb' || h === 'fff3' || h === 'fff2') return 'MP3';
  if (h === '52494646') return 'WAV（！format 没生效，本地服务按 audio/mpeg 吐会播不出）';
  return '认不出（前 4 字节 ' + h + '）';
}

(async () => {
  const found = findKey();
  if (!found) {
    console.log('\n没找到 key，跳过真调。填法（二选一）：');
    console.log('  · config.json 里加一行： "mimoApiKey": "sk-你的key"');
    console.log('  · 或临时：set MIMO_API_KEY=sk-xxx 再跑 node test-mimo.js');
    return;
  }
  console.log('\n用 ' + found.from + ' 里的 key，真调一次 mimo-v2.5-tts …');
  const text = '老大，我是小鲸鱼，这就是小米 MiMo 的声音，你听着还习惯吗？';
  const t0 = Date.now();
  try {
    const buf = await voice.mimoSynth(text, { apiKey: found.key, voice: '冰糖' });
    const ms = Date.now() - t0;
    const dst = path.join(__dirname, '_mimo-test.mp3');
    fs.writeFileSync(dst, buf);
    console.log('真调 OK：' + buf.length + ' bytes / ' + ms + 'ms / ' + kindOf(buf));
    console.log('听一下：' + dst);
  } catch (e) {
    console.log('真调 FAIL：' + ((e && e.message) || e));
  }
})();
