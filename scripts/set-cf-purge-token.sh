#!/usr/bin/env bash
# Run on YOUR Mac. Saves a Cloudflare "Cache Purge only" token on the VPS in a root-only file.
# The token is typed hidden, never printed, never goes through chat.
# That token can only clear Cloudflare's cached copy of a URL; it cannot delete or change any file in R2.
set -euo pipefail

REMOTE_FILE="/etc/chataura/cf-purge.env"

read -r -p "Zone ID of chataura.in (Cloudflare > chataura.in > Overview, right side): " ZONE_ID
read -r -s -p "Cache Purge API token (hidden): " TOKEN; echo

[[ "$ZONE_ID" =~ ^[0-9a-f]{32}$ ]] || { echo "Zone ID should be 32 letters/digits (0-9, a-f). Nothing saved."; exit 1; }
[ -n "$TOKEN" ] || { echo "empty token, nothing saved"; exit 1; }

# check the token is active before saving it
ok=$(curl -s -H "Authorization: Bearer $TOKEN" https://api.cloudflare.com/client/v4/user/tokens/verify \
  | grep -o '"status":"active"' || true)
[ -n "$ok" ] || { unset TOKEN; echo "Cloudflare says this token is not active. Nothing saved."; exit 1; }

printf 'CF_ZONE_ID=%s\nCF_PURGE_TOKEN=%s\n' "$ZONE_ID" "$TOKEN" \
  | ssh chataura-vps "mkdir -p /etc/chataura && chmod 700 /etc/chataura && umask 077 && cat > $REMOTE_FILE && chmod 600 $REMOTE_FILE && echo saved: \$(stat -c '%a %U' $REMOTE_FILE)"

unset TOKEN
echo "Done. Tell Claude: cf purge token saved."
