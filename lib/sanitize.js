'use strict';

/*
 * sanitize.js — 把上游内联在 content 里的东西，搬到该去的地方。
 * @author jujg12123
 *
 * 两件事：
 *   1. 思考块：识别各种定界符变体，把内容路由进 reasoning 通道，不留在 content。
 *   2. 工具调用文字：识别"用文字写出来的工具调用"，还原成结构化 toolCall 事件。
 *
 * 核心约束：流式与非流式走同一套引擎（feed 多次 == feed 一次）。
 * 所有识别都是增量的，任何时刻只 hold 住"可能是定界符前缀"的尾巴。
 */

const THINK_NAMES = new Set([
  // 强特征：几乎只可能是思考定界符
  'thinking', 'think', 'thought', 'thoughts',
  'reasoning', 'reasoning_content', 'analysis',
  'assessment', 'evaluation', 'critique', 'deliberation',
  'self_reflection', 'selfreflection',
  // 模型把"会话摘要式思考"写成 <summary> 等标签（用户实测泄漏；HTML 正文场景
  // 较少见，若误伤可挪到 EXTRA_THINK_TAGS 关闭）
  'summary', 'scratchpad', 'inner_monologue', 'inner_thoughts',
  'private_thought', 'chain_of_thought', 'analysis_summary',
  '思考', '推理', '思路', '评估', '分析', '反思',
  // 实测上游吐出过的中文标签
  '推理过程', '思维过程', '推理步骤', '深度思考', '内心独白',
  '思考过程', '思维链', '分析过程', '推理内容',
  // 以下这些是"通用词"，只有在用户明确让模型用它们时才该当定界符，
  // 否则会误吃正常输出（实测：用户要 XML、根节点叫 <plan> 时整块被搬进 reasoning）。
  // 需要就自己开：EXTRA_THINK_TAGS=plan,review,notes,draft,scratchpad
]);

// 强特征思考名：代码块（```xml 等）内出现这些标签也算思考，防止"思考藏在代码块里"
const STRONG_THINK_NAMES = new Set([
  'thinking', 'think', 'reasoning', 'thought', 'thoughts',
  '思考', '推理', '推理过程', '思维链', '深度思考', '思考过程',
  '思维过程', '推理步骤', '推理内容', '内心独白', '分析过程',
]);
function isStrongThinkName(rawName) {
  const n = stripNamespace(rawName);
  if (STRONG_THINK_NAMES.has(n)) return true;
  const flat = n.replace(/[-_]/g, '');
  return STRONG_THINK_NAMES.has(flat);
}

/**
 * reasoning 通道统一清洗：
 *   1. 全角标签字符归一化（＜＞｜＂）
 *   2. 剥思考标签壳（<thinking> 等，名字在 THINK_NAMES 里）
 *   3. 剥调用结构标签壳（<invoke>/<parameter>/<function_calls>/DSML 系列，
 *      保留内部文本——思考链里不再出现标签字面量）
 */
const REASON_THINK_TAG_RE = /<\/?([A-Za-z0-9_:.\-\u4e00-\u9fa5]{1,20})\s*>/g;
const REASON_CALL_TAG_RE = /<\/?(?:\|?\s*DSML\s*\|\s*)?(?:invoke|parameter|function_calls|function_call|calls|调用|参数|调用集)(?:\s[^>]*)?>/gi;
function cleanReasoningText(text) {
  if (!text) return text;
  let t = String(text);
  if (/[＜＞｜＂]/.test(t)) {
    t = t.replace(/＜/g, '<').replace(/＞/g, '>').replace(/｜/g, '|').replace(/＂/g, '"');
  }
  if (/<[^>]*>/.test(t)) {
    t = t.replace(REASON_THINK_TAG_RE, (m, name) => (isThinkName(name) ? '' : m));
    t = t.replace(REASON_CALL_TAG_RE, '');
  }
  return t;
}

