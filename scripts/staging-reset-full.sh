#!/bin/bash
# Resets THIS box to be a full mirror of production: code AND data. Staging's
# current data is backed up first (see ~/staging-backups/), so this is itself
# undoable, but note that any tenant data that only ever existed on staging
# (e.g. a beta tenant that was never created on production) is overwritten.
# Use staging-reset-code.sh instead if you just want the build rolled back
# without touching data.
#
# One-time setup this depends on: staging's own SSH key (~/.ssh/id_ed25519 or
# similar) must be added to production's ~/.ssh/authorized_keys, so this box
# can pull data from production over rsync without a password.
#
# Usage:
#   PROD_URL=https://app.weevnet.com \
#   PROD_SSH_HOST=ubuntu@<production-ip> \
#   ./scripts/staging-reset-full.sh
set -euo pipefail

PROD_URL="${PROD_URL:-https://app.weevnet.com}"
PROD_SSH_HOST="${PROD_SSH_HOST:?Set PROD_SSH_HOST to user@host for production, e.g. ubuntu@129.153.39.62}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TS=$(date +%Y%m%d%H%M%S)

echo "Backing up staging's current data to ~/staging-backups/pre-reset-$TS.tar.gz ..."
mkdir -p ~/staging-backups
tar -czf ~/staging-backups/pre-reset-"$TS".tar.gz \
  -C "$(dirname "$REPO_DIR")" "$(basename "$REPO_DIR")/data" \
  -C ~ craftium-multitenant-data 2>/dev/null || true

echo "Stopping staging processes..."
pm2 stop craftium craftium-mt 2>/dev/null || true

echo "Asking $PROD_URL which commit it's running..."
PROD_COMMIT=$(curl -fsS "$PROD_URL/api/meta/version" | node -e "
let d='';
process.stdin.on('data', c => d += c);
process.stdin.on('end', () => {
  const commit = JSON.parse(d).commit;
  if (!commit) { console.error('Production did not report a commit hash.'); process.exit(1); }
  process.stdout.write(commit);
});
")

echo "Resetting code to commit $PROD_COMMIT ..."
cd "$REPO_DIR"
git fetch origin
git reset --hard "$PROD_COMMIT"
npm install --omit=dev
git checkout -- package-lock.json 2>/dev/null || true

echo "Pulling fresh data from production..."
rsync -az --delete -e ssh "$PROD_SSH_HOST:$REPO_DIR/data/" "$REPO_DIR/data/"
rsync -az --delete -e ssh "$PROD_SSH_HOST:~/craftium-multitenant-data/" ~/craftium-multitenant-data/

echo "Restarting staging processes..."
pm2 start craftium craftium-mt 2>/dev/null || pm2 restart craftium craftium-mt

echo "Done. Staging now fully mirrors production ($PROD_COMMIT), code and data."
echo "Previous staging data backed up at ~/staging-backups/pre-reset-$TS.tar.gz"
