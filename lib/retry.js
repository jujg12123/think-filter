'use strict';

/*
 * retry.js — 上游请求重试策略
 * @author jujg12123
 *
 * 对齐 DSH 内置的 llm-retry + pi-ai provider-retry：
 *   - 指数退避 + 抖动：首重 500ms、上限 10s、抖动 ±10%、最多 5 次
 *   - 可重试：EMPTY_RESPONSE / RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT
 *   - HTTP 408 / 409 / 429 / >=500，或 x-should-retry: true
 *   - 传输错误：ECONNRESET / ECONNREFUSED / ETIMEDOUT / EPIPE / ...
 *   - 尊重 Retry-After / Retry-After-Ms（要求等待超过上限则不重试）
 *   - 配额/计费类错误不重试
 */

const NON_RETRYABLE_PATTERNS = [
  'GoUsageLimitError',
  'FreeUsageLimitError',
  'Monthly usage limit reached',
  'available balance',
  'insufficient_quota',
  'out of budget',
  'quota exceeded',
  'billing',
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_workplace_individual_usage_limit_exceeded',
  '"code"\\s*:\\s*"?1308(?![0-9])',
].map((p) => new RegExp(p, 'i'));

const RETRYABLE_PATTERNS = [
  'overloaded',
  'server_busy',
  'servers are currently busy',
  'currently experiencing high demand',
  'model is at capacity',
  'rate.?limit',
  'too many requests',
  'service.?(?:is.?)?(?:temporarily.?)?unavailable',
  'server.?error',
  'internal.?error',
  'provider.?returned.?(?:an.?)?error',
  'exceeded request buffer limit while retrying upstream',
  'unable to forward upstream',
  'upstream.?request.?failed',
  'upstream_stream_read_error',
  'stream was interrupted',
  'http/?2 stream failed',
  'network.?error',
  'connection.?error',
  'connection.?refused',
  'connection.?lost',
  'connection.?closed',
  'other side closed',
  'fetch failed',
  'request to \\S+ failed, reason:',
  'getaddrinfo',
  'connection reset by peer',
  'ENOTFOUND',
  'EAI_AGAIN',
  'upstream.?connect',
  'reset before headers',
  'socket hang up',
  'socket connection was closed',
  'timed? out',
  'timeout',
  'terminated',
  'ended without',
  'stream ended before message_stop',
  'stream ended before a terminal response event',
  'stream disconnected before completion',
  'pending stream has been canceled',
  'try your request again',
  'please retry your request',
  'ResourceExhausted',
  'reasoning without an answer',
  'ended before completion',
  // 当前上游会把过载/抖动误报成 400，文案固定是 this；实测同一请求随机出现
  'could not be processed',
].map((p) => new RegExp(p, 'i'));

// 状态码（独立词边界，避免命中请求 id / 字节数里的数字，同 DSH）
const STATUS_PATTERN = /(?<![a-z0-9])(?:429|500|502|503|504|520|524)(?![a-z0-9])/i;
const CODE_PATTERN = /(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?![a-z0-9_])/;

const DEFAULT_POLICY = Object.freeze({
  enabled: true,
  maxRetries: 5,
  initialDelayMs: 500,
  maxDelayMs: 10000,
  jitterRatio: 0.1,
});

function makePolicy(overrides) {
  const o = overrides || {};
  const n = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    enabled: o.enabled !== false,
    maxRetries: Math.max(0, Math.min(20, Math.trunc(n(o.maxRetries, DEFAULT_POLICY.maxRetries)))),
    initialDelayMs: Math.max(1, n(o.initialDelayMs, DEFAULT_POLICY.initialDelayMs)),
    maxDelayMs: Math.max(1, n(o.maxDelayMs, DEFAULT_POLICY.maxDelayMs)),
    jitterRatio: Math.max(0, Math.min(1, n(o.jitterRatio, DEFAULT_POLICY.jitterRatio))),
    extraPatterns: (Array.isArray(o.extraRetryPatterns) ? o.extraRetryPatterns : [])
      .filter(Boolean).map((p) => new RegExp(p, 'i')),
  };
}

function matchesAny(text, list, extra) {
  return list.some((re) => re.test(text)) || (extra || []).some((re) => re.test(text));
}

/** 从消息文案判断错误类别 */
function classifyMessage(text, policy) {
  if (!text) return null;
  if (matchesAny(text, NON_RETRYABLE_PATTERNS)) return null;
  if (/rate.?limit|too many requests/i.test(text)) return 'RATE_LIMIT';
  if (/timed? out|timeout/i.test(text)) return 'TIMEOUT';
  if (CODE_PATTERN.test(text)) return 'TRANSPORT';
  if (STATUS_PATTERN.test(text)) return 'SERVER';
  if (matchesAny(text, RETRYABLE_PATTERNS, policy && policy.extraPatterns)) return 'SERVER';
  return null;
}

