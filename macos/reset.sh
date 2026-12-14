#!/bin/sh
# Puts Server Monitor.app back to a first-launch state, so you can test setup from the very start:
# quits the app, turns off Open at Login, removes the certificate trust, and deletes the settings, login,
# certificate, logs and remembered choices. It only touches the app's own data (never your project's ./data
# or config.json, and never anything in /Applications).
#
#   macos/reset.sh                  show what will happen and ask first
#   macos/reset.sh --yes            don't ask
#   macos/reset.sh --dry-run        only show what would happen
#   macos/reset.sh --keep-config    keep config.json (your services), reset everything else
#   macos/reset.sh --files-only     only delete the files (skip quitting, login item, trust, preferences)
set -eu

BUNDLE_ID="local.ServerMonitor"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"

YES=0; DRY=0; KEEP_CONFIG=0; FILES_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --yes|-y) YES=1 ;;
    --dry-run|-n) DRY=1 ;;
    --keep-config) KEEP_CONFIG=1 ;;
    --files-only) FILES_ONLY=1 ;;
    -h|--help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

# Every path is built from $HOME, so make sure it can't be empty or "/".
case "${HOME:-}" in ""|"/") echo "HOME is not set to a real home directory; refusing to continue." >&2; exit 1 ;; esac
SUPPORT="$HOME/Library/Application Support/Server Monitor"
LOGS="$HOME/Library/Logs/Server Monitor"
CERT="$SUPPORT/data/tls/cert.pem"
SOCKET_FALLBACK="${TMPDIR:-/tmp}/server-monitor.sock"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
APP_PATTERN='Server Monitor\.app/Contents/MacOS/ServerMonitor$'

say()  { printf '%s\n' "$*"; }
step() { printf '\n• %s\n' "$*"; }
# runs a command, or just reports it with --dry-run
act()  { if [ "$DRY" = 1 ]; then say "    (dry run) $*"; else "$@"; fi; }

# an app binary that understands the login-item flags (an older build would just launch normally, so check first)
helper_binary() {
  for candidate in "/Applications/Server Monitor.app/Contents/MacOS/ServerMonitor" "$ROOT/dist/Server Monitor.app/Contents/MacOS/ServerMonitor"; do
    if [ -x "$candidate" ] && grep -qa -- '--unregister-login-item' "$candidate"; then printf '%s' "$candidate"; return 0; fi
  done
  return 1
}

cert_trusted() {
  [ -f "$CERT" ] && security verify-cert -c "$CERT" -p ssl -s localhost -L >/dev/null 2>&1
}

# ---------- plan ----------
say "Server Monitor reset"
say "This will:"
[ "$FILES_ONLY" = 1 ] || say "  - quit Server Monitor if it's running"
[ "$FILES_ONLY" = 1 ] || say "  - turn off Open at Login"
if [ "$FILES_ONLY" = 0 ] && cert_trusted; then say "  - remove macOS's trust of the dashboard certificate (macOS will ask for your password or Touch ID)"; fi
if [ "$KEEP_CONFIG" = 1 ]; then
  say "  - delete everything in: $SUPPORT   (except config.json)"
else
  say "  - delete: $SUPPORT   (settings, your login, certificate)"
fi
say "  - delete: $LOGS"
[ "$FILES_ONLY" = 1 ] || say "  - forget the remembered choices (preferences for $BUNDLE_ID) and permission prompts"
say ""
if [ -f "$SUPPORT/config.json" ] && [ "$KEEP_CONFIG" = 0 ]; then
  say "Note: that includes config.json, which holds the services you've added. Use --keep-config to keep them."
fi
[ -d "$SUPPORT" ] || say "(No app data found at the path above: nothing to delete there.)"

if [ "$DRY" = 1 ]; then
  say "Dry run: nothing will be changed."
elif [ "$YES" = 0 ]; then
  if [ ! -t 0 ]; then echo "Not running interactively; pass --yes to confirm." >&2; exit 1; fi
  printf 'Continue? [y/N] '
  read -r answer
  case "$answer" in y|Y|yes|YES) ;; *) say "Cancelled. Nothing was changed."; exit 0 ;; esac
fi

