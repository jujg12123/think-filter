'use strict';

/*
 * guard.js — 退化循环闸门。
 * @author jujg12123
 *
 * 背景：上游模型偶尔会陷入"重复同一串 token"的退化（实测见过
 * <condition>Write</condition> <condition>Now</condition> … 无限循环，
 * 单次响应输出 4.6MB、耗时 8 分多钟）。代理原本只会老实转发，
 * 用户既看不到进度也停不下来。
 *
 * 做法：在滚动窗口里数"同一段 64 字节片段重复了多少次"，
 * 超过阈值就判定退化，让上层提前收尾。
 *
 * 为什么是 64 字节 + 24 次：正常输出里连续 24 个完全相同的 64 字节块
 * 几乎不可能出现（表格/代码重复也不会 64 字节全等），误判概率很低。
 */

const WINDOW = 8 * 1024;      // 只保留尾部 8KB 做检测
const NEEDLE = 64;            // 被检测的重复片段长度
const DEFAULT_MAX_REPEAT = 24; // 同一片段出现这么多次就判定退化
const CHECK_EVERY = 512;      // 每累积这么多字节检查一次，摊薄开销

class RepeatGuard {
  constructor(opts) {
    const o = opts || {};
    this.enabled = o.enabled !== false;
    this.maxRepeat = o.maxRepeat || DEFAULT_MAX_REPEAT;
    this.buf = '';
    this.sinceCheck = 0;
    this.total = 0;
    this.tripped = false;
    this.reason = '';
  }

  /** 喂入一段文本（content 与 reasoning 都要喂，退化可能发生在任一通道） */
  push(text) {
    if (!this.enabled || this.tripped || !text) return false;
    const byteLen = Buffer.byteLength(text, 'utf8');
    this.total += byteLen;
    this.buf += text;
    if (this.buf.length > WINDOW * 2) this.buf = this.buf.slice(-WINDOW);
    this.sinceCheck += byteLen;
    if (this.sinceCheck < CHECK_EVERY) return false;
    this.sinceCheck = 0;

    const win = this.buf.length > WINDOW ? this.buf.slice(-WINDOW) : this.buf;
    if (win.length < NEEDLE * this.maxRepeat) return false;

    const needle = win.slice(-NEEDLE);
    let count = 0;
    let idx = win.length - NEEDLE;
    while (idx >= 0) {
      idx = win.lastIndexOf(needle, idx);
      if (idx === -1) break;
      count++;
      if (count >= this.maxRepeat) break;
      idx -= 1;
    }
    if (count >= this.maxRepeat) {
      this.tripped = true;
      this.reason = `同一段 ${NEEDLE} 字符重复 ${count} 次（累计 ${this.total} UTF-8 字节）`;
      return true;
    }
    return false;
  }

  snapshot() {
    return { tripped: this.tripped, reason: this.reason, total: this.total };
  }
}

module.exports = { RepeatGuard, DEFAULT_MAX_REPEAT, NEEDLE };
