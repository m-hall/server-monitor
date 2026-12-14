#!/bin/sh
# Packs dist/Server Monitor.app into a disk image you can install from: open it and drag the app onto Applications.
# Builds the app first if dist/ doesn't have one. Output:
#   dist/Server-Monitor-<version>-<arch>.dmg
#   dist/Server-Monitor-<version>-<arch>.dmg.sha256
# The image is checked (integrity, then mounted read-only to confirm the app inside still has a valid signature).
set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
APP="$ROOT/dist/Server Monitor.app"
ARCH="$(uname -m)"

[ -d "$APP" ] || "$HERE/build.sh"

VERSION="$(plutil -extract CFBundleShortVersionString raw "$APP/Contents/Info.plist")"
NAME="Server-Monitor-$VERSION-$ARCH"
DMG="$ROOT/dist/$NAME.dmg"

STAGE="$(mktemp -d)"
MOUNT="$(mktemp -d)"
cleanup() {
  hdiutil detach "$MOUNT" -quiet -force >/dev/null 2>&1 || true
  rm -rf "$STAGE" "$MOUNT"
}
trap cleanup EXIT

# ditto (unlike cp -R) keeps the code signature and extended attributes intact
ditto "$APP" "$STAGE/Server Monitor.app"
ln -s /Applications "$STAGE/Applications"

rm -f "$DMG" "$DMG.sha256"
hdiutil create -volname "Server Monitor" -srcfolder "$STAGE" -fs HFS+ -format UDZO -imagekey zlib-level=9 -ov "$DMG" >/dev/null

# A Developer ID build gets a signed disk image too (notarization wants the container signed as well).
if [ "${CODESIGN_IDENTITY:--}" != "-" ]; then
  KEYCHAIN="${CODESIGN_KEYCHAIN:-}"
  codesign --force --sign "$CODESIGN_IDENTITY" ${KEYCHAIN:+--keychain} ${KEYCHAIN:+"$KEYCHAIN"} --timestamp "$DMG"
  codesign --verify --strict "$DMG"
fi

# --- verify what we built ---
hdiutil verify "$DMG" >/dev/null
hdiutil attach "$DMG" -readonly -nobrowse -noautoopen -mountpoint "$MOUNT" >/dev/null
[ -d "$MOUNT/Server Monitor.app" ] || { echo "The app is missing from the disk image." >&2; exit 1; }
[ "$(readlink "$MOUNT/Applications")" = "/Applications" ] || { echo "The Applications shortcut is missing from the disk image." >&2; exit 1; }
codesign --verify --strict "$MOUNT/Server Monitor.app" || { echo "The app's signature is broken inside the disk image." >&2; exit 1; }
[ "$(plutil -extract CFBundleShortVersionString raw "$MOUNT/Server Monitor.app/Contents/Info.plist")" = "$VERSION" ]
hdiutil detach "$MOUNT" -quiet >/dev/null

# (macos/notarize.sh rewrites this after stapling, which changes the file.)
(cd "$ROOT/dist" && shasum -a 256 "$NAME.dmg" > "$NAME.dmg.sha256")
echo "Built: $DMG ($(du -h "$DMG" | cut -f1))"
echo "SHA-256: $(cut -d' ' -f1 "$DMG.sha256")"
