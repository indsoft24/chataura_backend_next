#!/usr/bin/env bash
# Clears Cloudflare's cached copy of exact cdn.chataura.in URLs, so a file replaced in R2 shows at once.
# Installed on the VPS as /usr/local/bin/cdn-purge (root only).
#
#   cdn-purge URL...          check only: shows what each URL serves now, purges NOTHING
#   cdn-purge --yes URL...    purge (only after the owner has approved these exact URLs)
#
# Safety: only https://cdn.chataura.in/... URLs, no wildcards, at most 30 per run, never "purge everything".
# It never deletes or changes a file in R2 (the token cannot either). Every purge is logged.
set -euo pipefail

ENV_FILE=/etc/chataura/cf-purge.env
LOG=/var/log/chataura/cdn-purge.log
YES=0
[ "${1:-}" = "--yes" ] && { YES=1; shift; }
[ $# -ge 1 ] || { sed -n '2,10p' "$0"; exit 1; }
[ $# -le 30 ] || { echo "max 30 URLs per run"; exit 1; }

for u in "$@"; do
  [[ "$u" =~ ^https://cdn\.chataura\.in/[A-Za-z0-9._/-]+$ ]] || { echo "refused (not an exact cdn.chataura.in file URL): $u"; exit 1; }
done

show() {  # what the CDN serves now
  for u in "$@"; do
    curl -s -o /dev/null -D - "$u" | tr -d '\r' | awk -v u="$u" '
      NR==1{st=$2} tolower($1)=="content-length:"{len=$2} tolower($1)=="cf-cache-status:"{cs=$2} tolower($1)=="age:"{age=$2}
      END{printf "  %s  http=%s size=%s cache=%s age=%ss\n", u, st, len, cs, (age==""?"-":age)}'
  done
}

echo "Now served:"; show "$@"
if [ $YES -ne 1 ]; then echo "Check only. Nothing purged. Run again with --yes after approval."; exit 0; fi

# shellcheck disable=SC1090
. "$ENV_FILE"
files=$(printf '%s\n' "$@" | jq -R . | jq -sc '{files: .}')
resp=$(curl -s -X POST "https://api.cloudflare.com/client/v4/zones/$CF_ZONE_ID/purge_cache" \
  -H "Authorization: Bearer $CF_PURGE_TOKEN" -H "Content-Type: application/json" --data "$files")
ok=$(echo "$resp" | jq -r '.success')
echo "$(date -Is) purge success=$ok by=${SUDO_USER:-$USER} urls=$*" >> "$LOG"
[ "$ok" = "true" ] || { echo "Cloudflare refused: $(echo "$resp" | jq -c '.errors')"; exit 1; }
sleep 3
echo "Purged. Served after purge:"; show "$@"
