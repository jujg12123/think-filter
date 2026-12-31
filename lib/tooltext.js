'use strict';

/*
 * tooltext.js — 模型把工具调用"写成了正文"，这里把它还原成结构化的 tool_calls。
 * @author jujg12123
 *
 * 真实见到过的形态（probe/fixtures.json）：
 *   1. ```json {"name":"bash","arguments":{"command":"ls"}} ```
 *   2. ```json {"tool":"bash","parameters":{"command":"ls"}} ```      ← tool/parameters
 *   3. ```text <tool_call>{"name":"bash",...}</tool_call> ```
 *   4. <antml:invoke name="bash"><antml:parameter name="command">ls</antml:parameter></antml:invoke>
 *   5. to=functions.bash \n {"command":"ls"}
 *   6. 裸 JSON 对象
 *
 * 安全阀：函数名必须在本次请求声明的 tools 里，否则原样放行，绝不误吃正常代码块。
 */

const MAX_GATE = 16 * 1024;        // 显式工具标记（<tool_call>/DSML/invoke）最大 hold 字节数
const MAX_GATE_FENCE = 2 * 1024;   // 普通代码围栏最大 hold 字节数（降低 TTFT 顿挫）
const HOLD_FENCE_LANGS = new Set(['', 'json', 'jsonc', 'xml', 'text', 'txt', 'tool', 'tool_call', 'function', 'dsml']);

function gateLimitFor(pending) {
  const t = String(pending || '').trimStart();
  if (t.startsWith('```')) return MAX_GATE_FENCE;
  return MAX_GATE;
}
const MAX_REGEX_SCAN = 256 * 1024; // 防止超长未闭合输入导致 [\s\S]*? 回溯/二次扫描退化

function parseMaybeJSON(s) {
  const t = String(s || '').trim();
  if (!t) return null;
  if (t[0] !== '{' && t[0] !== '[') return null;
  try { return JSON.parse(t); } catch (_) { return null; }
}

function normalizeArgs(a) {
  if (a == null) return '{}';
  if (typeof a === 'string') {
    const tryParse = parseMaybeJSON(a);
    return tryParse ? JSON.stringify(tryParse) : a;
  }
  if (typeof a === 'object') return JSON.stringify(a);
  return '{}';
}

/**
 * 从任意对象里抽出 {name, arguments}
 * 支持 {name,arguments} / {name,parameters} / {tool,parameters} / {function:{name,arguments}}
 */
function normalizeCallObject(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  let name = obj.name || obj.tool || obj.tool_name || obj.function_name;
  let args = obj.arguments != null ? obj.arguments
    : obj.parameters != null ? obj.parameters
      : obj.args != null ? obj.args
        : obj.input != null ? obj.input
          : null;
  if (!name && obj.function && typeof obj.function === 'object') {
    name = obj.function.name;
    args = obj.function.arguments != null ? obj.function.arguments : obj.function.parameters;
  }
  if (!name || typeof name !== 'string') return null;
  if (allowed && allowed.size && !allowed.has(name)) return null;

  // 形态：{"tool":"bash","command":"ls"} —— 工具名与参数平铺在同一层。
  // 安全：只有出现"实参形态"键才收集；version/description/output/result
  // 这类元数据键不能当参数（否则 {"name":"bash","version":"1.2"} 会被误当调用）。
  if (args == null) {
    const reserved = new Set(['name', 'tool', 'tool_name', 'function_name', 'function', 'type', 'id']);
    const ARG_KEYS = /^(?:command|path|query|url|args|arguments|parameters|input|data|message|prompt|text|content|file|dir|pattern|count|num|code|body|headers|params|options|config)$/i;
    const flat = {};
    let n = 0;
    for (const k of Object.keys(obj)) {
      if (reserved.has(k)) continue;
      if (!ARG_KEYS.test(k)) continue;
      flat[k] = obj[k];
      n++;
    }
    if (n > 0) return { name, arguments: JSON.stringify(flat) };
    return null;
  }

  return { name, arguments: normalizeArgs(args) };
}

/**
 * 解包"嵌套 arguments"（上游模型实测症状）：
 *   {"arguments":{"description":"...","command":"..."}}              -> 内层
 *   {"arguments":{"file_path":"...","description":"...","command":"..."},"description":"元数据"} -> 内层
 *   {"arguments":"{\"command\":\"...\"}"}                          -> 内层
 * DSH 按工具 schema 校验顶层字段，嵌套会让它报 missing required property。
 */
const ARG_META_KEYS = new Set(['version', 'output', 'result', 'type', 'id', 'status', 'error', 'note', 'comment']);

function looksLikeArgs(obj) {
  return Object.keys(obj).some((k) => !ARG_META_KEYS.has(k));
}

function unwrapNestedArgs(raw, depth) {
  const d = depth || 0;
  if (d > 3) return raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return raw;
    let obj = null;
    try { obj = JSON.parse(raw); } catch (_) { return raw; }
    const u = unwrapNestedArgs(obj, d + 1);
    return typeof u === 'string' ? raw : JSON.stringify(u);
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (typeof raw.arguments === 'string') {
      try {
        const inner = JSON.parse(raw.arguments);
        if (inner && typeof inner === 'object' && !Array.isArray(inner) && looksLikeArgs(inner)) {
          return unwrapNestedArgs(inner, d + 1);
        }
      } catch (_) { /* 非 JSON 串，保持外层 */ }
    }
    if (raw.arguments && typeof raw.arguments === 'object' && !Array.isArray(raw.arguments) && looksLikeArgs(raw.arguments)) {
      return unwrapNestedArgs(raw.arguments, d + 1);
    }
  }
  return raw;
}

/** 这段文字是否"明显是在写一次工具调用"（用于兜底：宁可搬进 reasoning，也不留在正文） */
/**
 * 非流式：把 content 里所有工具调用文字挖出来
 * @returns {{text:string, calls:Array<{name,arguments}>}}
 */
