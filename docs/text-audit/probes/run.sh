#!/usr/bin/env bash
set -euo pipefail
probe_dir=$(cd "$(dirname "$0")" && pwd)
target=$(cd "${1:-.}" && pwd)
cd "$target"
exec node --experimental-strip-types "$probe_dir/score.mjs" "$target"
