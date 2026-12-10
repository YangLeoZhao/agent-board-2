// Design §6.2: the review asks for changes once. The rework spends one of `max_work`, its
// build carries the findings, and the second review approves.
import { assert, type Scenario } from "../world.ts";
import { actions, approved } from "./common.ts";

export const reviewChanges: Scenario = {
  id: "6.2",
  title: "the review asks for changes",
  asserts: 2,
  async run(w) {
    const id = await approved(w, "6.2",
      "Add `e2e/review.txt` containing `first`. When the review asks for changes, change it to `second`.",
      { build: [{ write: { "e2e/review.txt": "first\n" } }, { write: { "e2e/review.txt": "second\n" } }], review: ["changes", "approve"] });
    const t = await w.owner.phase(id, "merged", w.patienceMs);
    const a = await actions(w.owner, id);
    assert(a.includes("ReviewChanges") && a.includes("ReviewApprove"), `a review asked for changes, then one approved: ${a.join(" ")}`);
    assert(t.work_used === 1, `one rework spent (work_used ${t.work_used})`);
  },
};
