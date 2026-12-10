// Design §6.4: two tickets and a moving main. Both are approved on the same main; the
// first to the slot merges, which leaves the second behind, so the second's branch is
// updated from main, tested again, and merges without a second review.
import { assert, type Scenario } from "../world.ts";
import { actions, approved } from "./common.ts";

export const movingMain: Scenario = {
  id: "6.4",
  title: "two tickets and a moving main",
  asserts: 2,
  async run(w) {
    const a = await approved(w, "6.4", "Add `e2e/first.txt` containing `first`.", { build: [{ write: { "e2e/first.txt": "first\n" } }] });
    const b = await approved(w, "6.4", "Add `e2e/second.txt` containing `second`.", { build: [{ write: { "e2e/second.txt": "second\n" } }] });
    await w.owner.phase(a, "merged", w.patienceMs);
    await w.owner.phase(b, "merged", w.patienceMs);
    const [aa, ab] = [await actions(w.owner, a), await actions(w.owner, b)];
    const updated = [aa, ab].filter((x) => x.includes("MainAdvances") && x.includes("UpdateBranch"));
    assert(updated.length >= 1, `the ticket second to the slot saw main move and was updated: ${ab.join(" ")}`);
    assert(updated.every((x) => x.filter((k) => k === "ReviewApprove").length === 1), "the update kept the review: one review each");
  },
};
