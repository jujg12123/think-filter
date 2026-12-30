#!/bin/bash
# test.sh — 全部离线回归，不出网。改完代码先跑这个。
set -u
cd /home/dsh/think-filter || exit 1
rc=0
echo "===== chat /completions 回放 ====="
node selftest.js || rc=1
echo
echo "===== responses 事件回放 ====="
node selftest_responses.js || rc=1
echo
if [ "$rc" = "0" ]; then echo "全部通过"; else echo "有失败项"; fi
exit $rc
