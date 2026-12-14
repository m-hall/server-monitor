#!/bin/sh
# Installs a per-user LaunchAgent so the monitor starts at login and restarts if it crashes.
# A LaunchAgent (not a LaunchDaemon) is used on purpose: apps started with `open -a` need your GUI session.
# Usage: bin/install-launchd.sh            install and start
#        bin/install-launchd.sh uninstall  stop and remove
set -eu

LABEL="local.server-monitor"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

if [ "${1:-}" = "uninstall" ]; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Removed $LABEL"
  exit 0
fi

NODE="$(command -v node)"
[ -n "$NODE" ] || { echo "node not found in PATH" >&2; exit 1; }
[ -f "$ROOT/data/users.json" ] || { echo "Run 'npm run set-password' first." >&2; exit 1; }

mkdir -p "$HOME/Library/LaunchAgents" "$ROOT/data/logs"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>$ROOT/src/main.js</string></array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$(dirname "$NODE"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$ROOT/data/logs/monitor.log</string>
  <key>StandardErrorPath</key><string>$ROOT/data/logs/monitor.log</string>
</dict>
</plist>
EOF

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"
echo "Installed and started $LABEL (log: $ROOT/data/logs/monitor.log)"
