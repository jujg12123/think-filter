'use strict';

/*
 * history.js — 请求侧归一化。
 * @author jujg12123
 *
 * 上游硬约束（实测）：tool_call_id 必须是上游自己签发过的 id，
 * 客户端自己编的（call_1 / call_00_a1 / 我们 mint 的 call_tf_*）一律 400
 * Invalid request parameter。
 *
 * 对策：凡是"非上游签发格式"的工具调用，在转发前把那一对人体展平成文本：
 *   assistant.tool_calls  -> content 里追加 ```json {"name":..,"arguments":..} ```
 *   role:"tool" 结果      -> 转成 role:"user" 的 [工具结果] 文本
 * 这样上游永远看不到非法 id，模型仍能看到完整的调用/结果上下文。
 *
 * 反过来，上游自己签发的 id（call_12_xxxxxxxx...）原样透传，保持结构化语义。
 */

// 上游签发格式：call_<2位数字>_<至少18位 base62/下划线>
const STRICT_ID_RE = /^call_\d{2}_[A-Za-z0-9_]{18,}$/;

// 工具结果展平成 user 文本时的截断上限。
// 不截的话：模型会把整段工具输出抄进 reasoning（实测），思考链被几十 KB
// 环境原文淹没，用户看不到真正的思考。
function parsePositiveInt(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.trunc(n);
}

const TOOL_RESULT_MAX = parsePositiveInt(process.env.TOOL_RESULT_MAX, 6000);

function truncateToolResult(text) {
  const t = String(text == null ? '' : text);
  if (t.length <= TOOL_RESULT_MAX) return t;
  return t.slice(0, TOOL_RESULT_MAX)
    + '\n...[工具结果过长，已截断：原 ' + t.length + ' 字符，保留前 ' + TOOL_RESULT_MAX + ']';
}

function isUpstreamId(id) {
  return typeof id === 'string' && STRICT_ID_RE.test(id);
}

function flattenCallsToText(toolCalls) {
  const blocks = [];
  for (const tc of toolCalls) {
    const fn = (tc && tc.function) || {};
    let args = fn.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch (_) { /* 保留原串 */ }
    }
    blocks.push('```json\n' + JSON.stringify({ name: fn.name, arguments: args }) + '\n```');
  }
  return blocks.join('\n\n');
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => {
      if (typeof p === 'string') return p;
      if (p && typeof p.text === 'string') return p.text;
      return '';
    }).join('');
  }
  return '';
}

/**
 * @param {Array} messages 客户端发来的 messages
 * @param {{forceFlatten?:boolean}} opts
 * @returns {{messages:Array, flattened:number, toolMessagesConverted:number}}
 */
function normalizeMessages(messages, opts) {
  if (!Array.isArray(messages) || messages.length === 0) return { messages, flattened: 0, toolMessagesConverted: 0 };
  const force = Boolean(opts && opts.forceFlatten);
  // 快速路径：无非法 tool_call_id 且无需合并相邻 user 消息时直接原样返回，避免无谓拷贝
  if (!force) {
    let needsWork = false;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (!m || typeof m !== 'object') continue;
      if (m.role === 'tool' && !isUpstreamId(m.tool_call_id)) { needsWork = true; break; }
      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.some((tc) => !isUpstreamId(tc && tc.id))) { needsWork = true; break; }
      if (i > 0 && m.role === 'user' && messages[i - 1] && messages[i - 1].role === 'user'
        && typeof m.content === 'string' && typeof messages[i - 1].content === 'string') { needsWork = true; break; }
    }
    if (!needsWork) return { messages, flattened: 0, toolMessagesConverted: 0 };
  }
  const flattenIds = new Set();
  let flattened = 0;

  const out = messages.map((m) => {
    if (!m || typeof m !== 'object') return m;
    const msg = Object.assign({}, m);

    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const bad = force || msg.tool_calls.some((tc) => !isUpstreamId(tc && tc.id));
      if (bad) {
        const text = flattenCallsToText(msg.tool_calls);
        if (Array.isArray(msg.content)) {
          // 保留多模态分片（如 image_url），仅追加文本形式的工具调用记录
          const parts = msg.content.slice();
          parts.push({ type: 'text', text: (parts.some((p) => p && typeof p.text === 'string' && p.text) ? '\n\n' : '') + text });
          msg.content = parts;
        } else {
          const base = contentToText(msg.content);
          msg.content = base ? base + '\n\n' + text : text;
        }
        for (const tc of msg.tool_calls) if (tc && tc.id) flattenIds.add(tc.id);
        delete msg.tool_calls;
        flattened++;
      }
    }
    return msg;
  });

  let toolMessagesConverted = 0;
  const out2 = out.map((m) => {
    if (!m || m.role !== 'tool') return m;
    const id = m.tool_call_id;
    if (!force && isUpstreamId(id) && !flattenIds.has(id)) return m;
    toolMessagesConverted++;
    const body = truncateToolResult(contentToText(m.content));
    return {
      role: 'user',
      content: '[工具结果' + (m.name ? ' ' + m.name : '') + ']\n' + body,
    };
  });

  // 相邻同角色 user 消息合并，减少上游挑剔
  const merged = [];
  for (const m of out2) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === 'user' && m && m.role === 'user'
      && typeof prev.content === 'string' && typeof m.content === 'string') {
      prev.content = prev.content + '\n\n' + m.content;
      continue;
    }
    merged.push(m);
  }

  return { messages: merged, flattened, toolMessagesConverted };
}

