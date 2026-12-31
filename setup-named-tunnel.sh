#!/bin/bash
# setup-named-tunnel.sh — 绑定 Cloudflare named tunnel（一次性配置）
# 前置：CLOUDFLARE_API_TOKEN 已有 "Account > Cloudflare Tunnel > Edit" 权限
set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR" || exit 1

TOKEN="${CLOUDFLARE_API_TOKEN:?请设置 CLOUDFLARE_API_TOKEN}"
ACCOUNT="${CLOUDFLARE_ACCOUNT_ID:?请设置 CLOUDFLARE_ACCOUNT_ID}"
ZONE="${CLOUDFLARE_ZONE_ID:?请设置 CLOUDFLARE_ZONE_ID}"
DOMAIN="${TUNNEL_DOMAIN:?请设置 TUNNEL_DOMAIN，例如 export TUNNEL_DOMAIN=api.example.com}"
TUNNEL_NAME="think-filter"
STAMP=$(date '+%F %T')
LOG=state/named-tunnel.log

echo "[$STAMP] === named tunnel 配置开始 ===" | tee -a "$LOG"

# 1) 创建 named tunnel
echo "[$STAMP] 1/4 创建 tunnel..." | tee -a "$LOG"
RESP=$(curl -s -m 30 -X POST "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/cfd_tunnel" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"name\":\"$TUNNEL_NAME\",\"config_src\":\"cloudflare\"}")
TUNNEL_ID=$(echo "$RESP" | python3 -c "
import json,sys
d=json.load(sys.stdin)
if d.get('success') and d.get('result'):
    print(d['result']['id'])
else:
    print('ERR:' + json.dumps(d.get('errors')))
")
if [ -z "$TUNNEL_ID" ] || [ "${TUNNEL_ID:0:4}" = "ERR:" ]; then
  echo "[$STAMP] ❌ 创建失败: $TUNNEL_ID" | tee -a "$LOG"
  echo "$RESP" | head -c 300 >> "$LOG"
  exit 1
fi
echo "[$STAMP] ✅ tunnel id: $TUNNEL_ID" | tee -a "$LOG"

# 2) 建 DNS 记录（CNAME 子域 → tunnel）
echo "[$STAMP] 2/4 创建 DNS 记录..." | tee -a "$LOG"
curl -s -m 30 -X POST "https://api.cloudflare.com/client/v4/zones/$ZONE/dns_records" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"type\":\"CNAME\",\"name\":\"$DOMAIN\",\"content\":\"$TUNNEL_ID.cfargotunnel.com\",\"proxied\":true}" \
  | python3 -c "
import json,sys
d=json.load(sys.stdin)
if d.get('success'):
    print('✅ DNS 记录已创建:', d['result']['name'], '→', d['result']['content'])
else:
    print('❌ DNS 失败:', d.get('errors'))
" | tee -a "$LOG"

# 3) 保存 tunnel 凭证（cloudflared 运行需要）
echo "[$STAMP] 3/4 保存凭证..." | tee -a "$LOG"
mkdir -p ~/.cloudflared
# 用 API 拿 tunnel token
TTOKEN=$(curl -s -m 30 "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/cfd_tunnel/$TUNNEL_ID/token" \
  -H "Authorization: Bearer $TOKEN" | python3 -c "
import json,sys
d=json.load(sys.stdin)
print(d.get('result',''))")
if [ -n "$TTOKEN" ]; then
  echo "$TTOKEN" > ~/.cloudflared/think-filter.token
  chmod 600 ~/.cloudflared/think-filter.token
  echo "[$STAMP] ✅ 凭证已存 (~/.cloudflared/think-filter.token)" | tee -a "$LOG"
else
  echo "[$STAMP] ⚠️ 未拿到 token，尝试 cert.pem 方式" | tee -a "$LOG"
fi

# 4) 更新 systemd 服务
echo "[$STAMP] 4/4 更新 systemd 服务..." | tee -a "$LOG"
if [ -f ~/.cloudflared/think-filter.token ]; then
  sudo tee /etc/systemd/system/think-filter-tunnel.service > /dev/null <<EOF
[Unit]
Description=Cloudflare named tunnel for Think Filter (${DOMAIN})
After=network-online.target think-filter.service
Wants=network-online.target

[Service]
Type=simple
User=${TUNNEL_USER:-$(id -un)}
Group=${TUNNEL_GROUP:-$(id -gn)}
ExecStart=${CLOUDFLARED_BIN:-$(command -v cloudflared || echo /usr/local/bin/cloudflared)} tunnel --no-autoupdate run --token \$(cat $HOME/.cloudflared/think-filter.token)
Restart=always
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF
  sudo systemctl daemon-reload
  sudo systemctl restart think-filter-tunnel.service
  echo "[$STAMP] ✅ systemd 已更新并重启" | tee -a "$LOG"
else
  echo "[$STAMP] ❌ 凭证缺失，systemd 未更新" | tee -a "$LOG"
  exit 1
fi

# 5) 验证
echo "[$STAMP] 5/5 验证..." | tee -a "$LOG"
sleep 8
for i in 1 2 3 4 5; do
  CODE=$(curl -s -o /dev/null -w "%{http_code}" -m 15 "https://$DOMAIN/health")
  echo "[$STAMP] 尝试 $i: https://$DOMAIN/health → $CODE" | tee -a "$LOG"
  [ "$CODE" = "200" ] && break
  sleep 5
done

echo "[$STAMP] === 完成。公网地址: https://$DOMAIN ===" | tee -a "$LOG"
echo "$DOMAIN" > state/tunnel-url.txt