/* ===========================================================================
 * DS鲸鱼娘 · 鼠控版 —— 桌面外壳（Electron 主进程）
 *
 * 设计要点：
 *   1. 渲染层 100% 复用 ../鼠控版网页（一行没改的 pixi + live2d 实现）
 *      —— 主进程起一个只绑 127.0.0.1 的静态服务器，页面照常 http 加载，
 *         file:// 下 fetch 被拦的问题自然不会出现。
 *   2. 窗口：无边框 + 全透明 + 置顶 + 不进任务栏，任务栏交给托盘图标。
 *   3. 透明区域鼠标穿透（点得到桌面），落在角色身上才接管鼠标。
 *   4. 网页版的「拖模型」在桌面版改成「拖整个窗口」，滚轮改成缩放窗口。
 *   5. 右键 = 原生菜单（动作 / 44 个表情分类 / 大小 / 穿透 / 置顶 / 退出）。
 * ========================================================================= */
'use strict';

const {
  app, BrowserWindow, ipcMain, Menu, Tray, nativeImage, screen, shell, dialog, globalShortcut,
  desktopCapturer,
} = require('electron');
const fs = require('fs');
const path = require('path');
const http = require('http');
const dsai = require('./deepseek');
const { planMoodActions, activeNames } = require('./mood-state');
const catalog = require('./catalog');
const idle = require('./idle');
const agentLoop = require('./agent/loop');
const agentTools = require('./agent/tools');
const agentGuard = require('./agent/guard');
const { createBubbleGate } = require('./agent/bubble-gate');
const actionLine = require('./agent/action-line');
/* 聊天式审批：把老大的一句人话判成 给 / 不给 / 这类都行（见 agent/approve-reply.js） */
const approveReply = require('./agent/approve-reply');
/* MCP：把**别的进程**的工具接进来（见 agent/mcp/）。配置是 agent/mcp.config.json —— 别改成 mcp.json，会和 agent/mcp/ 目录抢 require 解析 */
const agentMcp = require('./agent/mcp');
/* 长期记忆：跨会话把历史存下来 + 自动压缩（见 agent/memory.js）。纯 node，不碰 electron */
const agentMemory = require('./agent/memory');
/* 截图存盘 / 清理（纯文件逻辑，不碰 electron）与看图（走 deepseek-flash，见文件头实测记录） */
const agentShot = require('./agent/shot');
const agentVision = require('./agent/vision');
/* 说话：Edge 的朗读接口合成 mp3（见 voice.js 文件头）。纯 node，不碰 electron */
const voice = require('./voice');
/* 退出保存时内存和磁盘怎么合并 —— 老大踩过的「填了 key 关掉再开又没了」，见该文件头 */
const cfgSave = require('./cfg-save');


/* 有些环境会带 ELECTRON_RUN_AS_NODE=1，那会让 electron.exe 退化成普通 node，
   这里给个人话提示，而不是甩一堆 Cannot read properties of undefined。 */
if (!app || !ipcMain || !BrowserWindow) {
  console.error([
    "",
    "[fatal] 没拿到 Electron 主进程 API（当前进程其实是普通 Node）。",
    "        原因基本是环境变量 ELECTRON_RUN_AS_NODE=1。",
    "        处理：先清掉这个变量再启动（双击《启动桌面版.bat》已经帮你清了）。",
    "",
  ].join(String.fromCharCode(10)));
  process.exit(78);
}

/* 语音是主进程「推」过来的，没有用户手势触发它。Chromium 的自动播放策略
   会把这种播放拦掉（表现是：一声不响，控制台一句 NotAllowedError）。 */
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

/* 安装版的产品名是中文（DS鲸鱼娘），Electron 默认会拿它当 userData 目录名 ——
   那就等于换了半边家：key、聊天记录、记忆、截图全读不到，老大还以为是「又丢了」。
   目录名写死成 ds-whale-desktop，跟《启动桌面版.bat》开发态是同一个窝。
   必须在 app ready 之前设，之后设不生效。 */
try { app.setPath('userData', path.join(app.getPath('appData'), 'ds-whale-desktop')); } catch (e) { /* 极端环境设不了就按默认走 */ }

/* 网页目录在哪：源码直跑时是兄弟目录「鼠控版网页」；装成 exe 之后它被打包进
   resources/鼠控版网页（见 package.json 的 build.extraResources）。 */
const WEB_ROOT = app.isPackaged
  ? path.join(process.resourcesPath, '鼠控版网页')
  : path.resolve(__dirname, '..', '鼠控版网页');
const LAYER_DIR = path.join(__dirname, 'layer');
const SMOKE = process.argv.includes('--smoke');      // --smoke：自检模式，跑完自动退出
const DIAG = process.argv.includes('--diag');       // --diag：拖动链路诊断
const PROBE = process.argv.includes('--bubble-probe');  // --bubble-probe：头顶气泡专项自检
const MOOD_PROBE = process.argv.includes('--mood-probe'); // --mood-probe：表情散场专项自检
const IDLE_PROBE = process.argv.includes('--idle-probe'); // --idle-probe：闲置演出专项自检
const MOTION_PROBE = process.argv.includes('--motion-probe'); // --motion-probe：动画时钟专项自检
const POSE_PROBE = process.argv.includes('--pose-probe'); // --pose-probe：动作收场后姿势有没有还原
const IDLE_PROBE_ROUNDS = 3;                          // 自检跑几轮就退出

let win = null;
let tray = null;
let server = null;
let port = 0;
let dragBase = null;
let menuData = { motions: [], expressions: [], categories: [] };

const DEFAULT_CFG = {
  alwaysOnTop: true, clickThrough: false, bounds: null,
  /* 说话：Edge 朗读接口合成，0 成本。voice=false 就彻底不合成（省流量、也省那点 CPU） */
  voice: true,
  /* 声音从哪来：'edge' = 微软 Edge 朗读接口（免费、非官方，默认）；
     'volcano' = 火山引擎（要自己的 appid / token，稳、音色多）。两边都留着，右键随时切。 */
  voiceProvider: 'edge',
  voiceName: 'zh-CN-XiaoxiaoNeural',
  voiceRate: '0%',
  /* 火山引擎凭据 —— 只在 voiceProvider='volcano' 时才看。两套填法，填一套就行：
     · 新版控制台 / 方舟 Agent Plan：只填 volcanoApiKey（就这一项）
     · 旧版控制台：volcanoAppId + volcanoToken
     key / token 等于钥匙，别外传，也别贴在聊天记录里。 */
  volcanoApiKey: '',
  volcanoAppId: '',
  volcanoToken: '',
  /* 走哪个资源：seed-tts-2.0 = 豆包语音合成 2.0。换模型版本才需要动它 */
  volcanoResourceId: 'seed-tts-2.0',
  /* BreezeBlue 的 key —— 只在 voiceProvider='breeze' 时才看。
     去 breezeblue.ai 登录 → 控制台 → API 密钥 创建，形如 brz_xxxxxxxx。
     它家的音色库页面上的 Voice ID（voc_xxxxx）直接填到 voiceName 就能用。
     同样是钥匙，别外传。 */
  breezeApiKey: '',
  /* 小米 MiMo 的 API key —— 只在 voiceProvider='mimo' 时才看。
     platform.xiaomimimo.com → 控制台 → API Keys 创建，形如 sk-xxxxxxxx。
     它家 TTS 走 Chat Completions，同一个 key 文本和语音都能用。
     同样是钥匙，别外传、别贴聊天记录。 */
  mimoApiKey: '',
  /* 审批两档：
   *   'normal' —— 改文件 / 删东西 / 跑非只读命令前，先问老大一句（默认）
   *   'open'   —— 不问，也不拦。连 format / taskkill / 通配符删除 / 盘符根 都照样跑。
   * 落盘是刻意的：这是老大自己按下的开关，重启应该还是他选的那一档。 */
  approveMode: 'normal',
};
let cfg = Object.assign({}, DEFAULT_CFG);

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ 配置 */
function cfgPath() { return path.join(app.getPath('userData'), 'config.json'); }
function loadCfg() {
  try { cfg = Object.assign({}, DEFAULT_CFG, JSON.parse(fs.readFileSync(cfgPath(), 'utf8'))); } catch (e) { /* 首次运行 */ }
}
/* 这次运行中被菜单显式改过的字段。只有这些才允许盖掉磁盘上的值 —— 其余一律
   以磁盘为准，因为磁盘可能是老大在程序开着的时候手改的（规则见 cfg-save.js）。 */
const cfgTouched = new Set();
function saveCfg(patch) {
  if (patch) {
    Object.assign(cfg, patch);
    Object.keys(patch).forEach((k) => cfgTouched.add(k));
  }
  if (SMOKE || DIAG || PROBE) return;   // 自检不落盘，别改用户真实窗口位置
  try {
    /* 写之前先把磁盘上那份读回来合并。cfg 是启动那一刻加载的，而 config.json
       可能是我们在开着的时候被手改的（加个 workspace、贴个 key）—— 整份覆盖会把它
       悄悄冲掉，下次启动又变回老样子。谁的值为准交给 cfg-save.js 判：
       菜单改过的听内存，没改过的听磁盘。那边有测试盯着。 */
    let disk = {};
    try { disk = JSON.parse(fs.readFileSync(cfgPath(), 'utf8')) || {}; } catch (e) { disk = {}; }
    /* 注意它会就地同步 cfg（让磁盘赢的格子也写回内存），
       否则菜单还按旧值显示，下次保存又拿旧值去盖，等于白缝。 */
    const merged = cfgSave.mergeForSave(disk, cfg, cfgTouched);
    fs.writeFileSync(cfgPath(), JSON.stringify(merged, null, 2), 'utf8');
  } catch (e) { /* 忽略 */ }
}

/* -------------------------------------------------------------- 静态服务 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.moc3': 'application/octet-stream',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
};

function startServer() {
  return new Promise((resolve, reject) => {
    server = http.createServer((req, res) => {
      let rel;
      try { rel = decodeURIComponent(String(req.url || '/').split('?')[0]); }
      catch (e) { res.writeHead(400); return res.end('bad url'); }
      if (rel === '/' || rel === '') rel = '/index.html';

      /* 合成出来的 mp3 只在内存里（见 voice.js）。这里按 id 吐给页面，
         页面用 <audio src="/__voice/xxx.mp3"> 播 —— 同源，AnalyserNode 才拿得到波形。 */
      if (rel.startsWith('/__voice/')) { voice.route(req, res, rel); return; }

      const isLayer = rel.startsWith('/__layer/');
      const base = isLayer ? LAYER_DIR : WEB_ROOT;
      const tail = isLayer ? rel.slice('/__layer'.length) : rel;
      const file = path.resolve(base, '.' + tail);

      if (file !== base && !file.startsWith(base + path.sep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('forbidden');
      }
      fs.readFile(file, (err, buf) => {
        if (err) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('404 ' + rel);
        }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        res.end(buf);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      resolve(port);
    });
  });
}

/* ------------------------------------------------------------------ 窗口 */
function defaultBounds() {
  const a = screen.getPrimaryDisplay().workArea;
  const w = 520, h = 700;
  return { width: w, height: h, x: Math.round(a.x + a.width - w - 40), y: Math.round(a.y + a.height - h - 8) };
}

function boundsVisible(b) {
  if (!b || !b.width || !b.height) return false;
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y;
  });
}

function createWindow() {
  const b = boundsVisible(cfg.bounds) ? cfg.bounds : defaultBounds();

  win = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: cfg.alwaysOnTop,
    show: false,
    title: 'DS鲸鱼娘 · 鼠控版',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  win.setAlwaysOnTop(cfg.alwaysOnTop, 'floating');
  win.setMenuBarVisibility(false);
  win.loadURL('http://127.0.0.1:' + port + '/index.html?desktop=1');

  win.once('ready-to-show', () => {
    win.showInactive();                       // 不抢当前窗口的焦点
    if (cfg.clickThrough) win.setIgnoreMouseEvents(true, { forward: true });
  });

  win.webContents.on('did-finish-load', () => {
    if (!cfg.clickThrough) win.setIgnoreMouseEvents(false);
    // 注入桌面层（页面内脚本 + 样式），只注入一次
    win.webContents.executeJavaScript(
      '(function(){ if (window.__dsDesktopLoaded) return; window.__dsDesktopLoaded = true;' +
      ' var l = document.createElement("link"); l.rel = "stylesheet"; l.href = "/__layer/desktop.css";' +
      ' document.head.appendChild(l);' +
      ' var s = document.createElement("script"); s.src = "/__layer/desktop-layer.js";' +
      ' document.head.appendChild(s);' +
      ' var v = document.createElement("script"); v.src = "/__layer/voice.js";' +
      ' document.head.appendChild(v); })();'
    ).catch(() => {});
  });

  win.on('closed', () => { win = null; });
}

/* ------------------------------------------------------------ 窗口尺寸 */
function applyBounds(nx, ny, nw, nh) {
  if (!win || win.isDestroyed()) return;
  win.setBounds({ x: Math.round(nx), y: Math.round(ny), width: Math.round(nw), height: Math.round(nh) });
  saveCfg({ bounds: win.getBounds() });
}

function setWidth(targetW) {
  if (!win) return;
  const b = win.getBounds();
  const w = clamp(Math.round(targetW), 240, Math.min(1600, screen.getPrimaryDisplay().workArea.width));
  if (w === b.width) return;
  const h = Math.round(w * (b.height / b.width));
  applyBounds(b.x + (b.width - w) / 2, b.y + (b.height - h), w, h);   // 以「脚底中心」为锚点缩放
  setTimeout(repositionBubble, 320);        // 缩放宽高变了，头顶也跟着变，等模型重排完再贴
  setTimeout(repositionSay, 320);
}

function scaleBy(factor) {
  if (!win) return;
  const b = win.getBounds();
  setWidth(b.width * clamp(factor, 0.5, 2));
}

/* ------------------------------------------------------- DeepSeek 对话
 * 一期：纯文本聊天 + 按回复情绪顺手做个表情。
 * 两个刻意的设计：
 *   1. 聊天窗是独立 BrowserWindow —— 气泡不进宠物窗，就不会被 capturePage
 *      的 alpha 掩膜当成「角色」，也就没有「点空气能拖窗口」的幽灵命中区。
 *   2. 密钥只走主进程（见 deepseek.js），渲染层永远拿不到。
 * --------------------------------------------------------------- */
let chatWin = null;
let keyWin = null;                  // DeepSeek key 小窗（第五个窗口），见 createKeyWin
let chatBusy = false;
let chatAbort = null;             // 本轮对话的 AbortController（点停 / 超时都掐它）
let history = [];                 // 只存正文，system 每次现拼
let mem = null;                   // 长期记忆（whenReady 里才有 userData 目录）
let compacting = null;            // 正在压缩的 Promise（并发守卫，见 scheduleCompact）
let compactPending = false;       // 压缩被推迟过，闲下来要补一次
let lastMoodAt = 0;
let moodShown = null;             // 当前由情绪挂上去、还没摘的表情
let moodTimer = null;             // 散场定时器
let moodPending = false;          // 时间到了但她还在说话，等说完再收
let moodSeq = 0;                  // 并发保护：await 回来时确认自己还是最新那次
let wearShown = new Set();        // 她自己戴上、还没摘的东西（眼镜 / 道具 / 贴纸…）
let moodWears = [];               // 本轮「套装」里她配上的行头：跟表情同一条命，一起散
let useQueue = Promise.resolve(); // 一条回复里的多个 [use:…] 要按写的顺序执行

/* 闲置演出（没人理 1 分钟后自己找事做）的状态 */
let idleTimer = null;        // 下一次「开演」或「收场」的闹钟
let idleWears = [];          // 这一身闲置戴上的名字：收场按名单摘，绝不整体 clear
let idleSeq = 0;             // 并发保护：老大一开口就 ++，正在进行的这一轮自己作废
let idlePlaying = false;     // 手上正演着东西
let menuCatalog = null;      // 网页上报的清单，闲置挑件就从这里挑

const CHAT_HISTORY_LIMIT = 12;    // 6 轮，再多丢最旧的（这是**提示词窗口**，不是存储上限）
const MEMORY_QUIT_WAIT = 3500;    // 退出时最多等记忆压缩这么久（模型 2.5s + 落盘余量），到点硬退
const CHAT_MOOD_COOLDOWN = 4000;  // 关键词兜底两次之间至少隔 4s，别让她表情鬼畜
const CHAT_MOOD_HOLD = 3000;      // 情绪表情只挂 3 秒就散，回到原来的样子

/* -- 头顶气泡窗 ---------------------------------------------------------
 * 她说的话不再堆在聊天框列表里，改成从头顶冒出来一个气泡。
 * 气泡是第三个独立透明窗口，贴着她的头顶，全程鼠标穿透：
 *   - 不进宠物主窗，就不会被 alpha 掩膜当成「角色」（没有点气泡能拖窗口的
 *     幽灵命中区）；
 *   - 穿透，挡不住你点下面的东西，所以它只是个会说话的贴纸；
 *   - focusable: false，说话时不会抢走你正在打字的焦点。
 * 窗口高度 = 页面报上来的内容高度，底边钉死在头顶上方，所以是「往上长」，
 * 不会说着说着往下漂。 */
let bubbleWin = null;
let bubbleTimer = null;           // 说完停一会儿就散
let bubbleOff = null;             // 拖动中：气泡相对主窗口左上角的偏移
let headAnchor = null;            // 缓存 { cx, top }（主窗口内 CSS px）
let bubbleGuard = null;           // 保险丝：页面一直没报「字打完了」就强收
let bubbleActing = false;         // 气泡里现在是「在干活」的动作行，不是她说的正文
let bubbleActSeq = 0;             // 动作行序号：晚到的旧句子不能盖掉新的一句
let bubbleActOpen = false;        // 这一轮干过活、开过动作句（没开过就别管气泡收尾）
let bubbleActEnding = false;      // 这轮已经干完了，就等这句话在屏上亮够
let bubbleActAt = 0;              // 当前这句真正上屏的时刻，0 = 还没上屏
let bubbleActTimer = null;        // 亮够时长 / 等上屏的兜底
/* 气泡「钉住」计数：等老大点头的时候它不能自己散 —— 一散，他就没了
   该回什么话的上下文。用计数而不是布尔，是因为万一漏减一次，
   也不想让气泡永久粘在屏幕上（解钉统一走 bubbleAskEnd）。 */
let bubblePin = 0;

const BUBBLE_W = 300;             // 气泡宽度：不管说多长都不变，只往上长高
const BUBBLE_GAP = 10;            // 尾巴尖到头顶的空隙
const BUBBLE_MIN_H = 52;          // 只有光标时的高度
const ACT_MIN_MS = 800;           // 干活那句话至少亮这么久：快工具也不许一闪而过
const ACT_SETTLE_MAX = 2000;      // 等动作行上屏的兜底，超了就认栽（窗口根本没建起来）
const BUBBLE_HOLD_MIN = 3200;     // 说完至少停这么久
const BUBBLE_HOLD_PER_CHAR = 85;  // 每多一个字多留 85ms（长的多看一眼）
const BUBBLE_HOLD_MAX = 12000;    // 再长也别赖着不走
const BUBBLE_GUARD_MAX = 26000;   // 保险丝时长：页面没报 eos 也能自己散

/* -- 等声音念完再散 -------------------------------------------------------
 * 停留时长是按字数估的（3200 + 85ms/字，封顶 12s），可一句话念多久只有音频自己知道：
 * 三百来字能念到七八十秒，气泡早在半路就没了 —— 人还在出声，屏幕已经空了。
 * 所以页面在声音起来 / 落下去时各报一声（voice:started / voice:ended），
 * 到点该散的时候如果还在响，就先记一笔 voiceWaitVoice 挂着，等声音落地再收。
 * 没声音的场合（语音关了、合成失败、播放被系统拦掉）这两声一个都不会来，
 * voicePlaying 一直是 false，行为跟改之前完全一样。 */
let voicePlaying = false;         // 声音正在响（页面确认过「真的开始播了」）
let voiceWaitVoice = false;       // 想把气泡收了，但被声音挡着
let voiceFadeToken = 0;           // 作废「等声音那一手」的收场（新一轮开口要能作废上一轮）
let voiceWatchdog = null;         // 声音卡住时的兜底：onended 不一定总来
let voiceEstMs = 0;               // 这一句大概响多久（只给兜底用）

/* -- 脚边输入条 ---------------------------------------------------------
 * 日常说话原来要走一个 380×520 的对话窗：占地方，而且离她太远。
 * 现在改成贴着她脚边的一条窄输入条（320×46）：
 *   Ctrl+Alt+K 或点她一下唤出，Enter 说完就收，她的话在头顶气泡里逐字打出来。
 * 输入条要打字，所以它可聚焦、不穿透；但只在唤出时存在，收起就 hide。
 * 原来那个对话窗没删，降级成「设置 · 对话历史」，只留在托盘里
 * （右键那格换成了更常用的「DeepSeek key…」小窗）。 */
let sayWin = null;
let sayOff = null;                // 拖动中：输入条相对主窗左上角的偏移
let sayShownAt = 0;               // 刚显示时容易吃一次假 blur，给个宽限
let footAnchor = null;            // 缓存 { cx, bottom }（主窗口内 CSS px）

const SAY_W = 320;                // 输入条宽度
const SAY_H = 46;                 // 输入条高度（单行）
const SAY_GAP = 12;               // 脚底到输入条的空隙
const SAY_BLUR_GRACE = 280;       // 显示后这么久内的 blur 不算「用户点了别处」

// 表情独占组（抄自 data.js 的 exclusiveGroups）：同组只能留一个，否则叠出鬼脸
const EXPR_EXCLUSIVE = [
  ['圆眼镜', '方眼镜', '椭圆眼镜', '墨镜'],
  ['星星眼', '呆呆眼', '闭眼口水', '晕晕', '爱心眼'],
];

