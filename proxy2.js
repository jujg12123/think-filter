#!/usr/bin/env node
'use strict';

/*
 * think-filter v2
 *
 * @author jujg12123
 *
 * 职责：
 *   1. 思考块翻译：各种定界符变体 -> reasoning_content（不留在 content）
 *   2. 工具调用文字还原：正文里的调用 JSON/XML -> 结构化 tool_calls
 *   3. 请求侧归一化：非上游签发的 tool_call_id 展平为文本，避免上游 400
 *
 * Env（沿用 v1 的 env 文件）：
 *   HOST / PORT / UPSTREAM_BASE / UPSTREAM_KEY / AUTH_TOKEN / MAX_BODY / REQ_TIMEOUT
 * 新增：
 *   UNCLOSED=reasoning|content     未闭合思考块归属，默认 reasoning
 *   TOOLTEXT=on|off                工具调用文字还原，默认 on
 *   FLATTEN_TOOL_IDS=on|off        非法 tool id 展平，默认 on
 *   RETRY_FLATTEN=on|off           上游 400 时强制展平重试一次，默认 on
 *   LOG_DIR=/path                  落盘请求/响应样本（诊断用，默认关闭）
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { URL } = require('url');
const { StringDecoder } = require('string_decoder');

const { transformResponseWithMeta, ChoiceState } = require('./lib/transform');
const { normalizeMessages, normalizeResponsesInput, flattenToolsForResponses, allowedToolsOf, parsePositiveInt } = require('./lib/history');
const { ResponsesSession, transformResponseObject } = require('./lib/responses');
const { makePolicy, classifyHttpFailure, classifyTransportError, classifyMessage, localDelay, isEmptyNonStreamBody } = require('./lib/retry');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = parsePositiveInt(process.env.PORT, 8798);
const UPSTREAM_BASE = process.env.UPSTREAM_BASE || 'https://api.example.com/v1';
const UPSTREAM_KEY = process.env.UPSTREAM_KEY || '';
const AUTH_TOKEN = process.env.AUTH_TOKEN || '';
const MAX_BODY = parsePositiveInt(process.env.MAX_BODY, 64 * 1024 * 1024);
const REQ_TIMEOUT = parsePositiveInt(process.env.REQ_TIMEOUT, 600000);

const UNCLOSED = process.env.UNCLOSED || 'reasoning';
const TOOLTEXT = (process.env.TOOLTEXT || 'on') !== 'off';
const FLATTEN_TOOL_IDS = (process.env.FLATTEN_TOOL_IDS || 'on') !== 'off';
const RETRY_FLATTEN = (process.env.RETRY_FLATTEN || 'on') !== 'off';
// 预展平开关：PRE_FLATTEN=on 保持旧行为（请求前就把非标准 tool id 展平成文本）。
// 默认 off（探测模式）：先原样发给上游 —— 实测上游不校验 tool_call_id 格式，
// 历史保持结构化可以省掉海量 [工具结果] 文本；万一上游 400 会自动展平重试兜底。
const PRE_FLATTEN = (process.env.PRE_FLATTEN || 'off') !== 'off';
const UPSTREAM_RETRY = parseInt(process.env.UPSTREAM_RETRY || '3', 10);
// 统一重试策略（对齐 DSH 内置 llm-retry）：
//   最多 5 次、首重 500ms、上限 10s、抖动 ±10%；
//   可重试：EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT
const RETRY_POLICY = makePolicy({
  enabled: (process.env.RETRY_POLICY || 'on') !== 'off',
  maxRetries: process.env.RETRY_MAX !== undefined ? process.env.RETRY_MAX
    : (process.env.UPSTREAM_RETRY !== undefined ? process.env.UPSTREAM_RETRY : 5),
  initialDelayMs: process.env.RETRY_INITIAL_MS || 500,
  maxDelayMs: process.env.RETRY_MAX_MS || 10000,
  jitterRatio: process.env.RETRY_JITTER || 0.1,
  extraRetryPatterns: (process.env.RETRY_EXTRA_PATTERNS || '').split(',').map((x) => x.trim()).filter(Boolean),
});
// 退化循环闸门：上游模型偶尔会无限重复同一串 token（实测见过单次 4.6MB / 8 分 40 秒）
const REPEAT_GUARD = (process.env.REPEAT_GUARD || 'on') !== 'off';
const REPEAT_MAX = parsePositiveInt(process.env.REPEAT_MAX, 24);
const MAX_OUTPUT_BYTES = parsePositiveInt(process.env.MAX_OUTPUT_BYTES, 8 * 1024 * 1024);
const SSE_RETRY = parsePositiveInt(process.env.SSE_RETRY, 3);
const SHUTDOWN_TIMEOUT_MS = parsePositiveInt(process.env.SHUTDOWN_TIMEOUT_MS, 60000);
const LOG_DIR = process.env.LOG_DIR || '';
const LOG_FORMAT = (process.env.LOG_FORMAT || 'json').toLowerCase() === 'text' ? 'text' : 'json';
const TAP_MAX_PENDING = parsePositiveInt(process.env.TAP_MAX_PENDING, 64);
const CB_ENABLED = (process.env.CB_ENABLED || 'on') !== 'off';
const CB_THRESHOLD = parsePositiveInt(process.env.CB_THRESHOLD, 10);
const CB_RESET_MS = parsePositiveInt(process.env.CB_RESET_MS, 30000);

// 启动期配置校验：非法配置立即清晰报错退出，而非静默回退或抛原始栈
let base;
try {
  base = new URL(UPSTREAM_BASE);
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new Error(`unsupported protocol "${base.protocol}" (expected http: or https:)`);
  }
} catch (err) {
  console.error(`[think-filter] invalid UPSTREAM_BASE="${UPSTREAM_BASE}": ${err && err.message}`);
  process.exit(1);
}
if (UNCLOSED !== 'reasoning' && UNCLOSED !== 'content') {
  console.error(`[think-filter] invalid UNCLOSED="${UNCLOSED}" (expected "reasoning" or "content")`);
  process.exit(1);
}
const basePath = base.pathname.replace(/\/+$/, '');

// 复用长连接池，避免每次请求/重试重复 TCP + TLS 握手
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16, timeout: 60000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16, timeout: 60000 });

// 结构化日志（LOG_FORMAT=json|text）
let reqSeq = 0;
function nextReqId() {
  reqSeq = (reqSeq + 1) % 1e9;
  return reqSeq.toString(36) + '-' + Math.random().toString(36).slice(2, 6);
}
function logEvent(level, event, fields) {
  if (LOG_FORMAT === 'json') {
    const rec = Object.assign({ ts: new Date().toISOString(), level, event }, fields || {});
    const line = JSON.stringify(rec);
    if (level === 'error') console.error(line);
    else console.log(line);
    return;
  }
  const kv = fields ? Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(' ') : '';
  const msg = `[${event}] ${kv}`;
  if (level === 'error') console.error(msg);
  else console.log(msg);
}

// 滚动 512 样本 TTFT 环形缓冲区（零依赖实时计算 p50/p95/p99）
const TTFT_CAP = 512;
const ttftSamples = new Array(TTFT_CAP);
let ttftPos = 0;
let ttftCount = 0;
function recordTTFT(ms) {
  if (!Number.isFinite(ms) || ms < 0) return;
  ttftSamples[ttftPos] = ms;
  ttftPos = (ttftPos + 1) % TTFT_CAP;
  if (ttftCount < TTFT_CAP) ttftCount++;
}
function ttftPercentiles() {
  if (ttftCount === 0) return { count: 0, p50: null, p95: null, p99: null };
  const arr = ttftSamples.slice(0, ttftCount).sort((a, b) => a - b);
  const pick = (p) => arr[Math.min(arr.length - 1, Math.max(0, Math.ceil(arr.length * p) - 1))];
  return { count: ttftCount, p50: pick(0.5), p95: pick(0.95), p99: pick(0.99) };
}

// 轻量上游熔断器（closed -> open -> half_open -> closed）
const circuit = {
  state: 'closed',
  failures: 0,
  openedAt: 0,
  onSuccess() {
    this.failures = 0;
    this.state = 'closed';
  },
  onFailure() {
    if (!CB_ENABLED) return;
    this.failures++;
    if (this.state === 'half_open' || this.failures >= CB_THRESHOLD) {
      this.state = 'open';
      this.openedAt = Date.now();
    }
  },
  canPass() {
    if (!CB_ENABLED) return true;
    if (this.state === 'closed') return true;
    if (this.state === 'open' && Date.now() - this.openedAt >= CB_RESET_MS) {
      this.state = 'half_open';
      return true;
    }
    return this.state === 'half_open';
  },
};

const stats = {
  started: Date.now(),
  requests: 0,
  chatRequests: 0,
  streamRequests: 0,
  thinkingMoved: 0,
  toolCallsRecovered: 0,
  historiesFlattened: 0,
  toolMessagesConverted: 0,
  retries: 0,
  upstreamErrors: 0,
  upstreamRetries: 0,
  guardTripped: 0,
  toolsFlattened: 0,
  streamClosed: 0,
  tapDropped: 0,
};

function bump(k, n) {
  // 不能用 n || 1：传 0 会被当成 1，统计虚高
  const add = typeof n === 'number' ? n : 1;
  stats[k] = (stats[k] || 0) + add;
}

// 优雅关闭：部署重启时等在途请求（尤其是 SSE 流）跑完再退出，不再半路掐断
let shuttingDown = false;
let activeRequests = 0;

function targetFor(reqUrl) {
  const u = new URL(reqUrl, 'http://localhost');
  let p = u.pathname;
  if (basePath && (p === basePath || p.startsWith(basePath + '/'))) p = p.slice(basePath.length);
  const target = new URL(base.origin);
  target.pathname = basePath + p;
  target.search = u.search;
  return target;
}

function isChatPath(p) { return /\/chat\/completions\/?$/.test(p); }
function isResponsesPath(p) { return /\/responses\/?$/.test(p); }

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      if (tooLarge) return;
      size += c.length;
      if (size > MAX_BODY) {
        // 以前这里 reject 之后紧跟 req.destroy()，socket 先被砍，413 根本发不出去，
        // 客户端只看到 ECONNRESET，然后当成网络错误重试 —— 反而放大流量。
        tooLarge = true;
        chunks.length = 0;
        reject(Object.assign(new Error('body too large'), { statusCode: 413 }));
        req.resume();   // 丢弃剩余数据，但保留连接以便写回 413
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 逐跳头不能转发（connection/keep-alive/transfer-encoding 等），
 *  否则 Node 会按上游的 keep-alive 语义留住 socket，
 *  客户端看到的是"数据已结束、连接还挂着 6 秒"，代理链路和 Cloudflare 都容易误判。 */
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'trailer', 'te', 'content-length'];
function sanitizeRespHeaders(h) {
  const out = Object.assign({}, h);
  for (const k of HOP_BY_HOP) delete out[k];
  return out;
}

