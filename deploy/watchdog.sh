#!/bin/bash
# Watchdog, run every minute by launchd (com.molesenko.finreports-watchdog).
#
# launchd's KeepAlive already restarts a process that exits. This catches the cases it can't:
# a process that is alive but stuck, a database that stopped answering, Caddy not serving the
# public site. After 3 failed checks in a row it restarts the component and posts to Telegram;
# it posts again when the component recovers. Also warns when the disk is >90% full.
set -uo pipefail
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR" || exit 1
export PATH="/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
VAR="$APP_DIR/var"; mkdir -p "$VAR"
STATE="$VAR/watchdog.state"; LOG="$VAR/watchdog.log"
UID_DOMAIN="gui/$(id -u)"
PG_BIN=/opt/homebrew/opt/postgresql@16/bin
envval() { grep -E "^$1=" .env 2>/dev/null | head -1 | cut -d= -f2-; }
PORT="$(envval PORT)"; PORT="${PORT:-3100}"
HOST_PUBLIC="$(envval PUBLIC_BASE_URL | sed -E 's#^https?://##; s#/.*$##')"
TG_TOKEN="$(envval TELEGRAM_BOT_TOKEN)"; TG_CHAT="$(envval TELEGRAM_CHAT_ID)"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" >> "$LOG"; }
notify() {
  log "notify: $*"
  [ -n "$TG_TOKEN" ] && [ -n "$TG_CHAT" ] || return 0
  curl -s --max-time 10 -o /dev/null "https://api.telegram.org/bot$TG_TOKEN/sendMessage" \
    --data-urlencode "chat_id=$TG_CHAT" --data-urlencode "text=$*" || true
}
get() { grep -E "^$1=" "$STATE" 2>/dev/null | cut -d= -f2-; }
set_state() { touch "$STATE"; grep -vE "^$1=" "$STATE" > "$STATE.tmp" 2>/dev/null; echo "$1=$2" >> "$STATE.tmp"; mv "$STATE.tmp" "$STATE"; }

# check <name> <command…>: track consecutive failures; returns 0 when the restart threshold is hit
check() {
  local name="$1"; shift
  local fails; fails="$(get "$name.fails")"; fails="${fails:-0}"
  if "$@" >/dev/null 2>&1; then
    if [ "$(get "$name.alerted")" = "1" ]; then notify "✅ finreports: $name знову працює"; set_state "$name.alerted" 0; fi
    set_state "$name.fails" 0
    return 1
  fi
  fails=$((fails + 1)); set_state "$name.fails" "$fails"
  log "$name check failed ($fails)"
  [ "$fails" -eq 3 ] || [ "$fails" -gt 3 ] && [ $(( (fails - 3) % 10 )) -eq 0 ]
}

restart() { log "restarting $1"; launchctl kickstart -k "$UID_DOMAIN/$1" >> "$LOG" 2>&1; }

# 1. App process answers at all (liveness)
if check app curl -fsS --max-time 5 "http://127.0.0.1:$PORT/health/live"; then
  restart com.molesenko.finreports
  notify "⚠️ finreports: застосунок не відповідав 3 хв, перезапущено"; set_state app.alerted 1
fi

# 2. Database (the instance the app reads)
if check postgres "$PG_BIN/pg_isready" -q -h localhost -p 5434; then
  restart sh.brew.postgresql@16
  notify "⚠️ finreports: PostgreSQL (5434) не відповідав 3 хв, перезапущено"; set_state postgres.alerted 1
fi

# 3. Caddy itself (TLS + routing), independent of the app: /caddy-health is answered by Caddy
#    (200; 401 from the keyless pre-filter is fine too), so a hung app never makes Caddy look down.
#    502/503/504 or no answer means Caddy is not serving.
caddy_ok() {
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 --resolve "$HOST_PUBLIC:443:127.0.0.1" "https://$HOST_PUBLIC/caddy-health")"
  [ "$code" = "200" ] || [ "$code" = "401" ]
}
if [ -n "$HOST_PUBLIC" ] && check caddy caddy_ok; then
  restart sh.brew.caddy
  notify "⚠️ finreports: Caddy не віддавав https://$HOST_PUBLIC 3 хв, перезапущено"; set_state caddy.alerted 1
fi

# 4. Disk space (once a day)
used="$(df -P / | awk 'NR==2 {gsub("%","",$5); print $5}')"
if [ "${used:-0}" -ge 90 ] && [ "$(get disk.day)" != "$(date +%F)" ]; then
  notify "⚠️ finreports: диск заповнений на ${used}%"; set_state disk.day "$(date +%F)"
fi

# keep the log small
if [ -f "$LOG" ] && [ "$(stat -f%z "$LOG")" -gt 2097152 ]; then mv "$LOG" "$LOG.1"; fi
exit 0
