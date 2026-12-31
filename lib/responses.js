'use strict';

/*
 * responses.js — /v1/responses（OpenAI Responses API）的事件级转换。
 * @author jujg12123
 *
 * 与 chat/completions 的区别：协议是事件流，不是 delta 累加。
 *   推理   -> response.reasoning_text.delta   {delta, item_id, output_index}
 *   正文   -> response.output_text.delta      {delta, item_id, output_index}
 *   工具   -> response.output_item.added      {item:{type:"function_call", id, call_id, name, arguments:""}}
 *            response.function_call_arguments.delta {delta, item_id, output_index}
 *            response.function_call_arguments.done
 *            response.output_item.done
 *
 * 所以我们做的事和 chat 侧一致，只是换到事件层：
 *   1. output_text 里出现思考定界符 -> 改写成 reasoning_text.delta
 *   2. output_text 里出现工具调用文字 -> 改写成 function_call 事件组
 *   3. output_text.done / content_part.done / output_item.done / response.completed
 *      里的 text 必须跟着改，否则客户端最后拿到的还是脏文本
 */

const { ThinkSplitter, cleanReasoningText } = require('./sanitize');
const { ToolGate, extractAll, unwrapNestedArgs } = require('./tooltext');
const { RepeatGuard } = require('./guard');

let seq = 0;
function mintCallId() {
  seq = (seq + 1) % 1e6;
  return `call_tf_${seq}_${Math.random().toString(36).slice(2, 10)}`;
}
function mintItemId(prefix) {
  return `${prefix}_${Math.random().toString(36).slice(2, 12)}`;
}

function isTextDelta(ev) {
  return ev && ev.type === 'response.output_text.delta' && typeof ev.delta === 'string';
}
/** 上游把思考放哪一类事件里。不同上游方言不同：
 *   response.reasoning_text.delta            （如 api.emooo.cc）
 *   response.reasoning_summary_text.delta    （部分中转站）
 *   response.reasoning.delta
 */
const REASONING_DELTA_TYPES = [
  'response.reasoning_text.delta',
  'response.reasoning_summary_text.delta',
  'response.reasoning.delta',
];
function isReasoningDelta(ev) {
  return Boolean(ev && REASONING_DELTA_TYPES.includes(ev.type));
}
function isReasoningSummary(ev) {
  return Boolean(ev && typeof ev.type === 'string'
    && (ev.type.includes('reasoning_summary') || ev.type === 'response.reasoning.delta'));
}

/**
 * 流式会话：一个 HTTP 响应一个实例。
 */
class ResponsesSession {
  constructor(ctx) {
    this.ctx = ctx || {};
    this.allowed = (ctx && ctx.allowedTools) || new Set();
    this.splitter = new ThinkSplitter({ unclosedPolicy: this.ctx.unclosedPolicy });
    this.gate = new ToolGate(this.allowed, { keepTruncated: Boolean(ctx && ctx.keepTruncated) });

    this.textItemId = null;
    this.textOutputIndex = 0;
    this.textAgg = '';            // 已放行的干净正文
    this.sawTextDelta = false;    // 有没有真的向下游发过正文
    this.sawTextInput = false;    // 上游有没有发过 output_text.delta（决定 done/completed 里以谁为准）
    this.maxOutputIndex = -1;     // 上游已用到的 output_index 上界，合成 item 从这里往后排
    this.reasoningItemId = null;
    this.reasoningOutputIndex = null;
    // 合成思考事件时必须跟上游用同一种方言，否则一条流里两种事件混用，
    // 客户端只认其中一种，另一半就渲染不出来。
    this.reasoningDialect = null;   // 'summary' | 'text'
    this.pendingReasoning = [];    // 等待分配 item 的推理片段
    this.calls = [];               // 合成出来的工具调用
    this.pendingFc = new Map();    // 上游 function_call 事件组缓冲 Map<key, fc>（支持并发/交错调用）
    this.stats = { thinkingMoved: 0, callsRecovered: 0, dirty: 0 };
    this.guard = new RepeatGuard({
      enabled: !(ctx && ctx.repeatGuard === false),
      maxRepeat: (ctx && ctx.repeatMaxRepeat) || undefined,
    });
    this.tripped = false;
  }

