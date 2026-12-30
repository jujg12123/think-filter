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
function transformMessage(msg, ctx) {
  const out = Object.assign({}, msg);
  const allowed = (ctx && ctx.allowedTools) || new Set();
  const originalContent = typeof out.content === 'string' ? out.content : '';
  const originalReasoning = typeof out.reasoning_content === 'string' ? out.reasoning_content : '';

  let content = originalContent;
  let reasoning = '';

  if (originalContent) {
    const sp = new ThinkSplitter();
    const ev = sp.feed(originalContent).concat(sp.end(ctx && ctx.unclosedPolicy));
    content = joinEvents(ev, 'content');
    reasoning = joinEvents(ev, 'reasoning');
  }

  let calls = [];
  let moved = '';
  if (allowed.size > 0 && content) {
    const r = extractAll(content, allowed);
    content = r.text;
    calls = r.calls;
    // 解析不掉的"调用样式"文字：搬进 reasoning，绝不留正文
    moved = r.moved || '';
  }
  if (moved) reasoning = reasoning ? reasoning + '\n' + moved : moved;

  out.content = content;
  const mergedReasoning = [cleanReasoningText(originalReasoning), reasoning].filter(Boolean).join('\n');
  if (mergedReasoning) out.reasoning_content = mergedReasoning;
  else if (originalReasoning) out.reasoning_content = originalReasoning;

  const existing = Array.isArray(out.tool_calls) ? out.tool_calls.map((tc) => {
    if (!tc || !tc.function) return tc;
    return Object.assign({}, tc, {
      function: Object.assign({}, tc.function, { arguments: unwrapNestedArgs(tc.function.arguments) }),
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

  return out;
}

/** 非流式：改写整个响应体 */
function transformResponse(obj, ctx) {
  if (!obj || !Array.isArray(obj.choices)) return obj;
  for (const choice of obj.choices) {
    if (choice && choice.message) {
      const before = Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls.length : 0;
      choice.message = transformMessage(choice.message, ctx);
      const after = Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls.length : 0;
      if (after > before && (choice.finish_reason === 'stop' || choice.finish_reason == null)) {
        choice.finish_reason = 'tool_calls';
      }
    }
  }
  return obj;
}

/** 单条 choice 的流式状态 */
class ChoiceState {
  constructor(index, ctx) {
    this.index = index;
    this.ctx = ctx;
    this.splitter = new ThinkSplitter();
    this.gate = new ToolGate((ctx && ctx.allowedTools) || new Set(), {
      keepTruncated: Boolean(ctx && ctx.keepTruncated),
    });
    this.finishReason = null;
    this.emittedToolCall = false;
    this.nextToolIndex = 0;   // 合成调用要各自递增，否则下游按 index 归并会把参数串台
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

  _flushPendingCalls(deltas) {
    if (!this.pendingCalls.size) return;
    for (const [idx, p] of this.pendingCalls) {
      deltas.push({
        tool_calls: [{
          index: idx,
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
                  index: this.nextToolIndex++,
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
              index: this.nextToolIndex++,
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
          index: this.nextToolIndex++,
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

module.exports = { transformMessage, transformResponse, ChoiceState, mintId };
