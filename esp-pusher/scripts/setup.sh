#!/usr/bin/env bash
# One-shot setup + deploy for esp-pusher. Run from the esp-pusher folder on any Linux/macOS shell with Node 20+
# (a PC, GitHub Codespaces, or a Claude Code cloud session).
#
#   export CLOUDFLARE_API_TOKEN=...      # or run `npx wrangler login` first
#   export KAGGLE_USERNAME=...           # optional: asked interactively if missing
#   export KAGGLE_KEY=...                # KGAT_... token or legacy key; asked if missing
#   bash scripts/setup.sh                # add --rotate to generate new MCP/phone tokens
#
# It creates the R2 bucket, deploys the Worker, uploads all secrets in one `wrangler secret bulk` call and
# writes the two links you need (Claude connector URL, phone pairing link) to secrets.local.txt (gitignored).
set -euo pipefail
cd "$(dirname "$0")/.."

ROTATE=0; [[ "${1:-}" == "--rotate" ]] && ROTATE=1
OUT=secrets.local.txt
WR="npx --yes wrangler"

[[ -d node_modules ]] || npm ci --no-audit --no-fund

echo "› Checking Cloudflare login"
$WR whoami >/dev/null || { echo "Not logged in: export CLOUDFLARE_API_TOKEN or run 'npx wrangler login'"; exit 1; }

if grep -q '^\[\[r2_buckets\]\]' wrangler.toml; then
  echo "› R2 bucket"
  $WR r2 bucket create esp-pusher-builds 2>&1 | grep -vi "already exists" || true
else
  echo "› Storage: Durable Object SQLite (R2 not configured, nothing to create)"
fi

# Reuse tokens from a previous run unless --rotate.
old() { [[ -f "$OUT" ]] && grep -m1 "^$1=" "$OUT" | cut -d= -f2- || true; }
gen() { openssl rand -base64 33 | tr '+/' '-_' | tr -d '=\n'; }
MCP_TOKEN=$([[ $ROTATE == 0 ]] && old MCP_TOKEN || true); MCP_TOKEN=${MCP_TOKEN:-$(gen)}
PHONE_TOKEN=$([[ $ROTATE == 0 ]] && old PHONE_TOKEN || true); PHONE_TOKEN=${PHONE_TOKEN:-$(gen)}
UPLOAD_TOKEN_SECRET=$(old UPLOAD_TOKEN_SECRET); UPLOAD_TOKEN_SECRET=${UPLOAD_TOKEN_SECRET:-$(gen)}

if [[ -z "${KAGGLE_USERNAME:-}" ]]; then read -rp "Kaggle username: " KAGGLE_USERNAME; fi
if [[ -z "${KAGGLE_KEY:-}" ]]; then read -rsp "Kaggle API token (input hidden): " KAGGLE_KEY; echo; fi

echo "› Deploying Worker"
DEPLOY_LOG=$(mktemp)
$WR deploy 2>&1 | tee "$DEPLOY_LOG"
URL=$(grep -oE 'https://[a-zA-Z0-9.-]+\.workers\.dev' "$DEPLOY_LOG" | head -1 || true)
rm -f "$DEPLOY_LOG"
[[ -n "$URL" ]] || { echo "Could not find the workers.dev URL in the deploy output. If this is a new account, open Workers & Pages once in the dashboard to create your workers.dev subdomain, then re-run."; exit 1; }

echo "› Uploading secrets"
SECRETS=$(mktemp); chmod 600 "$SECRETS"
node -e 'const [m,p,u,ku,kk]=process.argv.slice(1);process.stdout.write(JSON.stringify({MCP_TOKEN:m,PHONE_TOKEN:p,UPLOAD_TOKEN_SECRET:u,KAGGLE_USERNAME:ku,KAGGLE_KEY:kk}))' \
  "$MCP_TOKEN" "$PHONE_TOKEN" "$UPLOAD_TOKEN_SECRET" "$KAGGLE_USERNAME" "$KAGGLE_KEY" > "$SECRETS"
$WR secret bulk "$SECRETS"
rm -f "$SECRETS"

umask 077
cat > "$OUT" <<EOF
# esp-pusher private values. Keep this file private; it is gitignored.
WORKER_URL=$URL
MCP_TOKEN=$MCP_TOKEN
PHONE_TOKEN=$PHONE_TOKEN
UPLOAD_TOKEN_SECRET=$UPLOAD_TOKEN_SECRET

# Claude > Settings > Connectors > Add custom connector > Remote MCP server URL:
CLAUDE_CONNECTOR_URL=$URL/mcp/$MCP_TOKEN

# Open this once on the phone in Chrome to pair it:
PHONE_PAIRING_LINK=$URL/#pair=$PHONE_TOKEN
EOF

echo "› Health check"
curl -fsS "$URL/api/health" && echo
echo
echo "Done. The connector URL and the phone pairing link are in $(pwd)/$OUT"
