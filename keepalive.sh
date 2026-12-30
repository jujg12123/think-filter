#!/bin/bash
# keepalive.sh — 已废弃，保留仅为兼容。
#
# 服务现在由 systemd 托管（think-filter.service，Restart=always），
# 挂了会自动拉起，不需要这个脚本。而且它手动 nohup 起的进程会和
# systemd 抢 8798 端口（历史上打过架）。
#
# 想保活请用 systemd：
#   systemctl is-enabled think-filter.service   # 应显示 enabled
#   systemctl status think-filter.service
echo "keepalive.sh 已废弃：服务由 systemd 托管，见 README 的「跑起来」一节" >&2
echo "检查状态: systemctl status think-filter.service" >&2
exit 1
