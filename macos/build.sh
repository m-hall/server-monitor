#!/bin/sh
# Builds "Server Monitor.app" into dist/. Usage:
#   macos/build.sh              build
#   macos/build.sh --install    build, then copy to /Applications (quits a running copy first)
#
# The app is self-contained: it embeds a Node binary plus the server code, so the Mac running it doesn't need Node
# installed. The binary is the one `npm install` downloads (the pinned "node" dev dependency), else EMBED_NODE if set,
# else the node on PATH (e.g. the one the release workflow installs).
set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
APP="$ROOT/dist/Server Monitor.app"
ARCH="$(uname -m)"

# Use Xcode's toolchain explicitly. A stale `swift` earlier on PATH (e.g. swiftly) or a leftover SDKROOT breaks builds.
unset SDKROOT
export DEVELOPER_DIR="${DEVELOPER_DIR:-$(xcode-select -p)}"
command -v xcrun >/dev/null || { echo "Xcode or the Command Line Tools are required (xcode-select --install)." >&2; exit 1; }

# (Not named NODE: `npm run` overwrites that with the node running npm, so an override would never get through.)
if [ -n "${EMBED_NODE:-}" ]; then
  NODE="$EMBED_NODE"
elif [ -x "$ROOT/node_modules/node/bin/node" ]; then
  NODE="$ROOT/node_modules/node/bin/node"
else
  NODE="$(cd "$ROOT" && command -v node || true)"
fi
[ -x "$NODE" ] || { echo "node not found; run 'npm install' (it downloads one) or set EMBED_NODE=/path/to/node" >&2; exit 1; }
# a Homebrew node links to separate dylibs and can't be copied around; the official binary is standalone
if otool -L "$NODE" | grep -qE '/(opt/homebrew|usr/local)/'; then
  echo "This node ($NODE) depends on Homebrew libraries, so it can't be embedded." >&2
  echo "Run 'npm install' to download the official one, or set EMBED_NODE=/path/to/node" >&2
  exit 1
fi
VERSION="$("$NODE" -p "require('$ROOT/package.json').version")"

echo "Building Server Monitor $VERSION ($ARCH, node $("$NODE" --version))"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/server"

xcrun swiftc -O -swift-version 5 -target "$ARCH-apple-macos13.0" \
  "$HERE"/Sources/*.swift -o "$APP/Contents/MacOS/ServerMonitor" \
  -framework AppKit -framework ServiceManagement

cp "$HERE/Info.plist" "$APP/Contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$VERSION" "$APP/Contents/Info.plist"
plutil -lint "$APP/Contents/Info.plist" >/dev/null

# server code (no tests, no dev files)
SERVER="$APP/Contents/Resources/server"
mkdir -p "$SERVER/bin"
cp -R "$ROOT/src" "$ROOT/public" "$SERVER/"
cp "$ROOT/package.json" "$SERVER/"
cp "$ROOT/bin/set-password.ts" "$ROOT/bin/update-app.ts" "$SERVER/bin/"

cp "$NODE" "$APP/Contents/MacOS/node"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
xcrun swiftc -swift-version 5 "$HERE/make-icon.swift" -o "$TMP/make-icon"
"$TMP/make-icon" "$TMP/icon-1024.png"
mkdir "$TMP/AppIcon.iconset"
for size in 16 32 128 256 512; do
  sips -z $size $size "$TMP/icon-1024.png" --out "$TMP/AppIcon.iconset/icon_${size}x${size}.png" >/dev/null
  sips -z $((size * 2)) $((size * 2)) "$TMP/icon-1024.png" --out "$TMP/AppIcon.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$TMP/AppIcon.iconset" -o "$APP/Contents/Resources/AppIcon.icns"

# the menu bar image (a template image: black, with an @2x)
cp "$HERE"/Resources/serverTemplate*.png "$APP/Contents/Resources/"

# Signing. By default an ad-hoc signature: enough to run on this Mac and to register as a login item.
# For something other Macs will open without a warning, set CODESIGN_IDENTITY to a "Developer ID Application"
# identity (name or SHA-1 hash), and CODESIGN_KEYCHAIN if it isn't in your default keychain. That signs with the
# hardened runtime and a secure timestamp, which notarization (macos/notarize.sh) requires.
IDENTITY="${CODESIGN_IDENTITY:--}"
KEYCHAIN="${CODESIGN_KEYCHAIN:-}"
if [ "$IDENTITY" = "-" ]; then
  echo "Signing: ad hoc (set CODESIGN_IDENTITY for a Developer ID signature)"
  codesign --force --sign - --identifier local.ServerMonitor.node "$APP/Contents/MacOS/node"
  codesign --force --sign - "$APP"
else
  echo "Signing: $IDENTITY, hardened runtime"
  # Inside out: the helper first (it needs the JIT entitlements), then the app that contains it.
  # ${KEYCHAIN:+...} adds the option only when a keychain was given.
  codesign --force --sign "$IDENTITY" ${KEYCHAIN:+--keychain} ${KEYCHAIN:+"$KEYCHAIN"} \
    --options runtime --timestamp --entitlements "$HERE/node.entitlements" \
    --identifier local.ServerMonitor.node "$APP/Contents/MacOS/node"
  codesign --force --sign "$IDENTITY" ${KEYCHAIN:+--keychain} ${KEYCHAIN:+"$KEYCHAIN"} \
    --options runtime --timestamp "$APP"
fi
codesign --verify --strict --deep "$APP"

echo "Built: $APP ($(du -sh "$APP" | cut -f1))"

if [ "${1:-}" = "--install" ]; then
  DEST="/Applications/Server Monitor.app"
  osascript -e 'tell application id "local.ServerMonitor" to quit' >/dev/null 2>&1 || true
  sleep 1
  rm -rf "$DEST"
  cp -R "$APP" "$DEST"
  echo "Installed: $DEST"
fi
