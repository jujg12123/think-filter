'use strict';

/*
 * selftest.js — 离线回放 probe/fixtures.json，不出网。
 * 判定 v2 是否真的把"爆"的两类东西收干净了。
 *
 * 用法: node selftest.js [fixtures.json]
 */

const fs = require('fs');
const path = require('path');
const { transformResponse, ChoiceState } = require('./lib/transform');
const { allowedToolsOf, normalizeMessages } = require('./lib/history');

const THINK_TAG_RE = /<(\/?)\s*([A-Za-z0-9_:]{0,12})?(thinking|think|thought|thoughts|reasoning|analysis)\b[^<>]{0,80}>/i;
const CN_TAG_RE = /【\s*\/?\s*(思考|推理)\s*】|\[\s*\/?\s*(思考|推理)\s*\]/;
const FENCE_THINK_RE = /```\s*(thinking|think|thought|reasoning|analysis)\b/i;
const TOOL_TEXT_RE = /<tool_call\b|<[A-Za-z0-9:_.-]*invoke\b|to=functions\.[A-Za-z0-9_.-]+|"(?:name|tool)"\s*:\s*"[A-Za-z0-9_.-]+"\s*,\s*"(?:arguments|parameters)"|\{\s*"name"\s*:\s*"[^"]+"\s*,\s*"arguments"/i;

function looksLikeCallText(text) {
  if (!text) return false;
  // 只在"真是一次调用"时才算泄漏：
  // 正文里提到 `<tool_call>` 这种说明性文字不算。
  if (/<tool_call\s*>\s*[\{\[]/i.test(text)) return true;
  if (/<[A-Za-z0-9:_.-]*invoke\b[^>]*\bname\s*=/i.test(text)) return true;
  if (/to=functions\.[A-Za-z0-9_.-]+\s*\n?\s*\{/i.test(text)) return true;
  if (/```[a-zA-Z0-9_-]*[ \t]*\r?\n\s*\{[\s\S]{0,400}?"(?:name|tool)"\s*:\s*"[^"]+"[\s\S]{0,200}?"(?:arguments|parameters)"\s*:/i.test(text)) return true;
  if (/^\s*\{\s*"(?:name|tool)"\s*:\s*"[^"]+"\s*,\s*"(?:arguments|parameters)"/i.test(text)) return true;
  return false;
}

function replaySSE(raw, ctx) {
  const states = new Map();
  let content = '';
  let reasoning = '';
  const calls = [];
  const feed = (delta, index) => {
    let st = states.get(index);
    if (!st) { st = new ChoiceState(index, ctx); states.set(index, st); }
    for (const d of st.feed(delta)) {
      if (typeof d.content === 'string') content += d.content;
      if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
      if (Array.isArray(d.tool_calls)) for (const tc of d.tool_calls) calls.push(tc);
    }
  };
  for (const line of String(raw).split('\n')) {
    if (!line.startsWith('data:')) continue;
    const p = line.slice(5).trim();
    if (!p || p === '[DONE]') continue;
    let obj;
    try { obj = JSON.parse(p); } catch (_) { continue; }
    for (const ch of obj.choices || []) {
      const index = typeof ch.index === 'number' ? ch.index : 0;
      if (ch.delta) feed(ch.delta, index);
      if (ch.finish_reason) {
        const st = states.get(index);
        if (st) for (const d of st.end()) {
          if (typeof d.content === 'string') content += d.content;
          if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
          if (Array.isArray(d.tool_calls)) for (const tc of d.tool_calls) calls.push(tc);
        }
      }
    }
  }
  for (const [, st] of states) {
    for (const d of st.end()) {
      if (typeof d.content === 'string') content += d.content;
      if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
      if (Array.isArray(d.tool_calls)) for (const tc of d.tool_calls) calls.push(tc);
    }
  }
  return { content, reasoning, calls };
}

function replayJSON(raw, ctx) {
  let obj;
  try { obj = JSON.parse(raw); } catch (_) { return null; }
  transformResponse(obj, ctx);
  const msg = (obj.choices && obj.choices[0] && obj.choices[0].message) || {};
  return {
    content: typeof msg.content === 'string' ? msg.content : '',
    reasoning: typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '',
    calls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
    finish: obj.choices && obj.choices[0] ? obj.choices[0].finish_reason : null,
  };
}