function chatBounds() {
  const a = screen.getPrimaryDisplay().workArea;
  const w = 380, h = 520;
  let x = a.x + a.width - w - 40;
  let y = a.y + a.height - h - 60;
  if (win && !win.isDestroyed()) {
    const b = win.getBounds();
    // 贴在角色左边，尽量和她的头对齐
    x = b.x - w + Math.min(80, Math.round(b.width * 0.2));
    y = b.y + b.height - h - 24;
  }
  return {
    x: Math.round(clamp(x, a.x + 8, a.x + a.width - w - 8)),
    y: Math.round(clamp(y, a.y + 8, a.y + a.height - h - 8)),
    width: w,
    height: h,
  };
}

function createChatWin() {
  if (chatWin && !chatWin.isDestroyed()) return chatWin;
  const b = chatBounds();
  chatWin = new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: cfg.alwaysOnTop,
    show: false,
    title: '和鲸鱼娘说句话',
    webPreferences: {
      preload: path.join(__dirname, 'chat-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  chatWin.setAlwaysOnTop(cfg.alwaysOnTop, 'floating');
  chatWin.setMenuBarVisibility(false);
  chatWin.loadURL('http://127.0.0.1:' + port + '/__layer/chat.html');
  chatWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  chatWin.on('closed', () => { chatWin = null; });
  return chatWin;
}

/* --------------------------------------------------- 头顶气泡窗（第三个窗口）
 * 位置全靠「她的头顶在哪」。注意别直接拿 model.getBounds()：那是 Live2D 画布
 * 的包围盒，四周一大片透明，顶边离真头顶差得远。问页面里的 __dsHeadAnchor，
 * 它从窗口 alpha 掩膜里找最上面一行不透明像素 —— 那才是真正的头顶。 */
async function readHeadAnchor() {
  if (!win || win.isDestroyed()) return headAnchor;
  try {
    const r = await win.webContents.executeJavaScript(
      '(window.__dsHeadAnchor ? window.__dsHeadAnchor() : null)'
    );
    if (r && isFinite(r.cx) && isFinite(r.top)) headAnchor = r;
  } catch (e) { /* 页面还没就绪，沿用上一次的 */ }
  return headAnchor;
}

function bubblePlace(h) {
  const a = screen.getPrimaryDisplay().workArea;
  const wb = (win && !win.isDestroyed()) ? win.getBounds() : { x: a.x, y: a.y, width: 520, height: 700 };
  const an = headAnchor || { cx: Math.round(wb.width / 2), top: Math.round(wb.height * 0.2) };
  const hh = clamp(Math.round(h), BUBBLE_MIN_H, Math.round(a.height * 0.6));
  const x = Math.round(clamp(wb.x + an.cx - BUBBLE_W / 2, a.x + 4, a.x + a.width - BUBBLE_W - 4));
  const y = Math.round(clamp(wb.y + an.top - hh - BUBBLE_GAP, a.y + 4, a.y + a.height - hh - 4));
  return { x, y, width: BUBBLE_W, height: hh };
}

function createBubbleWin() {
  if (bubbleWin && !bubbleWin.isDestroyed()) return bubbleWin;
  const p = bubblePlace(BUBBLE_MIN_H);
  bubbleWin = new BrowserWindow({
    x: p.x, y: p.y, width: p.width, height: p.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    focusable: false,                       // 永远不抢焦点，不会打断你打字
    alwaysOnTop: cfg.alwaysOnTop,
    show: false,
    title: '鲸鱼娘的气泡',
    webPreferences: {
      preload: path.join(__dirname, 'bubble-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  bubbleWin.setAlwaysOnTop(cfg.alwaysOnTop, 'floating');
  bubbleWin.setMenuBarVisibility(false);
  bubbleWin.setIgnoreMouseEvents(true, { forward: true });   // 全程穿透，只当贴纸看
  bubbleWin.loadURL('http://127.0.0.1:' + port + '/__layer/bubble.html');
  bubbleWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  bubbleWin.on('closed', () => { bubbleWin = null; });
  return bubbleWin;
}

function bubbleSend(name, payload) {
  if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.webContents.send(name, payload);
}

async function bubbleStart() {
  createBubbleWin();
  /* 两个计时器都要撤：timer 是「说完停留」，guard 是上一轮那条「页面一直没报 eos
     就强收」的保险丝。只撤前者的话，上一轮若没报 eos，26 秒后的保险丝会把
     这一轮正在说的气泡收走 —— 同一类漏，一起堵上。 */
  if (bubbleTimer) { clearTimeout(bubbleTimer); bubbleTimer = null; }
  if (bubbleGuard) { clearTimeout(bubbleGuard); bubbleGuard = null; }
  voiceWaitVoice = false;                   // 上一轮可能正等着声音落地，这一轮重新算
  voiceFadeToken++;
  await readHeadAnchor();                   // 每次开口都现问一次头顶，她可能刚被挪过
  if (!bubbleWin || bubbleWin.isDestroyed()) return;
  bubbleWin.setBounds(bubblePlace(BUBBLE_MIN_H));
  bubbleWin.setAlwaysOnTop(cfg.alwaysOnTop, 'floating');
  bubbleActing = false;                     // 正文要来了，动作行让位
  bubbleSend('bubble:start', {});
  bubbleWin.showInactive();                 // 不抢焦点
}

/* -- 干活时的动作行 -----------------------------------------------------
 * 老大原话：「执行工作流的时候也不要空对话」。
 * 在这之前干活轮是全程静音的：气泡一个字都不出，看着就像卡死了。
 *
 * 现在每次工具调用前，把「我看看 main.js」「我跑一下 npm test」贴进气泡。
 * 这句话是从真实的 name + args 里抠出来的（见 agent/action-line.js），
 * 不是预设台词 —— 所以每次都不一样，而且不多花一个 token。
 *
 * 气泡是**按需创建**的，干活前它可能压根没存在过，所以这里要能自己把它叫起来。
 * 序号 bubbleActSeq 用来挡「晚到的旧句子」：bubbleStart 是异步的（要现量头顶位置），
 * 一次快跑连发三个工具时，三个回调都可能晚于下一次更新才落地。
 */
function bubbleAct(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t) return;

  /* 正处在「说完等你再看一眼」的停留期：取消掉，否则气泡会在 1.2s 后自己散掉 */
  if (bubbleTimer) { clearTimeout(bubbleTimer); bubbleTimer = null; }
  if (bubbleGuard) { clearTimeout(bubbleGuard); bubbleGuard = null; }
  if (bubbleActTimer) { clearTimeout(bubbleActTimer); bubbleActTimer = null; }

  bubbleActing = true;
  bubbleActOpen = true;
  bubbleActEnding = false;                   // 新的一句来了，上一次的收尾作废
  bubbleActAt = 0;                           // 还没上屏，见底下的说明
  const seq = ++bubbleActSeq;

  /* 没弹出来（第一次干活）就先弹：bubbleStart 会 reset 页面再 show，正好当开场 */
  const need = !bubbleWin || bubbleWin.isDestroyed() || !bubbleWin.isVisible();
  Promise.resolve(need ? bubbleStart() : null).then(() => {
    if (seq !== bubbleActSeq) return;        // 期间换了新的一句 / 已经被收尾
    /* bubbleStart 为了「正文来了让位」会把 bubbleActing 清掉，但这一次它只是被借来弹窗。
       不补回来，轮末 bubbleActEnd 会以为没在播报，直接 return —— 那句话就永久留在屏上。 */
    bubbleActing = true;
    bubbleActAt = Date.now();                // 真正落到屏上才起算
    bubbleSend('bubble:act', { text: t });
    /* 工具跑得比「量一次头顶」还快：收尾已经先跑过了（见 bubbleActEnd）。
       现在才上屏，那就自己把这个尾收掉，别等着没人管。 */
    if (bubbleActEnding) scheduleActFade();
  }).catch(() => {});                        // 播报失败不能影响干活
}

/* 这一轮干完了：撤掉动作行，气泡停一下再散。
   她紧接着要是还有话说，bubbleStart 会把这个计时取消掉。

   ⚠️ 这里**不能**因为「还没上屏」就把序号作废。bubbleStart 是异步的（要先量一次头顶），
   而写个文件、截个图这类活儿往往几十毫秒就完事，收尾会抢在动作行上屏之前跑。
   早先的写法是「上没上屏都 ++bubbleActSeq 立刻撤」，那句晚到的动作行就被判成过期丢掉 ——
   屏幕上只剩一个空气泡加一个闪的光标，一直闪到正文出来，看着就像全程没干活。
   现在改成：等它上屏，并且至少亮够 ACT_MIN_MS 再撤。 */
function bubbleActEnd() {
  if (bubbleActTimer) { clearTimeout(bubbleActTimer); bubbleActTimer = null; }

  if (!bubbleActOpen) { bubbleActing = false; return; }   // 这一轮没调过工具，别插手气泡

  bubbleActing = false;
  bubbleActEnding = true;

  if (bubbleActAt) { scheduleActFade(); return; }

  /* 还没上屏：等那句落地，落地后由 bubbleAct 那边接手续收。
     这里只挂个兜底，免得 bubbleStart 彻底失败（窗口建不起来）时气泡永远挂着不收。 */
  bubbleActTimer = setTimeout(finishActLine, ACT_SETTLE_MAX);
}

/* 让屏幕上这句动作行至少亮够 ACT_MIN_MS 再撤 */
function scheduleActFade() {
  if (bubbleActTimer) { clearTimeout(bubbleActTimer); bubbleActTimer = null; }
  const left = Math.max(0, ACT_MIN_MS - (Date.now() - bubbleActAt));
  bubbleActTimer = setTimeout(finishActLine, left);
}

function finishActLine() {
  bubbleActTimer = null;
  bubbleActOpen = false;
  bubbleActEnding = false;
  bubbleActAt = 0;
  bubbleActSeq++;                            // 在途的旧句子一律作废
  bubbleSend('bubble:act', { text: '' });
  /* 正文已经定稿（bubbleDone 挂上了保险丝）时不能在这里停 ——
     这里设的 1.2s 停留没人撤，会把还在一个字一个字往外打的正文连气泡一起收掉。 */
  if (!bubbleGuard) bubbleHold(1200);
}

/* 停留时长统一走这里：按字数给，长话多看一眼，但别赖着不走 */
function bubbleHold(ms) {
  if (bubblePin > 0) return;            // 等老大点头期间不收摊
  if (bubbleTimer) clearTimeout(bubbleTimer);
  const wait = clamp(Math.round(Number(ms) || 0), 1200, BUBBLE_HOLD_MAX);
  bubbleTimer = setTimeout(() => { bubbleTimer = null; bubbleFadeTry(); }, wait);
}

function bubbleDone(text, aborted) {
  bubbleSend('bubble:done', { text: text || '', aborted: !!aborted });
  if (aborted) { bubbleHide(); return; }    // 中途点了停：别留个半截气泡杵在那
  /* 这里不能马上起停留计时 —— 屏幕上的字还在一个字一个字往外打，气泡还在长高。
     等页面打完报 bubble:eos 再计时（见下面 bubble:eos 那段 IPC）。
     万一页面那边没报（卡住 / 被关掉），保险丝到点强收。 */

  /* ⚠️ 必须先把「动作行停留」那把计时器撤掉。
     bubbleActEnd() 是在 agentTurn 的 finally 里调的，而 finally 比这里先返回 ——
     它设了 bubbleHold(1200)，也就是 1.2s 后整个气泡窗 hide()。
     以前这里只清 bubbleGuard，于是：不管她说多长，1.2 秒一到窗口就被藏起来，
     而页面上的打字机才打了十几个字。症状就是「干完活一开口，气泡闪一下没了」。
     别的出口（bubbleStart / bubbleAct / bubbleHide）都清了这一把，只有这里漏了。 */
  if (bubbleTimer) { clearTimeout(bubbleTimer); bubbleTimer = null; }

  if (bubbleGuard) clearTimeout(bubbleGuard);
  /* 钉住期间不设保险丝：26 秒到点它会把「等你点头」的问句一起收走 */
  if (bubblePin > 0) { bubbleGuard = null; return; }
  bubbleGuard = setTimeout(() => { bubbleGuard = null; bubbleFadeTry(); }, BUBBLE_GUARD_MAX);
}

/* ---- 气泡里的「等你点头」（bubble:ask）-----------------------------------
 * 审批的问句不走打字机：命令那种文本一个字一个字蹦出来要好几秒，
 * 老大只想赶紧看一眼「她要跑什么」然后回一个字。所以整段直接上屏。
 * 打字机那条路（bubble:done）会发 bubble:eos 让主进程开始算停留，
 * 这里故意不发 —— 这一问的生命周期由 bubblePin 管，答完才解钉。 */
function bubbleAsk(text) {
  bubblePin++;
  if (bubbleTimer) { clearTimeout(bubbleTimer); bubbleTimer = null; }
  if (bubbleGuard) { clearTimeout(bubbleGuard); bubbleGuard = null; }
  const need = !bubbleWin || bubbleWin.isDestroyed() || !bubbleWin.isVisible();
  Promise.resolve(need ? bubbleStart() : null).then(() => {
    bubbleSend('bubble:ask', { text: String(text == null ? '' : text) });
  }).catch(() => {});                        // 气泡出不来也不能连累审批本身
}

/* 答完了：擦掉问句、解钉。这一轮后面的动作行 / 正文照常接管气泡。 */
function bubbleAskEnd() {
  bubbleSend('bubble:ask', { text: '' });
  bubblePin = Math.max(0, bubblePin - 1);
  if (!bubblePin) bubbleHold(1200);           // 没人接手就停一下再散
}

/* ------------------------------------------------------------ 说话（语音）
 * 只念「最终正文」：工具轮那些「我看看 main.js」是气泡上的旁白，一句句念
 * 出来会变成碎碎念，而且每句都要跑一次合成（又多几百毫秒）。所以等
 * agentTurn 收口、out.text 定下来才开口。
 *
 * voiceSeq 是打断用的：先开口的那句可能合成得慢，后说的反而先回来，
 * 不挡一下就会两句叠着念。
 */
let voiceSeq = 0;

function voiceSay(raw) {
  if (!cfg.voice) return;
  /* 标记（[use:脸红]）是动作不是台词，念出来会很怪 —— 剥掉再送合成 */
  const text = dsai.stripMoodTags(String(raw == null ? '' : raw));
  if (!text) return;

  const seq = ++voiceSeq;
  voice.speak(text, {
    provider: cfg.voiceProvider,
    voice: cfg.voiceName,
    rate: cfg.voiceRate,
    volcano: {
      apiKey: cfg.volcanoApiKey,
      appid: cfg.volcanoAppId,
      token: cfg.volcanoToken,
      resourceId: cfg.volcanoResourceId,
    },
    breeze: {
      apiKey: cfg.breezeApiKey,
    },
    mimo: {
      apiKey: cfg.mimoApiKey,
    },
  }).then((r) => {
    if (!r) return;                        // 合成失败：这一句就不出声了，安静地算了
    if (seq !== voiceSeq) return;          // 这期间又开了一句 / 被静音
    if (!cfg.voice) return;                // 合成期间被关掉了
    if (!win || win.isDestroyed()) return;
    win.webContents.send('voice:play', r);
    /* 只给兜底用：正常有 onended，这枚保险丝轮不到。中文 4~5 字/秒，这里按 2.4 字/秒算得很宽 */
    voiceEstMs = clamp(Math.round(text.length) * 420 + 12000, 15000, 180000);
  }).catch(() => { /* speak 自己不抛，这里兜个底 */ });
}

function voiceSilence() {
  voiceSeq++;
  if (win && !win.isDestroyed()) win.webContents.send('voice:stop');
  /* 页面那边被打断时不会报 ended（是主进程喊的停），这里自己把账平掉：
     否则气泡会为了一句已经没人念的话一直等下去。 */
  voiceEnded();
}

/* 到点想散场：声音还在响就先记一笔，等它落地 */
function bubbleFadeTry() {
  if (bubblePin > 0) return;                 // 钉住了（等她点头），谁也散不了
  if (voicePlaying) { voiceWaitVoice = true; return; }
  bubbleHide();
}

/* 页面报「声音真的起来了」—— 从这一刻起才算「在响」。
   故意不在主进程 send('voice:play') 时就置 true：合成失败、播放被系统拦掉的那些句子
   根本不会有声音，那种情况必须维持原来的「按字数停留」，不能为一句哑巴话干等。 */
function voiceStarted() {
  voicePlaying = true;
  if (voiceWatchdog) { clearTimeout(voiceWatchdog); voiceWatchdog = null; }
  voiceWatchdog = setTimeout(() => {
    voiceWatchdog = null;
    console.warn('[voice] 一直没等到播完的信号，兜底收场');
    voiceEnded();
  }, voiceEstMs || 60000);
}

/* 页面报「声音没了」（自然播完 / 播不了 / 被顶掉） */
function voiceEnded() {
  voicePlaying = false;
  if (voiceWatchdog) { clearTimeout(voiceWatchdog); voiceWatchdog = null; }
  if (!voiceWaitVoice) return;               // 气泡本来就没在等，别多事
  voiceWaitVoice = false;
  /* 声音刚落，屏上最后一个字再停一下，别像被掐断的 */
  const tok = ++voiceFadeToken;
  setTimeout(() => {
    if (tok !== voiceFadeToken) return;      // 这期间又开口 / 已经收过场了
    if (voicePlaying) return;                // 又来了一句，继续等它
    if (bubblePin > 0) return;
    bubbleHide();
  }, 700);
}

function bubbleHide() {
  /* 钉住了 = 正在等老大点头。这时候散掉气泡，他就不知道自己在批什么了 */
  if (bubblePin > 0) return;
  if (bubbleTimer) { clearTimeout(bubbleTimer); bubbleTimer = null; }
  if (bubbleGuard) { clearTimeout(bubbleGuard); bubbleGuard = null; }
  if (bubbleActTimer) { clearTimeout(bubbleActTimer); bubbleActTimer = null; }
  bubbleActing = false;
  bubbleActOpen = false;
  bubbleActEnding = false;
  bubbleActAt = 0;
  bubbleActSeq++;                            // 还没落地的动作行作废，别在隐藏后突然冒出来
  voiceWaitVoice = false;                    // 已经散了，没人再等声音
  voiceFadeToken++;
  if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.hide();
}

/* 主窗被拖动 / 缩放之后，气泡重新贴回头顶。
 * 拖动过程不走这里 —— 那 8ms 一帧的平移在主进程拖动循环里直接抄，更跟手。 */
function repositionBubble() {
  if (!bubbleWin || bubbleWin.isDestroyed() || !bubbleWin.isVisible()) return;
  const cur = bubbleWin.getBounds();
  readHeadAnchor().then(() => {
    if (!bubbleWin || bubbleWin.isDestroyed() || !bubbleWin.isVisible()) return;
    bubbleWin.setBounds(bubblePlace(cur.height));
  });
}

/* -------------------------------------------------- 脚边输入条（第四个窗口）
 * 位置靠「她的脚在哪」，和头顶一样问页面要 —— 掩膜里最下面一行不透明像素。
 * 这个窗口跟气泡窗正好相反：要打字，所以可聚焦、不穿透。
 * 代价是它挂着的时候会挡住底下一点点东西 —— 那就用完就 hide，不常驻。 */
async function readFootAnchor() {
  if (!win || win.isDestroyed()) return footAnchor;
  try {
    const r = await win.webContents.executeJavaScript(
      '(window.__dsFootAnchor ? window.__dsFootAnchor() : null)'
    );
    if (r && isFinite(r.cx) && isFinite(r.bottom)) footAnchor = r;
  } catch (e) { /* 页面还没就绪，沿用上一次的 */ }
  return footAnchor;
}

function sayPlace() {
  const a = screen.getPrimaryDisplay().workArea;
  const wb = (win && !win.isDestroyed()) ? win.getBounds() : { x: a.x, y: a.y, width: 520, height: 700 };
  const an = footAnchor || { cx: Math.round(wb.width / 2), bottom: Math.round(wb.height * 0.9) };
  const x = Math.round(clamp(wb.x + an.cx - SAY_W / 2, a.x + 4, a.x + a.width - SAY_W - 4));

  /* 正常情况下贴在脚底下 12px。但她的窗口默认就贴着屏幕底，
     脚底下面往往根本放不下 46px —— 这时直接 clamp 会把输入条怼到脚上。
     退一档：用她窗口内的「地面」（窗口底往上一点），一定放得下，也不会越界。 */
  const maxY = a.y + a.height - SAY_H - 4;
  let y = wb.y + an.bottom + SAY_GAP;
  if (y > maxY) y = wb.y + wb.height - SAY_H - 6;
  y = Math.round(clamp(y, a.y + 4, maxY));
  return { x, y, width: SAY_W, height: SAY_H };
}

function createSayWin() {
  if (sayWin && !sayWin.isDestroyed()) return sayWin;
  const p = sayPlace();
  sayWin = new BrowserWindow({
    x: p.x, y: p.y, width: p.width, height: p.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    focusable: true,                        // 要打字，必须能拿焦点
    alwaysOnTop: cfg.alwaysOnTop,
    show: false,
    title: '和鲸鱼娘说句话',
    webPreferences: {
      preload: path.join(__dirname, 'say-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  sayWin.setAlwaysOnTop(cfg.alwaysOnTop, 'floating');
  sayWin.setMenuBarVisibility(false);
  sayWin.loadURL('http://127.0.0.1:' + port + '/__layer/say.html');
  sayWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  /* 点了别处就收起来。刚 show 完那一下容易吃一个假 blur（窗口还没真拿到焦点），
     给 280ms 宽限，不然就是「弹出即消失」。 */
  sayWin.on('blur', () => {
    if (!sayWin || sayWin.isDestroyed() || !sayWin.isVisible()) return;
    if (Date.now() - sayShownAt < SAY_BLUR_GRACE) return;
    /* 正在等她点头：这一条不能因为「点了别处」就收走 ——
       一藏，老大就没地方回话，气泡还钉在那儿不下来。 */
    if (pendingApprove) return;
    sayWin.hide();
  });
  sayWin.on('closed', () => { sayWin = null; });
  return sayWin;
}

function saySend(name, payload) {
  if (sayWin && !sayWin.isDestroyed()) sayWin.webContents.send(name, payload);
}

async function sayOpen() {
  const s = createSayWin();
  if (!s || s.isDestroyed()) return;
  await readFootAnchor();                   // 每次唤出都现问一次脚在哪，她可能刚被挪过
  if (!sayWin || sayWin.isDestroyed()) return;
  sayWin.setBounds(sayPlace());
  sayWin.setAlwaysOnTop(cfg.alwaysOnTop, 'floating');
  sayShownAt = Date.now();
  if (!sayWin.isVisible()) sayWin.show();
  sayWin.focus();
  sayWin.setBounds(sayPlace());             // show 之后再摆一次：有的窗口管理器会挪一下位置
  saySend('say:state', { busy: chatBusy });
  if (!sayWin.webContents.isLoading()) saySend('say:focus', {});
  else sayWin.webContents.once('did-finish-load', () => saySend('say:focus', {}));
}

function sayHide() {
  /* 审批期间不许收：这一条是老大唯一能回话的地方（Esc / 点别处都会走到这儿）。
     收走之后气泡还钉在「等你点头」，他就只能干等五分钟超时了。 */
  if (pendingApprove) return;
  if (sayWin && !sayWin.isDestroyed()) sayWin.hide();
}

/* 点她一下：开着就收，没开就唤出 */
function sayToggle() {
  if (sayWin && !sayWin.isDestroyed() && sayWin.isVisible()) sayHide();
  else sayOpen();
}

function repositionSay() {
  if (!sayWin || sayWin.isDestroyed() || !sayWin.isVisible()) return;
  readFootAnchor().then(() => {
    if (!sayWin || sayWin.isDestroyed() || !sayWin.isVisible()) return;
    sayWin.setBounds(sayPlace());
  });
}

function openChat() {
  const c = createChatWin();
  if (c.isVisible()) {
    c.setBounds(chatBounds());
    c.focus();
    if (!c.webContents.isLoading()) c.webContents.send('chat:focus');
    return;
  }
  c.setBounds(chatBounds());
  c.show();
  c.focus();
  if (!c.webContents.isLoading()) c.webContents.send('chat:focus');
}

/* --------------------------------------- DeepSeek key 小窗（第五个窗口）
 * 现在默认就 DeepSeek，那个「设置 · 对话历史」大窗里的一大套（模型下拉、
 * 对话历史、清上下文）日常根本用不上。老大要的是一个**只填 key 的地方**：
 * 右键 → DeepSeek key… → 一张小卡片，存完立刻生效，不碰别的。
 * 存盘 / 加密仍然全在 deepseek.js（secret.json + DPAPI），这里只管窗。 */
function createKeyWin() {
  if (keyWin && !keyWin.isDestroyed()) return keyWin;
  const area = screen.getPrimaryDisplay().workArea;
  const w = 460;
  const h = 200;
  keyWin = new BrowserWindow({
    x: Math.round(area.x + (area.width - w) / 2),
    y: Math.round(area.y + (area.height - h) / 2),
    width: w,
    height: h,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    title: 'DeepSeek API Key',
    webPreferences: {
      preload: path.join(__dirname, 'key-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  keyWin.setAlwaysOnTop(true, 'floating');
  keyWin.setMenuBarVisibility(false);
  keyWin.loadURL('http://127.0.0.1:' + port + '/__layer/key.html');
  keyWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  keyWin.on('closed', () => { keyWin = null; });
  return keyWin;
}

function openKey() {
  const k = createKeyWin();
  if (k.isVisible()) { k.focus(); return; }
  k.show();
  k.focus();
}

function registerSayHotkey() {
  /* Ctrl+Alt+K 唤起脚边输入条。被别的软件占了也不影响用：
     右键菜单 / 托盘 / 点她一下都是入口。 */
  try {
    const ok = globalShortcut.register('Control+Alt+K', () => sayOpen());
    if (!ok) console.warn('[say] Ctrl+Alt+K 被别的软件占了，改用右键菜单或点她一下唤出');
  } catch (e) { /* 忽略 */ }
}

async function chatReset() {
  history = [];
  /* 只清这次聊的，长期要点留着 —— 老大点「清空对话」是要重新开一段，
     不是要把她洗脑。真要连要点一起忘：删掉 memory.json.gz，或调 mem.forget()。 */
  if (mem) mem.reset();
  lastMoodAt = 0;
  /* 顺手把挂着的表情和定时器收干净，不然清空对话后她还顶着一张脸。
     必须先读 active 再发：expr 是 toggle，对着已经散掉的表情发一次 = 又戴回去。 */
  if (moodTimer) { clearTimeout(moodTimer); moodTimer = null; }
  const shown = moodShown;
  moodShown = null;
  moodWears = [];
  moodPending = false;
  const active = (await readActive()) || [];
  if (shown && active.indexOf(shown) >= 0) sendCmd('expr', shown);
  /* 她自己戴上的眼镜 / 道具 / 贴纸也一并摘掉 —— 清空对话等于重新认识，
     不该让她还顶着上一轮戴的东西 */
  for (const n of wearShown) if (active.indexOf(n) >= 0) sendCmd('expr', n);
  wearShown.clear();
}

function pushHistory(role, text) {
  const t = String(text || '');
  history.push({ role: role, content: t });
  /* 这里的 shift() 只动**提示词窗口**（12 条），不动记忆：
     被挤出去的那些进 mem 的 recent，攒够了压成要点，不再是"扔了就没了"。 */
  while (history.length > CHAT_HISTORY_LIMIT) history.shift();
  if (!mem) return;
  mem.push(role, t);
  if (mem.needsCompact()) scheduleCompact();
}

/* 调一次模型，专给记忆压缩用。不用 agentTurn 那套：没有工具、没有气泡、
 * 没有情绪标记，只要一段纯文本回来。
 *
 * ⚠️ dsai.stream() 一进来就 abort()（deepseek.js:467），会掐掉当前正在飞的请求。
 *    所以这个函数**只能在 chatBusy === false 时调用**，由 scheduleCompact 把关。 */
function memoryAsk(req) {
  const k = dsai.getApiKey();
  if (!k.key) return Promise.resolve({ text: '' });   // 没 key：直接让上层走本地兜底
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = (t) => { if (done) return; done = true; resolve({ text: String(t || "") }); };
    try {
      dsai.stream({
        apiKey: k.key,
        model: dsai.model(),
        messages: req.messages,
        maxTokens: req.maxTokens,
        onDelta: (d) => { buf += d; },
        onDone: (res) => finish(res && res.text != null ? res.text : buf),
        /* 半截也不算全废：给 memory 去解析，解析不出要点它自己会回落本地 */
        onFail: () => finish(buf),
      });
    } catch (e) { finish(''); }
  });
}

/* 压缩调度：同一时间只压一次；忙的时候挂起，等这轮说完再补。
 * 不 await、不阻塞聊天 —— 压不压得成都跟老大说话无关。 */
function scheduleCompact() {
  if (!mem) return null;
  if (compacting || chatBusy) { compactPending = true; return null; }
  compacting = mem.compact(memoryAsk)
    .then((r) => {
      if (!r || !r.via) return;
      console.log('[memory] 压缩完成（' + (r.via === 'model' ? '模型摘要' : '本地兜底')
        + '）：要点 ' + mem.points.length + ' 条，原文留 ' + r.kept + ' 条');
      /* 压完就落盘：别等退出。否则 dirty 一直为 true，退出时 flush 又调一次模型
         把同样的东西再压一遍 —— 白花一次钱，还多等 2.5 秒。 */
      mem.saveSync();
    })
    .catch((e) => console.log('[memory] 压缩失败（不影响聊天）：' + String((e && e.message) || e)))
    .finally(() => {
      compacting = null;
      if (compactPending) { compactPending = false; scheduleCompact(); }
    });
  return compacting;
}

/* 把回复情绪落到表情上 —— 表达完就散，不留痕。
 * 只发「切换」指令，不整体 clear —— 老大手动戴的眼镜 / 桌布不该被她一句话清掉。
 * 先读 window.__ds.active（网页版自己维护的活动表情集合），再决定要关哪个。
 * 生命周期：挂上 -> CHAT_MOOD_HOLD 之后摘掉；她当时还在说话，就等说完立刻摘。 */
function scheduleMoodRestore() {
  if (moodTimer) { clearTimeout(moodTimer); moodTimer = null; }
  if (!moodShown && !moodWears.length) return;
  moodTimer = setTimeout(() => { moodTimer = null; restoreMood(); }, CHAT_MOOD_HOLD);
}

async function restoreMood() {
  if (!moodShown && !moodWears.length) return;
  /* 她还在说这句话：让她带着这一身说完，onDone / onFail 里再收 ——
     不然一句长回复说到一半脸就绷回去了 */
  if (chatBusy) { moodPending = true; return; }
  if (!win || win.isDestroyed()) { moodShown = null; moodWears = []; return; }

  const shown = moodShown;
  const wears = moodWears.slice();
  const seq = moodSeq;
  const active = await readActive();
  if (!active) {
    /* 读不到页面状态就不硬发指令（窗口多半正在销毁），这次放弃 */
    moodShown = null;
    moodWears = [];
    moodPending = false;
    return;
  }
  if (seq !== moodSeq) return;               // 期间来了新情绪，交给新的处理
  moodShown = null;
  moodWears = [];
  moodPending = false;
  for (const n of wears) if (active.indexOf(n) >= 0) sendCmd('expr', n);
  if (shown && active.indexOf(shown) >= 0) sendCmd('expr', shown);
}

async function applyMood(expr, force) {
  if (!expr || !win || win.isDestroyed()) return;
  const now = Date.now();
  /* 她自己明说的情绪立刻生效；只有关键词兜底才吃冷却 ——
     不然「她说难过、脸上还在笑」就太怪了 */
  if (!force && now - lastMoodAt < CHAT_MOOD_COOLDOWN) return;

  /* 同一个表情还挂在脸上：不重播动画，只把散场时间重新计一遍 */
  if (expr === moodShown) {
    lastMoodAt = now;
    moodPending = false;
    scheduleMoodRestore();
    return;
  }

  const seq = ++moodSeq;
  lastMoodAt = now;
  moodPending = false;

  const active = (await readActive()) || [];
  if (seq !== moodSeq) return;               // 期间又来了新情绪，让最新的说了算

  const group = EXPR_EXCLUSIVE.find((g) => g.indexOf(expr) >= 0) || [];
  const plan = planMoodActions(active, expr, moodShown, group);
  for (const n of plan.toClose) sendCmd('expr', n);   // toggleExpr：再发一次 = 关掉
  if (plan.toOpen) sendCmd('expr', expr);

  moodShown = expr;
  scheduleMoodRestore();
}

/* ---------------------------------------------- 她自己动手（二期）
 * [use:名字] 由 stream 的 onUse 回调送到这里，按分类走三条路：
 *   mood → 复用上面的 applyMood（独占组、几秒散、兜底冷却都在里面）
 *   act  → playMotion 播一次，播完网页自己回待机
 *   wear → 切换：没穿就穿上，穿着就摘掉（跟右键菜单点一下是一回事）
 * 一条回复里可能连着好几个标记，必须串行 —— 先戴墨镜再戴圆眼镜，
 * 和反过来写是两种结果，并发发下去顺序就随缘了。 */
function queueUse(item) {
  if (!item || !item.name) return;
  useQueue = useQueue.then(() => runUse(item)).catch((e) => {
    console.error('[dsai] 执行「' + item.name + '」失败：' + (e && e.message));
  });
}

async function runUse(item) {
  if (!win || win.isDestroyed()) return;
  if (item.kind === 'act') { sendCmd('motion', item.name); return; }
  if (item.kind === 'mood') { await applyMood(item.name, true); return; }
  if (item.kind === 'off') { await wearOff(item.name); return; }
  await wearOn(item.name, true);           // 模型写的每一件都是「表达情绪」，跟表情一起散
}

/* 在页面里就把 Map 读成名字数组 —— 别把 Map 搬到主进程再 Array.from，
   那会得到 [名字, 状态] 的二维数组（踩过：表情永远散不掉、幂等永远失效）。
   target === 0 表示正在淡出，不算挂着。 */
const READ_ACTIVE_JS = [
  '(() => {',
  '  var m = window.__ds && window.__ds.active;',
  '  if (!m) return [];',
  '  var out = [];',
  '  var add = function (n, st) {',
  '    if (typeof n !== "string" || !n) return;',
  '    if (st && typeof st === "object" && st.target === 0) return;',
  '    out.push(n);',
  '  };',
  '  if (typeof m.get === "function") m.forEach(function (st, n) { add(n, st); });',
  '  else if (typeof m.forEach === "function") m.forEach(function (n) { add(n); });',
  '  return out;',
  '})()',
].join('\n');

async function readActive() {
  if (!win || win.isDestroyed()) return null;
  try {
    return activeNames(await win.webContents.executeJavaScript(READ_ACTIVE_JS));
  } catch (e) { return null; }
}

/* 穿上：已经穿着就什么都不做（幂等）。
 * 幂等是必须的 —— 模型会顺手把身上现有的东西再写一遍，在 toggle 语义下
 * 那一次就成了「摘下」。实测：老大说「好看」，她重写了一遍贴纸，贴纸当场没了。 */
/* transient=true：她为了表达情绪自己配上的 —— 记进本轮套装，跟表情一起散。
 * 老大不管传什么，穿戴都不再常驻（他选的：全跟表情走，桌面永远干净）。 */
async function wearOn(name, transient) {
  const active = await readActive();
  if (!active) return;                     // 读不到页面状态（窗口正在销毁）就不硬发
  if (active.indexOf(name) >= 0) {
    /* 已经穿着：幂等。但仍要记进本轮套装，否则散场时会漏掉它 */
    if (transient && moodWears.indexOf(name) < 0) { moodWears.push(name); scheduleMoodRestore(); }
    return;
  }
  /* 独占组先让位：戴上圆眼镜时把墨镜摘掉，不然叠出鬼脸。
     被顶掉的那个要从 wearShown 里除名，否则下次隐藏/显示窗口会把她又戴回去。 */
  const group = EXPR_EXCLUSIVE.find((g) => g.indexOf(name) >= 0) || [];
  for (const n of active) {
    if (n !== name && group.indexOf(n) >= 0) {
      sendCmd('expr', n);
      wearShown.delete(n);
    }
  }
  sendCmd('expr', name);
  wearShown.add(name);
  if (transient && moodWears.indexOf(name) < 0) {
    moodWears.push(name);
    scheduleMoodRestore();                 // 和表情共用同一个散场闹钟
  }
}

/* 摘下：本来就没戴就什么都别发，免得 toggle 成戴上 */
async function wearOff(name) {
  const active = await readActive();
  if (!active) return;
  if (active.indexOf(name) < 0) return;
  sendCmd('expr', name);
  wearShown.delete(name);
}

/* ------------------------------------------------ 没人理的时候自己找事做
 * 老大定的：1 分钟没聊天，她自己从动作 / 眼镜 / 小贴纸 / 道具里随机挑 2~3 件用上，
 * 演十来秒摘掉，歇一会儿再挑下一轮 —— 放着不管也像活的，而不是一尊站着不动的模型。
 *
 * 三条硬规矩：
 *   1. 老大一动（说话、拖窗口、开菜单）立刻收手 —— 闲置和对话共用同一套 toggle，
 *      两边同时发指令必然互相把对方的东西关掉。
 *   2. 只摘自己戴的。老大手动戴的眼镜 / 桌布不在 idleWears 里，绝不能被清掉
 *      （这也是为什么宁可逐个 wearOff，也不用 expr-clear 整体清空）。
 *   3. 只在窗口可见、她没在说话、输入条没打开时才演 —— 不然会出现「一边打字
 *      一边看她换装」的鬼场面。
 */
function idleClearTimer() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
}

function idleArm(ms) {
  idleClearTimer();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    idlePlay().catch((e) => { console.error('[dsai] 闲置演出出错：' + (e && e.message)); });
  }, Math.max(500, ms));
}

/* 穿戴 / 摘下都排进 useQueue：闲置和对话的指令永远不会交错着发出去 */
function queueIdleWear(name) {
  useQueue = useQueue.then(() => wearOn(name, false)).catch((e) => {
    console.error('[dsai] 闲置戴「' + name + '」失败：' + (e && e.message));
  });
}
function queueIdleOff(name) {
  useQueue = useQueue.then(() => wearOff(name)).catch((e) => {
    console.error('[dsai] 闲置摘「' + name + '」失败：' + (e && e.message));
  });
}

/* 时间参数：正常跑用 idle.js 那一套；--idle-probe 把 1 分钟压成 6 秒，几十秒跑完一轮体检 */
const idleFirstDelay = () => (IDLE_PROBE ? 6000 : idle.IDLE_FIRST_DELAY);
const idleHoldMs = () => (IDLE_PROBE ? 2500 : idle.span(idle.IDLE_HOLD));
const idleGapMs = () => (IDLE_PROBE ? 3000 : idle.span(idle.IDLE_GAP));

/* --idle-probe：每轮收场后回读一次页面状态，证明「挑到的真戴上了、也真摘掉了」。
   这一步不能省 —— 单测只能证明「挑了哪几件」，证明不了 sendCmd 到底有没有落到页面里。 */
let idleProbeRound = 0;
async function idleProbeAfter(round, done) {
  const active = (await readActive()) || [];
  const still = done.filter((n) => active.indexOf(n) >= 0);
  console.log('[idle-probe] 第 ' + round + ' 轮收场：本应摘掉 ' + (done.join('、') || '（无）')
    + '｜还挂着 ' + (still.join('、') || '无')
    + '｜身上现在 ' + (active.join('、') || '空'));
  if (round >= IDLE_PROBE_ROUNDS) {
    console.log('[idle-probe] 跑完 ' + round + ' 轮，退出');
    setTimeout(() => app.exit(0), 200);
  }
}

/* 收起手上自己玩的东西（异步排队，调用方不用 await） */
function idleStop() {
  idleClearTimer();
  idlePlaying = false;
  idleSeq++;
  const wears = idleWears.slice();
  idleWears = [];
  for (const n of wears) queueIdleOff(n);
}

/* 老大有动静了：收手，并重新开始数那 1 分钟 */
function touchActivity() {
  idleStop();
  idleArm(idleFirstDelay());
}

async function idlePlay() {
  if (idlePlaying) return idleArm(idleGapMs());               // 上一轮还没收场，别叠上去
  if (!win || win.isDestroyed() || !win.isVisible()) return idleArm(idleGapMs());
  if (chatBusy) return idleArm(idleGapMs());                  // 她正在说话，等她说完
  if (sayWin && !sayWin.isDestroyed() && sayWin.isVisible()) return idleArm(idleGapMs());

  const list = (menuCatalog && menuCatalog.items) || [];
  if (!list.length) return idleArm(IDLE_PROBE ? 800 : 20000);                                 // 清单还没上报，等会儿再试

  const active = (await readActive()) || [];
  if (!win || win.isDestroyed() || chatBusy) return idleArm(idleGapMs());

  const set = idle.pickIdleSet(list, { avoid: active });
  if (!set.length) return idleArm(idleGapMs());

  const mySeq = idleSeq;
  const wears = [];
  idlePlaying = true;
  for (const it of set) {
    if (mySeq !== idleSeq) return;                          // 挑到一半老大说话了：一件都别戴
    if (it.kind === 'act') { sendCmd('motion', it.name); continue; }   // 动作播完自己回待机
    if (active.indexOf(it.name) >= 0) continue;             // 已经戴着的别重复 toggle（会摘掉）
    queueIdleWear(it.name);
    wears.push(it.name);
  }
  idleWears = wears;
  if (IDLE_PROBE) {
    idleProbeRound++;
    console.log('[idle-probe] 第 ' + idleProbeRound + ' 轮开演：' + set.map((x) => x.name + '(' + x.cat + ')').join(' + '));
    /* 第二轮故意演到一半打断她：「老大一开口就收手」是这套东西最容易写错的一条，
       而且写错了不报错 —— 只会在真人聊天时表现为配件和表情互相开关。 */
    if (idleProbeRound === 2) {
      setTimeout(() => {
        console.log('[idle-probe] 模拟老大开口（touchActivity）');
        touchActivity();
        setTimeout(() => {
          readActive().then((a) => {
            console.log('[idle-probe] 打断之后身上：' + ((a || []).join('、') || '空'));
          }).catch(() => {});
        }, 1200);
      }, 1000);
    }
  }

  /* 演一阵自己收，收完歇一会儿再来一轮。中途被打断的话 mySeq 已经变了，什么都不做 */
  idleClearTimer();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (mySeq !== idleSeq) return;
    const done = idleWears.slice();
    idleWears = [];
    idlePlaying = false;
    for (const n of done) queueIdleOff(n);
    if (IDLE_PROBE) {
      setTimeout(() => {
        idleProbeAfter(idleProbeRound, done).catch(() => {});
      }, 1200);
    }
    idleArm(idleGapMs());
  }, idleHoldMs());
}

/* 她一次工具调用最多能写多长。
   * ⚠️ 原来是 1500 —— 根本不够：write_file 的 content 整个塞在 tool_calls 的
   * arguments 里一起算输出 token，几 KB 的页面轻松超，流到一半就被掐断，
   * 拼出来是残 JSON，模型收到「参数不是合法 JSON」，重试又被掐断 ——
   * 于是它学会说「这个文件会被截断」。现在给到 8192（DeepSeek 输出上限）。
   * 更大的文件靠 write_file 的 append 分两次写，提示词里教了。工具轮的回复里带 tool_calls，600 会从中间截断，
   截断的 arguments 不是合法 JSON，模型只能白重试一次。 */
const AGENT_TOOL_MAX_TOKENS = 8192;
/* 气泡的「先攒一下再决定要不要显示」窗口。
   这段延迟是为了分辨「这一轮是在说话还是在干活」——她吐出 tool_calls 就不显示。
   350ms 肉眼几乎察觉不到，但足够让 tool_calls 先到。 */
const AGENT_SHOW_DELAY_MS = 350;

/* 审批：她要动电脑之前，必须老大点头。
 *
 * ## 为什么不再弹原生对话框
 *
 * 最早是 dialog.showMessageBox（给 / 这一轮这类都行 / 不给）。老大的原话是：
 *   **「现在审批不要弹那个审批框了，就直接问我，我回答他作为同意或怎么样」**。
 * 弹窗的毛病是要把视线和鼠标从她身上挪开 —— 而审批本来只是一句话的事。
 *
 * 现在的走法：
 *   1. 头顶气泡里出一句问话（要跑什么、她为什么要跑），并且**钉住不散**（bubblePin）；
 *   2. 脚边输入条自动翻出来，老大打「给」/「不给」/「这类都行」，回车就算回答；
 *   3. 那句回答**不进对话历史、不发模型** —— 它是审批，不是聊天（见 tryAnswerApprove）。
 *
 * ## 三条不出错的线
 *
 *   · **判不出来不结案**：老大回了句「等一下」，不当给也不当不给，
 *     只提示一句、等他再说（parseReply 返回 null）。猜成放行是最不能犯的错。
 *   · **超时按不给**：五分钟没人回就收掉这一问 —— 她这时正卡在 await 上，
 *     不设这条线，一轮对话会永远停在「正在跑」。
 *   · **默认拒绝**：tools.js 那边的约定没变（没接 approve = 不放行）。
 */
const APPROVE_WAIT_MS = 5 * 60 * 1000;   // 等老大回话最多等多久

/* 当前挂着的那一问。同一时刻只允许一个：
   要是并行两个，老大一句「给」到底批的是哪一条就说不清了。 */
let pendingApprove = null;   // { req, key, resolve, timer }

/* 「这一轮这类都行」记住的是**一类**命令，不是这一条。
 * 一轮 = 一次对话，agentTurn 开头会清空 —— 所以它不会变成永久后门。
 * 为什么不在磁盘上持久化：老大的诉求是「别每次都烦我」，不是「以后都别问」。
 * 重启桌面版之后重新问一次，是刻意的。 */
let approveTrust = new Set();

/* 一类怎么切：删文件归一类（del/erase/rd/rmdir 都一样），powershell 归一类，
 * 其余按程序名。切太细就退化成"每条都问"，切太粗等于一次点头放行所有东西。 */
function trustKeyOf(req) {
  const name = String(req.program || '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|com)$/, '');
  if (/^(del|erase|rd|rmdir|rm)$/.test(name)) return 'delete';
  if (/^(powershell|pwsh)$/.test(name)) return 'powershell';
  return name || 'unknown';
}

/* 现在是不是「完全放开」那一档。读 cfg 而不是内存变量：
 * 菜单改了 cfg、saveCfg 落了盘，两边永远同一个值，不存在"菜单显示放开了、实际还在问"。 */
function approveIsOpen() { return cfg.approveMode === 'open'; }

/* 她问一句，等老大在输入条里回一句话。返回 Promise<boolean>，契约和原来的对话框一致。 */
function askApprove(req) {
  /* 放开模式：不问，直接给。
   * 这句必须在**最前面** —— 放在 pendingApprove / approveTrust 之后就会出现
   * "开关已经放开，可上一句问话还挂着"的边角状态：气泡钉在屏上、输入条显示在等回答，
   * 而她其实已经跑过去了。 */
  if (approveIsOpen()) return Promise.resolve(true);

  const key = trustKeyOf(req);
  if (approveTrust.has(key)) return Promise.resolve(true);

  /* 理论上不会并行；真碰上了先把旧的那一问按不给收掉，绝不留两个同时生效 */
  if (pendingApprove) settleApprove(false, '');

  return new Promise((resolve) => {
    pendingApprove = { req, key, resolve, timer: null };

    /* 1. 气泡里问。钉住，等回答期间不散。 */
    bubbleAsk(approveReply.askText(req));

    /* 2. 脚边输入条翻出来：老大总得有个地方回话。
       不 await 它的成败 —— 输入条起不来也不能把审批本身卡住。 */
    sayOpen().then(() => {
      if (!pendingApprove) return;          // 已经答完了，别再改它的占位符
      saySend('say:state', { busy: true, ask: true, note: '等你一句话' });
    }).catch(() => {});

    /* 3. 没人回不能一直挂着：她正卡在 await 上，这一轮就永远不结束 */
    pendingApprove.timer = setTimeout(() => {
      settleApprove(false, '等了五分钟没回，先当不给');
    }, APPROVE_WAIT_MS);
  });
}

/* 结案：唯一 resolve 的出口。在这里保证 timer 一定被清、气泡一定解钉。 */
function settleApprove(yes, note, trust) {
  const p = pendingApprove;
  if (!p) return false;
  pendingApprove = null;
  if (p.timer) { clearTimeout(p.timer); p.timer = null; }
  if (yes && trust) approveTrust.add(p.key);
  bubbleAskEnd();
  saySend('say:state', { busy: true, ask: false, note: note || '' });
  try { p.resolve(!!yes); } catch (e) { /* 已经没人在等了 */ }
  return true;
}

/* 老大说了一句话：正等着审批时，它就是回答。
 * 返回 null = 不是审批回答，照常当聊天发出去。
 * ⚠️ 判不出来时**不结案**，只提示 —— 宁可多问一次，也不能猜成放行。 */
function tryAnswerApprove(text) {
  if (!pendingApprove) return null;
  const v = approveReply.parseReply(text);
  if (v === 'yes') { settleApprove(true, '好，我动手了…'); return { ok: true, reason: 'approve' }; }
  if (v === 'trust') { settleApprove(true, '好，这类这一轮不问了…', true); return { ok: true, reason: 'approve' }; }
  if (v === 'no') { settleApprove(false, '好，那我不动'); return { ok: true, reason: 'approve' }; }
  saySend('say:state', { busy: true, ask: true, note: '没听出是给还是不给，再回一句' });
  return { ok: false, reason: 'unclear' };
}

/* 一次完整的对话（可能含多次工具调用）。
 *
 * 之所以从 doChatSend 里拆出来：`say:submit` 会 await doChatSend，而老大的体验是
 * 「发出去 → 输入条立刻收起 → 答案在头顶气泡里慢慢冒」。如果这里 await 整轮，
 * 带工具的对话要等十秒输入条才收，那是行为退化。所以它被 fire-and-forget 掉。 */
async function agentTurn(o) {
  const { ctrl, key, activeNow, toChat } = o;
  approveTrust = new Set();   // 新的一轮 = 重新开始问
  const sayNote = (s) => saySend('say:state', { busy: true, note: s });

  /* 这一轮正在播报的动作（工具名 + 参数抠出来的人话句），以及它是几时开始的。
     「几时开始」用来分辨快慢工具，见下面 tool:done 那段。 */
  let actNow = null;
  let actAt = 0;

  let out;
  try {
    out = await agentLoop.runTurn({
      /* ask = 调一次模型。工具轮和普通轮走同一个 stream，
         区别只是 tools 和 maxTokens。 */
      ask: (req) => new Promise((resolve) => {
        const toolRound = Array.isArray(req.tools) && req.tools.length > 0;
        /* 这一轮正文的上屏闸门：干活轮静音、说话轮一个字不丢。
           逻辑本身在 agent/bubble-gate.js（独立模块，有单测兜着）。 */
        const gate = createBubbleGate({
          delayMs: AGENT_SHOW_DELAY_MS,
          onShow: (t) => bubbleSend('bubble:delta', t),   // 头顶气泡边流边出字
        });
        dsai.stream({
          apiKey: key,
          model: dsai.model(),
          messages: req.messages,
          tools: toolRound ? req.tools : null,
          maxTokens: toolRound ? AGENT_TOOL_MAX_TOKENS : undefined,
          /* ---- 干活的时候别碎碎念，只说最后那句 ----
           *
           * 老大要的是「她干活的过程不要输出，最后完成了再输出」。
           *
           * 难点在于**流式回来的第一秒还不知道这一轮是说话还是干活** ——
           * 要等她吐出 tool_calls 才知道。所以正文先攒在 pend 里：
           *   · 攒够 AGENT_SHOW_DELAY_MS 还没动静 → 当她在说人话，开始往气泡推；
           *   · 一旦 onToolCallStart 响（流里出现 tool_calls）→ 判定干活轮，
           *     pend 直接扔掉，这一轮一个字都不上屏。
           * 结果：她中间那些「我先看看」「接下来我要」不会冒出来，
           * 而最终那段答复照旧逐字往外流（延迟 350ms，肉眼几乎察觉不到）。 */
          onDelta: (d) => {
            /* chat 窗口对 chat:delta 是直接 return 的（她的话只在气泡里），
               这里照发不着相，留着是为了以后要改时不用再翻一遍 */
            toChat('chat:delta', d);
            gate.delta(d);                    // 该不该上屏，交给闸门判断
          },
          /* 流里第一次出现 tool_calls：这一轮是干活，不是说话 */
          onToolCallStart: () => { gate.toolCallStart(); },
          /* 她一开口就动：标记是从流里剥出来的，不用等她说完 */
          onUse: (item) => { queueUse(item); },
          onDone: (res) => {
            const calls = Array.isArray(res.toolCalls) ? res.toolCalls.length : 0;
            /* 兜底：万一没收到 onToolCallStart（比如整轮只回 tool_calls、正文为空），
               靠这里也能确认是干活轮，残字不补 */
            gate.done(calls > 0);
            resolve({
              text: res.text, toolCalls: res.toolCalls, aborted: res.aborted,
              truncated: !!res.truncated,   // 被 max_tokens 掐断的，交给 loop 处置
            });
          },
          onFail: (err) => { gate.fail(); resolve({
            /* 带上已经流出来的正文：撞硬闸 / 断网时那半句话不能扔（见 deepseek.js 的 finish） */
            text: (err && err.text) || '', toolCalls: [], aborted: !!(err && err.code === 'abort'), error: err,
          }); },
        });
      }),
      /* 长期记忆拼在最后一段：人格 → 标记规则 → 工具规则 → 她记得的事。
         没有记忆时 promptBlock() 是空串，提示词一个字都不变。 */
      system: (() => {
        const base = dsai.systemPrompt({ active: activeNow, workspace: agentTools.getWorkspace() });
        /* 人格刚切换：点明一句，别让 history 里旧人格的话把新语气带跑 */
        const sw = personaSwitched
          ? '\n\n（人格刚切换过：从现在起严格按上面这套设定说话，别延续之前的语气。）'
          : '';
        personaSwitched = false;
        return base + sw + (mem ? mem.promptBlock() : '');
      })(),
      history: history,
      approve: askApprove,
      signal: ctrl.signal,
      onEvent: (kind, p) => {
        if (kind === 'tool:start') {
          /* 播报的是**真实动作**：工具名 + 参数里抠出来的对象（main.js / npm test / 搜索词）。
             以前这里是写死的「我去跑一下…」，没有信息量 —— 而且前端压根没接 note 字段，
             那几句话一个字都没显示过。 */
          actNow = actionLine.actLine(p.name, p.args);
          actAt = Date.now();
          sayNote(actNow.text + '…');
          bubbleAct(actNow.text);
        } else if (kind === 'tool:done') {
          const quick = actAt > 0 && Date.now() - actAt < 500;
          if (!p.ok) {
            /* 失败不嫌吵：哪怕只花了 30ms，也得让老大知道这一步没成 */
            const s = (actNow && actNow.fail) || '这一步没成';
            sayNote(s);
            bubbleAct(s);
          } else if (!quick) {
            /* 快工具（读个小文件那种）不播完成句：两百毫秒后下一句动作就来了，
               中间插一句「看完了」只会让气泡一闪一闪。慢工具才播，让人知道真过去了。 */
            const s = (actNow && actNow.ok) || '这一步好了';
            sayNote(s);
            bubbleAct(s);
          }
        } else if (kind === 'tool:note') {
          /* 循环自己的提醒（快超时了、输出被截断了…）比动作行要紧，原样贴进气泡，
             别让人以为她卡住了。60 字上限：再长气泡会占掉半屏。 */
          const s = actionLine.clean(p.text, 60);
          if (s) { sayNote(s); bubbleAct(s); }
        }
      },
    });
  } finally {
    chatAbort = null;
    chatBusy = false;
    /* 兜底：万一循环是带着「还在等审批」的状态崩出来的，按不给收掉。
       留着的话气泡钉住不散，输入条也一直以为在等回答。 */
    if (pendingApprove) settleApprove(false, '');
    saySend('say:state', { busy: false, ask: false });
    bubbleActEnd();                          // 干活那一行不能留在屏上
  }

  /* ---- 收尾：history 和界面都只认"最终那段话"，工具往返一律不落地 ---- */
  /**
   * ⚠️ 判据是**正文**，不是 error。这一条与 agent/loop.js 的收口逻辑对齐。
   *
   * 撞了硬闸（TURN_TIMEOUT）、或者连接断开，但她**已经把话说出来了** —— 那些字
   * 在 onDelta 里早就一段段推到气泡上了。以前这里无条件走错误出口，
   * `bubbleHide()` 一按就等于「刚说完就被抹掉」，历史里也一并丢掉，
   * 而实际上她给了一个能用的答案。参考实现那边的原话是：
   * **「收口轮给出了正文就是一次成功」**。
   *
   * 所以现在：
   *   有正文      → 当她说完：进历史、chat:done、气泡照常打完再散；
   *   一句话都没有 → 才是真失败，走下面的错误出口。
   */
  const said = String(out.text || '').trim();
  if (!said) {
    if (out.error) {
      toChat('chat:error', out.error);
      if (out.error.code === 'abort') bubbleHide();
      else {
        bubbleSend('bubble:error', out.error);
        bubbleHold(BUBBLE_HOLD_MIN + 1200);   // 断了也让她把「信号断了」露个脸再散
      }
    } else {
      /* 没正文也没报错（收口轮一个字都没吐那种）：发了 chat:done 让界面解锁，别停在「正在说…」 */
      toChat('chat:done', { text: '', aborted: !!out.aborted, steps: out.steps });
      bubbleHide();
    }
    if (moodPending) { moodPending = false; restoreMood(); }
    touchActivity();
    return;
  }

  if (out.error) {
    /* 有正文：界面上当她说完，原因只留在控制台 —— 别让老大为了半句话看一屏红字 */
    try {
      console.warn('[agent] 这一轮是带着错误收口的，但她说出话了：',
        (out.error && (out.error.message || out.error.code)) || out.error);
    } catch (e) { /* 打日志失败无所谓 */ }
  }
  pushHistory('assistant', out.text);
  toChat('chat:done', { text: out.text, aborted: !!(out.aborted || out.error), steps: out.steps });
  /* ⚠️ 第二个参数必须是 false：`bubbleDone` 在 aborted 时会**立刻 bubbleHide()**
     （"别留个半截气泡杵在那"）。可这一次她的话是说完了才被打断的，
     传 true 就等于亲手把她刚说的话抹掉。 */
  bubbleDone(out.text, false);           // 气泡停一会儿再散
  /* 同时开口。整句合成好再播，不做边流边播 —— 首版先要稳。
     合成失败只是没声音，绝不往上抛：该说的话气泡里已经有了。 */
  voiceSay(out.text);
  /* 二期起不再拿关键词猜情绪：她写 [use:xx] 就动，不写就什么都不动。 */
  if (moodPending) { moodPending = false; restoreMood(); }
  /* 忙的时候压缩被挂起过（scheduleCompact 里只置了 pending）。这里补一次：
     pushHistory 只在发消息时触发，光靠它，最后那一句可能永远等不到压缩。 */
  if (compactPending) scheduleCompact();
  touchActivity();                        // 这句说完了：从现在起重新数「多久没人理」
}

async function doChatSend(text) {
  const t = String(text || '').trim().slice(0, 600);
  if (!t) return { ok: false, reason: 'empty' };
  if (chatBusy) return { ok: false, reason: 'busy' };

  const k = dsai.getApiKey();
  if (!k.key) return { ok: false, reason: 'nokey' };

  touchActivity();                          // 老大开口了：收起她手里自己玩的东西，重新计时
  voiceSilence();                           // 上一句还没念完就别念了，别两个人对着说
  chatBusy = true;
  /* 后台还在摘要就掐掉：把这一轮的带宽和"当前请求"让给聊天。
     掐掉不亏 —— 顶部那次压缩会回落成半截文本，memory 解析不出要点就本地兜底。 */
  if (compacting) { try { dsai.abort(); } catch (e) { /* 没在飞就算了 */ } }
  pushHistory('user', t);
  saySend('say:state', { busy: true });

  /* 把她此刻身上戴着的东西告诉模型。缺这一步，她根本不知道墨镜还在脸上，
     老大说「摘了吧」她只会嘴上答应 —— 实测就是这样，一个字都没动。 */
  const activeNow = (await readActive()) || [];
  const toChat = (name, payload) => {
    if (chatWin && !chatWin.isDestroyed()) chatWin.webContents.send(name, payload);
  };

  toChat('chat:start', { text: t });
  bubbleStart().catch(() => {});            // 头顶冒气泡（不 await：别拖慢她开口；出错也不能连累对话）

  /* 这一轮的停止开关。dsai.abort() 只能掐断正在飞的那个 HTTP 请求，
     管不到循环里的下一步 —— 没有它，老大点了停她还会接着跑下一条命令。 */
  const ctrl = new AbortController();
  chatAbort = ctrl;

  /* 不 await：老大发出这句话就该立刻收起输入条，答案在气泡里慢慢冒 */
  agentTurn({ ctrl, key: k.key, activeNow, toChat }).catch((e) => {
    /* 这里兜的是"循环自己崩了"（模型报错那条走 out.error，不经过这儿）。
       不兜的话 chatBusy 会永远卡在 true，她就再也不理人了。 */
    console.error('[agent] 循环崩了', e);
    chatBusy = false;
    chatAbort = null;
    saySend('say:state', { busy: false });
    toChat('chat:error', { code: 'agent', message: '我这边出了点岔子：' + ((e && e.message) || e) });
    bubbleHide();
    touchActivity();
  });

  return { ok: true };
}

/* --smoke 自检：不联网，只验证模块 / 文件 / 情绪规则是否就位 */
function chatSelfTest() {
  const s = dsai.state();
  const moods = ['今天好开心', '我有点难过', '你为什么不说话', '随便聊聊'].map((q) => {
    const m = dsai.detectMood(q);
    return q + '->' + (m ? m.expr : '-');
  });
  return {
    model: s.model,
    hasKey: s.hasKey,
    keySource: s.keySource,
    ui: fs.existsSync(path.join(LAYER_DIR, 'chat.html')),
    bubble: fs.existsSync(path.join(LAYER_DIR, 'bubble.html')) && fs.existsSync(path.join(__dirname, 'bubble-preload.js')),
    say: fs.existsSync(path.join(LAYER_DIR, 'say.html')) && fs.existsSync(path.join(__dirname, 'say-preload.js')),
    key: fs.existsSync(path.join(LAYER_DIR, 'key.html')) && fs.existsSync(path.join(__dirname, 'key-preload.js')),
    preload: fs.existsSync(path.join(__dirname, 'chat-preload.js')),
    moods: moods,
    mark: [
      dsai.parseMood('开心') + '|' + dsai.parseMood('sad') + '|' + dsai.parseMood('瞎写的'),
      JSON.stringify(dsai.stripMoodTags('[mood:脸红]\n老大好')),
      dsai.systemPrompt().indexOf('[mood:') >= 0,
    ].join(' '),
    /* 清单有没有真的变成提示词。空清单（网页还没上报）也算就位 —— 会退回内置情绪 */
    cat: (() => {
      const c = catalog.build(menuData);
      dsai.setCatalog(c);
      const p = dsai.systemPrompt();
      return c.count + ' 项 / [use:' + (p.indexOf('[use:') >= 0 ? 'ok' : 'MISS') + ' / 提示词 ' + p.length + ' 字';
    })(),
  };
}
/* -------------------------------------------------------- 托盘 / 菜单 */
function sendCmd(name, arg) {
  if (win && !win.isDestroyed()) win.webContents.send('desktop:cmd', name, arg);
}

function toggleShow() {
  if (!win) return;
  if (win.isVisible()) win.hide();
  else { win.showInactive(); }
  refreshTray();
}

function showWin() {
  if (!win) return;
  if (!win.isVisible()) win.showInactive();
  win.setIgnoreMouseEvents(false);
}

function setClickThrough(v) {
  cfg.clickThrough = !!v;
  saveCfg();
  if (win && !win.isDestroyed()) {
    if (cfg.clickThrough) win.setIgnoreMouseEvents(true, { forward: true });
    else win.setIgnoreMouseEvents(false);
  }
  refreshTray();
}

function setPin(v) {
  cfg.alwaysOnTop = !!v;
  saveCfg();
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(cfg.alwaysOnTop, 'floating');
  if (chatWin && !chatWin.isDestroyed()) chatWin.setAlwaysOnTop(cfg.alwaysOnTop, 'floating');
  if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.setAlwaysOnTop(cfg.alwaysOnTop, 'floating');
  if (sayWin && !sayWin.isDestroyed()) sayWin.setAlwaysOnTop(cfg.alwaysOnTop, 'floating');
  refreshTray();
}

/* 她说「看下 package.json」「跑 npm test」时，相对路径和命令的当前目录都从这里算。
   以前这项只能手改 config.json，界面上一个入口都没有 —— 看起来就像写死在 C:\Users。
   注意它不是权限边界：读写、删除现在哪个盘都行，不会因为「出界」被拦。 */
function workspaceLabel() {
  const ws = agentTools.getWorkspace() || '';
  if (!ws) return '她干活的地方：（没设）';
  return '她干活的地方：' + (path.basename(ws) || ws);
}

function workspaceMenuItem() {
  const ws = agentTools.getWorkspace() || '';
  return {
    label: workspaceLabel() + '…',
    submenu: [
      { label: ws || '（没设，相对路径算不出来）', enabled: false },
      { type: 'separator' },
      { label: '换一个文件夹…', click: pickWorkspace },
      { label: '打开这个文件夹', enabled: !!ws, click: () => { if (ws) shell.openPath(ws); } },
    ],
  };
}

/* 菜单上显示当前是哪一档。两处菜单（右键 / 托盘）共用。 */
function approveMenuItem() {
  const open = approveIsOpen();
  const pick = (m) => ({
    label: m === 'open' ? '完全放开：不问，也不拦' : '正常：危险操作先问我一句',
    type: 'radio',
    checked: (m === 'open') === open,
    click: () => setApproveMode(m),
  });
  return {
    label: '审批：' + (open ? '完全放开' : '正常') + '…',
    submenu: [
      pick('normal'),
      pick('open'),
      { type: 'separator' },
      /* 这一行是让人在点之前就知道代价的：写在这而不是弹二次确认，
         因为老大要的就是"别烦我"，点一下就该算数。 */
      {
        label: open ? '现在：删盘、格式化、杀进程也不问' : '现在：改文件、删东西、跑命令前会问你',
        enabled: false,
      },
    ],
  };
}

function setApproveMode(mode) {
  const m = mode === 'open' ? 'open' : 'normal';
  if (m === (approveIsOpen() ? 'open' : 'normal')) { refreshTray(); return; }  // 点的就是当前这档
  cfg.approveMode = m;
  saveCfg({ approveMode: m });
  agentGuard.setFreeAll(m === 'open');

  /* 切档那一刻正挂着的那一问，按新的档位结案：
     放开 → 直接放行；收回 → 作废（她那边会收到"没同意"，不会硬来）。 */
  if (pendingApprove) {
    settleApprove(m === 'open', m === 'open' ? '放开了，我动手…' : '收回了，先不动');
  }
  /* 上一档攒下的「这类都行」不能带到另一档 —— 那是当时那个开关下的授权 */
  approveTrust.clear();
  refreshTray();
  console.log('[agent] 审批改成：' + (m === 'open' ? '完全放开' : '正常'));

  const said = m === 'open'
    ? '好，全放开了 —— 以后我不问你了，删东西、跑命令都直接来。'
    : '好，收回来了 —— 危险操作我又要先问你一句了。';
  if (cfg.voice !== false) voiceSay(said);
  /* 这一句只是「顺口提一句」：sayNote 是 runAgentTurn 里的局部函数，这里够不着。
     直接发字段 —— 输入条是按 typeof 逐字段合并的，只给 note 不会把 busy/ask 弄乱。 */
  saySend('say:state', { note: m === 'open' ? '全放开了：以后不问你' : '审批收回来了：又要问你' });
}

function pickWorkspace() {
  const cur = agentTools.getWorkspace() || app.getPath('home');
  const opts = {
    title: '她说「看下 xxx」时，相对路径从哪个文件夹算起',
    defaultPath: cur,
    properties: ['openDirectory', 'createDirectory'],
    buttonLabel: '就用这个',
  };
  let r = null;
  try {
    r = (win && !win.isDestroyed()) ? dialog.showOpenDialogSync(win, opts) : dialog.showOpenDialogSync(opts);
  } catch (e) { r = null; }
  const picked = Array.isArray(r) ? (r[0] || '') : '';
  if (!picked) return;                       // 点了取消，什么都没变
  const ws = agentTools.setWorkspace(picked);
  if (!ws) return;
  cfg.workspace = ws;
  saveCfg({ workspace: ws });
  refreshTray();
  console.log('[agent] 工作文件夹改成：' + ws);
  if (cfg.voice !== false) voiceSay('好，以后我干活的地方换成' + (path.basename(ws) || ws) + '了。');
}

/* 语音相关的菜单项。右键菜单和托盘菜单都要，抽出来两边共用。
   写成 ...voiceMenuItems() 展开 —— 托盘那份也是数组字面量，直接能用。 */
function voiceMenuItems() {
  return [
    { type: 'separator' },
    { label: '会说话（语音合成）', type: 'checkbox', checked: cfg.voice !== false, click: (mi) => setVoiceOn(mi.checked) },
    {
      label: '声音来源',
      submenu: [
        {
          label: 'Edge 朗读（免费，默认）',
          type: 'radio',
          checked: voice.normProvider(cfg.voiceProvider) === 'edge',
          click: () => setVoiceProvider('edge'),
        },
        {
          label: '火山引擎（我自己的 key）',
          type: 'radio',
          checked: voice.normProvider(cfg.voiceProvider) === 'volcano',
          click: () => setVoiceProvider('volcano'),
        },
        {
          label: 'BreezeBlue（大肥鱼那个音色）',
          type: 'radio',
          checked: voice.normProvider(cfg.voiceProvider) === 'breeze',
          click: () => setVoiceProvider('breeze'),
        },
        {
          label: '小米 MiMo（冰糖 / 茉莉）',
          type: 'radio',
          checked: voice.normProvider(cfg.voiceProvider) === 'mimo',
          click: () => setVoiceProvider('mimo'),
        },
        { type: 'separator' },
        {
          label: volcanoKeysReady() ? '火山的 key：填好了' : '火山的 key：还没填（点下面那行去填）',
          enabled: false,
        },
        { label: '填火山 key（打开 config.json）', click: () => openCfgFile() },
        {
          label: breezeKeysReady() ? 'Breeze 的 key：填好了' : 'Breeze 的 key：还没填（点下面那行去填）',
          enabled: false,
        },
        { label: '填 Breeze key（打开 config.json）', click: () => openCfgFile() },
        {
          label: mimoKeysReady() ? 'MiMo 的 key：填好了' : 'MiMo 的 key：还没填（点下面那行去填）',
          enabled: false,
        },
        { label: '填 MiMo key（打开 config.json）', click: () => openCfgFile() },
        { type: 'separator' },
        { label: '↻ 重新读取 config.json（手改完点这个）', click: () => reloadCfgFromDisk() },
      ],
    },
    {
      label: '音色',
      enabled: cfg.voice !== false,
      submenu: (() => {
        const cur = cfg.voiceName || voice.defaultVoiceOf(cfg.voiceProvider);
        const items = voice.voicesOf(cfg.voiceProvider).map((v) => ({
          label: v.label,
          type: 'radio',
          checked: cur === v.name,
          click: () => setVoiceName(v.name),
        }));
        /* 复刻出来的音色（S_xxx / custom_zh_xxx）不在内置表里。不把它显出来，
           换完声音回菜单一看五项全没勾，会以为没生效。 */
        if (cur && !items.some((x) => x.checked)) {
          items.unshift({ label: '自定义：' + cur, type: 'radio', checked: true, click: () => {} });
        }
        return items;
      })(),
    },
    {
      label: '语速',
      enabled: cfg.voice !== false,
      submenu: [
        { label: '慢一点', type: 'radio', checked: cfg.voiceRate === '-15%', click: () => setVoiceRate('-15%') },
        { label: '正常', type: 'radio', checked: !cfg.voiceRate || cfg.voiceRate === '0%', click: () => setVoiceRate('0%') },
        { label: '快一点', type: 'radio', checked: cfg.voiceRate === '+25%', click: () => setVoiceRate('+25%') },
      ],
    },
    { label: '试听一句', enabled: cfg.voice !== false, click: () => voiceSay('老大，我是小鲸鱼，这样说话你听着还习惯吗？') },
  ];
}

function setVoiceOn(on) {
  cfg.voice = !!on;
  saveCfg({ voice: cfg.voice });
  refreshTray();
  if (cfg.voice) voiceSay('好，我开口说话啦。');
  else voiceSilence();
}

function setVoiceName(name) {
  if (!voice.voicesOf(cfg.voiceProvider).some((v) => v.name === name)) return;
  cfg.voiceName = name;
  saveCfg({ voiceName: name });
  refreshTray();
  voiceSay('换成这个声音了，你听听。');
}

function setVoiceRate(r) {
  cfg.voiceRate = r;
  saveCfg({ voiceRate: r });
  refreshTray();
  voiceSay('这个语速呢？');
}

/* 换声音来源。voiceName 是**跟着来源走**的：Edge 的 zh-CN-XiaoxiaoNeural 拿去火山问
   会直接被判参数错，所以切来源时如果当前音色不属于新来源，就顺手换成它的默认音色。
   点了「火山」但 key 还没填，只把档位记下来，并明说还差什么 —— 不假装能出声。 */
function setVoiceProvider(p) {
  const next = voice.normProvider(p);
  if (next === voice.normProvider(cfg.voiceProvider)) { refreshTray(); return; }
  if (!voice.belongsTo(cfg.voiceName, next)) cfg.voiceName = voice.defaultVoiceOf(next);
  cfg.voiceProvider = next;
  saveCfg({ voiceProvider: next, voiceName: cfg.voiceName });
  refreshTray();

  if (next === 'volcano' && !volcanoKeysReady()) {
    saySend('say:state', { note: '火山还差 appid / token' });
    voiceSay('火山的钥匙还没给我，右键，声音来源里点那个「填火山 key」。');
    return;
  }
  if (next === 'breeze' && !breezeKeysReady()) {
    saySend('say:state', { note: 'Breeze 还差 API key' });
    voiceSay('大肥鱼要用 Breeze 的钥匙才叫得动，右键，声音来源里点那个「填 Breeze key」。');
    return;
  }
  if (next === 'mimo' && !mimoKeysReady()) {
    saySend('say:state', { note: 'MiMo 还差 API key' });
    voiceSay('小米 MiMo 要我拿着 API key 才叫得动，右键，声音来源里点那个「填 MiMo key」。');
    return;
  }
  voiceSilence();
  voiceSay(next === 'volcano' ? '换成火山的声音了，你听听。'
    : next === 'breeze' ? '换成大肥鱼的声音了，你听听。'
    : next === 'mimo' ? '换成小米 MiMo 的声音了，你听听。'
    : '换回 Edge 的声音了。');
}

function volcanoKeysReady() {
  return voice.hasVolcanoKey({ apiKey: cfg.volcanoApiKey, appid: cfg.volcanoAppId, token: cfg.volcanoToken });
}

function breezeKeysReady() {
  return voice.hasBreezeKey({ apiKey: cfg.breezeApiKey });
}

function mimoKeysReady() {
  return voice.hasMimoKey({ apiKey: cfg.mimoApiKey });
}

/* 让老大自己去 config.json 里贴 key：比在聊天里把 token 打给我更省事，
   也省得 token 留在聊天记录里。 */
function openCfgFile() {
  try { shell.openPath(cfgPath()); } catch (e) { /* 打不开就算了 */ }
}

/* 手改完 config.json，点一下这个就生效，不用退出重开。
   改完直接退出也行 —— saveCfg 那边不会再拿内存里的空值把文件里的写回去。
   合成时是一次一读 cfg（见 speak 那段的 provider / apiKey），所以灌回 cfg 就够了。 */
function reloadCfgFromDisk() {
  try {
    const disk = JSON.parse(fs.readFileSync(cfgPath(), 'utf8')) || {};
    cfg = Object.assign({}, DEFAULT_CFG, disk);
    refreshTray();
    voiceSay('配置重新读过了，现在用的是 ' + voice.normProvider(cfg.voiceProvider) + '。');
  } catch (e) {
    voiceSay('config.json 读不动，八成是逗号或引号写错了。我先用着原来的设置。');
  }
}

/* ------------------------------------------------------------------ 人格 */
/* 切换后第一轮要额外叮嘱一句：history 里还留着旧人格说的话，
   不点明的话模型会顺着旧语气往下接，切换看起来像「没生效」。 */
let personaSwitched = false;

function pickPersona(id) {
  const r = dsai.setPersona(id);
  if (!r.ok) return false;
  personaSwitched = true;
  voiceSay('好，人格换成' + r.label + '了。');
  refreshTray();
  return true;
}

function personaMenuItem() {
  const cur = dsai.personaId();
  const items = dsai.personaList().map((p, i) => ({
    label: p.label + (i === 0 ? '（默认）' : ''),
    type: 'radio',
    checked: cur === p.id,
    click: () => pickPersona(p.id),
  }));
  if (cur === 'custom') {
    items.push({ type: 'separator' });
    items.push({ label: '自定义（chat.json 里写的那段）', type: 'radio', checked: true, enabled: false });
  }
  return { label: '人格', submenu: items };
}

function menuTemplate() {
  /* 右键只留「常用开关 + 叫她的入口」。
     表情 / 视图 / 按键表 / 面板 / 素材文件夹 / 关于 都是一次性动作，
     从托盘或热键进（老大明确说这些不要出现在右键列表里）。
     注意：删的是**入口**，不是能力 —— 她照旧自己挑表情动作，托盘里这些也都在。 */
  return [
    { label: '和她说句话…  Ctrl+Alt+K', click: sayOpen },
    { label: 'DeepSeek key…', click: openKey },
    { type: 'separator' },
    { label: '鼠标穿透（锁定）', type: 'checkbox', checked: !!cfg.clickThrough, click: (mi) => setClickThrough(mi.checked) },
    { label: '始终置顶', type: 'checkbox', checked: !!cfg.alwaysOnTop, click: (mi) => setPin(mi.checked) },
    ...voiceMenuItems(),
    personaMenuItem(),
    {
      label: '大小',
      submenu: [380, 520, 720, 900].map((w) => ({
        label: w + ' px' + (w === 520 ? '（默认）' : ''),
        click: () => setWidth(w),
      })),
    },
    { type: 'separator' },
    workspaceMenuItem(),
    approveMenuItem(),
    { label: '退出', click: doQuit },
  ];
}

function showContextMenu(x, y) {
  if (!win) return;
  touchActivity();
  Menu.buildFromTemplate(menuTemplate()).popup({
    window: win,
    x: Number.isFinite(x) ? x : 24,
    y: Number.isFinite(y) ? y : 24,
  });
}

function refreshTray() {
  if (!tray) return;
  const shown = win && win.isVisible();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: shown ? '隐藏鲸鱼娘' : '显示鲸鱼娘', click: toggleShow },
    { type: 'separator' },
    { label: '和她说句话…  Ctrl+Alt+K', click: sayOpen },
    { label: 'DeepSeek key…', click: openKey },
    { label: '设置 · 对话历史…', click: openChat },
    { label: '清空表情', click: () => sendCmd('clear') },
    { label: '复位视图', click: () => sendCmd('reset') },
    { label: '按键表', click: () => { showWin(); sendCmd('help'); } },
    { label: '显示 / 隐藏面板', click: () => { showWin(); sendCmd('panel'); } },
    { type: 'separator' },
    { label: '鼠标穿透（锁定）', type: 'checkbox', checked: !!cfg.clickThrough, click: (mi) => setClickThrough(mi.checked) },
    { label: '始终置顶', type: 'checkbox', checked: !!cfg.alwaysOnTop, click: (mi) => setPin(mi.checked) },
    ...voiceMenuItems(),
    personaMenuItem(),
    { label: '大小', submenu: [380, 520, 720, 900].map((w) => ({ label: w + ' px', click: () => setWidth(w) })) },
    { type: 'separator' },
    workspaceMenuItem(),
    approveMenuItem(),
    { label: '打开素材文件夹', click: () => shell.openPath(WEB_ROOT) },
    { label: '关于 / 许可', click: aboutDialog },
    { type: 'separator' },
    { label: '退出', click: doQuit },
  ]));
}

function buildTray() {
  const iconPath = path.join(WEB_ROOT, 'model', 'icon.png');
  let img = nativeImage.createFromPath(iconPath);
  if (!img.isEmpty()) img = img.resize({ width: 16, height: 16, quality: 'best' });
  try {
    tray = new Tray(img);
  } catch (e) {
    console.error('托盘图标创建失败：', e.message);
    return;
  }
  tray.setToolTip('DS鲸鱼娘 · 鼠控版（桌面）');
  tray.on('click', toggleShow);
  refreshTray();
}

function aboutDialog() {
  dialog.showMessageBox({
    type: 'info',
    title: '关于',
    message: 'DS鲸鱼娘 · 鼠控版（桌面版）',
    detail: [
      '模型：CC BY-NC-SA 4.0',
      '模型作者：B站 @氵六青（UID 11272072）',
      '形象版权：@上善无形 & @ZipZipPin',
      '交流群：645169617',
      '',
      '允许：直播 / 录播 / 二次创作 / 自印物料',
      '禁止：盗用、出售模型或形象',
      '',
      '外壳：Electron + 本地 127.0.0.1 静态服务，渲染层与网页版共用',
    ].join('\n'),
    buttons: ['知道了'],
    noLink: true,
  });
}

function doQuit() {
  stopDragTimer();
  if (win && !win.isDestroyed()) saveCfg({ bounds: win.getBounds() });
  if (chatWin && !chatWin.isDestroyed()) { try { chatWin.destroy(); } catch (e) {} chatWin = null; }
  if (bubbleWin && !bubbleWin.isDestroyed()) { try { bubbleWin.destroy(); } catch (e) {} bubbleWin = null; }
  if (sayWin && !sayWin.isDestroyed()) { try { sayWin.destroy(); } catch (e) {} sayWin = null; }
  if (keyWin && !keyWin.isDestroyed()) { try { keyWin.destroy(); } catch (e) {} keyWin = null; }
  try { globalShortcut.unregisterAll(); } catch (e) {}
  if (tray) { try { tray.destroy(); } catch (e) {} tray = null; }
  if (server) { try { server.close(); } catch (e) {} server = null; }
  /* 关之前把记忆收尾：压一次 + 落盘。
   * ⚠️ app.exit() 是**硬退**，不走 before-quit / will-quit —— 所以这件事
   *    只能在这里做，挂事件钩子是挂不住的（这个坑踩过一次了）。
   *    最多等 MEMORY_QUIT_WAIT 毫秒：记忆重要，但"点了退出关不掉"更难受。 */
  const bye = () => app.exit(0);
  if (!mem || !mem.dirty) { bye(); return; }
  let gone = false;
  const guard = setTimeout(() => {
    if (gone) return; gone = true;
    console.log('[memory] 等太久，先退（原文已尽量写过，没写上的下次就没了）');
    bye();
  }, MEMORY_QUIT_WAIT);
  mem.flush(memoryAsk, { timeout: 2500 })
    .then((r) => {
      const how = r.via === 'model' ? '模型摘要' : (r.via === 'local' ? '本地兜底' : '没压（只剩最近两轮，留原文更好接话）');
      console.log('[memory] 退出前存好：' + how + '，文件 ' + (r.bytes || 0) + 'B → ' + mem.file);
    })
    .catch((e) => console.log('[memory] 退出时存记忆失败（认了）：' + String((e && e.message) || e)))
    .finally(() => {
      if (gone) return;
      gone = true;
      clearTimeout(guard);
      bye();
    });
}

/* ------------------------------------------------------------------ IPC */
ipcMain.handle('desktop:init', () => ({ desktop: true, cfg: { ...cfg }, port, webRoot: WEB_ROOT }));

/* 拖动窗口 -------------------------------------------------------------
 * 别用渲染层的 pointer 屏幕坐标：实测这台机器上 e.screenX / e.screenY 恒为 0，
 * 页面算出来的位移永远是 0，表现就是「按住鼠标完全拖不动」。
 * 改成主进程自己算：按下时记下窗口位置和全局鼠标起点，之后每 8ms 取一次
 * screen.getCursorScreenPoint() 做差再 setPosition。窗口跟着鼠标走、鼠标相对
 * 窗口是静止的，所以页面里的 clientX 同样不可用 —— 位移只在这里算。 */
let dragTimer = null;
let dragMoved = false;
let dragOrigin = null;
let dragLast = null;   // 上一次真正下发的位置（[x, y]），用来吃掉重复的 setPosition

// --diag 自检时用可控坐标替代真实光标，其余情况读系统光标
const readCursor = () => global.__diagCursor || screen.getCursorScreenPoint();

function stopDragTimer() {
  if (dragTimer) { clearInterval(dragTimer); dragTimer = null; }
}

ipcMain.handle('desktop:drag-start', () => {
  if (!win || win.isDestroyed()) return null;
  touchActivity();
  stopDragTimer();
  dragBase = win.getPosition();
  dragOrigin = { x: 0, y: 0 };

  // 气泡要是正挂着，记下它相对主窗的偏移，之后每帧照抄 —— 拖起来不会掉队
  bubbleOff = null;
  if (bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
    const bb = bubbleWin.getBounds();
    bubbleOff = { x: bb.x - dragBase[0], y: bb.y - dragBase[1] };
  }
  sayOff = null;
  if (sayWin && !sayWin.isDestroyed() && sayWin.isVisible()) {
    const sb = sayWin.getBounds();
    sayOff = { x: sb.x - dragBase[0], y: sb.y - dragBase[1] };
  }
  const cur = readCursor();
  dragOrigin = { x: cur.x, y: cur.y };
  dragMoved = false;
  dragLast = null;

  dragTimer = setInterval(() => {
    if (!dragBase || !win || win.isDestroyed()) { stopDragTimer(); return; }
    const p = readCursor();
    const dx = p.x - dragOrigin.x;
    const dy = p.y - dragOrigin.y;
    if (!dragMoved && Math.hypot(dx, dy) > 3) dragMoved = true;
    const px = Math.round(dragBase[0] + dx), py = Math.round(dragBase[1] + dy);
    /* 位置没变就别碰窗口。
     * 透明窗口每 SetWindowPos 一次，DWM 都要把整窗重新合成一遍；8ms 的采样
     * 即使鼠标一动不动也照发 125 次/秒。本机看不出来，但换成核显 / 高刷屏 /
     * 非 100% 缩放的机器，就会变成肉眼可见的频闪（换台机器就露馅）。
     * 采样率留着（跟手不变），只有真位移才移动窗口。 */
    if (dragLast && dragLast[0] === px && dragLast[1] === py) return;
    dragLast = [px, py];
    win.setPosition(px, py);
    if (bubbleOff && bubbleWin && !bubbleWin.isDestroyed()) {
      bubbleWin.setPosition(px + bubbleOff.x, py + bubbleOff.y);
    }
    if (sayOff && sayWin && !sayWin.isDestroyed()) {
      sayWin.setPosition(px + sayOff.x, py + sayOff.y);
    }
  }, 8);

  return dragBase;
});

// 页面只负责通知「手在动」，位移一律由上面的轮询算
ipcMain.on('desktop:drag-move', () => {});

ipcMain.handle('desktop:drag-end', () => {
  touchActivity();
  stopDragTimer();
  const moved = dragMoved;
  dragBase = null;
  dragOrigin = null;
  dragMoved = false;
  dragLast = null;
  bubbleOff = null;
  sayOff = null;
  if (win && !win.isDestroyed()) saveCfg({ bounds: win.getBounds() });
  setTimeout(repositionBubble, 240);        // 掩膜刷新后头顶可能有细微变化，轻贴一下
  setTimeout(repositionSay, 240);
  return { moved };
});

/* 透明度掩膜 -----------------------------------------------------------
 * 页面要判断「这一点是不是点在角色身上」，得有一张 alpha 图。
 * 原本让 pixi 自己 extract(model)，实测不可用：它按 localBounds 抠出整张
 * 4068x4068 画布，缩到 200 宽后只有左上角 20x18 有像素（Live2D 走自定义
 * WebGL 渲染，extract 抓不全），判定结果就是「全身都不在角色上」。
 * 改成主进程直接截窗口：截图的 alpha 就是真相，坐标系与 client 天然 1:1。 */
ipcMain.handle('desktop:alpha-mask', async () => {
  if (!win || win.isDestroyed()) return null;
  try {
    const img = await win.capturePage();
    if (img.isEmpty()) return null;
    const small = img.resize({ width: 160, quality: 'good' });
    const sz = small.getSize();
    const bmp = small.toBitmap();                 // BGRA
    const alphas = Buffer.alloc(sz.width * sz.height);
    for (let i = 0, j = 3; i < alphas.length; i++, j += 4) alphas[i] = bmp[j];
    return { w: sz.width, h: sz.height, data: alphas.toString('base64') };
  } catch (e) {
    return null;
  }
});

ipcMain.on('desktop:set-ignore', (_e, v) => {
  if (!win || win.isDestroyed()) return;
  if (cfg.clickThrough) { win.setIgnoreMouseEvents(true, { forward: true }); return; }
  win.setIgnoreMouseEvents(!!v, { forward: true });
});

ipcMain.on('desktop:zoom', (_e, f) => {
  const factor = Number(f);
  if (Number.isFinite(factor) && factor > 0) scaleBy(factor);
});

ipcMain.on('desktop:menu', (_e, x, y) => showContextMenu(x, y));

ipcMain.on('desktop:menu-data', (_e, data) => {
  if (!data) return;
  menuData = {
    motions: Array.isArray(data.motions) ? data.motions : [],
    expressions: Array.isArray(data.expressions) ? data.expressions : [],
    categories: Array.isArray(data.categories) ? data.categories : [],
  };
  /* 清单到手就注入给模型：她下一句话就能自己挑东西了。
     网页还没上报之前（冷启动那一下）systemPrompt 退回内置的 12 个情绪，不会报错。 */
  const cat = catalog.build(menuData);
  dsai.setCatalog(cat);
  menuCatalog = cat;                       // 闲置挑件也从这份清单里挑
  console.log('[dsai] 能力清单就绪：' + cat.count + ' 项（' + cat.categories.join(' / ') + '）');
});

ipcMain.on('desktop:save-config', (_e, patch) => { if (patch) saveCfg(patch); });
ipcMain.on('desktop:quit', doQuit);

/* --------------------------------------------------- 对话 IPC（一期） */
ipcMain.handle('chat:state', () => dsai.state());
ipcMain.handle('chat:set-key', (_e, k) => dsai.saveApiKey(k));

/* ---- 「DeepSeek key」小窗 ----
 * 往渲染层只回脱敏结果：明文 key 没有理由再跑一圈回到页面上。 */
function keyStateNow() {
  const k = dsai.getApiKey();
  const st = dsai.state();
  const raw = String(k.key || '');
  const masked = raw
    ? (raw.length <= 14 ? '已保存（' + raw.length + ' 位）' : raw.slice(0, 6) + '…' + raw.slice(-4))
    : '';
  return {
    hasKey: !!raw,
    keySource: k.source,          // env / file / none / broken
    masked: masked,
    storage: st.storage,          // dpapi / plain / none
    dataDir: st.dataDir,
    model: st.model,
  };
}
ipcMain.handle('key:state', () => keyStateNow());
ipcMain.handle('key:save', (_e, v) => {
  const r = dsai.saveApiKey(v);   // 空串 = 删掉本机保存的那份
  return { ok: !!(r && r.ok), storage: r && r.storage, state: keyStateNow() };
});
ipcMain.on('key:close', () => { if (keyWin && !keyWin.isDestroyed()) keyWin.hide(); });
ipcMain.handle('chat:set-model', (_e, m) => dsai.setModel(m));
ipcMain.handle('chat:send', (_e, text) => {
  /* 对话窗里打「给」也算回答 —— 老大可能正开着这个窗看历史。
     判不出/不涉及审批时照常走 doChatSend（她忙的话会带回 reason:'busy'）。 */
  const ask = tryAnswerApprove(String(text == null ? '' : text));
  if (ask) return Promise.resolve(ask);
  return doChatSend(text);
});
ipcMain.handle('chat:clear', () => { chatReset(); return true; });
/* 点停要**两处都掐**：dsai.abort() 掐断正在飞的请求，
   chatAbort 掐断工具循环 —— 少了后者，她停完还会继续跑下一条命令。 */
ipcMain.on('chat:abort', () => {
  /* 正在等她点头时按了停：这一问按「不给」结掉，不然那一轮会永远挂在 await 上 */
  settleApprove(false, '停下了');
  if (chatAbort) { try { chatAbort.abort(); } catch (e) { /* 已经结束 */ } }
  dsai.abort();
});
ipcMain.on('chat:close', () => { if (chatWin && !chatWin.isDestroyed()) chatWin.hide(); });

/* 气泡内容高度变了（流式一段段往外吐，高度一直在长）。
 * 窗口高度跟着变、底边不动 —— 因为 bubblePlace 是「拿高度往上顶」算的 y。 */
ipcMain.on('bubble:resize', (_e, h) => {
  if (!bubbleWin || bubbleWin.isDestroyed()) return;
  const a = screen.getPrimaryDisplay().workArea;
  const hh = clamp(Math.round(Number(h) || 0), BUBBLE_MIN_H, Math.round(a.height * 0.6));
  if (Math.abs(bubbleWin.getBounds().height - hh) < 2) return;
  bubbleWin.setBounds(bubblePlace(hh));
});

/* 字打完了（注意不是「网络那头说完了」）：现在才开始算停留多久后收摊。
   页面的打印机还在慢慢吐字时，气泡就不能提前消失。 */
/* 播报的两声：页面说了算（见 bubbleFadeTry / voiceStarted / voiceEnded） */
ipcMain.on('voice:started', () => { voiceStarted(); });
ipcMain.on('voice:ended', () => { voiceEnded(); });

ipcMain.on('bubble:eos', (_e, len) => {
  if (bubbleGuard) { clearTimeout(bubbleGuard); bubbleGuard = null; }
  if (!bubbleWin || bubbleWin.isDestroyed() || !bubbleWin.isVisible()) return;
  const n = Math.max(0, Math.round(Number(len) || 0));
  bubbleHold(BUBBLE_HOLD_MIN + n * BUBBLE_HOLD_PER_CHAR);
});

/* ---------------------------------------------------- 脚边输入条 IPC */
ipcMain.on('desktop:say-open', () => { touchActivity(); sayToggle(); });
ipcMain.on('say:close', () => sayHide());

ipcMain.handle('say:submit', async (_e, text) => {
  const t = String(text || '').trim();
  if (!t) return { ok: false, reason: 'empty' };
  /* 有且只有一件事会插队：她在等老大点头。这句话当审批回答用，不进对话，
     也不收起输入条（他很可能要接着说下一句）。 */
  const ask = tryAnswerApprove(t);
  if (ask) return ask;
  const r = await doChatSend(t);
  if (r && r.ok) { sayHide(); return r; }        // 发出去了就收，回答去头顶气泡
  if (r && r.reason === 'nokey') setTimeout(openKey, 160);    // 没 key：直接把填 key 的卡片翻出来
  return r;
});

/* --------------------------------------------------------------- 启动 */
// 自检模式跳过单实例锁，否则你开着桌面版时就测不了
  const hasLock = (SMOKE || DIAG || PROBE || MOOD_PROBE || IDLE_PROBE || MOTION_PROBE || POSE_PROBE) ? true : app.requestSingleInstanceLock();
if (!hasLock) {
  app.exit(0);
} else {
  app.on('second-instance', () => { showWin(); });

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.ds.whale.desktop');
    loadCfg();

    /* ---- 长期记忆：读回来 ----
     * 存 userData 而不是程序目录：打包成 exe 后程序目录可能不可写（装在 Program Files 里
     * 就是只读），而且升级覆盖安装时不该把记忆一起冲掉。
     * 路径和 config.json 同一个 userData，老大要手动看/删也方便。 */
    mem = agentMemory.createMemory({ dir: path.join(app.getPath('userData'), 'memory') });
    const memIn = mem.load();
    if (memIn.corrupt) console.log('[memory] 上次的记忆文件是坏的（已改名留证 *.bad-*），当新记忆启动 → ' + mem.file);
    else if (memIn.fresh) console.log('[memory] 第一次运行，还没有记忆（聊完第一句就会建）→ ' + mem.file);
    else console.log('[memory] 读回：要点 ' + memIn.points + ' 条 / 原文 ' + memIn.recent + ' 条 → ' + mem.file);
    /* 把上次最后几轮原文还原成对话历史，其余靠 promptBlock 里的要点顶上 */
    history = mem.recentSnapshot();

    /* 兜底：万一哪天多出别的退出路径（系统关机、强制退出、任务管理器之外的正常 quit），
     * 至少把内存里的东西同步写下去。压缩来不及做，但"存大的"也比"什么都没有"强。 */
    app.on('before-quit', () => {
      if (mem && mem.dirty) { try { mem.saveSync(); } catch (e) { /* 要退了，认了 */ } }
    });

    /* 这个值现在**不是边界**，只是"相对路径从哪儿算起"+ run_command 的 cwd。
       默认给整个用户目录（老大把边界放开了：下载 / 文档 / 图片都要能读），
       可以在右键菜单「她干活的地方」里换。
       AppData 那一类是单独挡住的，见 guard.js 的 DENY_UNDER —— 配置和密钥缓存
       都在里面，没必要让她碰。
       cfg.workspace 指了个不存在的目录时 setWorkspace 会退回 null
       （文件类工具直接回「还没选」），不会静悄悄退到某个莫名其妙的目录。 */
    const ws = agentTools.setWorkspace(cfg.workspace || app.getPath('home'));
    console.log('[agent] 工作文件夹：' + (ws || '（没设，文件类工具不可用）'));

    /* 审批档位喂给 guard：它那边管"哪些命令连问都不问、直接拒"，这里管"问不问"。
       两处必须是同一个开关，否则会出现"guard 拒了但界面说已放开"。 */
    agentGuard.setFreeAll(approveIsOpen());
    console.log('[agent] 审批：' + (approveIsOpen()
      ? '完全放开（不问，也不拦）'
      : '正常（改文件 / 删东西 / 跑命令前先问）'));

    /* 截屏 + 看图
     *
     * 抓屏必须在这里做：desktopCapturer / screen 只有主进程能用。
     * 存盘、只留最近 8 张、撞名加序号这些纯文件逻辑在 agent/shot.js。
     *
     * sources 的顺序**不保证**和 getAllDisplays() 一样（多屏 + 缩放时尤其），
     * 所以优先按 display_id 对；对不上才退回同下标。
     *
     * 看图走 agent/vision.js，模型写死 deepseek-flash —— 实测 v4-pro 收到的
     * 是 "Unsupported Image"，问颜色答「无法确定」。老大选了 v4-pro 也得走 flash。 */
    agentTools.setShotBackend(agentShot.createShot({
      dir: path.join(app.getPath('userData'), 'shots'),
      grab: async ({ index, maxWidth }) => {
        const displays = screen.getAllDisplays();
        if (!displays.length) return { ok: false, text: '没认出屏幕。' };
        const i = Math.min(Math.max(Number(index) || 0, 0), displays.length - 1);
        const d = displays[i];
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: {
            width: Math.round(d.size.width * d.scaleFactor),
            height: Math.round(d.size.height * d.scaleFactor),
          },
        });
        if (!sources.length) return { ok: false, text: '没抓到任何屏幕。' };
        const hit = sources.find((x) => String(x.display_id) === String(d.id)) || sources[i] || sources[0];
        let img = hit.thumbnail;
        if (!img || img.isEmpty()) return { ok: false, text: '抓到的那块屏是空的（没拿到像素）。' };
        /* 4K 屏原图直接扔给上游没意义：服务端反正会缩到 ~800x800，
           传 3840 宽只是白占带宽和内存。1600 宽够认字了。 */
        if (maxWidth && img.getSize().width > maxWidth) {
          img = img.resize({ width: maxWidth, quality: 'good' });
        }
        return {
          ok: true,
          png: img.toPNG(),
          width: img.getSize().width,
          height: img.getSize().height,
          name: hit.name || '',
          count: sources.length,
          display: i + 1,
        };
      },
    }));

    agentTools.setVisionBackend(async ({ filePath, question }) => {
      const k = dsai.getApiKey();
      if (!k || !k.key) {
        return {
          ok: false,
          text: k && k.source === 'broken'
            ? '本地存的 key 解不开（换过机器/账户？），重新存一次再看图。'
            : '还没有 API key，看不了图。',
        };
      }
      return agentVision.ask({ filePath, question, key: k.key });
    });

    /* MCP server 起在**别的进程**里，工具描述由它们自己声明。
       不 await：一个配坏的 server 有自己的超时，不该让它拖住整个启动。
       起来之后工具才进表 —— 在那之前模型只是少看见几个工具。 */
    agentMcp.boot({
      reservedNames: agentTools.TOOLS.map((t) => t.name),
      register: agentTools.registerDynamic,
      onLog: (m) => console.log(m),
    }).then((hub) => {
      if (!hub) return;
      /* 退出时把 MCP 子进程收掉。不能只指望"父进程没了、stdin 就 EOF、子进程自己退" ——
         那是子进程自觉，换了实现就不一定。实测 my-websearch 确实会自己退，
         但这里不能把清理寄托在别人的实现上。 */
      app.on('will-quit', () => { hub.closeAll().catch(() => {}); });
      /* 把 web_search 的**地基**换成 MCP 的 search。工具名和 description 一个字都没动，
         模型那边看不出区别，但底下走的是多引擎，而不是抓 bing 的 HTML 结果页。
         找不到 search（server 换了实现、或者根本没连上）就什么都不做，
         内置的 bing/ddg 兜底照旧。 */
      const st = hub.tools.find((t) => t && t.mcp && t.mcp.tool === 'search');
      if (!st) return;
      agentTools.setSearchBackend(async (a) => {
        const r = await st.handler({ query: a.query, limit: a.limit });
        return { ok: !!(r && r.ok), text: String((r && r.text) || '') };
      });
      console.log('[mcp] web_search 已改用 MCP 的 search 作后端');
    }).catch((e) => console.log('[mcp] 启动失败（不影响其它功能）：' + String((e && e.message) || e)));

    if (!fs.existsSync(WEB_ROOT)) {
      dialog.showErrorBox('找不到渲染层', '缺少目录：\n' + WEB_ROOT + '\n\n请保持「鼠控版网页」与本程序在同一个父目录下。');
      app.exit(1);
      return;
    }

    try {
      await startServer();
    } catch (e) {
      dialog.showErrorBox('本地服务启动失败', String(e && e.message ? e.message : e));
      app.exit(1);
      return;
    }

    /* 先把到 Breeze 的连接握上（只握手不合成，不花钱）：第一句话能少等半秒。
       失败无所谓，语音那条路本来就有兜底。 */
    try { voice.warmup(); } catch (e) { /* 热身失败不影响任何事 */ }

    createWindow();
    createBubbleWin();                      // 先建好藏着：第一次说话才不会丢开头几个字
    createSayWin();                         // 输入条也预建：唤出时不卡那一帧
    touchActivity();                        // 开始数「多久没人理」：1 分钟后她自己找事做
    if (!SMOKE && !DIAG && !PROBE && !MOOD_PROBE && !IDLE_PROBE && !MOTION_PROBE && !POSE_PROBE) buildTray();
    if (!SMOKE && !DIAG && !PROBE && !MOOD_PROBE && !MOTION_PROBE && !POSE_PROBE) registerSayHotkey();
    if (SMOKE) runSmoke();
    if (DIAG) runDiag();
    if (PROBE) runBubbleProbe();
    if (MOOD_PROBE) runMoodProbe();
    if (MOTION_PROBE) runMotionProbe();
    if (POSE_PROBE) runPoseProbe();
  }).catch((e) => {
    /* 启动过程抛错时必须退：否则窗口没建起来、进程却还活着，
       还攥着单实例锁 —— 之后每次启动都静默 exit(0)，看起来就是「双击没反应」。
       这坑真踩过：agent/mcp.json 和 agent/mcp/ 目录同名，require 拿到的是配置对象，
       agentMcp.boot 不是函数，于是一个没窗口的僵尸把锁占了 3 分钟。 */
    try { console.error('[fatal] 启动失败：' + ((e && e.stack) || e)); } catch (_) {}
    try { dialog.showErrorBox('启动失败', String((e && e.message) || e)); } catch (_) {}
    app.exit(1);
  });

  app.on('window-all-closed', () => { if (!SMOKE && !DIAG && !PROBE && !MOOD_PROBE && !MOTION_PROBE && !POSE_PROBE) return; app.exit(0); });
}

