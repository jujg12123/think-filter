'use strict';

/*
 * selftest_fixes.js — 针对代码审查 P0/P1/P2 修复项的离线回归测试（无外部 fixture 依赖）。
 */

const assert = require('assert');
const http = require('http');
const { spawn } = require('child_process');
const path = require('path');

const { ThinkSplitter, parseExtraThinkTags, cleanReasoningText } = require('./lib/sanitize');
const { transformMessage, transformResponseWithMeta, ChoiceState } = require('./lib/transform');
const { normalizeMessages, parsePositiveInt } = require('./lib/history');
const { ResponsesSession, transformResponseObject } = require('./lib/responses');
const { isPotentialPrefix, extractAll } = require('./lib/tooltext');
const { RepeatGuard } = require('./lib/guard');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log('ok:', name);
    passed++;
  } catch (err) {
    console.error('FAIL:', name, '-', err.message);
    failed++;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log('ok:', name);
    passed++;
  } catch (err) {
    console.error('FAIL:', name, '-', err.message);
    failed++;
  }
}

function splitAll(input, chunkSize, opts) {
  const sp = new ThinkSplitter(opts);
  const ev = [];
  if (!chunkSize) {
    ev.push(...sp.feed(input));
  } else {
    for (let i = 0; i < input.length; i += chunkSize) {
      ev.push(...sp.feed(input.slice(i, i + chunkSize)));
    }
  }
  ev.push(...sp.end(opts && opts.unclosedPolicy));
  return {
    reasoning: ev.filter((e) => e.type === 'reasoning').map((e) => e.text).join(''),
    content: ev.filter((e) => e.type === 'content').map((e) => e.text).join(''),
  };
}

