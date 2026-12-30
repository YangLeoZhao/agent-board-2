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
  expect(limit("model-check")).toBeGreaterThanOrEqual(60);
  expect(limit("checks")).toBeGreaterThanOrEqual(10);
});

// Main's red halts the factory, so what a pull request passes is what main runs. The one difference left makes a pull
// request run more: it does not trust the pass markers when it changes the workflow or the key.
test("a pull request runs what main runs: the workflow asks which of the two it is only for the pass markers", () => {
  expect(WORKFLOW).not.toContain("SIM_CHUNK_SEEDS");
  const asks = WORKFLOW.split("\n").filter((l) => /github\.(event_name|ref_name|head_ref|base_ref)|GITHUB_(EVENT_NAME|REF|HEAD_REF|BASE_REF)/.test(l));
  expect(asks).toEqual(Array(2).fill('          if [ "${{ github.event_name }}" = "pull_request" ]; then'));
  for (const block of WORKFLOW.split(asks[0]!).slice(1)) expect(block.trimStart()).toMatch(/^if scripts\/ci-key\.sh trust-markers /);
});
