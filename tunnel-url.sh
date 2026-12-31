#!/bin/bash
# tunnel-url.sh — 查出当前 cloudflared quick tunnel 的公网地址并落到固定文件。
#
# 为什么要这个：quick tunnel 每次重启域名都会变（实测重启后
# amino-kelkoo-... 变成 jews-weeks-...，旧域名直接 000）。
# 任何写死域名的下游（dsh、new-api）都会跟着坏。
#
# 用法:
#   ./tunnel-url.sh          打印当前域名
#   ./tunnel-url.sh --write  打印并写入 state/tunnel-url.txt
set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR" || exit 1
mkdir -p state

# 从 systemd journal 里抓最近一次启动的域名
URL=$(journalctl -u think-filter-tunnel.service -n 200 --no-pager -q 2>/dev/null \
      | grep -oE "https://[a-z0-9-]+\.trycloudflare\.com" | tail -1)
# 读不到 journal 时退回 sudo
if [ -z "${URL:-}" ]; then
  URL=$(sudo -n journalctl -u think-filter-tunnel.service -n 200 --no-pager -q 2>/dev/null \
        | grep -oE "https://[a-z0-9-]+\.trycloudflare\.com" | tail -1)
fi

# 兜底：从进程参数/日志文件里找
if [ -z "${URL:-}" ]; then
  URL=$(grep -ohE "https://[a-z0-9-]+\.trycloudflare\.com" \
        /home/dsh/.dsh/web-restart.log /home/dsh/bazaarlink/state/cloudflared.log 2>/dev/null | tail -1)
fi

if [ -z "${URL:-}" ]; then
  echo "没找到隧道地址（服务在跑吗？systemctl status think-filter-tunnel）" >&2
  exit 1
fi

echo "$URL"
if [ "${1:-}" = "--write" ]; then
  echo "$URL" > state/tunnel-url.txt
  echo "已写入 state/tunnel-url.txt"
fi