/* --mood-probe：表情散场专项自检（不联网、不落盘）
 *
 * 验的是「挂上去 → 主进程读得到 → 摘掉 → 主进程读不到」这条闭环。
 * 为什么值得单独一个模式：网页版 __ds.active 是 Map<名字,{w,target}>，不是 Set。
 * 直接 Array.from 拿到的是一堆 [名字, 状态]，于是 indexOf("脸红") 恒等于 -1，
 * 表情挂上去就再也不散（老大线上真撞上了）。这个错不抛异常、不报错，
 * 只能真在页面上跑一遍 —— 所以它得有个能反复跑的入口。 */
async function runMoodProbe() {
  const out = [];
  const ok = (name, cond, detail) => {
    out.push((cond ? 'pass ' : 'FAIL ') + name + (detail ? '   [' + detail + ']' : ''));
    if (!cond) process.exitCode = 1;
  };
  const waitFor = async (js, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const v = await win.webContents.executeJavaScript(js).catch(() => null);
      if (v) return v;
      await sleep(100);
    }
    return null;
  };
  const step = (js) => win.webContents.executeJavaScript(js).catch((e) => ({ err: String(e && e.message) }));
  const toggleWait = (name) => step(
    '(async () => { const w = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };'
    + ' window.__ds.api.toggleExpr(' + JSON.stringify(name) + '); await w(700); return ' + READ_ACTIVE_JS + '; })()'
  );

  ok('网页版 api 就绪', !!(await waitFor('!!(window.__ds && window.__ds.api)', 20000)));

  const on = await toggleWait('脸红');
  ok('挂上「脸红」后读得到它', Array.isArray(on) && on.indexOf('脸红') >= 0, JSON.stringify(on));
  const plan = planMoodActions(on, '脸红', null, []);
  ok('已挂着时不会再 toggle（否则脸会闪）', plan.toOpen === false, JSON.stringify(plan));
  const off = await toggleWait('脸红');
  ok('摘掉后读不到它（散场能生效的关键）', Array.isArray(off) && off.indexOf('脸红') < 0, JSON.stringify(off));
  /* 套装：她为表达情绪配上的行头，必须和表情同一条命 ——
     老大定的语义是「一起亮、几秒后一起散」，不用人收。 */
  await wearOn('心跳', true);
  const wornOn = (await readActive()) || [];
  ok('配饰挂上了', wornOn.indexOf('心跳') >= 0, JSON.stringify(wornOn));
  await sleep(CHAT_MOOD_HOLD + 1200);
  const wornOff = (await readActive()) || [];
  ok('几秒后配饰自己就散了（跟表情一条命）', wornOff.indexOf('心跳') < 0, JSON.stringify(wornOff));

  /* 反面证据：按老写法读，名字是读不出来的 —— 这一步 FAIL 才说明本机复现了老 bug */
  const legacy = await step('Array.from((window.__ds && window.__ds.active) || [])');
  const legacyBad = Array.isArray(legacy) && legacy.indexOf('脸红') < 0;
  out.push((legacyBad ? 'info ' : 'info ') + '老写法 Array.from(active) 读出的名字数 = '
    + (Array.isArray(legacy) ? legacy.filter(function (n) { return typeof n === 'string'; }).length : '?')
    + '（0 就是老 bug：表情永远散不掉）');

  console.log(out.join('\n'));
  console.log('MOOD PROBE ' + (process.exitCode ? 'FAIL' : 'OK'));
  app.exit(process.exitCode || 0);
}

