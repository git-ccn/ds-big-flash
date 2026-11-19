'use strict';
/* 退出保存时怎么把「内存里的配置」和「磁盘上的配置」缝在一起。
   单独拎出来只为一个原因：这段逻辑值得有测试，而 main.js 没法 require（一引就起窗口）。

   老大踩过的坑：开着程序手改 config.json 填了个 key，内存里那格还是启动时的 ''，
   退出时整份写回，把他刚填的冲掉了 —— 表现就是「填进去、关掉、再打开又没了」。

   光判断「空值不覆盖」只堵了一半：反过来，他手改文件把某个 key 删成空，
   内存里还留着旧值，退出时照样会被写回去。所以真正要判断的是：
   **这个字段这次运行中有没有被人显式改过（菜单点的）。**
     - 改过 → 内存说了算（包括他故意清空）
     - 没改过 → 磁盘说了算（手改的、包括删掉的）
     - 磁盘没有、内存有 → 用内存的（新版本加的默认字段，别丢了）
   还有一条不能忘：算完之后要把结果同步回内存。否则菜单还按旧值显示，
   下次保存又拿旧值去盖，等于白缝。 */

function mergeForSave(disk, mem, touched) {
  const d = disk && typeof disk === 'object' ? disk : {};
  const m = mem && typeof mem === 'object' ? mem : {};
  const t = touched instanceof Set ? touched : new Set(Array.isArray(touched) ? touched : []);

  const merged = {};
  const keys = new Set([...Object.keys(d), ...Object.keys(m)]);
  for (const k of keys) {
    if (t.has(k)) merged[k] = m[k];
    else if (Object.prototype.hasOwnProperty.call(d, k)) merged[k] = d[k];
    else merged[k] = m[k];
  }

  /* 同步回内存：磁盘赢的那些格子也得进内存，免得菜单显示的和文件里的不一致 */
  for (const k of Object.keys(merged)) m[k] = merged[k];
  return merged;
}

module.exports = { mergeForSave };
