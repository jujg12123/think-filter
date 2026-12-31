#!/bin/bash
# swap-to-v2.sh — 切换 8798 上跑的服务版本。
#
# 现在由 systemd 托管（think-filter.service），所以必须走 systemctl，
# 不能再用 kill + nohup：那样手动起的进程会被 systemd 的 Restart=always
# 再拉一个起来，两个进程抢 8798（历史上就这么打过架）。
#
# 用法:
#   ./swap-to-v2.sh            切到 v2（默认）
#   ./swap-to-v2.sh v1         切回 v1
set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR" || exit 1
NODE_BIN="${NODE_BIN:-$(command -v node)}"
mkdir -p logs

TARGET="${1:-v2}"
case "$TARGET" in
  v2) ENTRY=proxy2.js ;;
  v1) ENTRY=proxy.js ;;
  *) echo "用法: $0 [v2|v1]"; exit 2 ;;
esac

STAMP=$(date '+%F %T')
SVC=think-filter.service

echo "[$STAMP] === swap 开始 → $ENTRY ===" >> logs/swap.log

# 1) 改 ExecStart（幂等）
sudo sed -i "s|ExecStart=.*think-filter/proxy[0-9]*\.js|ExecStart=${NODE_BIN} ${SCRIPT_DIR}/${ENTRY}|" \
  /etc/systemd/system/${SVC}
sudo systemctl daemon-reload

# 2) 重启
sudo systemctl restart "$SVC"

# 3) 等它真正服务
set -a
# shellcheck disable=SC1091
. ./env
set +a
TOK="${AUTH_TOKEN:-}"

OK=0
for _ in $(seq 1 60); do
  sleep 0.2
  VER=$(curl -s -m 3 -H "Authorization: Bearer $TOK" http://127.0.0.1:8798/health 2>/dev/null \
        | grep -o '"version":[0-9]*' | cut -d: -f2)
  if [ "$TARGET" = "v1" ] && [ -n "$VER" ]; then OK=1; break; fi
  if [ "$VER" = "2" ] && [ "$TARGET" = "v2" ]; then OK=1; break; fi
done

PID=$(systemctl show "$SVC" -p MainPID --value 2>/dev/null)
if [ "$OK" = "1" ]; then
  echo "[$STAMP] $ENTRY 上线成功 pid=$PID" >> logs/swap.log
  echo "SWAP_OK entry=$ENTRY pid=$PID"
  exit 0
fi

echo "[$STAMP] $ENTRY 启动失败，状态：$(systemctl is-active "$SVC")" >> logs/swap.log
echo "SWAP_FAIL entry=$ENTRY state=$(systemctl is-active "$SVC")"
exit 1
