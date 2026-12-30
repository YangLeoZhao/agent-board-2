import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const WORKFLOW = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

// The job's own limit, read from its block: from its name to the next line of two spaces and a letter.
function limit(job: string): number {
  const block = WORKFLOW.split(/^(?=  [a-z])/m).find((b) => b.startsWith(`  ${job}:\n`));
  return Number(block?.match(/^    timeout-minutes: (\d+)(?: #.*)?$/m)?.[1]);
}

// A job cut off at its limit blocks the merge, or stops the factory on main, with nothing wrong in it.
test("the conformance and model-check jobs have time for a run without their caches, and the checks for a slow machine", () => {
  expect(limit("conformance")).toBeGreaterThanOrEqual(30);
  expect(limit("model-check")).toBeGreaterThanOrEqual(55);
  expect(limit("checks")).toBeGreaterThanOrEqual(10);
});

// Main's red halts the factory, so what a pull request passes is what main runs. The one difference left makes a pull
// request run more: it does not trust the pass markers when it changes the workflow or the key.
// Every line that reads one of GitHub's own values is listed, so a new one fails here until whoever adds it says why.
test("a pull request runs what main runs: the workflow asks which of the two it is only for the pass markers", () => {
  expect(WORKFLOW).not.toContain("SIM_CHUNK_SEEDS");
  const lines = WORKFLOW.split("\n");
  const uses = lines.filter((l) => !l.trimStart().startsWith("#") && /github[.[]|tojson\(github|GITHUB_(?!OUTPUT\b)/i.test(l));
  const ask = '          if [ "${{ github.event_name }}" = "pull_request" ]; then';
  const trust = '            if scripts/ci-key.sh trust-markers "${{ github.event.pull_request.base.sha }}" "${{ github.event.pull_request.head.sha }}"; then';
  expect(uses).toEqual(["  group: ci-${{ github.ref }}", ask, trust, "          GH_TOKEN: ${{ github.token }}", ask, trust]);
  lines.forEach((l, i) => l === ask && expect(lines[i + 1]).toBe(trust));
  const on = lines.indexOf("on:");
  expect(lines.slice(on, lines.indexOf("  schedule:", on) + 1)).toEqual(["on:", "  push:", "    branches: [main, staging]", "  pull_request:", "  schedule:"]);
});