function extractAll(text, allowed) {
  if (!text || !allowed || allowed.size === 0) return { text: normalizeFullWidth(String(text || '')), calls: [] };
  let out = normalizeFullWidth(text);
  const calls = [];
  const skipHeavyRegex = out.length > MAX_REGEX_SCAN;

  // 1) 围栏块（超过 MAX_REGEX_SCAN 时跳过贪婪/懒惰全文正则以防 O(n^2)）
  if (!skipHeavyRegex) {
  out = out.replace(/```[a-zA-Z0-9_-]*[ \t]*\r?\n[\s\S]*?```/g, (seg) => {
    const call = parseFenceSegment(seg, allowed);
    if (call) { calls.push(call); return ''; }
    // 围栏里包着 <tool_call> / invoke 的情况，即使没有闭合的 ``` 也试一次
    const call2 = parseSegmentBody(seg.replace(/^\s*```[a-zA-Z0-9_-]*[ \t]*\r?\n?/, '').replace(/```\s*$/, ''), allowed);
    if (call2) { calls.push(call2); return ''; }
    return seg;
  });

  // 1.5) DSML 块（含外层 <|DSML|calls> 包裹）
  out = out.replace(/<\|\s*DSML\s*\|\s*calls\s*>([\s\S]*?)<\/\|\s*DSML\s*\|\s*calls\s*>/gi, (seg, inner) => {
    let hit = false;
    for (const blk of matchDsmlBlocks(inner)) {
      const call = parseDsmlInvoke(blk, allowed);
      if (call) { calls.push(call); hit = true; }
    }
    return hit ? '' : seg;
  });
  out = out.replace(/<\|\s*DSML\s*\|\s*(?:invoke|调用)[\s\S]*?<\/\|\s*DSML\s*\|\s*(?:invoke|调用)>/gi, (seg) => {
    const call = parseDsmlInvoke(seg, allowed);
    if (call) { calls.push(call); return ''; }
    return seg;
  });

  // 2) 裸标签块
  out = out.replace(/<tool_call\b[\s\S]*?<\/tool_call>/gi, (seg) => {
    const call = parseSegmentBody(seg, allowed);
    if (call) { calls.push(call); return ''; }
    return seg;
  });
  out = out.replace(/<([A-Za-z0-9:_.-]{0,32})invoke\b[^>]{0,256}>[\s\S]{0,65536}?<\/\1invoke>/gi, (seg) => {
    const call = parseInvokeXml(seg, allowed);
    if (call) { calls.push(call); return ''; }
    return seg;
  });

  // 2.5) function_call XML 块
  out = out.replace(/<\s*function_call\b[\s\S]*?<\s*\/\s*function_call\s*>/gi, (seg) => {
    const call = parseFunctionCallXml(seg, allowed);
    if (call) { calls.push(call); return ''; }
    return seg;
  });

  // 3) to=functions.NAME + JSON（散落在正文里）
  out = out.replace(/to=functions\.([A-Za-z0-9_.-]+)\s*\n?\s*(\{[\s\S]*?\})(?=\s*(?:\n|$))/gi, (seg, name, js) => {
    if (allowed.size && !allowed.has(name)) return seg;
    const obj = parseMaybeJSON(js);
    if (!obj) return seg;
    calls.push({ name, arguments: normalizeArgs(obj) });
    return '';
  });
  } // end !skipHeavyRegex

  // 数组 / 裸 JSON 调用：单次线性扫描所有顶层配平段，O(n)。
  // 数组规则：每个元素都是合法调用才整体还原；混合数组原样保留。
  // 裸 JSON 规则：
  //   - 前一个非空白字符是 , [ { 或 JSON 冒号（冒号前是引号）→ 是嵌套，跳过；
  //   - 只有顶层就是调用（name 在白名单）才还原，否则整段保留。
  {
    const { segs } = scanBalancedSegments(out);
    if (segs.length === 0) {
      // 无配平段
    } else {
      const removed = [];
      for (const seg of segs) {
        const piece = out.slice(seg.start, seg.end);
        if (seg.kind === '[') {
          // 数组：全部元素是调用才还原。先快速预检：JSON 键必须有引号，
          // 避免对 {占位}、[1,2,3] 这类无引号段反复 JSON.parse 抛错（V8 异常极慢）。
          if (!/"[A-Za-z_][A-Za-z0-9_]*"\s*:/.test(piece)) continue;
          let arr;
          try { arr = JSON.parse(piece); } catch (_) { continue; }
          if (!Array.isArray(arr) || arr.length === 0) continue;
          const got = [];
          let allCalls = true;
          for (const item of arr) {
            const call = normalizeCallObject(item, allowed);
            if (call) got.push(call);
            else { allCalls = false; break; }
          }
          if (!allCalls || got.length === 0) continue;
          for (const c of got) calls.push(c);
          removed.push(seg);
        } else {
          // 对象：顶层即调用才还原
          const pc = prevNonSpace(out, seg.start);
          if (pc === ',' || pc === '[' || pc === '{') continue;
          // JSON 冒号判定：{ 的前一个非空白是冒号、且冒号前是引号（键值分隔）→ 嵌套，跳过
          if (pc === ':') {
            let k = seg.start - 2;
            while (k >= 0 && /\s/.test(out[k])) k--;
            if (k >= 0 && out[k] === '"') continue;
          }
          // 预检：JSON 键必须有引号（同数组，防异常风暴）
          if (!/"[A-Za-z_][A-Za-z0-9_]*"\s*:/.test(piece)) continue;
          const obj = parseMaybeJSON(piece);
          if (!obj) continue;
          const call = normalizeCallObject(obj, allowed);
          if (!call) continue;
          calls.push(call);
          removed.push(seg);
        }
      }
      if (removed.length) {
        // 从后往前删，保持 out 的其余部分不变
        removed.sort((a, b) => a.start - b.start);
        let result = '';
        let cursor = 0;
        for (const r of removed) {
          result += out.slice(cursor, r.start);
          cursor = r.end;
        }
        result += out.slice(cursor);
        out = result;
      }
    }
  }

  let moved = '';
  if (calls.length) {
    out = out.replace(/\n{3,}/g, '\n\n').replace(/^[\s\n]+/, '').replace(/[\s\n]+$/, '');

    // 调用块被挖走后，上游的引导语会悬空（"按 JSON 形式描述如下：" + 空），
    // 以及被 max_tokens 截断留下未闭合围栏。反复清理直到稳定。
    let guard = 0;
    let prevClean = null;
    while (prevClean !== out && guard < 8) {
      guard++;
      prevClean = out;
      // 1) 悬空的未闭合围栏（调用本体已被挖走，只剩开头）
      out = out.replace(/(^|\n)[ \t]*```[a-zA-Z0-9_-]*[ \t]*(?=\n|$)/g, '$1');
      // 2) 以引导语冒号结尾、且**后随空行或结尾**的引导语行删除。
      //    必须要求后随空行/结尾：否则会误删远处正常引导语（"开头段落如下：\n这是正文" 不该删）。
      {
        const ls = out.split('\n');
        for (let li = ls.length - 1; li >= 0; li--) {
          const ln = ls[li];
          if (!/(?:如下|例如|如下所示|举例|example|示例|示范)[^\n]*?[:：][ \t]*$/.test(ln)) continue;
          // 后随空行或结尾
          const next = ls[li + 1];
          const isEnd = li === ls.length - 1;
          const nextEmpty = next !== undefined && /^[ \t]*$/.test(next);
          if (isEnd || nextEmpty) ls.splice(li, 1);
        }
        out = ls.join('\n');
      }
      // 3) 收拢空行与行尾空白
      out = out.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '');
    }
    out = out.replace(/^[\s\n]+/, '').replace(/[\s\n]+$/, '');
  }
  // 截断的调用：JSON 没写完（max_tokens 用尽）。
  // 判据：结尾那段 JSON 的括号不配平，且内容确实像调用。
  // 这种片段没法还原，但绝不能留在正文里。
  {
    const truncStart = findUnbalancedJsonStart(out);
    if (truncStart >= 0) {
      let head = out.slice(0, truncStart);
      // 砍掉紧邻的围栏开头
      head = head.replace(/(^|\n)[ \t]*```[a-zA-Z0-9_-]*[ \t]*(\r?\n)?$/g, '$1');
      // 悬空引导语：后面什么都不剩，只有冒号
      let prev = null;
      let g = 0;
      while (prev !== head && g < 8) {
        g++; prev = head;
        {
          const ls = head.split('\n');
          for (let li = ls.length - 1; li >= 0; li--) {
            const ln = ls[li];
            if (!/[^\n]*?[:：][ \t]*$/.test(ln)) continue;
            const next = ls[li + 1];
            const isEnd = li === ls.length - 1;
            const nextEmpty = next !== undefined && /^[ \t]*$/.test(next);
            if (isEnd || nextEmpty) ls.splice(li, 1);
          }
          head = ls.join('\n');
        }
        head = head.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '');
      }
      out = head.replace(/^[\s\n]+/, '').replace(/[\s\n]+$/, '');
    }
  }

  // 兜底：还剩"明显是调用"的文字（解析失败/被截断）。
  // 安全第一：只有当**顶层**确实可还原成调用时才搬走。
  // 不能只凭文本里任意位置有 "name" 就判定——嵌套对象里的 name 会让
  // 整个正常 JSON 被误搬（复核事故：{"a":{"name":"bash",...}} 被清空）。
  if (looksCallishStrong(out, allowed)) {
    const mm = out.match(/```[a-zA-Z0-9_-]*[ \t]*\r?\n\s*\{|<tool_call\b|to=functions\.|<[A-Za-z0-9:_.-]*invoke\b/i);
    const at = mm ? mm.index : 0;
    const seg = out.slice(at);
    // 顶层尝试：围栏体或裸对象
    let topCall = null;
    const fence = seg.match(/^```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)(?:```|$)/);
    const body = fence ? fence[1] : seg;
    const robj = matchLeadingObject(body);
    if (robj) topCall = normalizeCallObject(robj.obj, allowed);
    if (topCall) {
      calls.push(topCall);
      moved = seg;
      out = out.slice(0, at).replace(/[\s\n]+$/, '');
    }
    // 否则：保留原样，绝不删内容
  }
  return { text: cleanParamTails(out), calls, moved };
}

/** 这段文本是否"可能是工具调用文字的开头"（决定要不要 hold） */
/** antml:invoke / tool_call XML 片段 */
function parseInvokeXml(xml, allowed) {
  const m = xml.match(/<([A-Za-z0-9:_.|-]*?)invoke\b([^>]*)>([\s\S]*?)<\/\1invoke>/i);
  if (!m) return null;
  const attr = m[2];
  const nameM = attr.match(/name\s*=\s*"([^"]+)"/) || attr.match(/name\s*=\s*'([^']+)'/);
  const name = nameM && nameM[1];
  if (!name) return null;
  if (allowed && allowed.size && !allowed.has(name)) return null;
  const body = m[3];
  const params = {};
  // 闭合前缀不要求与开标签一致（实测：<DSML|parameter ...>...</parameter> 前缀不对称）
  const pre = /<([A-Za-z0-9:_.|-]*?)parameter\b([^>]*)>([\s\S]*?)<\/[A-Za-z0-9:_.|-]*?parameter\s*>/gi;
  let pm;
  while ((pm = pre.exec(body))) {
    const pAttr = pm[2];
    const nM = pAttr.match(/name\s*=\s*"([^"]+)"/) || pAttr.match(/name\s*=\s*'([^']+)'/);
    if (!nM) continue;
    let val = pm[3].trim();
    const inner = parseMaybeJSON(val);
    params[nM[1]] = inner !== null ? inner : val;
  }
  if (Object.keys(params).length === 0) {
    const maybe = parseMaybeJSON(body);
    if (maybe && typeof maybe === 'object') return { name, arguments: JSON.stringify(maybe) };
  }
  return { name, arguments: JSON.stringify(params) };
}

/**
 * 解析一个"片段体"，返回 {name, arguments} 或 null
 */
function parseSegmentBody(body, allowed) {
  const t = String(body || '').trim();
  if (!t) return null;

  // <tool_call> ... </tool_call>
  const tc = t.match(/^<tool_call>\s*([\s\S]*?)\s*<\/tool_call>$/i);
  if (tc) {
    const inner = tc[1].trim();
    const obj = parseMaybeJSON(inner);
    const r = obj ? normalizeCallObject(obj, allowed) : null;
    if (r) return r;
    return parseInvokeXml(inner, allowed) || parseInvokeXml(t, allowed);
  }

  // antml:invoke ...
  if (/invoke\b/i.test(t)) {
    const r = parseInvokeXml(t, allowed);
    if (r) return r;
  }

  // DSML invoke
  if (/\|\s*DSML\s*\|\s*invoke/i.test(t)) {
    const r = parseDsmlInvoke(t, allowed);
    if (r) return r;
  }

  // to=functions.NAME \n {...}
  const toFn = t.match(/^to=functions\.([A-Za-z0-9_.-]+)\s*\n?\s*([\s\S]*)$/i);
  if (toFn) {
    const name = toFn[1];
    if (allowed && allowed.size && !allowed.has(name)) return null;
    const obj = parseMaybeJSON(toFn[2]);
    if (obj) return { name, arguments: normalizeArgs(obj) };
    return { name, arguments: normalizeArgs(toFn[2]) };
  }

  // 裸 JSON（必须整体是 JSON，且带 name/arguments 之类）
  const obj = parseMaybeJSON(t);
  if (obj) return normalizeCallObject(obj, allowed);

  return null;
}

/** 形如  ```lang \n body \n```  */
function parseFenceSegment(seg, allowed) {
  const m = String(seg).match(/^\s*```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)```\s*$/);
  if (!m) return null;
  return parseSegmentBody(m[1], allowed);
}

/**
 * DSML —— DeepSeek 官方的 XML 风格工具调用标记，形如：
 *   <|DSML|calls>
 *   <|DSML|invoke name="bash">
 *   <|DSML|parameter name="command" string="true">ls -la</|DSML|parameter>
 *   </|DSML|invoke>
 *   </|DSML|calls>
 *
 * 上游没把它解析成 tool_calls 时，它会原样漏进正文（用户看到一堆标记）。
 * 这里把它还原成结构化调用。
 */
function parseDsmlInvoke(xml, allowed) {
  const src = String(xml || '');
  // invoke 可能带属性：name="bash"；中文变体用「调用」
  const im = src.match(/<\|\s*DSML\s*\|\s*(?:invoke|调用)([^>]*)>/i);
  if (!im) return null;
  const attr = im[1];
  const nm = attr.match(/name\s*=\s*"([^"]+)"/) || attr.match(/name\s*=\s*'([^']+)'/);
  let name = nm && nm[1];
  let srcBody = src;
  // 方言：invoke 标签可能不带 name，工具名写在"孤立的参数标签"里，
  // 形如 <|DSML|调用>\n<|DSML|参数 name="job_output">（无内容、无闭合）
  if (!name) {
    const lone = src.match(/<\|\s*DSML\s*\|\s*(?:parameter|参数)([^>]*?)>\s*(?=<\|\s*DSML\s*\||$)/i);
    if (lone) {
      const ln = lone[1].match(/name\s*=\s*"([^"]+)"/) || lone[1].match(/name\s*=\s*'([^']+)'/);
      if (ln) name = ln[1];
      // 剔除孤岛工具名标签，避免它把后续参数吞进自己的值
      srcBody = src.slice(0, lone.index) + src.slice(lone.index + lone[0].length);
    }
  }
  if (!name) return null;
  if (allowed && allowed.size && !allowed.has(name)) return null;

  const params = {};
  const pre = /<\|\s*DSML\s*\|\s*(?:parameter|参数)([^>]*)>([\s\S]*?)<\/\|\s*DSML\s*\|\s*(?:parameter|参数)>/gi;
  let pm;
  while ((pm = pre.exec(srcBody))) {
    const pAttr = pm[1];
    const pn = pAttr.match(/name\s*=\s*"([^"]+)"/) || pAttr.match(/name\s*=\s*'([^']+)'/);
    if (!pn) continue;
    const isString = /string\s*=\s*"true"/i.test(pAttr);
    let val = pm[2];
    // 去掉可能包裹的 CDATA / 转义
    val = val.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '');
    if (!isString) {
      const parsed = parseMaybeJSON(val.trim());
      if (parsed !== null) { params[pn[1]] = parsed; continue; }
    }
    params[pn[1]] = val;
  }
  if (Object.keys(params).length === 0) {
    // 没有 parameter 子元素时，body 可能直接是 JSON
    const body = src.slice(im.index + im[0].length).replace(/<\/\|\s*DSML\s*\|\s*(?:invoke|调用)>.*$/is, '');
    const maybe = parseMaybeJSON(body.trim());
    if (maybe && typeof maybe === 'object') return { name, arguments: JSON.stringify(maybe) };
  }
  return { name, arguments: JSON.stringify(params) };
}

/**
 * function_call 结构：<function_call><name>bash</name><arguments>{"command":"ls"}</arguments></function_call>
 * XML 风格，name/arguments 是子标签。
 */
function parseFunctionCallXml(xml, allowed) {
  const src = String(xml || '');
  if (!/<\s*function_call\b/i.test(src)) return null;
  const nm = src.match(/<\s*name\s*>([\s\S]*?)<\s*\/\s*name\s*>/i);
  if (!nm) return null;
  const name = nm[1].trim();
  if (!name || (allowed && allowed.size && !allowed.has(name))) return null;
  const am = src.match(/<\s*arguments\s*>([\s\S]*?)<\s*\/\s*arguments\s*>/i);
  if (!am) return null;
  const argsRaw = am[1].trim();
  const parsed = parseMaybeJSON(argsRaw);
  if (parsed !== null) return { name, arguments: normalizeArgs(parsed) };
  return { name, arguments: argsRaw };
}

/** 从文本里切出所有完整的 function_call 块 */
function matchFunctionCallBlocks(text) {
  const re = /<\s*function_call\b[\s\S]*?<\s*\/\s*function_call\s*>/gi;
  return text.match(re) || [];
}

/** 从文本里切出所有完整的 DSML invoke 块 */
function matchDsmlBlocks(text) {
  const re = /<\|\s*DSML\s*\|\s*(?:invoke|调用)[\s\S]*?<\/\|\s*DSML\s*\|\s*(?:invoke|调用)>/gi;
  return text.match(re) || [];
}


/**
 * 找出"结尾处未配平的 JSON"的起点。返回 -1 表示没有。
 * 只看结尾：从末尾往回走，累计花括号差额，一旦差额为正（说明有开括号没闭）即为截断。
 */
function findUnbalancedJsonStart(text) {
  const t = String(text || '');
  // 正向扫描括号深度：结束时深度 > 0，说明有未闭合的 JSON；
  // 记录"最外层未闭合开括号"的位置（深度从 0 变 1 的最后一个位置）。
  let depth = 0;
  let lastOuterOpen = -1;
  let inStr = false, esc = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{' || c === '[') {
      depth++;
      if (depth === 1) lastOuterOpen = i;
    } else if (c === '}' || c === ']') {
      depth--;
    }
  }
  if (depth <= 0 || lastOuterOpen < 0) return -1;

  // 前导语境检查：上一非空白字符是代码/JSON 上下文时大概率是代码尾、
  // 嵌套或赋值语句（如 `if (ok) { let p = {"path": "/x"`），不能判截断。
  const before = t.slice(0, lastOuterOpen).replace(/\s+$/, '');
  const prevCh = before.length ? before[before.length - 1] : '';
  if (prevCh === '=' || prevCh === '(' || prevCh === ',' || prevCh === ';'
    || prevCh === '[' || prevCh === '{' || prevCh === ':' || prevCh === ')' || prevCh === '\'' || prevCh === '"') {
    return -1;
  }

  // 这段未闭合的 JSON 必须确实像工具调用
  const tail = t.slice(lastOuterOpen);
  if (!/"(?:name|tool|tool_name|arguments|parameters|command|path|query)"\s*:/.test(tail)) return -1;
  return lastOuterOpen;
}

function looksCallishStrong(text, allowed) {
  if (!text) return false;
  const t = String(text).trim();
  if (!/^(```\s*[a-zA-Z0-9_-]*|<tool_call|to=functions\.|\{|<[A-Za-z0-9:_.-]*invoke|<\s*function_call\b)/i.test(t)) return false;

  const names = [];
  const re = /"(?:name|tool|tool_name|function_name)"\s*:\s*"([^"]+)"/g;
  let m;
  while ((m = re.exec(t))) names.push(m[1]);
  const dsmlInv = t.match(/<\|\s*DSML\s*\|\s*(?:invoke|调用)[^>]*\bname\s*=\s*"([^"]+)"/i);
  if (dsmlInv) names.push(dsmlInv[1]);
  const inv = t.match(/<[A-Za-z0-9:_.-]*invoke\b[^>]*\bname\s*=\s*"([^"]+)"/i);
  if (inv) names.push(inv[1]);
  const toFn = t.match(/^to=functions\.([A-Za-z0-9_.-]+)/i);
  if (toFn) names.push(toFn[1]);

  if (!names.length) return false;
  // 关键：名字不在本次声明的工具里，就不是调用。
  // 否则 "package.json 示例"（{"name":"Alice"}）会被当成调用整段搬走，用户看到空回答。
  if (allowed && allowed.size) return names.some((n) => allowed.has(n));
  return false;
}

