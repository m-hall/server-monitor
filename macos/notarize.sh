#!/bin/sh
# Has Apple notarize a signed app (.app) or disk image (.dmg), staples the ticket to it, and checks Gatekeeper accepts it.
#
#   macos/notarize.sh "dist/Server Monitor.app"
#   macos/notarize.sh dist/Server-Monitor-1.0.0-arm64.dmg
#
# The thing being notarized must already be signed with a Developer ID Application certificate, the hardened runtime
# and a secure timestamp (macos/build.sh and macos/make-dmg.sh do that when CODESIGN_IDENTITY is set).
#
# Credentials, either:
#   NOTARY_KEY_PATH + NOTARY_KEY_ID + NOTARY_ISSUER_ID   an App Store Connect API key (what CI uses)
#   NOTARY_PROFILE                                        a profile saved with `xcrun notarytool store-credentials`
set -eu

TARGET="${1:-}"
if [ -z "$TARGET" ] || [ ! -e "$TARGET" ]; then
  echo "usage: notarize.sh <path to a .app or .dmg>" >&2
  exit 2
fi
TARGET="${TARGET%/}"
case "$TARGET" in
  *.app) KIND=app ;;
  *.dmg) KIND=dmg ;;
  *) echo "notarize.sh handles .app and .dmg files, not: $TARGET" >&2; exit 2 ;;
esac

if [ -z "${NOTARY_PROFILE:-}" ]; then
  missing=""
  [ -n "${NOTARY_KEY_ID:-}" ] || missing="$missing NOTARY_KEY_ID"
  [ -n "${NOTARY_ISSUER_ID:-}" ] || missing="$missing NOTARY_ISSUER_ID"
  if [ -z "${NOTARY_KEY_PATH:-}" ]; then missing="$missing NOTARY_KEY_PATH"
  elif [ ! -f "$NOTARY_KEY_PATH" ]; then missing="$missing (NOTARY_KEY_PATH does not point to a file)"; fi
  if [ -n "$missing" ]; then
    echo "Notarization credentials are incomplete. Missing:$missing" >&2
    echo "Set NOTARY_PROFILE, or NOTARY_KEY_PATH + NOTARY_KEY_ID + NOTARY_ISSUER_ID." >&2
    exit 2
  fi
fi

notarytool() {
  if [ -n "${NOTARY_PROFILE:-}" ]; then
    xcrun notarytool "$@" --keychain-profile "$NOTARY_PROFILE"
  else
    xcrun notarytool "$@" --key "$NOTARY_KEY_PATH" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER_ID"
  fi
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Apple takes a zip, disk image or installer package: an app is zipped (keeping its folder) for the upload.
if [ "$KIND" = app ]; then
  FILE="$WORK/$(basename "$TARGET").zip"
  ditto -c -k --keepParent "$TARGET" "$FILE"
else
  FILE="$TARGET"
fi

echo "Notarizing $(basename "$TARGET") (this usually takes a few minutes)..."
RESULT="$(notarytool submit "$FILE" --wait --timeout 30m --output-format json)" || true
ID="$(printf '%s' "$RESULT" | plutil -extract id raw -o - - 2>/dev/null || true)"
STATUS="$(printf '%s' "$RESULT" | plutil -extract status raw -o - - 2>/dev/null || true)"

if [ -z "$ID" ] || [ -z "$STATUS" ]; then
  echo "Apple's notary service did not give a usable answer:" >&2
  printf '%s\n' "$RESULT" >&2
  exit 1
fi
echo "Submission $ID: $STATUS"

if [ "$STATUS" != "Accepted" ]; then
  echo "Apple did not accept it. Apple's report:" >&2
  notarytool log "$ID" >&2 || true
  exit 1
fi

xcrun stapler staple "$TARGET"
xcrun stapler validate "$TARGET"

# The same check a Mac does when someone opens it.
if [ "$KIND" = app ]; then
  spctl --assess --type execute -vv "$TARGET"
else
  spctl --assess --type open --context context:primary-signature -vv "$TARGET"
fi

# Stapling changes the file, so a checksum made before it is stale.
if [ "$KIND" = dmg ] && [ -f "$TARGET.sha256" ]; then
  (cd "$(dirname "$TARGET")" && shasum -a 256 "$(basename "$TARGET")" > "$(basename "$TARGET").sha256")
  echo "Updated $(basename "$TARGET").sha256"
fi
echo "Notarized and stapled: $(basename "$TARGET")"
