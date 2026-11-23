'use strict';

/* ===========================================================================
 * 复刻音色（S_xxxxx）合成自检 —— 官网复刻完，先跑这条看「能不能出声」
 *
 *   node probe-clone-voice.js
 *   node probe-clone-voice.js --speaker=S_l80ebQ7m2
 *   node probe-clone-voice.js --resource-id=seed-icl-2.0
 *   node probe-clone-voice.js --key=<直接给 key，跳过 config>
 *   node probe-clone-voice.js --text="念这一句"
 *
 * 为什么不复用 probe-voice.js：那个默认走 seed-tts-2.0（大模型音色），
 * 复刻出来的 S_ 音色属于另一套资源，Resource-Id 不一样，报的错也不一样。
 *
 * 成功会在当前目录写 voice-clone-test.mp3，双击就能听。
 *
 * 出错怎么对：
 *   45000030 requested resource not granted
 *        → 这个 Resource-Id 对应的服务没开通。去控制台「开通管理」里，
 *          把「豆包声音复刻模型 2.0」**和**「后付费音色服务」都勾上。
 *   55000000 resource ID is mismatched with speaker
 *        → Resource-Id 和音色不是同一套（1.0 音色走 volc.megatts.voiceclone，
 *          2.0 音色走 seed-icl-2.0）。
 *   45000010 Invalid X-Api-Key
 *        → 这把 key 不被这个资源接受。多半是 key 属于别的项目（各项目资源隔离），
 *          或者拿的是方舟的 ark- key（那是合成大模型用的，不认复刻资源）。
 *   音色 id 写错 / 不存在 → code 里带 speaker。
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
  return t.length <= 8 ? t.slice(0, 2) + '***' : t.slice(0, 4) + '***' + t.slice(-2);
}

function loadCfg() {
  const out = [argOf('config', '')];
  const appdata = process.env.APPDATA || '';
  if (appdata) {
    out.push(path.join(appdata, 'ds-whale-desktop', 'config.json'));
    out.push(path.join(appdata, 'DS鲸鱼娘', 'config.json'));
  }
  out.push(path.join(__dirname, 'config.json'));
  for (const p of out) {
    if (!p) continue;
    try {
      if (fs.existsSync(p)) return { path: p, cfg: JSON.parse(fs.readFileSync(p, 'utf8')) || {} };
    } catch (e) { /* 换下一个 */ }
  }
  return { path: '', cfg: {} };
}

(async () => {
  const found = loadCfg();
  const cfg = found.cfg || {};

  const explicit = argOf('key', '');
  /* 复刻音色要的是豆包语音控制台那把 key（volcanoCloneKey），
     不是方舟的 ark- 那把（volcanoApiKey 走的是合成大模型服务）。 */
  const keys = explicit
    ? [['--key', explicit]]
    : [
      ['volcanoCloneKey', cfg.volcanoCloneKey],
      ['volcanoApiKey', cfg.volcanoApiKey],
    ].filter((k) => String(k[1] || '').trim());

  const speaker = argOf('speaker', cfg.voiceName && /^S_/.test(cfg.voiceName) ? cfg.voiceName : '');
  const resources = argOf('resource-id', 'seed-icl-2.0,volc.megatts.voiceclone')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const text = argOf('text', '老大，这是我自己复刻的声音，你听听像不像。');
  const endpoint = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';

  console.log('配置来源：' + (found.path || '(没找到 config.json)'));
  console.log('音色：   ' + (speaker || '(没给，用 --speaker=S_xxxxx)'));
  console.log('资源：   ' + resources.join(' / '));
  console.log('key：    ' + (keys.length ? keys.map((k) => k[0] + '=' + mask(k[1])).join('  ') : '(空)'));

  if (!speaker) {
    console.log('');
    console.log('没给音色 ID。官网复刻完，音色库里那个 S_xxxxx 就是。');
    process.exit(2);
  }
  if (!keys.length) {
    console.log('');
    console.log('没找到 key。填到 config.json：');
    console.log('  "volcanoCloneKey": "控制台 API Key 管理里创建的那把"');
    process.exit(2);
  }

  console.log('');
  let ok = 0;
  for (const [kname, key] of keys) {
    for (const resourceId of resources) {
      const tag = kname + ' | ' + resourceId;
      try {
        const t0 = Date.now();
        const buf = await voice.volcanoSynth(text, {
          apiKey: key, resourceId, voice: speaker, rate: cfg.voiceRate || '0%', endpoint, timeout: 30000,
        });
        ok++;
        const out = path.join(__dirname, 'voice-clone-test.mp3');
        fs.writeFileSync(out, buf);
        console.log('通了 ✓  ' + tag + '   ' + buf.length + ' 字节，' + (Date.now() - t0) + 'ms');
        console.log('        音频写到：' + out);
      } catch (e) {
        const m = String((e && e.message) || e).replace(/\s+/g, ' ');
        console.log('失败 ✗  ' + tag);
        console.log('        ' + m.slice(0, 300));
      }
    }
  }
  console.log('');
  console.log(ok ? '一共通了 ' + ok + ' 组，上面第一条 ✓ 就是该写进配置的那个 resource-id。' : '一组都没通，看上面第一行错误码，对文件头的说明。');
  process.exit(ok ? 0 : 1);
})();
