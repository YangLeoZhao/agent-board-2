// Design §6.1, the straight path: approve, build, CI, review, merge, with no human action
// after the approval. The end state: merged, one approval's budget untouched, the merge
// recorded with all four checks, and the PR merged on GitHub at the head that was reviewed.
import { assert, type Scenario } from "../world.ts";

export const straight: Scenario = {
  id: "6.1",
  title: "the straight path",
  asserts: 9,
  async run(w) {
    const o = w.owner;
    const id = await o.create("e2e 6.1: add a greeting",
      w.body("Add a file `e2e/greeting.txt` containing exactly the line `hello`. Change nothing else.", { build: [{ write: { "e2e/greeting.txt": "hello\n" } }] }));
    await o.approve(id);
    const t = await o.phase(id, "merged", w.patienceMs);
    assert(t.work_used === 0 && t.env_used === 0, `no rework and no retry (work ${t.work_used}, env ${t.env_used})`);
    assert(t.merge_rec !== null && Object.values(t.merge_rec).every((v) => v === true || typeof v !== "boolean"), "the merge record holds");
    const kinds = (await o.events(id)).filter((e) => e.rejected === null).map((e) => e.kind);
    for (const k of ["TicketCreated", "Approved", "LeaseGranted", "JobReported", "PrObserved", "MergeAnswered"] as const) assert(kinds.includes(k), `${k} logged`);
    assert(kinds.filter((k) => k === "LeaseGranted").length === 2, "two jobs: one build, one review");
  },
};
