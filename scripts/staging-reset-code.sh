#!/bin/bash
# Resets THIS box's code to the exact commit production is currently running,
# leaving all local data untouched. Run this ON the staging server.
#
# Usage: PROD_URL=https://app.weevnet.com ./scripts/staging-reset-code.sh
set -euo pipefail

PROD_URL="${PROD_URL:-https://app.weevnet.com}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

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

echo "Production is on commit $PROD_COMMIT"
cd "$REPO_DIR"
git fetch origin
git reset --hard "$PROD_COMMIT"
npm install --omit=dev
git checkout -- package-lock.json 2>/dev/null || true

echo "Restarting staging processes..."
pm2 restart craftium craftium-mt 2>/dev/null || echo "(no pm2 processes named craftium/craftium-mt found to restart — restart staging manually)"

echo "Done. Staging's code now matches production ($PROD_COMMIT). Data was left alone."
