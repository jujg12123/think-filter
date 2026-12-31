#!/bin/bash
# healthcheck.sh — 上游健康探针 + 日志记录
# 用法: ./healthcheck.sh           单次探测，结果写入 state/upstream-health.log
# crontab: */5 * * * * cd /home/dsh/think-filter && ./healthcheck.sh >> /dev/null 2>&1
set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR" || exit 1
mkdir -p state

# 载入配置
set -a
# shellcheck disable=SC1091
. ./env
set +a

K="${UPSTREAM_KEY:-}"
BASE="${UPSTREAM_BASE:-http://127.0.0.1:8798/v1}"
MODEL="${HEALTHCHECK_MODEL:-deepseek-v4.1-flash}"
STAMP=$(date '+%F %T')
LOG=state/upstream-health.log

# 探测：/models 快检 + 最小 chat 实测
HTTP_CODE=$(curl -s -o /tmp/tf-hc.json -w "%{http_code}" -m 20 \
  -H "Authorization: Bearer $K" \
  "$BASE/models" 2>/dev/null)

if [ "$HTTP_CODE" = "200" ]; then
  # 再测一个最小 chat（能反映推理后端是否正常）
  CHAT_CODE=$(curl -s -o /tmp/tf-hc2.json -w "%{http_code}" -m 45 \
    -H "Authorization: Bearer $K" -H "Content-Type: application/json" \
    -d "{\"model\":\"$MODEL\",\"max_tokens\":8,\"messages\":[{\"role\":\"user\",\"content\":\"ok\"}]}" \
    "$BASE/chat/completions" 2>/dev/null)
  if [ "$CHAT_CODE" = "200" ]; then
    echo "$STAMP UP ok (models=200 chat=200)" >> "$LOG"
    exit 0
  else
    echo "$STAMP UP_DEGRADED (models=200 chat=$CHAT_CODE)" >> "$LOG"
    exit 2
  fi
else
  echo "$STAMP DOWN (models=$HTTP_CODE)" >> "$LOG"
  exit 1
fi