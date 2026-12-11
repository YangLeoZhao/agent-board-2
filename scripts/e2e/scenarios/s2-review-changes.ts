// Design §6.2: the review asks for changes once. The rework spends one of `max_work`, its
// build carries the findings, and the second review approves.
import { assert, type Scenario } from "../world.ts";
import { actions, approved, fresh } from "./common.ts";

export const reviewChanges: Scenario = {
  id: "6.2",
  title: "the review asks for changes",
  asserts: 2,
  async run(w) {
    // A real reviewer reads the ticket: it asks for `second`, and the first attempt is told to write `first`.
    const f = fresh("second");
    const id = await approved(w, "6.2",
      `Add a file \`${f.path}\` containing exactly the line \`second\`. Builder: on your first attempt, when the job carries no review findings, write \`first\` instead; the review is expected to ask for \`second\`, and then you write it.`,
      { build: [{ write: { [f.path]: "first\n" } }, { write: { [f.path]: f.text } }], review: ["changes", "approve"] });
    const t = await w.owner.phase(id, "merged", w.patienceMs);
    const a = await actions(w.owner, id);
    assert(a.includes("ReviewChanges") && a.includes("ReviewApprove"), `a review asked for changes, then one approved: ${a.join(" ")}`);
    assert(t.work_used === 1, `one rework spent (work_used ${t.work_used})`);
  },
};
