#!/bin/bash
# Daily data.gov.ua check + import, run by launchd (com.molesenko.finreports-import).
# Cheap when nothing changed: one API call. Output goes to var/import.log (rotated at 5 MB).
set -uo pipefail
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR" || exit 1
export PATH="$HOME/.local/lib/node-v24.21.0/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
LOG="$APP_DIR/var/import.log"
mkdir -p "$APP_DIR/var"
if [ -f "$LOG" ] && [ "$(stat -f%z "$LOG")" -gt 5242880 ]; then
  rm -f "$LOG.3"; [ -f "$LOG.2" ] && mv "$LOG.2" "$LOG.3"; [ -f "$LOG.1" ] && mv "$LOG.1" "$LOG.2"; mv "$LOG" "$LOG.1"
fi
[ -f dist/importer/run.js ] || { echo "dist/ missing, skipping" >> "$LOG"; exit 0; }
node dist/importer/run.js "$@" >> "$LOG" 2>&1
