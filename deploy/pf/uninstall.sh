#!/bin/bash
# Remove the finreports pf protection:  sudo ~/apps/finreports/deploy/pf/uninstall.sh
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
for d in com.molesenko.pf-expire com.molesenko.pf; do
  launchctl bootout "system/$d" 2>/dev/null || true
  rm -f "/Library/LaunchDaemons/$d.plist"
done
cp /etc/pf.conf "/etc/pf.conf.bak.$(date +%Y%m%d-%H%M%S)"
sed -i '' '/# finreports: connection flood protection/d; /anchor "finreports"/d' /etc/pf.conf
rm -f /etc/pf.anchors/finreports
pfctl -f /etc/pf.conf 2>/dev/null
echo "removed; pf stays $(pfctl -s info 2>/dev/null | head -1 | awk '{print $2}') (disable with: pfctl -d)"
