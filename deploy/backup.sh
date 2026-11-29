#!/bin/bash
# Database backups, run daily by launchd (com.molesenko.finreports-backup).
#   feedback DB (cannot be recreated): every day, keep 30
#   open-data DB (can be re-imported, but that takes long): weekly, keep 4
# Every dump is checked with pg_restore --list. Failures go to Telegram.
# Restore: pg_restore -p 5434 -d <db> --clean --if-exists <dump>
set -uo pipefail
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR" || exit 1
PG_BIN=/opt/homebrew/opt/postgresql@16/bin
DEST="${BACKUP_DIR:-$HOME/backups/finreports}"
LOG="$APP_DIR/var/backup.log"
mkdir -p "$DEST" "$APP_DIR/var"
envval() { grep -E "^$1=" .env 2>/dev/null | head -1 | cut -d= -f2-; }
TG_TOKEN="$(envval TELEGRAM_BOT_TOKEN)"; TG_CHAT="$(envval TELEGRAM_CHAT_ID)"
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" >> "$LOG"; }
fail() {
  log "FAILED: $*"
  [ -n "$TG_TOKEN" ] && [ -n "$TG_CHAT" ] && curl -s --max-time 10 -o /dev/null "https://api.telegram.org/bot$TG_TOKEN/sendMessage" \
    --data-urlencode "chat_id=$TG_CHAT" --data-urlencode "text=❌ finreports: бекап не вдався: $*"
  exit 1
}
stamp="$(date +%Y%m%d)"
# prune <keep> <paths…>: delete all but the newest <keep> (names sort by date). BSD-tool safe.
prune() {
  local keep="$1"; shift
  local n=$#; local i=0
  for p in "$@"; do i=$((i + 1)); [ $((n - i)) -ge "$keep" ] && rm -rf "$p" && log "pruned $(basename "$p")"; done
}

f="$DEST/feedback_$stamp.dump"
"$PG_BIN/pg_dump" -p 5434 -d finreports_feedback -Fc -f "$f.part" 2>> "$LOG" && mv "$f.part" "$f" || fail "feedback dump"
"$PG_BIN/pg_restore" --list "$f" > /dev/null 2>> "$LOG" || fail "feedback dump unreadable"
log "feedback: $(du -h "$f" | cut -f1)"
shopt -s nullglob
prune 30 "$DEST"/feedback_*.dump

if [ -z "$(find "$DEST" -maxdepth 1 -name 'data_*' -mtime -7 2>/dev/null)" ]; then
  d="$DEST/data_$stamp"
  rm -rf "$d.part"
  "$PG_BIN/pg_dump" -p 5434 -d fin_report_govua -Fd -j 4 -Z 6 -f "$d.part" 2>> "$LOG" && mv "$d.part" "$d" || fail "data dump"
  "$PG_BIN/pg_restore" --list "$d" > /dev/null 2>> "$LOG" || fail "data dump unreadable"
  log "data: $(du -sh "$d" | cut -f1)"
  dirs=(); for x in "$DEST"/data_*; do [[ "$x" == *.part ]] || dirs+=("$x"); done
  prune 4 "${dirs[@]}"
fi
exit 0
