// Design §6.3: the runner dies mid-build. Its lease expires after lease_ttl_s without a
// heartbeat, the job is queued again at the cost of one environment retry, and the runner,
// started again, takes it and the ticket merges. (Killing the runner mid-build is a "Done
// when" line of issue 17.)
import { assert, type Scenario } from "../world.ts";
import { actions, approved, waitingOn } from "./common.ts";

export const runnerDies: Scenario = {
  id: "6.3",
  title: "a runner dies mid-build, and the job is taken again",
  asserts: 2,
  async run(w) {
    const id = await approved(w, "6.3", "Add `e2e/slow.txt` containing `slow`. Take your time.",
      { build: [{ write: { "e2e/slow.txt": "slow\n" }, until_ms: Date.now() + 15_000 }, { write: { "e2e/slow.txt": "slow\n" } }] });
    await waitingOn(w.owner, id, "job:running", w.patienceMs);
    await w.killRunner();
    await w.owner.until(id, "expired", (t) => t.env_used >= 1, w.patienceMs);
    await w.startRunner();
    const t = await w.owner.phase(id, "merged", w.patienceMs);
    const a = await actions(w.owner, id);
    assert(a.includes("Expire") && a.includes("BuildEnvFail"), `the lease expired and cost an environment retry: ${a.join(" ")}`);
    assert(t.env_used === 1 && t.work_used === 0, `one environment retry, no rework (env ${t.env_used}, work ${t.work_used})`);
  },
};