/** 这段文本是否"可能是工具调用文字的开头"（决定要不要 hold） */

/** 从 s 开头截取一个括号平衡的 JSON 对象，返回 {obj, end} 或 null */

/**
 * 单次线性扫描文本，找出所有"顶层配平"的 JSON 段（对象或数组）。
 * 返回 [{start, end, kind}]，end 为闭括号后一位。O(n)。
 * 顺带把"未配平尾段"也标记出来（unclosed:{start}），供截断检测复用。
 */
function scanBalancedSegments(text) {
  const segs = [];
  let depth = 0;
  let start = -1;
  let startKind = null;
  let inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{' || c === '[') {
      if (depth === 0) { start = i; startKind = c; }
      depth++;
    } else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0 && start >= 0) {
        segs.push({ start, end: i + 1, kind: startKind });
        start = -1;
      }
    }
  }
  return { segs, unclosedStart: start >= 0 && depth > 0 ? start : -1 };
}

/** 取某位置前一个非空白字符 */
function prevNonSpace(text, idx) {
  let i = idx - 1;
  while (i >= 0 && /\s/.test(text[i])) i--;
  return i >= 0 ? text[i] : '';
}

function matchLeadingObject(s) {
  const t = String(s || '').replace(/^\s+/, '');
  if (!t.startsWith('{')) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        const obj = parseMaybeJSON(t.slice(0, i + 1));
        return { obj: obj || null, end: s.length - (t.length - (i + 1)) };
      }
    }
  }
  return null;
}

