'use strict';

/*
 * selftest_perf.js — 性能、网络、背压、解压、可观测性与熔断器离线回归测试。
 */

const assert = require('assert');
const http = require('http');
const zlib = require('zlib');
const { spawn } = require('child_process');
const path = require('path');

const { isPartialTokenTail } = require('./lib/sanitize');
const { ToolGate, isPotentialPrefix } = require('./lib/tooltext');
const { normalizeMessages, normalizeResponsesInput, flattenToolsForResponses } = require('./lib/history');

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

async function main() {
  // 1. isPartialTokenTail 精确返回扣留偏移量
  test('isPartialTokenTail 返回精确起始偏移而非固定 24 字符', () => {
    assert.strictEqual(isPartialTokenTail('hello world, no tag here'), -1);
    const s = 'abcdefghijklmnopqrstuvwxyz<th';
    assert.strictEqual(isPartialTokenTail(s), 26); // 仅扣留 '<th'
  });

  // 2. ToolGate 非工具语言围栏立刻放行
  test('ToolGate python/md/diff 围栏不触发 hold，立刻流式放行', () => {
    const allowed = new Set(['bash']);
    assert.strictEqual(isPotentialPrefix('```python\nprint(1)', allowed), false);
    assert.strictEqual(isPotentialPrefix('```markdown\n# title', allowed), false);
    assert.strictEqual(isPotentialPrefix('```json\n{"name":"bash"', allowed), true);

    const g = new ToolGate(allowed);
    const ev = g.feed('```python\nprint(1)\n');
    const txt = ev.filter((e) => e.type === 'content').map((e) => e.text).join('');
    assert(txt.includes('print(1)'), '应立即放行 python 代码块内容，实际: ' + JSON.stringify(txt));
  });

  // 3. history.js 快速路径零拷贝
  test('history.js 无非法 tool_call_id 时返回原数组引用（零拷贝）', () => {
    const msgs = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok' },
    ];
    assert.strictEqual(normalizeMessages(msgs, {}).messages, msgs);

    const inp = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }];
    assert.strictEqual(normalizeResponsesInput(inp, {}).input, inp);

    const tools = [{ type: 'function', name: 'bash', parameters: {} }];
    assert.strictEqual(flattenToolsForResponses(tools).tools, tools);
  });

  // 4. 启动期配置校验
  await asyncTest('启动期校验拦截非法 UPSTREAM_BASE 与 UNCLOSED', async () => {
    const runExit = (env) => new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(__dirname, 'proxy2.js')], {
        env: Object.assign({}, process.env, env),
        stdio: 'ignore',
      });
      p.on('exit', (code) => resolve(code));
    });
    assert.strictEqual(await runExit({ UPSTREAM_BASE: 'not-a-url', PORT: '18801' }), 1);
    assert.strictEqual(await runExit({ UPSTREAM_BASE: 'ftp://example.com', PORT: '18802' }), 1);
    assert.strictEqual(await runExit({ UPSTREAM_BASE: 'http://127.0.0.1:9999/v1', UNCLOSED: 'bogus', PORT: '18803' }), 1);
  });

  // 5. gzip 透明解压（SSE 与 JSON）+ X-Request-Id + /stats TTFT & 熔断器
  await asyncTest('proxy2.js 支持 gzip 透明解压、结构化统计、TTFT 百分位与熔断器', async () => {
    let mode = 'sse_gzip';
    const upstream = http.createServer((req, res) => {
      if (mode === 'sse_gzip') {
        const sse = [
          'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"<think>t</think>hi"},"finish_reason":null}]}\n\n',
          'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ].join('');
        const gz = zlib.gzipSync(Buffer.from(sse, 'utf8'));
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Encoding': 'gzip' });
        res.end(gz);
        return;
      }
      if (mode === 'fail_500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'boom' } }));
      }
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const upPort = upstream.address().port;

    const proxy = spawn(process.execPath, [path.join(__dirname, 'proxy2.js')], {
      env: Object.assign({}, process.env, {
        HOST: '127.0.0.1',
        PORT: '18804',
        UPSTREAM_BASE: `http://127.0.0.1:${upPort}/v1`,
        RETRY_POLICY: 'off',
        CB_ENABLED: 'on',
        CB_THRESHOLD: '2',
        CB_RESET_MS: '60000',
        LOG_FORMAT: 'json',
      }),
      stdio: 'ignore',
    });

    await new Promise((r) => setTimeout(r, 350));
    try {
      const doReq = (method, p, body) => new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port: 18804,
          path: p,
          method,
          headers: body ? { 'Content-Type': 'application/json' } : {},
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }));
        });
        req.on('error', reject);
        if (body) req.end(JSON.stringify(body));
        else req.end();
      });

      // gzip SSE 透明解压 + 思考分离
      const sseRes = await doReq('POST', '/v1/chat/completions', {
        model: 'm',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      });
      assert.strictEqual(sseRes.status, 200);
      assert(sseRes.headers['x-request-id'], '应返回 X-Request-Id');
      assert(!sseRes.headers['content-encoding'], '解压后不应保留 content-encoding');
      assert(sseRes.body.includes('"reasoning_content":"t"'), 'gzip SSE 未正确解压清洗: ' + sseRes.body);
      assert(sseRes.body.includes('"content":"hi"'));

      // /stats 应含 ttft / activeRequests / circuitState / upstreamErrorRate
      const statsRes = await doReq('GET', '/stats');
      assert.strictEqual(statsRes.status, 200);
      const statsObj = JSON.parse(statsRes.body).stats;
      assert.strictEqual(statsObj.circuitState, 'closed');
      assert.strictEqual(typeof statsObj.activeRequests, 'number');
      assert.strictEqual(typeof statsObj.upstreamErrorRate, 'number');
      assert(statsObj.ttft && statsObj.ttft.count >= 1, '应记录 TTFT 样本');

      // 连续 2 次 500 触发熔断器 open，第 3 次直接 503 circuit_open
      mode = 'fail_500';
      assert.strictEqual((await doReq('POST', '/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: '1' }] })).status, 500);
      assert.strictEqual((await doReq('POST', '/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: '2' }] })).status, 500);
      const cbRes = await doReq('POST', '/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: '3' }] });
      assert.strictEqual(cbRes.status, 503);
      assert(cbRes.body.includes('circuit_open'));
    } finally {
      proxy.kill('SIGTERM');
      upstream.close();
    }
  });

  console.log(`\n总计: ${passed} 通过, ${failed} 失败`);
  if (failed > 0) process.exit(1);
}

main();
