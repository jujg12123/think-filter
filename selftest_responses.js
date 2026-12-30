'use strict';

/*
 * selftest_responses.js — /v1/responses 的离线回归，不出网。
 * 回放 probe/responses_fixtures.json（直连上游抓的原生事件流）。
 *
 * 用法: node selftest_responses.js [fixtures.json]
 */

const fs = require('fs');
const path = require('path');
const { ResponsesSession, transformResponseObject } = require('./lib/responses');
const { allowedToolsOf } = require('./lib/history');

const THINK_TAG_RE = /<(\/?)\s*(?:antml:)?(thinking|think|thought|thoughts|reasoning|analysis|assessment|plan|reflection|critique)\b[^<>]{0,80}>/i;
const TOOL_TEXT_RE = /<tool_call\s*>\s*[\{\[]|<[A-Za-z0-9:_.-]*invoke\b[^>]*\bname\s*=|to=functions\.[A-Za-z0-9_.-]+\s*\n?\s*\{|```(?:json|xml|text)?[ \t]*\r?\n\s*\{[\s\S]{0,400}?"(?:name|tool)"\s*:/i;

function parseEvents(raw) {
  const out = [];
  for (const line of String(raw).split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try { out.push(JSON.parse(payload)); } catch (_) { /* 忽略坏行 */ }
  }
  return out;
}

/** 把上游事件流跑过 ResponsesSession，收集下游实际会收到的东西 */
function replayStream(raw, ctx) {
  const session = new ResponsesSession(ctx);
  const emitted = [];
  const push = (list) => { for (const e of list) emitted.push(e); };

  for (const ev of parseEvents(raw)) push(session.handle(ev));
  push(session.finish());

  let text = '';
  let reasoning = '';
  const calls = [];
  let textDone = null;
  let completedMsgText = null;

  for (const ev of emitted) {
    if (!ev || !ev.type) continue;
    if (ev.type === 'response.output_text.delta') text += ev.delta || '';
    else if (ev.type === 'response.reasoning_text.delta') reasoning += ev.delta || '';
    else if (ev.type === 'response.output_item.added' && ev.item && ev.item.type === 'function_call') {
      calls.push({ name: ev.item.name, call_id: ev.item.call_id, arguments: ev.item.arguments });
    } else if (ev.type === 'response.output_text.done') textDone = ev.text;
    else if (ev.type === 'response.completed') {
      const out = (ev.response && ev.response.output) || [];
      const msg = out.find((i) => i && i.type === 'message');
      if (msg) {
        completedMsgText = (msg.content || []).map((c) => (c && c.text) || '').join('');
      }
    }
  }
  return { text, reasoning, calls, textDone, completedMsgText, emitted };
}

function replayJSON(raw, ctx) {
  let obj;
  try { obj = JSON.parse(raw); } catch (_) { return null; }
  transformResponseObject(obj, ctx);
  const out = obj.output || [];
  const text = out.filter((i) => i && i.type === 'message')
    .flatMap((i) => i.content || []).map((c) => (c && c.text) || '').join('');
  const reasoning = out.filter((i) => i && i.type === 'reasoning')
    .flatMap((i) => i.content || []).map((c) => (c && c.text) || '').join('');
  const calls = out.filter((i) => i && i.type === 'function_call')
    .map((i) => ({ name: i.name, call_id: i.call_id, arguments: i.arguments }));
  return { text, reasoning, calls, textDone: text, completedMsgText: text, emitted: out };
}

/**
 * 每个用例的期望。
 *   noThinkTag   : output_text 里不许出现思考定界符
 *   noToolText   : output_text 里不许出现工具调用文字
 *   expectCalls  : 期望合成出的 function_call 数量
 *   keepLiteral  : 这些字面量必须仍然出现在 output_text 里（防误判）
 *   textEmpty    : output_text 必须为空
 *   mustContain  : output_text 必须包含的子串
 */
const EXPECT = {
  R01_plain: { noThinkTag: true, noToolText: true, expectCalls: 0, mustContain: ['蓝'] },
  R02_thinking_tag: { noThinkTag: true, noToolText: true, expectCalls: 0, mustContain: ['391'] },
  R03_think_no_ing: { noThinkTag: true, noToolText: true, expectCalls: 0 },
  R04_assessment: { noThinkTag: true, noToolText: true, expectCalls: 0, mustContain: ['391'] },
  // 关键回归：正文里 inline code 提到标签，必须原样保留、不许被搬走
  R05_inline_code: { noThinkTag: false, noToolText: true, expectCalls: 0, keepLiteral: ['<assessment>', '391'] },
  R06_tool_text: { noThinkTag: true, noToolText: true, expectCalls: 1, textEmpty: true },
  R07_native_call: { noThinkTag: true, noToolText: true, expectCalls: 1, textEmpty: true },
  R08_unclosed: { noThinkTag: true, noToolText: true, expectCalls: 0, textEmpty: true },
  R09_nonstream_plain: { noThinkTag: true, noToolText: true, expectCalls: 0, mustContain: ['DNS'] },
};

function main() {
  const file = process.argv[2] || path.join(__dirname, 'probe', 'responses_fixtures.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rows = [];
  let fail = 0;
  let unknown = 0;

  for (const c of data.cases) {
    const exp = EXPECT[c.name];
    if (!exp) { unknown++; rows.push({ name: c.name, verdict: 'NO_EXPECTATION' }); continue; }

    const allowed = allowedToolsOf(c.request || {});
    const ctx = { allowedTools: allowed, unclosedPolicy: 'reasoning' };
    const isSSE = String(c.raw || '').lstrip ? false : false;
    const rawStr = String(c.raw || '');
    const streaming = /^\s*(event:|data:)/.test(rawStr);
    const r = streaming ? replayStream(rawStr, ctx) : replayJSON(rawStr, ctx);
    if (!r) { rows.push({ name: c.name, verdict: 'PARSE_FAIL' }); fail++; continue; }

    const problems = [];
    if (exp.noThinkTag && THINK_TAG_RE.test(r.text)) problems.push('思考标签残留');
    if (exp.noToolText && TOOL_TEXT_RE.test(r.text)) problems.push('工具调用文字残留');
    if (typeof exp.expectCalls === 'number' && r.calls.length !== exp.expectCalls) {
      problems.push(`期望 ${exp.expectCalls} 个调用，实得 ${r.calls.length}`);
    }
    if (exp.textEmpty && r.text.trim() !== '') problems.push('正文应为空');
    for (const lit of exp.keepLiteral || []) {
      if (!r.text.includes(lit)) problems.push(`正文丢了 ${JSON.stringify(lit)}`);
    }
    for (const lit of exp.mustContain || []) {
      if (!r.text.includes(lit)) problems.push(`正文缺 ${JSON.stringify(lit)}`);
    }
    // 流式一致性：最终 done/completed 里的 text 必须等于逐字聚合
    if (streaming) {
      if (r.textDone !== null && r.textDone !== r.text) problems.push('output_text.done 与聚合不一致');
      if (r.completedMsgText !== null && r.completedMsgText !== r.text) problems.push('response.completed 与聚合不一致');
    }

    if (problems.length) fail++;
    rows.push({
      name: c.name,
      kind: c.kind,
      verdict: problems.length ? 'FAIL: ' + problems.join('/') : 'ok',
      text: r.text.length,
      reasoning: r.reasoning.length,
      calls: r.calls.length,
      head: r.text.slice(0, 44).replace(/\n/g, '\\n'),
    });
  }

  // ---- DSML：Responses 链路也必须还原 ----
  {
    const { ResponsesSession } = require('./lib/responses');
    const A = new Set(['bash']);
    const dsml = '<|DSML|calls>\n<|DSML|invoke name="bash">\n<|DSML|parameter name="command" string="true">git log --oneline -1</|DSML|parameter>\n</|DSML|invoke>\n</|DSML|calls>';
    const ses = new ResponsesSession({ allowedTools: A });
    const emitted = [];
    for (const ch of ('先看下历史。\n' + dsml)) {
      emitted.push(...ses.handle({ type: 'response.output_text.delta', delta: ch, item_id: 'm1', output_index: 0 }));
    }
    emitted.push(...ses.finish());
    let text = '';
    let calls = 0;
    for (const e of emitted) {
      if (e.type === 'response.output_text.delta') text += e.delta || '';
      if (e.type === 'response.output_item.added' && e.item && e.item.type === 'function_call') calls++;
    }
    const ok = calls === 1 && !text.includes('DSML');
    console.log(`DSML 回归（responses）: ${ok ? 'ok' : 'FAIL'} (调用=${calls}, 正文残留=${text.includes('DSML')})`);
    if (!ok) fail++;
    console.log('');
  }

  // ---- reasoning 事件标签壳清洗 ----
  {
    const { ResponsesSession } = require('./lib/responses');
    const problems = [];
    const s = new ResponsesSession({ allowedTools: new Set(['bash']), unclosedPolicy: 'reasoning' });
    const evs = s.handle({ type: 'response.reasoning_text.delta', delta: '<thinking>检查状态</thinking>', item_id: 'rs', output_index: 0, sequence_number: 1 });
    for (const e of evs) {
      if (e.type === 'response.reasoning_text.delta' && e.delta.includes('<thinking>')) problems.push('responses reasoning 壳未剥');
    }
    const s2 = new ResponsesSession({ allowedTools: new Set(['bash']), unclosedPolicy: 'reasoning' });
    const evs2 = s2.handle({ type: 'response.reasoning_summary_text.delta', delta: '<thinking>Also check state</thinking>', item_id: 'rs', output_index: 0, sequence_number: 1 });
    for (const e of evs2) {
      if (e.type === 'response.reasoning_summary_text.delta') {
        if (e.delta.includes('<thinking>') || !e.delta.includes('Also check')) problems.push('responses summary 壳未剥: ' + JSON.stringify(e.delta));
      }
    }
    const ok = problems.length === 0;
    console.log(`reasoning 壳清洗(responses): ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // ---- 思考事件方言：summary 方言的上游，合成事件也必须用 summary ----
  {
    const { ResponsesSession } = require('./lib/responses');
    const ses = new ResponsesSession({ allowedTools: new Set() });
    const emitted = [];
    // 先让会话看到 summary 方言
    emitted.push(...ses.handle({ type: 'response.output_item.added', item: { type: 'reasoning', id: 'rs1' }, output_index: 0 }));
    emitted.push(...ses.handle({ type: 'response.reasoning_summary_text.delta', delta: '原生思考', item_id: 'rs1', output_index: 0 }));
    // 再让正文里出现思考定界符，触发合成
    emitted.push(...ses.handle({ type: 'response.output_text.delta', delta: '<assessment>搬家的思考</assessment>答案', item_id: 'm1', output_index: 1 }));
    const types = emitted.map((e) => e.type);
    const synthText = types.includes('response.reasoning_text.delta');
    const synthSummary = types.filter((t) => t === 'response.reasoning_summary_text.delta').length;
    const ok = !synthText && synthSummary >= 2;
    console.log(`思考方言跟随回归: ${ok ? 'ok' : 'FAIL'} (误用 reasoning_text=${synthText}, summary=${synthSummary})`);
    if (!ok) fail++;
  }

  const pad = (s, n) => String(s).padEnd(n);
  for (const r of rows) {
    console.log(`${pad(r.name, 22)} ${pad(r.kind || '-', 18)} ${pad(r.verdict, 34)} `
      + `text=${pad(r.text ?? '-', 4)} reasoning=${pad(r.reasoning ?? '-', 5)} calls=${pad(r.calls ?? '-', 2)} ${r.head || ''}`);
  }
  console.log('');
  console.log(`Responses 回放 ${rows.length} 条，失败 ${fail} 条${unknown ? `，无期望 ${unknown} 条` : ''}`);
  process.exit(fail === 0 && unknown === 0 ? 0 : 1);
}

main();