// 运行时扩展：EXTRA_THINK_TAGS=foo,bar
const EXTRA_THINK_TAGS = (process.env.EXTRA_THINK_TAGS || '')
  .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
for (const extra of EXTRA_THINK_TAGS) THINK_NAMES.add(extra);

// 命名空间前缀：<antml:thinking> / <ds:thinking>
const NAMESPACE_RE = /^(?:antml|ds|anthropic|openai|internal|sys)[:_]/i;

// 中文方括号变体
const CN_OPEN = [['[', '思考', ']'], ['【', '思考', '】'], ['［', '思考', '］']];

const MAX_TAG_SCAN = 160;      // <...> 内部最多看这么多字符
const MAX_PARTIAL_HOLD = 24;   // 判定"可能是半个定界符"的最长尾巴

function stripNamespace(name) {
  let n = String(name || '');
  const m = n.match(NAMESPACE_RE);
  if (m) n = n.slice(m[0].length);
  return n.toLowerCase();
}

function isThinkName(rawName) {
  const n = stripNamespace(rawName);
  if (THINK_NAMES.has(n)) return true;
  // reasoningcontent / reasoning-content 之类
  const flat = n.replace(/[-_]/g, '');
  return THINK_NAMES.has(flat);
}

/**
 * 在 buf 的 position 处尝试识别一个标签定界符。
 * 返回 { kind:'open'|'close', len } 或 { partial:true } 或 null
 */
function matchAngleTag(buf, pos) {
  if (buf[pos] !== '<') return null;
  const rest = buf.slice(pos, pos + MAX_TAG_SCAN);
  // < 后面必须是可识别的开始
  if (rest.length === 1) return { partial: true };
  const m = rest.match(/^<\s*(\/?)\s*([A-Za-z0-9_:\-\u4e00-\u9fa5]{1,20})((?:[^<>]{0,120})?)>/);
  if (!m) {
    // 可能是还没收完的标签
    if (/^<[^<>]{0,140}$/.test(rest) && rest.length < MAX_TAG_SCAN) return { partial: true };
    return null;
  }
  if (!isThinkName(m[2])) return null;
  return { kind: m[1] === '/' ? 'close' : 'open', len: m[0].length };
}

function matchCnTag(buf, pos) {
  for (const [open, word, close] of CN_OPEN) {
    if (!buf.startsWith(open, pos)) continue;
    const rest = buf.slice(pos);
    // 【/思考】 或 [/思考]
    const closeForm = open + '/' + word + close;
    if (rest.startsWith(closeForm)) return { kind: 'close', len: closeForm.length };
    const openForm = open + word + close;
    if (rest.startsWith(openForm)) return { kind: 'open', len: openForm.length };
    if (rest.length < closeForm.length) return { partial: true };
  }
  return null;
}

