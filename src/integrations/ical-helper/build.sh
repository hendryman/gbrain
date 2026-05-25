#!/usr/bin/env bash
# Build ical-helper for release.
#
# Output: .build/release/ical-helper (single executable)
#
# Ad-hoc codesigning is applied automatically by `swift build` — that's
# enough for local invocation but the TCC grant will be specific to the
# binary's signature. If you copy the binary to another machine you'll be
# re-prompted for Calendar Full Access, which is fine.

set -euo pipefail

cd "$(dirname "$0")"

echo "[ical-helper] swift --version: $(swift --version | head -1)"
echo "[ical-helper] target SDK: $(xcrun --show-sdk-version 2>/dev/null || echo unknown)"
echo "[ical-helper] building release..."

swift build -c release

BIN_PATH=".build/release/ical-helper"
if [ ! -x "$BIN_PATH" ]; then
  echo "[ical-helper] FAIL: $BIN_PATH not built" >&2
  exit 1
fi

echo "[ical-helper] OK $BIN_PATH"
echo "[ical-helper] verify with: $BIN_PATH --probe"
