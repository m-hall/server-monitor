#!/bin/sh
# Unit tests for the pure Swift logic (no GUI needed).
set -eu
cd "$(dirname "$0")"
unset SDKROOT
export DEVELOPER_DIR="${DEVELOPER_DIR:-$(xcode-select -p)}"
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
xcrun swiftc -swift-version 5 Sources/Model.swift Sources/CertificateTrust.swift Sources/Paths.swift Sources/Updates.swift Tests/main.swift -o "$OUT/model-tests"
"$OUT/model-tests"
