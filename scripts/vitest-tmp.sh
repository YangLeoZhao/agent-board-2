#!/usr/bin/env bash
# Runs the test suite and fails if it leaves anything in the temporary directory.
# The suite gets a fresh, empty TMPDIR of its own, so the listing before the run is empty and the
# listing after it is what the suite left: another process on the machine cannot write there, and
# every vitest worker and the processes the tests start inherit it and have exited by the listing.
# vitest is started directly, not through npx: npm writes its compile cache to the temporary directory.
set -uo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
if [[ ${1-} == related ]]; then
  shift
  TMPDIR=$tmp node_modules/.bin/vitest related --maxWorkers=100% "$@"
else
  TMPDIR=$tmp node_modules/.bin/vitest run --maxWorkers=100% "$@"
fi
status=$?
left=$(ls -A "$tmp")
if [[ -n $left ]]; then
  echo "::error::the tests left these in the temporary directory:"
  echo "$left"
  exit 1
fi
exit $status
