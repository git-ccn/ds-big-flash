'use strict';

/* ===========================================================================
 * 生成「大肥鱼」的复刻参考音频
 *
 *   node make-ref-voice.js                  默认：旧版平叙文本 + mp3
 *   node make-ref-voice.js --lively         起伏版（同一种情绪，但语调上下拉开）
 *   node make-ref-voice.js --format=wav     要无损容器，省掉 MP3 那一层压缩伪影
 *   node make-ref-voice.js --text="短一点"   完全自定义文本
 *   node make-ref-voice.js --voice=voc_xxx  换音色
 *
 * 干嘛用的：火山声音复刻要一段 10~30 秒、干净、单人、语速自然的音频。
 * 大肥鱼是 Breeze 上的音色（voc_8yud7hz7c9q2），本地没她那套权重，
 * 所以先用她本人（云端原声）念一段，拿这段去火山复刻 —— 跨平台搬运音色。
 *
 * ⚠ 关于「要不要多加几种情绪」——别加，会起反效果。
 *   复刻模型学的是音色（timbre），参考音频里情绪越统一，音色特征越纯。
 *   一段素材里有哭有笑有喊，模型会把这些当成同一音色的抖动去平均，
 *   最后得到一个「没有表情的平均音」，听起来就是平。
 *   要有起伏，正确做法是「一种情绪 + 大范围语调」——问句上扬、拖音、气声，
 *   音高跨度够大，模型才能同时学到这个音色的高音区和低音区。--lively 就是这个思路。
 *
 * 成本：中文每字算 2 字符，这段百来字 = 200 积分左右，Free 每天 4000。
 * ========================================================================= */

const fs = require('fs');
const path = require('path');
const voice = require('./voice');

const VOICE_ID = 'voc_8yud7hz7c9q2';   // 大肥鱼（迷糊版）· 奶气少女音

/* 参考音频的文本是有讲究的：要连贯口语、音素覆盖广（有开口音有闭口音）、
   别太多生僻词（TTS 念歪了会连累复刻），也别太短 —— 复刻模型需要足够多的
   音高和音色变化才能抓住她的"味儿"。这段约 100 字，0% 语速下 20 秒上下。 */
const REF_TEXT =
  '老大，我是大肥鱼。今天天气还不错，你要不要出去走走？' +
  '我刚刚把桌上的东西整理了一下，那个蓝色的杯子，还有一本旧书，都放回原来的位置了。' +
  '要是你累了，就靠在这儿歇一会儿吧，我不吵你，真的，我就安安静静待着。';

/* 起伏版：情绪还是同一个（黏人、奶气、有点小委屈），但每句的音高跨度都不一样 ——
   开头拖长音喊人（高）、中间够不着东西的着急（波动大）、结尾放软（低）。
   这样同一段素材里既有高音区也有低音区，比「加几种情绪」有效得多。 */
const REF_TEXT_LIVELY =
  '老大——？你在忙什么呀，我叫了你好几声了都。' +
  '刚刚那个东西又掉下去了，我、我够不着，你帮我捡一下嘛。' +
  '哎呀算了算了，不为难你了，我自己先玩一会儿。' +
  '等你忙完了记得叫我，好不好嘛？我一直在这儿等着的呀。';

function argOf(name, dflt) {
  const pre = '--' + name + '=';
  const hit = process.argv.slice(2).find((a) => a.startsWith(pre));
  return hit === undefined ? dflt : hit.slice(pre.length);
}

function flagOf(name) {
  return process.argv.slice(2).includes('--' + name);
}

function loadCfg() {
  const cands = [];
  const appdata = process.env.APPDATA || '';
  if (appdata) cands.push(path.join(appdata, 'ds-whale-desktop', 'config.json'));
  cands.push(path.join(__dirname, 'config.json'));
  for (const p of cands) {
    try {
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')) || {};
    } catch (e) { /* 换下一份 */ }
  }
  return {};
}

/* 不装依赖算 mp3 时长：走帧头，累计每帧 1152 个采样（MPEG1 Layer III），
   除以采样率。VBR 也算得准，比按文件大小估靠谱。 */
function mp3Seconds(buf) {
  const BR = { 1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
               2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
  const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  let i = 0;
  if (buf.slice(0, 3).toString('latin1') === 'ID3') {
    i = 10 + ((buf[6] & 0x7f) << 21 | (buf[7] & 0x7f) << 14 | (buf[8] & 0x7f) << 7 | (buf[9] & 0x7f));
  }
  let secs = 0;
  let frames = 0;
  while (i + 4 < buf.length) {
    if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) { i++; continue; }
    const verBits = (buf[i + 1] >> 3) & 3;          // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
    const layerBits = (buf[i + 1] >> 1) & 3;        // 1=Layer III
    const brIdx = (buf[i + 2] >> 4) & 15;
    const srIdx = (buf[i + 2] >> 2) & 3;
    const pad = (buf[i + 2] >> 1) & 1;
    const table = verBits === 3 ? 1 : 2;
    const srTab = SR[verBits] || SR[3];
    const br = (BR[table] || [])[brIdx] * 1000;
    const sr = srTab[srIdx];
    if (layerBits !== 1 || !br || !sr) { i++; continue; }
    const spf = verBits === 3 ? 1152 : 576;
    secs += spf / sr;
    frames++;
    i += Math.floor(spf / 8 * br / sr) + pad;
  }
  return frames ? secs : 0;
}