/* --motion-probe：动画时钟专项自检
 *
 * 撞过的问题：库的 autoUpdate 会把自己挂到 Ticker.shared，代码里又手动喂
 * app.ticker —— 一帧更新两遍，模型内部时间跑成两倍。表现是 5 秒的动作
 * 2.6 秒就演完、表情淡入也只有一半时长，像「动作没演完就被掐了」。
 * 这类错不报错、不崩，只靠肉眼看只觉得「有点急」，所以留个能反复跑的入口。
 *
 * 两道关：① 模型时间 / 真实时间必须是 1.00；② 每支动作要按清单时长演完再回 Idle。 */
const MOTION_PROBE_JS = [
  '(async () => {',
  'var ds = window.__ds;',
  'if (!ds || !ds.model) return { err: "no model" };',
  'var mm = ds.model.internalModel.motionManager;',
  'var w = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };',
  'var g = function () { return mm.state.currentGroup === void 0 ? null : mm.state.currentGroup; };',

  /* ① 时钟 */
  'var m = ds.model;',
  'var calls = 0, orig = m.update;',
  'm.update = function (dt) { calls++; return orig.call(this, dt); };',
  'var frames = 0;',
  'var raf = function () { frames++; requestAnimationFrame(raf); };',
  'requestAnimationFrame(raf);',
  'var e0 = m.elapsedTime, t0 = performance.now();',
  'await w(3000);',
  'var clock = { real: (performance.now() - t0) / 1000, model: (m.elapsedTime - e0) / 1000, calls: calls, frames: frames };',
  'm.update = orig;',

  /* ② 动作：真播起来了没有、演了多久、有没有回待机 */
  'var list = (window.DS_DATA.motions || []).filter(function (x) { return x.name !== "Idle"; });',
  'var rows = [];',
  'for (var i = 0; i < list.length; i++) {',
  '  var it = list[i];',
  '  var s0 = performance.now();',
  '  ds.api.playMotion(it.name);',
  '  var seen = false, backAt = -1;',
  '  while (performance.now() - s0 < 15000) {',
  '    await w(100);',
  '    var cur = g();',
  '    if (!seen && cur === it.name) seen = true;',
  '    if (seen && cur === "Idle") { backAt = Math.round(performance.now() - s0); break; }',
  '  }',
  '  rows.push({ name: it.name, dur: it.duration, seen: seen, backAt: backAt, end: g() });',
  '  await w(300);',
  '}',
  'return { clock: clock, rows: rows };',
  '})()',
].join("\n");

