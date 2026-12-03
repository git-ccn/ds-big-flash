/* 通用「操作电脑」层的单测：不点鼠标、不打字、不弹任何窗口。
 *
 * 真机入口是 agent/ps/input.ps1（窗口枚举 / 鼠标 / 键盘 / UI Automation），
 * 这里用假后端验工具层：
 *   · 总开关关着时 computer **根本不发给模型**，直接调用也会被拒；
 *   · 打开后 action / 参数原样送到后端，list_windows / ui_tree 的结果被整理成清单；
 *   · screen_info 用 Electron 注入的屏幕信息；
 *   · copy_file 只往工作区写、同名不覆盖、AppData 源拒绝；
 *   · 最后跑一次真的 PowerShell list_windows（只读，不动鼠标），确认桥能通。
 *
 * 跑法：node test/computer.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const tools = require('../agent/tools.js');
const computer = require('../agent/computer.js');
const actionLine = require('../agent/action-line.js');
const loop = require('../agent/loop.js');

const TMP = path.join(__dirname, '..', '.tmp-computer-' + process.pid);

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

(async () => {
  /* ------------------------------------------------------ 工具表 / 开关 */
  {
    const c = tools.byName('computer');
    const cp = tools.byName('copy_file');
    ok('工具表里有 computer', !!c, '没有');
    ok('工具表里有 copy_file', !!cp, '没有');
    ok('computer 是低风险（开关就是授权）', c && c.risk === 'low', c && c.risk);

    tools.setComputerUseEnabled(false);
    const namesOff = tools.toApiTools().map((x) => x.function.name);
    ok('开关关着时 computer 不发给模型', namesOff.indexOf('computer') < 0, namesOff.join(','));
    ok('开关关着时直接调用也被拒',
      (await tools.call('computer', '{"action":"list_windows"}', {})).ok === false);

    tools.setComputerUseEnabled(true);
    const namesOn = tools.toApiTools().map((x) => x.function.name);
    ok('开关打开后 computer 才发给模型', namesOn.indexOf('computer') >= 0, namesOn.join(','));
  }

  /* ------------------------------------------------------ 假后端：动作转发 */
  {
    const calls = [];
    tools.setComputerBackend(async (req) => {
      calls.push(req);
      if (req.action === 'list_windows') {
        return {
          ok: true, text: '两个窗口',
          raw: {
            windows: [
              { pid: 111, title: '记事本', x: 10, y: 20, w: 800, h: 600, foreground: true },
              { pid: 222, title: '浏览器', x: 0, y: 0, w: 1200, h: 800, foreground: false },
            ],
          },
        };
      }
      if (req.action === 'ui_tree') {
        return {
          ok: true, text: '3 个控件',
          raw: {
            title: '记事本', truncated: false,
            controls: [
              { name: '发送', type: 'Button', id: 'send', enabled: true },
              { name: '输入框', type: 'Edit', id: 'edit', enabled: true },
            ],
          },
        };
      }
      return { ok: true, text: '做完了：' + req.action };
    });
    tools.setScreenInfoBackend(() => ([
      { index: 1, primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, size: { width: 2560, height: 1440 }, scaleFactor: 1.25 },
    ]));

    const lw = await tools.call('computer', JSON.stringify({ action: 'list_windows' }), {});
    ok('list_windows 成功', lw.ok, lw.text);
    ok('列表带 pid / 标题', /\[111\] 记事本/.test(lw.text) && /\[222\] 浏览器/.test(lw.text), lw.text);
    ok('标出当前前台', /当前前台/.test(lw.text), lw.text);

    const tree = await tools.call('computer', JSON.stringify({ action: 'ui_tree', window: '记事本' }), {});
    ok('ui_tree 成功', tree.ok, tree.text);
    ok('控件清单带类型/名字/id', /Button 「发送」 id=send/.test(tree.text), tree.text);

    const click = await tools.call('computer', JSON.stringify({
      action: 'ui_click', window: '记事本', name: '发送', id: 'send',
    }), {});
    ok('ui_click 参数原样送到后端', click.ok && calls[calls.length - 1].action === 'ui_click'
      && calls[calls.length - 1].name === '发送' && calls[calls.length - 1].id === 'send',
    JSON.stringify(calls[calls.length - 1]));

    const info = await tools.call('computer', JSON.stringify({ action: 'screen_info' }), {});
    ok('screen_info 用注入的屏幕信息', info.ok && /1920x1080/.test(info.text) && /1\.25/.test(info.text), info.text);
    ok('screen_info 提示坐标是逻辑坐标', /逻辑坐标/.test(info.text), info.text);

    /* click_image：模型给截图里的像素坐标，工具换算成屏幕坐标 */
    const noShot = await tools.call('computer', JSON.stringify({ action: 'click_image', x: 10, y: 10 }), {});
    ok('没截过图时 click_image 拒绝', !noShot.ok && /先调用 screenshot/.test(noShot.text), noShot.text);

    tools.setShotBackend({
      capture: async () => ({ ok: true, path: 'fake.png', width: 1600, height: 900, display: 1, text: '截了一张' }),
    });
    const shot = await tools.call('screenshot', '{}', {});
    ok('截图成功并记住元信息', shot.ok, shot.text);

    const ci = await tools.call('computer', JSON.stringify({ action: 'click_image', x: 800, y: 450 }), {});
    const last = calls[calls.length - 1];
    ok('click_image 把 1600x900 的图换算到 1920x1080 屏幕',
      ci.ok && last && last.action === 'click' && last.x === 960 && last.y === 540,
      JSON.stringify(last));
    ok('回话里写清了截图坐标和屏幕坐标', /800,450/.test(ci.text) && /960,540/.test(ci.text), ci.text);

    const outRange = await tools.call('computer', JSON.stringify({ action: 'click_image', x: 5000, y: 10 }), {});
    ok('截图坐标越界被拒', !outRange.ok && /超出截图范围/.test(outRange.text), outRange.text);
    tools.setShotBackend(null);

    const badAction = await tools.call('computer', JSON.stringify({ action: 'format_disk' }), {});
    ok('不认识的 action 被拒', !badAction.ok && /不认识/.test(badAction.text), badAction.text);
  }

  /* ------------------------------------------------------ copy_file */
  {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.mkdirSync(path.join(TMP, 'appdata'), { recursive: true });
    fs.mkdirSync(path.join(TMP, 'in'), { recursive: true });
    fs.writeFileSync(path.join(TMP, 'in', 'src.png'), Buffer.from([1, 2, 3, 4]));
    fs.writeFileSync(path.join(TMP, 'appdata', 'secret.png'), 'x');
    tools.setWorkspace(TMP);

    const r1 = await tools.call('copy_file', JSON.stringify({ from: 'in/src.png' }), {});
    ok('复制到工作区根目录', r1.ok && /src\.png/.test(r1.text) && !/她给的/.test(r1.text), r1.text);
    ok('文件真的在根目录', fs.existsSync(path.join(TMP, 'src.png')));

    const r2 = await tools.call('copy_file', JSON.stringify({ from: 'in/src.png' }), {});
    ok('同名不覆盖，自动加 -2', r2.ok && /src-2\.png/.test(r2.text), r2.text);
    ok('两张都在根目录', fs.existsSync(path.join(TMP, 'src.png')) && fs.existsSync(path.join(TMP, 'src-2.png')));

    const outside = await tools.call('copy_file', JSON.stringify({ from: 'in/src.png', to: 'D:/outside/x.png' }), {});
    ok('目标出工作区 → 拒', !outside.ok, outside.text);

    const deny = await tools.call('copy_file', JSON.stringify({ from: 'appdata/secret.png' }), {});
    ok('AppData 源 → 拒', !deny.ok && /挡住/.test(deny.text), deny.text);

    /* 例外：她自己的截图目录（userData/shots，也在 AppData 下）允许复制 */
    const shotDir = path.join(TMP, 'appdata', 'shots');
    fs.mkdirSync(shotDir, { recursive: true });
    fs.writeFileSync(path.join(shotDir, 'shot-1.png'), 'png');
    tools.setShotBackend({ dir: shotDir, capture: async () => ({ ok: false }) });
    const shotCopy = await tools.call('copy_file', JSON.stringify({ from: path.join(shotDir, 'shot-1.png') }), {});
    ok('自己的截图可以从 shots 目录复制到工作区', shotCopy.ok && /shot-1\.png/.test(shotCopy.text), shotCopy.text);
    tools.setShotBackend(null);

    const missing = await tools.call('copy_file', JSON.stringify({ from: 'ghost.png' }), {});
    ok('源不存在 → 说人话', !missing.ok && /没有这个文件/.test(missing.text), missing.text);
    tools.setWorkspace(null);
  }

  /* ------------------------------------------------------ wait（不启 PowerShell） */
  {
    const r = await computer.run({ action: 'wait', ms: 120 });
    ok('wait 120ms 正常返回', r.ok && /120/.test(r.text), r.text);

    const ctrl = new AbortController();
    ctrl.abort();
    const a = await computer.run({ action: 'wait', ms: 5000 }, { signal: ctrl.signal });
    ok('已取消的 wait 立刻返回', !a.ok && /取消/.test(a.text), a.text);
  }

  /* ------------------------------------------------------ 真 PowerShell 桥（只读） */
  {
    const r = await computer.run({ action: 'list_windows' });
    ok('PowerShell 桥能枚举窗口（只读，不动鼠标）', r.ok && Array.isArray(r.raw && r.raw.windows),
      r.text + ' | ' + JSON.stringify(r.raw || {}).slice(0, 120));
    const withTitle = ((r.raw && r.raw.windows) || []).filter((w) => w && w.title).length;
    ok('窗口里有标题（中文不乱码测试靠这条链路）', withTitle > 0, String(withTitle));
  }

  /* ------------------------------------- loop 真的把 computer 发给模型并执行
   * 这是「开关开了却不动」最可能断的两节：工具没发出去 / 发出去但没执行。
   * 用假模型驱动完整 runTurn，工具走真的 list_windows（只读）。 */
  {
    tools.setComputerUseEnabled(true);
    tools.setComputerBackend(computer.run);
    let calls = 0;
    const seen = [];
    const out = await loop.runTurn({
      system: 'sys',
      history: [],
      ask: async (req) => {
        seen.push(req);
        calls += 1;
        if (calls === 1) {
          return {
            text: '',
            toolCalls: [{
              id: 'c1',
              type: 'function',
              function: { name: 'computer', arguments: '{"action":"list_windows"}' },
            }],
          };
        }
        return { text: '窗口看完了', toolCalls: [] };
      },
    });
    const sent = (seen[0] && Array.isArray(seen[0].tools)) ? seen[0].tools : [];
    ok('runTurn 第一轮就把 computer 发给了模型',
      sent.some((t) => t.function && t.function.name === 'computer'), sent.map((t) => t.function && t.function.name).join(','));
    ok('模型调用 computer 后真的执行了 list_windows',
      out.toolLog.length === 1 && out.toolLog[0].name === 'computer' && out.toolLog[0].ok === true,
      JSON.stringify(out.toolLog));
    ok('执行结果里能看到窗口列表', /可见窗口|窗口/.test((out.toolLog[0] || {}).text || ''), (out.toolLog[0] || {}).text);
    ok('最终正文交出去', out.text === '窗口看完了', out.text);
    tools.setComputerUseEnabled(false);
    tools.setComputerBackend(null);
  }

  /* ------------------------------------- 点歪/窗口最小化后必须自己恢复
   * 真实翻车：给 QQ 某人发消息，点偏把 QQ 最小化，回一句「我点歪了」就收工。
   * 这里验证 loop 会推她一次：先 list_windows / focus_window，再继续。 */
  {
    tools.setComputerUseEnabled(true);
    tools.setComputerBackend(async () => ({ ok: true, text: '已点击 (100,100)。当前前台：桌面' }));
    let calls = 0;
    const seen = [];
    const out = await loop.runTurn({
      system: 'sys',
      history: [],
      ask: async (req) => {
        seen.push(req);
        calls += 1;
        if (calls === 1) {
          return {
            text: '',
            toolCalls: [{
              id: 'c1', type: 'function',
              function: { name: 'computer', arguments: '{"action":"click","x":100,"y":100}' },
            }],
          };
        }
        if (calls === 2) return { text: '我点歪了，QQ 被最小化了', toolCalls: [] };
        return { text: '重新打开 QQ，把消息发出去了', toolCalls: [] };
      },
    });
    ok('点歪后没有被当成任务完成（多问了一轮）', calls === 3, String(calls));
    const nudgeText = (seen[2] && seen[2].messages || []).map((m) => m.content || '').join('\n');
    ok('恢复提示里说了「不是任务结束」', /不是任务结束/.test(nudgeText), nudgeText.slice(-160));
    ok('恢复提示里教了 list_windows / focus_window', /list_windows/.test(nudgeText) && /focus_window/.test(nudgeText), nudgeText.slice(-200));
    ok('最终交出了恢复后的结果', out.text === '重新打开 QQ，把消息发出去了', out.text);

    /* 正常说完「发出去了」不推 */
    tools.setComputerBackend(async () => ({ ok: true, text: '已发送' }));
    let calls2 = 0;
    const out2 = await loop.runTurn({
      system: 'sys', history: [],
      ask: async () => {
        calls2 += 1;
        if (calls2 === 1) {
          return {
            text: '',
            toolCalls: [{
              id: 'c2', type: 'function',
              function: { name: 'computer', arguments: '{"action":"press_key","keys":"enter"}' },
            }],
          };
        }
        return { text: '已经发出去了', toolCalls: [] };
      },
    });
    ok('正常成功不触发恢复推动', calls2 === 2 && out2.text === '已经发出去了', calls2 + ' / ' + out2.text);
    tools.setComputerUseEnabled(false);
    tools.setComputerBackend(null);
  }

  /* ------------------------------------------------------ 动作行 */
  {
    const a = actionLine.actLine('computer', '{"action":"ui_click","name":"发送"}');
    ok('computer 动作行：点控件', /发送/.test(a.text), a.text);
    const b = actionLine.actLine('computer', '{"action":"launch_app","name":"豆包"}');
    ok('computer 动作行：启动软件', /豆包/.test(b.text), b.text);
    const c = actionLine.actLine('copy_file', '{"from":"C:/x/图.png"}');
    ok('copy_file 动作行：带文件名', /图\.png/.test(c.text), c.text);
  }

  /* ------------------------------------------------------ 收尾 */
  tools.setComputerUseEnabled(false);
  tools.setComputerBackend(null);
  tools.setScreenInfoBackend(null);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }

  console.log('\n' + (total - bad) + '/' + total + ' 通过');
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error('测试自身炸了：' + ((e && e.stack) || e));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
  process.exit(1);
});
