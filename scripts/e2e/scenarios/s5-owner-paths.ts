// Design §6.5: a ticket on the owner's paths. After CI and the review it waits for the
// code owner's approval on GitHub, and merges once Leo approves the pull request.
import { assert, type Scenario } from "../world.ts";
import { actions, approved, fresh, waitingOn } from "./common.ts";

export const ownerPaths: Scenario = {
  id: "6.5",
  title: "a ticket on the owner's paths",
  asserts: 2,
  async run(w) {
    const f = fresh("owned", "owned");
    const id = await approved(w, "6.5", f.words, { build: [{ write: { [f.path]: f.text } }] });
    const t = await waitingOn(w.owner, id, "owner:github-review", w.patienceMs);
    assert(t.phase === "owner" && t.owner_lane, "the ticket is on the owner's lane, waiting for the owner");
    await w.approvePr(t.pr_number!);
    await w.owner.phase(id, "merged", w.patienceMs);
    const a = await actions(w.owner, id);
    assert(a.includes("ToOwner") && a.includes("OwnerApprove"), `to the owner, then approved by the owner: ${a.join(" ")}`);
  },
};