async function runMotionProbe() {
  const t0 = Date.now();
  let ready = false;
  while (Date.now() - t0 < 20000) {
    ready = await win.webContents.executeJavaScript("!!(window.__ds && window.__ds.model && window.__ds.api)").catch(() => false);
    if (ready) break;
    await sleep(100);
  }
  if (!ready) { console.log("MOTION PROBE FAIL：网页版没就绪"); app.exit(1); return; }

  const r = await win.webContents.executeJavaScript(MOTION_PROBE_JS).catch((e) => ({ err: String(e && e.message) }));
  if (!r || !r.rows) { console.log("MOTION PROBE FAIL：" + ((r && r.err) || "无返回")); app.exit(1); return; }

  const c = r.clock;
  const ratio = c.model / c.real;
  const clockOk = Math.abs(ratio - 1) <= 0.05;
  console.log("[motion-probe] 时钟：真实 " + c.real.toFixed(2) + "s → 模型内部 " + c.model.toFixed(2)
    + "s，倍率 " + ratio.toFixed(2) + "（每帧更新 " + (c.calls / c.frames).toFixed(2) + " 次）"
    + (clockOk ? "  pass" : "  FAIL"));

  let bad = clockOk ? 0 : 1;
  console.log("[motion-probe] 动作            清单时长 实测时长 偏差    回到待机");
  r.rows.forEach((x) => {
    const dur = x.backAt > 0 ? x.backAt / 1000 : 0;
    const dev = dur ? (dur - x.dur) / x.dur : 0;
    const okRow = x.seen && x.backAt > 0 && Math.abs(dev) <= 0.2;
    if (!okRow) bad++;
    console.log("  " + String(x.name).padEnd(16) + String(x.dur).padEnd(9)
      + (dur ? (dur.toFixed(2) + "s").padEnd(9) : "未演完   ")
      + (dur ? ((dev * 100).toFixed(0) + "%").padEnd(8) : "        ")
      + (x.backAt > 0 ? "是" : "否（停在 " + String(x.end) + "）")
      + (okRow ? "" : "   <<<<"));
  });
  console.log("MOTION PROBE " + (bad ? "FAIL（" + bad + " 项不过）" : "OK"));
  app.exit(bad ? 1 : 0);
}
/* --pose-probe：动作收场后姿势还原专项自检
 *
 * 为什么单独一个模式：动作演完 currentGroup 会回到 Idle，探针看着像「已还原」，
 * 但 motion 只驱动自己那几条曲线 —— 动作多出来的参数（手、道具、鲸鱼）Idle 根本不管，
 * 于是人一直定在动作最后一帧。肉眼就是「这个动作一直在」，代码里一切正常。
 *
 * 判据：Idle 驱动的参数不算数（它在呼吸，本来就一直在变）；
 * 只查「动作驱动、Idle 不驱动」的参数收场后有没有回到开场前的值。 */
