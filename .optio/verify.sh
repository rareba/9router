#!/usr/bin/env bash
# Usage: .optio/verify.sh [test-file ...]
#   no args  -> lint + baseline regression gate (verify-no-regression.mjs)
#   args     -> lint + targeted vitest files (paths relative to tests/)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ "$#" -gt 0 ]; then
  # Baseline tree has ~144 pre-existing lint errors; gate only the files under test.
  npx eslint "tests/$1"
  (cd tests && npx vitest run "$@")
  exit 0
fi

npx eslint .

(cd tests && npx vitest run --reporter=json --outputFile=/tmp/9router-results.json || true)
node tests/__baseline__/verify-no-regression.mjs /tmp/9router-results.json