/**
 * 剥"参数标签残渣"：
 *   配对块由 _tryParse 剥壳；这里的尾巴是模型输出命令后残留的孤立闭合标签
 *   （</ parameter>、</parameter>、</|DSML|parameter> 等，容忍空格/大小写）。
 */
const PARAM_TAIL_RE = [
  // DSML 系列闭合尾巴（function_calls/calls/调用集/调用/invoke/参数/parameter，容忍空格）
  /<\/\s*\|?\s*DSML\s*\|\s*(?:function_calls|function_call|calls|调用集|调用|invoke|参数|parameter)\s*>/gi,
  // 普通 XML 系列闭合尾巴
  /<\/\s*(?:function_calls|function_call|calls|parameter)\s*>/gi,
];
/** 全角归一化：模型偶尔用全角括号/竖线写标签（＜DSML｜parameter> 等） */
function normalizeFullWidth(text) {
  if (!text || !/[＜＞｜＂]/.test(text)) return text;
  return text
    .replace(/＜/g, '<')
    .replace(/＞/g, '>')
    .replace(/｜/g, '|')
    .replace(/＂/g, '"');
}
/** 孤岛开标签剥离：<调用>、<function_calls> 这种没有配对的闭合标签的结构壳（顶层预编译正则） */
const ORPHAN_OPEN_NAMES = ['function_calls', 'function_call', 'calls', 'invoke', 'parameter', '调用', '调用集', '参数'];
const ORPHAN_OPEN_PATTERNS = ORPHAN_OPEN_NAMES.map((name) => {
  const prefix = '(?:\\|?\\s*DSML\\s*\\|\\s*)?';
  return {
    closeRe: new RegExp('</\\s*' + prefix + name + '\\s*>', 'i'),
    openRe: new RegExp('<\\s*' + prefix + name + '(?=[\\s>])[^>]*>', 'gi'),
  };
});
function stripOrphanOpenTags(text) {
  if (!text || text.indexOf('<') === -1 || !/<[^>]*>/.test(text)) return text;
  let out = text;
  for (const { closeRe, openRe } of ORPHAN_OPEN_PATTERNS) {
    if (closeRe.test(out)) continue;  // 有配对闭合：结构还在（可能被消费），不动开标签
    openRe.lastIndex = 0;
    out = out.replace(openRe, '');
  }
  return out;
}
function cleanParamTails(text) {
  if (!text) return text;
  let out = stripOrphanOpenTags(text);
  for (const re of PARAM_TAIL_RE) out = out.replace(re, '');
  return out;
}

