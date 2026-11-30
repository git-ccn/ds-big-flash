/* DS鲸鱼娘 · 常驻听写 —— 隐藏窗口（第五个窗口）的渲染层桥
 *
 * 这个窗口不给人看，只干一件事：把麦克风里的话切成一句一句，编成 WAV 交给主进程。
 * 所以这里刻意只有三个出口，没有第四个：
 *   chunk —— 一段音频（base64 WAV）
 *   state —— 录音起没起来（拿不到麦克风要让人知道，不能静悄悄地开着）
 *   ready —— 页面就绪，主进程可以把「开 / 关 / 暂停」发过来了
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dsAsr', {
  /* 一段音频（16k 单声道 WAV 的 base64）→ 主进程识别 → 判唤醒词 → 送对话 */
  chunk: (b64, ms) => ipcRenderer.send('asr:chunk', { data: b64, ms: ms }),

  /* 录音状态上报。没麦克风的时候主进程要能说一句「我拿不到麦克风」，
     而不是让老大对着一个没反应的开关发呆。 */
  state: (s) => ipcRenderer.send('asr:state', s || {}),

  /* 页面就绪 */
  ready: () => ipcRenderer.send('asr:ready'),

  /* 主进程下发的指令：{ cmd: 'on' | 'off' | 'pause' | 'resume' } */
  on: (fn) => {
    ipcRenderer.on('asr:cmd', (_e, m) => {
      try { fn(m); } catch (err) { console.error('[asr] 指令处理失败', err); }
    });
  },
});
