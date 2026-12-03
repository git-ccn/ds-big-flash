/* DS鲸鱼娘 · 鼠控版 桌面外壳 —— 「API Keys」小窗（第五个窗口）的渲染层桥
 * 读状态、存 DeepSeek / GPT key、关窗。
 * key 的落盘 / 加密全在 deepseek.js 里（secret.json + DPAPI），这里不碰文件。 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dsKey', {
  /* 当前状态：{ hasKey, keySource, masked, storage, dataDir, model, gpt:{...} } */
  state: () => ipcRenderer.invoke('key:state'),

  /* 存 DeepSeek key：返回 { ok, storage }；传空串 = 删掉本机保存的那份 */
  save: (k) => ipcRenderer.invoke('key:save', k),

  /* 存 GPT / OpenAI key：返回 { ok, storage }；传空串 = 删掉本机保存的那份 */
  saveGpt: (k) => ipcRenderer.invoke('key:gpt-save', k),

  /* 从右键菜单进来时，主进程告诉我们该聚焦哪个输入框：'deepseek' / 'gpt' */
  onFocus: (cb) => ipcRenderer.on('key:focus', (_e, provider) => {
    try { cb(provider); } catch (e) { /* 页面自己的事 */ }
  }),

  /* 收起小窗（Esc / 存完自动收） */
  close: () => ipcRenderer.send('key:close'),
});
