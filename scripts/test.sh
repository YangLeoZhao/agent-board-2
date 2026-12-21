#!/usr/bin/env bash
# Runs the full test check, identical locally (`npm test`) and in CI (issue #218).
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# -gt 0 ]]; then
  node_modules/.bin/tsc --noEmit
  exec node_modules/.bin/vitest run "$@"
fi
scripts/text-budget.sh
node_modules/.bin/tsc --noEmit
scripts/vitest-tmp.sh
# The tests that force the local sandbox, run as scripts/lima-check runs
# them (issue #124), and the guards that fail on one without the [local] mark.
RUNNER_SANDBOX=lima node_modules/.bin/vitest run runner/runner.test.ts runner/runner-account.test.ts runner/runner-lease.test.ts -t '\[local\]$|^local sandbox under RUNNER_SANDBOX=lima '