/* WAV 的时长要按 data chunk 的真实长度算 —— 不能拿文件大小除码率，
   因为 RIFF 里还夹着 fmt/INFO 等块，直接除会算长。 */
function wavSeconds(buf) {
  if (buf.slice(0, 4).toString('latin1') !== 'RIFF'
      || buf.slice(8, 12).toString('latin1') !== 'WAVE') return 0;
  const ch = buf.readUInt16LE(22);
  const sr = buf.readUInt32LE(24);
  const bits = buf.readUInt16LE(34);
  if (!ch || !sr || !bits) return 0;
  let i = 12;
  while (i + 8 <= buf.length) {
    const id = buf.slice(i, i + 4).toString('latin1');
    const sz = buf.readUInt32LE(i + 4);
    if (id === 'data') return sz / (ch * (bits / 8)) / sr;
    i += 8 + sz + (sz % 2);
  }
  return 0;
}

/** 按容器类型选一个时长算法；看不出来返回 0。 */
function secondsOf(buf) {
  const w = wavSeconds(buf);
  if (w) return w;
  return mp3Seconds(buf);
}

async function main() {
  const cfg = loadCfg();
  const apiKey = String(argOf('key', cfg.breezeApiKey || '')).trim();
  const voiceId = String(argOf('voice', VOICE_ID)).trim();
  const lively = flagOf('lively');
  const text = String(argOf('text', lively ? REF_TEXT_LIVELY : REF_TEXT)).trim();
  const fmt = String(argOf('format', 'mp3')).toLowerCase();

  if (!apiKey) {
    console.log('配置里没找到 breezeApiKey，没法合成参考音频。');
    console.log('先用 node breeze-check.js --key=brz_xxxxxxxx 验一下 key。');
    process.exit(1);
  }
  if (fmt !== 'mp3' && fmt !== 'wav') {
    console.log('没听过这种容器：' + fmt + '（只支持 mp3 / wav）');
    process.exit(1);
  }

  /* 采样率是 Breeze 的硬顶：实测 mp3 / wav / opus 全都是 24kHz，
     要 wav 只是图它没有 MP3 的编码伪影，不是指望它更高清。 */
  const endpoint = voice.BREEZE_ENDPOINT + encodeURIComponent(voiceId) + '?output_format=' + fmt;

  console.log('音色：' + voiceId);
  console.log('文本：' + text.length + ' 字' + (lively ? '（起伏版）' : '（平叙版）'));
  console.log('容器：' + fmt + '（Breeze 输出固定 24kHz，换容器不换采样率）');
  console.log('正在合成…');

  const t0 = Date.now();
  let buf;
  try {
    buf = await voice.breezeSynth(text, { apiKey, voice: voiceId, rate: '0%', endpoint });
  } catch (e) {
    console.log('合成失败：' + ((e && e.message) || e));
    process.exit(1);
  }
  const ms = Date.now() - t0;

  const out = path.join(__dirname, 'dafeiyu-ref.' + fmt);
  fs.writeFileSync(out, buf);
  const secs = secondsOf(buf);

  console.log('✓ ' + buf.length + ' 字节 / 耗时 ' + ms + 'ms');
  console.log('  时长：' + secs.toFixed(1) + ' 秒');
  console.log('  存到：' + out);

  if (secs < 10) {
    console.log('  ⚠ 不到 10 秒，复刻模型抓到的音色信息可能不够，建议换长一点的文本');
  } else if (secs > 30) {
    console.log('  ⚠ 超过 30 秒，官方建议 10~30 秒；剪到 25 秒左右更稳');
  } else {
    console.log('  ✓ 时长落在官方推荐的 10~30 秒区间');
  }

  console.log('');
  console.log('下一步（会覆盖现有音色 S_l80ebQ7m2，消耗一次训练次数）：');
  console.log('  node clone-voice.js --audio=' + path.basename(out) + ' --activate=S_l80ebQ7m2');
}

if (require.main === module) {
  main().catch((e) => {
    console.log('跑挂了：' + ((e && e.stack) || e));
    process.exit(1);
  });
} else {
  /* 给测试用：不发请求，只把纯函数露出来 */
  module.exports = { mp3Seconds, wavSeconds, secondsOf, REF_TEXT, REF_TEXT_LIVELY };
}
