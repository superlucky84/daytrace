#!/usr/bin/env bash
set -euo pipefail
# Run from a trusted daytrace checkout in the environment setup stage.
root="$(cd "$(dirname "$0")/.." && pwd)"
command -v gh >/dev/null
node -e 'require("node:sqlite")'
prefix="${DAYTRACE_PREFIX:-$HOME/.local}"
(
  cd "$root"
  npm ci --ignore-scripts --include=dev
  npm run build
  temp="$(mktemp -d)"
  trap 'rm -rf "$temp"' EXIT
  npm pack --ignore-scripts --pack-destination "$temp" >/dev/null
  npm install --global --ignore-scripts --prefix "$prefix" "$temp"/kimjinwoo-daytrace-*.tgz
)
exec "$prefix/bin/daytrace" bootstrap "$@"
