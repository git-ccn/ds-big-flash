/* 端到端（要花 key，不进 npm test）：按 main.js 的方式把截图/看图注入 tools.js，然后**真的走工具层**。
 *
 * 验证四件事：
 *   1. 工具表里确实多了 screenshot / look_at_image，参数形状合法
 *   2. 真截一次屏（desktopCapturer → 存盘 → 读回来是有效像素），**这张不上传**
 *   3. 一张 1920x1080 的图能不能被上游吃下去（尺寸是真截图那种量级）
 *   4. tools.call 的整条路：screenshot（带 question）和 look_at_image 都出结果
 *
 * 跑法见 vision-probe.js 顶部那行命令，把文件名换掉即可。
 */
const { app, safeStorage, desktopCapturer, screen, nativeImage } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const realData = path.join(app.getPath('appData'), 'ds-whale-desktop');
if (fs.existsSync(realData)) app.setPath('userData', realData);
app.disableHardwareAcceleration();

function getKey() {
  const env = String(process.env.DEEPSEEK_API_KEY || '').trim();
  if (env) return env;
  const p = path.join(app.getPath('userData'), 'secret.json');
  if (!fs.existsSync(p)) return '';
  const s = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!s.apiKey) return '';
  if (s.enc === 'dpapi') {
    try { return safeStorage.decryptString(Buffer.from(s.apiKey, 'base64')); } catch (e) { return ''; }
  }
  return Buffer.from(s.apiKey, 'base64').toString('utf8');
}

const TMP = path.join(os.tmpdir(), 'ds-e2e-' + Date.now());

async function main() {
  const key = getKey();
  console.log('[0] key ' + (key ? '有' : '没有'));
  if (!key) return;

  const tools = require('../agent/tools');
  const shotLib = require('../agent/shot');
  const visionLib = require('../agent/vision');

  tools.setWorkspace(os.homedir());
  tools.setVisionBackend(async ({ filePath, question }) => visionLib.ask({ filePath, question, key }));
  /* 和 main.js 里那段一模一样（少了几句注释） */
  tools.setShotBackend(shotLib.createShot({
    dir: path.join(TMP, 'shots'),
    grab: async ({ index, maxWidth }) => {
      const displays = screen.getAllDisplays();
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
      if (!img || img.isEmpty()) return { ok: false, text: '抓到的那块屏是空的。' };
      if (maxWidth && img.getSize().width > maxWidth) img = img.resize({ width: maxWidth, quality: 'good' });
      return {
        ok: true, png: img.toPNG(), width: img.getSize().width, height: img.getSize().height,
        name: hit.name || '', count: sources.length, display: i + 1,
      };
    },
  }));

  console.log('[1] 工具表：' + tools.allTools().map((t) => t.name).join(', '));

  console.log('[2] 真截屏（不上传）');
  const cap = await tools.call('screenshot', JSON.stringify({}), {});
  console.log('  ok=' + cap.ok);
  console.log('  ' + cap.text.split('\n').join('\n  '));
  const shotPath = (cap.text.match(/存到：(.+?)（/) || [])[1];
  if (shotPath && fs.existsSync(shotPath)) {
    const img = nativeImage.createFromPath(shotPath);
    console.log('  读回来：' + img.getSize().width + 'x' + img.getSize().height + '，空图? ' + img.isEmpty() +
      '，' + Math.round(fs.statSync(shotPath).size / 1024) + 'KB');
  }

  console.log('[3] 造一张 1920x1080 的图（左红右蓝），走 look_at_image');
  const W = 1920, H = 1080;
  const buf = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const left = x < W / 2;
      buf[i] = left ? 0 : 235;        // B
      buf[i + 1] = 0;                 // G
      buf[i + 2] = left ? 220 : 40;   // R
      buf[i + 3] = 255;
    }
  }
  const big = nativeImage.createFromBitmap(buf, { width: W, height: H }).toPNG();
  const bigPath = path.join(TMP, 'big.png');
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(bigPath, big);
  console.log('  ' + W + 'x' + H + '，png ' + Math.round(big.length / 1024) + 'KB → ' + bigPath);

  const look = await tools.call('look_at_image', JSON.stringify({
    path: bigPath,
    question: '这张图左边一半是什么颜色、右边一半是什么颜色？只回两个颜色名。',
  }), {});
  console.log('  ok=' + look.ok);
  console.log('  ' + look.text.split('\n').join('\n  '));

  console.log('[4] 不存在 / 非图片的岔路');
  const miss = await tools.call('look_at_image', JSON.stringify({ path: 'C:\\nope\\none.png' }), {});
  console.log('  不存在的图 → ok=' + miss.ok + ' ' + miss.text);
  const txt = await tools.call('look_at_image', JSON.stringify({ path: 'package.json' }), {});
  console.log('  非图片 → ok=' + txt.ok + ' ' + txt.text);
  const noP = await tools.call('look_at_image', JSON.stringify({}), {});
  console.log('  没给路径 → ok=' + noP.ok + ' ' + noP.text);

  console.log('[5] 截图目录里现在有：' + (fs.existsSync(path.join(TMP, 'shots')) ? fs.readdirSync(path.join(TMP, 'shots')).join(', ') : '(无)'));
}

app.whenReady().then(main).then(() => app.exit(0)).catch((e) => { console.error('[e2e] ' + (e && e.stack || e)); app.exit(1); });
