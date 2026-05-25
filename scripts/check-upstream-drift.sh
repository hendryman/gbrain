#!/bin/bash
# check-upstream-drift.sh — Layer 4 of hendryman fork-protection.
# Compares every file in FORK-MODIFICATIONS.md against upstream/master.
# Exit: 0 no drift, 1 drift on N files, 2 internal error.
set -euo pipefail
cd "$(dirname "$0")/.."
MANIFEST="FORK-MODIFICATIONS.md"
[ -f "$MANIFEST" ] || { echo '{"error":"missing_manifest"}' >&2; exit 2; }
git remote get-url upstream >/dev/null 2>&1 || { echo '{"error":"upstream_remote_missing"}' >&2; exit 2; }

FETCH_OK=true
git fetch upstream master 2>/dev/null || FETCH_OK=false

FILES=$(grep -E '^- `' "$MANIFEST" | sed -E 's/^- `([^`]+)`.*/\1/')

CHECKED=0
DRIFTED=0
for f in $FILES; do
  CHECKED=$((CHECKED + 1))
  # Drift = upstream has new commits touching this file that we haven't merged.
  # We KNOW our HEAD differs from upstream by definition (it's in the manifest);
  # the question is whether upstream has EVOLVED past the point our fork branched.
  if [ -n "$(git log upstream/master --not HEAD --oneline -- "$f" 2>/dev/null)" ]; then
    DRIFTED=$((DRIFTED + 1))
    printf '{"file":"%s","status":"drift","detail":"upstream has new commits touching this file"}\n' "$f"
  fi
done

TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '{"ts":"%s","checked":%d,"drifted":%d,"fetch_ok":%s}\n' "$TS" "$CHECKED" "$DRIFTED" "$FETCH_OK"
[ "$DRIFTED" -eq 0 ] && exit 0 || exit 1
