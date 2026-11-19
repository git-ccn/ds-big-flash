'use strict';

/* ===========================================================================
 * 火山 / 方舟语音合成自检 —— 一条命令确认「key 对不对、接口通不通、出来的能不能放」
 *
 *   node probe-voice.js
 *   node probe-voice.js --api-key=xxxx
 *   node probe-voice.js --appid=123 --token=yyy          （旧版控制台）
 *   node probe-voice.js --text="随便一句话" --voice=zh_female_gaolengyujie_uranus_bigtts
 *   node probe-voice.js --endpoint=https://openspeech.bytedance.com/api/v3/tts/unidirectional
 *
 * 不给参数就去 config.json 里找（桌面版的 userData 目录）。找到也打码显示，
 * 只留头 4 位尾 2 位 —— 免得截个图就把 key 送出去了。
 *
 * 成功会在当前目录写 voice-test.mp3，双击就能听。
 * ========================================================================= */

const fs = require('fs');
const path = require('path');
const voice = require('./voice');

function argOf(name, dflt) {
  const pre = '--' + name + '=';
  const hit = process.argv.slice(2).find((a) => a.startsWith(pre));
  return hit === undefined ? dflt : hit.slice(pre.length);
}

function mask(s) {
  const t = String(s || '');
  if (!t) return '(空)';
  if (t.length <= 8) return t.slice(0, 2) + '***';
  return t.slice(0, 4) + '***' + t.slice(-2);
}

/* 桌面版把 config.json 放在 Electron 的 userData 里。
   app name 是 package.json 的 name（ds-whale-desktop），Windows 下就是 %APPDATA%\ds-whale-desktop。 */
function candidates() {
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
  for (const p of candidates()) {
    try {
      if (fs.existsSync(p)) return { path: p, cfg: JSON.parse(fs.readFileSync(p, 'utf8')) || {} };
    } catch (e) { /* 换下一个 */ }
  }
  return { path: '', cfg: {} };
}

(async () => {
  const found = loadCfg();
  const cfg = found.cfg || {};

  const apiKey = argOf('api-key', cfg.volcanoApiKey || '');
  const appid = argOf('appid', cfg.volcanoAppId || '');
  const token = argOf('token', cfg.volcanoToken || '');
  const resourceId = argOf('resource-id', cfg.volcanoResourceId || voice.VOLCANO_RESOURCE_ID);
  const endpoint = argOf('endpoint', '');
  const voiceType = argOf('voice',
    (cfg.voiceName && /_bigtts$/.test(cfg.voiceName)) ? cfg.voiceName : voice.VOLCANO_VOICES[0].name);
  const text = argOf('text', '老大，火山这边通了，我能出声了。');

  console.log('配置来源：' + (found.path || '(没找到 config.json，全用命令行参数)'));
  console.log('API Key：' + mask(apiKey) + (apiKey ? '' : '   ← 新版控制台 / 方舟填这个'));
  console.log('APPID：  ' + mask(appid) + (appid ? '' : '   ← 旧版控制台才用'));
  console.log('Token：  ' + mask(token) + (token ? '' : '   ← 旧版控制台才用'));
  console.log('资源：   ' + resourceId);
  console.log('音色：   ' + voiceType);
  console.log('路径：   ' + (endpoint || '默认（先试方舟那条，不通换通用那条）'));
  console.log('文本：   ' + text);

  if (!voice.hasVolcanoKey({ apiKey, appid, token })) {
    console.log('');
    console.log('凭据没填。两种填法，填一种进 config.json 就行：');
    console.log('  新版控制台 / 方舟 Agent Plan：  "volcanoApiKey": "你的API Key"');
    console.log('  旧版控制台：                    "volcanoAppId": "...", "volcanoToken": "..."');
    console.log('也可以命令行给：node probe-voice.js --api-key=xxx');
    process.exit(2);
  }

  const t0 = Date.now();
  try {
    const buf = await voice.volcanoSynth(text, {
      apiKey, appid, token, resourceId, voice: voiceType, rate: cfg.voiceRate || '0%', endpoint,
    });
    const ms = Date.now() - t0;
    const out = path.join(__dirname, 'voice-test.mp3');
    fs.writeFileSync(out, buf);
    console.log('');
    console.log('通了 ✓  ' + buf.length + ' 字节，' + ms + 'ms');
    console.log('音频写到：' + out + '（双击听听）');
    process.exit(0);
  } catch (e) {
    console.log('');
    console.log('失败 ✗  ' + ((e && e.message) || e));
    console.log('');
    console.log('对着看：');
    console.log('  HTTP 401 / 403 / code 里带 invalid key  → key 不对，或者没开通这个资源');
    console.log('  HTTP 404 / 两个路径都 404              → 方舟那条和通用那条都不认这个 key，检查订阅');
    console.log('  code 里带 speaker / voice              → 音色 ID 不对，或这个音色不属于 seed-tts-2.0');
    console.log('  code 里带 audio_params / speech_rate   → 语速越界（只有 -50~100）');
    console.log('  连不上 / 超时                          → 网络，或者代理拦了 openspeech.bytedance.com');
    process.exit(1);
  }
})();