function isPartialTokenTail(buf) {
  // 判断 buf 的尾部是否是某个定界符的前缀（需要等更多字节）
  const tail = buf.slice(-MAX_PARTIAL_HOLD);
  if (!tail) return false;
  // 行首 ```thinking 的前缀
  if (/(^|\n)`{1,3}[A-Za-z_]{0,14}$/.test(tail)) return true;
  for (let i = 0; i < tail.length; i++) {
    const c = tail[i];
    if (c !== '<' && c !== '[' && c !== '【' && c !== '［') continue;
    const sub = tail.slice(i);
    if (/^<[^<>]{0,140}$/.test(sub)) return true;
    for (const [open, word, close] of CN_OPEN) {
      const full = [open + word + close, open + '/' + word + close];
      for (const f of full) if (f.startsWith(sub)) return true;
    }
    if (sub.length === 1) return true;
  }
  return false;
}

/**
 * 思考通道引擎。
 * 事件: {type:'content'|'reasoning', text}
 */
class ThinkSplitter {
  constructor(opts) {
    this.inThinking = false;
    this.buf = '';
    this.stats = (opts && opts.stats) || null;
    this.droppedOrphans = 0;
    this.openTags = [];
    this.openedByFence = false;
    // 行首判定 / 代码区判定：
    //   正文里"提到"标签（比如 `...` 这种 inline code）绝不能被当成定界符，
    //   否则标签后面的正常回答会被整段搬进 reasoning —— 用户会以为答案丢了。
    this.atLineStart = true;
    this.codeTicks = 0;
    // 代码块内藏思考：```xml\n<thinking>... 整体按思考处理
    this.codeBlockThink = false;
  }

  /** 行首的 ```thinking / ```think 围栏 */
  _matchFence(buf, i) {
    if (!this.atLineStart) return null;
    if (this.codeTicks !== 0) return null;
    const rest = buf.slice(i);
    if (!rest.startsWith('```')) {
      if (rest === '`' || rest === '``') return { partial: true };
      return null;
    }
    if (!this.inThinking) {
      const m = rest.match(/^```[ \t]*([A-Za-z_]{1,20})?[ \t]*\r?\n?/);
      if (!m) {
        if (rest.length < 6) return { partial: true };
        return null;
      }
      if (m[1] && isThinkName(m[1])) return { kind: 'open', len: m[0].length };
      return null;
    }
    if (this.openedByFence) {
      const m = rest.match(/^```[ \t]*\r?\n?/);
      if (m) return { kind: 'close', len: m[0].length };
    }
    return null;
  }

  _emit(events, intoThinking, text) {
    if (!text) return;
    events.push({ type: intoThinking ? 'reasoning' : 'content', text });
  }

  _advanceLineState(ch) {
    if (ch === '\n') this.atLineStart = true;
    else if (ch === ' ' || ch === '\t' || ch === '\r') { /* 行首空白不改变 */ }
    else this.atLineStart = false;
  }

  feed(text) {
    const events = [];
    if (!text) return events;
    const buf = this.buf + text;
    this.buf = '';
    let i = 0;
    let seg = 0;

    const flushTo = (end) => {
      if (end > seg) this._emit(events, this.inThinking, buf.slice(seg, end));
      seg = end;
    };

    while (i < buf.length) {
      const ch = buf[i];

      // ① 反引号：思考围栏 或 代码区
      if (ch === '`') {
        const fence = this._matchFence(buf, i);
        if (fence && fence.partial) {
          flushTo(i);
          this.buf = buf.slice(i);
          return events;
        }
        if (fence) {
          if (fence.kind === 'open') {
            flushTo(i);
            this.inThinking = true;
            this.openedByFence = true;
          } else {
            flushTo(i);
            this.inThinking = false;
            this.openedByFence = false;
          }
          const consumed = buf.slice(i, i + fence.len);
          i += fence.len;
          seg = i;
          // 围栏正则会把行尾的 \n 一起吃掉，吃完还在行首
          this.atLineStart = /\n$/.test(consumed);
          continue;
        }
        // 普通代码区：先看是不是"代码块里藏思考"
        //   ```xml\n<thinking>...  => 整个代码块按思考处理，防止思考漏在正文代码块里
        const run = /^`+/.exec(buf.slice(i))[0].length;
        if (i + run === buf.length) {
          // 可能还有后续反引号/语言名，先 hold 到下一块再判定
          flushTo(i);
          this.buf = buf.slice(i);
          return events;
        }
        if (this.codeTicks === 0 && run >= 3 && this.atLineStart) {
          // 探测：语言名 + 换行 + 行首强特征思考标签（完整可见才判定）
          const probe = buf.slice(i + run).match(/^[ \t]*([A-Za-z0-9_-]{0,20})[ \t]*\r?\n[ \t]*(<\/?\s*[A-Za-z0-9_:\-\u4e00-\u9fa5]{1,20}\s*>)/);
          if (probe && isStrongThinkName(probe[2].replace(/<\/?\s*|\s*>$/g, ''))) {
            // 整个代码块 = 思考块：开围栏与内容都归 reasoning（不手动 emit，
            // 靠 inThinking=true 让后续 flushTo 顺带把围栏也归 reasoning）
            flushTo(i);
            this.inThinking = true;
            this.openedByFence = true;
            this.codeBlockThink = true;
            this.codeTicks = run;
            i += run;
            continue;
          }
          if (!probe && buf.length - i < 80) {
            flushTo(i);
            this.buf = buf.slice(i);
            return events;
          }
        }
        // 普通代码区：只跟踪状态，内容原样输出
        if (this.codeTicks === 0) this.codeTicks = run;
        else if (run === this.codeTicks) {
          this.codeTicks = 0;
          // 代码块结束：思考代码块的收尾围栏直接丢弃（seg 跳过，不输出）
          if (this.codeBlockThink) {
            this.codeBlockThink = false;
            this.inThinking = false;
            this.openedByFence = false;
            seg = i + run;
          }
        }
        for (let k = 0; k < run; k++) this._advanceLineState('`');
        i += run;
        continue;
      }

      // ② 标签：普通代码区内不判定；思考代码块（codeBlockThink）内允许配对关闭
      if (ch === '<' || ch === '[' || ch === '【' || ch === '［') {
        const tag = matchAngleTag(buf, i) || matchCnTag(buf, i);
        if (tag && tag.partial) {
          flushTo(i);
          this.buf = buf.slice(i);
          return events;
        }

        if (tag && (this.codeTicks === 0 || this.inThinking)) {
          const isOpen = tag.kind === 'open';

          if (isOpen) {
            // 开标签必须在"结构位置"（流开头 / 行首）；
            // 句中间出现的 <xxx> 多半是正文在讨论这个标签，不能当定界符。
            const structural = this.atLineStart || this.inThinking;
            if (structural) {
              if (this.inThinking) {
                this.droppedOrphans++;          // 嵌套开标签：丢掉定界符
              } else {
                flushTo(i);
                this.inThinking = true;
                this.openedByFence = false;
                seg = i + tag.len;
              }
              i += tag.len;
              this.atLineStart = false;
              continue;
            }
            // 非结构位置：按普通字符走，后面字符会正常输出
            this._advanceLineState('<');
            i += 1;
            continue;
          }

          // 闭标签：任意位置都接受（用于配对 / 清理孤立闭标签）
          if (this.inThinking) {
            flushTo(i);
            this.inThinking = false;
            seg = i + tag.len;
          } else {
            this.droppedOrphans++;            // 孤立闭标签：剥掉，不漏进正文
            flushTo(i);
            seg = i + tag.len;
          }
          i += tag.len;
          this.atLineStart = false;
          continue;
        }
      }

      this._advanceLineState(ch);
      i++;
    }

    const rest = buf.slice(seg);
    if (isPartialTokenTail(rest)) {
      const keep = Math.min(MAX_PARTIAL_HOLD, rest.length);
      const head = rest.slice(0, rest.length - keep);
      if (head) this._emit(events, this.inThinking, head);
      this.buf = rest.slice(rest.length - keep);
    } else {
      if (rest) this._emit(events, this.inThinking, rest);
      this.buf = '';
    }
    return events;
  }

  /** 流结束：残余按当前状态归属 */
  end(unclosedPolicy) {
    const events = [];
    const tail = this.buf;
    this.buf = '';
    if (tail) {
      const policy = unclosedPolicy || 'reasoning';
      const into = this.inThinking && policy === 'reasoning';
      this._emit(events, into, tail);
    }
    if (this.inThinking && this.stats) this.stats.unclosedThinking++;
    this.inThinking = false;
    this.openedByFence = false;
    this.openTags = [];
    this.atLineStart = true;
    this.codeTicks = 0;
    this.codeBlockThink = false;
    return events;
  }
}

module.exports = { ThinkSplitter, isThinkName, stripNamespace, THINK_NAMES, cleanReasoningText };
