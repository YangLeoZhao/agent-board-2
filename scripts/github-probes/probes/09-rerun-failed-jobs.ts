import { type Json, must } from "../github.ts";
import { MINUTE, type Probe, ciDone, getPr, poll, prWithTestCode, verdict } from "../sandbox.ts";

// Fails after a pause, so that a rerun is pending long enough to be seen.
const FAIL = 'import time\ntime.sleep(30)\nraise RuntimeError("github-probes: this test fails on purpose")';

export const probe: Probe = {
  name: "09-rerun-failed-jobs",
  assumption:
    "Rerunning failed jobs turns the check to pending and then to a final state, on the same SHA, under new check-run ids.",
  async run(ctx) {
    const p = await prWithTestCode(ctx, "09", FAIL);
    const first = await ciDone(ctx, p.head);
    if (first.conclusion !== "failure") throw new Error(`ci concluded ${first.conclusion} on a head whose test fails`);
    const runs: Json[] = must(await ctx.reviewer.runsOfSuite(first.check_suite.id), 200).body.workflow_runs;
    const run = runs[0];
    if (!run) throw new Error(`no workflow run for check suite ${first.check_suite.id}`);
    const rerun = must(await ctx.reviewer.rerunFailed(run.id), 201);
    // Every check run named ci on the head, the first included, and each change of its status.
    const seen: { id: number; status: string; conclusion: string | null; head_sha: string }[] = [];
    const read = async () => {
      const all: Json[] = must(await ctx.reviewer.checkRuns(p.head, "all"), 200).body.check_runs;
      for (const c of all) {
        const prev = seen.findLast((s) => s.id === c.id);
        if (prev?.status !== c.status) seen.push({ id: c.id, status: c.status, conclusion: c.conclusion, head_sha: c.head_sha });
      }
      return all;
    };
    const restarted = (id: number) => seen.some((s) => s.id === id && s.status !== "completed");
    // Finished: a new run completed, or the first one restarted and completed again under its old id.
    const finished = (all: Json[]) =>
      all.some((c) => c.status === "completed" && (c.id !== first.id || restarted(first.id)));
    const end = await poll(read, finished, 15 * MINUTE, 2000);
    const fresh = end.value.find((c: Json) => c.id !== first.id && c.status === "completed");
    const head = (await getPr(ctx, p.number)).head.sha;
    return verdict(
      end.done &&
        fresh !== undefined &&
        head === p.head &&
        fresh.head_sha === p.head &&
        restarted(fresh.id) &&
        fresh.conclusion !== null,
      {
        head,
        first: { id: first.id, conclusion: first.conclusion },
        workflow_run: run.id,
        rerun: rerun.status,
        finished: end.done,
        seen,
      },
    );
  },
};
