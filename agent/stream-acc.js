/* ===========================================================================
 * 流式 tool_calls 累积器 —— 把一堆分片拼成一次完整的工具调用
 *
 * ## 为什么单独一个文件
 *
 * 这是整条链路上**最容易静悄悄坏掉**的一步。DeepSeek 的流式 tool_calls 长这样：
 *
 *   data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_abc","type":"function",
 *           "function":{"name":"run_command","arguments":""}}]}}]}
 *   data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"prog"}}]}}]}
 *   data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ram\":\"dir\"}"}}]}}]}
 *
 * 第一个分片带 id 和函数名，之后每个分片只带**一小截** arguments 字符串。
 * 少拼一个分片，JSON 就是残的；`index` 用错，两个并发调用会串在一起。
 * 这种错误不会抛异常，只会让模型收到「参数不是合法 JSON」然后白重试 ——
 * 从现象根本看不出是拼接的问题。所以它必须能**单独喂假数据测**。
 *
 * ## 顺带记住的两件事
 *
 * 1. 有的分片只带 `id` 不带别的（或反过来），所以每个字段都要判空再拼，
 *    不能「有 name 就当新的一条」。
 * 2. `index` 缺失时按 0 处理：单工具调用的场景下它就是 0。
 * ========================================================================= */
'use strict';

function makeToolAccumulator() {
  const acc = [];

  return {
    /** 吃一个 delta.tool_calls 数组（可以反复调用，顺序即到达顺序） */
    add(list) {
      if (!Array.isArray(list)) return;
      for (const t of list) {
        if (!t || typeof t !== 'object') continue;
        const i = Number.isInteger(t.index) ? t.index : 0;
        if (!acc[i]) acc[i] = { id: '', name: '', args: '' };
        if (t.id) acc[i].id = t.id;
        const f = t.function || {};
        if (f.name) acc[i].name += f.name;
        if (f.arguments) acc[i].args += f.arguments;
      }
      return this;
    },

    /** 拼好的结果。没有工具调用时是空数组 —— 调用方按 length 判，不要判 null */
    collect() {
      return acc.filter(Boolean).map((t, i) => ({
        id: t.id || ('call_' + i),
        type: 'function',
        function: {
          name: t.name || '',
          /* 一个字节都没收到时给 '{}'：空对象比空字符串好，
           * 模型至少能拿到"你没给参数"而不是一个解析错误 */
          arguments: t.args || '{}',
        },
      }));
    },

    /** 有几个工具调用（自检里用） */
    get count() { return acc.filter(Boolean).length; },

    /** 清空。一轮结束再开一轮时用不上（每次新建一个更省心），留着是给复用场景 */
    reset() { acc.length = 0; return this; },
  };
}

module.exports = { makeToolAccumulator };
