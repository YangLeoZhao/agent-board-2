import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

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
  for (const job of ["checks", "test-shard", "test-lima", "test-crafting"]) expect(limit(job), job).toBeGreaterThanOrEqual(15);
});

// Main's red halts the factory, so what a pull request passes is what main runs. The one difference left makes a pull
// request run more: it does not trust the pass markers when it changes the workflow or the key.
// What decides what runs is listed here, so a change to it fails until whoever makes it changes the list and says why.
// The test reads no script: what a script asks for itself is seen only by a review.
describe("a pull request runs what main runs", () => {
  const lines = WORKFLOW.split("\n").filter((l) => !/^\s*#/.test(l));
  const key = (name: string) => new RegExp(`(?:^\\s*(?:-\\s*)?|[{,]\\s*)(["']?)${name}\\1\\s*:`);
  const ask = '          if [ "${{ github.event_name }}" = "pull_request" ]; then';
  const trust = '            if scripts/ci-key.sh trust-markers "${{ github.event.pull_request.base.sha }}" "${{ github.event.pull_request.head.sha }}"; then';

  test("the workflow asks which of the two it is only for the pass markers", () => {
    expect(WORKFLOW).not.toContain("SIM_CHUNK_SEEDS");
    const github = /(?<![a-z0-9_./-])github(?![a-z0-9_/-])|GITHUB_(?!OUTPUT\b)/i;
    const uses = lines.filter((l) => github.test(l));
    expect(uses).toEqual(["  group: ci-${{ github.ref }}", ask, trust, "          GH_TOKEN: ${{ github.token }}", ask, trust]);
    lines.forEach((l, i) => l === ask && expect(lines[i + 1]).toBe(trust));
    const on = lines.indexOf("on:");
    expect(lines.slice(on, lines.indexOf("  schedule:", on) + 1)).toEqual(["on:", "  push:", "    branches: [main, staging]", "  pull_request:", "  schedule:"]);
  });

  test("where it asks, the answer is no more than whether the pass markers are trusted", () => {
    const block = (notice: string) => [
      ask,
      trust,
      '              echo "trust=true" >> "$GITHUB_OUTPUT"',
      "            else",
      '              echo "trust=false" >> "$GITHUB_OUTPUT"',
      `              echo "::notice title=${notice} - a commit in this PR touched .github/ or scripts/ci-key.sh"`,
      "            fi",
      "          else",
      '            echo "trust=true" >> "$GITHUB_OUTPUT"',
      "          fi",
      "      - if: steps.key.outputs.trust == 'true'",
    ];
    const blocks = lines.flatMap((l, i) => (l === ask ? [lines.slice(i, i + 11)] : []));
    expect(blocks).toEqual([block("model-check::pass markers disabled"), block("conformance::pass markers and graph cache disabled")]);
  });

  test("each `if:` of the workflow is one of these, in this order", () => {
    const trusted = "steps.key.outputs.trust == 'true'";
    const miss = "steps.pass-cache.outputs.cache-hit != 'true'";
    const hit = "steps.pass-cache.outputs.cache-hit == 'true'";
    const graphMiss = "steps.graph-cache.outputs.cache-hit != 'true'";
    const failed = "${{ needs.checks.result != 'success' || needs.test-shard.result != 'success' || needs.test-lima.result != 'success' || needs.test-crafting.result != 'success' }}";
    const step = (condition: string) => `      - if: ${condition}`;
    expect(lines.filter((l) => key("if").test(l))).toEqual([
      ...[trusted, hit, miss, miss, miss, miss, `${trusted} && ${miss}`].map(step),
      ...["failure()", "success()", "failure()", "failure()", "failure()"].map(step),
      "    if: ${{ always() && !cancelled() }}",
      ...[failed, failed].map(step),
      ...[trusted, hit, `${trusted} && ${miss}`, `${miss} && ${graphMiss}`, miss, `${miss} && ${graphMiss}`, miss].map(step),
      ...[`${miss} && ${graphMiss}`, `${trusted} && ${miss} && ${graphMiss}`, miss, miss, `${trusted} && ${miss}`].map(step),
    ]);
  });

  test("it calls only these actions, none of our own, and there is no other workflow than these", () => {
    const called = lines.flatMap((l) => {
      const m = l.match(key("uses"));
      return m ? [l.slice(m.index! + m[0].length).match(/^\s*["']?([^\s"',}]*)/)![1]] : [];
    });
    expect([...new Set(called)].sort()).toEqual([
      "actions/cache/restore@v4",
      "actions/cache/save@v4",
      "actions/checkout@v5",
      "actions/download-artifact@v4",
      "actions/setup-java@v5",
      "actions/setup-node@v5",
      "actions/upload-artifact@v4",
    ]);
    expect(readdirSync(new URL("../.github/workflows/", import.meta.url)).sort()).toEqual(["ci.yml", "old-tests.yml", "probe-auth.yml", "probes.yml"]);
  });
});
