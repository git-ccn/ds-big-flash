/* DS鲸鱼娘 · 桌宠对话 —— 脚边输入条（第四个窗口）的渲染层桥
 *
 * 对话不再走一个 380×520 的大窗，改成贴在她脚边的一条窄输入条：
 *   输入条可聚焦（要打字），所以它不穿透 —— 但只在唤出时存在，收起就 hide。
 *   她说的话仍然走头顶气泡窗（那里才需要穿透 + 不抢焦点）。
 *
 * 语音输入不在这里：它改成了常驻监听，跑在 asr.html（见那个文件的头）。
 * 老大原话是「不要放到输入框」。所以这条桥只剩打字。 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dsSay', {
  /* 提交一句话：主进程拿去走 doChatSend，返回 { ok, reason } */
  submit: (text) => ipcRenderer.invoke('say:submit', text),

  /* 收起输入条（Esc / 发完自动收） */
  close: () => ipcRenderer.send('say:close'),

  /* 她还在说的时候，按钮变成「让她停下」 */
  abort: () => ipcRenderer.send('chat:abort'),

  /* 主进程让输入框拿回焦点 */
  onFocus: (fn) => {
    ipcRenderer.on('say:focus', () => {
      try { fn(); } catch (err) { console.error('[say] 焦点处理失败', err); }
    });
  },

  /* 主进程推过来的对话状态：{ busy, ask, note } */
  onState: (fn) => {
    ipcRenderer.on('say:state', (_e, s) => {
      try { fn(s); } catch (err) { console.error('[say] 状态处理失败', err); }
    });
  },
});
