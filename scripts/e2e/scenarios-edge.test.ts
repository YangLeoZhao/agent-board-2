// Design §6 scenarios 6.8 and 6.9 plus the 6.5-dismissed and 6.9-behind variants (see scenarios.test.ts).
import { expect, test } from "vitest";
import { approved, fresh, holdCi } from "./scenarios/common.ts";
import { ownerPathsWith } from "./scenarios/s5-owner-paths.ts";
import { mergeAround } from "./scenarios/s9-outside.ts";
import { registerScenarioGroup, SCENARIO_GROUPS } from "./scenarios-harness.ts";
import { counted } from "./world.ts";

registerScenarioGroup(SCENARIO_GROUPS.edge, (getStack) => {
  // #207: GitHub has also dismissed the approval across its merge of main; §6.5 holds either way. #221: the review
  // of the person's push may accept it (the run in SCENARIOS) or ask for changes (this one); the same. It runs
  // first: the last test before the replay must leave the factory settled, as §6.9's last wait does.
  test("§6.5 with GitHub dismissing the owner's approval on a branch update, and the review asking for changes to the person's push", async () => {
    const stack = getStack();
    counted.asserts = 0;
    stack.gh.updateFate = "dismissed";
    const s = ownerPathsWith("changes");
    try {
      await s.run(stack);
    } finally {
      stack.gh.updateFate = "moved";
    }
    expect(counted.asserts).toBe(s.asserts);
    expect(stack.lines.some((l) => l.includes("asked again at the rework's head")), "the review asked for changes to the person's push").toBe(true);
  }, 120_000);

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