  _allocOutputIndex() {
    this.maxOutputIndex += 1;
    return this.maxOutputIndex;
  }

  _reasoningEvent(text, seqNum) {
    const cleanedText = cleanReasoningText(text);
    // 没有已存在的 reasoning item 时，先补一个 added 事件
    const out = [];
    if (!this.reasoningItemId) {
      this.reasoningItemId = mintItemId('rs');
      this.reasoningOutputIndex = this._allocOutputIndex();
      out.push({
        type: 'response.output_item.added',
        item: { type: 'reasoning', id: this.reasoningItemId, status: 'in_progress', content: [], summary: [], encrypted_content: null },
        output_index: this.reasoningOutputIndex,
        sequence_number: seqNum,
      });
      if (this.reasoningDialect === 'summary') {
        out.push({
          type: 'response.reasoning_summary_part.added',
          item_id: this.reasoningItemId,
          output_index: this.reasoningOutputIndex,
          part: { type: 'summary_text', text: '' },
          summary_index: 0,
          sequence_number: seqNum,
        });
      } else {
        out.push({
          type: 'response.content_part.added',
          content_index: 0,
          item_id: this.reasoningItemId,
          output_index: this.reasoningOutputIndex,
          part: { type: 'reasoning_text', text: '' },
          sequence_number: seqNum,
        });
      }
    }

    if (this.reasoningDialect === 'summary') {
      out.push({
        type: 'response.reasoning_summary_text.delta',
        delta: cleanedText,
        item_id: this.reasoningItemId,
        output_index: this.reasoningOutputIndex,
        summary_index: 0,
        sequence_number: seqNum,
      });
    } else {
      out.push({
        type: 'response.reasoning_text.delta',
        content_index: 0,
        delta: cleanedText,
        item_id: this.reasoningItemId,
        output_index: this.reasoningOutputIndex,
        sequence_number: seqNum,
      });
    }
    this.stats.thinkingMoved++;
    return out;
  }

  _textEvent(text, seqNum) {
    if (!text) return [];
    if (!this.textItemId) this.textItemId = mintItemId('msg');   // 只 mint 一次，否则一条消息被拆成 N 个 item
    this.textAgg += text;
    this.sawTextDelta = true;
    return [{
      type: 'response.output_text.delta',
      content_index: 0,
      delta: text,
      item_id: this.textItemId,
      logprobs: [],
      output_index: this.textOutputIndex,
      sequence_number: seqNum,
    }];
  }

  _callEvents(call, seqNum) {
    const itemId = mintItemId('fc');
    const callId = mintCallId();
    const outIndex = this._allocOutputIndex();
    const args = unwrapNestedArgs(call.arguments);
    this.calls.push({ itemId, callId, name: call.name, arguments: args, outputIndex: outIndex });
    this.stats.callsRecovered++;
    return [
      {
        type: 'response.output_item.added',
        item: { type: 'function_call', id: itemId, status: 'in_progress', arguments: '', call_id: callId, name: call.name },
        output_index: outIndex,
        sequence_number: seqNum,
      },
      {
        type: 'response.function_call_arguments.delta',
        delta: args,
        item_id: itemId,
        output_index: outIndex,
        sequence_number: seqNum,
      },
      {
        type: 'response.function_call_arguments.done',
        arguments: args,
        item_id: itemId,
        output_index: outIndex,
        sequence_number: seqNum,
      },
      {
        type: 'response.output_item.done',
        item: { type: 'function_call', id: itemId, status: 'completed', arguments: args, call_id: callId, name: call.name },
        output_index: outIndex,
        sequence_number: seqNum,
      },
    ];
  }

