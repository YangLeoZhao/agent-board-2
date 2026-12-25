import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const WORKFLOW = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

// The job's own limit, read from its block: from its name to the next line of two spaces and a letter.
function limit(job: string): number {
  const block = WORKFLOW.split(/^(?=  [a-z])/m).find((b) => b.startsWith(`  ${job}:\n`));
  return Number(block?.match(/^    timeout-minutes: (\d+)(?: #.*)?$/m)?.[1]);
}

// A job cut off at its limit blocks the merge, or stops the factory on main, with nothing wrong in it.
test("the conformance and model-check jobs have time for a run without their caches", () => {
  expect(limit("conformance")).toBeGreaterThanOrEqual(30);
  expect(limit("model-check")).toBeGreaterThanOrEqual(45);
});
