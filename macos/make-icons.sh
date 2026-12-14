#!/bin/sh
# Regenerates the icon files that are committed, from the artwork in macos/artwork/ (the app icon itself is drawn
# during the build):
#   public/                       the website's favicons
#   macos/Resources/              the menu bar images (black and white, for light and dark menu bars)
# They're committed so the site has its icons however it's run (npm start, the app, a release).
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
unset SDKROOT
export DEVELOPER_DIR="${DEVELOPER_DIR:-$(xcode-select -p)}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
xcrun swiftc -O -swift-version 5 "$HERE/make-icon.swift" -o "$TMP/make-icon"
"$TMP/make-icon" --web "$ROOT/public"
"$TMP/make-icon" --menubar "$HERE/Resources"
echo "Wrote favicon.ico, favicon-32.png and apple-touch-icon.png to public/"
echo "Wrote menubar-black.png, menubar-white.png and their @2x versions to macos/Resources/"