  /** 把一段上游正文推进流水线，产出要发给下游的事件 */
  _processText(text, seqNum) {
    const out = [];
    if (!text) return out;

    const thinkEvents = this.splitter.feed(text);
    for (const ev of thinkEvents) {
      if (ev.type === 'reasoning') {
        out.push(...this._reasoningEvent(ev.text, seqNum));
      } else {
        for (const ge of this.gate.feed(ev.text)) {
          if (ge.type === 'content') out.push(...this._textEvent(ge.text, seqNum));
          else out.push(...this._callEvents(ge, seqNum));
        }
      }
    }
    return out;
  }

  /** 收尾：把闸门和思考块里的残余冲出来 */
  _flush(seqNum) {
    const out = [];
    for (const ev of this.splitter.end(this.ctx.unclosedPolicy)) {
      if (ev.type === 'reasoning') out.push(...this._reasoningEvent(ev.text, seqNum));
      else for (const ge of this.gate.feed(ev.text)) {
        if (ge.type === 'content') out.push(...this._textEvent(ge.text, seqNum));
        else out.push(...this._callEvents(ge, seqNum));
      }
    }
    for (const ge of this.gate.end()) {
      if (ge.type === 'content') out.push(...this._textEvent(ge.text, seqNum));
      else out.push(...this._callEvents(ge, seqNum));
    }
    if (this.pendingFc.size) out.push(...this._flushAllFc(seqNum));
    return out;
  }

  _fcKey(ev) {
    if (ev && ev.item && ev.item.id) return String(ev.item.id);
    if (ev && ev.item_id) return String(ev.item_id);
    if (ev && typeof ev.output_index === 'number') return 'idx:' + ev.output_index;
    return 'default';
  }

  /** 上游单个 function_call 事件组收尾：完整 arguments 解包后统一输出 */
  _flushFc(key, seqNum) {
    const fc = this.pendingFc.get(key);
    this.pendingFc.delete(key);
    if (!fc) return [];
    const argsStr = unwrapNestedArgs(fc.args);
    const itemId = fc.itemId;
    const outIndex = fc.outIndex;
    return [
      {
        type: 'response.output_item.added',
        item: { type: 'function_call', id: itemId, status: 'in_progress', arguments: '', call_id: fc.callId, name: fc.name },
        output_index: outIndex,
        sequence_number: seqNum,
      },
      {
        type: 'response.function_call_arguments.delta',
        delta: argsStr,
        item_id: itemId,
        output_index: outIndex,
        sequence_number: seqNum,
      },
      {
        type: 'response.function_call_arguments.done',
        arguments: argsStr,
        item_id: itemId,
        output_index: outIndex,
        sequence_number: seqNum,
      },
      {
        type: 'response.output_item.done',
        item: { type: 'function_call', id: itemId, status: 'completed', arguments: argsStr, call_id: fc.callId, name: fc.name },
        output_index: outIndex,
        sequence_number: seqNum,
      },
    ];
  }

  _flushAllFc(seqNum) {
    const out = [];
    for (const key of Array.from(this.pendingFc.keys())) {
      out.push(...this._flushFc(key, seqNum));
    }
    return out;
  }

