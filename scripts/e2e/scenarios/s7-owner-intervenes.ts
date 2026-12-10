// Design §6.7: the owner intervenes. Stop while the build runs: the ticket holds and its
// job is cancelled; a new approval builds it again and it merges. Halt: nothing is leased
// or merged while halted, and after resume the ticket goes on from where it stood.
import { assert, type Scenario } from "../world.ts";
import { actions, approved, waitingOn } from "./common.ts";

export const ownerIntervenes: Scenario = {
  id: "6.7",
  title: "the owner stops a ticket and halts the factory",
  asserts: 3,
  async run(w) {
    const o = w.owner;
    const id = await approved(w, "6.7", "Add `e2e/stopped.txt` containing `stopped`.",
      { build: [{ write: { "e2e/stopped.txt": "stopped\n" }, until_ms: Date.now() + 15_000 }, { write: { "e2e/stopped.txt": "stopped\n" } }] });
    await waitingOn(o, id, "job:running", w.patienceMs);
    assert((await o.stop(id)).status === 200, "the stop is taken");
    await o.phase(id, "hold", w.patienceMs);
    assert((await actions(o, id)).includes("Cancel"), "the running job is cancelled");
    await o.approve(id);
    await o.phase(id, "merged", w.patienceMs);

    await o.halt("e2e 6.7: halted by the scenario");
    try {
      const h = await approved(w, "6.7", "Add `e2e/halted.txt` containing `halted`.", { build: [{ write: { "e2e/halted.txt": "halted\n" } }] });
      const t = await waitingOn(o, h, "owner:resume", w.patienceMs);
      assert(t.phase === "build" && !(await actions(o, h)).includes("Lease"), "halted: the build is not leased");
      await o.resume();
      await o.phase(h, "merged", w.patienceMs);
    } finally {
      await o.resume().catch(() => undefined);
    }
  },
};
