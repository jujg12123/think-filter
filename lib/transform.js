'use strict';

/*
 * transform.js — 响应侧：把上游 payload 洗成干净的 payload。
 * @author jujg12123
 *
 * 非流式：transformMessage()
 * 流式：  Session.feed(delta) -> 若干输出 delta
 *
 * 通道规则：
 *   content   -> 先过 ThinkSplitter（思考块转 reasoning），再过 ToolGate（工具调用文字转 tool_calls）
 *   reasoning -> 直接进 reasoning_content
 */

const { ThinkSplitter, cleanReasoningText } = require('./sanitize');
const { ToolGate, extractAll, unwrapNestedArgs } = require('./tooltext');
const { RepeatGuard } = require('./guard');

let mintSeq = 0;
function mintId() {
  mintSeq = (mintSeq + 1) % 1e6;
  const hex = Math.random().toString(36).slice(2, 10);
  // 故意不匹配上游签发格式（call_<2位数字>_<长串>），
  // 这样请求侧会把它当"非上游 id"展平成文本，避免上游 400。
  return `call_tf_${mintSeq}_${hex}`;
}

function joinEvents(events, type) {
  let s = '';
  for (const e of events) if (e.type === type) s += e.text;
  return s;
}

/**
 * 非流式改写一条 message。
 * ctx: { allowedTools:Set, keepToolText:boolean }
 */
function _processTextSegment(text, allowed, unclosedPolicy) {
  let content = text;
  let reasoning = '';
  let calls = [];
  let moved = '';
  if (text) {
    const sp = new ThinkSplitter({ unclosedPolicy });
    const ev = sp.feed(text).concat(sp.end(unclosedPolicy));
    content = joinEvents(ev, 'content');
    reasoning = joinEvents(ev, 'reasoning');
  }
  if (allowed.size > 0 && content) {
    const r = extractAll(content, allowed);
    content = r.text;
    calls = r.calls;
    // 解析不掉的"调用样式"文字：搬进 reasoning，绝不留正文
    moved = r.moved || '';
  }
  if (moved) reasoning = reasoning ? reasoning + '\n' + moved : moved;
  return { content, reasoning, calls };
}

function transformMessageWithMeta(msg, ctx) {
  const out = Object.assign({}, msg);
  const allowed = (ctx && ctx.allowedTools) || new Set();
  const unclosedPolicy = ctx && ctx.unclosedPolicy;
  const originalReasoning = typeof out.reasoning_content === 'string' ? out.reasoning_content : '';
  const cleanedOrigReasoning = cleanReasoningText(originalReasoning);

  let reasoningParts = [];
  let calls = [];
  let contentChanged = false;

  if (Array.isArray(out.content)) {
    // 多模态 content 数组：仅清洗 type === 'text' 分片，原样保留 image_url 等非文本分片
    const newParts = [];
    for (const part of out.content) {
      if (part && part.type === 'text' && typeof part.text === 'string') {
        const res = _processTextSegment(part.text, allowed, unclosedPolicy);
        if (res.content !== part.text) contentChanged = true;
        if (res.reasoning) reasoningParts.push(res.reasoning);
        if (res.calls.length) calls.push(...res.calls);
        newParts.push(Object.assign({}, part, { text: res.content }));
      } else {
        newParts.push(part);
      }
    }
    out.content = newParts;
  } else if (typeof out.content === 'string') {
    const res = _processTextSegment(out.content, allowed, unclosedPolicy);
    if (res.content !== out.content) contentChanged = true;
    if (res.reasoning) reasoningParts.push(res.reasoning);
    if (res.calls.length) calls.push(...res.calls);
    out.content = res.content;
  }

  const reasoning = reasoningParts.join('\n');
  const mergedReasoning = [cleanedOrigReasoning, reasoning].filter(Boolean).join('\n');
  if (mergedReasoning) out.reasoning_content = mergedReasoning;
  else if (originalReasoning) out.reasoning_content = originalReasoning;

  let argsChanged = false;
  const existing = Array.isArray(out.tool_calls) ? out.tool_calls.map((tc) => {
    if (!tc || !tc.function) return tc;
    const unwrapped = unwrapNestedArgs(tc.function.arguments);
    if (unwrapped !== tc.function.arguments) argsChanged = true;
    return Object.assign({}, tc, {
      function: Object.assign({}, tc.function, { arguments: unwrapped }),
    });
  }) : [];
  for (const c of calls) {
    existing.push({
      id: mintId(),
      type: 'function',
      function: { name: c.name, arguments: unwrapNestedArgs(c.arguments) },
    });
  }
  if (existing.length) out.tool_calls = existing;
  else delete out.tool_calls;

  const thinkingMoved = Boolean(reasoning) || (cleanedOrigReasoning !== originalReasoning);
  const changed = contentChanged || thinkingMoved || calls.length > 0 || argsChanged;
  return { message: out, changed, thinkingMoved, callsRecovered: calls.length };
}

