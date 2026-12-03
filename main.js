/* ===========================================================================
 * DS鲸鱼娘 · 鼠控版 —— 桌面外壳（Electron 主进程）
 *
 * 设计要点：
 *   1. 渲染层 100% 复用 鼠控版网页/（一行没改的 pixi + live2d 实现；素材不随仓库，见 pickWebRoot）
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
  desktopCapturer, powerMonitor, session,
} = require('electron');
const fs = require('fs');
const path = require('path');
const http = require('http');
const dsai = require('./deepseek');
const { planMoodActions, activeNames } = require('./mood-state');
const catalog = require('./catalog');
const idle = require('./idle');
/* 没人理的时候她会不会主动开口（纯决策，见该文件头）。跟 idle.js 的分工：
   那个管「动手」，这个管「动嘴」—— 什么时候能说、说什么类型、没人接怎么退避。 */
const proactive = require('./proactive');
const agentLoop = require('./agent/loop');
const agentTools = require('./agent/tools');
const agentGuard = require('./agent/guard');
const { createBubbleGate } = require('./agent/bubble-gate');
const actionLine = require('./agent/action-line');
/* 聊天式审批：把老大的一句人话判成 给 / 不给 / 这类都行（见 agent/approve-reply.js） */
const approveReply = require('./agent/approve-reply');
/* ask_user：把老大的回答解析成"选了哪个/自己写了什么"（纯函数，见 agent/ask-answer.js） */
const askAnswer = require('./agent/ask-answer');
/* MCP：把**别的进程**的工具接进来（见 agent/mcp/）。配置是 agent/mcp.config.json —— 别改成 mcp.json，会和 agent/mcp/ 目录抢 require 解析 */
const agentMcp = require('./agent/mcp');
/* 长期记忆：跨会话把历史存下来 + 自动压缩（见 agent/memory.js）。纯 node，不碰 electron */
const agentMemory = require('./agent/memory');
const historyWindow = require('./agent/history-window');
/* 电脑操作桥：窗口 / 鼠标 / 键盘 / UI Automation（Node → PowerShell 固定脚本） */
const agentComputer = require('./agent/computer');
/* PDF 文字层：pdftotext 优先，Chromium 阅读器兜底 */
const agentPdfText = require('./agent/pdf-text');
/* 能力目录 + 网关：长尾 MCP 不进 tools 数组，按需挂载 */
const capCatalogLib = require('./agent/capabilities/catalog');
const capGatewayLib = require('./agent/capabilities/gateway');
/* 截图存盘 / 清理（纯文件逻辑，不碰 electron）与看图（走 deepseek-flash，见文件头实测记录） */
const agentShot = require('./agent/shot');
const agentVision = require('./agent/vision');
/* 说话：Edge 的朗读接口合成 mp3（见 voice.js 文件头）。纯 node，不碰 electron */
const voice = require('./voice');
/* 语音输入的唤醒词：开头叫了「大肥鱼」才算在跟她说话（见 wake.js 文件头） */
const wake = require('./wake');
/* 退出保存时内存和磁盘怎么合并 —— 老大踩过的「填了 key 关掉再开又没了」，见该文件头 */
const cfgSave = require('./cfg-save');
/* 窗口看门狗：「她不见了，可进程还在跑」的自愈，原理见 win-guard.js 文件头。
   这里先建实例、后启动（whenReady 里 start）—— 里面的取值全是惰性的
   （getWin / getAreas / getPin 都是闭包），真正第一次读是在 tick 之后，
   那时 app ready 和 cfg 都已经就位，不会踩到 TDZ 或者 screen 未就绪。 */
const winGuard = require('./win-guard').createGuard({
  getWin: () => win,
  recreate: () => { if (!win || win.isDestroyed()) createWindow(); },
  getAreas: () => screen.getAllDisplays().map((d) => d.workArea),
  getHome: () => screen.getPrimaryDisplay().workArea,
  getPin: () => !!cfg.alwaysOnTop,
  log: (m) => guardLog(m),
});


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

/* 网页目录在哪（渲染层 + Live2D 模型素材，含 model/c_0120）：
     1. 装成 exe：resources/鼠控版网页 —— 打包时由 extraResources 带上的只读副本；
     2. 源码直跑：本目录下的 鼠控版网页/ —— 素材不随仓库分发（CC BY-NC-SA 4.0），
        clone 下来的人把素材放进这里就能跑，这是推荐位置；
     3. 源码直跑：兄弟目录 ../鼠控版网页 —— 老布局，兼容把两版并排放的开发机。
   判定标准是 index.html 真的在，不看目录在不在：空壳目录（只剩说明文件）不算数。 */
function pickWebRoot() {
  const cands = app.isPackaged
    ? [path.join(process.resourcesPath, '鼠控版网页')]
    : [path.join(__dirname, '鼠控版网页'), path.resolve(__dirname, '..', '鼠控版网页')];
  for (const p of cands) {
    try { if (fs.existsSync(path.join(p, 'index.html'))) return p; } catch (e) { /* 读不了就当没有 */ }
  }
  return cands[cands.length - 1];   // 都没有：返回最后一个，让启动时的报错框把话说清楚
}
const WEB_ROOT = pickWebRoot();
const LAYER_DIR = path.join(__dirname, 'layer');
const SMOKE = process.argv.includes('--smoke');      // --smoke：自检模式，跑完自动退出
const DIAG = process.argv.includes('--diag');       // --diag：拖动链路诊断
const PROBE = process.argv.includes('--bubble-probe');  // --bubble-probe：头顶气泡专项自检
/* --asr-probe：语音监听专项自检。会真的打开麦克风（系统会亮灯），
   因为「隐藏窗口里能不能录音」这件事只有真开一次才知道。 */
const ASR_PROBE = process.argv.includes('--asr-probe');
const MOOD_PROBE = process.argv.includes('--mood-probe'); // --mood-probe：表情散场专项自检
const IDLE_PROBE = process.argv.includes('--idle-probe'); // --idle-probe：闲置演出专项自检
const MOTION_PROBE = process.argv.includes('--motion-probe'); // --motion-probe：动画时钟专项自检
const POSE_PROBE = process.argv.includes('--pose-probe'); // --pose-probe：动作收场后姿势有没有还原
const PROACTIVE_PROBE = process.argv.includes('--proactive-probe'); // --proactive-probe：主动搭话专项自检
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
  /* 语音监听：麦克风常开，只有开口叫「大肥鱼」的那句才进对话（见 wake.js）。
     默认关 —— 常开麦克风是老大自己按下的开关，不该一装上就亮着。
     落盘是刻意的：关掉程序再打开，他上次的选择还在。 */
  voiceListen: false,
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
  /* 操作电脑（鼠标 / 键盘 / 窗口 / 控件）。默认关 —— 打开后她能自动点你屏幕上的
     任何东西、往任何输入框里打字。这是老大自己在菜单里按下的开关，落盘记住。 */
  computerUse: false,
  /* 主动搭话：没事也自己凑过来说两句。老大要的「活人感」就在这一项 ——
     以前她只有被问才回，安静得像张会呼吸的壁纸。
     静音时段刻意不给界面调：调错了她会变得很烦，而嫌烦的人不会去翻
     config.json，他会直接右键关掉整个功能。 */
  proactive: true,
  proactiveIdleMin: 10,            // 静默多久开始想开口（实际在 0.8~1.5 倍之间随机）
  proactiveMaxPerDay: 10,          // 一天最多主动说几句（0 = 不限）
  proactiveModel: true,            // false = 只用本地台词池，一个 token 都不花
  proactiveQuietHours: [23.5, 8],  // 静音时段：只动手，不动嘴
  /* C 档：说话前先瞥一眼屏幕（截图 → deepseek-flash 认一下 → 那句话能落在
     具体的事上）。默认关，而且必须是老大自己在菜单里按开的 ——
     这是全项目唯一一个「会主动把屏幕内容发到上游」的功能。
     开了之后图**不落盘**（见 proactivePeek），和 screenshot 工具那条不是一回事。 */
  proactiveLook: false,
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
  if (SMOKE || DIAG || PROBE || PROACTIVE_PROBE) return;   // 自检不落盘，别改用户真实窗口位置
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

      /* %00 洞：decodeURIComponent 会把 a%00.html 解成带空字节的路径，path.resolve
         之后仍然通过了下面的 startsWith 前缀检查，而 fs.readFile 对含空字节的路径
         是**同步抛** ERR_INVALID_ARG_VALUE —— 这一抛落在 http 回调里，main 进程又没有
         uncaughtException 兜底，于是一个 GET 就能把她整个进程崩掉（连带内存里已解密的
         Key 一起没）。现在只绑 127.0.0.1 是本机 DoS；放开局域网给手机用之后，
         就是同网段任何人一个 GET 可打。 */
      if (rel.indexOf(String.fromCharCode(0)) !== -1) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('bad url');
      }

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

/* 看门狗的日志。打包版没有控制台，「她刚才到底怎么不见的」只能靠这份文件回答。
   和 mcp.log 放同一个 userData 目录，翻起来顺手；超过 512KB 就轮成 .1 一份，
   免得挂机一星期长成几百兆。 */
function guardLog(msg) {
  try { console.log('[guard] ' + msg); } catch (e) { /* 没有控制台就算了 */ }
  try {
    const f = path.join(app.getPath('userData'), 'win-guard.log');
    try {
      if (fs.statSync(f).size > 512 * 1024) fs.renameSync(f, f + '.1');
    } catch (e) { /* 文件还不存在 = 第一次写，正常 */ }
    fs.appendFileSync(f, new Date().toISOString() + '  ' + msg + '\n', 'utf8');
  } catch (e) { /* 写日志失败绝不能反过来把看门狗搞挂 */ }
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
  /* 崩溃 / 被藏 / 位置丢失都要留痕，并且能自己回来 —— 见 win-guard.js */
  winGuard.attach(win);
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
let keyWin = null;                  // API Keys 小窗（第五个窗口），见 createKeyWin
let chatBusy = false;
let chatAbort = null;             // 本轮对话的 AbortController（点停 / 超时都掐它）
let history = [];                 // 只存正文，system 每次现拼
let mem = null;                   // 长期记忆（whenReady 里才有 userData 目录）
let capGateway = null;            // 能力网关（whenReady 里建，userData 里存本地目录）
let mcpHub = null;                // 启动时连的 MCP（my-websearch 等），退出时要整棵树收掉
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

/* -- 主动搭话（她没事也自己凑过来说两句）--------------------------------
 * 和闲置演出是两条独立的时间线：那条只管动手，这条管动嘴。
 * 为什么不合进 idlePlay：说话要过模型、要占气泡和语音，还要判断一堆
 * 只有「开口」才在意的事（老大正在忙、审批挂着、输入条开着）——
 * 混进去会把那套已经调好的开关带乱。 */
/* 抓屏函数的引用（在 whenReady 里赋上）。主动搭话的「瞥一眼」复用它，
   但**不落盘** —— 见 proactivePeek。 */
let screenGrab = null;

/* 上一次「瞥一眼」的结果，只给诊断看，不参与任何判断。
   这条路上所有失败都是静默返回空串的（故意的：看不成就照常说话），
   代价是「没看」和「看了没提」在老大眼里长得一模一样。得留个痕迹。 */
let proactiveLastPeek = null;   // { at, ok, seen, why }

let proactiveTimer = null;        // 下一次「看一眼能不能开口」的闹钟
let proactiveAt = 0;              // 那把闹钟定在什么时候（只给日志看）
let proactiveDueAt = 0;           // 最早可以开口的时刻（静默够久 + 有退避）
let proactiveLastUserAt = Date.now();   // 老大最后一次有动静
let proactiveLastAt = 0;          // 她最后一次真开口
let proactiveBusy = false;        // 正在想词（不占 chatBusy：老大一开口就让路）
let proactiveCtrl = null;         // 这一轮想词的 { cancelled }
let proactiveSeq = 0;             // 作废用：收回时 ++，正在等模型的那轮自己作废
let proactivePending = null;      // { text, at } 她说过、还没人接的那句
let proactiveMiss = 0;            // 连着几次没人接（退避用）
let proactiveToday = { day: '', count: 0, greeted: '' };   // 今天说了几句 / 打过招呼没
let proactiveSaid = [];           // 最近说过的几句，别重复
let proactiveTicks = 0;           // 只给 --proactive-probe 用：数「判定真跑过几次」

/* 提示词窗口：**不按条数**设上限，按字数封顶（老大 2026 说「不要这个 12 条了，不限制」）。
 * 32000 字 ≈ 2 万 token，128K 窗口里留足余量；真塞爆了 DeepSeek 会直接 400，
 * 那时候她不是记得多，是一句话都回不出来 —— 所以字数这道刹车不能拆。
 * 超了从最旧的丢，丢掉的都进了 mem.recent，压缩后变长期要点，不是扔了就没了。 */
const CHAT_HISTORY_CHARS = 32000;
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

/* 火山的「资源」和「音色」是两套东西，必须对上：
     官方音色（*_bigtts） → seed-tts-2.0
     复刻音色（S_xxx）     → seed-icl-2.0
   配错服务端不分青红皂白，一律回 55000000「音色不匹配」，报错里也看不出是这个原因。
   所以这里按音色自己推一遍，不再无条件信 cfg.volcanoResourceId ——
   老大在菜单里换音色时不会记得还要同步改另一项。 */
function volcanoResourceOf(voiceName, configured) {
  const n = String(voiceName == null ? '' : voiceName).trim();
  if (/^S_[A-Za-z0-9]+$/.test(n)) return 'seed-icl-2.0';
  const c = String(configured == null ? '' : configured).trim();
  /* 配置里还留着复刻的资源（刚切回官方音色就会这样），得让开 */
  return c && !/^seed-icl/.test(c) ? c : 'seed-tts-2.0';
}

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
      resourceId: volcanoResourceOf(cfg.voiceName, cfg.volcanoResourceId),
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
  asrPause();                        // 别把自己的声音听成老大说话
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
  /* 声音落地再把耳朵打开：留 300ms 给尾音散干净。
     混响还没消就开听，会把半句回声录进去。 */
  setTimeout(() => { try { asrResume(); } catch (e) { /* 窗口已经没了 */ } }, 300);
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
    /* 正在等她点头 / 等老大选方案：这一条不能因为「点了别处」就收走 ——
       一藏，老大就没地方回话，气泡还钉在那儿不下来。 */
    if (pendingApprove || pendingAsk) return;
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
  /* 审批 / 选择期间不许收：这一条是老大唯一能回话的地方（Esc / 点别处都会走到这儿）。
     收走之后气泡还钉在「等你回答」，他就只能干等超时了。 */
  if (pendingApprove || pendingAsk) return;
  if (sayWin && !sayWin.isDestroyed()) sayWin.hide();
}

/* 点她一下：开着就收，没开就唤出 */
function sayToggle() {
  if (sayWin && !sayWin.isDestroyed() && sayWin.isVisible()) sayHide();
  else sayOpen();
}

/* ---------------------------------------------------- 常驻语音监听
 *
 * 老大要的不是「按一下说一句」，是「一直听着，叫了名字才理我」：
 * 麦克风常开 → 自动断句（在 asr.html 里做）→ MiMo 识别 → 只认开头那句「大肥鱼」。
 *
 * 三个地方的分工，别混：
 *   asr.html  只碰麦克风：碰不到 key，也碰不到对话（2×2、屏幕外、永不 show）
 *   主进程     识别 + 判唤醒词 + 决定这句话进不进对话（key 只留在这一层）
 *   输入条     只剩打字，跟语音彻底没关系了
 */