function upstreamHeaders(req) {
  const headers = Object.assign({}, req.headers);
  delete headers.host;
  delete headers['content-length'];
  delete headers.connection;
  headers['accept-encoding'] = 'identity';
  if (UPSTREAM_KEY) headers.authorization = 'Bearer ' + UPSTREAM_KEY;
  else if (AUTH_TOKEN) delete headers.authorization; // 防止将本代理的 AUTH_TOKEN 泄露给上游
  return headers;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isAuthorized(req) {
  if (!AUTH_TOKEN) return true;
  return safeTokenEqual(req.headers.authorization || '', 'Bearer ' + AUTH_TOKEN);
}

let logDirReady = null;
let tapPending = 0;
function tap(name, data) {
  if (!LOG_DIR) return;
  if (tapPending >= TAP_MAX_PENDING) {
    bump('tapDropped');
    return;
  }
  try {
    if (!logDirReady) logDirReady = fs.promises.mkdir(LOG_DIR, { recursive: true });
    const f = path.join(LOG_DIR, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${name}.txt`);
    const payload = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
    tapPending++;
    logDirReady
      .then(() => fs.promises.writeFile(f, payload))
      .catch(() => {})
      .finally(() => { tapPending--; });
  } catch (_) { /* 诊断失败不影响主流程 */ }
}

/** 发一次上游请求，返回 {status, headers, body(Buffer)|stream} */
function maybeDecompressStream(upRes, headers) {
  const enc = String((headers && headers['content-encoding']) || '').trim().toLowerCase();
  if (!enc || enc === 'identity') return { stream: upRes, headers, decompressed: false };
  let decStream = null;
  if (enc === 'gzip' || enc === 'x-gzip') decStream = zlib.createGunzip();
  else if (enc === 'br' && typeof zlib.createBrotliDecompress === 'function') decStream = zlib.createBrotliDecompress();
  else if (enc === 'deflate') decStream = zlib.createInflate();
  if (!decStream) return { stream: upRes, headers, decompressed: false };
  const cleanHeaders = Object.assign({}, headers);
  delete cleanHeaders['content-encoding'];
  delete cleanHeaders['content-length'];
  upRes.on('error', (err) => decStream.destroy(err));
  upRes.pipe(decStream);
  return { stream: decStream, headers: cleanHeaders, decompressed: true };
}

function writeWithBackpressure(res, getUpStream, payload) {
  if (res.writableEnded || res.destroyed) return;
  const ok = res.write(payload);
  if (!ok) {
    const strm = typeof getUpStream === 'function' ? getUpStream() : null;
    if (strm && typeof strm.pause === 'function') {
      strm.pause();
      const onDrain = () => {
        if (strm && typeof strm.resume === 'function' && !strm.destroyed) strm.resume();
      };
      res.once('drain', onDrain);
      res.once('close', () => res.removeListener('drain', onDrain));
    }
  }
}

function callUpstream(target, method, headers, body, opts) {
  return new Promise((resolve, reject) => {
    const isHttps = target.protocol === 'https:';
    const transport = isHttps ? https : http;
    const reqOpts = {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      path: target.pathname + target.search,
      method,
      headers,
      agent: isHttps ? httpsAgent : httpAgent,
    };
    if (opts && opts.signal) reqOpts.signal = opts.signal;
    const up = transport.request(reqOpts, (rawUpRes) => {
      const dec = maybeDecompressStream(rawUpRes, rawUpRes.headers);
      if (opts && opts.stream) {
        resolve({ status: rawUpRes.statusCode || 502, headers: dec.headers, upRes: dec.stream, rawUpRes });
        return;
      }
      const chunks = [];
      dec.stream.on('data', (c) => chunks.push(c));
      dec.stream.on('end', () => resolve({
        status: rawUpRes.statusCode || 502,
        headers: dec.headers,
        body: Buffer.concat(chunks),
      }));
      dec.stream.on('error', reject);
    });
    up.setTimeout(REQ_TIMEOUT, () => up.destroy(new Error('upstream timeout')));
    up.on('error', reject);
    up.end(body && body.length ? body : undefined);
  });
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const reqId = nextReqId();
  const pathname = new URL(req.url, 'http://localhost').pathname;
  res.setHeader('X-Request-Id', reqId);
  bump('requests');

  if (shuttingDown) {
    res.setHeader('Connection', 'close');
    sendJSON(res, 503, { error: { message: 'server is shutting down, retry shortly', type: 'server_error' } });
    return;
  }
  activeRequests++;
  let activeReleased = false;
  const releaseActive = () => {
    if (activeReleased) return;
    activeReleased = true;
    activeRequests--;
  };
  res.on('close', releaseActive);
  res.on('finish', releaseActive);

  if (pathname === '/health' || pathname === '/stats') {
    // 这两个端点原本在鉴权之前返回，等于把上游地址和流量统计公开出去
    // （只绑 127.0.0.1 时是内网泄露，一旦 HOST 改 0.0.0.0 或经网关透传就对外）。
    const authorized = isAuthorized(req);
    if (pathname === '/stats' && !authorized) {
      sendJSON(res, 401, { error: { message: 'invalid proxy auth token', type: 'invalid_request_error' } });
      return;
    }
    const body = { ok: true, version: 2, auth_required: Boolean(AUTH_TOKEN) };
    if (authorized) {
      body.upstream = base.origin + basePath;
      body.upstream_key_configured = Boolean(UPSTREAM_KEY);
      body.options = { unclosed: UNCLOSED, tooltext: TOOLTEXT, flatten_tool_ids: FLATTEN_TOOL_IDS, retry_flatten: RETRY_FLATTEN, pre_flatten: PRE_FLATTEN, retry_max: RETRY_POLICY.maxRetries, retry_initial_ms: RETRY_POLICY.initialDelayMs, retry_max_ms: RETRY_POLICY.maxDelayMs, log_format: LOG_FORMAT, cb_enabled: CB_ENABLED, cb_threshold: CB_THRESHOLD, cb_reset_ms: CB_RESET_MS };
      const errRate = stats.chatRequests > 0 ? Number((stats.upstreamErrors / stats.chatRequests).toFixed(4)) : 0;
      body.stats = Object.assign({}, stats, {
        uptime_s: Math.floor((Date.now() - stats.started) / 1000),
        activeRequests,
        circuitState: circuit.state,
        upstreamErrorRate: errRate,
        ttft: ttftPercentiles(),
      });
    }
    sendJSON(res, 200, body);
    return;
  }

  if (!isAuthorized(req)) {
    sendJSON(res, 401, { error: { message: 'invalid proxy auth token', type: 'invalid_request_error' } });
    return;
  }

  let body;
  try { body = await readBody(req); } catch (err) {
    sendJSON(res, err.statusCode || 400, { error: { message: err.message, type: 'invalid_request_error' } });
    return;
  }

  const contentType = (req.headers['content-type'] || '').toLowerCase();
  let parsed = null;
  if ((isChatPath(pathname) || isResponsesPath(pathname)) && contentType.includes('application/json') && body.length) {
    try { parsed = JSON.parse(body.toString('utf8')); } catch (_) { parsed = null; }
  }

  let outBody = body;
  let allowedTools = new Set();
  const ctx = { allowedTools, unclosedPolicy: UNCLOSED, repeatGuard: REPEAT_GUARD, repeatMaxRepeat: REPEAT_MAX };

  if (parsed && (isChatPath(pathname) || isResponsesPath(pathname))) {
    bump('chatRequests');
    allowedTools = allowedToolsOf(parsed);
    ctx.allowedTools = allowedTools;
    if (!TOOLTEXT) allowedTools = new Set();

    // /v1/responses 的工具 schema 要扁平形态，嵌套的会被部分上游拒绝
    if (isResponsesPath(pathname) && Array.isArray(parsed.tools)) {
      const ft = flattenToolsForResponses(parsed.tools);
      if (ft.changed) {
        parsed.tools = ft.tools;
        bump('toolsFlattened', ft.changed);
        outBody = Buffer.from(JSON.stringify(parsed), 'utf8');
      }
    }

    // /v1/responses 的历史在 input 里，item 类型是 function_call / function_call_output
    if (PRE_FLATTEN && FLATTEN_TOOL_IDS && isResponsesPath(pathname) && Array.isArray(parsed.input)) {
      const rr = normalizeResponsesInput(parsed.input, {});
      if (rr.flattened || rr.outputsConverted) {
        parsed.input = rr.input;
        bump('historiesFlattened', rr.flattened);
        bump('toolMessagesConverted', rr.outputsConverted);
        outBody = Buffer.from(JSON.stringify(parsed), 'utf8');
      }
    }

    if (PRE_FLATTEN && FLATTEN_TOOL_IDS && Array.isArray(parsed.messages)) {
      const r = normalizeMessages(parsed.messages, {});
      if (process.env.DEBUG_HISTORY === '1') {
        const ids = [];
        for (const m of parsed.messages) {
          if (m && m.role === 'assistant' && Array.isArray(m.tool_calls)) {
            for (const tc of m.tool_calls) ids.push(String(tc && tc.id));
          }
        }
        const bad = ids.filter((x) => !/^call_\d{2}_[A-Za-z0-9_]{18,}$/.test(x));
        console.log('[debug] tool_ids=' + ids.length + ' non_strict=' + JSON.stringify(bad)
          + ' flattened=' + r.flattened + ' toolmsg=' + r.toolMessagesConverted);
      }
      if (r.flattened || r.toolMessagesConverted) {
        parsed.messages = r.messages;
        bump('historiesFlattened', r.flattened);
        bump('toolMessagesConverted', r.toolMessagesConverted);
        outBody = Buffer.from(JSON.stringify(parsed), 'utf8');
      }
    }
    if (parsed.stream) bump('streamRequests');
    tap('req', parsed);
  }

  if (!circuit.canPass()) {
    bump('upstreamErrors');
    logEvent('warn', 'circuit_open', { req_id: reqId, path: pathname, state: circuit.state });
    sendJSON(res, 503, { error: { message: 'upstream circuit breaker open, retry shortly', type: 'server_error', code: 'circuit_open' } });
    return;
  }

  const target = targetFor(req.url);
  const abortCtrl = new AbortController();
  let clientGone = false;
  let activeUpStream = null;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      abortCtrl.abort();
      if (activeUpStream && typeof activeUpStream.destroy === 'function') {
        try { activeUpStream.destroy(); } catch (_) {}
      }
    }
  });

  // 一律用"活流"方式打上游：
  //   2xx -> 拿到 status 后立刻开始转发，流式不会被缓冲破坏
  //   4xx -> body 很小，读完再决定要不要展平重试
  async function openUpstream(payload) {
    return callUpstream(target, req.method, upstreamHeaders(req), payload, { stream: true, signal: abortCtrl.signal });
  }

  function drainStream(upRes) {
    return new Promise((resolve) => {
      const chunks = [];
      upRes.on('data', (c) => chunks.push(c));
      upRes.on('end', () => resolve(Buffer.concat(chunks)));
      upRes.on('error', () => resolve(Buffer.concat(chunks)));
    });
  }

  // ---- 统一重试循环（对齐 DSH 内置 llm-retry）----
  // 覆盖：传输层错误、HTTP 408/409/429/5xx、x-should-retry、Retry-After，
  // 以及 4xx 里夹带的瞬时故障文案（本上游会把过载误报成 400）。
  async function waitUnlessClientGone(ms) {
    const limit = Date.now() + Math.max(0, ms);
    while (Date.now() < limit) {
      if (clientGone) return false;
      await sleep(Math.min(100, limit - Date.now()));
    }
    return !clientGone;
  }

  function retryDelayFor(attempt, retryAfterMs) {
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      // DSH normal 模式：服务端要求的等待超过上限就放弃重试
      if (retryAfterMs > RETRY_POLICY.maxDelayMs) return null;
      return retryAfterMs;
    }
    return localDelay(RETRY_POLICY, attempt);
  }

  let flattenedOnce = false;
  let up = null;
  let upErr = null;
  let retryCount = 0;

  for (;;) {
    if (clientGone) { up = null; upErr = new Error('client disconnected'); break; }

    let resUp;
    try {
      resUp = await openUpstream(outBody);
    } catch (err) {
      const cls = classifyTransportError(err);
      if (RETRY_POLICY.enabled && cls.code && retryCount < RETRY_POLICY.maxRetries) {
        retryCount++;
        const waitMs = localDelay(RETRY_POLICY, retryCount);
        bump('upstreamRetries');
        console.log(`[retry] ${pathname} 传输错误(${cls.code}: ${err.code || err.message}) -> 第 ${retryCount}/${RETRY_POLICY.maxRetries} 次重试（等待 ${Math.round(waitMs)}ms）`);
        if (!(await waitUnlessClientGone(waitMs))) { up = null; upErr = new Error('client disconnected'); break; }
        continue;
      }
      if (!clientGone) circuit.onFailure();
      upErr = err;
      break;
    }

    const st = resUp.status;
    if (st >= 200 && st < 300) {
      // 空响应重试（对齐 DSH EMPTY_RESPONSE）：只对非流式做，
      // 流式没法在不缓冲的前提下判断"全程无内容"。
      const ct = String((resUp.headers && resUp.headers['content-type']) || '').toLowerCase();
      const isStreamResp = ct.includes('text/event-stream');
      if (!isStreamResp && (isChatPath(pathname) || isResponsesPath(pathname))) {
        const buf = await drainStream(resUp.upRes);
        resUp.body = buf;
        if (RETRY_POLICY.enabled && isEmptyNonStreamBody(pathname, buf) && retryCount < RETRY_POLICY.maxRetries) {
          retryCount++;
          const waitMs = localDelay(RETRY_POLICY, retryCount);
          bump('upstreamRetries');
          console.log(`[retry] ${pathname} 空响应(EMPTY_RESPONSE) -> 第 ${retryCount}/${RETRY_POLICY.maxRetries} 次重试（等待 ${Math.round(waitMs)}ms）`);
          if (!(await waitUnlessClientGone(waitMs))) { up = null; upErr = new Error('client disconnected'); break; }
          continue;
        }
      }
      circuit.onSuccess();
      activeUpStream = resUp.upRes;
      up = resUp;
      break;
    }

    // 非 2xx：先把 body 读完（错误响应都很小），用于分类
    const buf = await drainStream(resUp.upRes);
    resUp.body = buf;
    const text = buf.toString('utf8');

    // 旧行为保留：上游 400 且历史里有非法 tool id → 强制展平重试一次（不占重试预算）
    // 但内容审核/参数本身错误的 400 展平没有意义，还会白打一次上游
    const flattenUseful = !/inappropriate content|content.?filter|reasoning_effort|model not found|does not exist/i.test(text);
    if (st === 400 && flattenUseful && RETRY_FLATTEN && FLATTEN_TOOL_IDS && parsed && Array.isArray(parsed.messages) && !flattenedOnce) {
      tap('upstream-400', text);
      const r = normalizeMessages(parsed.messages, { forceFlatten: true });
      if (r.flattened || r.toolMessagesConverted) {
        flattenedOnce = true;
        bump('retries');
        console.log(`[retry] ${pathname} upstream 400 -> 展平历史重试 1 次（flattened=${r.flattened} tool->user=${r.toolMessagesConverted}）`);
        parsed.messages = r.messages;
        outBody = Buffer.from(JSON.stringify(parsed), 'utf8');
        tap('retry', parsed);
        continue;
      }
    }

    const cls = classifyHttpFailure(st, resUp.headers, text, RETRY_POLICY);
    if (RETRY_POLICY.enabled && cls.code && retryCount < RETRY_POLICY.maxRetries) {
      const waitMs = retryDelayFor(retryCount + 1, cls.retryAfterMs);
      if (waitMs !== null) {
        retryCount++;
        bump('upstreamRetries');
        console.log(`[retry] ${pathname} upstream ${st}(${cls.code}) -> 第 ${retryCount}/${RETRY_POLICY.maxRetries} 次重试（等待 ${Math.round(waitMs)}ms）`);
        if (!(await waitUnlessClientGone(waitMs))) { up = null; upErr = new Error('client disconnected'); break; }
        continue;
      }
      console.log(`[retry] ${pathname} upstream ${st} 要求等待 ${Math.round(cls.retryAfterMs)}ms，超过上限 ${RETRY_POLICY.maxDelayMs}ms，放弃重试`);
    }

    // 不可重试，或重试次数用尽：把这次响应原样交给下游
    if (st >= 500 || st === 429 || st === 408) circuit.onFailure();
    activeUpStream = resUp.upRes;
    up = resUp;
    break;
  }

  if (!up) {
    if (upErr && String(upErr.message) === 'client disconnected') return;
    sendJSON(res, 502, { error: { message: 'upstream error: ' + (upErr ? upErr.message : 'unknown'), type: 'upstream_error' } });
    return;
  }

  const status = up.status;
  const upType = (up.headers['content-type'] || '').toLowerCase();
  const isSSE = upType.includes('text/event-stream') || (parsed && parsed.stream);
  // 上游被要求发 identity，但中间层仍可能塞压缩；压缩流喂给行解析器会直接产坏流。
  const contentEncoding = String(up.headers['content-encoding'] || '').toLowerCase();
  const compressed = Boolean(contentEncoding) && contentEncoding !== 'identity';

  // 阶段计时：上游响应头到达时刻；上游首个数据块时刻
  const tUpHeaders = Date.now() - started;
  let tFirstUp = null;
  try {
    up.upRes.once('data', () => { if (tFirstUp === null) tFirstUp = Date.now() - started; });
  } catch (_) { /* 无 socket 时忽略 */ }

  // ===== /v1/responses：事件级转换 =====
  if (isResponsesPath(pathname) && parsed && status >= 200 && status < 300 && !compressed) {
    // 非流式：整包改写 output 数组
    if (!upType.includes('text/event-stream')) {
      const bufBody = up.body || await drainStream(up.upRes);
      let obj = null;
      try { obj = JSON.parse(bufBody.toString('utf8')); } catch (_) { obj = null; }
      if (!obj) {
        res.writeHead(status, Object.assign(sanitizeRespHeaders(up.headers), { 'content-length': bufBody.length }));
        res.end(bufBody);
        return;
      }
      transformResponseObject(obj, ctx);
      tap('resp', obj);
      sendJSON(res, status, obj);
      console.log(`[timing] ${pathname} ${status} stream=0 up=${tUpHeaders}ms first=${tFirstUp === null ? -1 : tFirstUp}ms end=${Date.now() - started}ms bytes=${bufBody.length} buffered=1 xform=1`);
      return;
    }

    // 流式：逐事件转换
    const session = new ResponsesSession(ctx);
    const headers = sanitizeRespHeaders(up.headers);
    headers['cache-control'] = 'no-cache, no-transform';
    headers['x-accel-buffering'] = 'no';
    res.writeHead(status, headers);

    const dec = new StringDecoder('utf8');
    let rbuf = '';
    let rdone = false;
    let evName = null;
    let outBytes = 0;
    let firstOut = null;
    const meta = { id: null, model: '' };

    const rememberMeta = (ev) => {
      const r = ev && ev.response;
      if (r) {
        if (r.id) meta.id = r.id;
        if (r.model) meta.model = r.model;
      }
      if (ev && ev.id && typeof ev.id === 'string' && !ev.id.startsWith('resp')) meta.id = meta.id || ev.id;
    };

    const emit = (ev) => {
      if (!ev) return;
      const t = ev.type || evName;
      let chunk = '';
      if (t) chunk += 'event: ' + t + '\n';
      chunk += 'data: ' + JSON.stringify(ev) + '\n\n';
      if (firstOut === null) { firstOut = Date.now() - started; recordTTFT(firstOut); }
      const bufChunk = Buffer.from(chunk, 'utf8');
      outBytes += bufChunk.length;
      writeWithBackpressure(res, () => up.upRes, bufChunk);
    };

    let respGuarded = false;
    let respTerminal = false;
    const feed = (ev) => {
      if (ev && (ev.type === 'response.completed' || ev.type === 'response.failed' || ev.type === 'response.incomplete')) {
        respTerminal = true;
      }
      rememberMeta(ev);
      let list = [];
      try { list = session.handle(ev); } catch (err) {
        console.error('[think-filter] responses transform error', err.message);
        list = [ev];
      }
      for (const e of list) emit(e);
      if (!respGuarded && (session.tripped || outBytes > MAX_OUTPUT_BYTES)) {
        respGuarded = true;
        const reason = session.tripped ? session.guard.reason : `输出 ${outBytes} 字节超上限`;
        console.log(`[guard] ${pathname} 退化循环，主动收尾：${reason}`);
        bump('guardTripped');
        emit({
          type: 'response.failed',
          response: {
            id: meta.id || 'resp-think-filter',
            object: 'response',
            model: meta.model || '',
            status: 'failed',
            error: { code: 'degeneration', message: 'upstream repetition loop: ' + reason },
          },
        });
        try { up.upRes.destroy(); } catch (_) {}
        finishResp();
      }
    };

    const finishResp = () => {
      if (rdone) return;
      rdone = true;
      try { for (const e of session.finish()) emit(e); } catch (_) {}
      res.end();
      console.log(`[timing] ${pathname} ${status} stream=1 up=${tUpHeaders}ms first=${tFirstUp === null ? -1 : tFirstUp}ms firstOut=${firstOut === null ? -1 : firstOut}ms end=${Date.now() - started}ms bytes=${outBytes} resp=1`);
    };

    const handleRespLine = (line) => {
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.startsWith('event:')) { evName = line.slice(6).trim(); return; }
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let obj = null;
      try { obj = JSON.parse(payload); } catch (_) { return; }
      feed(obj);
    };

    up.upRes.on('data', (chunk) => {
      rbuf += dec.write(chunk);
      let start = 0;
      let idx;
      while (!rdone && (idx = rbuf.indexOf('\n', start)) >= 0) {
        const line = rbuf.slice(start, idx);
        start = idx + 1;
        handleRespLine(line);
      }
      if (start > 0) rbuf = rbuf.slice(start);
    });
    const finishRespPrematurely = (reason) => {
      if (rdone || respTerminal) return;
      respTerminal = true;
      bump('streamClosed');
      console.log(`[warn] ${pathname} 上游流提前结束（${reason}），补 response.failed`);
      emit({
        type: 'response.failed',
        response: {
          id: meta.id || 'resp-think-filter',
          object: 'response',
          model: meta.model || '',
          status: 'failed',
          error: { code: 'upstream_stream_error', message: String(reason || 'upstream stream ended prematurely') },
        },
      });
      finishResp();
    };

    up.upRes.on('end', () => {
      rbuf += dec.end();
      if (rbuf && !rdone) { handleRespLine(rbuf); rbuf = ''; }
      if (!rdone && !respTerminal) finishRespPrematurely('响应流结束但未收到 response.completed');
      else finishResp();
    });
    up.upRes.on('error', (err) => finishRespPrematurely('transport: ' + (err && err.message)));
    return;
  }

  // 非 chat / 非 2xx
  if (!isChatPath(pathname) || !parsed || status < 200 || status >= 300) {
    if (status < 200 || status >= 300) bump('upstreamErrors');
    // 4xx/5xx 透传时打日志（含 body 摘要），方便排查上游拒绝了什么
    if (status >= 400) {
      const errText = (up.body ? up.body.toString('utf8') : '').slice(0, 200).replace(/\s+/g, ' ');
      console.log(`[warn] ${pathname} 透传 upstream ${status}: ${errText || '(empty body)'}`);
    }
    const headers = sanitizeRespHeaders(up.headers);

    // 流式接口必须立刻转发：缓冲会把"逐字出字"变成"憋到最后一次性吐出"，
    // 下游看到的首字节时间 = 整个生成耗时（new-api 那边就会报一分钟）。
    if (status >= 200 && status < 300 && upType.includes('text/event-stream')) {
      headers['cache-control'] = 'no-cache, no-transform';
      headers['x-accel-buffering'] = 'no';
      res.writeHead(status, headers);
      let bytes = 0;
      up.upRes.on('data', (c) => { bytes += c.length; });
      up.upRes.pipe(res);
      up.upRes.on('end', () => {
        console.log(`[timing] ${pathname} ${status} stream=1 up=${tUpHeaders}ms first=${tFirstUp === null ? -1 : tFirstUp}ms end=${Date.now() - started}ms bytes=${bytes} buffered=0`);
      });
      up.upRes.on('error', () => { try { res.end(); } catch (_) {} });
      return;
    }

    const bufBody = up.body || await drainStream(up.upRes);
    res.writeHead(status, headers);
    res.end(bufBody);
    console.log(`[timing] ${pathname} ${status} stream=0 up=${tUpHeaders}ms first=${tFirstUp === null ? -1 : tFirstUp}ms end=${Date.now() - started}ms bytes=${bufBody.length} buffered=1`);
    return;
  }

  if (!isSSE) {
    const bufBody = up.body || await drainStream(up.upRes);
    let obj = null;
    try { obj = JSON.parse(bufBody.toString('utf8')); } catch (_) { obj = null; }
    if (!obj) {
      res.writeHead(status, Object.assign(sanitizeRespHeaders(up.headers), { 'content-length': bufBody.length }));
      res.end(bufBody);
      return;
    }
    const meta = transformResponseWithMeta(obj, ctx);
    if (meta.thinkingMoved) bump('thinkingMoved', meta.thinkingMoved);
    if (meta.callsRecovered) bump('toolCallsRecovered', meta.callsRecovered);
    tap('resp', obj);
    sendJSON(res, status, obj);
    logEvent('info', 'timing', { req_id: reqId, path: pathname, status, stream: 0, up_ms: tUpHeaders, first_up_ms: tFirstUp === null ? -1 : tFirstUp, end_ms: Date.now() - started, bytes: bufBody.length, xform: meta.changed ? 1 : 0 });
    return;
  }

  if (compressed) {
    // 压缩流：跳过转换，原样透传（保留 content-encoding，由下游自己解压）
    const headers = sanitizeRespHeaders(up.headers);
    res.writeHead(status, headers);
    up.upRes.pipe(res);
    console.log(`[warn] ${pathname} 上游返回 ${contentEncoding} 压缩流，已跳过转换直接透传`);
    return;
  }

  // ===== SSE =====
  const headers = sanitizeRespHeaders(up.headers);
  headers['cache-control'] = 'no-cache, no-transform';
  headers['x-accel-buffering'] = 'no';
  res.writeHead(status, headers);

  // 流内重试：上游偶尔只吐 reasoning 不吐正文（网关回 "The model returned
  // reasoning without an answer."）。DSH 收到这种"只有思考"的收尾就停在半截。
  // 只要还没向客户端发过任何正文/工具调用，就在代理内部重新打一次上游。

  let finalDone = false;          // 整个 SSE 响应已收尾（写过 [DONE]）
  let sseAttempts = 0;            // 用掉的重试次数
  let answerSent = false;         // 已经向客户端发出过正文或工具调用
  let currentUp = up;             // 当前这次上游流
  let guardTripped = false;
  const meta = { id: null, object: null, created: null, model: null };
  const rawTap = [];
  // 工具调用计数去重：流式里一个调用的 arguments 会被切成多个 delta，
  // 每个 delta 都带 tool_calls 数组，直接累加会把 1 个调用数成几十个。
  // 用 id 去重（上游首块带 id，合成调用也带 id）。
  const seenToolIds = new Set();

  // 埋点：首字节、输出字节数、内容被闸门压住的最长时间
  let tFirstClient = null;
  let outBytes = 0;
  let gateHoldStart = null;
  let gateHoldMax = 0;

  // 每次尝试独立的状态
  let decoder = null;
  let states = new Map();
  let buf = '';
  let attDone = false;            // 本次尝试已作废
  let sawFinish = false;

  const tripGuard = (reason) => {
    if (guardTripped) return false;
    guardTripped = true;
    console.log(`[guard] ${pathname} 退化循环，主动收尾：${reason}`);
    bump('guardTripped');
    return true;
  };

  function writeChunk(index, delta, finish) {
    const chunk = {
      id: meta.id || 'chatcmpl-think-filter',
      object: meta.object || 'chat.completion.chunk',
      created: meta.created || Math.floor(Date.now() / 1000),
      model: meta.model || '',
      choices: [{ index, delta, finish_reason: finish === undefined ? null : finish }],
    };
    const line = 'data: ' + JSON.stringify(chunk) + '\n\n';
    if (tFirstClient === null) { tFirstClient = Date.now() - started; recordTTFT(tFirstClient); }
    if (delta && ((typeof delta.content === 'string' && delta.content.trim().length > 0)
      || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0))) {
      answerSent = true;
    }
    const lineBuf = Buffer.from(line, 'utf8');
    outBytes += lineBuf.length;
    writeWithBackpressure(res, () => currentUp, lineBuf);
  }

  function writeErrorChunk(message, code) {
    res.write('data: ' + JSON.stringify({
      error: { message, type: 'upstream_error', code },
    }) + '\n\n');
  }

  function stateFor(index) {
    let st = states.get(index);
    if (!st) { st = new ChoiceState(index, ctx); states.set(index, st); }
    return st;
  }

  function handleObj(obj) {
    if (!obj) return;
    // 上游在流里塞错误对象（没有 choices）
    if (obj.error && !Array.isArray(obj.choices)) {
      const emsg = String((obj.error && obj.error.message) || '');
      // 只吐思考没吐正文：可重试，且还没发过正文
      const retryable = /reasoning without an answer|without an answer|empty response/i.test(emsg)
        || classifyMessage(emsg, RETRY_POLICY);
      if (retryable && !answerSent && sseAttempts < SSE_RETRY && !clientGone) {
        retryStream('上游错误: ' + emsg.slice(0, 80));
        return;
      }
      bump('streamClosed');
      console.log(`[warn] ${pathname} 上游流内返回错误: ${JSON.stringify(obj.error).slice(0, 200)}`);
      res.write('data: ' + JSON.stringify(obj) + '\n\n');
      sawFinish = true;
      finishUp();
      return;
    }
    if (obj.id) meta.id = obj.id;
    if (obj.object) meta.object = obj.object;
    if (obj.created) meta.created = obj.created;
    if (obj.model) meta.model = obj.model;

    if (LOG_DIR) rawTap.push(obj);   // 不开 LOG_DIR 时不要为每条流攒一份副本

    if (obj.usage) {
      res.write('data: ' + JSON.stringify({
        id: meta.id, object: 'chat.completion.chunk', created: meta.created,
        model: meta.model, choices: [], usage: obj.usage,
      }) + '\n\n');
    }

    if (!Array.isArray(obj.choices)) return;
    for (const choice of obj.choices) {
      if (!choice) continue;
      const index = typeof choice.index === 'number' ? choice.index : 0;
      const st = stateFor(index);

      if (choice.delta) {
        let deltas = [];
        try { deltas = st.feed(choice.delta); } catch (err) {
          console.error('[think-filter] feed error', err.message);
          if (typeof choice.delta.content === 'string') deltas = [{ content: choice.delta.content }];
          if (typeof choice.delta.reasoning_content === 'string') deltas.push({ reasoning_content: choice.delta.reasoning_content });
          if (Array.isArray(choice.delta.tool_calls)) deltas.push({ tool_calls: choice.delta.tool_calls });
        }
        for (const d of deltas) {
          writeChunk(index, d, null);
          if (Array.isArray(d.tool_calls)) {
            for (const tc of d.tool_calls) {
              if (tc && tc.id && !seenToolIds.has(tc.id)) {
                seenToolIds.add(tc.id);
                bump('toolCallsRecovered');
              }
            }
          }
        }
        // 退化循环 / 输出超限：给一个明确的 finish_reason 收尾，别让客户端等下去
        if (st.tripped && tripGuard(st.guard.reason)) {
          // 关键：如果斩断前已经发过 tool_calls，finish_reason 必须给 tool_calls，
          // 否则下游客户端不会执行已收到的工具调用（表现为"工具没调用正确"）。
          const fr = st.emittedToolCall ? 'tool_calls' : 'length';
          writeChunk(index, {}, fr);
          try { currentUp.destroy(); } catch (_) {}
          finishUp();
          return;
        }
        if (outBytes > MAX_OUTPUT_BYTES && tripGuard(`输出 ${outBytes} 字节超上限 ${MAX_OUTPUT_BYTES}`)) {
          const fr = st.emittedToolCall ? 'tool_calls' : 'length';
          writeChunk(index, {}, fr);
          try { currentUp.destroy(); } catch (_) {}
          finishUp();
          return;
        }
        // 闸门仍握着内容 => 下游此刻收不到字
        const held = st.gate && st.gate.pending ? st.gate.pending.length : 0;
        if (held > 0) {
          if (gateHoldStart === null) gateHoldStart = Date.now();
        } else if (gateHoldStart !== null) {
          gateHoldMax = Math.max(gateHoldMax, Date.now() - gateHoldStart);
          gateHoldStart = null;
        }
      }

      if (choice.finish_reason) {
        let tail = [];
        try { tail = st.end(); } catch (_) { tail = []; }
        for (const d of tail) {
          writeChunk(index, d, null);
          if (Array.isArray(d.tool_calls)) {
            for (const tc of d.tool_calls) {
              if (tc && tc.id && !seenToolIds.has(tc.id)) {
                seenToolIds.add(tc.id);
                bump('toolCallsRecovered');
              }
            }
          }
        }
        const fr = choice.finish_reason;
        // stop 了但只有思考没有正文 => 同样按上游失败处理，重试
        if (!answerSent && fr === 'stop' && sseAttempts < SSE_RETRY && !clientGone) {
          retryStream('finish_reason=stop 但只有思考没有正文');
          return;
        }
        sawFinish = true;
        let outFr = fr;
        if (outFr === 'stop' && st.emittedToolCall) outFr = 'tool_calls';
        writeChunk(index, {}, outFr);
      }
    }
  }

  function finishUp() {
    if (finalDone) return;
    finalDone = true;
    attDone = true;
    // 兜底：把每个 choice 的残留冲出去
    for (const [index, st] of states.entries()) {
      let tail = [];
      try { tail = st.end(); } catch (_) { tail = []; }
      for (const d of tail) {
        writeChunk(index, d, null);
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            if (tc && tc.id && !seenToolIds.has(tc.id)) {
              seenToolIds.add(tc.id);
              bump('toolCallsRecovered');
            }
          }
        }
      }
    }
    res.write('data: [DONE]\n\n');
    res.end();
    tap('sse', rawTap);
    if (gateHoldStart !== null) {
      gateHoldMax = Math.max(gateHoldMax, Date.now() - gateHoldStart);
      gateHoldStart = null;
    }
    logEvent('info', 'timing', { req_id: reqId, path: pathname, status, stream: 1, up_ms: tUpHeaders, first_up_ms: tFirstUp === null ? -1 : tFirstUp, ttft_ms: tFirstClient === null ? -1 : tFirstClient, end_ms: Date.now() - started, bytes: outBytes, gate_hold_ms: gateHoldMax, sse_retries: sseAttempts });
  }

  function handleLine(line) {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line.startsWith('data:')) {
      if (line.trim() === '') return;
      res.write(line + '\n');
      return;
    }
    const payload = line.slice(5).trimStart();
    if (payload === '[DONE]') { finishUp(); return; }
    let obj = null;
    try { obj = JSON.parse(payload); } catch (_) {
      res.write(line + '\n');
      return;
    }
    handleObj(obj);
  }

  // 内部重试：当前这次流作废，重新请求上游；只在还没发过正文时调用
  async function retryStream(reason) {
    if (finalDone) return;
    attDone = true;
    try { currentUp.destroy(); } catch (_) {}
    while (sseAttempts < SSE_RETRY) {
      if (finalDone) return;
      if (clientGone) { finishUp(); return; }
      sseAttempts++;
      bump('upstreamRetries');
      const waitMs = localDelay(RETRY_POLICY, sseAttempts);
      console.log(`[retry] ${pathname} 流内失败(${reason}) -> 第 ${sseAttempts}/${SSE_RETRY} 次重试（等待 ${Math.round(waitMs)}ms）`);
      await sleep(waitMs);
      if (finalDone) return;
      if (clientGone) { finishUp(); return; }
      let fresh;
      try {
        fresh = await openUpstream(outBody);
      } catch (err) {
        console.log(`[retry] ${pathname} 重试请求失败: ${err.message}`);
        continue;
      }
      if (fresh.status >= 200 && fresh.status < 300) {
        startAttempt(fresh);
        return;
      }
      let text = '';
      try { text = (await drainStream(fresh.upRes)).toString('utf8'); } catch (_) {}
      console.log(`[retry] ${pathname} 重试收到 upstream ${fresh.status}: ${text.slice(0, 120)}`);
    }
    bump('streamClosed');
    console.log(`[warn] ${pathname} 流内失败(${reason})，重试 ${SSE_RETRY} 次仍未恢复，通知下游`);
    writeErrorChunk('upstream returned no answer after retries: ' + reason, 'STREAM_CLOSED');
    finishUp();
  }

  function startAttempt(upObj) {
    const stream = upObj.upRes;
    currentUp = stream;
    activeUpStream = stream;
    decoder = new StringDecoder('utf8');
    states = new Map();
    buf = '';
    attDone = false;
    sawFinish = false;

    stream.on('data', (chunk) => {
      if (attDone || finalDone) return;
      buf += decoder.write(chunk);
      let start = 0;
      let idx;
      while (!attDone && !finalDone && (idx = buf.indexOf('\n', start)) >= 0) {
        const line = buf.slice(start, idx);
        start = idx + 1;
        handleLine(line);
      }
      if (start > 0) buf = buf.slice(start);
    });
    stream.on('end', () => {
      if (attDone || finalDone) return;
      buf += decoder.end();
      if (buf) { handleLine(buf); buf = ''; }
      if (attDone || finalDone) return;
      if (sawFinish) { finishUp(); return; }
      // 没收到 finish_reason 就断了
      if (!answerSent && sseAttempts < SSE_RETRY && !clientGone) {
        retryStream('上游流提前结束且没有正文');
        return;
      }
      if (!sawFinish && tFirstClient !== null) {
        // 半截流：已经吐了内容但上游没有给 finish_reason 就断了
        bump('streamClosed');
        console.log(`[warn] ${pathname} 上游流提前结束（未收到 finish_reason），通知下游`);
        writeErrorChunk('upstream stream ended prematurely', 'STREAM_CLOSED');
      }
      finishUp();
    });
    stream.on('error', (err) => {
      if (attDone || finalDone) return;
      if (!answerSent && sseAttempts < SSE_RETRY && !clientGone) {
        retryStream('传输错误: ' + (err && err.message));
        return;
      }
      if (!sawFinish && tFirstClient !== null) {
        bump('streamClosed');
        console.log(`[warn] ${pathname} 上游流传输错误（${err && err.message}），通知下游`);
        writeErrorChunk('upstream stream error: ' + (err && err.message), 'STREAM_CLOSED');
      }
      finishUp();
    });
  }

  startAttempt(up);

});

// 端口可能被上一个实例短暂占用（热切换时），重试几次而不是直接崩掉
let bindAttempts = 0;
function startListen() {
  server.listen(PORT, HOST, () => {
    console.log(`[think-filter] v2 listening on http://${HOST}:${PORT}`);
    console.log(`[think-filter] upstream ${base.origin}${basePath} auth=${Boolean(AUTH_TOKEN)} key=${Boolean(UPSTREAM_KEY)}`);
    console.log(`[think-filter] unclosed=${UNCLOSED} tooltext=${TOOLTEXT} flatten=${FLATTEN_TOOL_IDS} flatten_retry=${RETRY_FLATTEN} pre_flatten=${PRE_FLATTEN} retry_max=${RETRY_POLICY.maxRetries} retry_initial=${RETRY_POLICY.initialDelayMs}ms retry_max_delay=${RETRY_POLICY.maxDelayMs}ms`);
  });
}
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE' && bindAttempts < 8) {
    bindAttempts++;
    console.log(`[think-filter] 端口 ${PORT} 仍被占用，${300 * bindAttempts}ms 后重试（${bindAttempts}/8）`);
    setTimeout(startListen, 300 * bindAttempts);
    return;
  }
  console.error('[think-filter] listen failed:', err && err.message);
  process.exit(1);
});
startListen();

