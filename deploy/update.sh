#!/bin/bash
# Pull-based auto-deploy, run every few minutes by launchd (com.molesenko.finreports-update).
#
# Deploys the newest git tag matching v*. Steps: checkout tag → npm ci → build → migrate →
# test → restart service → health check on /health (must report the new version).
# If anything after checkout fails, it rolls code back to the previously deployed tag and
# restarts that. Migrations are not rolled back: keep them additive.
#
# Usage: deploy/update.sh            # deploy newest tag if it isn't deployed yet
#        deploy/update.sh --force    # redeploy newest tag even if already deployed
set -uo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR" || exit 1
export PATH="$HOME/.local/lib/node-v24.21.0/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"

VAR="$APP_DIR/var"
LOG="$VAR/deploy.log"
STATE="$VAR/deployed_tag"
LOCK="$VAR/deploy.lock"
LABEL="com.molesenko.finreports"
mkdir -p "$VAR"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" >> "$LOG"; }

# Keep the log bounded (5 MB, 3 rotations); also rotate the service logs.
for f in "$LOG" "$VAR/app.out.log" "$VAR/app.err.log"; do
  if [ -f "$f" ] && [ "$(stat -f%z "$f")" -gt 5242880 ]; then
    rm -f "$f.3"; [ -f "$f.2" ] && mv "$f.2" "$f.3"; [ -f "$f.1" ] && mv "$f.1" "$f.2"; mv "$f" "$f.1"
  fi
done

if ! mkdir "$LOCK" 2>/dev/null; then
  # Stale lock (older than 30 min) from a crashed run.
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +30 2>/dev/null)" ]; then rmdir "$LOCK"; mkdir "$LOCK" || exit 0; else exit 0; fi
fi
trap 'rmdir "$LOCK" 2>/dev/null' EXIT

if ! git fetch --tags --prune --prune-tags --quiet origin 2>>"$LOG"; then
  log "git fetch failed (offline?)"; exit 0
fi

latest="$(git tag -l 'v*' --sort=-v:refname | head -1)"
current="$(cat "$STATE" 2>/dev/null || echo none)"
[ -z "$latest" ] && exit 0
if [ "$latest" = "$current" ] && [ "${1:-}" != "--force" ]; then exit 0; fi

log "=== deploying $latest (current: $current) ==="

build() {
  npm ci --no-audit --no-fund >>"$LOG" 2>&1 &&
  npm run build >>"$LOG" 2>&1
}

# bootout is asynchronous: wait until launchd has really unloaded the job
unload() {
  local i
  launchctl bootout "$1" >>"$LOG" 2>&1 || true
  for i in $(seq 1 20); do launchctl print "$1" >/dev/null 2>&1 || return 0; sleep 0.5; done
  log "warning: $1 still loaded after bootout"
}

restart() {
  local domain="gui/$(id -u)"
  if [ "${APP_AGENT_CHANGED:-0}" = 1 ]; then unload "$domain/$LABEL"; APP_AGENT_CHANGED=0; fi
  if ! launchctl print "$domain/$LABEL" >/dev/null 2>&1; then
    launchctl bootstrap "$domain" "$HOME/Library/LaunchAgents/$LABEL.plist" >>"$LOG" 2>&1 || return 1
  fi
  launchctl kickstart -k "$domain/$LABEL" >>"$LOG" 2>&1
}

# Install / refresh the launchd agents from deploy/launchd (except this updater itself), so
# new or changed agents (watchdog, backups, service flags) reach the server with a release.
sync_agents() {
  local domain="gui/$(id -u)" node_bin="$HOME/.local/lib/node-v24.21.0/bin" tpl name dst tmp
  for tpl in "$APP_DIR"/deploy/launchd/*.plist; do
    name="$(basename "$tpl" .plist)"
    [ "$name" = "com.molesenko.finreports-update" ] && continue
    dst="$HOME/Library/LaunchAgents/$name.plist"; tmp="$VAR/$name.plist.new"
    sed -e "s#__APP_DIR__#$APP_DIR#g" -e "s#__NODE_BIN__#$node_bin#g" -e "s#__HOME__#$HOME#g" "$tpl" > "$tmp"
    if cmp -s "$tmp" "$dst"; then rm -f "$tmp"; continue; fi
    mv "$tmp" "$dst"
    if [ "$name" = "$LABEL" ]; then
      APP_AGENT_CHANGED=1 # reloaded by restart(), right before the new code starts
    else
      unload "$domain/$name"
      launchctl bootstrap "$domain" "$dst" >>"$LOG" 2>&1
    fi
    log "agent $name installed/updated"
  done
}

healthy() {
  local want="${1#v}" i body
  for i in $(seq 1 30); do
    body="$(curl -fsS --max-time 2 "http://127.0.0.1:${PORT:-3100}/health" 2>/dev/null || true)"
    if echo "$body" | grep -qE '"status":"(ok|degraded)"' && echo "$body" | grep -q "\"version\":\"$want\""; then return 0; fi
    sleep 1
  done
  log "health check failed, last response: ${body:-none}"
  return 1
}

# shellcheck disable=SC1091
[ -f .env ] && PORT="$(grep -E '^PORT=' .env | cut -d= -f2)"

if git checkout --quiet --force --detach "$latest" 2>>"$LOG" &&
   build &&
   npm run migrate >>"$LOG" 2>&1 &&
   npm test >>"$LOG" 2>&1 &&
   sync_agents &&
   restart &&
   healthy "$latest"; then
  echo "$latest" > "$STATE"
  log "deployed $latest OK"
  npm audit --omit=dev --audit-level=high >>"$LOG" 2>&1 || log "npm audit reports vulnerabilities (see above)"
  exit 0
fi

log "deploy of $latest FAILED, rolling back to $current"
if [ "$current" != "none" ]; then
  git checkout --quiet --force --detach "$current" >>"$LOG" 2>&1 && build && restart && healthy "$current" \
    && log "rolled back to $current" || log "ROLLBACK FAILED: service may be down"
fi
exit 1
