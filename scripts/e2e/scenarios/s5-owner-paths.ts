// Design §6.5: a ticket on the owner's paths. After CI and the review it waits for the
// code owner's approval on GitHub, and merges once Leo approves the pull request. If its
// branch is behind main when it reaches the merge slot (the build left from an older main),
// the branch update moves the head past the owner's approval, and the ticket goes back to
// the owner for a second one (steps 5 to 7): Leo answers each ask. Each approval but the
// first follows a branch update.
import { assert, type Scenario } from "../world.ts";
import { actions, approved, fresh } from "./common.ts";

export const ownerPaths: Scenario = {
  id: "6.5",
  title: "a ticket on the owner's paths",
  asserts: 2,
  async run(w) {
    const o = w.owner;
    const f = fresh("owned", "owned");
    const id = await approved(w, "6.5", f.words, { build: [{ write: { [f.path]: f.text } }] });
    const first = await o.until(id, "waiting on the owner", (t) => t.waiting.on === "owner:github-review", w.patienceMs);
    assert(first.phase === "owner" && first.owner_lane, "the ticket is on the owner's lane, waiting for the owner");
    // Approve each head the factory asks about: the first, and the one after each branch update.
    let asked = "";
    for (let asks = 0; ; ) {
      const t = await o.until(id, "merged or asking the owner", (x) => x.phase === "merged" || (x.waiting.on === "owner:github-review" && x.head_sha !== asked), w.patienceMs);
      if (t.phase === "merged") break;
      if (++asks > 3) throw new Error(`T${id}: asked the owner ${asks} times`);
      asked = t.head_sha!;
      w.log(`6.5: the owner approves T${id} at ${asked.slice(0, 8)} (ask ${asks})`);
      await w.approvePr(t.pr_number!);
    }
    const a = await actions(o, id);
    const count = (k: string) => a.filter((x) => x === k).length;
    assert(a.includes("ToOwner") && count("OwnerApprove") === 1 + count("UpdateBranch"),
      `to the owner, approved once, and again after each branch update: ${a.join(" ")}`);
  },
};