const IDLE_DRIVEN_PARAMS = (() => {
  try {
    const p = path.join(WEB_ROOT, 'model', 'motions_play', 'idle.motion3.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.from(new Set((j.Curves || []).map((c) => (c.Target === 'Parameter' ? c.Id : c.Target)).filter(Boolean)));
  } catch (e) { return []; }
})();

const POSE_PROBE_JS = [
  '(async () => {',
  'var ds = window.__ds; if (!ds || !ds.model) return { err: "no model" };',
  'var IDLE = ' + JSON.stringify(IDLE_DRIVEN_PARAMS) + ';',
  'var W = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };',
  'var cm = ds.model.internalModel.coreModel;',
  'var API = { hasIds: !!cm._parameterIds, hasVals: !!cm._parameterValues, hasDefaults: !!cm._parameterDefaultValues, keys: Object.getOwnPropertyNames(cm).filter(function (k) { return k.indexOf("arameter") >= 0; }) };',
  'var mm = ds.model.internalModel.motionManager;',
  'function grp() { return mm.state.currentGroup === void 0 ? null : mm.state.currentGroup; }',
  'function snap() {',
  '  var ids = cm._parameterIds || [], vals = cm._parameterValues || [];',
  '  var o = {};',
  '  for (var i = 0; i < ids.length; i++) { var h = ids[i]; o[(h && h.getString) ? h.getString() : String(h)] = vals[i]; }',
  '  return o;',
  '}',
  'var list = (window.DS_DATA.motions || []).filter(function (x) { return x.name !== "Idle" && (x.duration || 0) > 0; });',
  'var rows = [];',
  'for (var i = 0; i < list.length; i++) {',
  '  var it = list[i];',
  '  mm.stopAllMotions();',
  '  ds.api.playMotion("Idle");',
  '  await W(2200);',
  '  var base = snap();',
  '  var s0 = performance.now();',
  '  ds.api.playMotion(it.name);',
  '  var seen = false;',
  '  while (performance.now() - s0 < 15000) { await W(100); var g = grp(); if (!seen && g === it.name) seen = true; if (seen && g === "Idle") break; }',
  '  await W(1600);',
  '  var after = snap();',
  '  var left = [];',
  '  Object.keys(after).forEach(function (k) {',
  '    if (IDLE.indexOf(k) >= 0) return;',
  '    var d = after[k] - base[k];',
  '    if (Math.abs(d) > 0.05) left.push({ id: k, from: +base[k].toFixed(3), to: +after[k].toFixed(3) });',
  '  });',
  '  rows.push({ name: it.name, seen: seen, end: grp(), left: left });',
  '}',
  'return { rows: rows, idleParams: IDLE.length, total: Object.keys(snap()).length, api: API };',
  '})()',
].join("\n");

async function runPoseProbe() {
  const t0 = Date.now();
  let ready = false;
  while (Date.now() - t0 < 20000) {
    ready = await win.webContents.executeJavaScript("!!(window.__ds && window.__ds.model && window.__ds.api)").catch(() => false);
    if (ready) break;
    await sleep(100);
  }
  if (!ready) { console.log('POSE PROBE FAIL：网页版没就绪'); app.exit(1); return; }

  const r = await win.webContents.executeJavaScript(POSE_PROBE_JS).catch((e) => ({ err: String(e && e.message) }));
  if (!r || !r.rows) { console.log('POSE PROBE FAIL：' + ((r && r.err) || '无返回')); app.exit(1); return; }

  console.log('[pose-probe] 参数共 ' + r.total + ' 个，其中 Idle 自己驱动 ' + r.idleParams + ' 个（这部分不判）');
  console.log('[pose-probe] coreModel 内部字段：ids=' + r.api.hasIds + ' vals=' + r.api.hasVals + ' defaults=' + r.api.hasDefaults + '  ' + r.api.keys.join(' '));
  let bad = 0;
  r.rows.forEach((x) => {
    const ok = x.seen && x.end === 'Idle' && !x.left.length;
    if (!ok) bad++;
    console.log('  ' + String(x.name).padEnd(14) + (x.seen ? '演过' : '没演起来')
      + '  收场后 ' + String(x.end).padEnd(6)
      + (x.left.length ? '⚠ 没还原 ' + x.left.length + ' 个参数' : '已还原')
      + (ok ? '' : '   <<<<'));
    x.left.slice(0, 8).forEach((p) => {
      console.log('      ' + p.id.padEnd(24) + p.from + ' → ' + p.to);
    });
    if (x.left.length > 8) console.log('      …… 还有 ' + (x.left.length - 8) + ' 个');
  });
  console.log('POSE PROBE ' + (bad ? 'FAIL（' + bad + ' 支没还原）' : 'OK'));
  app.exit(bad ? 1 : 0);
}
/* ----------------------------------------------------------- 自检模式 */
async function runSmoke() {
  win.webContents.on('console-message', (_e, level, msg) => {
    console.log('[page:' + level + '] ' + msg);
  });

  const probe = `(() => {
    const d = window.__ds;
    const D = window.DS_DATA || {};
    if (!d || !d.model) return { ok: false, stage: 'model' };
    if (!d.api) return { ok: false, stage: 'api' };
    const mm = d.model.internalModel.motionManager;
    return {
      ok: true,
      expressions: (D.expressions || []).length,
      motions: (D.motions || []).length,
      hotkeys: (D.hotkeys || []).length,
      groups: Object.keys((mm && mm.definitions) || {}).length,
      layer: !!window.__dsDesktopLoaded,
      desktopBridge: !!window.dsDesktop,
    };
  })()`;

  for (let i = 0; i < 60; i++) {
    await sleep(500);
    let r;
    try { r = await win.webContents.executeJavaScript(probe); }
    catch (e) { r = { ok: false, stage: 'exec', err: String(e && e.message) }; }
    if (r && r.ok) {
      // 再等一秒，确认桌面层已挂上
      await sleep(1200);
      let l2 = null;
      try { l2 = await win.webContents.executeJavaScript('({layer: !!window.__dsDesktopLoaded, mask: !!(window.__dsDesktopDebug && window.__dsDesktopDebug())})'); } catch (e) {}
      console.log('SMOKE OK ' + JSON.stringify(r) + ' ' + JSON.stringify(l2));

      // —— IPC 自检：拖动窗口 / 缩放窗口 / 菜单数据是否真的过桥 ——
      const b0 = win.getBounds();
      const cur0 = screen.getCursorScreenPoint();
      global.__diagCursor = { x: cur0.x, y: cur0.y };     // 自检用可控光标
      await win.webContents.executeJavaScript('window.dsDesktop.dragStart()');
      for (const [dx, dy] of [[12, 8], [24, 16], [40, 30]]) {
        global.__diagCursor = { x: cur0.x + dx, y: cur0.y + dy };
        await sleep(40);
      }
      const b1 = win.getBounds();
      await win.webContents.executeJavaScript('window.dsDesktop.dragEnd()');
      global.__diagCursor = null;
      await win.webContents.executeJavaScript('window.dsDesktop.zoom(1.3)');
      await sleep(450);
      const b2 = win.getBounds();
      console.log('IPC drag: ' + JSON.stringify(b0) + ' -> ' + JSON.stringify(b1));
      console.log('IPC zoom: ' + JSON.stringify(b1) + ' -> ' + JSON.stringify(b2));
      console.log('MENUDATA: motions=' + menuData.motions.length + ' expressions=' + menuData.expressions.length + ' categories=' + menuData.categories.length);
      /* —— 菜单自检：只构建、不 popup，屏幕上不会闪 —— */
      try {
        const tmpl = menuTemplate();
        const ap = tmpl.find((i) => /^审批/.test(i.label || ''));
        const ws = tmpl.find((i) => /^她干活的地方/.test(i.label || ''));
        const vp = tmpl.find((i) => i.label === '声音来源');
        const vc = tmpl.find((i) => i.label === '音色');
        const vpRadios = vp ? vp.submenu.filter((x) => x.type === 'radio') : [];
        const radios = ap ? ap.submenu.filter((x) => x.type === 'radio') : [];
        const pe = tmpl.find((i) => i.label === '人格');
        const peRadios = pe ? pe.submenu.filter((x) => x.type === 'radio') : [];
        console.log('MENUCHECK ' + JSON.stringify({
          items: tmpl.length,
          approve: ap ? ap.label : null,
          persona: peRadios.map((x) => x.label),
          personaChecked: peRadios.filter((x) => x.checked).map((x) => x.label),
          noActionExpr: !tmpl.find((i) => i.label === '动作' || i.label === '表情'),
          stillThere: ['动作', '表情', '清空表情', '复位视图', '按键表', '显示 / 隐藏面板', '打开素材文件夹', '关于 / 许可', '设置 · 对话历史…']
            .filter((l) => tmpl.find((i) => i.label === l)),
          labels: tmpl.filter((i) => i.type !== 'separator').map((i) => i.label),
          keyItem: !!(tmpl.find((i) => /DeepSeek key/.test(i.label || ''))),
          clearLabel: (tmpl.find((i) => /清空表情/.test(i.label || '')) || {}).label,
          resetView: !!tmpl.find((i) => i.label === '复位视图'),
          radios: radios.map((x) => x.label),
          checked: radios.filter((x) => x.checked).map((x) => x.label),
          workspace: ws ? ws.label : null,
          workspacePick: !!(ws && ws.submenu.find((x) => /换一个文件夹/.test(x.label || ''))),
          voiceFrom: vpRadios.map((x) => x.label),
          voiceFromChecked: vpRadios.filter((x) => x.checked).map((x) => x.label),
          voiceNames: vc ? vc.submenu.map((x) => x.label) : null,
        }));
      } catch (e) {
        console.log('MENUCHECK FAIL ' + ((e && e.message) || e));
      }

      /* —— 审批切档自检：真调一次 setApproveMode。
        老大点菜单弹的那个红框（ReferenceError: sayNote is not defined）就是它同步抛出来的，
         静态读源码查不出这种事，只有真跑一遍才知道。跑完还原成原来那档。 —— */
      try {
        const before = cfg.approveMode;
        const voiceBefore = cfg.voice;
        cfg.voice = false;                        // 别在自检里出声
        const seq = [];
        setApproveMode('open');
        seq.push('open → ' + cfg.approveMode + ' / guard ' + agentGuard.isFreeAll());
        setApproveMode('normal');
        seq.push('normal → ' + cfg.approveMode + ' / guard ' + agentGuard.isFreeAll());
        setApproveMode(before);                   // 还原
        seq.push('还原 → ' + cfg.approveMode + ' / guard ' + agentGuard.isFreeAll());
        cfg.voice = voiceBefore;
        const good = cfg.approveMode === before && agentGuard.isFreeAll() === (before === 'open');
        console.log('MODECHECK ' + (good ? 'OK' : 'FAIL') + ' ' + JSON.stringify({ before, seq }));
      } catch (e) {
        console.log('MODECHECK FAIL ' + ((e && e.stack) || e));
      }
      /* —— 声音来源自检：真调一次 setVoiceProvider。
         钉两件事：切到火山时音色必须自动换成火山的（揣着 Edge 的 zh-CN-XiaoxiaoNeural
         去问火山是直接 400），切回来又换回晓晓；还有没填 key 时不能谎报「能用」。 —— */
      try {
        const vBefore = cfg.voice;
        const pBefore = cfg.voiceProvider;
        const nBefore = cfg.voiceName;
        const kBefore = [cfg.volcanoAppId, cfg.volcanoToken, cfg.volcanoApiKey, cfg.breezeApiKey, cfg.mimoApiKey];
        cfg.voice = false;                        // 别在自检里出声
        /* 各家凭据都摘掉再问 —— 自检要验的是"没 key 时不会谎报能用"，
           不能因为这台机器填了 key 就整条挂掉 */
        cfg.volcanoAppId = '';
        cfg.volcanoToken = '';
        cfg.volcanoApiKey = '';
        cfg.breezeApiKey = '';
        cfg.mimoApiKey = '';
        const seq = [];
        setVoiceProvider('volcano');
        seq.push('火山 → ' + cfg.voiceProvider + ' / ' + cfg.voiceName + ' / key ' + volcanoKeysReady());
        setVoiceProvider('breeze');
        seq.push('breeze → ' + cfg.voiceProvider + ' / ' + cfg.voiceName + ' / key ' + breezeKeysReady());
        setVoiceProvider('mimo');
        seq.push('mimo → ' + cfg.voiceProvider + ' / ' + cfg.voiceName + ' / key ' + mimoKeysReady());
        setVoiceProvider('edge');
        seq.push('edge → ' + cfg.voiceProvider + ' / ' + cfg.voiceName);
        cfg.volcanoAppId = kBefore[0];
        cfg.volcanoToken = kBefore[1];
        cfg.volcanoApiKey = kBefore[2];
        cfg.breezeApiKey = kBefore[3];
        cfg.mimoApiKey = kBefore[4];
        cfg.voiceProvider = pBefore;
        cfg.voiceName = nBefore;
        cfg.voice = vBefore;
        const toVolcanoOk = seq[0].indexOf('volcano') > 0 && seq[0].indexOf('vv_uranus') > 0 && seq[0].indexOf('key false') > 0;
        const backOk = cfg.voiceProvider === pBefore && cfg.voiceName === nBefore;
        console.log('VOICECHECK ' + (toVolcanoOk && backOk ? 'OK' : 'FAIL')
          + ' ' + JSON.stringify({ before: pBefore + ' / ' + nBefore, keyNow: volcanoKeysReady(), seq }));
      } catch (e) {
        console.log('VOICECHECK FAIL ' + ((e && e.stack) || e));
      }
      console.log('SERVED: port=' + port + ' url=' + win.webContents.getURL());

      // —— 透明自检：截一张窗口图，看有多少像素是真正透明的 ——
      try {
        const shot = await win.capturePage();
        const sz = shot.getSize();
        const bmp = shot.toBitmap();
        let clear = 0;
        const totalPx = bmp.length / 4;
        for (let i = 3; i < bmp.length; i += 4) if (bmp[i] === 0) clear++;
        const cs = await win.webContents.executeJavaScript('({bg: getComputedStyle(document.body).backgroundColor, handle: getComputedStyle(document.getElementById("handle")).display})');
        console.log('CAPTURE ' + sz.width + 'x' + sz.height + ' fully-transparent=' + (100 * clear / totalPx).toFixed(1) + '% cornerAlpha=' + bmp[3] + ' bodyBg=' + JSON.stringify(cs));
      } catch (e) {
        console.log('CAPTURE FAIL ' + e.message);
      }
      console.log('CHAT ' + JSON.stringify(chatSelfTest()));

      /* —— key 小窗自检 ——
         key.html + key-preload.js 是这一版新加的窗口，桥名对不上、CSP 拦了内联脚本
         这类问题，静态读源码一个字都看不出来，只有真开一次才知道。不 show，屏幕上不闪。 */
      try {
        const kw = createKeyWin();
        const probe = () => kw.webContents.executeJavaScript(
          '(async () => {'
          + ' const st = await window.dsKey.state();'
          + ' return JSON.stringify({'
          + ' title: (document.getElementById("title") || {}).textContent,'
          + ' line: (document.getElementById("state") || {}).textContent,'
          + ' hasKey: st.hasKey, src: st.keySource, masked: st.masked, storage: st.storage,'
          + ' btns: Array.from(document.querySelectorAll("button")).map((b) => b.textContent.trim()),'
          + ' inputType: (document.getElementById("key") || {}).type,'
          + ' cardH: (document.getElementById("card") || {}).scrollHeight, winH: window.innerHeight'
          + ' }); })()'
        );
        const got = await new Promise((resolve) => {
          let done = false;
          const fin = (v) => { if (!done) { done = true; resolve(v); } };
          const t = setTimeout(() => fin('TIMEOUT（页面 5 秒没加载出来）'), 5000);
          const go = () => setTimeout(() => {
            probe().then((v) => { clearTimeout(t); fin(v); })
                   .catch((e) => { clearTimeout(t); fin('ERR ' + ((e && e.message) || e)); });
          }, 200);
          if (kw.webContents.isLoading()) kw.webContents.once('did-finish-load', go);
          else go();
        });
        kw.hide();
        console.log('KEYWIN ' + got);
        try { kw.destroy(); } catch (e) {}
      } catch (e) {
        console.log('KEYWIN FAIL ' + ((e && e.message) || e));
      }

      doQuit();
      return;
    }
    if (r && r.stage === 'exec') { console.log('SMOKE FAIL exec ' + r.err); doQuit(); return; }
  }
  console.log('SMOKE FAIL: 模型 30s 内未就绪');
  doQuit();
}


/* ------------------------------------------------------- 拖动链路诊断 */
/* --bubble-probe：头顶气泡专项自检（不联网、不落盘）
 * 只验几何关系，因为「看着还行」是最靠不住的判断：
 *   气泡底边必须钉在她头顶上方固定距离；内容变长只往上长、底边不动；
 *   拖动时气泡跟手（位移与主窗一模一样）；说完自己散。 */
async function runBubbleProbe() {
  const out = [];
  const ok = (name, cond, detail) => {
    out.push((cond ? 'pass ' : 'FAIL ') + name + (detail ? '   [' + detail + ']' : ''));
    if (!cond) process.exitCode = 1;
  };
  /* target 可以指定窗口：在主窗（Live2D 全屏渲染）上跑 executeJavaScript 要排队，
     一次能等上一两秒；问气泡窗基本都是秒回。 */
  const waitFor = async (js, ms, target) => {
    const wc = (target || win).webContents;
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const v = await wc.executeJavaScript(js).catch(() => null);
      if (v) return v;
      await sleep(80);
    }
    return null;
  };

  /* 1. 等页面、桌面层、掩膜都就绪 */
  ok('桌面层注入完成（__dsHeadAnchor 可用）', !!(await waitFor('(typeof window.__dsHeadAnchor === "function")', 15000)));
  ok('alpha 掩膜就绪', !!(await waitFor('(window.__dsDesktopDebug && window.__dsDesktopDebug().mask)', 12000)));
  ok('桌面层暴露了脚底锚点', !!(await waitFor('(typeof window.__dsFootAnchor === "function")', 8000)));
  ok('点她一下能唤出输入条',
     (await win.webContents.executeJavaScript('typeof window.dsDesktop.sayOpen === "function"').catch(() => false)) === true);

  const anchor = await win.webContents.executeJavaScript('window.__dsHeadAnchor()').catch(() => null);
  ok('头顶锚点来自掩膜，不是包围盒兜底', !!anchor && anchor.fromMask === true, JSON.stringify(anchor));

  /* 2. 开口：气泡要贴到她头顶正上方 */
  await bubbleStart();
  await sleep(420);
  const wb = win.getBounds();
  const headX = wb.x + anchor.cx;
  const headY = wb.y + anchor.top;
  const b1 = bubbleWin.getBounds();
  ok('气泡窗可见', bubbleWin.isVisible());
  ok('气泡不抢焦点', !bubbleWin.isFocused());
  ok('气泡拿不到焦点（focusable=false）', !bubbleWin.isFocusable());
  ok('宽度固定 ' + BUBBLE_W, b1.width === BUBBLE_W, 'width=' + b1.width);
  ok('底边钉在头顶上方 ' + BUBBLE_GAP + 'px',
     Math.abs((b1.y + b1.height) - (headY - BUBBLE_GAP)) <= 2,
     '底边=' + (b1.y + b1.height) + ' 头顶=' + headY + ' 差值=' + (b1.y + b1.height - headY));
  ok('水平居中于头部', Math.abs((b1.x + b1.width / 2) - headX) <= 2,
     '气泡中心=' + Math.round(b1.x + b1.width / 2) + ' 头中心=' + Math.round(headX));

  /* 3. 灌一段长的：打字机得一段段往外冒，窗口跟着往上长，底边不许动 */
  const longText = '老大，我在的。头顶这个气泡会跟着我说话一个字一个字往外冒，说到哪儿算哪儿，说完自己就散了。';
  const readTxt = () =>
    bubbleWin.webContents.executeJavaScript('document.getElementById("txt").textContent').catch(() => '');
  bubbleSend('bubble:delta', longText);
  await sleep(420);
  const early = await readTxt();
  ok('逐字往外冒，不是一次全贴上去',
     early.length > 0 && early.length < longText.length,
     '420ms 时打出 ' + early.length + '/' + longText.length + ' 字');

  /* 这会儿才打出十来个字、还是一行，高度不该动 —— 检查的是「别乱长」 */
  const b2 = bubbleWin.getBounds();
  ok('打字过程中宽度不变', b2.width === b1.width, b1.width + ' -> ' + b2.width);
  ok('打字过程中水平位置不变', b2.x === b1.x, b1.x + ' -> ' + b2.x);
  ok('打字过程中底边不往下掉',
     Math.abs((b2.y + b2.height) - (b1.y + b1.height)) <= 2,
     '底边 ' + (b1.y + b1.height) + ' -> ' + (b2.y + b2.height));

  /* 4. 打完之后：一个字不差，高度确实长上去了，底边还是不动 */
  await waitFor('document.getElementById("txt").textContent.length === ' + longText.length, 12000, bubbleWin);
  const shown = await readTxt();
  const b3 = bubbleWin.getBounds();
  ok('打完与送进去的一个字不差', shown === longText, String(shown).slice(0, 24) + '…');
  ok('打完 -> 高度变大', b3.height > b1.height, b1.height + ' -> ' + b3.height);
  /* 头顶离屏幕顶只有几十像素时，气泡长到那么高就顶到边上了（bubblePlace 会把 y clamp 在
     工作区里）。那时候「底边一律不动」做不到也不该做 —— 按「贴到边上」算，别让它假红。 */
  const a3 = screen.getPrimaryDisplay().workArea;
  const rawTop3 = Math.round(headY - b3.height - BUBBLE_GAP);
  const wantTop3 = clamp(rawTop3, a3.y + 4, a3.y + a3.height - b3.height - 4);
  const clipped3 = wantTop3 !== rawTop3;
  ok('打完 -> 只往上长（底边不动）' + (clipped3 ? '｜头顶贴屏幕边，按边上收' : ''),
     Math.abs(b3.y - wantTop3) <= 2,
     '顶=' + b3.y + ' 期望=' + wantTop3 + (clipped3 ? '（原想 ' + rawTop3 + '，屏幕上边只允许 ' + (a3.y + 4) + '）' : ''));

  /* 页面自己记的耗时：验「是卯足劲打出来的，不是一瞬间贴上去的」 */
  const typeMs = await bubbleWin.webContents.executeJavaScript('window.__dsTypeMs || 0').catch(() => 0);
  ok('打字确实花了时间（不是瞬显）', typeMs > longText.length * 8,
     longText.length + ' 字 / ' + typeMs + 'ms ≈ ' + Math.round(typeMs / longText.length) + 'ms 每字');

  /* 5. 拖动主窗：气泡位移必须与主窗一模一样（不能掉队） */
  const cur0 = screen.getCursorScreenPoint();
  global.__diagCursor = { x: cur0.x, y: cur0.y };
  await win.webContents.executeJavaScript('window.dsDesktop.dragStart()');
  await sleep(80);
  const w0 = win.getBounds();
  const bb0 = bubbleWin.getBounds();
  for (const d of [10, 20, 30]) {
    global.__diagCursor = { x: cur0.x + d, y: cur0.y + d };
    await sleep(70);
  }
  await sleep(90);
  const w1 = win.getBounds();
  const bb1 = bubbleWin.getBounds();
  const dWin = [w1.x - w0.x, w1.y - w0.y];
  const dBub = [bb1.x - bb0.x, bb1.y - bb0.y];
  ok('拖动幅度符合预期（30,30）', dWin[0] === 30 && dWin[1] === 30, dWin.join(','));
  ok('拖动时气泡跟手（位移与主窗一致）',
     dWin[0] === dBub[0] && dWin[1] === dBub[1],
     '主窗 ' + dWin.join(',') + ' / 气泡 ' + dBub.join(','));
  await win.webContents.executeJavaScript('window.dsDesktop.dragEnd()');
  await sleep(500);

  /* 6. 脚边输入条：贴着脚、能聚焦、空提交被挡回（不联网） */
  const foot = await win.webContents.executeJavaScript('window.__dsFootAnchor()').catch(() => null);
  ok('脚底锚点来自掩膜', !!foot && foot.fromMask === true, JSON.stringify(foot));

  await sayOpen();
  await sleep(420);
  const wsb = win.getBounds();
  const wa = screen.getPrimaryDisplay().workArea;
  const s1 = sayWin.getBounds();

  let wantY = wsb.y + (foot ? foot.bottom : 0) + SAY_GAP;
  const maxY = wa.y + wa.height - SAY_H - 4;
  const dropped = wantY > maxY;
  if (dropped) wantY = wsb.y + wsb.height - SAY_H - 6;

  ok('输入条可见', sayWin.isVisible());
  ok('输入条可聚焦（要打字）', sayWin.isFocusable() === true);
  ok('输入条宽度固定 ' + SAY_W, s1.width === SAY_W, 'width=' + s1.width);
  ok('输入条高度固定 ' + SAY_H, s1.height === SAY_H, 'height=' + s1.height);
  ok(dropped ? '脚底放不下 -> 退到窗口内地面' : '顶边钉在脚底下方 ' + SAY_GAP + 'px',
     Math.abs(s1.y - wantY) <= 2,
     '输入条顶=' + s1.y + ' 期望=' + Math.round(wantY) + (dropped ? '（已在屏幕内避让）' : ''));
  ok('水平居中于身体',
     !!foot && Math.abs((s1.x + s1.width / 2) - (wsb.x + foot.cx)) <= 2,
     '条中心=' + Math.round(s1.x + s1.width / 2) + ' 身体中心=' + Math.round(wsb.x + (foot ? foot.cx : 0)));
  ok('输入条和气泡是两个窗口，不会互相顶掉',
     s1.x !== bubbleWin.getBounds().x || s1.y !== bubbleWin.getBounds().y);

  const emptyRes = await sayWin.webContents.executeJavaScript('window.dsSay.submit("   ")').catch(() => null);
  ok('空文本提交被挡回（不联网）',
     !!emptyRes && emptyRes.ok === false && emptyRes.reason === 'empty', JSON.stringify(emptyRes));

  sayHide();
  await sleep(240);
  ok('收起后隐藏', !sayWin.isVisible());

  /* 点她一下走的是这条链路：页面 -> desktop:say-open -> sayToggle */
  await win.webContents.executeJavaScript('window.dsDesktop.sayOpen()').catch(() => {});
  await sleep(520);
  ok('点她一下 -> 输入条真的弹出来', sayWin.isVisible());
  sayHide();
  await sleep(200);

  /* 7. 说完停一会儿自己散（要等页面把字打完才计时） */
  bubbleDone('嗯，就这样。', false);
  await sleep(BUBBLE_HOLD_MIN + 2400);
  ok('说完自动消失', !bubbleWin.isVisible());

  /* 桥：上面那两条是直接调主进程的函数，probe 里能过不代表真跑起来也能过 ——
     页面那边得真的能把「声音起了 / 没了」发上来。所以这里也查一遍桥。 */
  ok('渲染层能上报播报状态（voiceStarted / voiceEnded 桥已通）',
     (await win.webContents.executeJavaScript(
       '(typeof window.dsDesktop.voiceStarted === "function") && (typeof window.dsDesktop.voiceEnded === "function")'
     ).catch(() => false)) === true);

  /* 8. 语音还在响：停留计时到了也不许藏（老大要的：等念完再走）
     started / ended 就是页面报上来的那两声，这里直接调主进程里同名的处理函数 ——
     要验的是「计时到点但声音没停」这条判定，不该把成败押在机器上有没有音频设备。 */
  await bubbleStart();
  await sleep(200);
  bubbleSend('bubble:delta', '来，我念一句长得多的。');
  await sleep(320);
  voiceStarted();
  bubbleHold(1200);
  await sleep(2600);
  ok('语音没念完，气泡留着（计时到点也不藏）',
     !!bubbleWin && bubbleWin.isVisible(),
     'voicePlaying=' + voicePlaying + ' wait=' + voiceWaitVoice);
  ok('确实记下了「在等声音」', voiceWaitVoice === true);

  voiceEnded();
  await sleep(1400);
  ok('声音落地后气泡自己散', !bubbleWin || !bubbleWin.isVisible());
  ok('散完状态归零', voicePlaying === false && voiceWaitVoice === false,
     'voicePlaying=' + voicePlaying + ' wait=' + voiceWaitVoice);

  /* 9. 没声音（语音关了 / 合成失败 / 播放被拦）：维持原来的按字数停留，一秒都不多等 */
  await bubbleStart();
  await sleep(200);
  bubbleSend('bubble:delta', '这一句没有声音。');
  await sleep(320);
  bubbleHold(1200);
  await sleep(2000);
  ok('没声音就按原样散（不多等一秒）',
     !bubbleWin || !bubbleWin.isVisible(), 'voicePlaying=' + voicePlaying);

  /* 10. 正在等声音时被打断（新一轮开口）：上一轮的收场必须作废，不能把新气泡收走 */
  await bubbleStart();
  await sleep(200);
  bubbleSend('bubble:delta', '第一句，还在念。');
  await sleep(300);
  voiceStarted();
  bubbleHold(1200);
  await sleep(1800);
  voiceEnded();                     // 声音刚落地、700ms 的收场还没走到
  await sleep(120);                 // 就这时候新一轮开了口
  await bubbleStart();
  bubbleSend('bubble:delta', '第二句，接着念。');
  await sleep(1400);
  ok('旧的那一手收场作废，新气泡没被收走',
     !!bubbleWin && bubbleWin.isVisible(), 'wait=' + voiceWaitVoice);
  voiceEnded();
  bubbleHide();

  console.log(out.join(String.fromCharCode(10)));
  console.log('BUBBLE PROBE DONE ' + out.filter((x) => x.startsWith('fail') || x.startsWith('FAIL')).length + ' failed');
  app.exit(process.exitCode || 0);
}

