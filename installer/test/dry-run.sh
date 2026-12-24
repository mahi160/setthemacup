#!/usr/bin/env bash
# Run by test:arch in the test container, from installer/: the dry run has no failed step and plans no macOS command
set -euo pipefail

out="$(timeout 120 node src/index.ts --dry-run --yes </dev/null)"
printf '%s\n' "$out"
if grep -qF '✗' <<<"$out"; then
  echo 'dry run: a step failed' >&2
  exit 1
fi
if grep -E '\[dry-run\] .*(\bbrew\b|osascript|launchctl|defaults |--apple-)' ../logs/*.log; then
  echo 'dry run: planned a macOS command' >&2
  exit 1
fi
