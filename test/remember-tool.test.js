/* ===========================================================================
 * test/remember-tool.test.js —— remember 工具的那一层
 *
 * 跑法：node test/remember-tool.test.js   （也挂进了 npm test）
 *
 * memory.js 自己的单测已经验过 pins 怎么存、怎么不被压缩冲掉（agent/memory.test.js）。
 * 这里只验**工具这一层**的几件事，都是"错了会让她对老大撒谎"的地方：
 *   - 后端没注入时，必须明说记不下来，不能回 ok
 *   - 参数是 JSON 字符串进、模型看的话术出（call() 的整条链路）
 *   - 存磁盘失败时（readonly 目录）也要如实报失败
 * ========================================================================= */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tools = require('../agent/tools');
const M = require('../agent/memory');

let pass = 0;
const fails = [];
function ok(name, fn) {
  try { fn(); pass += 1; console.log('  ok   ' + name); }
  catch (e) { fails.push(name); console.log('  FAIL ' + name + '  →  ' + (e && e.message)); }
}
async function okAsync(name, fn) {
  try { await fn(); pass += 1; console.log('  ok   ' + name); }
  catch (e) { fails.push(name); console.log('  FAIL ' + name + '  →  ' + (e && e.message)); }
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ds-remtool-'));
}

(async function run() {
  console.log('\n[remember 工具] 没接记忆的时候');

  tools.setMemoryBackend(null);

  const t0 = tools.byName('remember');
  ok('工具在表里，名字没写错', () => {
    assert.ok(t0, 'TOOLS 里找不到 remember');
    assert.strictEqual(typeof t0.handler, 'function');
  });

  ok('发给模型的 schema 只有三样：name / description / parameters', () => {
    const api = tools.toApiTools([t0])[0];
    assert.deepStrictEqual(Object.keys(api.function).sort(), ['description', 'name', 'parameters']);
    assert.strictEqual(api.function.parameters.required[0], 'text');
  });

  await okAsync('后端没注入 → 走完整 call() 也是失败，话里提到没接记忆', async () => {
    const r = await tools.call('remember', JSON.stringify({ text: '老大喜欢简短的回答' }), {});
    assert.strictEqual(r.ok, false, '没接记忆却回了成功，等于让她撒谎');
    assert.ok(/没接.*记忆|记不下来/.test(r.text), r.text);
  });

  ok('工具名不跟内置的其他工具撞', () => {
    const names = tools.TOOLS.map((x) => x.name);
    assert.strictEqual(new Set(names).size, names.length, '有重名工具：' + names.join(','));
    /* 新工具一律**追加在末尾**（ask_user、open_url、computer、copy_file、read_document、
     * 五个能力网关工具依次接在 remember 后面）。插在中间会让后面所有工具的 schema
     * 整体后移，前缀缓存整段作废 —— 这条断言守的是"末尾是追加区"。 */
    assert.deepStrictEqual(names.slice(-11),
      ['remember', 'ask_user', 'open_url', 'computer', 'copy_file', 'read_document',
        'find_capability', 'describe_capability', 'capability_call', 'propose_capability',
        'install_capability'],
      '新工具该追加在末尾：' + names.join(','));
  });

  console.log('\n[remember 工具] 接上真的记忆体之后');
  {
    const dir = tmpDir();
    const mem = M.createMemory({ dir });
    mem.load();
    assert.strictEqual(tools.setMemoryBackend(mem), true);

    await okAsync('正常记一条：成功、话里说清已写进磁盘', async () => {
      const r = await tools.call('remember', JSON.stringify({ text: '老大要我一直叫他老大' }), {});
      assert.strictEqual(r.ok, true, r.text);
      assert.ok(/记下了/.test(r.text), r.text);
      assert.ok(r.text.indexOf('老大要我一直叫他老大') >= 0, '回话里该带上记了什么：' + r.text);
      assert.ok(/磁盘|重启/.test(r.text), '得让她知道这条是真存了：' + r.text);
      assert.strictEqual(mem.pins.length, 1);
    });

    await okAsync('记进去的东西，下一轮就在 system 提示词里', async () => {
      assert.ok(mem.promptBlock().indexOf('老大要我一直叫他老大') >= 0);
    });

    await okAsync('同一句再说一遍：认账、不占新位置', async () => {
      const r = await tools.call('remember', JSON.stringify({ text: '老大要我一直叫他老大' }), {});
      assert.strictEqual(r.ok, true);
      assert.ok(/之前就记着/.test(r.text), r.text);
      assert.strictEqual(mem.pins.length, 1);
    });

    await okAsync('空 text：失败，别拿空话占位置', async () => {
      const r = await tools.call('remember', JSON.stringify({ text: '   ' }), {});
      assert.strictEqual(r.ok, false);
      assert.strictEqual(mem.pins.length, 1);
    });

    await okAsync('参数不是合法 JSON：当业务失败回给模型，不抛出去', async () => {
      const r = await tools.call('remember', '{text: 没引号}', {});
      assert.strictEqual(r.ok, false);
      assert.ok(/JSON/.test(r.text), r.text);
    });

    await okAsync('重启之后还在（这条才是「长期」两个字）', async () => {
      const again = M.createMemory({ dir });
      assert.strictEqual(again.load().pins, 1);
    });
  }

  console.log('\n[remember 工具] 磁盘写不进去的时候');
  {
    /* 内存里的记忆 + 一个注定写不成功的 dir（父路径是个文件，mkdir 会失败）。
       要验的是：真存不下去时，她得到的是失败，而不是「我记住了」。 */
    const base = tmpDir();
    const blocker = path.join(base, 'blocker');
    fs.writeFileSync(blocker, 'not a dir');
    const mem = M.createMemory({ dir: path.join(blocker, 'memory') });
    mem.load();
    tools.setMemoryBackend(mem);

    await okAsync('存不下去 → 工具回失败，并且明确说没记住', async () => {
      const r = await tools.call('remember', JSON.stringify({ text: '这条注定存不进去' }), {});
      assert.strictEqual(r.ok, false, '写失败了还回成功：' + r.text);
      assert.ok(/没记住|没写进/.test(r.text), r.text);
    });
  }

  tools.setMemoryBackend(null);
  console.log('\n============================');
  console.log('通过 ' + pass + ' 项，失败 ' + fails.length + ' 项');
  if (fails.length) {
    console.log('失败清单：\n  - ' + fails.join('\n  - '));
    process.exit(1);
  }
})();
