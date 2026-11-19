/* 启动 Electron 的统一入口。
 *
 * 为什么不让 npm script 直接写 "electron ."：有些环境（CI、部分终端配置、
 * 打包器的子进程）带着 ELECTRON_RUN_AS_NODE=1，electron 会退化成普通 node，
 * 于是 main.js 里拿不到 app/BrowserWindow，直接 [fatal] 退出。
 * 这里把那个变量摘掉再起，双击 bat 和 npm 走的是同一条路。
 *
 *   node launch.js              正常启动
 *   node launch.js --smoke      自检一遍然后退出
 *   node launch.js --probe      拿真 key 连真 API 体检提示词（见 probe.js）
 *   node launch.js --agent-live 拿真 key 验一遍工具调用链路（见 agent/live.js）
 *   node launch.js --approve-probe 验审批的渲染层（见 probe-approve.js）
 */
const { spawn } = require('child_process');
const electron = require('electron');

const env = Object.assign({}, process.env);
delete env.ELECTRON_RUN_AS_NODE;

const argv = process.argv.slice(2);
let args;
if (argv[0] === '--approve-probe') {
  /* 审批的渲染层探针：真加载 bubble.html / say.html，验证消息确实到了页面。
     纯 node 测不了它（要 Electron 的 ipcRenderer），见 probe-approve.js 文件头 */
  args = ['probe-approve.js'].concat(argv.slice(1));
} else if (argv[0] === '--probe') {
  args = ['probe.js'].concat(argv.slice(1));
} else if (argv[0] === '--agent-live') {
  /* 工具调用要真 key，所以得走 Electron；纯逻辑的那个探针是
   * `npm run agent-probe`（node agent/probe.js，不花钱、不联网） */
  args = ['agent/live.js'].concat(argv.slice(1));
} else {
  args = ['.'].concat(argv);
}

const child = spawn(electron, args, { env, stdio: 'inherit' });

child.on('exit', (code, sig) => {
  if (sig) {
    console.error('[launch] 被信号结束：' + sig);
    process.exit(1);
  }
  process.exit(code || 0);
});
