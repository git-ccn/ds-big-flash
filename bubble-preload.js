/* DS鲸鱼娘 · 桌宠对话 —— 头顶气泡窗的渲染层桥
 * 气泡是第三个独立 BrowserWindow，贴在角色头顶，全程鼠标穿透：
 *   气泡不进宠物主窗 → 不会被 alpha 掩膜当成「角色」，也没有幽灵命中区；
 *   穿透 → 挡不住你点下面的东西，所以它只是个会说话的贴纸。
 * 页面只做三件事：显示文字（逐字往外打）、把内容真实高度报回去、打完报一声。 */
const { contextBridge, ipcRenderer } = require('electron');

/* ⚠️ 主进程推过来的事件必须**全部**列在这里。
 *
 * ipcRenderer 对「没有监听者的 channel」是完全静默的：少写一个名字不会报错，
 * 只会表现成「页面写了处理逻辑却一点反应都没有」。这个白名单就曾经漏掉
 * bubble:act —— 结果是干活时的动作行（「我看看 main.js」）一句都显示不出来，
 * 而 bubble.html 里那段代码好端端地躺着。加事件时两边一起改。 */
const EVENTS = [
  'bubble:start',   // 开场（reset + 弹入）
  'bubble:act',     // 动作行：干活时贴在气泡里的那句旁白
  'bubble:delta',   // 正文流式片段
  'bubble:done',    // 正文定稿（页面还要继续把字打完）
  'bubble:error',   // 出错 / 断了
  'bubble:ask',     // 审批问句（她要动电脑，等老大点头）
];

contextBridge.exposeInMainWorld('dsBubble', {
  /* 内容高度变了：主进程据此调窗口高度（底边固定，只往上长） */
  resize: (h) => ipcRenderer.send('bubble:resize', h),

  /* 字全打完了。注意它和 bubble:done 不是一回事：done 表示「网络那头说完了」，
     而屏幕上可能还积着一两秒的字没打完。主进程收到 eos 才开始算停留时长。 */
  eos: (len) => ipcRenderer.send('bubble:eos', len),

  /* 主进程推过来的事件：见上面 EVENTS（列表少一个 = 那条消息石沉大海） */
  on: (fn) => {
    EVENTS.forEach((name) => {
      ipcRenderer.on(name, (_e, payload) => {
        try { fn(name, payload); } catch (err) { console.error('[bubble] 事件处理失败', name, err); }
      });
    });
  },
});
