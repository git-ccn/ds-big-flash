/* DS鲸鱼娘 · 鼠控版 桌面外壳 —— 「DeepSeek key」小窗（第五个窗口）的渲染层桥
 * 只干三件事：读状态、存 key、关窗。
 * key 的落盘 / 加密全在 deepseek.js 里（secret.json + DPAPI），这里不碰文件。 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dsKey', {
  /* 当前状态：{ hasKey, keySource, masked, storage, dataDir, model } */
  state: () => ipcRenderer.invoke('key:state'),

  /* 存 key：返回 { ok, storage }；传空串 = 删掉本机保存的那份 */
  save: (k) => ipcRenderer.invoke('key:save', k),

  /* 收起小窗（Esc / 存完自动收） */
  close: () => ipcRenderer.send('key:close'),
});