  /**
   * 处理一个上游事件，返回要发给下游的事件数组。
   */
  handle(ev) {
    const out = [];
    if (!ev || typeof ev.type !== 'string') { out.push(ev); return out; }
    const seqNum = ev.sequence_number;

    // 记住 item 身份
    if (ev.type === 'response.output_item.added' && ev.item) {
      if (ev.item.type === 'reasoning') {
        this.reasoningItemId = ev.item.id;
        this.reasoningOutputIndex = ev.output_index;
      } else if (ev.item.type === 'message') {
        this.textItemId = ev.item.id;
        this.textOutputIndex = ev.output_index;
      }
    }

    if (typeof ev.output_index === 'number' && ev.output_index > this.maxOutputIndex) {
      this.maxOutputIndex = ev.output_index;
    }

    if (!this.tripped) {
      if (isTextDelta(ev) || isReasoningDelta(ev)) {
        if (typeof ev.delta === 'string') this.guard.push(ev.delta);
        if (this.guard.tripped) this.tripped = true;
      }
    }

    // 学上游方言：一旦看到 summary 类事件，后面合成的思考也用 summary
    if (this.reasoningDialect === null && isReasoningSummary(ev)) {
      this.reasoningDialect = 'summary';
    }

    if (isReasoningDelta(ev)) {
      if (ev.item_id) { this.reasoningItemId = ev.item_id; this.reasoningOutputIndex = ev.output_index; }
      out.push(Object.assign({}, ev, { delta: cleanReasoningText(ev.delta) }));
      return out;
    }

    if (isTextDelta(ev)) {
      this.sawTextInput = true;
      if (ev.item_id) { this.textItemId = ev.item_id; this.textOutputIndex = ev.output_index; }
      out.push(...this._processText(ev.delta, seqNum));
      return out;
    }

    // 正文结束类事件：先冲干净，再把 text 换成我们放行过的聚合
    if (ev.type === 'response.output_text.done') {
      out.push(...this._flush(seqNum));
      const fixed = this.sawTextInput ? Object.assign({}, ev, { text: this.textAgg }) : ev;
      out.push(fixed);
      return out;
    }
    if (ev.type === 'response.content_part.done' && ev.part && ev.part.type === 'output_text') {
      out.push(...this._flush(seqNum));
      const part = this.sawTextInput ? Object.assign({}, ev.part, { text: this.textAgg }) : ev.part;
      out.push(Object.assign({}, ev, { part }));
      return out;
    }
    if (ev.type === 'response.output_item.done' && ev.item && ev.item.type === 'message') {
      out.push(...this._flush(seqNum));
      const item = !this.sawTextInput ? ev.item : Object.assign({}, ev.item, {
        content: (ev.item.content || []).map((c) => (c && c.type === 'output_text')
          ? Object.assign({}, c, { text: this.textAgg })
          : c),
      });
      out.push(Object.assign({}, ev, { item }));
      return out;
    }
    // 上游 function_call 事件组：按 item_id 独立缓冲到 done/output_item.done 再整体输出（可解包嵌套 arguments）
    if (ev.type === 'response.output_item.added' && ev.item && ev.item.type === 'function_call') {
      const key = this._fcKey(ev);
      this.pendingFc.set(key, {
        itemId: ev.item.id,
        callId: ev.item.call_id,
        name: ev.item.name,
        args: '',
        outIndex: ev.output_index,
      });
      return out;
    }
    if (ev.type === 'response.function_call_arguments.delta') {
      const key = this._fcKey(ev);
      const fc = this.pendingFc.get(key);
      if (fc) {
        if (typeof ev.delta === 'string') fc.args += ev.delta;
        return out;
      }
    }
    if (ev.type === 'response.function_call_arguments.done') {
      const key = this._fcKey(ev);
      if (this.pendingFc.has(key)) {
        // 等 output_item.done 或流结束时统一输出
        return out;
      }
    }
    if (ev.type === 'response.output_item.done' && ev.item && ev.item.type === 'function_call') {
      const key = this._fcKey(ev);
      if (this.pendingFc.has(key)) {
        return out.concat(this._flushFc(key, seqNum));
      }
    }

    if (ev.type === 'response.completed' || ev.type === 'response.failed' || ev.type === 'response.incomplete') {
      out.push(...this._flush(seqNum));
      out.push(this._fixCompleted(ev, seqNum));
      return out;
    }

    out.push(ev);
    return out;
  }

