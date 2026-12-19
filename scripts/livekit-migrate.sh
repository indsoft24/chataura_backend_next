#!/usr/bin/env bash
# Copy the whole LiveKit server (docker compose + livekit.yaml + nginx + TLS certs + firewall) from one VPS to
# a fresh Ubuntu VPS, start it there and test it. Run from the Mac:  bash livekit-migrate.sh <old-ssh-host> <new-ssh-host>
# Nothing changes for the app until rtc.chataura.in + turn.chataura.in (Cloudflare DNS, grey cloud) point to the new IP.
set -euo pipefail
OLD=${1:?old ssh host}; NEW=${2:?new ssh host}
SSH="ssh -o StrictHostKeyChecking=accept-new"

echo "== 1/5 install packages on $NEW"
$SSH "$NEW" 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq docker.io docker-compose-v2 nginx libnginx-mod-stream certbot python3-certbot-nginx ufw fail2ban >/dev/null && systemctl enable -q --now docker' </dev/null

echo "== 2/5 copy files $OLD -> $NEW"
$SSH "$OLD" 'tar czf - -C / var/www/livekit etc/nginx etc/letsencrypt var/www/html' | $SSH "$NEW" 'tar xzf - -C /'

echo "== 3/5 firewall"
$SSH "$NEW" 'for p in 22/tcp 80/tcp 443/tcp 7881/tcp 3478/udp 30000:40000/udp 50000:60000/udp; do ufw allow $p >/dev/null; done; ufw --force enable >/dev/null' </dev/null

echo "== 4/5 start nginx + livekit"
$SSH "$NEW" 'nginx -t -q && systemctl restart nginx && cd /var/www/livekit && docker compose pull -q && docker compose up -d' </dev/null

echo "== 5/5 test (talks to the new IP directly, DNS not needed)"
IP=$($SSH "$NEW" 'curl -s -4 ifconfig.me' </dev/null)
sleep 3
curl -sf --resolve rtc.chataura.in:443:"$IP" https://rtc.chataura.in/ && echo "  rtc API over TLS: OK"
echo | openssl s_client -connect "$IP":443 -servername turn.chataura.in 2>/dev/null | grep -q 'Verify return code: 0' && echo "  TURN TLS cert: OK"
$SSH "$NEW" 'docker ps --format "  {{.Names}} {{.Status}}"; docker logs livekit 2>&1 | grep -m1 -o "nodeIP[^,]*"' </dev/null
echo "Done. Cutover: in Cloudflare set rtc.chataura.in and turn.chataura.in A records to $IP. Keep $OLD running until rooms move over."
