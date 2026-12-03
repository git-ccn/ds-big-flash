/* DS鲸鱼娘 · 桌宠对话 —— 聊天窗的渲染层桥
 * 聊天窗是独立 BrowserWindow，和宠物主窗互不影响：
 *   气泡不进主窗的 alpha 掩膜 → 不会出现「点空气也能拖窗口」的幽灵命中区。
 * 这里只暴露聊天相关的几个方法，页面拿不到 node，也拿不到 API Key。 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dsChat', {
  /* 当前状态：模型 / 有没有 key / key 从哪来 / 是否加密 */
  state: () => ipcRenderer.invoke('chat:state'),

  /* 发一句话，返回 { ok, reason } */
  send: (text) => ipcRenderer.invoke('chat:send', text),
  abort: () => ipcRenderer.send('chat:abort'),
  clear: () => ipcRenderer.invoke('chat:clear'),

  setKey: (k) => ipcRenderer.invoke('chat:set-key', k),
  setGptKey: (k) => ipcRenderer.invoke('chat:set-gpt-key', k),
  setModel: (m) => ipcRenderer.invoke('chat:set-model', m),

  close: () => ipcRenderer.send('chat:close'),

  /* 主进程推过来的流式事件：chat:start / chat:delta / chat:done / chat:error / chat:focus */
  on: (fn) => {
    ['chat:start', 'chat:delta', 'chat:done', 'chat:error', 'chat:focus'].forEach((name) => {
      ipcRenderer.on(name, (_e, payload) => {
        try { fn(name, payload); } catch (err) { console.error('[chat] 事件处理失败', name, err); }
      });
    });
  },
});