function isPotentialPrefix(pending, allowed) {
  if (!allowed || allowed.size === 0) return false;
  const t = String(pending).replace(/^\s+/, '');
  if (!t) return pending.length < 8;
  if (!/^[`<{tT]/.test(t)) return false;

  // ``` 或 ```lang
  if (/^`{1,3}$/.test(t)) return true;
  const flm = t.match(/^```([a-zA-Z0-9_-]*)[ \t]*\r?\n?$/);
  if (flm) {
    const lang = flm[1].toLowerCase();
    // 若已看到换行前的非工具语言名（例如 ```python ），且有空白或换行，立刻放行
    if (lang && !HOLD_FENCE_LANGS.has(lang) && /\r?\n$/.test(t)) return false;
    return true;
  }
  const fm = t.match(/^```([a-zA-Z0-9_-]*)[ \t]*\r?\n/);
  if (fm) {
    const lang = fm[1].toLowerCase();
    // 明确非工具调用语言（python/md/diff/sql/css/html/yaml/bash/js/ts 等）立刻放行，绝不憋字
    if (!HOLD_FENCE_LANGS.has(lang)) return false;
    const body = t.slice(fm[0].length);
    if (body.length === 0) return true;
    if (/^<tool_call/i.test(body)) return !/<\/tool_call>/i.test(body);
    if (/invoke\b/i.test(body)) return !/<\/[A-Za-z0-9:_.-]*invoke>/i.test(body);
    if (/^to=functions\./i.test(body)) return true;
    if (/^\{/.test(body)) {
      // 如果是完整合法 JSON 但不像调用，就不必 hold
      const obj = parseMaybeJSON(body);
      if (obj && !normalizeCallObject(obj, allowed)) return false;
      return true;
    }
    return false;
  }

  // DSML：任何半截形态都要 hold 住（<|  <|D  <|DSML  <|DSML|  <|DSML|inv …）
  // 注意：标签名可能是中文（调用/参数），所以 [A-Za-z] 要扩到中文
  if (/^<\|\s*[A-Za-z\u4e00-\u9fa5]*\s*\|?\s*[A-Za-z\u4e00-\u9fa5]*$/i.test(t)) return true;
  // 开标签 + 属性（name=xxx 写了一半或写完）：<|DSML|调用 name="read_file">
  if (/^<\|\s*DSML\s*\|\s*(?:invoke|调用|parameter|参数|\w+)\s+[a-zA-Z][\w-]*\s*(?:=\s*[\"']?[^>]*)?$/i.test(t)) return true;
  if (/^<\|\s*DSML\s*\|\s*(?:invoke|调用|parameter|参数|\w+)\s*[a-zA-Z]/.test(t)) return true;
  if (/^<\|\s*DSML\s*\|\s*(?:calls|调用集|function_calls)\s*>?/i.test(t)) return !/<\/\|\s*DSML\s*\|\s*(?:calls|调用集|function_calls)>/i.test(t);
  if (/^<\|\s*DSML\s*\|\s*(?:invoke|调用)/i.test(t)) return !/<\/\|\s*DSML\s*\|\s*(?:invoke|调用)>/i.test(t);

  // function_call 结构
  if (/^<\s*function_call/i.test(t)) return !/<\s*\/\s*function_call\s*>/i.test(t);
  if (/^<\s*function_call\b[^>]*>[\s\S]*/i.test(t)) return !/<\s*\/\s*function_call\s*>/i.test(t);

  // parameter 闭合尾巴半截（</ pa、</|DSML|pa ...）：hold 到补全再剥除
  if (/^<\/\s*\|?\s*DSML\s*\|\s*par/i.test(t)) return !/parameter\s*>/i.test(t);
  if (/^<\/\s*par/i.test(t)) {
    if (/parameter\s*>/i.test(t)) return false;
    return true;
  }
  // DSML 其它闭合尾巴半截（</|DSML|function_calls> 等）
  if (/^<\/\s*\|?\s*DSML\s*\|/i.test(t)) {
    return !/\|?\s*DSML\s*\|\s*(?:function_calls?|calls|调用集|调用|invoke|参数|parameter)\s*>/i.test(t);
  }
  // 普通 XML 闭合尾巴半截（</function_calls 、</calls ...）
  if (/^<\/\s*(?:function_calls?|calls)\b/i.test(t)) {
    return !/^<\/\s*(?:function_calls?|calls)\b[^>]*>/i.test(t);
  }

  // 裸 <tool_call ...> / antml:invoke
  if (/^<tool_call/i.test(t)) return !/<\/tool_call>/i.test(t) || !parseSegmentBody(t, allowed);
  if (/^<[A-Za-z0-9:_.-]*invoke/i.test(t)) return !/<\/[A-Za-z0-9:_.-]*invoke>/i.test(t);
  if (/^<[A-Za-z0-9_:.-]{0,20}$/.test(t)) return true;

  // to=functions.name
  if (/^to=functions\.[A-Za-z0-9_.-]*$/.test(t)) return true;
  if (/^to=functions\./i.test(t)) return true;
  if (/^t(o(=f(u(n(c(t(i(o(n(s)?)?)?)?)?)?)?)?)?)?$/i.test(t)) return true;

  // 裸 JSON 对象：只有"括号还没配平"或"确实是个调用"才值得 hold
  if (/^\{/.test(t)) {
    const r = matchLeadingObject(t);
    if (r) {
      // 已经配平：是调用就等它完整，不是调用立刻放行
      return Boolean(r.obj && normalizeCallObject(r.obj, allowed));
    }
    return looksCallishStrong(t, allowed) || /^\{\s*$/.test(t);
  }

  return false;
}

/**
 * 流式闸门：content 通道的文字先过这里，判定为工具调用就转成事件。
 * 事件: {type:'content', text} | {type:'toolCall', name, arguments}
 */
class ToolGate {
  constructor(allowed, opts) {
    this.allowed = allowed || new Set();
    this.enabled = this.allowed.size > 0;
    this.pending = '';
    // 截断（max_tokens 用尽）导致调用文字不完整时：
    //   drop -> 丢掉，绝不把半截 JSON 漏到正文
    //   keep -> 原样留在正文
    this.dropTruncated = !(opts && opts.keepTruncated);
    this.droppedTruncated = 0;
  }

  /** 这段 pending 是不是"一个没写完的工具调用构造" */
  _callishIncomplete(t) {
    if (!t) return false;
    // 围栏：闭合了就交给 _tryParse 判，判不出就是普通代码块，绝不整段丢
    if (/^```/.test(t)) {
      if (/^```[a-zA-Z0-9_-]*[ \t]*\r?\n[\s\S]*?```/.test(t)) return false;
      const body = t.replace(/^```[a-zA-Z0-9_-]*[ \t]*\r?\n?/, '');
      return looksCallishStrong(body, this.allowed);
    }
    if (/^<tool_call/i.test(t)) return !/<\/tool_call>/i.test(t);
    if (/^<\s*function_call/i.test(t)) return !/<\s*\/\s*function_call\s*>/i.test(t);
    if (/^<[A-Za-z0-9:_.-]*invoke/i.test(t)) return !/<\/[A-Za-z0-9:_.-]*invoke>/i.test(t);
    if (/^<\|\s*DSML\s*\|\s*(?:invoke|调用)/i.test(t)) return !/<\/\|\s*DSML\s*\|\s*(?:invoke|调用)>/i.test(t);
    if (/^to=functions\./i.test(t)) return true;
    if (/^\{/.test(t)) {
      const r = matchLeadingObject(t);
      if (r) return false;          // 配平了：不是半截，放行
      return looksCallishStrong(t, this.allowed);   // 未配平且像调用 -> 才算截断
    }
    return false;
  }

  feed(text) {
    const events = [];
    if (!this.enabled) {
      if (text) events.push({ type: 'content', text });
      return events;
    }
    this.pending += normalizeFullWidth(text);
    this._drain(events, false);
    return events;
  }

  _drain(events, atEnd) {
    for (;;) {
      if (!this.pending) return;
      const trimmed = this.pending.replace(/^\s+/, '');
      const leadLen = this.pending.length - trimmed.length;
      const leadStr = this.pending.slice(0, leadLen);

      // ① 起手就是完整调用？
      const parsed = this._tryParse(trimmed);
      if (parsed && parsed.end > 0) {
        if (leadLen) events.push({ type: 'content', text: leadStr });
        if (parsed.call) {
          events.push({ type: 'toolCall', name: parsed.call.name, arguments: parsed.call.arguments });
        } else if (parsed.text !== undefined) {
          events.push({ type: 'content', text: parsed.text });
        }
        // 注意：只切掉解析掉的那一段，后面的内容接着处理。
        // 这里曾经写成 this.pending = ''，把同一缓冲里后续的调用和正文全丢了。
        // 另外 lead 必须用长度（数字）参与运算：用字符串 lead 时
        // 用字符串 lead 参与加法会拼成 "\n142"，Number 转换把空白 trim 掉，导致少切一个字符。
        this.pending = this.pending.slice(leadLen + parsed.end);
        this.foundToolCall = true;
        continue;
      }

      // ② 还可能是半个调用？
      if (!atEnd && isPotentialPrefix(this.pending, this.allowed) && this.pending.length < gateLimitFor(this.pending)) {
        return; // hold
      }

      // ③ 不是调用：把 pending 全放出去，但要保住尾部可能的半个定界符
      const cut = atEnd ? this.pending.length : this._safeCut(this.pending);
      if (cut <= 0) return;
      const head = this.pending.slice(0, cut);
      this.pending = this.pending.slice(cut);
      if (head) events.push({ type: 'content', text: cleanParamTails(head) });
      if (!atEnd && this.pending) return;
      if (!this.pending) return;
    }
  }

  /** 放行到"最后一个可能是调用开头的位置"之前 */
  _safeCut(s) {
    let cut = s.length;
    for (let i = 1; i < s.length; i++) {
      const ch = s[i];
      if (ch !== '`' && ch !== '<' && ch !== '{' && ch !== 't' && ch !== 'T') continue;
      // 热路径快判：避免对英文散文里的普通 t/T 或单个反引号做 slice 与正则
      if (ch === 't' || ch === 'T') {
        const next = s[i + 1];
        if (next !== undefined && next !== 'o' && next !== 'O') continue;
        if (i > 0 && /[A-Za-z0-9_]/.test(s[i - 1])) continue;
      } else if (ch === '`') {
        const next = s[i + 1];
        if (next !== undefined && next !== '`') continue;
      } else if (ch === '<') {
        const next = s[i + 1];
        if (next !== undefined && next !== '/' && next !== '|' && next !== ' ' && next !== '\t' && !/[A-Za-z]/.test(next)) continue;
      }
      // 前导语境检查：{ 前面一个非空白字符若是 : , [ { 等 JSON 上下文，
      // 说明它是嵌套对象/数组元素，不是独立调用 —— 不能切在这里（否则嵌套会被拆碎）。
      if (ch === '{') {
        let j = i - 1;
        while (j >= 0 && /\s/.test(s[j])) j--;
        if (j >= 0) {
          const pc = s[j];
          if (pc === ',' || pc === '[' || pc === '{') continue;
          // 冒号：仅当冒号前是引号（JSON 键值分隔）才判定为嵌套；
          // "For example:\n{...}" 这种引导语冒号不能拦。
          if (pc === ':') {
            let k = j - 1;
            while (k >= 0 && /\s/.test(s[k])) k--;
            if (k >= 0 && s[k] === '"') continue;
          }
        }
      }
      const sub = s.slice(i);
      // 注意：这里要同时认"半截调用"和"完整调用"。
      if (isPotentialPrefix(sub, this.allowed) || this._tryParse(sub)) {
        cut = i;
        break;
      }
    }
    return cut;
  }

  _tryParse(t) {
    if (!t) return null;
    if (t.startsWith('```')) {
      const m = t.match(/^```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)```/);
      if (!m) return null;
      const call = parseSegmentBody(m[1], this.allowed);
      return call ? { call, end: m[0].length } : null;
    }
    if (/^<tool_call/i.test(t)) {
      const m = t.match(/^<tool_call>([\s\S]*?)<\/tool_call>/i);
      if (!m) return null;
      const call = parseSegmentBody(m[0], this.allowed);
      return call ? { call, end: m[0].length } : null;
    }
    if (/^<[A-Za-z0-9:_.-]*invoke/i.test(t)) {
      const m = t.match(/^<([A-Za-z0-9:_.-]{0,32})invoke\b[^>]{0,256}>[\s\S]{0,65536}?<\/\1invoke>/i);
      if (!m) return null;
      const call = parseInvokeXml(m[0], this.allowed);
      return call ? { call, end: m[0].length } : null;
    }
    // function_call 结构
    if (/^<\s*function_call\b/i.test(t)) {
      const m = t.match(/^<\s*function_call\b[\s\S]*?<\s*\/\s*function_call\s*>/i);
      if (!m) return null;
      const call = parseFunctionCallXml(m[0], this.allowed);
      return call ? { call, end: m[0].length } : null;
    }

    // DSML parameter 孤岛块：<|DSML|parameter name="command">CMD</|DSML|parameter>
    // 没有 invoke 外壳/工具名，还原不了调用：剥壳把内容当正文输出
    if (/^<\|\s*DSML\s*\|\s*(?:parameter|参数)\b/i.test(t)) {
      const pm = t.match(/^<\|\s*DSML\s*\|\s*(?:parameter|参数)\b[^>]*>([\s\S]*?)<\/\|\s*DSML\s*\|\s*(?:parameter|参数)\s*>/i);
      if (pm) return { text: pm[1], end: pm[0].length };
      return null;
    }
    // 普通 <parameter name="command">CMD</parameter> 孤岛块：同样剥壳
    if (/^<\s*parameter\b[^>]*>/i.test(t)) {
      const m2 = t.match(/^<\s*parameter\b[^>]*>([\s\S]*?)<\/\s*parameter\s*>/i);
      if (m2) return { text: m2[1], end: m2[0].length };
      return null;
    }

    // DSML：先尝试整体 calls 包裹，再尝试单个 invoke
    if (/^<\|\s*DSML\s*\|/i.test(t)) {
      const whole = t.match(/^<\|\s*DSML\s*\|\s*(?:calls|调用集|function_calls)\s*>[\s\S]*?<\/\|\s*DSML\s*\|\s*(?:calls|调用集|function_calls)>/i);
      if (whole) {
        const blk = matchDsmlBlocks(whole[0])[0];
        const call = blk ? parseDsmlInvoke(blk, this.allowed) : null;
        return call ? { call, end: whole[0].length } : null;
      }
      const one = t.match(/^<\|\s*DSML\s*\|\s*(?:invoke|调用)[\s\S]*?<\/\|\s*DSML\s*\|\s*(?:invoke|调用)>/i);
      if (!one) return null;
      const call = parseDsmlInvoke(one[0], this.allowed);
      return call ? { call, end: one[0].length } : null;
    }
    if (/^to=functions\./i.test(t)) {
      const m = t.match(/^to=functions\.([A-Za-z0-9_.-]+)\s*\n?\s*(\{[\s\S]*?\})(?=\s*(?:\n|$))/);
      if (!m) return null;
      if (!this.allowed.has(m[1])) return null;
      const obj = parseMaybeJSON(m[2]);
      if (!obj) return null;
      return { call: { name: m[1], arguments: normalizeArgs(obj) }, end: m[0].length };
    }
    if (t.startsWith('{')) {
      const r = matchLeadingObject(t);
      if (!r) return null;
      const call = normalizeCallObject(r.obj, this.allowed);
      return call ? { call, end: r.end } : null;
    }
    return null;
  }

  end() {
    const events = [];
    // 注意：这里必须先按非 atEnd 方式 drain，
    // 否则"半截调用"会被当成普通正文整段放出去（C20r2 就是这么漏的）。
    this._drain(events, false);
    if (this.pending) {
      const t = this.pending.replace(/^\s+/, '');
      if (this.enabled && this.dropTruncated && this._callishIncomplete(t)) {
        this.droppedTruncated++;
      } else {
        events.push({ type: 'content', text: cleanParamTails(this.pending) });
      }
      this.pending = '';
    }
    return events;
  }
}

module.exports = { extractAll, ToolGate, normalizeCallObject, isPotentialPrefix, parseSegmentBody, looksCallishStrong, parseDsmlInvoke, parseFunctionCallXml, unwrapNestedArgs };
