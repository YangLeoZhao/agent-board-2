import { type Json, must } from "../github.ts";
import { MINUTE, type Probe, ciDone, getPr, prWithTestCode, verdict, waitFor } from "../sandbox.ts";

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
    const seen: { id: number; status: string; head_sha: string }[] = [];
    const last = await waitFor(
      "the rerun to complete",
      async () => {
        const all: Json[] = must(await ctx.reviewer.checkRuns(p.head, "all"), 200).body.check_runs;
        for (const c of all.filter((x) => x.id !== first.id)) {
          const prev = seen.findLast((s) => s.id === c.id);
          if (prev?.status !== c.status) seen.push({ id: c.id, status: c.status, head_sha: c.head_sha });
        }
        return all.find((x) => x.id !== first.id);
      },
      (c: Json) => c?.status === "completed",
      15 * MINUTE,
      2000,
    );
    const head = (await getPr(ctx, p.number)).head.sha;
    return verdict(
      head === p.head &&
        last.head_sha === p.head &&
        seen.some((s) => s.id === last.id && s.status !== "completed") &&
        last.conclusion !== null,
      {
        head,
        first: { id: first.id, conclusion: first.conclusion },
        workflow_run: run.id,
        rerun: rerun.status,
        seen,
        last: { id: last.id, head_sha: last.head_sha, conclusion: last.conclusion },
      },
    );
  },
};
