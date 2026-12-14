#!/bin/sh
# Unit tests for the pure Swift logic (no GUI needed).
set -eu
cd "$(dirname "$0")"
unset SDKROOT
export DEVELOPER_DIR="${DEVELOPER_DIR:-$(xcode-select -p)}"
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
xcrun swiftc -swift-version 5 Sources/Model.swift Sources/MainMenu.swift Tests/main.swift -framework AppKit -o "$OUT/model-tests"
"$OUT/model-tests"
