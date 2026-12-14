#!/bin/sh
# Regenerates the website's favicon files in public/ from the same glyph as the app icon and menu bar icon.
# The results are committed, so the site has its icons however it's run (npm start, the app, a release).
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
unset SDKROOT
export DEVELOPER_DIR="${DEVELOPER_DIR:-$(xcode-select -p)}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
xcrun swiftc -swift-version 5 "$HERE/make-icon.swift" -o "$TMP/make-icon"
"$TMP/make-icon" --web "$ROOT/public"
echo "Wrote favicon.ico, favicon-32.png and apple-touch-icon.png to public/"
