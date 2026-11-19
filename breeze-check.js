'use strict';

/* ===========================================================================
 * BreezeBlue 试听 —— 拿到 key 之后验一下，别等到她开口才发现不对
 *
 *   node breeze-check.js                        用配置里的 key，按三种语速各合成一句
 *   node breeze-check.js --key=brz_xxxxx        临时给一个 key（不写进配置）
 *   node breeze-check.js --voice=voc_xxxxx      临时换音色
 *   node breeze-check.js --text="想听的话"       只念这一句，不跑三档语速
 *
 * 这个脚本**只读不写**：不会改 config.json，也不会动你的音色设置。
 * 想让它变成她的声音，改两处就行（脚本最后会把该填的字段打出来）。
 *
 * 计费提醒：每次合成按字符计入你的套餐积分（1 积分 = 10 字符，
 * 中文每字算 2 字符）。这个脚本默认念 3 句、三十来个字，Free 每天 4000 字符足够。
 * ========================================================================= */

const fs = require('fs');
const path = require('path');
const voice = require('./voice');

const RULE = '─'.repeat(66);

function argOf(name, dflt) {
  const pre = '--' + name + '=';
  const hit = process.argv.slice(2).find((a) => a.startsWith(pre));
  return hit === undefined ? dflt : hit.slice(pre.length);
}

function mask(s) {
  const t = String(s || '');
  if (!t) return '(空)';
  if (t.length <= 10) return t.slice(0, 3) + '***';
  return t.slice(0, 5) + '***' + t.slice(-3);
}

/* 和 clone-voice.js 用同一套找法：桌面版把 config.json 放在 Electron 的 userData 里，
   app name 是 package.json 的 name（ds-whale-desktop）。 */
function cfgCandidates() {
  const out = [];
  const explicit = argOf('config', '');
  if (explicit) out.push(explicit);
  const appdata = process.env.APPDATA || '';
  if (appdata) {
    out.push(path.join(appdata, 'ds-whale-desktop', 'config.json'));
    out.push(path.join(appdata, 'DS鲸鱼娘', 'config.json'));
  }
  out.push(path.join(__dirname, 'config.json'));
  return out;
}

function loadCfg() {
  for (const p of cfgCandidates()) {
    try {
      if (fs.existsSync(p)) return { path: p, cfg: JSON.parse(fs.readFileSync(p, 'utf8')) || {} };
    } catch (e) { /* 坏的那份跳过 */ }
  }
  return { path: '', cfg: {} };
}

/* 真 mp3 是什么样：要么 ID3 标签开头，要么直接是帧同步 0xFF 0xE*。
   合成接口理论上只回 mp3，但「回了个 HTML 错误页却 200」这种事见过，验一下不吃亏。 */
function looksMp3(buf) {
  if (!buf || buf.length < 4) return false;
  if (buf.slice(0, 3).toString('latin1') === 'ID3') return true;
  return buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
}

