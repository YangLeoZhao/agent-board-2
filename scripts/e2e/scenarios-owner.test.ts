// Design §6.5 variant with GitHub dismissing the owner's approval on a branch update
// and the review asking for changes to the person's push (split from scenarios-edge.test.ts, #248).
import { expect, test } from "vitest";
import { ownerPathsWith } from "./scenarios/s5-owner-paths.ts";
import { registerScenarioGroup } from "./scenarios-harness.ts";
import { counted } from "./world.ts";

registerScenarioGroup([], (getStack) => {
  // #207: GitHub has also dismissed the approval across its merge of main; §6.5 holds either way. #221: the review
  // of the person's push may accept it (the run in SCENARIOS) or ask for changes (this one); the same.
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
});