let asrWin = null;
let asrReady = false;
let asrQueue = [];             // 待识别的音频段（老大一句接一句时排队）
let asrLastStats = null;       // 最近一次状态取样（--asr-probe 用）
let asrPumping = false;
const ASR_QUEUE_MAX = 4;       // 积压超过这个就丢最旧的：宁可漏一句，别让回答越拖越晚

function createAsrWin() {
  if (asrWin && !asrWin.isDestroyed()) return asrWin;
  /* 2×2、贴在工作区右下角、透明度 1%、不抢焦点、不进任务栏。
     为什么不是 show:false —— 实测：show:false 的窗口会被 Chromium 判定成
     「没人看」，渲染进程整个回收掉（Render frame was disposed），
     于是麦克风开了两秒就没了。它必须**真的被显示**，只是看不见。 */
  const wa = screen.getPrimaryDisplay().workArea;
  asrWin = new BrowserWindow({
    width: 2, height: 2,
    x: wa.x + wa.width - 2, y: wa.y + wa.height - 2,
    show: true, opacity: 0.01,
    frame: false, skipTaskbar: true, focusable: false,
    resizable: false, movable: false, hasShadow: false,
    title: '语音监听',
    webPreferences: {
      preload: path.join(__dirname, 'asr-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      /* 不关这一项，窗口一旦不被聚焦，timer 会被压到 1 次/秒 */
      backgroundThrottling: false,
      /* 这个窗口没有用户点过任何东西就要开麦克风。默认的 autoplay 策略会把
         AudioContext 判成「需要手势」，resume() 在这种状态下不一定干净。 */
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  asrWin.setMenuBarVisibility(false);
  asrWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  asrReady = false;
  asrWin.webContents.on('did-finish-load', () => {
    asrReady = true;
    if (cfg.voiceListen) asrCmd('on');
  });
  /* 这几条平时不出声，出事时是唯一的线索：
     「她听不见了」多半就是这几种之一，光看日志比猜快。 */
  /* 渲染进程一崩，页面里所有 console.log 都跟着没了 —— 所以必须转发到主进程侧，
     否则崩在哪一步只能靠猜。平时这些点不出声（下面 asr.html 里的打点是临时的）。 */
  asrWin.webContents.on('console-message', (_e, level, msg) => {
    console.log('[asr:page] ' + msg);
  });
  asrWin.webContents.on('render-process-gone', (_e, d) => {
    console.log('[asr] 渲染进程没了：' + JSON.stringify(d || {}));
  });
  asrWin.webContents.on('did-fail-load', (_e, code, desc) => {
    console.log('[asr] 页面没加载成：' + code + ' / ' + desc);
  });
  asrWin.on('closed', () => { asrWin = null; asrReady = false; console.log('[asr] 监听窗口被关掉了'); });
  asrWin.loadURL('http://127.0.0.1:' + port + '/__layer/asr.html');
  return asrWin;
}

function asrCmd(cmd) {
  if (!asrWin || asrWin.isDestroyed() || !asrReady) return;
  asrWin.webContents.send('asr:cmd', { cmd: cmd });
}

/* 她开口的时候先别听。麦克风会把她的声音收回来再识别一遍：
   多花一次钱是小事，台词里正好念到「大肥鱼」时自己把自己叫醒才是真麻烦。 */
function asrPause() { if (cfg.voiceListen) asrCmd('pause'); }
function asrResume() {
  if (!cfg.voiceListen) return;
  if (voicePlaying) return;         // 又开口了，继续别听
  asrCmd('resume');
}

function setVoiceListen(on) {
  cfg.voiceListen = !!on;
  saveCfg({ voiceListen: cfg.voiceListen });
  refreshTray();
  if (!cfg.voiceListen) {
    asrQueue = [];
    asrCmd('off');
    return;
  }
  if (!mimoKeysReady()) {
    console.log('[asr] 开了语音监听，但 MiMo 的 key 是空的 —— 识别不了');
    voiceSay('我倒是想听，可 MiMo 的 key 还没填，我听不懂你在说什么。');
    return;
  }
  createAsrWin();
  asrCmd('on');
  voiceSay('好，我听着呢。叫我先说大肥鱼。');
}

/* 一段一段地处理，别并发：两段同时打上去，回来的顺序就乱了 */
async function pumpAsr() {
  if (asrPumping) return;
  asrPumping = true;
  try {
    while (asrQueue.length) {
      const b64 = asrQueue.shift();
      try { await handleAsrChunk(b64); } catch (e) {
        console.log('[asr] 这一段没处理成：' + ((e && e.message) || e));
      }
    }
  } finally {
    asrPumping = false;
  }
}

async function handleAsrChunk(b64) {
  if (!cfg.voiceListen) return;
  if (!mimoKeysReady()) return;

  const t0 = Date.now();
  let text = '';
  try {
    text = await voice.mimoAsr(b64, { apiKey: cfg.mimoApiKey, format: 'wav', language: 'auto' });
  } catch (e) {
    console.log('[asr] 识别失败：' + ((e && e.message) || e));
    return;
  }

  const r = wake.stripWake(text);
  if (!r.hit) {
    /* 没叫名字的一律不进对话。留这行日志是为了排查：
       她说「没反应」的时候，能看出到底是没听见、还是听见了但没叫名字。 */
    if (r.rest) console.log('[asr] 没叫名字，略过（' + (Date.now() - t0) + 'ms）：' + r.rest.slice(0, 40));
    return;
  }

  const said = r.rest.trim();
  if (!said) { voiceSay('嗯？'); return; }   // 只喊了一声名字
  touchActivity(true);
  console.log('[asr] 叫我了：' + said.slice(0, 60));
  await doChatSend(said);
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

/* ------------------------------------------ API Keys 小窗（第五个窗口）
 * 日常要的是**只填 key 的地方**：右键 → DeepSeek key… / GPT key… →
 * 一张卡片，两栏分开存，选哪个模型就用哪把钥匙。
 * 存盘 / 加密仍然全在 deepseek.js（secret.json + DPAPI），这里只管窗。 */
function createKeyWin() {
  if (keyWin && !keyWin.isDestroyed()) return keyWin;
  const area = screen.getPrimaryDisplay().workArea;
  const w = 460;
  const h = 350;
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
    title: 'API Keys',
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

function openKey(provider) {
  const k = createKeyWin();
  if (!k.isVisible()) k.show();
  k.focus();
  /* 从「GPT key…」进来时直接把光标放到 GPT 输入框；窗口已经开着也照样切。 */
  const focus = provider === 'gpt' ? () => {
    try { k.webContents.send('key:focus', 'gpt'); } catch (e) { /* 页面还没好，下次再说 */ }
  } : () => {
    try { k.webContents.send('key:focus', 'deepseek'); } catch (e) { /* 忽略 */ }
  };
  if (k.webContents.isLoading()) k.webContents.once('did-finish-load', focus);
  else setTimeout(focus, 30);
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
  /* 只清这次聊的，长期要点**和老大交代的事**都留着 —— 老大点「清空对话」
     是要重新开一段，不是要把她洗脑。真要彻底忘：删掉 memory.json.gz，或调 mem.forget()
     （reset 只动 recent，pins/points 只有 forget 才清，这条在 memory.js 里是一对明确的分工）。 */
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
  /* at 只有主动搭话在用：判断这几条还算不算「刚才那段对话」。
     没它的话，模型看到的就是一段没有时间轴的对话，只能当成刚聊过。 */
  history.push({ role: role, content: t, at: Date.now() });
  /* 条数不设限，只按字数封顶 —— 见 agent/history-window.js 顶上那段注释。
     窗口裁掉的正文不会消失：下面 mem.push 已经收进去了，攒够了压成要点。 */
  history = historyWindow.trim(history, CHAT_HISTORY_CHARS);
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
  const m = dsai.model();
  const k = dsai.keyForModel(m);
  if (!k.key) return Promise.resolve({ text: '' });   // 没 key：直接让上层走本地兜底
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = (t) => { if (done) return; done = true; resolve({ text: String(t || "") }); };
    try {
      dsai.stream({
        apiKey: k.key,
        model: m,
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

/* 老大有动静了：收手，并重新开始数那 1 分钟。
 *
 * byUser=true 才是「老大真的动了」。只有这种会重置主动搭话的静默计时；
 * 她自己说完话也会走一趟这里（得先收掉手上的闲置演出），那种要是也算
 * 进去，她等于自己给自己续命，永远等不到「该开口」的那一刻。 */
function touchActivity(byUser) {
  idleStop();
  idleArm(idleFirstDelay());
  if (byUser) noteUserActivity();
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

/* ------------------------------------------------ 她没事也自己来说两句
 * 老大原话：「现在她只有被问才回，没事也主动问两句」。idle.js 那套只让她动，
 * 不让她说，这里补上嘴。
 *
 * 一条独立的时间线：
 *   静默够久 → 看一眼能不能开口 → 能就调一次模型说一句
 *   → 气泡 + 语音（跟正常回复**同一个出口**）→ 挂下一把闹钟
 *
 * 五条硬规矩，每条都是被现实逼出来的：
 *   1. 老大永远优先。她正在想词时老大开口，立刻 dsai.abort() 收回 —— 不能让他
 *      发一句话收到「我正忙」。所以这里**不占 chatBusy**，只占 proactiveBusy。
 *   2. 审批挂着时绝不开口。审批气泡是 bubblePin 钉住的，她一说话就把
 *      「要你批什么」顶掉，老大就只能盲批。
 *   3. 说话那一刻先 touchActivity()：不能一边换装一边说话。
 *   4. 她自己说完**不能**重置静默计时（那是 touchActivity(true) 的事），否则她自己
 *      给自己续命，等不到下一次。
 *   5. 记忆压缩在跑的时候不许插队：dsai.stream 一进来就 abort()，凑上去就把
 *      人家正在压的那次掐了（memoryAsk 那边同样的坑，main.js:1039 有注释）。
 */
const PROACTIVE_MAX_TOKENS = 200;          // 就一句话，200 够到天上去
const PROACTIVE_MODEL_TIMEOUT = 30000;     // 整轮预算：够她自己搜一次再开口。超了用台词池兜底
const PROACTIVE_MAX_STEPS = 3;             // 最多三步（搜 → 看/再搜 → 说）。每多一步就多烧一次调用
const PROACTIVE_TOOL_MAX_TOKENS = 900;     // 工具轮的输出额度。200 装不下 tool_calls 的 arguments
/* 主动搭话只给这两个工具。
 * ⚠ 这是**没人看着的时候**在跑：给 run_command 等于让程序在老大不知情时动他的电脑，
 *   给 write_file 同理；screenshot 也不给 —— 那一份是拍给他看的（会落盘、会在气泡里
 *   弹图），主动轮不该自己按快门。要看屏幕走 proactivePeek()，那条不落盘，只交回
 *   一句「他在做 X」的文字。 */
const PROACTIVE_TOOLS = ['web_search', 'web_fetch'];
const PROACTIVE_PENDING_WINDOW = 10 * 60000;   // 她说完 10 分钟内老大回话，算在回她
const PROACTIVE_HISTORY_TAIL = 4;          // 带上最近两句对话，她才接得上话头

/* 静默区间的下限缩放：cfg 里填 10 分钟，实际落在 8~15 分钟（人不会掐着表说话） */
function proactiveRange() {
  if (PROACTIVE_PROBE) return [10 * 60000, 10 * 60000];   // 自检里只手动点火，别自己响
  const base = Math.max(1, Number(cfg.proactiveIdleMin) || 10) * 60000;
  return [Math.round(base * 0.8), Math.round(base * 1.5)];
}

/* 老大离开键盘多久了（秒）。用来分辨「他看见了但没理她」和「他根本不在」：
   后者不算她那句没人接 —— 否则他出门一趟回来，她已经把自己退避成一小时一句了。
   powerMonitor 只在 app ready 之后可用，所以整段 try 掉，拿不到就当 0（人在）。 */
function systemIdleSec() {
  try {
    if (!powerMonitor || typeof powerMonitor.getSystemIdleTime !== 'function') return 0;
    return Math.max(0, Number(powerMonitor.getSystemIdleTime()) || 0);
  } catch (e) { return 0; }
}

/* cfg.proactiveMaxPerDay 的读法只有这一处。菜单、判定、诊断三处各写一遍的话，
   迟早出现「菜单显示不限、判定却按 10 算」这种最难查的偏差。
   0 或负数 = 不限；没填、空串、填坏了 = 默认值。
   ⚠️ 别写成 Number(x) || 默认值 —— Number('') 和 Number(0) 都是 0，
   那样子把「不限」顶成 10，菜单上选了不限实际只有十句。 */
function proactiveMaxN() {
  const raw = cfg.proactiveMaxPerDay;
  if (raw === undefined || raw === null || raw === '') return proactive.P.MAX_PER_DAY;
  const v = Number(raw);
  if (!Number.isFinite(v)) return proactive.P.MAX_PER_DAY;
  const n = Math.round(v);
  return n <= 0 ? 0 : n;
}

/* 判定用的上下文。tick 和「她现在为什么不说」共用一份 —— 两处各拼一遍的话，
   迟早会出现「诊断说能说、实际不说」这种最难查的偏差。 */
function proactiveCtx(now) {
  const t = Number(now) || Date.now();
  return {
    enabled: cfg.proactive !== false,
    now: t,
    lastUserAt: proactiveLastUserAt,
    dueAt: proactiveDueAt,
    todayCount: proactiveToday.count,
    maxPerDay: proactiveMaxN(),
    missStreak: proactiveMiss,
    quiet: proactiveQuiet(),
    greetedToday: !!proactiveToday.greeted,
    busy: {
      chat: chatBusy || !!compacting || proactiveBusy,   // 她正在想词：别开第二轮
      approval: !!pendingApprove,
      input: !!(sayWin && !sayWin.isDestroyed() && sayWin.isVisible()),
      voice: voicePlaying,
      idlePlaying: idlePlaying,
      hidden: !win || win.isDestroyed() || !win.isVisible(),
    },
  };
}

function proactiveQuiet() {
  const q = cfg.proactiveQuietHours;
  return (Array.isArray(q) && q.length === 2) ? q : proactive.P.QUIET;
}

function proactiveDayInit(now) {
  const d = proactive.dayKey(now);
  if (proactiveToday.day !== d) proactiveToday = { day: d, count: 0, greeted: '' };
  return proactiveToday;
}

/* 老大动了：这是唯一会重置「静默计时」的地方 */
function noteUserActivity() {
  const now = Date.now();
  proactiveLastUserAt = now;
  proactiveDayInit(now);
  proactivePending = null;      // 她刚问的那句被接上了
  proactiveMiss = 0;            // 退避清零
  proactiveDueAt = proactive.nextDueAt({
    lastUserAt: proactiveLastUserAt,
    lastProactiveAt: proactiveLastAt,
    missStreak: proactiveMiss,
    range: proactiveRange(),
  });
  proactiveArm(proactiveDueAt - now);
}

/* 挂下一把闹钟。最长 5 分钟醒一次：「等到明天 / 等到静音结束」那种建议值可能有
   好几个小时，一把 sleep 过去容易在跨零点、改配置、休眠唤醒之后错位。 */
function proactiveArm(ms) {
  if (proactiveTimer) { clearTimeout(proactiveTimer); proactiveTimer = null; }
  if (cfg.proactive === false) return;
  const now = Date.now();
  const wait = Math.max(1500, Math.min(Math.round(Number(ms) || 0), 5 * 60000));
  proactiveAt = now + wait;
  proactiveTimer = setTimeout(() => {
    proactiveTimer = null;
    proactiveTick().catch((e) => {
      console.error('[proactive] 判断出错：' + ((e && e.message) || e));
      proactiveArm(120000);
    });
  }, wait);
}

function proactiveStop() {
  if (proactiveTimer) { clearTimeout(proactiveTimer); proactiveTimer = null; }
}

/* 老大开口了：她正在想词就立刻收回（不占 chatBusy 正是为了这一刻） */
function proactiveCancel(why) {
  proactiveSeq++;                       // 正在等模型的那一轮作废
  if (!proactiveBusy) return;
  proactiveBusy = false;
  if (proactiveCtrl) {
    proactiveCtrl.cancelled = true;
    /* 先拉信号线，再掐 HTTP。她可能正卡在 runTurn 的第 2 步上（在等搜索结果、
       或者刚拿到结果准备开口），那时候没有请求在飞，dsai.abort() 掐不到东西，
       循环会自顾自继续跑到这一步结束。 */
    if (typeof proactiveCtrl.abort === 'function') {
      try { proactiveCtrl.abort(); } catch (e) { /* 已经断了 */ }
    }
    proactiveCtrl = null;
  }
  try { dsai.abort(); } catch (e) { /* 没在飞就算了 */ }
  console.log('[proactive] 收回去了：' + why);
}

/* history 里最后一句老大说的话，连带它是什么时候说的。
 * 时间戳决定这句话还能不能当「话头」用：昨天提的那个 bug，今天不能再当成
 * 刚说过的事接上去。没有 at 的老消息返回 0，调用方按「时间未知」处理。 */
function lastUserTurn() {
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    if (h && h.role === 'user' && h.content) {
      return { text: String(h.content).slice(0, 80), at: Number(h.at) || 0 };
    }
  }
  return null;
}

/* 这一轮要说的话要用到的上下文。
 *
 * 抽成函数是为了能测：这里唯一有判断的地方就是「上一句老大的话还算不算话头」，
 * 而它判错了不会报错 —— 只会让她今天头一句接上昨天的原话，听起来很突兀。
 *   fresh → 原文递过去当话头
 *   不 fresh → 原文撤掉，只给「上次聊天是多久以前」 */
function proactiveTalkInfo(kind, now) {
  const t = Number(now) || Date.now();
  const turn = lastUserTurn();
  const fresh = !!(turn && turn.at && t - turn.at <= proactive.P.FRESH);
  return {
    kind: kind,
    minutes: Math.round((t - proactiveLastUserAt) / 60000),
    lastUserLine: fresh ? turn.text : '',
    lastTalkAgo: turn ? proactive.agoText(turn.at, t) : '',
    avoid: proactiveSaid.slice(-proactive.P.LINES_KEEP),
  };
}

async function proactiveTick() {
  const now = Date.now();
  proactiveTicks++;
  proactiveDayInit(now);

  /* 她上一条主动的话一直没人接：记一笔，下一次就隔远一点 */
  if (proactive.isMiss(proactivePending, now)) {
    /* 「他不在键盘前」不算没接：那种情况他根本没机会看见她说了什么。
       否则他出门一趟回来，她已经把自己退避成一小时一句了。 */
    const idleSec = systemIdleSec();
    if (idleSec >= 90) {
      proactivePending.at = now;                    // 续期，人回来了再看还接不接
      console.log('[proactive] 上一条没人接，但老大离开键盘 ' + idleSec + ' 秒了，这句不算');
    } else {
      proactivePending = null;
      proactiveMiss++;
      console.log('[proactive] 上一条没人接（第 ' + proactiveMiss + ' 次），下次隔远一点');
    }
  }

  const p = proactive.plan(proactiveCtx(now));

  if (PROACTIVE_PROBE) {
    console.log('[proactive-probe] 判定：' + (p.speak ? '开口（' + p.kind + '）' : '不说（' + p.why + '）')
      + '｜静默 ' + Math.round((now - proactiveLastUserAt) / 1000) + ' 秒'
      + '｜今天 ' + proactiveToday.count + ' 句｜没接 ' + proactiveMiss + ' 次');
  }

  if (!p.speak) { proactiveArm(p.waitMs); return; }
  await proactiveSpeak(p.kind);
}

/* 瞥一眼屏幕，拿回一句「他在干嘛」（C 档，cfg.proactiveLook）。
 *
 * 三条边界，缺一条就不该做这件事：
 *   1. 默认关。这是唯一会把老大屏幕发出去的功能，开关必须是他自己按的。
 *   2. **不落盘**：走 screenGrab + vision.ask({image})，不经过 shot.capture()。
 *      那一份是给 screenshot 工具用的（图是老大让它截的），这条不是。
 *   3. 任何一步失败都返回空串，不抛、不打红字 —— 看不到就照常说话，
 *      不能因为「没看清屏幕」把这一句也憋回去。
 *
 * 花的是真钱（一次 flash 视觉调用），所以跟着 proactiveModel 一起关：
 * 句子走台词池时用不上画面，白看。 */
async function proactivePeek() {
  /* 开关关着就一步都不走，也不留记录 —— 否则诊断里永远是「上次：开关是关的」，纯噪音。 */
  if (cfg.proactiveLook !== true) return '';
  const r = await peekOnce();
  proactiveLastPeek = { at: Date.now(), ok: r.ok, seen: r.seen || '', why: r.why || '' };
  if (!r.ok) console.log('[proactive] 没看成：' + (r.why || '原因不明'));
  else if (!r.seen) console.log('[proactive] 看了，但没认出你在做什么');
  else console.log('[proactive] 瞥了一眼：' + r.seen);
  return r.ok ? (r.seen || '') : '';
}

/* 真去看一眼。把「看到什么」和「为什么没看到」分开回 ——
   上层要拿这两个写诊断行；一律返回空串就永远说不清卡在哪。 */
async function peekOnce() {
  if (cfg.proactiveModel === false) return { ok: false, why: '句子走台词池，用不上画面' };
  if (typeof screenGrab !== 'function') return { ok: false, why: '截图后端没初始化' };
  const m = dsai.model();
  const meta = dsai.modelMeta(m);
  const k = dsai.keyForModel(m);
  if (!k || !k.key) {
    return {
      ok: false,
      why: k && k.source === 'broken'
        ? '本地存的 ' + meta.providerLabel + ' key 解不开（换过机器？）'
        : '没有 ' + meta.providerLabel + ' 的 API key',
    };
  }

  let buf = null;
  try {
    /* 1280 宽够了：服务端反正会缩，主动搭话要的是「在干嘛」，不是认小字。 */
    const r = await screenGrab({ index: 0, maxWidth: 1280 });
    if (!r || !r.ok || !Buffer.isBuffer(r.png) || !r.png.length) {
      return { ok: false, why: '抓屏失败：' + ((r && r.text) || '返回形状不对') };
    }
    buf = r.png;
  } catch (e) {
    return { ok: false, why: '抓屏抛错：' + ((e && e.message) || e) };
  }

  try {
    const v = await agentVision.ask({
      image: buf,
      question: proactive.peekQuestion(),
      key: k.key,
      provider: meta.provider,
      model: meta.id,
      timeoutMs: 20000,          // 主动搭话等不了 60 秒
    });
    if (!v || !v.ok) return { ok: false, why: '看图失败：' + ((v && v.text) || '原因不明') };
    const seen = proactive.cleanPeek(v.text);
    return { ok: true, seen: seen, why: seen ? '' : '画面认不出你在做什么' };
  } catch (e) {
    return { ok: false, why: '看图抛错：' + ((e && e.message) || e) };
  }
}

async function proactiveSpeak(kind) {
  const mySeq = ++proactiveSeq;
  const now = Date.now();
  proactiveLastAt = now;
  proactiveToday.count++;
  const info = proactiveTalkInfo(kind, now);

  /* C 档：说话前先瞥一眼屏幕（默认关）。放在组完 info、调模型之前 ——
     这几秒里老大要是开口了，下面 mySeq 那道检查会让整轮作废，
     最多白花一次看图的钱，不会说出半截话。 */
  const peeked = await proactivePeek();
  if (mySeq !== proactiveSeq) {
    console.log('[proactive] 看屏幕那会儿老大开口了，这一轮不说了');
    return;
  }
  if (peeked) info.screen = peeked;

  let text = '';
  if (cfg.proactiveModel !== false) text = await proactiveAskModel(info);
  if (mySeq !== proactiveSeq) {                 // 想词期间老大开口了：这一轮作废
    console.log('[proactive] 这一轮被打断，不说了');
    return;
  }
  if (!text) text = proactive.pickLine(kind, { avoid: info.avoid });   // 兜底台词池
  text = proactive.cleanSay(text);

  /* 她不想说 —— 这是设计里就给她的权利，不是失败 */
  if (!text) {
    console.log('[proactive] 这一轮她不想说，20 分钟后再看');
    proactiveArm(20 * 60000);
    return;
  }

  if (kind === 'greet_morning' || kind === 'greet_night') proactiveToday.greeted = kind;
  proactiveSaid.push(text);
  while (proactiveSaid.length > 12) proactiveSaid.shift();
  proactivePending = { text: text, at: Date.now() };
  console.log('[proactive] 开口（' + kind + '）：' + text);

  touchActivity();          // 先收掉手上的闲置演出：不能一边换装一边说话
  voiceSilence();           // 上一句还在念就别叠上去
  pushHistory('assistant', text);
  try {
    await bubbleStart();
    bubbleDone(text, false);
  } catch (e) {
    console.error('[proactive] 气泡没出来：' + ((e && e.message) || e));
  }
  if (cfg.voice !== false) voiceSay(text);

  proactiveDueAt = proactive.nextDueAt({
    lastUserAt: proactiveLastUserAt,
    lastProactiveAt: proactiveLastAt,
    missStreak: proactiveMiss,
    range: proactiveRange(),
  });
  proactiveArm(proactiveDueAt - Date.now());
}

/* 主动轮的 system：人格 → 她记得的事 → 「这会儿你也能自己动手」。
 *
 * 为什么还是**不给完整的基础契约**：那几条讲的几乎全是「老大问了你该怎么查」
 * 「不许反问、先搜一轮」这类规矩，在没人问的场景里一句都对不上 —— 喂进去只会把她
 * 摆成「等着被提问」的姿势。所以只用 dsai.proactiveToolHint() 补最短的一段：
 * 能搜、搜只有什么目的、没搜到不许装作搜到。
 * （工具本身怎么用不用在这儿教：tools 数组里的 description 已经写全了。） */
function proactiveSystem(info) {
  return dsai.persona() + (mem ? mem.promptBlock() : '') + dsai.proactiveToolHint();
}

/* 只喂「还算同一段对话」的最近几条。原来是无条件 slice(-4)：
 * 桌宠常年挂着，昨天半夜那四句今早还在 history 里，于是今天头一句就
 * 接着昨天的原话往下说 —— 她会以为那是刚才。 */
function proactiveHistory() {
  const out = [];
  const tail = proactive.freshTurns(history, PROACTIVE_HISTORY_TAIL, Date.now(), proactive.P.FRESH);
  for (const h of tail) {
    if (!h || !h.content) continue;
    out.push({ role: h.role === 'assistant' ? 'assistant' : 'user', content: String(h.content) });
  }
  return out;
}

/* 整份请求（system + history + 那一句「该你开口了」）。
 * 真跑的时候**不用它** —— runTurn 要 system 和 history 分开给，工具往返得由它自己
 * 往中间插。留着是给自检和「她现在为什么不说」看的：那是人肉核对提示词用的。 */
function proactiveMessages(info) {
  const out = [{ role: 'system', content: proactiveSystem(info) }];
  for (const h of proactiveHistory()) out.push(h);
  out.push({ role: 'user', content: dsai.proactivePrompt(info) });
  return out;
}

/* 问出那一句话 —— 允许她自己先动一次手（搜一下），再开口。
 *
 * 为什么走 agentLoop.runTurn，而不是像以前那样裸调一次模型：她要搜，就得有
 * 「要工具 → 拿到结果 → 再说」这个往返，而那套循环里的护栏（时间预算、收口轮、
 * 工具往返不流进历史）**每一条主动轮同样需要**。自己再写一遍只会漏掉其中几条，
 * 而且是在没人看着的时候漏。
 *
 * 失败一律 resolve('')，让调用方走台词池兜底：主动说句话失败不该在控制台留一屏
 * 红字，更不该让老大看到「出错了」。 */
function proactiveAskModel(info) {
  const m = dsai.model();
  const k = dsai.keyForModel(m);
  if (!k.key) return Promise.resolve('');
  if (chatBusy || compacting) return Promise.resolve('');   // 别掐别人的请求

  proactiveBusy = true;
  const ctrl = { cancelled: false };
  proactiveCtrl = ctrl;
  /* 给 runTurn 一根自己的信号线。老大一开口，proactiveCancel() 会调 dsai.abort()
   * 掐掉**正在飞的那次 HTTP 请求**，但那管不到循环本身 —— 她可能正卡在第 2 步，
   * 或者刚拿到搜索结果准备开口。这根线负责让循环也知道别往下走了。 */
  const ac = new AbortController();
  ctrl.abort = () => { try { ac.abort(); } catch (e) { /* 已经断了 */ } };

  const settle = () => {
    proactiveBusy = false;
    if (proactiveCtrl === ctrl) proactiveCtrl = null;
  };

  /* 一次模型调用。主动轮**不上屏**：中间那些「我搜一下」一个字都不该冒出来，
   * 只认最后那句（它由 proactiveSpeak 那里统一出气泡）。 */
  const ask = (req) => new Promise((resolve) => {
    const toolRound = Array.isArray(req.tools) && req.tools.length > 0;
    dsai.stream({
      apiKey: k.key,
      model: m,
      messages: req.messages,
      tools: toolRound ? req.tools : null,
      maxTokens: toolRound ? PROACTIVE_TOOL_MAX_TOKENS : PROACTIVE_MAX_TOKENS,
      onDelta: () => {},
      onDone: (res) => resolve({
        text: res.text, toolCalls: res.toolCalls, aborted: res.aborted,
        truncated: !!res.truncated,      // 被 max_tokens 掐断的，交给 loop 处置
      }),
      onFail: (err) => resolve({
        /* 带上已经吐出来的正文：撞硬闸时那半句要不要用，由下面 aborted 那道判断 ——
           在这儿直接扔掉就等于「刚说完又被抹掉」。 */
        text: (err && err.text) || '', toolCalls: [], aborted: !!(err && err.code === 'abort'), error: err,
      }),
    });
  });

  return agentLoop.runTurn({
    ask: ask,
    system: proactiveSystem(info),
    history: proactiveHistory(),
    toolAllow: PROACTIVE_TOOLS,
    maxSteps: PROACTIVE_MAX_STEPS,
    timeoutMs: PROACTIVE_MODEL_TIMEOUT,
    signal: ac.signal,
    /* 故意不传 approve：白名单那两样都不需要审批。真要是以后有人加了要审批的工具
     * 又漏进白名单，tools 那边是 fail closed —— 按拒绝处理，不会挂在那儿等一个
     * 没人会点的框。 */
    onEvent: (kind, p) => {
      if (kind === 'tool:start') {
        console.log('[proactive] 她自己动手了：' + p.name + ' ' + String(p.args || '').slice(0, 80));
      } else if (kind === 'tool:done') {
        console.log('[proactive] 这一步' + (p.ok ? '成了' : '没成') + '：' + p.name);
      } else if (kind === 'tool:note') {
        console.log('[proactive] ' + p.text);
      }
    },
  }).then((out) => {
    settle();
    if (ctrl.cancelled || !out) return '';
    /* 被时间掐断 / 被老大打断：半句话在主动轮里**比没有更糟** —— 她开口就是一句
     * 没头没尾的东西，老大还得猜她想说什么。 */
    if (out.aborted) return '';
    /* ⚠ exhausted 时 runTurn 交出来的是那句「这事儿绕了好几圈还没办完，老大你再给
     * 我说细点？」—— 那是别人问她、她答不上来时的兜底。主动轮要是发出去，就成了
     * 一句没头没脑的抱怨。宁可这一轮不说，让台词池兜底。 */
    if (out.exhausted) return '';
    return String(out.text || '');
  }).catch((e) => {
    settle();
    console.log('[proactive] 想词出错：' + ((e && e.message) || e));
    return '';
  });
}

/* -- 菜单：右键 / 托盘共用一份 ------------------------------------------- */
function proactiveMenuItems() {
  const on = cfg.proactive !== false;
  const idleMin = Math.max(1, Math.round(Number(cfg.proactiveIdleMin) || 10));
  const maxN = proactiveMaxN();
  const idleOpts = [5, 10, 20, 45];
  const maxOpts = [3, 6, 10, 20, 0];          // 0 = 不限
  const maxLabel = (x) => (x > 0 ? x + ' 句' : '不限（说多少都行）');
  const radio = (label, checked, click) => ({ label: label, type: 'radio', checked: checked, click: click });

  const idleItems = idleOpts.map((m) => radio(m + ' 分钟没人理', idleMin === m, () => setProactiveIdle(m)));
  if (idleOpts.indexOf(idleMin) < 0) idleItems.unshift(radio(idleMin + ' 分钟（配置文件里的）', true, () => {}));
  const maxItems = maxOpts.map((x) => radio(maxLabel(x), maxN === x, () => setProactiveMax(x)));
  if (maxOpts.indexOf(maxN) < 0) maxItems.unshift(radio(maxLabel(maxN) + '（配置文件里的）', true, () => {}));

  return [
    { type: 'separator' },
    { label: '没事自己来说两句', type: 'checkbox', checked: on, click: (mi) => setProactiveOn(mi.checked) },
    { label: '多闲才开口', enabled: on, submenu: idleItems },
    { label: '一天最多说', enabled: on, submenu: maxItems },
    {
      label: '句子让她自己想',
      type: 'checkbox',
      enabled: on,
      checked: cfg.proactiveModel !== false,
      click: (mi) => { saveCfg({ proactiveModel: !!mi.checked }); refreshTray(); },
    },
    {
      label: '说话前瞥一眼屏幕',
      type: 'checkbox',
      /* 句子走台词池时没地方用画面，所以跟着 proactiveModel 一起灰掉 */
      enabled: on && cfg.proactiveModel !== false,
      checked: cfg.proactiveLook === true,          // 默认关，别写成 !cfg.x
      click: (mi) => setProactiveLook(!!mi.checked),
    },
    { label: '现在就说一句试试', enabled: on, click: () => proactiveTryNow() },
    { label: '她现在为什么不说', click: () => proactiveWhy() },
  ];
}

function setProactiveOn(v) {
  const on = !!v;
  saveCfg({ proactive: on });
  if (!on) { proactiveStop(); proactiveCancel('总开关关了'); }
  else noteUserActivity();                 // 从这一刻重新数
  refreshTray();
  console.log('[proactive] 主动搭话：' + (on ? '开' : '关'));
  if (cfg.voice !== false) voiceSay(on ? '好，那我没事就来烦你两句。' : '好，那我不吵你了，有事叫我。');
}

/* 这个开关一按，她的屏幕就会被发到当前选的服务商（DeepSeek / OpenAI）去认（不是本地识别）。
   所以不能让它只在菜单里悄悄翻个面 —— 按下这一刻要说出来。 */
function setProactiveLook(v) {
  const on = !!v;
  saveCfg({ proactiveLook: on });
  refreshTray();
  console.log('[proactive] 说话前看屏幕：' + (on ? '开（截图不落盘，图会发到上游识别）' : '关'));
  if (cfg.voice !== false) {
    voiceSay(on ? '那我开口前先瞥一眼你在干嘛。' : '好，我以后不看你屏幕了。');
  }
}

function setProactiveIdle(min) {
  const m = Math.max(1, Math.round(Number(min) || 10));
  saveCfg({ proactiveIdleMin: m });
  noteUserActivity();                      // 阈值改了，起点也重算
  refreshTray();
  console.log('[proactive] 静默阈值：' + m + ' 分钟');
}

function setProactiveMax(n) {
  /* 0 是「不限」，所以不能用 || 默认值 —— 那也会把 0 顶成 10 */
  const m = Math.max(0, Math.round(Number(n) || 0));
  saveCfg({ proactiveMaxPerDay: m });
  refreshTray();
  console.log('[proactive] 一天最多说：' + (m > 0 ? m + ' 句' : '不限'));
}

/* 菜单里「现在就说一句试试」：不看静默、不看次数（他手点了就是想听），
   但该走的闸照走 —— 正忙 / 审批挂着时还是不插嘴，控制台会说明原因。 */
function proactiveTryNow() {
  if (chatBusy) { saySend('say:state', { note: '她还在说上一句' }); return; }
  proactiveMiss = 0;
  proactiveDueAt = 0;
  proactiveArm(1200);
}

/* 这套东西最难受的不是「她不说」，是「她不说而且不知道为什么」—— 那只能怀疑坏了。
   所以把每道闸的当前值摊开给老大看，一次点开就知道卡在哪。 */
const PROACTIVE_WHY = {
  off: '主动搭话的总开关是关的',
  busy: '这会儿不该插嘴（下面列了是谁挡着）',
  quiet: '在静音时段里 —— 只动手，不动嘴',
  limit: '今天的句数说满了，过了零点再说',
  giveup: '连着好几次没人接 —— 她说好不问了，你主动找她说话才重新算',
  too_soon: '静默还没够久，还没到点',
  ok: '其实现在就能说',
};

const PROACTIVE_BUSY_WHY = {
  chat: '她正在跟老大说话（或正在想词）',
  approval: '审批正挂在气泡上（这时候开口会把审批顶掉）',
  input: '输入条还开着',
  voice: '上一句的语音还在响',
  idlePlaying: '她正自己玩着（换装 / 动作演到一半）',
  hidden: '她的窗口没显示出来',
};

/* 只说「开」没用：开了之后到底看没看成、看到什么、什么时候看的，
   全在那条静默返回的路上。不摊开，老大就只能靠猜 —— 他确实猜过一次了。 */
function proactiveLookLine() {
  if (cfg.proactiveLook !== true) return '关';
  if (cfg.proactiveModel === false) return '开着（但句子走台词池，用不上）';
  const p = proactiveLastPeek;
  if (!p) return '开；还没瞥过（她这之后还没主动开过口）';
  const ago = proactive.agoText(p.at, Date.now());
  if (!p.ok) return '开；上次没看成（' + ago + '）：' + p.why;
  if (!p.seen) return '开；上次瞥了但没认出你在做什么（' + ago + '），那一句没提屏幕';
  return '开；上次瞥了一眼（' + ago + '）看到：' + p.seen;
}

function proactiveWhyText() {
  const now = Date.now();
  const c = proactiveCtx(now);
  const p = proactive.plan(c);
  const min = (ms) => Math.round((Number(ms) || 0) / 60000);
  const idleMin = Math.max(1, Number(cfg.proactiveIdleMin) || 10);
  const busyOn = Object.keys(c.busy).filter((k) => c.busy[k]);
  const idleSec = Math.round(systemIdleSec());
  const lines = [];
  lines.push(p.speak
    ? '现在可以开口（' + p.kind + '）'
    : '现在不会开口：' + (PROACTIVE_WHY[p.why] || p.why));
  lines.push('');
  lines.push('· 静默了 ' + min(c.now - c.lastUserAt) + ' 分钟；阈值 ' + idleMin + ' 分钟（实际 '
    + Math.round(idleMin * 0.8) + '~' + Math.round(idleMin * 1.5) + ' 分钟之间随机）');
  lines.push('· 最早开口时刻：' + (proactiveDueAt ? new Date(proactiveDueAt).toTimeString().slice(0, 5) : '未定')
    + (proactiveDueAt > c.now ? '（还有 ' + min(proactiveDueAt - c.now) + ' 分钟）' : ''));
  lines.push('· 今天说了 ' + c.todayCount + (c.maxPerDay > 0 ? ' / ' + c.maxPerDay + ' 句' : ' 句（不限）'));
  lines.push('· 上一条没人接：' + c.missStreak + ' 次'
    + (c.missStreak >= proactive.P.MISS_GIVEUP
      ? '（连着 ' + proactive.P.MISS_GIVEUP + ' 次了：她现在不开口，等你主动找她说句话才重新开始）' : ''));
  lines.push('· 静音时段：' + (Array.isArray(c.quiet) ? c.quiet.join(' ~ ') : '?') + ' 点');
  lines.push('· 系统空闲 ' + idleSec + ' 秒'
    + (idleSec >= 90 ? '（人不在键盘前，这几句不算没接）' : ''));
  lines.push('· 说话前看屏幕：' + proactiveLookLine());
  if (busyOn.length) {
    lines.push('');
    lines.push('正在挡着她的：');
    for (const k of busyOn) lines.push('  - ' + (PROACTIVE_BUSY_WHY[k] || k));
  }
  return { speak: p.speak, why: p.why, lines: lines };
}

/* 菜单项：点开就把上面那份文本弹出来。真正的判断全在 proactiveWhyText 里，
   所以 probe 能直接调它自检 —— 诊断自己坏了才是最尴尬的。 */
function proactiveWhy() {
  if (!win || win.isDestroyed()) return;
  const r = proactiveWhyText();
  dialog.showMessageBox(win, {
    type: 'info',
    title: '她现在为什么不说',
    message: r.speak ? '可以开口' : '暂时不说',
    detail: r.lines.join('\n'),
    buttons: ['知道了'],
    noLink: true,
  }).catch(() => {});
}

/* --proactive-probe：主动搭话专项自检（不联网、不落盘、不出声）
 * 判断那一半直接拿 proactive.plan 打八枪 —— 等真实时间要几个小时，压不动；
 * 最后一枪真开一次口（走本地台词池），证明「气泡 → 打字机 → 收尾」这条真路是通的。
 * 单测只能证明判断对不对，证明不了 bubbleDone 到底有没有落到屏幕上。 */
async function runProactiveProbe() {
  cfg.voice = false;
  cfg.proactiveModel = false;          // 自检不联网、不花钱
  console.log('[proactive-probe] 开始（不联网、不出声）');
  const now = Date.now();
  const base = {
    enabled: true, now: now, lastUserAt: now - 20 * 60000, dueAt: now - 1, hour: 14,
    todayCount: 0, maxPerDay: 10, missStreak: 0, quiet: proactive.P.QUIET,
    greetedToday: false, rng: () => 0.5,
  };
  const cases = [
    ['静默 20 分钟，什么都不挡', {}, true],
    ['她正在跟老大说话', { busy: { chat: true } }],
    ['审批挂在气泡上', { busy: { approval: true } }],
    ['输入条正开着', { busy: { input: true } }],
    ['凌晨三点', { hour: 3 }],
    ['今天已经说满 10 句', { todayCount: 10 }],
    ['连着三次没人接 → 真不说了（等你主动找她）', { missStreak: 3 }],
    ['三次没接之后老大说了句话（重置）→ 又能说', { missStreak: 0 }, true],
    ['上限设成不限（0）、已经说了 99 句 → 照说', { todayCount: 99, maxPerDay: 0 }, true],
    ['上限 3 句、今天正好说了 3 句 → 还是挡住', { todayCount: 3, maxPerDay: 3 }],
    ['还差 5 分钟才到点', { dueAt: now + 5 * 60000 }],
  ];
  let pass = 0;
  for (let i = 0; i < cases.length; i++) {
    const name = cases[i][0];
    const p = proactive.plan(Object.assign({}, base, cases[i][1]));
    const want = cases[i][2] === true;                       // 只有第一枪该开口
    const good = p.speak === want;
    if (good) pass++;
    console.log('[proactive-probe] ' + (good ? 'pass ' : 'FAIL ') + (i + 1) + '. ' + name + ' → '
      + (p.speak ? '开口（' + p.kind + '）' : '不说（' + p.why + '，' + Math.round(p.waitMs / 1000) + ' 秒后再看）'));
  }
  console.log('[proactive-probe] 判断 ' + pass + '/' + cases.length);

  /* cfg.proactiveMaxPerDay 的读法单独验一遍：'' 和 0 必须分得清。
     Number('') 也是 0 —— 手改成空串就悄悄变成「不限」，这种降级最难发现。 */
  {
    const saved = cfg.proactiveMaxPerDay;
    const maxCases = [[undefined, 10], [null, 10], ['', 10], [0, 0], ['0', 0], [3, 3], [-2, 0], ['abc', 10], [2.6, 3]];
    const wrong = maxCases.filter(([v, want]) => { cfg.proactiveMaxPerDay = v; return proactiveMaxN() !== want; });
    cfg.proactiveMaxPerDay = saved;
    const okMax = wrong.length === 0;
    if (!okMax) pass = -1;
    console.log('[proactive-probe] ' + (okMax ? 'pass ' : 'FAIL ')
      + '· 一天上限的读法（空串 / 0 / 负数 / 写坏）：'
      + (okMax ? '全对' : wrong.map(([v, w]) => JSON.stringify(v) + ' 该是 ' + w).join('、')));
  }

  /* 菜单里那个「不限」真的在不在。MENUCHECK 数的是顶层项，子菜单它看不见 ——
     少了这一项，老大点开菜单只会以为自己看错了。顺带验「勾恰好一个」。 */
  {
    const menu = proactiveMenuItems();
    const maxItem = menu.filter((m) => m.label === '一天最多说')[0];
    const subs = (maxItem && Array.isArray(maxItem.submenu)) ? maxItem.submenu : [];
    const labels = subs.map((m) => m.label);
    const okMenu = labels.indexOf('不限（说多少都行）') >= 0
      && subs.filter((m) => m.checked).length === 1;
    if (!okMenu) pass = -1;
    console.log('[proactive-probe] ' + (okMenu ? 'pass ' : 'FAIL ')
      + '· 菜单「一天最多说」' + subs.length + ' 项：' + labels.join(' / '));
  }

  proactiveMiss = 0;
  proactiveDueAt = 0;
  proactiveLastUserAt = Date.now() - 20 * 60000;
  proactiveToday = { day: proactive.dayKey(Date.now()), count: 0, greeted: '' };
  console.log('[proactive-probe] ① 直接开口一次（本地台词池）…');
  await proactiveSpeak('ambient');

  /* ② 定时器那条路：模拟「老大刚有动静 → 静默到点 → 自己开口」。
     这几根线接错了不会报错，只会表现为「她永远不主动说话」，
     所以必须真让 setTimeout 跑一轮。 */
  const ticksBefore = proactiveTicks;
  const saidBefore = proactiveSaid.length;
  proactiveMiss = 0;
  proactiveToday.count = 0;
  proactiveLastUserAt = Date.now() - 60 * 1000;
  proactiveDueAt = 0;
  console.log('[proactive-probe] ② 让定时器自己走一轮（1.5 秒后判定）…');
  proactiveArm(1500);
  await new Promise((r) => setTimeout(r, 6000));

  const ticked = proactiveTicks - ticksBefore;
  const spoke = proactiveSaid.length - saidBefore;
  const okTimer = ticked >= 1 && spoke >= 1;
  if (!okTimer) pass = -1;
  console.log('[proactive-probe] ' + (okTimer ? 'pass ' : 'FAIL ')
    + '9. 定时器那条路：判定跑了 ' + ticked + ' 次，开口 ' + spoke + ' 次');

  /* ③ 拼一遍送给模型的 messages，只看形状（不联网、不花钱）。
     这一步挡的是「忘给 system」「最后一句话不是【自主开口】」这类低级错 ——
     它们不会报错，只会让她开口时一本正经地答非所问。 */
  const msgs = proactiveMessages({ kind: 'long_silence', minutes: 20, lastUserLine: '这个 bug 明天再看', avoid: [] });
  const sysLen = (msgs[0] && msgs[0].content || '').length;
  const lastMsg = msgs[msgs.length - 1] || { content: '' };
  const okMsgs = msgs[0] && msgs[0].role === 'system' && sysLen > 200
    && lastMsg.role === 'user' && String(lastMsg.content).indexOf('【自主开口】') === 0
    && msgs.every((m) => m && typeof m.content === 'string' && m.content);
  /* 工具那一段：要**有**主动轮专用的那一小段，要**没有**完整的对话契约。
     前者缺了她不知道自己能搜（搜了也不会说、或者干脆不提）；后者混进来会把她
     摆成「等着被提问」的姿势 —— 那套基础契约讲的几乎全是回应式的规矩。
     这两句以前只打印不断言，于是「不小心把整段契约拼进 system」谁也发现不了。 */
  const sysTxt = String((msgs[0] && msgs[0].content) || '');
  const hasHint = sysTxt.indexOf('这会儿你也能自己动手') >= 0;
  const hasFullContract = sysTxt.indexOf('【基础契约】') >= 0;
  const okToolHint = hasHint && !hasFullContract;
  if (!okMsgs || !okToolHint) pass = -1;
  console.log('[proactive-probe] ' + ((okMsgs && okToolHint) ? 'pass ' : 'FAIL ')
    + '10. 送模型的消息形状：' + msgs.map((m) => m.role + '/' + m.content.length).join(' ')
    + '｜主动轮那段工具说明' + (hasHint ? '在' : '**缺了**')
    + '｜完整基础契约 ' + (hasFullContract ? '**混进来了（不该有）**' : '没混进来（对）'));

  /* ④ 诊断那条路自己也得能跑：它要是坏了，老大连「为什么不说」都问不出来。
     只验文本，不弹框（弹框会卡在这里等点确定）。 */
  const why = proactiveWhyText();
  const whyText = ((why && why.lines) || []).join('\n');
  const okWhy = !!(why && typeof why.speak === 'boolean'
    && whyText.indexOf('静默了') >= 0
    && whyText.indexOf('系统空闲') >= 0
    && whyText.indexOf('今天说了') >= 0);
  if (!okWhy) pass = -1;
  console.log('[proactive-probe] ' + (okWhy ? 'pass ' : 'FAIL ')
    + '11. 诊断能出话：' + ((why && why.lines) ? why.lines[0] : 'null'));

  /* ⑤ 瞥一眼屏幕（C 档）。开关关着时必须**一步都不走** ——
     这条最要紧：接反了就是老大以为关着、她照样在截图。 */
  /* ⚠️ 先把配置按成「关」再验：老大要是正开着这个功能，
     这一枪就会假红 —— 探针不能依赖他当前的开关状态。 */
  const lookBeforeOff = cfg.proactiveLook;
  cfg.proactiveLook = false;
  const peekOff = await proactivePeek();
  cfg.proactiveLook = lookBeforeOff;
  const okPeek = peekOff === '';
  if (!okPeek) pass = -1;
  console.log('[proactive-probe] ' + (okPeek ? 'pass ' : 'FAIL ')
    + '12. 看屏幕关着时一步都不走（你当前的设置：' + (lookBeforeOff === true ? '开' : '关')
    + '）→ 瞥了一眼拿到「' + peekOff + '」');

  /* ⑥ 那句话真的接得上：带 screen 拼一次提示词，看措辞在不在（纯函数，不联网）。
     少这一枪的话，screen 取到了却没塞进提示词，肉眼完全看不出来。 */
  const pmSaw = proactiveMessages({
    kind: 'long_silence', minutes: 20, lastUserLine: '这段跑不通', avoid: [], screen: '调试一个报错窗口',
  });
  const pmTxt = String((pmSaw[pmSaw.length - 1] || {}).content || '');
  const okSaw = pmTxt.indexOf('调试一个报错窗口') >= 0 && pmTxt.indexOf('不许念') >= 0;
  if (!okSaw) pass = -1;
  console.log('[proactive-probe] ' + (okSaw ? 'pass ' : 'FAIL ')
    + '13. 屏幕内容进了提示词：' + (pmTxt.indexOf('调试一个报错窗口') >= 0 ? '接上了' : '没接上'));

  /* ⑦ 真把开关按开走一遍（假抓屏 + 假看图，不联网、不花钱）。
     只验「关着不动」不够：开关打开后那条路要是断了，老大按下去毫无反应，
     只会以为这功能没用 —— 这种坏法一句话都不会报。 */
  const realGrab = screenGrab;
  const realAsk = agentVision.ask;
  const realKey = dsai.getApiKey;
  const realLook = cfg.proactiveLook;
  const realModel = cfg.proactiveModel;
  let peekedOn = '';
  try {
    screenGrab = async () => ({ ok: true, png: Buffer.from([137, 80, 78, 71]), width: 1, height: 1 });
    agentVision.ask = async () => ({ ok: true, text: '**他正在看一个报错窗口**' });
    dsai.getApiKey = () => ({ key: 'probe-not-a-real-key' });
    cfg.proactiveLook = true;
    cfg.proactiveModel = true;
    peekedOn = await proactivePeek();
  } catch (e) {
    peekedOn = '抛了：' + ((e && e.message) || e);
  } finally {
    screenGrab = realGrab;
    agentVision.ask = realAsk;
    dsai.getApiKey = realKey;
    cfg.proactiveLook = realLook;
    cfg.proactiveModel = realModel;
  }
  /* 顺带验了 cleanPeek 在这条真路上也接上了（假图里那对 ** 得被剥掉） */
  const okPeekOn = peekedOn === '他正在看一个报错窗口';
  if (!okPeekOn) pass = -1;
  console.log('[proactive-probe] ' + (okPeekOn ? 'pass ' : 'FAIL ')
    + '14. 开关打开真能拿到画面：' + JSON.stringify(peekedOn));

  /* ⑧ 时间感：昨天的事不能当成「刚说的」。
     这条坏起来最隐蔽 —— 她不报错、也不重复，只是把昨天的原话当话头接上，
     听起来就是「今天突然扯昨天」。两个来源分开验：
       原文是主因（history 无条件喂）  → 15、16 枪
       提示词是次因（模型没时间轴）    → 17 枪 */
  const realHistory = history;
  const tNow = Date.now();
  const YDAY = tNow - 26 * 3600 * 1000;
  try {
    /* 15. 只有昨天的话 → 原文不许递过去，只给「昨天」 */
    history = [
      { role: 'user', content: '那个 bug 明天再看', at: YDAY },
      { role: 'assistant', content: '好，先睡吧', at: YDAY + 40000 },
    ];
    const infoOld = proactiveTalkInfo('ambient', tNow);
    const okT1 = infoOld.lastUserLine === '' && infoOld.lastTalkAgo === '昨天';
    if (!okT1) pass = -1;
    console.log('[proactive-probe] ' + (okT1 ? 'pass ' : 'FAIL ')
      + '15. 昨晚那句不算话头：lastUserLine=' + JSON.stringify(infoOld.lastUserLine)
      + '，时间只给「' + infoOld.lastTalkAgo + '」');

    /* 16. 刚说的 → 原文照给（别为了防旧账，把正常的接话也掐了） */
    history = [{ role: 'user', content: '这段跑不通', at: tNow - 3 * 60000 }];
    const infoNew = proactiveTalkInfo('ambient', tNow);
    const okT2 = infoNew.lastUserLine === '这段跑不通' && infoNew.lastTalkAgo === '3 分钟前';
    if (!okT2) pass = -1;
    console.log('[proactive-probe] ' + (okT2 ? 'pass ' : 'FAIL ')
      + '16. 三分钟前那句照给：lastUserLine=' + JSON.stringify(infoNew.lastUserLine)
      + '，时间「' + infoNew.lastTalkAgo + '」');

    /* 17. 拼出来的 messages 到底带了什么：昨天的原文一条都不许进，
       而且提示词里必须明写「不是刚才」+ 禁掉「刚才」这个说法。 */
    history = [
      { role: 'user', content: '那个 bug 明天再看', at: YDAY },
      { role: 'assistant', content: '好，先睡吧', at: YDAY + 40000 },
    ];
    const msgsOld = proactiveMessages(proactiveTalkInfo('ambient', tNow));
    const body = msgsOld.map((m) => m.content).join('\n');
    const hasOld = body.indexOf('明天再看') >= 0 || body.indexOf('先睡吧') >= 0;
    const saidAgo = body.indexOf('不是刚才') >= 0;
    const ban = body.indexOf('不许用「刚才」') >= 0 || body.indexOf('不许用「刚才」「你刚说的」') >= 0;
    const okT3 = !hasOld && saidAgo && ban;
    if (!okT3) pass = -1;
    console.log('[proactive-probe] ' + (okT3 ? 'pass ' : 'FAIL ')
      + '17. 昨天的原文进没进提示词：' + (hasOld ? '进了（不对）' : '一条没进')
      + '｜明写「不是刚才」：' + (saidAgo ? '有' : '没有')
      + '｜禁掉「刚才」这个说法：' + (ban ? '有' : '没有'));

    /* 18. 反过来的那一半：今天聊过的照常进上下文，别把正常对话一起切了 */
    history = [
      { role: 'user', content: '那个 bug 明天再看', at: YDAY },
      { role: 'user', content: '今天这个接口又挂了', at: tNow - 4 * 60000 },
    ];
    const msgsMix = proactiveMessages(proactiveTalkInfo('ambient', tNow));
    const bodyMix = msgsMix.map((m) => m.content).join('\n');
    const okT4 = bodyMix.indexOf('今天这个接口又挂了') >= 0 && bodyMix.indexOf('明天再看') < 0;
    if (!okT4) pass = -1;
    console.log('[proactive-probe] ' + (okT4 ? 'pass ' : 'FAIL ')
      + '18. 昨天的进不来、今天的进得来：' + (okT4 ? '对' : '不对'));
  } finally {
    history = realHistory;
  }

  /* ⑨ 诊断行得留得下痕迹：老大「感觉她没看屏幕」时，能查的只有这一行。
     第 14 枪刚用假图跑过一次，proactiveLastPeek 里应该正好有那句。
     只验 ok 不够 —— 看到的那句话也在，才分得清「没看」和「看了没提」。 */
  const lookBefore = cfg.proactiveLook;
  const modelBefore = cfg.proactiveModel;   // 1984 行那次把它按成 false 了，这里得临时打开
  cfg.proactiveLook = true;
  cfg.proactiveModel = true;
  const lookLine = proactiveLookLine();
  cfg.proactiveLook = lookBefore;
  cfg.proactiveModel = modelBefore;
  const okLookLine = lookLine.indexOf('他正在看一个报错窗口') >= 0;
  if (!okLookLine) pass = -1;
  console.log('[proactive-probe] ' + (okLookLine ? 'pass ' : 'FAIL ')
    + '19. 诊断行留得下上次瞥到的内容：' + JSON.stringify(lookLine));

  const allOk = pass === cases.length;
  setTimeout(() => {
    console.log('[proactive-probe] 跑完' + (allOk ? '（全 pass）' : '（有 FAIL）') + '，退出');
    app.exit(allOk ? 0 : 1);
  }, 5000);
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

/* ask_user 等多久。比审批短：审批问的是"要不要"，他不回就什么都不发生；
 * 选择问的是"A 还是 B"，他不回她得**自己接着干**，不能把一整轮耗在等待上。
 * 两分钟足够一个在电脑前的人做选择；不在的人回来时她也已经按最合理的做了，
 * 并在结果里说清楚"这一步是我替你定的"。 */
const ASK_WAIT_MS = 2 * 60 * 1000;

/* 当前挂着的那一问。同一时刻只允许一个：
   要是并行两个，老大一句「给」到底批的是哪一条就说不清了。 */
let pendingApprove = null;   // { req, key, resolve, timer }
/* ask_user 挂起的那一问。和 pendingApprove 互斥：一轮里要么在等审批，
 * 要么在等选择，工具是串行跑的，不会同时出现。 */
let pendingAsk = null;       // { req, resolve, timer }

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

/* ------------------------------------------------------------ ask_user 挂起
 * 参考 ai-agent 的 ask_user：模型主动调用，这一轮停在半路等老大在输入条里回话，
 * 回答作为 tool 结果回到模型手里，循环继续 —— 和审批共用同一套气泡/输入条，
 * 但语义完全不同：审批是「允不允许」，这里是「A 还是 B」。
 */
function askUserQuestion(req) {
  /* 理论上不会和审批同时挂起（工具串行执行）；真撞上先把旧的收掉 */
  if (pendingApprove) settleApprove(false, '先回答这个问题');
  if (pendingAsk) settleAsk({ kind: 'aborted' }, '');

  /* 还没开问这一轮就已经被停了 / 超时了：不要再弹气泡、不要再等 */
  if (req.signal && req.signal.aborted) return Promise.resolve({ kind: 'aborted' });

  return new Promise((resolve) => {
    pendingAsk = { req, resolve, timer: null, onAbort: null };

    /* 1. 气泡里把问题钉住。带编号，老大回「1」就行 */
    bubbleAsk(askAnswer.formatQuestion(req.question, req.options));

    /* 2. 脚边输入条翻出来 —— 这是他唯一能回话的地方 */
    sayOpen().then(() => {
      if (!pendingAsk) return;
      saySend('say:state', { busy: true, ask: true, note: '回数字选一个，或直接说你的想法' });
    }).catch(() => {});

    /* 3. 这一轮被停 / 硬超时：立刻收掉这一问，不能干等自己的 2 分钟计时器 */
    if (req.signal && typeof req.signal.addEventListener === 'function') {
      pendingAsk.onAbort = () => settleAsk({ kind: 'aborted' }, '停下了');
      req.signal.addEventListener('abort', pendingAsk.onAbort, { once: true });
    }

    /* 4. 不能无限等：她正卡在 await 上，而这一轮还有活在后面 */
    pendingAsk.timer = setTimeout(() => {
      settleAsk({ kind: 'timeout', waitSeconds: Math.round(ASK_WAIT_MS / 1000) }, '没等到回话，我先按最合理的做');
    }, ASK_WAIT_MS);
  });
}

/* 结案：唯一 resolve 的出口。timer / abort 监听一定清、气泡一定解钉。 */
function settleAsk(answer, note) {
  const p = pendingAsk;
  if (!p) return false;
  pendingAsk = null;
  if (p.timer) { clearTimeout(p.timer); p.timer = null; }
  if (p.onAbort && p.req && p.req.signal) {
    try { p.req.signal.removeEventListener('abort', p.onAbort); } catch (e) { /* 已失效 */ }
  }
  bubbleAskEnd();
  saySend('say:state', { busy: true, ask: false, note: note || '' });
  try { p.resolve(answer || {}); } catch (e) { /* 已经没人在等了 */ }
  return true;
}

/* 老大说了一句话：正等着 ask_user 时，它就是回答。
 * 返回 null = 不是选择回答，照常当聊天发出去。
 * ⚠️ 看着像在选、但指不到任何一个选项时**不结案**，只提示重说。 */
function tryAnswerQuestion(text) {
  if (!pendingAsk) return null;
  const t = String(text == null ? '' : text).trim();
  const parsed = askAnswer.parseAnswer(t, pendingAsk.req.options, pendingAsk.req.allowMultiple);
  if (parsed.kind === 'empty') {
    saySend('say:state', { busy: true, ask: true, note: '回数字选一个，或直接说你的想法' });
    return { ok: false, reason: 'empty' };
  }
  if (parsed.kind === 'unclear') {
    const note = parsed.reason === 'multiple'
      ? '这是单选，回一个数字就行'
      : '没听出选哪个，回 1/2/3 或直接说';
    saySend('say:state', { busy: true, ask: true, note });
    return { ok: false, reason: 'unclear' };
  }
  const note = (parsed.kind === 'selected' || parsed.kind === 'mixed') ? '好，按这个来…'
    : parsed.kind === 'skip' ? '好，我自己看着办'
      : '好，按你说的来';
  settleAsk(parsed, note);
  return { ok: true, reason: 'answer' };
}

/* 一次完整的对话（可能含多次工具调用）。
 *
 * 之所以从 doChatSend 里拆出来：`say:submit` 会 await doChatSend，而老大的体验是
 * 「发出去 → 输入条立刻收起 → 答案在头顶气泡里慢慢冒」。如果这里 await 整轮，
 * 带工具的对话要等十秒输入条才收，那是行为退化。所以它被 fire-and-forget 掉。 */
async function agentTurn(o) {
  const { ctrl, key, model, activeNow, toChat, answering } = o;
  /* 这一轮开始时的模型/钥匙固定下来：万一老大中途在菜单里切了模型，
   * 正在跑的这轮不会出现「用 DeepSeek 的 key 去请求 GPT」这种错配。 */
  const turnModel = model || dsai.model();
  approveTrust = new Set();   // 新的一轮 = 重新开始问
  const sayNote = (s) => saySend('say:state', { busy: true, note: s });

  /* 这一轮正在播报的动作（工具名 + 参数抠出来的人话句），以及它是几时开始的。
     「几时开始」用来分辨快慢工具，见下面 tool:done 那段。 */
  let actNow = null;
  let actAt = 0;

  /* ---- 这一轮的 system 和「请求尾巴」----
   *
   * system 里只放**整个会话都不变**的东西：人设 / 情绪与工具规则 / 工作区 /
   * 长期记忆 / 项目规矩。时间、当轮提示、人格切换说明这些每轮都会变的，
   * 一律挪到 tailNote，由 agent/loop.js 追加在历史之后。
   *
   * 为什么：DeepSeek 的前缀缓存是逐字节比对的。system 里只要有一行每分钟都在变
   * （【现在】14:03），这一次请求和上一轮请求的公共前缀就断在那儿 ——
   * 后面那一大段历史一个字没变，却全部按未命中计费。参考 ai-agent 的
   * prompts/system.ts 第一条硬规则。tailNote 本来每轮都不同，断在尾巴上零代价。
   */
  const lastUserText = (() => {
    for (let i = history.length - 1; i >= 0; i--) {
      const h = history[i];
      if (h && h.role === 'user' && typeof h.content === 'string') return h.content;
    }
    return '';
  })();
  const stableBase = dsai.systemPrompt({
    active: activeNow,
    workspace: agentTools.getWorkspace(),
    includeNow: false,
  });
  /* 人格刚切换：点明一句，别让 history 里旧人格的话把新语气带跑 */
  const personaNote = personaSwitched
    ? '（人格刚切换过：从现在起严格按上面这套设定说话，别延续之前的语气。）'
    : '';
  personaSwitched = false;
  /* 她主动开口问的那句，如果老大这就回了 —— 点明一句。
     不点的话，history 里两边的话挨在一起，她很容易把自己刚才说的
     当成「老大说的」顺着接下去。 */
  const answeringNote = answering
    ? '（刚才那句「' + String(answering).slice(0, 40) + '」是**你自己**先开口问的，老大这句是在回你。）'
    : '';
  /* 下面两句只在匹配到具体说法时才非空，见 deepseek.js 的 seeHint / deliverHint */
  const seeNow = dsai.seeHint(lastUserText);
  const deliverNow = dsai.deliverHint(lastUserText);
  const systemText = stableBase + agentTools.projectRules() + (mem ? mem.promptBlock() : '');
  /* 开关打开的那一轮，明确告诉她「这次可以操作电脑」。只靠工具描述，
     小模型有时仍会回一句「我做不到」；这句话走 tailNote，不进 system。 */
  const computerNote = cfg.computerUse
    ? '（电脑操作已打开：要打开软件、切窗口、点按钮、填字，用 computer 工具；不要只用 run_command 猜命令，也不要直接说做不到。）'
    : '';
  const tailParts = [dsai.nowLine(), computerNote, personaNote, answeringNote, seeNow, deliverNow]
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const tailNote = tailParts.length
    ? '（这是系统提示，不是老大说的）\n' + tailParts.join('\n')
    : '';

  /* 诊断：这一轮 computer 到底发没发给模型。打开开关却「她不动」时，
     先看这一行就能分清是「工具没发出去」还是「模型没调用」。 */
  try {
    const hasComputer = agentTools.toApiTools().some((t) => t.function && t.function.name === 'computer');
    toolLog('TURN start computerUse=' + (agentTools.isComputerUseEnabled() ? 'on' : 'off') +
      ' computerTool=' + (hasComputer ? 'sent' : 'hidden'));
  } catch (e) { /* 诊断失败不影响对话 */ }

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
          model: turnModel,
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
      /* system 只放会话级常量；时间/当轮提示走 tailNote（见上面那一大段说明） */
      system: systemText,
      history: history,
      approve: askApprove,
      /* ask_user 的等待出口：接到脚边输入条（见 askUserQuestion） */
      askUser: askUserQuestion,
      /* 每轮追加在历史之后的系统提示：时间 + 人格切换 + 主动开口说明 + see/deliver 提示 */
      tailNote: tailNote,
      signal: ctrl.signal,
      onEvent: (kind, p) => {
        if (kind === 'tool:start') {
          /* 播报的是**真实动作**：工具名 + 参数里抠出来的对象（main.js / npm test / 搜索词）。
             以前这里是写死的「我去跑一下…」，没有信息量 —— 而且前端压根没接 note 字段，
             那几句话一个字都没显示过。 */
          /* 每个工具调用留一行日志。以前这条链路上**一处日志都没有** ——
             「她说做了但没做」翻车时，控制台什么都看不到，只能靠猜。
             有了这一行才能分清是「压根没调」还是「调了但失败」。 */
          console.log('[tool] → ' + p.name + ' ' + String(p.args || '').slice(0, 200));
          toolLog('→ ' + p.name + ' ' + String(p.args || '').slice(0, 600));
          actNow = actionLine.actLine(p.name, p.args);
          actAt = Date.now();

          sayNote(actNow.text + '…');
          bubbleAct(actNow.text);
        } else if (kind === 'tool:done') {
          console.log('[tool] ← ' + p.name + ' ' + (p.ok ? 'ok' : 'FAIL') + ' ' + String(p.text || '').slice(0, 200));
          toolLog('← ' + p.name + ' ' + (p.ok ? 'ok' : 'FAIL') + ' ' + String(p.text || '').slice(0, 1200));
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
          toolLog('· ' + String(p.text || '').slice(0, 600));
          const s = actionLine.clean(p.text, 60);
          if (s) { sayNote(s); bubbleAct(s); }
        }
      },
    });
  } finally {
    chatAbort = null;
    chatBusy = false;
    /* 兜底：万一循环是带着「还在等审批 / 等选择」的状态崩出来的，按取消收掉。
       留着的话气泡钉住不散，输入条也一直以为在等回答。 */
    if (pendingApprove) settleApprove(false, '');
    if (pendingAsk) settleAsk({ kind: 'aborted' }, '');
    saySend('say:state', { busy: false, ask: false });
    bubbleActEnd();                          // 干活那一行不能留在屏上
    /* 「只这次」的能力在这一轮结束就卸；「以后都用」保留到应用关闭 */
    if (capGateway) capGateway.detachEphemeral().catch(() => {});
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

  const turnModel = dsai.model();
  const k = dsai.keyForModel(turnModel);
  if (!k.key) return { ok: false, reason: 'nokey' };

  /* 她可能正自己凑过来想词：老大开口优先，立刻把她那一轮收回（不占 chatBusy 就是为了这一刻） */
  proactiveCancel('老大开口了');
  /* 她刚才主动问的那句，老大现在就是在回它 —— 先记下来：touchActivity(true) 会把 pending 清掉 */
  const answering = (proactivePending && Date.now() - proactivePending.at <= PROACTIVE_PENDING_WINDOW)
    ? String(proactivePending.text) : '';
  touchActivity(true);                      // 老大开口了：收起她手里自己玩的东西，重新计时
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
  agentTurn({ ctrl, key: k.key, model: turnModel, activeNow, toChat, answering }).catch((e) => {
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
    provider: s.provider,
    models: s.models.length,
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
      /* 有实时能力清单时模板用 [use:情绪名]，没清单时用 [mood:情绪名] ——
       * 不能再拿某一个字面量判「情绪规则在不在」，看段落标题。 */
      /【情绪标记规则|【你脸上的表情/.test(dsai.systemPrompt()),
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
  /* 窗口对象要是已经没了（被系统收掉 / 渲染崩溃后销毁），托盘这一下就是唯一的
     救命入口。以前这里直接 return —— 于是进程还在跑、点托盘却什么也不发生，
     看上去就是「她消失了，但还在运行」。 */
  if (!win || win.isDestroyed()) { winGuard.revive('tray-toggle'); refreshTray(); return; }
  if (win.isVisible()) { winGuard.markManualHide(true); win.hide(); }
  else { winGuard.markManualHide(false); win.showInactive(); }
  refreshTray();
}

function showWin() {
  if (!win || win.isDestroyed()) { winGuard.revive('showWin'); return; }
  if (!win.isVisible()) win.showInactive();
  /* 老大（或菜单）明确要她出来，那就不是"自己收的"，看门狗可以接管 */
  winGuard.markManualHide(false);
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

/* 工具日志：打包版没有控制台，「她到底调没调 computer / 调了报什么错」
 * 必须有个地方能翻。写在 userData/tool.log，菜单里可以直接打开。 */
let toolLogPath = null;
function toolLog(line) {
  try {
    if (!toolLogPath) toolLogPath = path.join(app.getPath('userData'), 'tool.log');
    fs.appendFileSync(toolLogPath, new Date().toISOString() + ' ' + String(line) + '\n', 'utf8');
  } catch (e) { /* 记日志失败不能反过来把对话搞挂 */ }
}

function openToolLog() {
  try {
    if (!toolLogPath) toolLogPath = path.join(app.getPath('userData'), 'tool.log');
    if (!fs.existsSync(toolLogPath)) fs.writeFileSync(toolLogPath, '', 'utf8');
    shell.openPath(toolLogPath);
  } catch (e) {
    console.error('[tool-log] 打不开日志：', e);
  }
}

/* 菜单里的「测试电脑操作」：不经过模型，直接跑一次 list_windows。
 * 用来把「模型没调用」和「PowerShell 桥没通」分开 —— 这两件事看起来都是「她没动」。 */
async function testComputerUse() {
  let r;
  try {
    r = await agentComputer.run({ action: 'list_windows' });
  } catch (e) {
    r = { ok: false, text: '跑测试时炸了：' + ((e && e.message) || e) };
  }
  const wins = (r && r.raw && Array.isArray(r.raw.windows)) ? r.raw.windows : [];
  const head = r && r.ok
    ? 'PowerShell 桥通了：能枚举窗口（' + wins.length + ' 个）'
    : 'PowerShell 桥没通';
  const detail = r && r.ok
    ? wins.slice(0, 12).map((w) => '[' + w.pid + '] ' + w.title).join('\n')
    : ((r && r.text) || '没有返回');
  toolLog('TEST computer list_windows ' + (r && r.ok ? 'ok' : 'FAIL') + ' ' + String(detail).slice(0, 1500));
  try {
    dialog.showMessageBox({
      type: r && r.ok ? 'info' : 'error',
      title: '电脑操作测试',
      message: head,
      detail: String(detail).slice(0, 1500),
      buttons: ['好'],
    });
  } catch (e) { /* 没有窗口环境时忽略 */ }
}

/* 操作电脑的总开关。打开后模型才看得见 computer 工具（tools.toApiTools 过滤），
 * 并且自动执行、不再逐次审批。关掉立刻收回。
 * ⚠️ 这是全自动模式：她可以点你屏幕上的任何东西、往任何输入框里打字。
 *    老大在菜单里自己按的开关，落盘记住；不想了再点一次。 */
function setComputerUse(on) {
  cfg.computerUse = !!on;
  saveCfg({ computerUse: cfg.computerUse });
  agentTools.setComputerUseEnabled(cfg.computerUse);
  refreshTray();
  console.log('[agent] 电脑操作：' + (cfg.computerUse ? '开' : '关'));
  /* 托盘提示也标上，免得开着自己忘了 */
  if (tray) tray.setToolTip(cfg.computerUse ? 'DS鲸鱼娘 · 电脑操作已开（鼠标/键盘）' : 'DS鲸鱼娘 · 鼠控版（桌面）');
  const said = cfg.computerUse
    ? '好，我可以用鼠标键盘了。你说要操作哪个软件，我直接来；随时在菜单里关掉。'
    : '好，鼠标键盘收回来了。';
  if (cfg.voice !== false) voiceSay(said);
  saySend('say:state', {
    note: cfg.computerUse ? '电脑操作已打开：她能点鼠标、打字、切窗口' : '电脑操作已关闭',
  });
  if (cfg.computerUse) bubbleAct('电脑操作已打开（全自动）');
}

function computerUseMenuItem() {
  return {
    label: '操作电脑（鼠标 / 键盘，全自动）',
    type: 'checkbox',
    checked: !!cfg.computerUse,
    click: (mi) => setComputerUse(mi.checked),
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
    { label: '语音监听（叫「大肥鱼」才理你）', type: 'checkbox', checked: !!cfg.voiceListen, click: (mi) => setVoiceListen(mi.checked) },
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

function pickModel(id) {
  const r = dsai.setModel(id);
  if (!r || !r.ok) return;
  const meta = dsai.modelMeta(r.model);
  const k = dsai.keyForModel(r.model);
  /* 切过去发现这把钥匙还没填：直接把对应那一栏翻出来，别让下一句话才报 nokey。 */
  if (!k.key) openKey(meta.provider === 'openai' ? 'gpt' : 'deepseek');
  refreshTray();
}

function modelMenuItem() {
  const cur = dsai.model();
  const meta = dsai.modelMeta(cur);
  const list = dsai.modelList();
  const current = list.filter((x) => x.provider === meta.provider);
  const others = Array.from(new Set(list.map((x) => x.provider)))
    .filter((p) => p !== meta.provider);

  /* 只把**当前服务商**的两个模型直接摆出来；另一家收在「切到 …」子菜单里。
   * 用普通菜单项 + ✓ 前缀，不用 radio：radio 在子菜单里可能没点就先画一个勾，
   * 看起来像「还没选就选好了」。 */
  const items = current.map((x) => ({
    label: (cur === x.id ? '✓ ' : '   ') + x.id + ' — ' + x.desc,
    click: () => pickModel(x.id),
  }));

  if (others.length) {
    items.push({ type: 'separator' });
    for (const p of others) {
      const models = list.filter((x) => x.provider === p);
      items.push({
        label: '切到 ' + models[0].providerLabel,
        submenu: models.map((x) => ({
          label: x.id + ' — ' + x.desc,
          click: () => pickModel(x.id),
        })),
      });
    }
  }

  return {
    label: '模型：' + meta.providerLabel + ' · ' + cur,
    submenu: items,
  };
}

function menuTemplate() {
  /* 右键只留「常用开关 + 叫她的入口」。
     表情 / 视图 / 按键表 / 面板 / 素材文件夹 / 关于 都是一次性动作，
     从托盘或热键进（老大明确说这些不要出现在右键列表里）。
     注意：删的是**入口**，不是能力 —— 她照旧自己挑表情动作，托盘里这些也都在。 */
  return [
    { label: '和她说句话…  Ctrl+Alt+K', click: sayOpen },
    { label: 'DeepSeek key…', click: () => openKey('deepseek') },
    { label: 'GPT key…', click: () => openKey('gpt') },
    modelMenuItem(),
    { type: 'separator' },
    { label: '鼠标穿透（锁定）', type: 'checkbox', checked: !!cfg.clickThrough, click: (mi) => setClickThrough(mi.checked) },
    { label: '始终置顶', type: 'checkbox', checked: !!cfg.alwaysOnTop, click: (mi) => setPin(mi.checked) },
    ...voiceMenuItems(),
    ...proactiveMenuItems(),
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
    computerUseMenuItem(),
    { label: '测试电脑操作（列窗口）…', click: testComputerUse },
    approveMenuItem(),
    { label: '退出', click: doQuit },
  ];
}

function showContextMenu(x, y) {
  if (!win) return;
  touchActivity(true);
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
    { label: 'DeepSeek key…', click: () => openKey('deepseek') },
    { label: 'GPT key…', click: () => openKey('gpt') },
    modelMenuItem(),
    { label: '设置 · 对话历史…', click: openChat },
    { label: '清空表情', click: () => sendCmd('clear') },
    { label: '复位视图', click: () => sendCmd('reset') },
    { label: '按键表', click: () => { showWin(); sendCmd('help'); } },
    { label: '显示 / 隐藏面板', click: () => { showWin(); sendCmd('panel'); } },
    { type: 'separator' },
    { label: '鼠标穿透（锁定）', type: 'checkbox', checked: !!cfg.clickThrough, click: (mi) => setClickThrough(mi.checked) },
    { label: '始终置顶', type: 'checkbox', checked: !!cfg.alwaysOnTop, click: (mi) => setPin(mi.checked) },
    ...voiceMenuItems(),
    ...proactiveMenuItems(),
    personaMenuItem(),
    { label: '大小', submenu: [380, 520, 720, 900].map((w) => ({ label: w + ' px', click: () => setWidth(w) })) },
    { type: 'separator' },
    workspaceMenuItem(),
    computerUseMenuItem(),
    { label: '测试电脑操作（列窗口）…', click: testComputerUse },
    { label: '打开工具日志', click: openToolLog },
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
  /* MCP 子进程要收掉，别留孤儿。app.exit() 不走 will-quit，
   * 所以启动时连的 my-websearch 也必须在这里主动收。 */
  if (capGateway) { try { capGateway.closeAll().catch(() => {}); } catch (e) { /* 忽略 */ } }
  if (mcpHub) { try { mcpHub.closeAll().catch(() => {}); } catch (e) { /* 忽略 */ } }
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
  touchActivity(true);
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
  touchActivity(true);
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
ipcMain.handle('chat:set-gpt-key', (_e, k) => dsai.saveGptKey(k));

/* ---- 「API Keys」小窗 ----
 * 往渲染层只回脱敏结果：明文 key 没有理由再跑一圈回到页面上。 */
function maskKey(raw) {
  const s = String(raw || '');
  if (!s) return '';
  return s.length <= 14 ? '已保存（' + s.length + ' 位）' : s.slice(0, 6) + '…' + s.slice(-4);
}

function keyStateNow() {
  const k = dsai.getApiKey();
  const st = dsai.state();
  const ds = st.deepseek || st;
  const raw = String(k.key || '');
  const g = dsai.getGptKey();
  const gst = dsai.gptState();
  return {
    hasKey: !!raw,
    keySource: k.source,          // env / file / none / broken
    masked: maskKey(raw),
    storage: ds.storage,          // dpapi / plain / none（始终是 DeepSeek 那一把）
    dataDir: st.dataDir,
    model: st.model,
    gpt: {
      hasKey: !!g.key,
      keySource: g.source,
      masked: maskKey(g.key),
      storage: gst.storage,       // dpapi / plain / none
    },
  };
}
ipcMain.handle('key:state', () => keyStateNow());
ipcMain.handle('key:save', (_e, v) => {
  const r = dsai.saveApiKey(v);   // 空串 = 删掉本机保存的那份
  return { ok: !!(r && r.ok), storage: r && r.storage, state: keyStateNow() };
});
ipcMain.handle('key:gpt-save', (_e, v) => {
  const r = dsai.saveGptKey(v);   // 空串 = 删掉本机保存的那份
  return { ok: !!(r && r.ok), storage: r && r.storage, state: keyStateNow() };
});
ipcMain.on('key:close', () => { if (keyWin && !keyWin.isDestroyed()) keyWin.hide(); });
ipcMain.handle('chat:set-model', (_e, m) => dsai.setModel(m));
ipcMain.handle('chat:send', (_e, text) => {
  /* 对话窗里打「给」/「1」也算回答 —— 老大可能正开着这个窗看历史。
     判不出/不涉及审批与选择时照常走 doChatSend（她忙的话会带回 reason:'busy'）。 */
  const ask = tryAnswerApprove(String(text == null ? '' : text));
  if (ask) return Promise.resolve(ask);
  const ans = tryAnswerQuestion(text);
  if (ans) return Promise.resolve(ans);
  return doChatSend(text);
});
ipcMain.handle('chat:clear', () => { chatReset(); return true; });
/* 点停要**两处都掐**：dsai.abort() 掐断正在飞的请求，
   chatAbort 掐断工具循环 —— 少了后者，她停完还会继续跑下一条命令。 */
ipcMain.on('chat:abort', () => {
  /* 正在等她点头 / 等老大选方案时按了停：这一问按「取消」结掉，
     不然那一轮会永远挂在 await 上。 */
  settleApprove(false, '停下了');
  settleAsk({ kind: 'aborted' }, '停下了');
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
ipcMain.on('desktop:say-open', () => { touchActivity(true); sayToggle(); });
ipcMain.on('say:close', () => sayHide());

/* ---------------------------------------------------- 语音监听 IPC
 * 页面只负责「录 + 断句 + 打包」，识别和判唤醒词都在这一层做：
 * key 在 config.json 里，下发给页面就等于把 key 给了页面。 */
ipcMain.on('asr:ready', () => {
  asrReady = true;
  if (cfg.voiceListen) asrCmd('on');
});

ipcMain.on('asr:state', (_e, st) => {
  const s = st || {};
  if (s.kind === 'stats') { asrLastStats = s; return; }   // 探针取样，不刷日志
  if (s.error) console.log('[asr] ' + s.error);
  else if (s.ok && s.sr) console.log('[asr] 麦克风开起来了：' + s.sr + 'Hz，每块 ' + Math.round(s.blockMs || 0) + 'ms');
});

ipcMain.on('asr:chunk', (_e, p) => {
  if (!cfg.voiceListen) return;
  const b64 = String((p && p.data) || '').trim();
  if (!b64) return;
  if (asrQueue.length >= ASR_QUEUE_MAX) asrQueue.shift();
  asrQueue.push(b64);
  pumpAsr();
});


ipcMain.handle('say:submit', async (_e, text) => {
  const t = String(text || '').trim();
  if (!t) return { ok: false, reason: 'empty' };
  /* 有且只有两件事会插队：她在等老大点头，或在等老大选方案。
     这句话当回答用，不进对话，也不收起输入条（他很可能要接着说下一句）。 */
  const ask = tryAnswerApprove(t);
  if (ask) return ask;
  const ans = tryAnswerQuestion(t);
  if (ans) return ans;
  const r = await doChatSend(t);
  if (r && r.ok) { sayHide(); return r; }        // 发出去了就收，回答去头顶气泡
  if (r && r.reason === 'nokey') {
    const prov = dsai.provider() === 'openai' ? 'gpt' : 'deepseek';
    setTimeout(() => openKey(prov), 160);    // 没 key：直接把当前模型那一栏翻出来
  }
  return r;
});

/* --------------------------------------------------------------- 启动 */
// 自检模式跳过单实例锁，否则你开着桌面版时就测不了
  const hasLock = (SMOKE || DIAG || PROBE || ASR_PROBE || MOOD_PROBE || IDLE_PROBE || MOTION_PROBE || POSE_PROBE || PROACTIVE_PROBE) ? true : app.requestSingleInstanceLock();
if (!hasLock) {
  app.exit(0);
} else {
  app.on('second-instance', () => { showWin(); });

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.ds.whale.desktop');
    loadCfg();

    /* 麦克风：输入条的「按住说话」要用 getUserMedia。Chromium 默认把请求挡回来，
       页面那边只会看到 NotAllowedError，而且看不出为什么 —— 这里显式放行。
       只放音频这一类，摄像头 / 通知 / 定位一律拒。 */
    try {
      const allow = (p) => /^(media|audioCapture|microphone)$/i.test(String(p == null ? '' : p));
      session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(allow(permission)));
      /* 有的版本走的是同步检查这条，两条都挂上才稳 */
      session.defaultSession.setPermissionCheckHandler((_wc, permission) => allow(permission));
    } catch (e) { console.log('[say] 麦克风权限钩子没挂上：' + ((e && e.message) || e)); }

    /* ---- 长期记忆：读回来 ----
     * 存 userData 而不是程序目录：打包成 exe 后程序目录可能不可写（装在 Program Files 里
     * 就是只读），而且升级覆盖安装时不该把记忆一起冲掉。
     * 路径和 config.json 同一个 userData，老大要手动看/删也方便。 */
    mem = agentMemory.createMemory({ dir: path.join(app.getPath('userData'), 'memory') });
    const memIn = mem.load();
    /* 把记忆体交给工具层 —— 她要能在对话里**自己**记东西（remember 工具）。
       放这儿而不是顶部 require 的时候，是因为记忆实例得等 userData 目录可用。 */
    agentTools.setMemoryBackend(mem);
    if (memIn.corrupt) console.log('[memory] 上次的记忆文件是坏的（已改名留证 *.bad-*），当新记忆启动 → ' + mem.file);
    else if (memIn.fresh) console.log('[memory] 第一次运行，还没有记忆（聊完第一句就会建）→ ' + mem.file);
    else console.log('[memory] 读回：要点 ' + memIn.points + ' 条 / 老大交代的 '
      + memIn.pins + ' 条 / 原文 ' + memIn.recent + ' 条 → ' + mem.file);
    /* 把上次最后几轮原文还原成对话历史，其余靠 promptBlock 里的要点顶上 */
    history = mem.recentSnapshot();

    /* 兜底：万一哪天多出别的退出路径（系统关机、强制退出、任务管理器之外的正常 quit），
     * 至少把内存里的东西同步写下去。压缩来不及做，但"存大的"也比"什么都没有"强。 */
    app.on('before-quit', () => {
      /* 真退出时先告诉看门狗松手，否则它会把 close 拦下来（它拦的是"意外关闭"） */
      winGuard.setQuitting(true);
      if (capGateway) { try { capGateway.closeAll().catch(() => {}); } catch (e) { /* 忽略 */ } }
      if (mcpHub) { try { mcpHub.closeAll().catch(() => {}); } catch (e) { /* 忽略 */ } }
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
    /* 抓屏函数先单独拎出来：主动搭话的「瞥一眼屏幕」（C 档）要复用它，
       但那条**不落盘**（见 proactivePeek）。screenshot 工具那条存盘是因为
       图是老大让它截的；她自作主张看的那一眼，不该在磁盘上留文件。 */
    const shotOpts = {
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
    };
    screenGrab = shotOpts.grab;
    agentTools.setShotBackend(agentShot.createShot(shotOpts));

    agentTools.setVisionBackend(async ({ filePath, question }) => {
      const m = dsai.model();
      const meta = dsai.modelMeta(m);
      const k = dsai.keyForModel(m);
      if (!k || !k.key) {
        return {
          ok: false,
          text: k && k.source === 'broken'
            ? '本地存的 ' + meta.providerLabel + ' key 解不开（换过机器/账户？），重新存一次再看图。'
            : '还没有 ' + meta.providerLabel + ' 的 API key，看不了图。',
        };
      }
      return agentVision.ask({ filePath, question, key: k.key, provider: meta.provider, model: meta.id });
    });

    /* 「在浏览器里打开这个网页」：走 Electron 的 shell.openExternal（默认浏览器），
     * 不经过 cmd / powershell，也不受 URL 里 & / % 的影响。 */
    agentTools.setOpenUrlBackend((url) => shell.openExternal(String(url)));

    /* 文档：PDF 文字层走 pdftotext / 隐藏 BrowserWindow；docx/pptx/xlsx 纯 Node 解 zip */
    agentTools.setDocumentPdfBackend((filePath) => agentPdfText.readPdfText(filePath));

    /* 能力目录 + 网关：
     *   · 目录小，find_capability 直接把短名单给主模型挑；
     *   · MCP 工具不进 tools 数组，装/卸不影响前缀缓存；
     *   · 按需挂载的子进程用 restricted_env，不带 API key。 */
    const capLocal = path.join(app.getPath('userData'), 'capabilities.local.json');
    const capTmp = path.join(app.getPath('userData'), 'capabilities-tmp');
    try { fs.mkdirSync(capTmp, { recursive: true }); } catch (e) { /* 忽略 */ }
    const capCatalog = new capCatalogLib.Catalog({ localPath: capLocal });
    /* 能力子进程要的 key：环境变量优先；OPENAI_API_KEY 还认 key 小窗里
     * 单独保存的 GPT key（secret.json，DPAPI）。其它 key 不从这里漏出去。 */
    const capEnv = (name) => {
      const n = String(name || '');
      if (!n) return '';
      if (process.env[n]) return process.env[n];
      if (/^OPENAI_(API_)?KEY$/i.test(n)) {
        const g = dsai.getGptKey();
        if (g.key) return g.key;
      }
      return '';
    };
    capGateway = new capGatewayLib.Gateway({
      catalog: capCatalog,
      onLog: (m) => console.log(m),
      envValue: capEnv,
      startClient: async (entry) => {
        /* 只把候选声明的 key 交给它，值从环境变量 / 本机 GPT key 取；不把整个
         * process.env 递给一个从网上找来的 server。缺 key 时明确报错，不进半死状态。 */
        const env = Object.assign({}, entry.env);
        const missing = [];
        for (const r of (Array.isArray(entry.requires) ? entry.requires : [])) {
          if (!r || !r.env) continue;
          const v = capEnv(r.env);
          if (v) env[r.env] = v;
          else if (!env[r.env]) missing.push(r.env);
        }
        if (missing.length) {
          throw new Error('缺少环境变量：' + missing.join('、') + '（配置后重启应用）');
        }
        const { McpClient } = require('./agent/mcp/client');
        const client = new McpClient({
          name: entry.id,
          command: entry.command,
          args: entry.args,
          env: env,
          cwd: capTmp,
          timeout_ms: entry.timeout_ms || 30000,
          restricted_env: true,
        }, { onLog: (m) => console.log(m) });
        const info = await client.start();
        return {
          tools: info.tools || [],
          callTool: (name, args) => client.callTool(name, args),
          close: () => client.close(),
        };
      },
    });
    agentTools.setCapabilityGateway(capGateway);

    /* 电脑操作：Node → PowerShell 固定脚本；总开关默认关，只有 cfg.computerUse 为真
     * 时 toApiTools 才会把 computer 工具发给模型。 */
    agentTools.setComputerBackend((req, opts) => agentComputer.run(req, opts));
    agentTools.setScreenInfoBackend(() => {
      const primary = screen.getPrimaryDisplay();
      return screen.getAllDisplays().map((d, i) => ({
        index: i + 1,
        bounds: { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
        workArea: {
          x: d.workArea.x, y: d.workArea.y,
          width: d.workArea.width, height: d.workArea.height,
        },
        scaleFactor: d.scaleFactor,
        size: { width: d.size.width, height: d.size.height },
        primary: d.id === primary.id,
      }));
    });
    agentTools.setComputerUseEnabled(!!cfg.computerUse);

    /* MCP 出事要留痕：打包版没有控制台，「web_search 悄悄回落成抓 bing」这件事
       在老大那儿的表现是「她又查不到了」，而开发这边一点声音都没有。
       所以除了 console，再往 userData 里落一份，下次怀疑直接翻文件。 */
    const logMcp = (msg) => {
      console.log(msg);
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'mcp.log'),
          new Date().toISOString() + '  ' + msg + '\n', 'utf8');
      } catch (e) { /* 记日志失败不能反过来把启动搞挂 */ }
    };

    /* MCP server 起在**别的进程**里，工具描述由它们自己声明。
       不 await：一个配坏的 server 有自己的超时，不该让它拖住整个启动。
       起来之后工具才进表 —— 在那之前模型只是少看见几个工具。 */
    agentMcp.boot({
      reservedNames: agentTools.TOOLS.map((t) => t.name),
      register: agentTools.registerDynamic,
      onLog: logMcp,
    }).then((hub) => {
      if (!hub) { logMcp('[mcp] 没起来，web_search 走内置的 bing/ddg'); return; }
      mcpHub = hub;
      /* 退出时把 MCP 子进程收掉。不能只指望"父进程没了、stdin 就 EOF、子进程自己退" ——
         那是子进程自觉，换了实现就不一定。实测 my-websearch 确实会自己退，
         但这里不能把清理寄托在别人的实现上。 */
      app.on('will-quit', () => { hub.closeAll().catch(() => {}); });
      /* 把 web_search 的**地基**换成 MCP 的 search。工具名和 description 一个字都没动，
         模型那边看不出区别，但底下走的是多引擎，而不是抓 bing 的 HTML 结果页。
         找不到 search（server 换了实现、或者根本没连上）就什么都不做，
         内置的 bing/ddg 兜底照旧。 */
      const st = hub.tools.find((t) => t && t.mcp && t.mcp.tool === 'search');
      if (!st) { logMcp('[mcp] 连上了但没有 search 工具，web_search 继续走内置 bing'); return; }
      /* 预热：第一次走 MCP 的搜索要 7~8 秒。慢的不是"搜"，是 MCP 那头的模块
         加载 / 引擎握手 / TLS 首次建连 —— 实测把预热换成单引擎也一样 6.7 秒，
         而第一次之后只要 1~2 秒。所以趁老大还没开口，先空跑一次把冷路径走掉。
         不 await（不能拖住启动），失败也无所谓。 */
      let warmup = st.handler({ query: '预热', limit: 1 }).catch(() => {});

      agentTools.setSearchBackend(async (a) => {
        /* 预热还没跑完就先等它。不等的话两次 tools/call 会在同一条 stdio 通道上
           排队，实测并发反而更慢（预热中搜索 10.3 秒，预热完再搜 1.3 秒）。
           只有「开机后马上开口」这一种情况会撞上，等它最多几秒。 */
        if (warmup) {
          const w = warmup;
          warmup = null;
          try { await w; } catch (e) { /* 预热失败不影响本次搜索 */ }
        }
        const r = await st.handler({ query: a.query, limit: a.limit });
        return { ok: !!(r && r.ok), text: String((r && r.text) || '') };
      });
      logMcp('[mcp] web_search 已改用 MCP 的 search 作后端（后台预热中）');
    }).catch((e) => logMcp('[mcp] 启动失败（不影响其它功能）：' + String((e && e.message) || e)));

    if (!fs.existsSync(path.join(WEB_ROOT, 'index.html'))) {
      dialog.showErrorBox('找不到渲染层', [
        '渲染层目录里没有 index.html：',
        '  ' + WEB_ROOT,
        '',
        '渲染层（含 Live2D 模型 model/c_0120）不随仓库分发，需要自己放到：',
        '  源码直跑 → ' + path.join(__dirname, '鼠控版网页'),
        '  打包后的 exe → 安装目录 resources 下的 鼠控版网页',
        '素材授权见 README 第七节（CC BY-NC-SA 4.0，禁止出售）。',
      ].join(String.fromCharCode(10)));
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
    /* 看门狗：每 5 秒确认「她该在的地方还有东西」。自检模式不起 —— 那些模式
       自己会建窗、关窗、重启，掺一脚只会互相添乱，还让测试结果不可信。 */
    if (!SMOKE && !DIAG && !PROBE && !MOOD_PROBE && !IDLE_PROBE && !MOTION_PROBE && !POSE_PROBE && !PROACTIVE_PROBE) {
      winGuard.start();
    }
    createBubbleWin();                      // 先建好藏着：第一次说话才不会丢开头几个字
    createSayWin();                         // 输入条也预建：唤出时不卡那一帧
    /* 语音监听是老大自己在菜单里按开的：重启之后应该还是开着。
       自检模式不碰麦克风（会亮灯，也会把一台机器的隐私面摊在测试里）。 */
    if (cfg.voiceListen && !SMOKE && !PROBE) {
      if (!mimoKeysReady()) {
        cfg.voiceListen = false;
        console.log('[asr] 上次开着语音监听，但 MiMo 的 key 是空的 —— 先关掉');
      } else {
        createAsrWin();
      }
    }
    touchActivity(true);                    // 开始数「多久没人理」；顺手给主动搭话定个起点
    if (!SMOKE && !DIAG && !PROBE && !MOOD_PROBE && !IDLE_PROBE && !MOTION_PROBE && !POSE_PROBE && !PROACTIVE_PROBE) buildTray();
    if (!SMOKE && !DIAG && !PROBE && !MOOD_PROBE && !MOTION_PROBE && !POSE_PROBE && !PROACTIVE_PROBE) registerSayHotkey();
    if (SMOKE) runSmoke();
    if (DIAG) runDiag();
    if (PROBE) runBubbleProbe();
    if (ASR_PROBE) runAsrProbe();
    if (MOOD_PROBE) runMoodProbe();
    if (MOTION_PROBE) runMotionProbe();
    if (POSE_PROBE) runPoseProbe();
    if (PROACTIVE_PROBE) runProactiveProbe();
  }).catch((e) => {
    /* 启动过程抛错时必须退：否则窗口没建起来、进程却还活着，
       还攥着单实例锁 —— 之后每次启动都静默 exit(0)，看起来就是「双击没反应」。
       这坑真踩过：agent/mcp.json 和 agent/mcp/ 目录同名，require 拿到的是配置对象，
       agentMcp.boot 不是函数，于是一个没窗口的僵尸把锁占了 3 分钟。 */
    try { console.error('[fatal] 启动失败：' + ((e && e.stack) || e)); } catch (_) {}
    try { dialog.showErrorBox('启动失败', String((e && e.message) || e)); } catch (_) {}
    app.exit(1);
  });

  app.on('window-all-closed', () => { if (!SMOKE && !DIAG && !PROBE && !MOOD_PROBE && !MOTION_PROBE && !POSE_PROBE && !PROACTIVE_PROBE) return; app.exit(0); });
}

/* --asr-probe：语音监听专项自检
 *
 * 要回答的问题只有一个：**藏在屏幕外的那个窗口，到底能不能录到声音。**
 * 这件事光看文档定不了 —— Electron 的隐藏窗口会被节流，AudioContext 有可能
 * 一上来就是 suspended，而那时页面上什么都不会报，表现就是「开关开了，她没反应」。
 * 所以这里真的开一次麦克风，把页面的计数掏出来看。
 *
 * 会亮麦克风灯。这是它跟别的 probe 的区别，跑之前心里有数。 */
async function runAsrProbe() {
  const out = [];
  const ok = (name, cond, detail) => {
    out.push((cond ? 'pass ' : 'FAIL ') + name + (detail ? '   [' + detail + ']' : ''));
    if (!cond) process.exitCode = 1;
  };
  /* 取样走 IPC，不走 executeJavaScript。
     原因：隐藏窗口上 executeJavaScript 会永远挂住（Render frame was disposed），
     而页面自己 send 过来的状态是通的 —— 这条路是通的就得用这条路。 */
  const read = async () => {
    asrLastStats = null;
    asrCmd('stats');
    for (let i = 0; i < 30 && !asrLastStats; i++) await sleep(100);
    return asrLastStats || { err: '页面 3 秒内没回状态（它可能已经不在了）' };
  };

  const aw = createAsrWin();
  await new Promise((r) => {
    if (aw.webContents.isLoading()) aw.webContents.once('did-finish-load', r);
    else r();
    setTimeout(r, 8000);
  });

  /* 绕开 cfg.voiceListen 直接下令：探针不该为了测一次去改老大的配置 */
  asrReady = true;
  asrCmd('on');
  await sleep(1200);

  const a = await read();
  console.log('[asr-probe] 第一次取样：' + JSON.stringify(a));
  await sleep(1600);
  const b = await read();
  console.log('[asr-probe] 第二次取样：' + JSON.stringify(b));

  ok('页面把统计报出来了（__asrStats 可用）', !!b, a ? JSON.stringify(a) : 'null');
  ok('麦克风开起来了（getUserMedia 成功）', !!b && b.running === true && !b.err, b && (b.err || 'ok'));
  ok('AudioContext 没被挂起', !!b && b.ctxState === 'running', b && b.ctxState);
  ok('音频回调真的在跑（不是开了就静止）',
     !!a && !!b && b.blocks > a.blocks, 'blocks ' + (a && a.blocks) + ' → ' + (b && b.blocks));
  ok('采样率拿得到', !!b && b.sr > 0, b && b.sr);
  ok('门限算得出来（噪声底跟着环境走）',
     !!b && b.gate > 0 && b.gate >= 0.01, b && ('gate=' + b.gate + ' noise=' + b.noise));
  ok('这一小会儿收到的最大峰值（说话时应该明显 > 0.01）',
     !!b && b.peakMax >= 0, b && ('peakMax=' + b.peakMax + '  lastPeak=' + b.lastPeak));

  /* 换行用 fromCharCode：这个文件里别处也这么写，免得再被哪一层转义吃掉 */
  console.log(String.fromCharCode(10) + out.join(String.fromCharCode(10)));
  console.log(String.fromCharCode(10) + 'ASR PROBE DONE ' + out.filter((l) => l.startsWith('FAIL')).length + ' failed');
  console.log('（统计：' + JSON.stringify(b) + '）');
  app.exit(process.exitCode || 0);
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
        const mm = tmpl.find((i) => /^模型：/.test(i.label || ''));
        const modelCurrent = mm ? mm.submenu.filter((x) => !x.submenu && x.type !== 'separator').map((x) => ({
          label: x.label, checked: /^✓/.test(x.label || ''),
        })) : [];
        const modelGroups = mm ? mm.submenu.filter((g) => g.submenu).map((g) => ({
          label: g.label,
          models: g.submenu.map((x) => ({ label: x.label, checked: /^✓/.test(x.label || '') })),
        })) : [];
        const modelChecked = modelCurrent.filter((x) => x.checked).length +
          modelGroups.reduce((n, g) => n + g.models.filter((x) => x.checked).length, 0);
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
          model: mm ? mm.label : null,
          modelCurrent: modelCurrent,
          modelGroups: modelGroups,
          modelChecked: modelChecked,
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
        /* 原来这里写死要 'vv_uranus'，但老大换成复刻音色（S_l80ebQ7m2）之后
           切到火山本来就该保留复刻音色，于是一直 FAIL —— 一条永远红的断言等于没有。
           真正要钉的是：从 Edge 切过来时不能揣着 zh-CN-*Neural 去问火山（会 400）。 */
        const toVolcanoOk = seq[0].indexOf('volcano') > 0
          && seq[0].indexOf('Neural') < 0
          && seq[0].indexOf('key false') > 0;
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
          + ' gpt: st.gpt, gptLine: (document.getElementById("gpt-state") || {}).textContent,'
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

  /* 语音输入从输入条搬走之后，那边不该再留任何麦克风痕迹
     （老大原话：「不要放到输入框，放到右键做一个开关」）。
     这里把「搬干净了」也钉住 —— 留半个按钮在那儿，下次就该有人以为它还管用了。 */
  const micUi = await sayWin.webContents.executeJavaScript(
    '(function () {'
    + ' return { has: !!document.getElementById("mic"),'
    + '  hasVoice: typeof window.dsSay.voice === "function",'
    + '  hasRec: typeof window.dsSay.recBusy === "function" };'
    + '})()').catch((e) => ({ err: String((e && e.message) || e) }));
  ok('输入条上已经没有麦克风按钮', !!micUi && micUi.has === false, JSON.stringify(micUi));
  ok('输入条的桥里也没有识别入口了', !!micUi && micUi.hasVoice === false && micUi.hasRec === false);

  /* 常驻监听窗口：起不起得来、桥通不通、AudioContext 在隐藏窗口里能不能用。
     故意**不开麦克风**（会亮灯，自检不该碰设备）——
     但 backgroundThrottling 那种坑只有在真窗口里才现形，所以窗口本身必须建一次。 */
  const aw = createAsrWin();
  await new Promise((r) => {
    if (aw.webContents.isLoading()) aw.webContents.once('did-finish-load', r);
    else r();
    setTimeout(r, 5000);                     // 兜底：加载卡住也别把自检挂死
  });
  const asrUi = await aw.webContents.executeJavaScript(
    '(function () {'
    + ' return { has: typeof window.dsAsr === "object" && !!window.dsAsr,'
    + '  chunk: typeof window.dsAsr.chunk === "function",'
    + '  state: typeof window.dsAsr.state === "function",'
    + '  on: typeof window.dsAsr.on === "function",'
    + '  ctx: typeof (window.AudioContext || window.webkitAudioContext) === "function" };'
    + '})()').catch((e) => ({ err: String((e && e.message) || e) }));
  ok('监听窗口起得来（asr.html 加载了）', !!asrUi && asrUi.has === true, JSON.stringify(asrUi));
  ok('监听窗口的桥三样都在（chunk / state / on）',
     !!asrUi && asrUi.chunk === true && asrUi.state === true && asrUi.on === true);
  ok('隐藏窗口里能用 AudioContext', !!asrUi && asrUi.ctx === true);

  /* 唤醒词是这套东西的闸门：判松了她会插进每一场对话。纯函数，先在这儿验两条 */
  const wk = wake.stripWake('大肥鱼，把这个错修了');
  ok('唤醒词：「大肥鱼，…」剥得出正题', wk.hit === true && wk.rest === '把这个错修了', JSON.stringify(wk));
  ok('唤醒词：名字在句中不算叫她', wake.stripWake('我跟你说大肥鱼刚才来过了').hit === false);

  /* 只看策略，不开设备：真调 getUserMedia 会把麦克风点亮 */
  const micPerm = await sayWin.webContents.executeJavaScript(
    'navigator.permissions ? navigator.permissions.query({ name: "microphone" })'
    + '.then(function (p) { return p.state; }).catch(function (e) { return "err:" + e.message; })'
    + ' : Promise.resolve("no-api")').catch((e) => 'err:' + ((e && e.message) || e));
  ok('麦克风没有被权限策略挡死', micPerm !== 'denied', String(micPerm));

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