/**
 * /v1/responses 的 input 归一化。
 * function_call / function_call_output 里的 call_id 若不是上游签发格式，
 * 上游同样返回 400 Invalid request parameter（已实测）。
 * 对策与 messages 一致：展平成普通 message。
 */
function normalizeResponsesInput(input, opts) {
  if (!Array.isArray(input) || input.length === 0) return { input, flattened: 0, outputsConverted: 0 };
  const force = Boolean(opts && opts.forceFlatten);
  if (!force && !input.some((it) => it && (it.type === 'function_call' || it.type === 'function_call_output') && !isUpstreamId(it.call_id))) {
    return { input, flattened: 0, outputsConverted: 0 };
  }
  const badIds = new Set();
  let flattened = 0;
  let outputsConverted = 0;

  const pass1 = input.map((it) => {
    if (!it || typeof it !== 'object') return it;
    if (it.type === 'function_call') {
      const id = it.call_id;
      if (force || !isUpstreamId(id)) {
        badIds.add(id);
        flattened++;
        let args = it.arguments;
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch (_) {} }
        const text = '```json\n' + JSON.stringify({ name: it.name, arguments: args }) + '\n```';
        return {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text }],
        };
      }
    }
    return it;
  });

  const pass2 = pass1.map((it) => {
    if (!it || typeof it !== 'object') return it;
    if (it.type === 'function_call_output') {
      const id = it.call_id;
      if (force || badIds.has(id) || !isUpstreamId(id)) {
        outputsConverted++;
        const body = truncateToolResult(typeof it.output === 'string' ? it.output : JSON.stringify(it.output));
        return {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '[工具结果]\n' + body }],
        };
      }
    }
    return it;
  });

  return { input: pass2, flattened, outputsConverted };
}

/**
 * /v1/responses 的工具 schema 方言修正。
 * Chat Completions 用嵌套：{type:"function", function:{name, parameters}}
 * Responses 用扁平：      {type:"function", name, description, parameters}
 * 部分上游对 /responses 只认扁平，送嵌套会 400「模型无法处理此请求」。
 * 这里把嵌套形态就地摊平。
 */
function flattenToolsForResponses(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return { tools, changed: 0 };
  if (!tools.some((t) => t && t.type === 'function' && t.function && typeof t.function === 'object')) {
    return { tools, changed: 0 };
  }
  let changed = 0;
  const out = tools.map((t) => {
    if (!t || typeof t !== 'object') return t;
    if (t.type !== 'function' || !t.function || typeof t.function !== 'object') return t;
    const fn = t.function;
    const flat = { type: 'function', name: fn.name };
    if (fn.description !== undefined) flat.description = fn.description;
    if (fn.parameters !== undefined) flat.parameters = fn.parameters;
    if (fn.strict !== undefined) flat.strict = fn.strict;
    changed++;
    return flat;
  });
  return { tools: out, changed };
}

/** 提取本次请求声明的工具名集合 */
function allowedToolsOf(body) {
  const set = new Set();
  const tools = body && Array.isArray(body.tools) ? body.tools : [];
  for (const t of tools) {
    const fn = (t && t.function) || t;
    if (fn && typeof fn.name === 'string') set.add(fn.name);
  }
  return set;
}

module.exports = { normalizeMessages, normalizeResponsesInput, flattenToolsForResponses, allowedToolsOf, isUpstreamId, STRICT_ID_RE, parsePositiveInt };