  /** response.completed：修正 output 数组，补上合成的 function_call */
  _fixCompleted(ev, seqNum) {
    const copy = Object.assign({}, ev);
    const resp = Object.assign({}, ev.response || {});
    const output = Array.isArray(resp.output) ? resp.output.map((item) => {
      if (!item) return item;
      if (item.type === 'message') {
        if (!this.sawTextInput) return item;
        return Object.assign({}, item, {
          content: (item.content || []).map((c) => (c && c.type === 'output_text')
            ? Object.assign({}, c, { text: this.textAgg })
            : c),
        });
      }
      return item;
    }) : [];

    const existingIds = new Set(output.map((i) => i && i.id));
    for (const call of this.calls) {
      if (existingIds.has(call.itemId)) continue;
      output.push({
        type: 'function_call',
        id: call.itemId,
        status: 'completed',
        arguments: call.arguments,
        call_id: call.callId,
        name: call.name,
      });
    }
    resp.output = output;

    // 有工具调用时，Response 的语义是"要工具"，不是 msg
    if (this.calls.length) {
      resp.status = resp.status === 'in_progress' ? 'completed' : resp.status;
      const msgItem = output.find((i) => i && i.type === 'message');
      if (msgItem && (!msgItem.content || msgItem.content.every((c) => !c || !c.text))) {
        resp.output = output.filter((i) => i !== msgItem);
      }
    }

    copy.response = resp;
    return copy;
  }

  /** 流被截断（客户端断开/上游断流）时也把残料交出来 */
  finish() {
    return this._flush(undefined);
  }
}

/** 非流式 /v1/responses 响应体改写 */
function transformResponseObject(obj, ctx) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.output)) return obj;
  const allowed = (ctx && ctx.allowedTools) || new Set();
  const out = [];
  const calls = [];

  for (const item of obj.output) {
    if (!item) continue;
    if (item.type === 'message' && Array.isArray(item.content)) {
      const newContent = [];
      for (const c of item.content) {
        if (c && c.type === 'output_text' && typeof c.text === 'string') {
          const sp = new ThinkSplitter({ unclosedPolicy: ctx && ctx.unclosedPolicy });
          const evs = sp.feed(c.text).concat(sp.end(ctx && ctx.unclosedPolicy));
          let cleaned = '';
          let reasoning = '';
          for (const e of evs) {
            if (e.type === 'content') cleaned += e.text;
            else reasoning += e.text;
          }
          let moved = '';
          if (allowed.size > 0 && cleaned) {
            const r = extractAll(cleaned, allowed);
            cleaned = r.text;
            calls.push(...r.calls);
            moved = r.moved || '';
          }
          if (reasoning || moved) {
            out.push({
              type: 'reasoning',
              id: mintItemId('rs'),
              status: 'completed',
              content: [{ type: 'reasoning_text', text: reasoning + moved }],
              summary: [],
            });
          }
          newContent.push(Object.assign({}, c, { text: cleaned }));
        } else {
          newContent.push(c);
        }
      }
      out.push(Object.assign({}, item, { content: newContent }));
    } else if (item.type === 'function_call' && typeof item.arguments === 'string') {
      out.push(Object.assign({}, item, { arguments: unwrapNestedArgs(item.arguments) }));
    } else {
      out.push(item);
    }
  }

  for (const call of calls) {
    out.push({
      type: 'function_call',
      id: mintItemId('fc'),
      status: 'completed',
      arguments: unwrapNestedArgs(call.arguments),
      call_id: mintCallId(),
      name: call.name,
    });
  }

  // 有合成调用时，去掉所有正文为空的 message 项（否则客户端会看到空回答）
  if (calls.length) {
    obj.output = out.filter((i) => {
      if (!i || i.type !== 'message') return true;
      return Array.isArray(i.content) && i.content.some((c) => c && (c.type !== 'output_text' || Boolean(c.text)));
    });
    if (obj.status && obj.status !== 'failed') obj.status = 'completed';
  } else {
    obj.output = out;
  }
  return obj;
}

module.exports = { ResponsesSession, transformResponseObject, isTextDelta, isReasoningDelta };