// ===== 优雅关闭 =====
// systemd stop/restart 发 SIGTERM：停止收新连接，等在途请求自然结束（含正在生成的 SSE 流），
// 超时（SHUTDOWN_TIMEOUT_MS，默认 60s，小于 systemd 默认 90s）才强制退出。
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[think-filter] ${signal}: 停止接收新请求，等待 ${activeRequests} 个在途请求结束...`);
  try { server.close(); } catch (_) {}
  try { httpAgent.destroy(); } catch (_) {}
  try { httpsAgent.destroy(); } catch (_) {}
  if (typeof server.closeIdleConnections === 'function') {
    try { server.closeIdleConnections(); } catch (_) {}
  }
  const timeoutMs = SHUTDOWN_TIMEOUT_MS;
  const timer = setTimeout(() => {
    console.log(`[think-filter] 等待 ${timeoutMs}ms 超时，仍有 ${activeRequests} 个请求未结束，强制退出`);
    process.exit(0);
  }, Math.max(1000, timeoutMs));
  timer.unref();
  const check = setInterval(() => {
    if (activeRequests <= 0) {
      clearInterval(check);
      clearTimeout(timer);
      console.log('[think-filter] 在途请求已全部结束，退出');
      process.exit(0);
    }
  }, 200);
  check.unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
