#!/usr/bin/env bash
# Run on YOUR Mac: ./scripts/set-integrity-key.sh ~/Downloads/chataura-e67e6-XXXX.json
# Copies the Play Integrity service-account key to the VPS (readable only by the container user) and deletes the local copy.
# The key never goes through chat and is never printed.
set -euo pipefail
KEY="${1:?usage: $0 path/to/key.json}"
[ -f "$KEY" ] || { echo "file not found: $KEY"; exit 1; }
grep -q '"type": *"service_account"' "$KEY" || { echo "this does not look like a service-account key"; exit 1; }
REMOTE=/var/www/chataura_backend_next/secrets/play-integrity.json
ssh chataura-vps "umask 077 && cat > $REMOTE && chown 1000:1000 $REMOTE && chmod 600 $REMOTE && echo saved: \$(stat -c '%a %u:%g %s bytes' $REMOTE)" < "$KEY"
rm -P "$KEY" 2>/dev/null || rm "$KEY"
echo "Done, local copy removed. Tell Claude: integrity key saved."
