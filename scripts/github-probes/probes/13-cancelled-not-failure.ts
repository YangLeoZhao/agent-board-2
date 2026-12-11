import { type Json, must } from "../github.ts";
import { type Probe, ciDone, prWithTestCode, verdict, waitFor } from "../sandbox.ts";

// Keeps the job running long enough to be cancelled.
const SLOW = "import time\ntime.sleep(600)";

export const probe: Probe = {
  name: "13-cancelled-not-failure",
  // The design assumes the same of a timed-out run. Timing a job out needs a short `timeout-minutes`
  // in the sandbox's workflow, which the probes may not change, so that half is not probed.
  assumption: "A cancelled workflow run reports a conclusion other than `failure`.",
  async run(ctx) {
    const p = await prWithTestCode(ctx, "13", SLOW);
    const started = await waitFor(
      ctx.clock,
      "ci to start",
      async () => must(await ctx.reviewer.checkRuns(p.head, "latest"), 200).body.check_runs[0],
      (c: Json) => c !== undefined,
      5 * ctx.time.minute,
      ctx.time.pollMs,
    );
    if (started.status === "completed") throw new Error(`ci completed before it could be cancelled: ${started.conclusion}`);
    // The workflow run can lag behind the first check run; wait until GitHub lists it.
    const run = await waitFor(
      ctx.clock,
      `workflow run for check suite ${started.check_suite.id}`,
      async () => must(await ctx.reviewer.runsOfSuite(started.check_suite.id), 200).body.workflow_runs[0],
      (r: Json) => r !== undefined,
      ctx.time.minute,
      ctx.time.pollMs,
    );
    const cancel = must(await ctx.reviewer.cancelRun(run.id), 202);
    const done = await ciDone(ctx, p.head);
    return verdict(done.conclusion !== "failure", {
      workflow_run: run.id,
      cancel: cancel.status,
      conclusion: done.conclusion,
    });
  },
};
