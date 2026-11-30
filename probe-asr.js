'use strict';

/* 语音输入（ASR）的端到端探针：真语音 → 16k 单声道 WAV → MiMo 识别。
 *
 *   node probe-asr.js
 *
 * 它验的是「输入条里那条链路」在真实服务上通不通，而不是 mock：
 *   1. 让 Breeze 真合一段 wav（24k / 16bit / 单声道）
 *   2. 按 layer/say.html 里那套算法重采样到 16k、峰值归一化、重写 44 字节头
 *   3. 把这段 WAV 发给 MiMo 的 mimo-v2.5-asr，看回来的字对不对
 *
 * ⚠️ readWav / resample / toWav / peakOf 这几个和 layer/say.html 里的实现是**逐行一致**的
 *   副本（页面里没法 require 这个文件）。所以改那边的时候，记得回来同步改这里，
 *   否则探针会「绿着报平安，页面里却是坏的」—— 那比没有探针更糟。
 *
 * 要花两次小额费用（Breeze 一次合成 + MiMo 按音频时长计费，几分钱以内）。
 */

const fs = require('fs');
const path = require('path');
const voice = require('./voice');

const cfgPath = path.join(process.env.APPDATA || '', 'ds-whale-desktop', 'config.json');
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));

/* ---------------- 下面四个函数和 layer/say.html 里的实现逐行一致 ---------------- */

function peakOf(f32) {
  let m = 0;
  for (let i = 0; i < f32.length; i++) { const v = f32[i] < 0 ? -f32[i] : f32[i]; if (v > m) m = v; }
  return m;
}

function resample(f32, from, to) {
  if (!f32.length || from === to) return f32;
  const ratio = from / to;
  const n = Math.max(1, Math.floor(f32.length / ratio));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, f32.length - 1);
    const t = pos - i0;
    out[i] = f32[i0] * (1 - t) + f32[i1] * t;
  }
  return out;
}

function toWav(f32, sr, gain) {
  const n = f32.length;
  const buf = Buffer.alloc(44 + n * 2);
  const tag = (off, str) => { for (let i = 0; i < str.length; i++) buf[off + i] = str.charCodeAt(i); };
  tag(0, 'RIFF'); buf.writeUInt32LE(36 + n * 2, 4); tag(8, 'WAVE');
  tag(12, 'fmt '); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  tag(36, 'data'); buf.writeUInt32LE(n * 2, 40);
  let o = 44;
  for (let i = 0; i < n; i++) {
    let v = f32[i] * gain;
    v = v > 1 ? 1 : (v < -1 ? -1 : v);
    buf.writeInt16LE(Math.round(v < 0 ? v * 0x8000 : v * 0x7fff), o);
    o += 2;
  }
  return buf;
}

/* ---------------- 读 wav → Float32（只处理 16bit PCM） ---------------- */

function readWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('不是 wav：' + buf.toString('ascii', 0, 12));
  }
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      fmt = {
        audioFormat: buf.readUInt16LE(off + 8),
        channels: buf.readUInt16LE(off + 10),
        sampleRate: buf.readUInt32LE(off + 12),
        bits: buf.readUInt16LE(off + 22),
      };
    } else if (id === 'data') {
      data = buf.subarray(off + 8, off + 8 + Math.min(size, buf.length - off - 8));
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('wav 里没有 fmt 或 data');
  if (fmt.audioFormat !== 1 || fmt.bits !== 16) throw new Error('只处理 16bit PCM，实际 ' + JSON.stringify(fmt));
  const n = Math.floor(data.length / 2 / fmt.channels);
  const f32 = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    f32[i] = data.readInt16LE(i * 2 * fmt.channels) / 32768;   // 多声道取第一路
  }
  return { fmt, f32, seconds: n / fmt.sampleRate };
}

(async () => {
  const TEXT = process.argv[2] || '老大，帮我看看现在几点了，我有点犯困。';
  console.log('原文：' + TEXT);

  const voiceId = (cfg.voiceName && /^voc_/.test(cfg.voiceName)) ? cfg.voiceName : 'voc_8yud7hz7c9q2';
  const endpoint = voice.BREEZE_ENDPOINT + encodeURIComponent(voiceId) + '?output_format=wav';
  console.log('拿 Breeze 合一段 wav（' + voiceId + '）…');
  const wav = await voice.breezeSynth(TEXT, { apiKey: cfg.breezeApiKey, voice: voiceId, endpoint });
  console.log('  回来 ' + wav.length + ' 字节');

  const src = readWav(wav);
  console.log('  源格式：' + src.fmt.sampleRate + 'Hz ' + src.fmt.bits + 'bit ' + src.fmt.channels
    + '声道，' + src.seconds.toFixed(2) + ' 秒');

  const loud = peakOf(src.f32);
  const gain = Math.min(8, 0.92 / Math.max(loud, 0.008));
  const mono = resample(src.f32, src.fmt.sampleRate, 16000);
  const out = toWav(mono, 16000, gain);
  const back = readWav(out);
  console.log('  重采样后：16kHz 16bit 单声道，' + back.seconds.toFixed(2) + ' 秒，' + out.length
    + ' 字节，base64 约 ' + Math.round(out.length * 4 / 3 / 1024) + 'KB，峰值 ' + loud.toFixed(3)
    + ' 放大 ' + gain.toFixed(2) + ' 倍');

  const wantBytes = 44 + Math.round(back.seconds * 16000) * 2;
  console.log('  帧长核对：' + (Math.abs(out.length - wantBytes) <= 2
    ? '对得上' : '对不上（差 ' + (out.length - wantBytes) + '）')
    + '，期望 ' + wantBytes + ' 实际 ' + out.length);

  console.log('发给 MiMo 识别…');
  const t0 = Date.now();
  const got = await voice.mimoAsr(out, { apiKey: cfg.mimoApiKey, format: 'wav', language: 'auto' });
  console.log('  耗时 ' + ((Date.now() - t0) / 1000).toFixed(2) + ' 秒');
  console.log('识别：' + got);

  const norm = (s) => String(s).replace(/[，。！？、,.!?\s]/g, '');
  console.log('\n' + (norm(got) === norm(TEXT)
    ? '✓ 逐字一致'
    : '△ 有出入（同音字/标点不算错，自己看上面两句）'));
  process.exit(0);
})().catch((e) => {
  console.log('失败：' + ((e && e.message) || e));
  process.exit(1);
});
