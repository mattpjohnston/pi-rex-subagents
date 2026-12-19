#!/usr/bin/env bash
# Every check a commit must pass, one summary line each. The last run hides rex and pi from
# PATH, because CI has neither and tests that reach them by accident pass locally.
set -u
cd "$(dirname "$0")/.."
fail=0
run() {
  local name=$1
  shift
  local out code
  out=$("$@" 2>&1)
  code=$?
  if [ $code -eq 0 ]; then
    echo "$name: pass $(printf '%s\n' "$out" | grep -E '^ +Tests ' | tr -s ' ')"
  else
    echo "$name: FAIL (exit $code)"
    printf '%s\n' "$out" | tail -40
    fail=1
  fi
}
run typecheck pnpm -s typecheck
run lint pnpm -s lint
run fmt:check pnpm -s fmt:check
run test pnpm -s test
bare=$(mktemp -d) || exit 1
trap 'rm -rf "$bare"' EXIT
# pnpm's node is a shim that needs pnpm on PATH, so link the binary it runs.
ln -s "$(node -p process.execPath)" "$bare/node" || exit 1
for tool in git ls sh; do
  ln -s "$(command -v "$tool")" "$bare/$tool" || exit 1
done
run "test (no rex or pi on PATH)" env PATH="$bare" node node_modules/vitest/vitest.mjs run
exit $fail
