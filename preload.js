/* DS鲸鱼娘 · 鼠控版 桌面外壳 —— 渲染层桥
 * contextIsolation 开着，页面拿不到 node，只能通过这里暴露的几个方法跟主进程说话。 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dsDesktop', {
  /* 启动信息（是否桌面版 / 配置） */
  init: () => ipcRenderer.invoke('desktop:init'),

  /* 把动作 / 表情表交给主进程，用于生成原生菜单 */
  registerMenuData: (data) => ipcRenderer.send('desktop:menu-data', data),

  /* 拖动窗口（网页版是拖动模型，桌面版拖动整个窗口） */
  dragStart: () => ipcRenderer.invoke('desktop:drag-start'),
  dragMove: (dx, dy) => ipcRenderer.send('desktop:drag-move', dx, dy),
  dragEnd: () => ipcRenderer.invoke('desktop:drag-end'),   // 返回 { moved }：主进程按全局鼠标位移判断

  /* 窗口 alpha 掩膜（透明判定用）：{ w, h, data(base64) } */
  alphaMask: () => ipcRenderer.invoke('desktop:alpha-mask'),

  /* 透明区域鼠标穿透开关 */
  setIgnore: (v) => ipcRenderer.send('desktop:set-ignore', !!v),

  /* 滚轮 = 缩放整个窗口 */
  zoom: (factor) => ipcRenderer.send('desktop:zoom', factor),

  /* 右键菜单 */
  openMenu: (x, y) => ipcRenderer.send('desktop:menu', x, y),

  /* 脚边输入条：点她一下就能唤出 / 收起 */
  sayOpen: () => ipcRenderer.send('desktop:say-open'),

  saveConfig: (patch) => ipcRenderer.send('desktop:save-config', patch),
  quit: () => ipcRenderer.send('desktop:quit'),

  /* 说话：主进程合成好的 mp3（url 走本地 http）推下来，页面只管播
     —— 播放 + 口型驱动都在 layer/voice.js 里 */
  onVoicePlay: (fn) => {
    ipcRenderer.on('voice:play', (_e, msg) => {
      try { fn(msg); } catch (err) { console.error(err); }
    });
  },
  onVoiceStop: (fn) => {
    ipcRenderer.on('voice:stop', () => {
      try { fn(); } catch (err) { console.error(err); }
    });
  },
  /* 播报的上下班打卡：主进程靠这两声让气泡「等声音念完再散」。
     起 / 落都只在真的出声了才报，所以没声音的句子不会拖住气泡。 */
  voiceStarted: () => ipcRenderer.send('voice:started'),
  voiceEnded: () => ipcRenderer.send('voice:ended'),

  /* 主进程（托盘 / 菜单）下发的命令 */
  onCommand: (fn) => {
    ipcRenderer.on('desktop:cmd', (_e, name, arg) => {
      try { fn(name, arg); } catch (err) { console.error(err); }
    });
  },
});