function main() {
  // ===== P1: ThinkSplitter 嵌套 / 异名闭标签 / 行内标签 / codeBlockThink / 中文标签 / UNCLOSED =====
  test('嵌套 <thinking> 标签按栈配对闭合', () => {
    const res = splitAll('<thinking>a<thinking>b</thinking>after</thinking>FINAL', 0);
    assert.strictEqual(res.reasoning, 'a<thinking>b</thinking>after');
    assert.strictEqual(res.content, 'FINAL');
  });

  test('嵌套异名 <summary> 在 <thinking> 内不误闭合外层', () => {
    const res = splitAll('<thinking>a<summary>b</summary>still_inside</thinking>FINAL', 0);
    assert.strictEqual(res.reasoning, 'a<summary>b</summary>still_inside');
    assert.strictEqual(res.content, 'FINAL');
  });

  test('思考模式内出现孤立异名闭标签不误闭合外层', () => {
    const res = splitAll('<thinking>a</summary>b</thinking>FINAL', 0);
    assert.strictEqual(res.reasoning, 'a</summary>b');
    assert.strictEqual(res.content, 'FINAL');
  });

  test('行内未开启的 <think>...</think> 不剥离闭标签', () => {
    const res = splitAll('Answer is <think>hmm</think> done', 0);
    assert.strictEqual(res.reasoning, '');
    assert.strictEqual(res.content, 'Answer is <think>hmm</think> done');
  });

  test('代码块藏思考：整段与逐字分片一致，且不破坏后续 ```js 代码块', () => {
    const input = '```xml\n<thinking>\nhello\n</thinking>\n```\nDONE';
    const whole = splitAll(input, 0);
    const byOne = splitAll(input, 1);
    assert.deepStrictEqual(whole, byOne);
    assert.strictEqual(whole.content, 'DONE');

    const withNext = '```xml\n<thinking>\nhello\n</thinking>\n```js\nconst x = 1;\n```';
    const r2 = splitAll(withNext, 0);
    assert(r2.content.includes('```js\nconst x = 1;\n```'), '后续代码块应保持完整，实际: ' + JSON.stringify(r2.content));
  });

  test('中文方括号变体（【推理过程】/【思维链】/【深度思考】）', () => {
    for (const w of ['思考', '推理过程', '思维链', '深度思考']) {
      const res = splitAll(`【${w}】秘密【/${w}】正文`, 0);
      assert.strictEqual(res.reasoning, '秘密', w);
      assert.strictEqual(res.content, '正文', w);
    }
  });

  test('UNCLOSED=content 将未闭合思考块归入 content', () => {
    const res = splitAll('<thinking>abc', 0, { unclosedPolicy: 'content' });
    assert.strictEqual(res.reasoning, '');
    assert.strictEqual(res.content, 'abc');
  });

  test('UNCLOSED=content 超出 64KB 缓冲安全转回 reasoning', () => {
    const big = 'x'.repeat(70 * 1024);
    const res = splitAll('<thinking>' + big, 0, { unclosedPolicy: 'content' });
    assert.strictEqual(res.content, '');
    assert.strictEqual(res.reasoning.length, big.length);
  });

  // ===== P0: 多模态 content 数组保留 =====
  test('transformMessage 保留多模态 content 数组与 image_url', () => {
    const msg = {
      role: 'assistant',
      content: [
        { type: 'text', text: '<think>secret</think>hello' },
        { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
      ],
    };
    const out = transformMessage(msg, { allowedTools: new Set() });
    assert(Array.isArray(out.content));
    assert.strictEqual(out.content.length, 2);
    assert.strictEqual(out.content[0].text, 'hello');
    assert.strictEqual(out.content[1].type, 'image_url');
    assert.strictEqual(out.content[1].image_url.url, 'https://example.com/a.png');
    assert.strictEqual(out.reasoning_content, 'secret');
  });

  test('normalizeMessages 展平 tool_calls 时保留多模态 content 数组', () => {
    const res = normalizeMessages([
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'hi' },
          { type: 'image_url', image_url: { url: 'https://example.com/b.png' } },
        ],
        tool_calls: [{ id: 'bad_id', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }],
      },
    ]);
    const m = res.messages[0];
    assert(Array.isArray(m.content));
    assert(m.content.some((p) => p.type === 'image_url'));
    assert(m.content.some((p) => p.type === 'text' && p.text.includes('"bash"')));
    assert.strictEqual(m.tool_calls, undefined);
  });

  // ===== P0: ChoiceState tool_calls index 冲突防护 =====
  test('ChoiceState 上游与合成 tool_calls index 绝不冲突', () => {
    const st = new ChoiceState(0, { allowedTools: new Set(['bash']) });
    const d1 = st.feed({
      tool_calls: [{ index: 0, id: 'call_up_0', function: { name: 'ls', arguments: '{}' } }],
    });
    const d2 = st.feed({
      content: '```json\n{"name":"bash","arguments":{"command":"pwd"}}\n```',
    });
    const d3 = st.end();
    const allCalls = d1.concat(d2, d3).flatMap((d) => d.tool_calls || []);
    assert.strictEqual(allCalls.length, 2);
    const idxs = new Set(allCalls.map((c) => c.index));
    assert.strictEqual(idxs.size, 2, 'index 应互不相同，实际: ' + JSON.stringify(allCalls));
  });

  test('ChoiceState 先出合成调用后出上游 index=0 调用也不冲突', () => {
    const st = new ChoiceState(0, { allowedTools: new Set(['bash']) });
    const d1 = st.feed({
      content: '```json\n{"name":"bash","arguments":{"command":"pwd"}}\n```',
    });
    const d2 = st.feed({
      tool_calls: [{ index: 0, id: 'call_up_0', function: { name: 'ls', arguments: '{}' } }],
    });
    const d3 = st.end();
    const allCalls = d1.concat(d2, d3).flatMap((d) => d.tool_calls || []);
    assert.strictEqual(allCalls.length, 2);
    const idxs = new Set(allCalls.map((c) => c.index));
    assert.strictEqual(idxs.size, 2, 'index 应互不相同，实际: ' + JSON.stringify(allCalls));
  });

  // ===== P0: ResponsesSession 并发 function_call Map 缓冲 =====
  test('ResponsesSession 并发/交错 function_call 不互相覆盖', () => {
    const s = new ResponsesSession({ allowedTools: new Set() });
    const emitted = [];
    emitted.push(...s.handle({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'tool_a' } }));
    emitted.push(...s.handle({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_2', call_id: 'c2', name: 'tool_b' } }));
    emitted.push(...s.handle({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"a":1}' }));
    emitted.push(...s.handle({ type: 'response.function_call_arguments.delta', item_id: 'fc_2', output_index: 1, delta: '{"b":2}' }));
    emitted.push(...s.handle({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_2' } }));
    emitted.push(...s.handle({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1' } }));
    const done = emitted.filter((e) => e.type === 'response.output_item.done');
    assert.strictEqual(done.length, 2);
    const names = new Set(done.map((d) => d.item.name));
    assert(names.has('tool_a') && names.has('tool_b'));
  });

  test('transformResponseObject 移除全部空 message 项', () => {
    const obj = {
      status: 'completed',
      output: [
        { type: 'message', content: [{ type: 'output_text', text: '' }] },
        { type: 'message', content: [{ type: 'output_text', text: '```json\n{"name":"bash","arguments":{"command":"ls"}}\n```' }] },
      ],
    };
    const out = transformResponseObject(obj, { allowedTools: new Set(['bash']) });
    assert.strictEqual(out.output.filter((i) => i.type === 'message').length, 0);
    assert.strictEqual(out.output.filter((i) => i.type === 'function_call').length, 1);
  });

  // ===== P1/P2: parsePositiveInt / transformResponseWithMeta / isPotentialPrefix / guard / ReDoS =====
  test('parsePositiveInt 拦截 NaN / 0 / 负数', () => {
    assert.strictEqual(parsePositiveInt('abc', 6000), 6000);
    assert.strictEqual(parsePositiveInt('0', 6000), 6000);
    assert.strictEqual(parsePositiveInt('-5', 6000), 6000);
    assert.strictEqual(parsePositiveInt('1234', 6000), 1234);
  });

  test('transformResponseWithMeta 准确返回变更元数据（无伪阳性）', () => {
    const untouched = {
      choices: [{ message: { role: 'assistant', content: 'mentioned reasoning_content and call_tf_123' }, finish_reason: 'stop' }],
    };
    const r = transformResponseWithMeta(untouched, { allowedTools: new Set() });
    assert.strictEqual(r.changed, false);
    assert.strictEqual(r.thinkingMoved, 0);
    assert.strictEqual(r.callsRecovered, 0);
  });

  test('isPotentialPrefix 支持大写 To=functions.', () => {
    assert.strictEqual(isPotentialPrefix('To=functions.bash', new Set(['bash'])), true);
  });

  test('extractAll 超长未闭合输入快速返回不卡顿', () => {
    const t0 = Date.now();
    const evil = '<invoke name="bash">'.repeat(20000);
    const res = extractAll(evil, new Set(['bash']));
    const elapsed = Date.now() - t0;
    assert(elapsed < 1000, `extractAll 耗时过长: ${elapsed}ms`);
    assert.strictEqual(res.text, ''); // 孤立 <invoke> 已被清理且无卡顿
  });

  test('RepeatGuard 统计 UTF-8 字节数（中文 1 字 = 3 字节）', () => {
    const g = new RepeatGuard({ enabled: true, maxRepeat: 24 });
    g.push('中'.repeat(100));
    assert.strictEqual(g.snapshot().total, 300);
  });

  // ===== Option A: summary 默认不拦截 + EXTRA_THINK_TAGS 校验 + 自闭合标签修复 =====
  test('实机 <summary> checkpoint 摘要默认完整保留在 content', () => {
    const snippet = '<summary> 1. Primary Request and Intent: - 长线任务：维护并适配两个 freecode 反代插件（Go CPA 插件 + Magpie 插件），最新："又更新了"。';
    const res = splitAll(snippet, 0, { unclosedPolicy: 'reasoning' });
    assert.strictEqual(res.reasoning, '');
    assert.strictEqual(res.content, snippet);
  });

  test('通过 extraThinkTags=summary 可按需拦截 <summary> 为 reasoning', () => {
    const res = splitAll('<summary>内部思考</summary>最终正文', 0, { extraThinkTags: 'summary' });
    assert.strictEqual(res.reasoning, '内部思考');
    assert.strictEqual(res.content, '最终正文');
  });

  test('parseExtraThinkTags 过滤非法正则元字符并去重小写化', () => {
    assert.deepStrictEqual(parseExtraThinkTags('summary, a.*b, , THINK, summary'), ['summary', 'think']);
  });

  test('自闭合 <think/> 与 <thinking /> 不吞掉后续正文', () => {
    assert.deepStrictEqual(splitAll('<think/>Hello world', 0), { reasoning: '', content: 'Hello world' });
    assert.deepStrictEqual(splitAll('<thinking />Hello world', 0), { reasoning: '', content: 'Hello world' });
  });

  // ===== v3.2: 通用高误伤标签默认放行 + 中文结束标签 + 全角思考标签 + cleanReasoningText 属性 =====
  test('默认不拦截高误伤通用标签（analysis/evaluation/分析），经 extraThinkTags 开启后拦截', () => {
    const a1 = splitAll('<analysis>report</analysis>', 0);
    assert.strictEqual(a1.content, '<analysis>report</analysis>');
    assert.strictEqual(a1.reasoning, '');

    const e1 = splitAll('<evaluation>score 9</evaluation>', 0);
    assert.strictEqual(e1.content, '<evaluation>score 9</evaluation>');
    assert.strictEqual(e1.reasoning, '');

    const c1 = splitAll('<分析>数据正常</分析>', 0);
    assert.strictEqual(c1.content, '<分析>数据正常</分析>');
    assert.strictEqual(c1.reasoning, '');

    const a2 = splitAll('<analysis>secret</analysis>done', 0, { extraThinkTags: 'analysis,evaluation,分析' });
    assert.deepStrictEqual(a2, { reasoning: 'secret', content: 'done' });
    const e2 = splitAll('<evaluation>secret</evaluation>done', 0, { extraThinkTags: 'analysis,evaluation,分析' });
    assert.deepStrictEqual(e2, { reasoning: 'secret', content: 'done' });
    const c2 = splitAll('<分析>secret</分析>done', 0, { extraThinkTags: 'analysis,evaluation,分析' });
    assert.deepStrictEqual(c2, { reasoning: 'secret', content: 'done' });
  });

  test('中文结束标签【思考结束】/【推理结束】整段与逐字分片均正确闭合', () => {
    const whole = splitAll('【思考】secret【思考结束】answer', 0);
    const byOne = splitAll('【思考】secret【思考结束】answer', 1);
    assert.deepStrictEqual(whole, { reasoning: 'secret', content: 'answer' });
    assert.deepStrictEqual(byOne, whole);

    const rWhole = splitAll('【推理】logic【推理结束】final', 0);
    const rByOne = splitAll('【推理】logic【推理结束】final', 1);
    assert.deepStrictEqual(rWhole, { reasoning: 'logic', content: 'final' });
    assert.deepStrictEqual(rByOne, rWhole);
  });

  test('全角 ＜think＞...＜/think＞ 整段与逐字分片正确拆分，不误改 a＜b 与 ＜foo＞', () => {
    const whole = splitAll('＜think＞secret＜/think＞answer', 0);
    const byOne = splitAll('＜think＞secret＜/think＞answer', 1);
    assert.deepStrictEqual(whole, { reasoning: 'secret', content: 'answer' });
    assert.deepStrictEqual(byOne, whole);

    const math = splitAll('若 a＜b 且 ＜foo＞ 保持原样', 1);
    assert.deepStrictEqual(math, { reasoning: '', content: '若 a＜b 且 ＜foo＞ 保持原样' });
  });

  test('cleanReasoningText 支持剥除带属性的思考标签', () => {
    assert.strictEqual(cleanReasoningText('<think attr="1">secret</think>'), 'secret');
  });

  // ===== 端到端代理安全与鉴权测试 =====
  asyncTest('proxy2.js 不将 AUTH_TOKEN 泄露给上游且正确校验 Bearer', async () => {
    let seenAuth = 'NOT_CALLED';
    const upstream = http.createServer((req, res) => {
      seenAuth = req.headers.authorization || null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: '<thinking>s</thinking>ok' }, finish_reason: 'stop' }],
      }));
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const upPort = upstream.address().port;

    const proxy = spawn(process.execPath, [path.join(__dirname, 'proxy2.js')], {
      env: Object.assign({}, process.env, {
        HOST: '127.0.0.1',
        PORT: '18799',
        UPSTREAM_BASE: `http://127.0.0.1:${upPort}/v1`,
        UPSTREAM_KEY: '',
        AUTH_TOKEN: 'secret-proxy-tok',
      }),
      stdio: 'ignore',
    });

    await new Promise((r) => setTimeout(r, 350));
    try {
      const reqJson = (headers) => new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port: 18799,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end(JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }));
      });

      const unauth = await reqJson({ Authorization: 'Bearer wrong' });
      assert.strictEqual(unauth.status, 401);

      const okRes = await reqJson({ Authorization: 'Bearer secret-proxy-tok' });
      assert.strictEqual(okRes.status, 200);
      assert.strictEqual(seenAuth, null, 'AUTH_TOKEN 不应透传给上游，实际: ' + seenAuth);
      const parsed = JSON.parse(okRes.body);
      assert.strictEqual(parsed.choices[0].message.content, 'ok');
      assert.strictEqual(parsed.choices[0].message.reasoning_content, 's');
    } finally {
      proxy.kill('SIGTERM');
      upstream.close();
    }
  }).then(() => {
    console.log(`\n总计: ${passed} 通过, ${failed} 失败`);
    if (failed > 0) process.exit(1);
  });
}

main();
