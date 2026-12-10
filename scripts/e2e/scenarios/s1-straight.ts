// Design §6.1, the straight path: approve, build, CI, review, merge, with no human action
// after the approval. The end state: merged, one approval's budget untouched, the merge
// recorded with all four checks, and the PR merged on GitHub at the head that was reviewed.
import { assert, type Scenario } from "../world.ts";
import { approved, fresh } from "./common.ts";

export const straight: Scenario = {
  id: "6.1",
  title: "the straight path",
  asserts: 9,
  async run(w) {
    const o = w.owner;
    const f = fresh("hello");
    const id = await approved(w, "6.1", f.words, { build: [{ write: { [f.path]: f.text } }] });
    const t = await o.phase(id, "merged", w.patienceMs);
    assert(t.work_used === 0 && t.env_used === 0, `no rework and no retry (work ${t.work_used}, env ${t.env_used})`);
    assert(t.merge_rec !== null && Object.values(t.merge_rec).every((v) => v === true || typeof v !== "boolean"), "the merge record holds");
    const kinds = (await o.events(id)).filter((e) => e.rejected === null).map((e) => e.kind);
    for (const k of ["TicketCreated", "Approved", "LeaseGranted", "JobReported", "PrObserved", "MergeAnswered"] as const) assert(kinds.includes(k), `${k} logged`);
    assert(kinds.filter((k) => k === "LeaseGranted").length === 2, "two jobs: one build, one review");
  },
};