# ---------- 1. quit the app (the server stops with it) ----------
if [ "$FILES_ONLY" = 0 ]; then
  step "Quitting Server Monitor"
  PIDS="$(pgrep -f "$APP_PATTERN" || true)"
  if [ -z "$PIDS" ]; then
    say "    not running"
  elif [ "$DRY" = 1 ]; then
    say "    (dry run) would quit: $(echo $PIDS)"
  else
    # SIGTERM is a normal quit for the app: it stops its server and removes its socket
    for pid in $PIDS; do kill -TERM "$pid" 2>/dev/null || true; done
    i=0
    while [ $i -lt 50 ] && pgrep -f "$APP_PATTERN" >/dev/null 2>&1; do sleep 0.2; i=$((i + 1)); done
    if pgrep -f "$APP_PATTERN" >/dev/null 2>&1; then
      say "    it didn't quit in 10s; forcing it"
      pkill -KILL -f "$APP_PATTERN" 2>/dev/null || true
      sleep 1
    fi
    say "    quit"
  fi
fi

# ---------- 2. Open at Login ----------
if [ "$FILES_ONLY" = 0 ]; then
  step "Turning off Open at Login"
  if BIN="$(helper_binary)"; then
    if [ "$DRY" = 1 ]; then say "    (dry run) currently: $("$BIN" --login-item-status 2>&1 || true)"
    else say "    $("$BIN" --unregister-login-item 2>&1 || true)"; fi
  else
    say "    the installed app is too old to do this itself. Turn it off by hand if it's on:"
    say "    System Settings > General > Login Items & Extensions > Server Monitor"
    say "    (or run 'npm run app:install' to update the app, then run this again)"
  fi
fi

# ---------- 3. certificate trust ----------
if [ "$FILES_ONLY" = 0 ]; then
  step "Removing certificate trust"
  if [ ! -f "$CERT" ]; then
    say "    no certificate"
  elif ! cert_trusted; then
    say "    the certificate isn't trusted (nothing to remove)"
  else
    SHA1="$(openssl x509 -in "$CERT" -noout -fingerprint -sha1 2>/dev/null | sed 's/.*=//; s/://g' || true)"
    act security remove-trusted-cert "$CERT" || say "    could not remove the trust setting (cancelled?)"
    # the trust command also put the certificate in your login keychain; take it out too
    if [ -n "$SHA1" ] && [ "$DRY" = 0 ]; then security delete-certificate -Z "$SHA1" "$KEYCHAIN" >/dev/null 2>&1 || true; fi
    [ "$DRY" = 1 ] || say "    done"
  fi
fi

# ---------- 4. remembered choices ----------
if [ "$FILES_ONLY" = 0 ]; then
  step "Forgetting remembered choices"
  if [ "$DRY" = 1 ]; then
    say "    (dry run) $(defaults read "$BUNDLE_ID" 2>/dev/null | tr -d '\n' | tr -s ' ' || echo none)"
  else
    defaults delete "$BUNDLE_ID" >/dev/null 2>&1 && say "    preferences cleared" || say "    none were set"
    tccutil reset All "$BUNDLE_ID" >/dev/null 2>&1 && say "    permission prompts reset (network access will be asked again)" || true
  fi
fi

# ---------- 5. files ----------
step "Deleting app data"
if [ -d "$SUPPORT" ]; then
  if [ "$KEEP_CONFIG" = 1 ]; then
    for entry in "$SUPPORT"/* "$SUPPORT"/.[!.]*; do
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      [ "$(basename "$entry")" = "config.json" ] && continue
      act rm -rf "$entry"
    done
    say "    removed everything except config.json"
  else
    act rm -rf "$SUPPORT"
    [ "$DRY" = 1 ] || say "    removed $SUPPORT"
  fi
else
  say "    no app data"
fi
if [ -d "$LOGS" ]; then act rm -rf "$LOGS"; [ "$DRY" = 1 ] || say "    removed $LOGS"; else say "    no logs"; fi
[ -S "$SOCKET_FALLBACK" ] && act rm -f "$SOCKET_FALLBACK"

say ""
if [ "$DRY" = 1 ]; then say "Dry run finished: nothing was changed."; else
  say "Done. Start it fresh with:   open -a \"Server Monitor\""
  say "(If you changed the app code, rebuild it first:  npm run app:install)"
fi
