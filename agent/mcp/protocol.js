/* ===========================================================================
 * MCP 协议层 —— 报文长什么样、怎么按行切、什么算成功
 *
 * 纯函数，零 IO，不 require 任何东西。这一层能单独测：喂字符串、断言形状，
 * 不必真的起一个进程。
 *
 * ## 传输形状：换行分隔的 JSON（NDJSON over stdio）
 *
 * 一帧 = 一行 JSON + `\n`。**没有长度前缀、没有 Content-Length**。
 * 所以解析侧的铁律是「按 \n 切，最后一段不完整的必须留在缓冲里」。
 *
 * ## 解析失败不抛异常
 *
 * 对端手滑 console.log 了一行、或者别的库往 stdout 打了日志时，正确的反应是
 * **把它记成一条坏帧继续读**，而不是让整条连接崩掉。抛异常会把
 * 「对端多打一行日志」升级成「这个 server 整个不可用」。
 *
 * ## 只实现 tools 一个能力面
 *
 * 协议还有 resources / prompts / sampling，这里一个都不做。
 * initialize 的返回里对端会声明它支持什么，我们只读 tools。
 *
 * 参考实现：D:\company\ai-agent\server\src\services\mcp\protocol.ts
 * ========================================================================= */
'use strict';

/** 我们声称支持的协议版本。对端回别的值也不报错 —— 版本协商不是硬失败 */
const MCP_PROTOCOL_VERSION = '2025-06-18';

/** 单帧的 JSON-RPC 版本字段。协议规定就是这两个字面量 */
const JSONRPC = '2.0';

/* ------------------------------------------------------------------ 编解码 */

/** 一帧 → 一行。**一定要带结尾的 \n** —— 对端靠它切帧，少一个就永远收不到 */
function encodeFrame(message) {
  return JSON.stringify(message) + '\n';
}

/**
 * 一行 → 一帧。
 *
 * @returns {{ok: boolean, message?: object, error?: string}}
 *   解析失败返回 {ok:false, error}，**不抛**。
 */
function parseFrame(line) {
  const trimmed = String(line == null ? '' : line).trim();
  if (!trimmed) return { ok: false, error: '空行' };

  let value;
  try {
    value = JSON.parse(trimmed);
  } catch (e) {
    return { ok: false, error: '不是合法 JSON：' + String((e && e.message) || e) };
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: '不是一个 JSON 对象' };
  }
  if (value.jsonrpc !== JSONRPC) {
    return { ok: false, error: 'jsonrpc 字段不是 "2.0"（收到 ' + JSON.stringify(value.jsonrpc) + '）' };
  }

  // 带 method 的两种：请求（有 id）/ 通知（无 id）
  if (typeof value.method === 'string') return { ok: true, message: value };

  // 不带 method 的就是响应：按有没有 error 分成功 / 失败
  if (value.error !== undefined) return { ok: true, message: value };
  if (value.id !== undefined) return { ok: true, message: value };

  return { ok: false, error: '既没有 method 也没有 id/error，认不出是请求还是响应' };
}

/** 是不是响应（用来判断「这一帧该归到哪个 pending 调用上」） */
function isResponse(message) {
  return !!message && message.method === undefined;
}

/** 是不是通知（无 id、无需响应） */
function isNotification(message) {
  return !!message && typeof message.method === 'string' && message.id === undefined;
}

/* ------------------------------------------------- 四个 method 的报文构造 */

/**
 * 第一步：握手。
 *
 * `protocolVersion` 是我们**声称**支持的版本。协议规定对端回它自己支持的那个，
 * 可能与我们不同 —— 那**不是**错误。
 */
function initializeRequest(id, clientInfo) {
  return {
    jsonrpc: JSONRPC,
    id: id,
    method: 'initialize',
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      // 我们声明没有任何客户端能力（不提供 roots、不接受 sampling）。
      // 如实声明而不是抄一份看起来完整的 capabilities。
      capabilities: {},
      clientInfo: clientInfo || { name: 'live2d-mcp-client', version: '1.0.0' },
    },
  };
}

/**
 * 握手之后的第二条报文：一条**没有 id 的通知**。
 *
 * 它不需要响应，所以没有 pending 可等 —— 但它必须发，否则有 server 会认为
 * 握手没完成而拒绝后续请求。
 */
function initializedNotification() {
  return { jsonrpc: JSONRPC, method: 'notifications/initialized' };
}

/** 问对端有哪些工具。`cursor` 只在翻页时给（真实 server 可能分页） */
function toolsListRequest(id, cursor) {
  const msg = { jsonrpc: JSONRPC, id: id, method: 'tools/list' };
  if (cursor) msg.params = { cursor: cursor };
  return msg;
}

/** 调一个工具。`arguments` 是模型给的那份参数对象 */
function toolsCallRequest(id, name, args) {
  return {
    jsonrpc: JSONRPC,
    id: id,
    method: 'tools/call',
    params: { name: name, arguments: args && typeof args === 'object' ? args : {} },
  };
}

/* -------------------------------------------------- 结果 → 给模型看的文本 */

/**
 * `tools/call` 的 result 是**内容块数组**，不是一个字符串 —— 这是 MCP 的形状。
 *
 * 本客户端认识三种块：text / image / resource，其余如实标注类型。
 * 图片没法给模型看（模型不能读图），所以只留一行占位，不假装读到了。
 */
function contentToText(result) {
  if (!result) return '';

  const parts = [];
  const blocks = Array.isArray(result.content) ? result.content : [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b) continue;
    if (b.type === 'text') {
      parts.push(String(b.text == null ? '' : b.text));
    } else if (b.type === 'image') {
      parts.push('[图片 ' + (b.mimeType || '未知类型') + '，这里显示不出来]');
    } else if (b.type === 'resource') {
      const r = b.resource || {};
      parts.push('[资源 ' + (r.uri || '') + ']\n' + (r.text != null ? String(r.text) : '(二进制资源，读不了)'));
    } else {
      parts.push('[' + (b.type || '未知内容块') + ']');
    }
  }

  // 有的 server 只给 structuredContent，不给 content 块
  if (parts.length === 0 && result.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(result.structuredContent, null, 2));
    } catch (e) {
      parts.push(String(result.structuredContent));
    }
  }

  return parts.join('\n\n').trim();
}

module.exports = {
  MCP_PROTOCOL_VERSION,
  encodeFrame,
  parseFrame,
  isResponse,
  isNotification,
  initializeRequest,
  initializedNotification,
  toolsListRequest,
  toolsCallRequest,
  contentToText,
};
