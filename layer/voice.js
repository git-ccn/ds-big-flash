/* ===========================================================================
 * DS鲸鱼娘 · 鼠控版 —— 说话（页面这一半）
 *
 * 主进程把「该说的话」合成成 mp3（见 voice.js），通过本地 http 吐过来，
 * 这里只负责两件事：
 *   1. 播出来；
 *   2. 顺手让嘴动 —— 用 AnalyserNode 每帧量音量，写进 ParamMouthOpenY。
 *
 * 口型为什么这么做：模型自带 LipSync 参数组（c_0120.model3.json），
 * 但那是 VTube Studio 的输入源，在网页里没有人喂它。自己接一根音量线
 * 比等口型数据直接得多 —— 而且不用改网页版一行代码。
 *
 * 参数写在 model.internalModel 的 beforeModelUpdate 里：此时动作已经把
 * 参数都写完了、coreModel.update() 还没把参数算进顶点，正是能压住的位置。
 * 网页版自己的表情也是挂在这个事件上的（见 js/main.js 的 applyExpressions）。
 * ========================================================================= */
(() => {
  'use strict';

  const B = window.dsDesktop;
  if (!B || typeof B.onVoicePlay !== 'function') return;   // 不是桌面外壳

  const PARAM = 'ParamMouthOpenY';
  const GAIN = 0.92;          // 口型最大张到多少（1 = 全开，看起来会很夸张）

  let core = null;
  let model = null;
  let hooked = false;
  let setParam = null;        // 探到的写参数方法

  let actx = null;
  let audioEl = null;
  let srcNode = null;
  let analyser = null;
  let wave = null;
  let raf = 0;
  let active = false;
  let mouth = 0;

  /* ------------------------------------------------------- 1. 等模型就绪 */
  const t0 = Date.now();
  const waiter = setInterval(() => {
    const ds = window.__ds;
    if (ds && ds.model && ds.core) {
      clearInterval(waiter);
      attach(ds);
    } else if (Date.now() - t0 > 120000) {
      clearInterval(waiter);
      console.error('[voice] 120s 内没等到模型，说话功能放弃挂载');
    }
  }, 120);

  function attach(ds) {
    model = ds.model;
    core = ds.core;

    /* 参数写入口：Cubism4 的 CubismModel 叫 setParameterValueById，
       个别封装里叫 setParamValueById，两个都探一下再决定用哪个。 */
    if (core && typeof core.setParameterValueById === 'function') setParam = 'setParameterValueById';
    else if (core && typeof core.setParamValueById === 'function') setParam = 'setParamValueById';

    let hasParam = false;
    try {
      hasParam = !!(core && core.getParameterIndex && core.getParameterIndex(PARAM) !== -1);
    } catch (e) { hasParam = false; }

    if (setParam && hasParam && model.internalModel && typeof model.internalModel.on === 'function') {
      model.internalModel.on('beforeModelUpdate', writeMouth);
      hooked = true;
    }

    console.info('[voice] 就绪：口型驱动 ' + (hooked ? '已接上' : '没接上（只出声不动嘴）') +
      (hasParam ? '' : ' · 模型里没有 ' + PARAM));
  }

  /* --------------------------------------------------- 2. 每帧写嘴部参数 */
  function writeMouth() {
    if (!hooked) return;
    const v = active ? Math.min(1, mouth * GAIN) : 0;
    try { core[setParam](PARAM, v); } catch (e) { /* 写不进去就算了，别每帧抛错 */ }
  }

  /* ------------------------------------------------------- 3. 播放与音量 */
  function ensureCtx() {
    if (!actx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      actx = new AC();
    }
    /* 主进程加了 --autoplay-policy=no-user-gesture-required，正常不会被挂起；
       但机器从睡眠里醒来时还是可能是 suspended，顺手唤醒一下。 */
    if (actx.state === 'suspended') actx.resume().catch(() => {});
    return actx;
  }

  function loop() {
    if (!active) { raf = 0; return; }

    let target = 0;
    if (analyser && wave) {
      analyser.getByteTimeDomainData(wave);
      let sum = 0;
      for (let i = 0; i < wave.length; i++) {
        const x = (wave[i] - 128) / 128;
        sum += x * x;
      }
      const rms = Math.sqrt(sum / wave.length);
      /* 实测正常说话 RMS 大概 0.02–0.12。低于 0.012 当静音 —— 句子中间的
         停顿要闭嘴，一直张着会像卡住。 */
      target = Math.min(1, Math.max(0, (rms - 0.012) / 0.10));
    } else {
      /* 拿不到波形（AudioContext 没起来 / 节点没接上）时的假开合：
         宁可嘴在动，也别让人以为她死机了。 */
      target = 0.30 + 0.30 * Math.sin(performance.now() / 95);
    }

    /* 张开快、合上慢：真人说话就是这样，反过来看着像鱼缸里的鱼 */
    mouth += (target - mouth) * (target > mouth ? 0.60 : 0.22);
    if (mouth < 0.015) mouth = 0;

    raf = requestAnimationFrame(loop);
  }

  function stop() {
    active = false;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    mouth = 0;
    if (audioEl) {
      try { audioEl.pause(); } catch (e) { /* 已经停了 */ }
      audioEl.onended = null;
      audioEl.onerror = null;
      try { audioEl.removeAttribute('src'); audioEl.load(); } catch (e) { /* ignore */ }
      audioEl = null;
    }
    if (srcNode) { try { srcNode.disconnect(); } catch (e) { /* ignore */ } srcNode = null; }
    if (analyser) { try { analyser.disconnect(); } catch (e) { /* ignore */ } analyser = null; }
    wave = null;
  }

  /* 给主进程打个卡：声音真的起来了 / 真的没了。
     气泡等语音就靠这两声（main.js 的 voiceStarted / voiceEnded）。
     被人打断（主进程 voice:stop、或者又被下一句 play 顶掉）时不报 ——
     那种情况主进程自己知道，报了反而会让它以为是自然播完。 */
  function report(name) {
    try {
      const fn = B && B[name];
      if (typeof fn === 'function') fn();
    } catch (e) { /* 上报失败不能连累发声 */ }
  }

  function play(msg) {
    if (!msg || !msg.url) return;
    stop();

    const ctx = ensureCtx();
    audioEl = new Audio(msg.url);
    audioEl.preload = 'auto';

    if (ctx) {
      try {
        srcNode = ctx.createMediaElementSource(audioEl);
        analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.15;
        srcNode.connect(analyser);
        analyser.connect(ctx.destination);
        wave = new Uint8Array(analyser.fftSize);
      } catch (e) {
        /* 拿不到波形就退回「直接播、假口型」，声音不能丢 */
        console.warn('[voice] 分析节点接不上，改用假口型', e && (e.message || e));
        analyser = null;
        wave = null;
        try { audioEl = new Audio(msg.url); } catch (e2) { /* ignore */ }
      }
    }

    active = true;
    audioEl.onended = () => { stop(); report('voiceEnded'); };
    audioEl.onerror = () => {
      console.warn('[voice] 音频播不了：', msg.url);
      stop();
      report('voiceEnded');            // 播不了也算「这一句没声音了」，别让气泡干等
    };

    const p = audioEl.play();
    /* 只有播放真的起来了才报 started：被播放策略拦掉的那句不该报 */
    if (p && typeof p.then === 'function') {
      p.then(() => { if (active) report('voiceStarted'); }).catch(() => {});
    }
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        console.warn('[voice] 播放被拦（没声音）：', err && (err.message || err));
        stop();
      });
    }
    if (!raf) raf = requestAnimationFrame(loop);

    /* 播完/停止时 mouth 要落回 0 —— writeMouth 每帧都会写，
       active=false 就写 0，这里不用额外做什么。 */
  }

  /* --------------------------------------------------------- 4. 接主进程 */
  /* 页面一加载就把 AudioContext 建好。
     第一次说话时才建的话，创建 + resume 要吃掉几百毫秒 —— 「第一句特别慢」
     有一半是这个。主进程加了 --autoplay-policy=no-user-gesture-required，
     所以这里不靠用户手势也能建起来；建不起来就等 play 时再试，不影响别的。 */
  try { ensureCtx(); } catch (e) { /* 等真正要播的时候再说 */ }

  B.onVoicePlay((msg) => { try { play(msg); } catch (e) { console.error('[voice]', e); } });
  if (typeof B.onVoiceStop === 'function') {
    B.onVoiceStop(() => { try { stop(); } catch (e) { /* ignore */ } });
  }

  /* 调试用：控制台里 __dsVoice.play({url:'/__voice/xxx.mp3'}) 可以直接试 */
  window.__dsVoice = {
    play, stop,
    get state() {
      return {
        active, mouth, hooked,
        analyser: !!analyser,
        ctx: actx ? actx.state : 'none',
      };
    },
  };
})();
