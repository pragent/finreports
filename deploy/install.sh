#!/bin/bash
# One-time setup on the server (Mac mini), run from a clone of the repo:
#   git clone https://github.com/<owner>/finreports.git ~/apps/finreports
#   ~/apps/finreports/deploy/install.sh
# Creates .env if missing, installs the two launchd agents, and runs the first deploy.
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
AGENTS="$HOME/Library/LaunchAgents"
NODE_BIN="$HOME/.local/lib/node-v24.21.0/bin"
mkdir -p "$APP_DIR/var" "$AGENTS"

if [ ! -f "$APP_DIR/.env" ]; then
  cat > "$APP_DIR/.env" <<EOF
DATABASE_URL=postgres://finreports_ro@localhost:5434/fin_report_govua
ADMIN_DATABASE_URL=postgres://$(whoami)@localhost:5434/fin_report_govua
HOST=127.0.0.1
PORT=3100
PUBLIC_BASE_URL=https://finreports.molesenko.com
RATE_LIMIT_PER_MIN=120
DB_POOL_MAX=5
QUERY_TIMEOUT_MS=15000
FEEDBACK_IP_SALT=$(openssl rand -hex 16)
# Telegram notifications about new feedback (optional)
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
EOF
  chmod 600 "$APP_DIR/.env"
  echo "created $APP_DIR/.env"
fi

for name in com.molesenko.finreports com.molesenko.finreports-update com.molesenko.finreports-import; do
  sed -e "s#__APP_DIR__#$APP_DIR#g" -e "s#__NODE_BIN__#$NODE_BIN#g" -e "s#__HOME__#$HOME#g" \
    "$APP_DIR/deploy/launchd/$name.plist" > "$AGENTS/$name.plist"
  launchctl bootout "gui/$(id -u)/$name" 2>/dev/null || true
done

# First deploy builds dist/ and then loads + starts the service agent itself.
if "$APP_DIR/deploy/update.sh" --force; then echo "first deploy OK"; else echo "first deploy FAILED, see var/deploy.log"; fi

launchctl bootstrap "gui/$(id -u)" "$AGENTS/com.molesenko.finreports-update.plist"
launchctl bootstrap "gui/$(id -u)" "$AGENTS/com.molesenko.finreports-import.plist"
echo "installed; deploy log: $APP_DIR/var/deploy.log"
