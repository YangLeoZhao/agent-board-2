// Design §6.3: the runner dies mid-build. Its lease expires after lease_ttl_s without a
// heartbeat, the job is queued again at the cost of one environment retry, and the runner,
// started again, takes it and the ticket merges. (Killing the runner mid-build is a "Done
// when" line of issue 17.) The scripted build holds past the kill and the expiry; the wait
// for the expiry is bounded by the lease, and the runner is started again whatever happened,
// so a failure here costs no later scenario its runner (#237).
import { assert, type Scenario } from "../world.ts";
import { actions, approved, fresh, leaseBoundMs, waitingOn } from "./common.ts";

export function runnerDiesWith(holdMs?: number, startBoundMs?: number): Scenario {
  return {
    id: "6.3",
    title: "a runner dies mid-build, and the job is taken again",
    asserts: 3,
    async run(w) {
      const f = fresh("slow");
      const until_ms = Date.now() + (holdMs ?? leaseBoundMs(w));
      const id = await approved(w, "6.3", f.words, { build: [{ write: { [f.path]: f.text }, until_ms }, { write: { [f.path]: f.text } }] });
      let [killed, ok] = [false, false];
      try {
        await waitingOn(w.owner, id, "job:running", startBoundMs ?? leaseBoundMs(w));
        killed = true;
        await w.killRunner();
        const early = (await w.owner.events(id)).filter((e) => e.rejected === null && e.kind === "JobReported");
        assert(early.length === 0, `the build was still running when the runner was killed (reported: ${early.map((e) => e.actions.join(" ")).join("; ")})`);
        await w.owner.until(id, "expired", (t) => t.env_used >= 1, leaseBoundMs(w));
        ok = true;
      } finally {
        if (killed) {
          await w.startRunner().catch((e) => {
            if (ok) throw e;
            w.log(`runner: not started again after the failure: ${(e as Error).message}`);
          });
        }
      }
      const t = await w.owner.phase(id, "merged", w.patienceMs);
      const a = await actions(w.owner, id);
      assert(a.includes("Expire") && a.includes("BuildEnvFail"), `the lease expired and cost an environment retry: ${a.join(" ")}`);
      assert(t.env_used === 1 && t.work_used === 0, `one environment retry, no rework (env ${t.env_used}, work ${t.work_used})`);
    },
  };
}

export const runnerDies = runnerDiesWith();
