#!/bin/bash
# test.sh — 全部离线回归，不出网。改完代码先跑这个。
set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
cd "$SCRIPT_DIR" || exit 1
rc=0

echo "===== JS 语法检查 ====="
for f in proxy2.js lib/*.js selftest*.js; do
  "$NODE_BIN" --check "$f" || rc=1
done
echo

echo "===== 重试策略单测 ====="
"$NODE_BIN" selftest_retry.js || rc=1
echo

echo "===== 修复与边界回归单测 ====="
"$NODE_BIN" selftest_fixes.js || rc=1
echo

echo "===== 性能/解压/熔断/可观测单测 ====="
"$NODE_BIN" selftest_perf.js || rc=1
echo

if [ -f "probe/fixtures.json" ]; then
  echo "===== chat /completions 回放 ====="
  "$NODE_BIN" selftest.js || rc=1
  echo
else
  echo "[skip] 缺少 probe/fixtures.json，跳过 chat 回放（如需运行请自行提供脱敏 fixture）"
fi

if [ -f "probe/responses_fixtures.json" ]; then
  echo "===== responses 事件回放 ====="
  "$NODE_BIN" selftest_responses.js || rc=1
  echo
else
  echo "[skip] 缺少 probe/responses_fixtures.json，跳过 responses 回放（如需运行请自行提供脱敏 fixture）"
fi

if [ "$rc" = "0" ]; then echo "全部通过"; else echo "有失败项"; fi
exit $rc
