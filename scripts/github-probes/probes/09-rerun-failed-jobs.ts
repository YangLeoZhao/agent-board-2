import { type Json, must } from "../github.ts";
import { type Probe, ciDone, poll, prWithTestCode, verdict } from "../sandbox.ts";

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
    const snapRuns = async () => {
      const list: Json[] = must(await ctx.reviewer.runsForSha(p.head), 200).body.workflow_runs;
      return list.map((w) => ({
        id: w.id,
        check_suite_id: w.check_suite_id,
        status: w.status,
        conclusion: w.conclusion,
        run_attempt: w.run_attempt,
      }));
    };
    const before_workflow_runs = await snapRuns();
    const rerun = must(await ctx.reviewer.rerunFailed(run.id), 201);
    // Every check run named ci on the head, the first included, and each change of its status.
    const seen: { id: number; check_suite_id: number | null; status: string; conclusion: string | null; head_sha: string }[] = [];
    let while_running_workflow_runs: unknown = null;
    let rerun_while_running: { status: number; message: string | null } | null = null;
    const read = async () => {
      const all: Json[] = must(await ctx.reviewer.checkRuns(p.head, "all"), 200).body.check_runs;
      for (const c of all) {
        const prev = seen.findLast((s) => s.id === c.id);
        if (prev?.status !== c.status) {
          seen.push({
            id: c.id,
            check_suite_id: c.check_suite?.id ?? null,
            status: c.status,
            conclusion: c.conclusion,
            head_sha: c.head_sha,
          });
        }
      }
      if (rerun_while_running === null && all.some((c) => c.status !== "completed")) {
        while_running_workflow_runs = await snapRuns();
        const r2 = await ctx.reviewer.rerunFailed(run.id);
        rerun_while_running = { status: r2.status, message: r2.body?.message ?? null };
      }
      return all;
    };
    const restarted = (id: number) => seen.some((s) => s.id === id && s.status !== "completed");
    // Finished: a new run completed, or the first one restarted and completed again under its old id.
    const finished = (all: Json[]) =>
      all.some((c) => c.status === "completed" && (c.id !== first.id || restarted(first.id)));
    // Every run read here is on the head: the check runs are read for that SHA.
    const end = await poll(ctx.clock, read, finished, 15 * ctx.time.minute, ctx.time.pollMs);
    const after_workflow_runs = await snapRuns();
    const fresh = end.value.find((c: Json) => c.id !== first.id && c.status === "completed");
    return verdict(fresh !== undefined && restarted(fresh.id), {
      head: p.head,
      first: { id: first.id, conclusion: first.conclusion },
      workflow_run: run.id,
      rerun: rerun.status,
      before_workflow_runs,
      while_running_workflow_runs,
      rerun_while_running,
      after_workflow_runs,
      finished: end.done,
      seen,
    });
  },
};