async function runDiag() {
  win.webContents.on('console-message', (_e, level, msg) => console.log('[page:' + level + '] ' + msg));

  // 记录主进程侧每一次穿透开关，用来判断「窗口到底可不可点」
  const ignCalls = [];
  const origIgnore = win.setIgnoreMouseEvents.bind(win);
  win.setIgnoreMouseEvents = (v, o) => { ignCalls.push(!!v); return origIgnore(v, o); };
  global.__ignCalls = ignCalls;

  let ok = false;
  for (let i = 0; i < 60 && !ok; i++) {
    await sleep(500);
    try {
      ok = await win.webContents.executeJavaScript(
        '!!(window.__ds && window.__ds.model && window.__dsDesktopLoaded && window.__dsDesktopDebug && window.__dsDesktopDebug().mask)');
    } catch (e) {}
  }
  console.log('DIAG ready=' + ok);
  if (!ok) { doQuit(); return; }

  await win.webContents.executeJavaScript(`(() => {
    window.__ev = [];
    const rec = (e) => window.__ev.push({t: e.type, cx: Math.round(e.clientX), cy: Math.round(e.clientY),
      sx: Math.round(e.screenX), sy: Math.round(e.screenY), btn: e.button, trusted: e.isTrusted});
    ['pointerdown', 'pointermove', 'pointerup'].forEach((t) => window.addEventListener(t, rec, true));
    window.__ign = [];
    const orig = window.dsDesktop.setIgnore;
    window.dsDesktop.setIgnore = (v) => { window.__ign.push(v); return orig(v); };
    true;
  })()`);

  const info = await win.webContents.executeJavaScript(`(() => {
    const b = window.__ds.model.getBounds();
    return { b: { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) },
             mask: window.__dsDesktopDebug(), vw: innerWidth, vh: innerHeight };
  })()`);
  console.log('DIAG model=' + JSON.stringify(info));

  // 在包围盒里找几个 alpha 命中的点（复刻页面里的映射算法，只有诊断用）
  const pts = await win.webContents.executeJavaScript(`(() => {
    const b = window.__ds.model.getBounds();
    const d = window.__dsDesktopDebug();
    return { cx: Math.round(b.x + b.width / 2), cy: Math.round(b.y + b.height / 2),
             bcx: Math.round(b.x), bcy: Math.round(b.y), bwc: Math.round(b.width) };
  })()`);
  console.log('DIAG probe=' + JSON.stringify(pts));

  const cx = pts.cx, cy = pts.cy;
  const b0 = win.getBounds();
  console.log('DIAG win0=' + JSON.stringify(b0));

  const probe2 = await win.webContents.executeJavaScript(`(() => {
    const m = window.__ds.model, app = window.__ds.app;
    const b = m.getBounds(), lb = m.getLocalBounds();
    const src = app.renderer.extract.canvas(m);
    const s = Math.min(1, 200 / src.width);
    const w = Math.max(8, Math.round(src.width * s)), h = Math.max(8, Math.round(src.height * s));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d'); g.drawImage(src, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1, cnt = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (d[(y * w + x) * 4 + 3] > 16) { cnt++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
    }
    return { bounds: {x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height)},
             local: {x: Math.round(lb.x), y: Math.round(lb.y), w: Math.round(lb.width), h: Math.round(lb.height)},
             pos: {x: Math.round(m.x), y: Math.round(m.y)}, scale: m.scale.x,
             src: {w: src.width, h: src.height}, mask: {w, h}, opaque: cnt,
             opaqueBox: cnt ? {x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1} : null };
  })()`);
  console.log('DIAG probe2=' + JSON.stringify(probe2));

  // 掩膜把「角色」判在包围盒的哪些格子里
  const hits = await win.webContents.executeJavaScript(`(() => {
    const b = window.__ds.model.getBounds();
    let on = 0, all = 0; const samples = [];
    for (let i = 1; i < 8; i++) for (let j = 1; j < 8; j++) {
      const x = Math.round(b.x + b.width * i / 8), y = Math.round(b.y + b.height * j / 8);
      all++;
      if (window.__dsHit && window.__dsHit(x, y)) { on++; if (samples.length < 6) samples.push([x, y]); }
    }
    return { on, all, samples };
  })()`);
  console.log('DIAG hit-sample=' + JSON.stringify(hits));

  // 真按下之前先问一次中心点算不算命中
  const centerHit = await win.webContents.executeJavaScript('window.__dsHit ? window.__dsHit(' + cx + ',' + cy + ') : null');
  console.log('DIAG centerHit=' + centerHit);

  const cur0 = screen.getCursorScreenPoint();
  global.__diagCursor = { x: cur0.x, y: cur0.y };

  win.webContents.sendInputEvent({ type: 'mouseMove', x: cx, y: cy });
  await sleep(250);
  win.webContents.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 });
  await sleep(150);
  const downState = await win.webContents.executeJavaScript('({ev: window.__ev.slice(-2), ign: window.__ign.slice(-4)})');
  console.log('DIAG down=' + JSON.stringify(downState));

  for (const [dx, dy] of [[8, 4], [16, 8], [24, 12], [32, 16], [40, 20]]) {
    global.__diagCursor = { x: cur0.x + dx, y: cur0.y + dy };
    await sleep(70);
  }
  const b1 = win.getBounds();
  console.log('DIAG win1=' + JSON.stringify(b1) + ' moved=' + (b1.x - b0.x) + ',' + (b1.y - b0.y));

  win.webContents.sendInputEvent({ type: 'mouseUp', x: cx + 40, y: cy + 20, button: 'left', clickCount: 1 });
  await sleep(450);
  const b2 = win.getBounds();
  const tail = await win.webContents.executeJavaScript('({ev: window.__ev.slice(-6), ign: window.__ign.slice(-6), exprs: window.__ds.active.size})');
  console.log('DIAG win2=' + JSON.stringify(b2) + ' expressionsActive=' + tail.exprs);
  console.log('DIAG ign=' + JSON.stringify(tail.ign));
  console.log('DIAG events=' + JSON.stringify(tail.ev));
  // —— 轻点（不位移）应当触发点击动作 ——
  win.webContents.sendInputEvent({ type: 'mouseMove', x: cx, y: cy });
  await sleep(150);
  win.webContents.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 });
  await sleep(80);
  win.webContents.sendInputEvent({ type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 });
  await sleep(500);
  const tapped = await win.webContents.executeJavaScript('({exprs: window.__ds.active.size, ign: window.__ign.slice(-3)})');
  console.log('DIAG tap -> expressionsActive=' + tapped.exprs + ' ign=' + JSON.stringify(tapped.ign));

  // —— 按键表：打开后能不能关掉 ——
  await win.webContents.executeJavaScript(`(() => { window.__ign.length = 0; window.__ds.api.showHelp(true); return true; })()`);
  await sleep(250);
  const hs = await win.webContents.executeJavaScript(`(() => {
    const h = document.getElementById('help');
    const btn = document.getElementById('btnCloseHelp');
    const r = btn.getBoundingClientRect();
    const bx = Math.round(r.left + r.width / 2), by = Math.round(r.top + r.height / 2);
    const el = document.elementFromPoint(bx, by);
    return { open: !h.classList.contains('hidden'), bx, by,
             rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
             vw: innerWidth, vh: innerHeight,
             onTop: el ? (el.id || el.className || el.tagName) : null,
             pageIgn: window.__ign.slice(-4) };
  })()`);
  console.log('DIAG help-open=' + JSON.stringify(hs));
  console.log('DIAG help-ignCalls=' + JSON.stringify(ignCalls.slice(-6)) + ' clickThrough=' + cfg.clickThrough);

  win.webContents.sendInputEvent({ type: 'mouseMove', x: hs.bx, y: hs.by });
  await sleep(140);
  win.webContents.sendInputEvent({ type: 'mouseDown', x: hs.bx, y: hs.by, button: 'left', clickCount: 1 });
  await sleep(80);
  win.webContents.sendInputEvent({ type: 'mouseUp', x: hs.bx, y: hs.by, button: 'left', clickCount: 1 });
  await sleep(350);
  const hc = await win.webContents.executeJavaScript(`({ open: !document.getElementById('help').classList.contains('hidden'), pageIgn: window.__ign.slice(-4) })`);
  console.log('DIAG help-close=' + JSON.stringify(hc));
  console.log('DIAG help-ignCalls2=' + JSON.stringify(ignCalls.slice(-6)));

  // —— 点卡片外的空白遮罩，也该关掉 ——
  await win.webContents.executeJavaScript('window.__ds.api.showHelp(true)');
  await sleep(180);
  win.webContents.sendInputEvent({ type: 'mouseMove', x: 12, y: 12 });
  await sleep(120);
  win.webContents.sendInputEvent({ type: 'mouseDown', x: 12, y: 12, button: 'left', clickCount: 1 });
  await sleep(60);
  win.webContents.sendInputEvent({ type: 'mouseUp', x: 12, y: 12, button: 'left', clickCount: 1 });
  await sleep(260);
  const hb = await win.webContents.executeJavaScript('({ open: !document.getElementById("help").classList.contains("hidden") })');
  console.log('DIAG help-backdrop-close=' + JSON.stringify(hb));

  global.__diagCursor = null;
  doQuit();
}
