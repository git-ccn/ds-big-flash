/* ===========================================================================
 * 截图 —— 存哪、留几张、怎么清理
 *
 * 真正抓屏的那一半**不在这里**：Electron 的 desktopCapturer 只在主进程里能用，
 * 而 agent/ 下的模块也要能被纯 node 的单测 require（`require('electron')` 在
 * 普通 node 里拿到的是一个路径字符串，不是 API）。所以这里只做纯文件逻辑，
 * 抓屏由 main.js 注入进来（见 main.js 里 createShot({ grab }) 那一段）。
 *
 * 存盘位置：<userData>/shots/shot-YYYYMMDD-HHMMSS.png
 *   —— 和 config.json 同一个 userData，老大想手动看/删都方便。
 * 只留最近 KEEP 张：截图会攒得很快（一张 1920x1080 的 PNG 差不多 300~800KB），
 * 不清理的话几个月就是几百兆。
 * ========================================================================= */
'use strict';

const fs = require('fs');
const path = require('path');

const KEEP = 8;

function pad2(n) { return String(n).padStart(2, '0'); }

function stamp(d) {
  const t = d || new Date();
  return t.getFullYear() + pad2(t.getMonth() + 1) + pad2(t.getDate()) + '-' +
    pad2(t.getHours()) + pad2(t.getMinutes()) + pad2(t.getSeconds());
}

/* 只留最近 keep 张。按文件名排序就够 —— 名字是定长时间戳，字典序＝时间序。
 * 删不掉（被杀毒锁住之类）就算了，不能因为清理失败毁掉这次截图。 */
function prune(dir, keep) {
  const n = Math.max(Number(keep) || KEEP, 1);
  let names;
  try {
    names = fs.readdirSync(dir).filter((x) => /^shot-\d{8}-\d{6}(-\d+)?\.png$/.test(x));
  } catch (e) {
    return 0;
  }
  if (names.length <= n) return 0;
  names.sort();
  const dead = names.slice(0, names.length - n);
  let removed = 0;
  for (const name of dead) {
    try {
      fs.unlinkSync(path.join(dir, name));
      removed++;
    } catch (e) { /* 被占用就留着 */ }
  }
  return removed;
}

/**
 * @param {object} opts
 * @param {string} opts.dir       存盘目录（不存在会建）
 * @param {Function} opts.grab    async ({ index, maxWidth }) => { ok, png, width, height, name, count, display }
 * @param {number} [opts.keep]    保留几张，默认 8
 */
function createShot(opts) {
  const o = opts || {};
  const dir = String(o.dir || '').trim();
  const grab = o.grab;
  const keep = Number(o.keep) || KEEP;

  return {
    dir,
    /* 抓一张。display 是 1 起的序号（老大看到的是「第 1 块屏」）。 */
    async capture(a) {
      const args = a || {};
      if (typeof grab !== 'function') {
        return { ok: false, text: '这个外壳没接截图能力（没注入 grab）。' };
      }
      const want = Math.max(Number(args.display) || 1, 1) - 1;   // 转成 0 起
      const maxWidth = Math.min(Math.max(Number(args.maxWidth) || 1600, 320), 3840);

      let r;
      try {
        r = await grab({ index: want, maxWidth });
      } catch (e) {
        return { ok: false, text: '截屏失败了：' + String((e && e.message) || e) };
      }
      if (!r || !r.ok) return { ok: false, text: (r && r.text) || '截屏失败了。' };
      if (!Buffer.isBuffer(r.png) || !r.png.length) return { ok: false, text: '截出来是空的（没拿到像素）。' };

      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (e) {
        return { ok: false, text: '截图的存放目录建不出来：' + String((e && e.message) || e) };
      }

      /* 同一秒连截两张会撞名 —— 撞了就加 -2、-3 */
      const base = 'shot-' + stamp();
      let file = path.join(dir, base + '.png');
      for (let i = 2; fs.existsSync(file) && i < 50; i++) {
        file = path.join(dir, base + '-' + i + '.png');
      }

      try {
        fs.writeFileSync(file, r.png);
      } catch (e) {
        return { ok: false, text: '截图存不下来：' + String((e && e.message) || e) };
      }
      const pruned = prune(dir, keep);

      return {
        ok: true,
        path: file,
        width: r.width,
        height: r.height,
        bytes: r.png.length,
        display: (r.display || (want + 1)),
        count: r.count || 1,
        name: r.name || '',
        pruned,
        text: '截了一张屏（' + r.width + 'x' + r.height + '，' + Math.round(r.png.length / 1024) + 'KB）',
      };
    },
  };
}

module.exports = { createShot, prune, stamp, KEEP };