/** 解析 Retry-After / Retry-After-Ms 头，返回毫秒或 undefined */
function parseRetryAfterMs(headers) {
  if (!headers) return undefined;
  const h = headers;
  const msRaw = h['retry-after-ms'];
  if (msRaw !== undefined) {
    const v = parseFloat(msRaw);
    if (Number.isFinite(v) && v > 0) return v;
  }
  const ra = h['retry-after'];
  if (ra !== undefined) {
    const sec = parseFloat(ra);
    if (!Number.isNaN(sec)) {
      const v = sec * 1000;
      if (Number.isFinite(v) && v > 0) return v;
    }
    const date = Date.parse(String(ra));
    if (Number.isFinite(date)) {
      const v = date - Date.now();
      if (v > 0) return v;
    }
  }
  return undefined;
}

/**
 * 判断一次 HTTP 失败响应是否可重试。
 * @returns {{code: string|null, retryAfterMs?: number}}
 */
function classifyHttpFailure(status, headers, bodyText, policy) {
  const h = headers || {};
  const should = h['x-should-retry'];
  if (should === 'false') return { code: null };

  if (bodyText && matchesAny(bodyText, NON_RETRYABLE_PATTERNS)) return { code: null };

  const retryAfterMs = parseRetryAfterMs(h);
  let code = null;
  if (should === 'true') code = 'SERVER';
  else if (status === 429) code = 'RATE_LIMIT';
  else if (status === 408) code = 'TIMEOUT';
  else if (status === 409) code = 'SERVER';
  else if (status >= 500) code = 'SERVER';
  else if (status >= 400 && bodyText) {
    // 4xx 里夹带的瞬时故障文案（如本上游的 could not be processed）
    code = classifyMessage(bodyText, policy);
  }
  if (!code) return { code: null };
  return { code, retryAfterMs };
}

/** 判断传输层错误是否可重试 */
function classifyTransportError(err) {
  if (!err) return { code: null };
  const c = String(err.code || '');
  const msg = String(err.message || err);
  if (c === 'ABORTED' || c === 'ERR_ABORTED') return { code: null };
  if (c === 'EMPTY_RESPONSE') return { code: 'EMPTY_RESPONSE' };
  if (c === 'ETIMEDOUT') return { code: 'TIMEOUT' };
  if (['ECONNRESET', 'ECONNABORTED', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'].includes(c)) {
    return { code: 'TRANSPORT' };
  }
  if (/timed? out|timeout/i.test(msg)) return { code: 'TIMEOUT' };
  if (CODE_PATTERN.test(msg)) return { code: 'TRANSPORT' };
  if (matchesAny(msg, RETRYABLE_PATTERNS)) return { code: 'TRANSPORT' };
  if (c === 'UND_ERR_CONNECT_TIMEOUT' || c === 'UND_ERR_SOCKET' || c === 'UND_ERR_CLOSED') return { code: 'TRANSPORT' };
  return { code: null };
}

/** 指数退避 + 抖动（同 DSH localDelay） */
function localDelay(policy, retry, random) {
  const rand = typeof random === 'function' ? random : Math.random;
  const exponent = Math.min(Math.max(0, retry - 1), 1024);
  const exponential = Math.min(policy.initialDelayMs * 2 ** exponent, policy.maxDelayMs);
  const jitter = 1 - policy.jitterRatio + 2 * policy.jitterRatio * rand();
  return Math.min(exponential * jitter, policy.maxDelayMs);
}

/**
 * 判断非流式 2xx 响应是否为空（对齐 DSH 的 EMPTY_RESPONSE：stop 且没有任何内容）。
 * 只有你能确定是"空回复"时才返回 true，避免误重试正常响应。
 */
function isEmptyNonStreamBody(pathname, buf) {
  if (!buf || buf.length === 0) return true;
  let obj;
  try { obj = JSON.parse(buf.toString('utf8')); } catch (_) { return false; }
  if (!obj || typeof obj !== 'object') return false;
  if (/\/responses\/?$/.test(pathname)) {
    if (!Array.isArray(obj.output)) return false;
    if (obj.output.length === 0) return obj.status === 'completed' || obj.status === undefined;
    const hasContent = obj.output.some((it) => {
      if (!it) return false;
      if (it.type === 'function_call') return true;
      if (it.type === 'message' && Array.isArray(it.content)) {
        return it.content.some((c) => c && (c.text || '').trim().length > 0);
      }
      if ((it.type === 'reasoning' || it.type === 'reasoning_summary') && Array.isArray(it.content)) {
        return it.content.some((c) => c && (c.text || '').trim().length > 0);
      }
      return false;
    });
    return !hasContent;
  }
  if (!Array.isArray(obj.choices)) return false;
  if (obj.choices.length === 0) return true;
  const ch = obj.choices[0] || {};
  const msg = ch.message || {};
  const hasText = (typeof msg.content === 'string' && msg.content.trim().length > 0)
    || (Array.isArray(msg.content) && msg.content.length > 0);
  const hasTools = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
  // 只有 reasoning 没有正文也算空响应（上游会报 "reasoning without an answer"），
  // 交给上层重试；finish_reason 是 length 的（截断）不重试。
  const finished = ch.finish_reason === 'stop' || ch.finish_reason === null || ch.finish_reason === undefined;
  return finished && !hasText && !hasTools;
}

module.exports = {
  DEFAULT_POLICY,
  makePolicy,
  classifyHttpFailure,
  classifyTransportError,
  classifyMessage,
  localDelay,
  parseRetryAfterMs,
  isEmptyNonStreamBody,
  NON_RETRYABLE_PATTERNS,
  RETRYABLE_PATTERNS,
};
