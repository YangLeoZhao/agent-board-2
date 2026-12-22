// Design §6 scenarios 6.8 and 6.9 plus the 6.9-behind variant (see scenarios.test.ts).
import { expect, test } from "vitest";
import { approved, fresh, holdCi } from "./scenarios/common.ts";
import { mergeAround } from "./scenarios/s9-outside.ts";
import { registerScenarioGroup, SCENARIO_GROUPS } from "./scenarios-harness.ts";

registerScenarioGroup(SCENARIO_GROUPS.edge, (getStack) => {
  // §6.9's merge around the factory when main moved under the PR: the branch is updated from main (as Leo,
  // GitHub's update-branch) and CI passes again before he approves and merges, all under branch protection.
  test("§6.9's merge around the factory, with main moved first, updates the branch and is parked merged-outside", async () => {
    const stack = getStack();
    const f = fresh("behind");
    const held = await holdCi(stack, await approved(stack, "6.9", f.words, { build: [{ write: { [f.path]: f.text } }] }), "hang");
    await stack.push("main", { [`e2e/moved-${held.id}.txt`]: "main moved\n" }, "main moves under the PR");
    await stack.owner.until(held.id, "behind main", (t) => !t.up_to_date, stack.patienceMs);
    expect(await mergeAround(stack, held)).toBe(true);
    const t = await stack.owner.phase(held.id, "parked", stack.patienceMs);
    expect(t.park_reason).toBe("merged-outside");
  }, 120_000);
});