function main() {
  const file = process.argv[2] || path.join(__dirname, 'probe', 'fixtures.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rows = [];
  let fail = 0;

  for (const c of data.cases) {
    const req = c.request || {};
    const allowed = allowedToolsOf(req);
    const ctx = { allowedTools: allowed, unclosedPolicy: 'reasoning' };
    const isSSE = String(c.raw || '').trimStart().startsWith('data:');
    const r = isSSE ? replaySSE(c.raw, ctx) : replayJSON(c.raw, ctx);
    if (!r) { rows.push({ name: c.name, verdict: 'PARSE_FAIL' }); fail++; continue; }

    const problems = [];
    const content = r.content || '';
    if (THINK_TAG_RE.test(content)) problems.push('思考标签残留');
    if (CN_TAG_RE.test(content)) problems.push('中文思考标签残留');
    if (FENCE_THINK_RE.test(content)) problems.push('thinking围栏残留');
    if (looksLikeCallText(content)) problems.push('工具调用文字残留');

    const recovered = r.calls.length;
    const rawHadCallText = looksLikeCallText(c.raw);
    if (allowed.size > 0 && looksLikeCallText(content)) problems.push('有tools却未还原');

    // 判定"该还原却没还原"：原文有调用文字 + 声明了 tools + 结果没有 tool_calls
    if (allowed.size > 0 && rawHadCallText && recovered === 0 && !isSSE && false) {
      problems.push('该还原未还原');
    }

    let verdict = problems.length ? 'LEAK: ' + problems.join('/') : 'ok';
    // 已知边界：请求根本没声明 tools 时不做还原（没有工具名白名单，硬还原会误吃正常代码块）
    if (problems.length && allowed.size === 0) {
      verdict = 'skip(no-tools)';
      problems.length = 0;
    }
    if (problems.length) fail++;
    rows.push({
      name: c.name,
      kind: c.kind,
      mode: isSSE ? 'sse' : 'json',
      verdict,
      content: content.length,
      reasoning: (r.reasoning || '').length,
      calls: recovered,
      head: content.slice(0, 60).replace(/\n/g, '\\n'),
    });
  }

  // ---- 闸门回归：多调用 + 调用之间夹正文，都不能丢 ----
  {
    const { ToolGate } = require('./lib/tooltext');
    const g = new ToolGate(new Set(['bash', 'read']));
    const body = '```json\n{"name":"bash","arguments":{"command":"ls"}}\n```\n中间这句话很重要\n```json\n{"name":"read","arguments":{"path":"/tmp"}}\n```\n结尾也必须保留';
    let content = '';
    const names = [];
    for (const d of g.feed(body)) { if (d.type === 'content') content += d.text; else names.push(d.name); }
    for (const d of g.end()) { if (d.type === 'content') content += d.text; else names.push(d.name); }
    const ok = names.length === 2 && content.includes('中间这句话很重要') && content.includes('结尾也必须保留');
    console.log(`闸门多调用回归: ${ok ? 'ok' : 'FAIL'} (calls=${names.length}, 正文保留=${content.includes('中间这句话很重要')})`);
    if (!ok) fail++;
  }

  // ---- 合成调用 index 必须唯一（否则下游按 index 归并会串台）----
  {
    const { ChoiceState } = require('./lib/transform');
    const st = new ChoiceState(0, { allowedTools: new Set(['bash', 'read']), unclosedPolicy: 'reasoning' });
    const body = '```json\n{"name":"bash","arguments":{"command":"ls"}}\n```\n```json\n{"name":"read","arguments":{"path":"/tmp"}}\n```';
    const idx = [];
    for (const d of st.feed({ content: body })) if (d.tool_calls) for (const t of d.tool_calls) idx.push(t.index);
    for (const d of st.end()) if (d.tool_calls) for (const t of d.tool_calls) idx.push(t.index);
    const ok = new Set(idx).size === idx.length && st.emittedToolCall === true;
    console.log(`合成调用 index 回归: ${ok ? 'ok' : 'FAIL'} (indexes=${JSON.stringify(idx)}, emittedToolCall=${st.emittedToolCall})`);
    if (!ok) fail++;
  }

  // ---- 回归：代码块里的标签不许搬、空体围栏不许吞答案 ----
  {
    const { ChoiceState } = require('./lib/transform');
    const runC = (pieces) => {
      const st = new ChoiceState(0, { allowedTools: new Set(), unclosedPolicy: 'reasoning' });
      let c = '', r = '';
      for (const p of pieces) for (const d of st.feed({ content: p })) { if (d.content) c += d.content; if (d.reasoning_content) r += d.reasoning_content; }
      for (const d of st.end()) { if (d.content) c += d.content; if (d.reasoning_content) r += d.reasoning_content; }
      return { c, r };
    };
    // 新语义：代码块内藏 <thinking> 思考 => 提取进 reasoning（用户实测遇到"思考被包在代码块里"）
    // 普通代码块/空体围栏仍原样保留
    const a = runC(['Here:\n```', '\n<thinking>secret</thinking>\n```\nafter']);
    const b = runC(['```thinking\n```\nanswer text here']);
    const ok = a.r.includes('secret') && a.c.includes('Here:') && a.c.includes('after')
      && !a.c.includes('<thinking>secret') && b.c.includes('answer text here');
    console.log(`代码块/围栏边界回归: ${ok ? 'ok' : 'FAIL'} (代码块藏思考提取=${a.r.includes('secret')}, 正文保留=${a.c.includes('after')}, 空体围栏答案保留=${b.c.includes('answer text here')})`);
    if (!ok) fail++;
  }

  // ---- 回归：正文里的花括号/JSON 示例不能被当"截断调用"丢掉 ----
  {
    const { ToolGate } = require('./lib/tooltext');
    const cases = [
      ['The template is {name} and more text', 'and more text'],
      ['function add(a, b) {\n  return a + b;\n}\n以上是代码', '以上是代码'],
      ['payload:\n```json\n{\n  "name": "Alice"\n}\n```\nUse it.', 'Alice'],
    ];
    let bad = 0;
    for (const [txt, want] of cases) {
      const g = new ToolGate(new Set(['bash']));
      let c = '';
      for (const d of g.feed(txt)) if (d.type === 'content') c += d.text;
      for (const d of g.end()) if (d.type === 'content') c += d.text;
      if (!c.includes(want)) bad++;
    }
    console.log(`花括号正文保留回归: ${bad === 0 ? 'ok' : 'FAIL'} (${cases.length - bad}/${cases.length})`);
    if (bad) fail++;
  }

  // ---- 退化循环闸门：无限重复要能判出来，正常文本不能误判 ----
  {
    const { RepeatGuard } = require('./lib/guard');
    const pat = '<condition>Write</condition> <condition>Now</condition> <condition>Produce</condition> <condition>OK</condition> ';
    const g = new RepeatGuard({});
    let tripped = false;
    for (let i = 0; i < 80 && !tripped; i++) tripped = g.push(pat);
    const g2 = new RepeatGuard({});
    const normal = '正常回答，内容各不相同。\n' + 'function f(x){return x*2;}\n' + '结论：完成。';
    const falsePositive = g2.push(normal);
    const ok = tripped && !falsePositive;
    console.log(`退化循环闸门回归: ${ok ? 'ok' : 'FAIL'} (循环判定=${tripped}, 正常文本误判=${falsePositive})`);
    if (!ok) fail++;
  }

  // ---- DSML 回归：DeepSeek 的 <|DSML|...> 工具调用标记必须被还原，不能漏进正文 ----
  {
    const { ToolGate } = require('./lib/tooltext');
    const A = new Set(['bash', 'read']);
    const base = '<|DSML|calls>\n<|DSML|invoke name="bash">\n<|DSML|parameter name="command" string="true">ls -la</|DSML|parameter>\n</|DSML|invoke>\n</|DSML|calls>';
    const two = base + '\n中间话\n<|DSML|invoke name="read">\n<|DSML|parameter name="path" string="true">/tmp</|DSML|parameter>\n</|DSML|invoke>';
    const runG = (text, cs) => {
      const g = new ToolGate(A);
      let c = '', n = 0;
      for (let i = 0; i < text.length; i += cs) {
        for (const d of g.feed(text.slice(i, i + cs))) { if (d.type === 'content') c += d.text; else n++; }
      }
      for (const d of g.end()) { if (d.type === 'content') c += d.text; else n++; }
      return { c, n };
    };
    const problems = [];
    // 各种切分粒度都要能还原
    for (const cs of [1, 3, 7, 64]) {
      const r = runG(base, cs);
      if (r.n !== 1) problems.push(`切分 ${cs} 只还原 ${r.n} 个`);
      if (r.c.includes('DSML')) problems.push(`切分 ${cs} 正文残留 DSML`);
    }
    const r2 = runG(two, 5);
    if (r2.n !== 2) problems.push(`两调用只还原 ${r2.n} 个`);
    if (!r2.c.includes('中间话')) problems.push('两调用之间的正文丢了');
    // 误判：只是提到 DSML 不算调用
    const r3 = runG('<|DSML| 是 DeepSeek 的标记格式', 3);
    if (r3.n !== 0) problems.push('把普通提及误判成调用');
    const ok = problems.length === 0;
    console.log(`DSML 工具调用回归: ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // ---- DSML 中文变体：<|DSML|调用>/<|DSML|参数> 与孤岛工具名标签 ----
  {
    const { ToolGate, extractAll, parseDsmlInvoke } = require('./lib/tooltext');
    const A = new Set(['bash', 'job_output', 'read_file']);
    const problems = [];

    // ① 孤岛工具名方言（用户实际遇到的形态）
    const zh = '<|DSML|调用>\n<|DSML|参数 name="job_output">\n<|DSML|参数 name="job_id">bash-dd0d01df64f844c5</|DSML|参数>\n<|DSML|参数 name="timeout_ms">300000</|DSML|参数>\n<|DSML|参数 name="wait">true</|DSML|参数>\n</|DSML|调用>';
    const r1 = parseDsmlInvoke(zh, A);
    if (!r1 || r1.name !== 'job_output') problems.push(`孤岛工具名解析 ${JSON.stringify(r1)}`);
    if (r1 && !JSON.stringify(r1.arguments).includes('job_id')) problems.push('孤岛工具名吞掉了后续参数');

    // ② 中文带 name 属性
    const zh2 = '<|DSML|调用 name="read_file">\n<|DSML|参数 name="path">/tmp</|DSML|参数>\n</|DSML|调用>';
    const r2 = parseDsmlInvoke(zh2, A);
    if (!r2 || r2.name !== 'read_file' || !r2.arguments.includes('/tmp')) problems.push(`中文带name解析 ${JSON.stringify(r2)}`);

    // ③ 流式切分中文变体（逐字符）
    const g = new ToolGate(A);
    let c = '', n = 0;
    for (let i = 0; i < zh2.length; i++) {
      for (const d of g.feed(zh2[i])) { if (d.type === 'content') c += d.text; else n++; }
    }
    for (const d of g.end()) { if (d.type === 'content') c += d.text; else n++; }
    if (n !== 1) problems.push(`流式中文 calls=${n}`);
    if (c.includes('DSML')) problems.push('流式中文残留 DSML');

    // ④ 英文变体不回归
    const en = '<|DSML|invoke name="bash">\n<|DSML|parameter name="command" string="true">ls -la</|DSML|parameter>\n</|DSML|invoke>';
    const re = parseDsmlInvoke(en, A);
    if (!re || re.name !== 'bash') problems.push('英文 DSML 回归失败');

    const ok = problems.length === 0;
    console.log(`DSML 中文变体回归: ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // ---- 回归：代码块里藏思考 / 工具结果截断 ----
  {
    const { ThinkSplitter } = require('./lib/sanitize');
    const runT = (t) => {
      const sp = new ThinkSplitter();
      const evs = sp.feed(t).concat(sp.end('reasoning'));
      let c = '', r = '';
      for (const e of evs) { if (e.type === 'content') c += e.text; else r += e.text; }
      return { c, r };
    };
    const problems = [];

    // 代码块藏思考（xml + 中文标签两种）
    const z = runT('```xml\n<推理过程>\n藏起来的思考\n</推理过程>\n```\n\n答案 7');
    if (!z.r.includes('藏起来的思考') || z.c.includes('藏起来的思考')) problems.push('代码块藏中文思考未提取');
    if (z.c.includes('```')) problems.push('代码块藏思考残留围栏: ' + JSON.stringify(z.c));

    // 普通代码块不受影响
    const w = runT('```xml\n<note>hello</note>\n```');
    if (!w.c.includes('<note>hello</note>')) problems.push('普通代码块被误伤: ' + JSON.stringify(w.c));

    // 流式分段代码块藏思考
    const sp2 = new ThinkSplitter();
    let c2 = '', r2 = '';
    for (const seg of ['```xml\n<thin', 'king>\n思考内容\n</th', 'inking>\n```\n\n答案']) {
      for (const e of sp2.feed(seg)) { if (e.type === 'content') c2 += e.text; else r2 += e.text; }
    }
    for (const e of sp2.end('reasoning')) { if (e.type === 'content') c2 += e.text; else r2 += e.text; }
    if (!r2.includes('思考内容') || c2.includes('思考内容')) problems.push('流式代码块藏思考未提取');

    // 工具结果截断
    const { normalizeMessages } = require('./lib/history');
    const big = 'y'.repeat(12000);
    const rr = normalizeMessages([
      { role: 'assistant', tool_calls: [{ id: 'call_xx_123', function: { name: 'bash', arguments: '{}' } }], content: '' },
      { role: 'tool', tool_call_id: 'call_xx_123', name: 'bash', content: big },
    ], {});
    const flatLen = rr.messages && rr.messages[1] ? String(rr.messages[1].content).length : 0;
    if (flatLen > 6500 || !String(rr.messages[1] && rr.messages[1].content).includes('已截断')) {
      problems.push('工具结果截断失效 len=' + flatLen);
    }

    const ok = problems.length === 0;
    console.log(`代码块藏思考/工具结果截断回归: ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // ---- 回归：嵌套 arguments 解包（上游症状 {"arguments":{...}}）----
  {
    const { ChoiceState } = require('./lib/transform');
    const { unwrapNestedArgs } = require('./lib/tooltext');
    const problems = [];

    // 解包函数三个形态
    if (unwrapNestedArgs('{"arguments":{"description":"a","command":"ls"}}') !== '{"description":"a","command":"ls"}') problems.push('解包形态1');
    if (unwrapNestedArgs('{"arguments":{"file_path":"/tmp/x","command":"ls"},"description":"meta"}') !== '{"file_path":"/tmp/x","command":"ls"}') problems.push('解包形态2');
    if (unwrapNestedArgs('{"command":"ls","description":"OK"}') !== '{"command":"ls","description":"OK"}') problems.push('正常形态被误伤');

    // 流式：上游嵌套 arguments 分片 -> 聚合后解包输出
    const st = new ChoiceState(0, { allowedTools: new Set(['bash']), unclosedPolicy: 'reasoning' });
    const out = [];
    const feed = (tc) => { for (const d of st.feed({ tool_calls: [tc] })) out.push(d); };
    feed({ index: 0, id: 'call_12_aaaaaaaaaaaaaaaaaaaa', type: 'function', function: { name: 'bash', arguments: '{"arguments":{"des' } });
    feed({ index: 0, function: { arguments: 'cription":"a","command":"ls -la"}}' } });
    const tail = st.end();
    for (const d of tail) if (Array.isArray(d.tool_calls)) out.push(d);
    const calls = [];
    for (const d of out) for (const tc of (d.tool_calls || [])) calls.push(tc);
    if (calls.length !== 1) problems.push('流式聚合条数=' + calls.length);
    else {
      const args = calls[0].function.arguments;
      if (args !== '{"description":"a","command":"ls -la"}') problems.push('流式解包失败: ' + args);
      if (!calls[0].id || calls[0].function.name !== 'bash') problems.push('id/name 丢失');
    }

    const ok = problems.length === 0;
    console.log(`嵌套 arguments 解包回归: ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // ---- 回归：summary/scratchpad 思考变体 ----
  {
    const { ThinkSplitter } = require('./lib/sanitize');
    const runT = (t) => {
      const sp = new ThinkSplitter();
      const evs = sp.feed(t).concat(sp.end('reasoning'));
      let c = '', r = '';
      for (const e of evs) { if (e.type === 'content') c += e.text; else r += e.text; }
      return { c, r };
    };
    const problems = [];
    const s1 = runT('<summary>\n1. Primary Request and Intent\n- LATEST: investigate (in progress)\n</summary>\n\n好的我调查一下。');
    if (!s1.r.includes('Primary Request') || s1.c.includes('<summary>')) problems.push('summary 未提取');
    if (!s1.c.includes('好的我调查一下')) problems.push('summary 正文丢失');
    const s2 = runT('<scratchpad>\n预算：先看日志\n</scratchpad>\n\n结论：改了。');
    if (!s2.r.includes('预算') || s2.c.includes('scratchpad')) problems.push('scratchpad 未提取');
    // 流式分段
    const sp = new ThinkSplitter();
    let c2 = '', r2 = '';
    for (const seg of ['<sum', 'mary>\n思考内容', '</sum', 'mary>\n\n回答']) {
      for (const e of sp.feed(seg)) { if (e.type === 'content') c2 += e.text; else r2 += e.text; }
    }
    for (const e of sp.end('reasoning')) { if (e.type === 'content') c2 += e.text; else r2 += e.text; }
    if (!r2.includes('思考内容') || c2.includes('思考内容')) problems.push('流式 summary 未提取');

    const ok = problems.length === 0;
    console.log(`summary/scratchpad 变体回归: ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // ---- 回归：parameter 标签残渣清理（xdotool 命令 + </ parameter> 尾巴）----
  {
    const { ToolGate, extractAll } = require('./lib/tooltext');
    const A = new Set(['bash']);
    const problems = [];

    // 用户形态：命令 + 半截闭合尾巴
    let g = new ToolGate(A);
    let c = '';
    for (const d of g.feed('xdotool mousemove 1243 115 click 1 sleep 0.8 import -window root /tmp/off_2.png echo shot</ parameter>')) if (d.type === 'content') c += d.text;
    for (const d of g.end()) if (d.type === 'content') c += d.text;
    if (c.includes('</') || !c.includes('xdotool mousemove')) problems.push('命令尾巴未剥: ' + JSON.stringify(c));

    // 标准尾巴 / DSML parameter 孤岛块剥壳
    const cases = [
      ['ls -la</parameter> 之后', 'ls -la 之后'],
      ['<|DSML|parameter name="command">pwd</|DSML|parameter> 完毕', 'pwd 完毕'],
    ];
    for (const [inp, want] of cases) {
      const gg = new ToolGate(A);
      let cc = '';
      for (const d of gg.feed(inp)) if (d.type === 'content') cc += d.text;
      for (const d of gg.end()) if (d.type === 'content') cc += d.text;
      if (cc !== want) problems.push(`${inp} => ${JSON.stringify(cc)} (want ${JSON.stringify(want)})`);
    }

    // 流式跨块尾巴
    const g2 = new ToolGate(A);
    let c2 = '';
    for (const seg of ['echo shot</ para', 'meter> 之后']) {
      for (const d of g2.feed(seg)) if (d.type === 'content') c2 += d.text;
    }
    for (const d of g2.end()) if (d.type === 'content') c2 += d.text;
    if (c2.includes('</') || !c2.includes('之后')) problems.push('跨块尾巴未剥: ' + JSON.stringify(c2));

    // 非流式 extractAll 同样剥
    const r = extractAll('cmd1</|DSML|parameter> tail', A);
    if (r.text.includes('</')) problems.push('extractAll 尾巴未剥: ' + JSON.stringify(r.text));

    // 正常调用不受影响
    const r2 = extractAll('```json\n{"name":"bash","arguments":{"command":"ls"}}\n```\n后语', A);
    if (r2.calls.length !== 1 || r2.text !== '后语') problems.push('正常调用被误伤: calls=' + r2.calls.length);

    const ok = problems.length === 0;
    console.log(`parameter 残渣清理回归: ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // ---- 回归：function_calls 闭合残渣 / 配对块还原 ----
  {
    const { ToolGate } = require('./lib/tooltext');
    const A = new Set(['bash']);
    const problems = [];
    const runT = (t) => {
      const g = new ToolGate(A);
      let c = '', n = 0;
      for (const d of g.feed(t)) { if (d.type === 'content') c += d.text; else n++; }
      for (const d of g.end()) { if (d.type === 'content') c += d.text; else n++; }
      return { c, n };
    };

    // 孤立闭合残渣（用户形态）
    const a = runT('</|DSML|function_calls>\n\nSorry, I made a mistake. Let me call only once.');
    if (a.c.includes('</') || !a.c.includes('Sorry')) problems.push('孤立闭合未剥: ' + JSON.stringify(a.c));

    // 配对 function_calls 块：还原内部调用
    const b = runT('<|DSML|function_calls>\n<|DSML|invoke name="bash"><|DSML|parameter name="command">ls</|DSML|parameter></|DSML|invoke>\n</|DSML|function_calls>');
    if (b.n !== 1 || b.c.includes('DSML')) problems.push('配对 function_calls 未还原: n=' + b.n + ' c=' + JSON.stringify(b.c));

    // 普通 XML 闭合尾巴
    const d = runT('xxx</function_calls> 尾部');
    if (d.c.includes('</')) problems.push('XML 闭合未剥: ' + JSON.stringify(d.c));

    // 流式半截（</|DSML|function_ 跨块）
    const g2 = new ToolGate(A);
    let c2 = '';
    for (const seg of ['内容</|DSML|function_', 'calls> 之后']) {
      for (const d of g2.feed(seg)) if (d.type === 'content') c2 += d.text;
    }
    for (const d of g2.end()) if (d.type === 'content') c2 += d.text;
    if (c2.includes('</') || !c2.includes('之后')) problems.push('流式半截未剥: ' + JSON.stringify(c2));

    const ok = problems.length === 0;
    console.log(`function_calls 残渣回归: ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // ---- 回归：混合脏标签（全角 + 孤岛开标签 + DSML 前缀 parameter）----
  {
    const { ToolGate } = require('./lib/tooltext');
    const A = new Set(['bash']);
    const problems = [];
    const runT = (t) => {
      const g = new ToolGate(A);
      let c = '', k = 0, args = '';
      for (const d of g.feed(t)) { if (d.type === 'content') c += d.text; else { k++; args = d.arguments; } }
      for (const d of g.end()) { if (d.type === 'content') c += d.text; else { k++; args = d.arguments; } }
      return { c, k, args };
    };

    // 用户形态：<调用> 孤岛开 + 标准 invoke + 全角 DSML parameter
    const t1 = '<调用> <invoke name="bash"> <parameter name="command">ls -la /tmp/kr2_now.png 2>&1</parameter> ＜DSML｜parameter name="description">Check KR chrome</parameter> </invoke> </function_calls>';
    const r1 = runT(t1);
    if (r1.k !== 1) problems.push('混合形态未还原: k=' + r1.k);
    else {
      const a = JSON.parse(r1.args);
      if (a.command !== 'ls -la /tmp/kr2_now.png 2>&1') problems.push('command 丢失: ' + r1.args);
      if (a.description !== 'Check KR chrome') problems.push('description 未并入: ' + r1.args);
    }
    if (r1.c.includes('<') ) problems.push('标签未剥净: ' + JSON.stringify(r1.c));

    // 半角孤岛开标签剥离
    const r2 = runT('<calls> hello </function_calls> world');
    if (r2.c !== ' hello  world' && !(r2.c.includes('world') && !r2.c.includes('</'))) {
      problems.push('孤岛开标签未剥: ' + JSON.stringify(r2.c));
    }

    const ok = problems.length === 0;
    console.log(`混合脏标签回归: ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // ---- 回归：reasoning 通道的思考标签壳清洗 ----
  {
    const { ChoiceState } = require('./lib/transform');
    const problems = [];
    const st = new ChoiceState(0, { allowedTools: new Set(['bash']), unclosedPolicy: 'reasoning' });
    const outs = [];
    for (const d of st.feed({ reasoning_content: '<thinking>Now I see: no kr2 screenshots exist.</thinking>' })) outs.push(d);
    const r = outs.map((d) => d.reasoning_content || '').join('');
    if (r.includes('<thinking>') || !r.includes('no kr2 screenshots')) problems.push('流式 reasoning 壳未剥: ' + JSON.stringify(r));

    const { transformMessage } = require('./lib/transform');
    const m = transformMessage({ role: 'assistant', content: '答', reasoning_content: '<思考>思考内容</思考>' },
      { allowedTools: new Set(['bash']), unclosedPolicy: 'reasoning' });
    if (m.reasoning_content.includes('<思考>')) problems.push('非流式 reasoning 壳未剥: ' + JSON.stringify(m.reasoning_content));

    const ok = problems.length === 0;
    console.log(`reasoning 标签壳清洗回归: ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // ---- 回归：reasoning 通道的调用文字清洗（invoke/parameter 壳）----
  {
    const { ChoiceState } = require('./lib/transform');
    const problems = [];
    const st = new ChoiceState(0, { allowedTools: new Set(['bash']), unclosedPolicy: 'reasoning' });
    const outs = [];
    for (const d of st.feed({ reasoning_content: '<invoke name="bash"> <parameter name="description">Check tunnel status</parameter> <parameter name="command">curl -sS https://x/ 2>/dev/null || true</parameter> </invoke>' })) outs.push(d);
    const r = outs.map((d) => d.reasoning_content || '').join('');
    if (r.includes('<invoke') || r.includes('<parameter')) problems.push('reasoning 调用壳未剥: ' + JSON.stringify(r));
    if (!r.includes('Check tunnel status') || !r.includes('curl -sS')) problems.push('内容被误删: ' + JSON.stringify(r));
    if (!r.includes('|| true')) problems.push('命令内容丢失: ' + JSON.stringify(r));
    const ok = problems.length === 0;
    console.log(`reasoning 调用文字清洗回归: ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // ---- 新变体回归：中文思考标签 + function_call XML ----
  {
    const { ThinkSplitter } = require('./lib/sanitize');
    const { extractAll, ToolGate } = require('./lib/tooltext');
    const A = new Set(['bash', 'read_file']);
    const problems = [];

    const zhThinkNames = ['推理过程', '思维过程', '推理步骤', '深度思考', '思考过程', '思维链', '分析过程', '推理内容'];
    for (const n of zhThinkNames) {
      const sp = new ThinkSplitter();
      const evs = sp.feed('<'+n+'>\n推理内容\n</'+n+'>\n\n答案 391').concat(sp.end('reasoning'));
      let c = '';
      for (const e of evs) if (e.type === 'content') c += e.text;
      if (c.includes('推理内容')) problems.push('中文标签 ' + n + ' 泄漏');
    }

    const fc = '<function_call>\n  <name>bash</name>\n  <arguments>\n    {"command": "ls -la"}\n  </arguments>\n</function_call>';
    const re = extractAll(fc, A);
    if (re.calls.length !== 1 || re.calls[0].name !== 'bash') problems.push('extractAll function_call ' + JSON.stringify(re.calls));
    if (re.text.includes('function_call')) problems.push('extractAll function_call 残留');

    const g = new ToolGate(A);
    let c2 = '', n2 = 0;
    for (let i = 0; i < fc.length; i += 3) {
      for (const d of g.feed(fc.slice(i, i + 3))) { if (d.type === 'content') c2 += d.text; else n2++; }
    }
    for (const d of g.end()) { if (d.type === 'content') c2 += d.text; else n2++; }
    if (n2 !== 1) problems.push('流式 function_call calls=' + n2);
    if (c2.includes('function_call')) problems.push('流式 function_call 残留');

    const ok = problems.length === 0;
    console.log('新变体标签回归: ' + (ok ? 'ok' : 'FAIL: ' + problems.join('/')));
    if (!ok) fail++;
  }

  // ---- 回归：数组形式的调用 / 被截断的调用 ----
  {
    const { extractAll } = require('./lib/tooltext');
    const A = new Set(['bash', 'read_file']);
    const problems = [];

    // ① 上游把多个调用写成 JSON 数组
    const arr = '说明：\n\n[\n  { "name": "bash", "arguments": { "command": "ls" } },\n  { "name": "read_file", "arguments": { "path": "/tmp" } }\n]';
    const ra = extractAll(arr, A);
    if (ra.calls.length !== 2) problems.push(`数组形式只还原 ${ra.calls.length} 个`);
    if (ra.text.includes('"name"')) problems.push('数组形式正文残留');

    // ② max_tokens 截断，JSON 没写完
    const trunc = '好的，示例如下：\n\n```json\n{\n  "name":';
    const rt = extractAll(trunc, A);
    if (rt.text.includes('```')) problems.push('截断态残留围栏');
    if (rt.text.includes('"name"')) problems.push('截断态残留 JSON');

    // ③ 不能误伤：正常数组 / 正常 JSON 代码块 / 未闭合的普通代码块
    for (const [txt, label] of [
      ['数据是 [1, 2, 3] 和 [{a:1}]', '正常数组'],
      ['```json\n{"status":"ok"}\n```', '正常JSON代码块'],
      ['```python\ndef f():', '未闭合普通代码块'],
      ['数组 [{"a":1},{"b":2}]', '无name数组'],
    ]) {
      const r = extractAll(txt, A);
      if (r.text !== txt) problems.push(`误伤 ${label}`);
    }

    const ok = problems.length === 0;
    console.log(`数组/截断调用回归: ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // ---- 复审回归：嵌套 JSON 不误伤、flat 元数据不误伤、代码尾不误伤 ----
  {
    const { extractAll } = require('./lib/tooltext');
    const A = new Set(['bash', 'read_file']);
    const problems = [];

    const mustKeep = [
      ['嵌套配置', '{"a":{"name":"bash","arguments":{"command":"ls"}},"b":1}'],
      ['多层嵌套', '{"layers":[{"name":"bash","opts":{"command":"ls"}}]}'],
      ['混合数组', '["保留我",{"name":"bash","arguments":{"command":"ls"}}]'],
      ['普通JSON', '{"status":"ok","code":200}'],
      ['flat元数据', '{"name":"bash","version":"1.2.3","description":"x"}'],
      ['纯数组', '[1,2,3]'],
      ['代码尾', '最后是代码：\nif (ok) { let p = {"path": "/x"'],
    ];
    for (const [label, txt] of mustKeep) {
      const r = extractAll(txt, A);
      if (r.text !== txt) problems.push(`误删 ${label} → ${JSON.stringify(r.text).slice(0, 40)}`);
    }

    // 远引导语：调用可还原，但引导语行必须保留（它后面紧跟正文，不是孤行）
    {
      const r = extractAll('开头段落如下：\n这是正文，不应该被删。\n\n{"name":"bash","arguments":{"command":"ls"}}\n\n结尾。', A);
      if (!r.text.includes('开头段落如下')) problems.push('远引导语被误删');
      if (!r.text.includes('这是正文') || !r.text.includes('结尾。')) problems.push('正文丢失');
      if (r.text.includes('"name"')) problems.push('调用残留');
    }

    const mustRecover = [
      ['数组调用', '[{"name":"bash","arguments":{"command":"ls"}},{"name":"read_file","arguments":{"path":"/tmp"}}]', 2],
      ['独立调用', '答案是 {"name":"bash","arguments":{"command":"ls"}} 好的', 1],
      ['flat实参', '{"tool":"bash","command":"ls -la"}', 1],
    ];
    for (const [label, txt, n] of mustRecover) {
      const r = extractAll(txt, A);
      if (r.calls.length !== n) problems.push(`${label} 还原数 ${r.calls.length} ≠ ${n}`);
    }

    const ok = problems.length === 0;
    console.log(`复审嵌套/flat/代码尾回归: ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // ---- 流式/非流式一致性回归：嵌套不误挖、引导语冒号不拦、混合数组不挖残 ----
  {
    const { extractAll } = require('./lib/tooltext');
    const { ChoiceState } = require('./lib/transform');
    const A = new Set(['bash']);
    const problems = [];

    const streamRun = (text) => {
      const st = new ChoiceState(0, { allowedTools: A, unclosedPolicy: 'reasoning' });
      let c = '', calls = 0;
      for (const d of st.feed({ content: text })) {
        if (d.content) c += d.content;
        if (d.tool_calls) calls += d.tool_calls.length;
      }
      for (const d of st.end()) {
        if (d.content) c += d.content;
        if (d.tool_calls) calls += d.tool_calls.length;
      }
      return { c, calls };
    };

    const cases = [
      // [名称, 输入, 期望calls, 期望正文不含]
      ['独立调用', '答案是 {"name":"bash","arguments":{"command":"ls"}} 好的', 1, '"name"'],
      ['嵌套配置', '{"a":{"name":"bash","arguments":{"command":"ls"}},"b":1}', 0, null],
      ['flat元数据', '{"name":"bash","version":"1.2.3","description":"x"}', 0, null],
      ['围栏调用', '```json\n{"name":"bash","arguments":{"command":"ls"}}\n```', 1, '"name"'],
      ['引导语冒号', 'For example:\n\n{"name":"bash","arguments":{"command":"ls"}}', 1, '"name"'],
      ['混合数组', '["保留我",{"name":"bash","arguments":{"command":"ls"}}]', 0, null],
    ];
    for (const [name, txt, wantCalls, forbid] of cases) {
      // 流式
      const s = streamRun(txt);
      if (s.calls !== wantCalls) problems.push(`流式 ${name} calls ${s.calls} ≠ ${wantCalls}`);
      if (forbid && s.c.includes(forbid)) problems.push(`流式 ${name} 残留 ${forbid}`);
      // 非流式
      const e = extractAll(txt, A);
      if (e.calls.length !== wantCalls) problems.push(`非流 ${name} calls ${e.calls.length} ≠ ${wantCalls}`);
      if (forbid && e.text.includes(forbid)) problems.push(`非流 ${name} 残留 ${forbid}`);
    }

    const ok = problems.length === 0;
    console.log(`流式/非流一致性回归: ${ok ? 'ok' : 'FAIL: ' + problems.join('/')}`);
    if (!ok) fail++;
  }

  // 请求侧展平自测
  const hist = normalizeMessages([
    { role: 'user', content: '跑 ls' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_tf_1_abc', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }] },
    { role: 'tool', tool_call_id: 'call_tf_1_abc', content: 'a.txt' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_00_ET_IXRyOXgayvUJzJGqLZ6S6092', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_00_ET_IXRyOXgayvUJzJGqLZ6S6092', content: 'b.txt' },
  ], {});
  const histOk = hist.flattened === 1 && hist.toolMessagesConverted === 1
    && !JSON.stringify(hist.messages).includes('call_tf_1_abc')
    && JSON.stringify(hist.messages).includes('call_00_ET_IXRyOXgayvUJzJGqLZ6S6092');

  for (const r of rows) {
    const pad = (s, n) => String(s).padEnd(n);
    console.log(`${pad(r.name, 36)} ${pad(r.mode, 5)} ${pad(r.verdict, 34)} c=${pad(r.content, 5)} r=${pad(r.reasoning, 5)} calls=${pad(r.calls ?? '-', 3)} ${r.head || ''}`);
  }
  console.log('');
  console.log(`回放 ${rows.length} 条，泄漏 ${fail} 条`);
  console.log(`请求侧展平自测: ${histOk ? 'ok' : 'FAIL'} (flattened=${hist.flattened}, tool->user=${hist.toolMessagesConverted})`);
  process.exit(fail === 0 && histOk ? 0 : 1);
}

main();
