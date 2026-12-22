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
sim_dir=$(mktemp -d)
trap 'rm -rf "$sim_dir"' EXIT
SIM_SUMMARY_DIR=$sim_dir scripts/vitest-tmp.sh
node server/sim/check-aggregate.ts "$sim_dir"
# The tests that force the local sandbox, run as scripts/lima-check runs
# them (issue #124), and the guards that fail on one without the [local] mark.
RUNNER_SANDBOX=lima node_modules/.bin/vitest run runner/runner.test.ts runner/runner-account.test.ts runner/runner-account-probe.test.ts runner/runner-lease.test.ts -t '\[local\]$|^local sandbox under RUNNER_SANDBOX=lima '
