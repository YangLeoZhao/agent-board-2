// Design §6.8: the server restarts while a merge call is out, and its answer is lost.
// On start the effect is pending again; carrying it out reads the PR first, finds it
// merged at the pinned sha, and answers `merged` without a second merge. (Restarting the
// Worker mid-merge is a "Done when" line of issue 17.)
import { assert, type Scenario } from "../world.ts";
import { approved } from "./common.ts";

export const crashes: Scenario = {
  id: "6.8",
  title: "the server restarts while a merge call is out",
  asserts: 2,
  async run(w) {
    const o = w.owner;
    const hold = w.holdMergeAnswer();
    let t;
    try {
      const id = await approved(w, "6.8", "Add `e2e/restart.txt` containing `restart`.", { build: [{ write: { "e2e/restart.txt": "restart\n" } }] });
      // Locally the answer is held, so `merging` is seen; for real the restart races the call.
      const at = await o.until(id, "merging", (t) => t.phase === "merging" || t.phase === "merged", w.patienceMs);
      if (at.phase === "merged") w.log("6.8: the merge answered before the restart: the race was lost, the end state still holds");
      await w.restartServer();
      hold.release();
      t = await o.phase(id, "merged", w.patienceMs);
      const merges = (await o.events(id)).filter((e) => e.kind === "MergeAnswered" && e.rejected === null);
      assert(merges.length === 1 && merges[0]!.payload.outcome === "merged", `one MergeAnswered, merged: ${JSON.stringify(merges.map((m) => m.payload.outcome))}`);
      assert(t.merge_rec !== null, "the merge is recorded");
    } finally {
      hold.release();
    }
  },
};
