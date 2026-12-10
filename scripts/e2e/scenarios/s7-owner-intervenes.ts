// Design §6.7: the owner intervenes. Stop while the build runs: the ticket holds and its
// job is cancelled; a new approval builds it again and it merges. Edit while it builds: the
// spec changes, the approval goes stale and the ticket holds; an approval at the new hash
// builds and reviews it again. Halt: nothing is leased or merged while halted, and after
// resume the ticket goes on from where it stood. (Stop while a merge call is out is not driven.)
import { assert, type Scenario } from "../world.ts";
import { actions, approved, fresh, waitingOn } from "./common.ts";

export const ownerIntervenes: Scenario = {
  id: "6.7",
  title: "the owner stops a ticket and halts the factory",
  asserts: 5,
  async run(w) {
    const o = w.owner;
    const f = fresh("stopped");
    const id = await approved(w, "6.7", f.words, { build: [{ write: { [f.path]: f.text }, until_ms: Date.now() + 15_000 }, { write: { [f.path]: f.text } }] });
    await waitingOn(o, id, "job:running", w.patienceMs);
    assert((await o.stop(id)).status === 200, "the stop is taken");
    await o.phase(id, "hold", w.patienceMs);
    assert((await actions(o, id)).includes("Cancel"), "the running job is cancelled");
    await o.approve(id);
    await o.phase(id, "merged", w.patienceMs);

    const e = fresh("edited");
    const ed = await approved(w, "6.7", e.words, { build: [{ write: { [e.path]: e.text }, until_ms: Date.now() + 10_000 }, { write: { [e.path]: e.text } }] });
    await waitingOn(o, ed, "job:running", w.patienceMs);
    const before = await o.ticket(ed);
    await o.edit(ed, `${before.title} (edited)`, before.body);
    const held = await o.phase(ed, "hold", w.patienceMs);
    assert(held.spec_hash !== before.spec_hash && held.approved_hash !== held.spec_hash, "the edit changed the spec and made the approval stale");
    await o.approve(ed); // at the new hash
    const after = await o.phase(ed, "merged", w.patienceMs);
    assert(after.approval_no === 2 && after.title.endsWith("(edited)"), `merged under the second approval, as edited (approval ${after.approval_no})`);

    await o.halt("e2e 6.7: halted by the scenario");
    try {
      const g = fresh("halted");
      const h = await approved(w, "6.7", g.words, { build: [{ write: { [g.path]: g.text } }] });
      const t = await waitingOn(o, h, "owner:resume", w.patienceMs);
      assert(t.phase === "build" && !(await actions(o, h)).includes("Lease"), "halted: the build is not leased");
      await o.resume();
      await o.phase(h, "merged", w.patienceMs);
    } finally {
      await o.resume().catch(() => undefined);
    }
  },
};