function transformMessage(msg, ctx) {
  return transformMessageWithMeta(msg, ctx).message;
}

/** 非流式：改写整个响应体，并返回变更元数据 */
function transformResponseWithMeta(obj, ctx) {
  let changed = false;
  let thinkingMoved = 0;
  let callsRecovered = 0;
  if (!obj || !Array.isArray(obj.choices)) return { response: obj, changed, thinkingMoved, callsRecovered };
  for (const choice of obj.choices) {
    if (choice && choice.message) {
      const before = Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls.length : 0;
      const r = transformMessageWithMeta(choice.message, ctx);
      choice.message = r.message;
      if (r.changed) changed = true;
      if (r.thinkingMoved) thinkingMoved++;
      callsRecovered += r.callsRecovered;
      const after = Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls.length : 0;
      if (after > before && (choice.finish_reason === 'stop' || choice.finish_reason == null)) {
        choice.finish_reason = 'tool_calls';
        changed = true;
      }
    }
  }
  return { response: obj, changed, thinkingMoved, callsRecovered };
}

/** 非流式：改写整个响应体（向后兼容，原地修改并返回 obj） */
function transformResponse(obj, ctx) {
  return transformResponseWithMeta(obj, ctx).response;
}

/** 单条 choice 的流式状态 */
class ChoiceState {
  constructor(index, ctx) {
    this.index = index;
    this.ctx = ctx;
    this.splitter = new ThinkSplitter({ unclosedPolicy: ctx && ctx.unclosedPolicy });
    this.gate = new ToolGate((ctx && ctx.allowedTools) || new Set(), {
      keepTruncated: Boolean(ctx && ctx.keepTruncated),
    });
    this.finishReason = null;
    this.emittedToolCall = false;
    this.nextToolIndex = 0;      // 合成调用递增索引
    this.maxUpstreamIndex = -1;  // 上游已占用的最大 tool_calls.index
    this.usedToolIndices = new Set(); // 已发出的 tool_calls.index，防止任何先后顺序的冲突
    this.guard = new RepeatGuard({
      enabled: !(ctx && ctx.repeatGuard === false),
      maxRepeat: (ctx && ctx.repeatMaxRepeat) || undefined,
    });
    this.tripped = false;
    // 上游结构化 tool_calls 分片缓冲：等 arguments 完整后再下发，
    // 这样才能对"嵌套 arguments"（{"arguments":{...}}）整体解包，
    // 不然 DSH 校验会报 missing required property。
    this.pendingCalls = new Map();
  }

  _allocSynthIndex() {
    let idx = Math.max(this.nextToolIndex, this.maxUpstreamIndex + 1);
    while (this.usedToolIndices.has(idx)) idx++;
    this.nextToolIndex = idx + 1;
    this.usedToolIndices.add(idx);
    return idx;
  }

