#!/bin/sh
# Tests for the iOS app's logic. Everything in ServerMonitor/Core uses only Foundation, Security and CryptoKit, so it
# builds and runs on the Mac with no simulator. The tests that talk to a server use a real one: Tests/fixture-server.ts
# boots it on a temporary folder (so they need Node, like the rest of the project; without it they are skipped).
set -eu
cd "$(dirname "$0")"
unset SDKROOT
export DEVELOPER_DIR="${DEVELOPER_DIR:-$(xcode-select -p)}"
OUT="$(mktemp -d)"
SERVER_PID=""
cleanup() {
  [ -z "$SERVER_PID" ] || kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$OUT"
}
trap cleanup EXIT

xcrun swiftc -swift-version 5 ServerMonitor/Core/*.swift Tests/main.swift -o "$OUT/ios-tests"

if command -v node >/dev/null; then
  node Tests/fixture-server.ts > "$OUT/server.log" 2>&1 &
  SERVER_PID=$!
  READY=""
  for _ in $(seq 1 100); do
    READY="$(grep '^{' "$OUT/server.log" 2>/dev/null | head -n 1 || true)"
    [ -z "$READY" ] || break
    kill -0 "$SERVER_PID" 2>/dev/null || { cat "$OUT/server.log" >&2; echo "The test server did not start." >&2; exit 1; }
    sleep 0.1
  done
  [ -n "$READY" ] || { cat "$OUT/server.log" >&2; echo "The test server did not start in time." >&2; exit 1; }
  IOS_TEST_SERVER="$READY" "$OUT/ios-tests"
else
  echo "node not found: skipping the tests against a real server"
  "$OUT/ios-tests"
fi