async function main() {
  const hit = loadCfg();
  const cfg = hit.cfg;
  const apiKey = String(argOf('key', cfg.breezeApiKey || '')).trim();
  const voiceId = String(argOf('voice', cfg.voiceName || '')).trim();

  console.log(RULE);
  console.log('BreezeBlue 试听');
  console.log(RULE);

  if (!cfg.breezeApiKey && !argOf('key', '')) {
    console.log('配置里没有 breezeApiKey。');
    console.log('  这份配置在：' + (hit.path || '（没找到 config.json）'));
  } else {
    console.log('配置文件：' + (hit.path || '（没找到，改用命令行给的参数）'));
    console.log('key     ：' + mask(apiKey));
  }

  if (!apiKey) {
    console.log('');
    console.log('先去拿 key，两步：');
    console.log('  1. 打开 https://breezeblue.ai/zh/app/developer/api-keys （登录后）');
    console.log('  2. 创建一把 key，形如 brz_xxxxxxxx');
    console.log('');
    console.log('拿到后告诉我就行，或者自己填进 config.json 的 breezeApiKey 字段。');
    console.log('想先验一下不想落盘：node breeze-check.js --key=brz_xxxxxxxx');
    process.exit(1);
  }

  /* 音色：cmd 没指定就用配置里的；配置里是别的来源的音色（Neural / bigtts）时
     退回 Breeze 的默认那个，别拿 Edge 的音色名去问 Breeze。 */
  const useVoice = voice.belongsTo(voiceId, 'breeze') ? voiceId : voice.BREEZE_VOICES[0].name;
  if (voiceId && useVoice !== voiceId) {
    console.log('音色    ：配置里那个「' + voiceId + '」不是 Breeze 的，这次先用 ' + useVoice);
  } else {
    console.log('音色    ：' + useVoice);
  }
  console.log('');

  /* 要念的内容：给了 --text 就只念它，否则按三档语速各念一句 —— 顺便验一下
     语速参数真的生效（三份文件字节数一样但时长不同，就是对的）。 */
  const oneShot = String(argOf('text', '')).trim();
  const cases = oneShot
    ? [{ rate: '0%', text: oneShot, tag: 'custom' }]
    : [
      { rate: '0%', text: '老大，我是大肥鱼，这样说话你听着还习惯吗？', tag: 'normal' },
      { rate: '-15%', text: '慢一点的时候，我说话就是这样的。', tag: 'slow' },
      { rate: '+25%', text: '快一点快一点，这样说是不是利落多了？', tag: 'fast' },
    ];

  const outDir = __dirname;
  let bad = 0;

  for (const c of cases) {
    const t0 = Date.now();
    let buf;
    try {
      buf = await voice.breezeSynth(c.text, { apiKey, voice: useVoice, rate: c.rate });
    } catch (e) {
      bad++;
      const msg = String((e && e.message) || e);
      console.log('✗ ' + c.tag + '（语速 ' + c.rate + '）失败：' + msg);
      /* 把最常见的几种错翻成人话 —— 它的原始提示有时候太短 */
      if (/401|403|invalid.*key|unauthor/i.test(msg)) {
        console.log('  → key 不对或者没生效。确认复制完整、没有多余空格；刚创建的 key 有时要等一两分钟。');
      } else if (/402|credit|quota|余额/i.test(msg)) {
        console.log('  → 积分不够了。Free 套餐每天 4000 字符，可以在控制台领，或者充值（$3 = 10000 积分）。');
      } else if (/404|not found/i.test(msg)) {
        console.log('  → 音色 ID 不存在，或者不属于你这个账号。回音色库页面重新抄一遍 Voice ID。');
      } else if (/429|rate/i.test(msg)) {
        console.log('  → 请求太频繁，被限流了。等几秒再跑。');
      } else if (/超时|ETIMEDOUT|ECONN/i.test(msg)) {
        console.log('  → 网络没通。api.breeze.blue 在国内可能需要代理，这一点我没法替你确认。');
      }
      continue;
    }
    const ms = Date.now() - t0;
    const file = path.join(outDir, 'breeze-test-' + c.tag + '.mp3');
    try { fs.writeFileSync(file, buf); } catch (e) { /* 写不了就只打数字 */ }
    const okMp3 = looksMp3(buf);
    if (!okMp3) bad++;
    console.log('✓ ' + c.tag + '（语速 ' + c.rate + '）'
      + ' ' + buf.length + ' 字节 / ' + ms + 'ms / '
      + (okMp3 ? '真 mp3' : '⚠ 回来的不是 mp3，前 4 字节 ' + buf.slice(0, 4).toString('hex'))
      + ' → ' + path.basename(file));
  }

  console.log('');
  console.log(RULE);
  if (bad) {
    console.log('有 ' + bad + ' 条没过，先按上面的提示排查。');
    process.exit(1);
  }
  console.log('都合成出来了，文件就在这个目录，双击试听。');
  console.log('');
  console.log('听着满意就把配置改成这样（右键菜单里点也行）：');
  console.log('  "voiceProvider": "breeze"');
  console.log('  "voiceName"    : "' + useVoice + '"');
  console.log('  "breezeApiKey" : "你的 key"');
  console.log('');
  console.log('她是 AI 生成的声音，商用授权看你的 Breeze 套餐：Free 不含商用，付费套餐才含。');
  console.log(RULE);
}

main().catch((e) => {
  console.log('跑挂了：' + ((e && e.stack) || e));
  process.exit(1);
});
