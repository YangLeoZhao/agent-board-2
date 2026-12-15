#!/usr/bin/env bash
# The conformance run inside its keyed tree (run by scripts/keyed-run.sh conformance): every
# core/test/*.conformance.ts passes, and exactly the declared mutants (scripts/mutants.ts) are reported.
set -uo pipefail
cd "$(dirname "$0")/.."
out=${TMPDIR:-/tmp}/conformance.json
node_modules/.bin/vitest run -c vitest.conformance.config.ts --reporter=verbose --reporter=json \
  --outputFile.json="$out" --silent=false
status=$?
node --experimental-strip-types scripts/mutants.ts "$out" || status=1
exit "$status"