  _flushPendingCalls(deltas) {
    if (!this.pendingCalls.size) return;
    for (const [idx, p] of this.pendingCalls) {
      let outIdx = idx;
      if (this.usedToolIndices.has(outIdx)) {
        outIdx = this._allocSynthIndex();
      } else {
        this.usedToolIndices.add(outIdx);
        if (outIdx > this.maxUpstreamIndex) this.maxUpstreamIndex = outIdx;
      }
      deltas.push({
        tool_calls: [{
          index: outIdx,
          id: p.id || mintId(),
          type: 'function',
          function: { name: p.name, arguments: unwrapNestedArgs(p.args) },
        }],
      });
    }
    this.pendingCalls.clear();
  }

  /** 输入一个上游 delta，返回要往客户端写的 delta 列表 */
  feed(delta) {
    const deltas = [];
    const base = {};

    if (delta && typeof delta.role === 'string') base.role = delta.role;

    const reasoningIn = delta && typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
    const contentIn = delta && typeof delta.content === 'string' ? delta.content : '';

    const push = (extra) => { deltas.push(Object.assign({}, base, extra)); };

    // 退化循环检测：两个通道都要看，退化可能发生在思考里
    if (!this.tripped) {
      if (reasoningIn) this.guard.push(reasoningIn);
      if (contentIn) this.guard.push(contentIn);
      if (this.guard.tripped) this.tripped = true;
    }

    // 上游真实结构化工具调用：分片聚合，end() 时统一输出（解包嵌套 arguments）
    if (delta && Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
      for (const tc of delta.tool_calls) {
        if (!tc || !tc.function) continue;
        const idx = typeof tc.index === 'number' ? tc.index : this.pendingCalls.size;
        if (idx > this.maxUpstreamIndex) this.maxUpstreamIndex = idx;
        let p = this.pendingCalls.get(idx);
        if (!p) { p = { id: null, name: null, args: '' }; this.pendingCalls.set(idx, p); }
        if (tc.id) p.id = p.id || tc.id;
        if (tc.function.name) p.name = tc.function.name;
        if (typeof tc.function.arguments === 'string' && tc.function.arguments) p.args += tc.function.arguments;
      }
      this.emittedToolCall = true;
    }

    if (reasoningIn) push({ reasoning_content: cleanReasoningText(reasoningIn) });

    if (contentIn) {
      const thinkEvents = this.splitter.feed(contentIn);
      for (const ev of thinkEvents) {
        if (ev.type === 'reasoning') {
          push({ reasoning_content: ev.text });
        } else {
          for (const ge of this.gate.feed(ev.text)) {
            if (ge.type === 'content') push({ content: ge.text });
            else {
              deltas.push(Object.assign({}, base, {
                tool_calls: [{
                  index: this._allocSynthIndex(),
                  id: mintId(),
                  type: 'function',
                  function: { name: ge.name, arguments: ge.arguments },
                }],
              }));
              this.emittedToolCall = true;
            }
          }
        }
      }
    }

    return deltas;
  }

  end() {
    const deltas = [];
    const base = {};
    this._flushPendingCalls(deltas);
    const flushThink = this.splitter.end(this.ctx && this.ctx.unclosedPolicy);
    for (const ev of flushThink) {
      if (ev.type === 'reasoning') deltas.push({ reasoning_content: ev.text });
      else {
        for (const ge of this.gate.feed(ev.text)) {
          if (ge.type === 'content') deltas.push({ content: ge.text });
          else deltas.push({
            tool_calls: [{
              index: this._allocSynthIndex(),
              id: mintId(),
              type: 'function',
              function: { name: ge.name, arguments: ge.arguments },
            }],
          });
        }
      }
    }
    for (const ge of this.gate.end()) {
      if (ge.type === 'content') deltas.push({ content: ge.text });
      else deltas.push({
        tool_calls: [{
          index: this._allocSynthIndex(),
          id: mintId(),
          type: 'function',
          function: { name: ge.name, arguments: ge.arguments },
        }],
      });
    }
    for (const d of deltas) if (Array.isArray(d.tool_calls)) this.emittedToolCall = true;
    return deltas;
  }
}

module.exports = { transformMessage, transformMessageWithMeta, transformResponse, transformResponseWithMeta, ChoiceState, mintId };
