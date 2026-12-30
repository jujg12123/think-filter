// 重试策略单测
const r = require('./lib/retry');
const p = r.makePolicy({ maxRetries: 5, initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 });
let fail = 0;
function ok(cond, msg) { if (!cond) { fail++; console.log('FAIL:', msg); } else console.log('ok:', msg); }

// HTTP 状态分类
ok(r.classifyHttpFailure(502, {}, '', p).code === 'SERVER', '502 → SERVER');
ok(r.classifyHttpFailure(503, {}, '', p).code === 'SERVER', '503 → SERVER');
ok(r.classifyHttpFailure(429, {}, 'rate limit', p).code === 'RATE_LIMIT', '429 → RATE_LIMIT');
ok(r.classifyHttpFailure(408, {}, '', p).code === 'TIMEOUT', '408 → TIMEOUT');
ok(r.classifyHttpFailure(409, {}, '', p).code === 'SERVER', '409 → SERVER');
ok(r.classifyHttpFailure(400, {}, 'The request could not be processed. Please check the request parameters.', p).code === 'SERVER', 'flaky 400 → SERVER');
ok(r.classifyHttpFailure(400, {}, 'model not found', p).code === null, 'real 400 → not retryable');
ok(r.classifyHttpFailure(429, {}, 'insufficient_quota', p).code === null, 'quota 429 → not retryable');
ok(r.classifyHttpFailure(500, { 'x-should-retry': 'false' }, '', p).code === null, 'x-should-retry false → stop');
ok(r.classifyHttpFailure(400, { 'x-should-retry': 'true' }, '', p).code === 'SERVER', 'x-should-retry true → retry');
ok(r.classifyHttpFailure(429, { 'retry-after': '2' }, 'rate limit', p).retryAfterMs === 2000, 'Retry-After 解析');

// 传输错误
ok(r.classifyTransportError({ code: 'ECONNRESET' }).code === 'TRANSPORT', 'ECONNRESET → TRANSPORT');
ok(r.classifyTransportError({ code: 'ETIMEDOUT' }).code === 'TIMEOUT', 'ETIMEDOUT → TIMEOUT');
ok(r.classifyTransportError({ code: 'ENOTFOUND' }).code === 'TRANSPORT', 'ENOTFOUND → TRANSPORT');
ok(r.classifyTransportError({ code: 'ABORTED' }).code === null, 'aborted → not retryable');

// 退避
const d = r.localDelay(p, 1, () => 0.5);
ok(Math.abs(d - 500) < 1, '第1次等待 500ms');
ok(Math.abs(r.localDelay(p, 2, () => 0.5) - 1000) < 1, '第2次等待 1000ms');
ok(r.localDelay(p, 5, () => 0.5) <= 8000, '退避封顶');
ok(r.localDelay(p, 99, () => 0.5) <= 10000, '指数封顶');

// 空响应
ok(r.isEmptyNonStreamBody('/v1/chat/completions', Buffer.from('')), '空 body');
ok(r.isEmptyNonStreamBody('/v1/chat/completions', Buffer.from(JSON.stringify({choices:[{message:{content:''},finish_reason:'stop'}]}))), 'stop 无内容');
ok(!r.isEmptyNonStreamBody('/v1/chat/completions', Buffer.from(JSON.stringify({choices:[{message:{content:'hi'},finish_reason:'stop'}]}))), '正常内容不空');
ok(!r.isEmptyNonStreamBody('/v1/chat/completions', Buffer.from(JSON.stringify({choices:[{message:{content:'',tool_calls:[{id:'x'}]},finish_reason:'tool_calls'}]}))), '工具调用不空');

ok(r.classifyMessage('Response ended before completion', p) === 'SERVER', 'Response ended before completion → 可重试');
ok(r.classifyMessage('The model returned reasoning without an answer.', p) === 'SERVER', 'reasoning without an answer → 可重试');
ok(r.isEmptyNonStreamBody('/v1/chat/completions', Buffer.from(JSON.stringify({choices:[{message:{content:'',reasoning_content:'想了'},finish_reason:'stop'}]}))), '纯 reasoning → 算空响应');
console.log(fail === 0 ? '\n全部通过' : '\n有 ' + fail + ' 项失败');
process.exit(fail ? 1 : 0);
