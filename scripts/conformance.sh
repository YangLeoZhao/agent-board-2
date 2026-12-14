#!/usr/bin/env bash
# The conformance run inside its keyed tree (run by scripts/keyed-run.sh conformance): every
# core/test/*.conformance.ts passes, and every mutant test is collected, passes and is counted.
set -uo pipefail
cd "$(dirname "$0")/.."
out=${TMPDIR:-/tmp}/conformance.json
node_modules/.bin/vitest run -c vitest.conformance.config.ts --reporter=verbose --reporter=json \
  --outputFile.json="$out" --silent=false
status=$?
node -e '
const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const tests = r.testResults.flatMap((f) => f.assertionResults);
const mutants = tests.filter((t) => t.title.startsWith("the check reports a mutant"));
const passed = mutants.filter((t) => t.status === "passed").length;
console.log(`conformance: ${tests.length} tests, ${passed} of ${mutants.length} mutants reported`);
process.exit(mutants.length > 0 && passed === mutants.length ? 0 : 1);
' "$out" || status=1
exit "$status"
