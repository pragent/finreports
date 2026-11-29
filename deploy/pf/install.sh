#!/bin/bash
# Install the pf connection-flood protection on the Mac mini. Needs root:
#   sudo ~/apps/finreports/deploy/pf/install.sh
# Idempotent. Undo with deploy/pf/uninstall.sh. macOS updates can rewrite /etc/pf.conf:
# re-run this script after a major update (it checks and fixes).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
DIR="$(cd "$(dirname "$0")" && pwd)"

install -m 644 "$DIR/finreports.anchor" /etc/pf.anchors/finreports
if ! grep -q 'anchor "finreports"' /etc/pf.conf; then
  cp /etc/pf.conf "/etc/pf.conf.bak.$(date +%Y%m%d-%H%M%S)"
  printf '\n# finreports: connection flood protection (deploy/pf)\nanchor "finreports"\nload anchor "finreports" from "/etc/pf.anchors/finreports"\n' >> /etc/pf.conf
fi
pfctl -nf /etc/pf.conf            # syntax check of the whole config before touching anything
pfctl -f /etc/pf.conf 2>/dev/null
pfctl -E 2>/dev/null || true

# Enable pf at boot (macOS leaves it off) and expire blocked addresses after 1 hour.
cat > /Library/LaunchDaemons/com.molesenko.pf.plist <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.molesenko.pf</string>
  <key>ProgramArguments</key><array><string>/sbin/pfctl</string><string>-E</string><string>-f</string><string>/etc/pf.conf</string></array>
  <key>RunAtLoad</key><true/>
</dict></plist>
PL
cat > /Library/LaunchDaemons/com.molesenko.pf-expire.plist <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.molesenko.pf-expire</string>
  <key>ProgramArguments</key><array><string>/sbin/pfctl</string><string>-a</string><string>finreports</string><string>-t</string><string>fr_abusers</string><string>-T</string><string>expire</string><string>3600</string></array>
  <key>StartInterval</key><integer>300</integer>
</dict></plist>
PL
for d in com.molesenko.pf com.molesenko.pf-expire; do
  chmod 644 "/Library/LaunchDaemons/$d.plist"
  launchctl bootout "system/$d" 2>/dev/null || true
  launchctl bootstrap system "/Library/LaunchDaemons/$d.plist"
done

echo "pf: $(pfctl -s info 2>/dev/null | head -1)"
pfctl -a finreports -s rules 2>/dev/null
echo "blocked now: $(pfctl -a finreports -t fr_abusers -T show 2>/dev/null | wc -l | tr -d ' ')"
