// The job's own limit (T216): a job reports before the server takes its lease back, whatever hangs.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { HOUR_MS, STUCK_MS, waits } from "../core/test/load.ts";
import type { LeaseGrant } from "../core/types.ts";
import { HARD_LIMIT_GRACE_MS } from "../server/do.ts";
import { END_MS, JOB_TEARDOWN_MS, type JobDeps, LeaseLost, runJob, START_MS } from "./job.ts";
import type { Sandbox, Sandboxes } from "./sandbox.ts";
import { SERVER_TIMEOUTS_MS } from "./server.ts";
import { BRANCH, jobDeps, local, nothingLeft, watched } from "./test/helpers.ts";
import { world, type World } from "./test/world.ts";

const TIMES = { startMs: 60_000, endMs: 10_000, teardownMs: 5_000, probeMinMs: 500 };

// The ticket's machines: the `n`th create (0 for the first) is given to `make`, which may answer in place of the local one.
function machines(w: World, make: (n: number, signal: AbortSignal | undefined, inner: () => Promise<Sandbox>) => Promise<Sandbox> | undefined) {
  const { sandboxes: inner, config } = watched(local(w), {});
  const signals: (AbortSignal | undefined)[] = [];
  const sandboxes: Sandboxes = {
    create(signal) {
      const n = signals.push(signal) - 1;
      return make(n, signal, () => inner.create(signal)) ?? inner.create(signal);
    },
  };
  return { local: { sandboxes, config }, made: () => signals.length };
}

// A start that ends only when its signal is aborted, by failing.
function untilAborted(signal: AbortSignal | undefined, settled: () => void): Promise<Sandbox> {
  return new Promise((_, reject) => {
    const end = () => (settled(), reject(new Error("the sandbox's start was ended")));
    if (signal?.aborted === true) end();
    else signal?.addEventListener("abort", end, { once: true });
  });
}

const never = () => new Promise<Sandbox>(() => {});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function review(w: World, script: object, wall_s: number): LeaseGrant {
  const head = w.commit(BRANCH, { "src/a.ts": "x\n" });
  return w.grant("review", script, { head_at_lease: head, pr_number: 57, wall_s });
}

async function timedJob(d: JobDeps) {
  const t0 = performance.now();
  const r = await runJob(d);
  return { r, ms: performance.now() - t0 };
}

const deps = (w: World, grant: LeaseGrant, l: ReturnType<typeof machines>["local"], signal: AbortSignal, over: Partial<JobDeps> = {}): JobDeps =>
  ({ ...jobDeps(w, grant, l, signal), log: (line) => void w.log.push(line), ...TIMES, ...over });

describe("the job's own limit", () => {
  test("the job's limit, its teardown, the lease request and two reports fit in the server's grace", () => {
    expect(END_MS + JOB_TEARDOWN_MS + SERVER_TIMEOUTS_MS.lease + 2 * SERVER_TIMEOUTS_MS.report + 1_000).toBeLessThanOrEqual(HARD_LIMIT_GRACE_MS);
    expect(START_MS).toBeLessThan(END_MS);
  });

  test("a probe whose machine starts only until the job's time ends is ended by it: the session's timeout is reported as model [local]", async () => {
    const w = await world();
    const pidfile = join(w.dir, "agent.pid");
    const grant = review(w, { pidfile, sleep_ms: HOUR_MS }, 1);
    let settled = false;
    const m = machines(w, (n, signal) => (n === 1 ? untilAborted(signal, () => (settled = true)) : undefined));
    const { r, ms } = await timedJob(deps(w, grant, m.local, new AbortController().signal));
    expect(ms).toBeLessThan(STUCK_MS);
    expect(r).toMatchObject({ failed_step: "model", verdict: null });
    expect(r.note).toMatch(/^session failed: timed out after 1 s/);
    expect(settled).toBe(true);
    await nothingLeft(w, pidfile);
  });

  test("a probe whose machine never starts, whatever its signal says, does not keep the job past its time [local]", async () => {
    const w = await world();
    const grant = review(w, { sleep_ms: HOUR_MS }, 1);
    const m = machines(w, (n) => (n === 1 ? never() : undefined));
    const asked = waits();
    const { r, ms } = await timedJob(deps(w, grant, m.local, new AbortController().signal));
    expect(ms).toBeLessThan(STUCK_MS);
    expect(asked).toContain(16_000); // wall_s + endMs + teardownMs
    expect(r).toMatchObject({ failed_step: "model", verdict: null });
    expect(r.note).toMatch(/^session failed: timed out after 1 s/);
  });

  test("with too little of the job's time left there is no probe, and the failure is model [local]", async () => {
    const w = await world();
    const grant = review(w, { sleep_ms: HOUR_MS }, 1);
    const m = machines(w, () => undefined);
    const { r } = await timedJob(deps(w, grant, m.local, new AbortController().signal, { probeMinMs: 60_000 }));
    expect(m.made()).toBe(1);
    expect(w.log.filter((l) => /^runner: J40: no probe: \d+ s are left of the job's time$/.test(l))).toHaveLength(1);
    expect(r).toMatchObject({ failed_step: "model" });
    expect(r.note).toMatch(/^session failed: timed out after 1 s/);
  });

  test("what a slow start takes beyond startMs comes off the session [local]", async () => {
    const w = await world();
    const grant = review(w, { sleep_ms: HOUR_MS }, 12);
    const m = machines(w, (n, _, inner) => (n === 0 ? wait(2_000).then(inner) : undefined));
    const { r, ms } = await timedJob(deps(w, grant, m.local, new AbortController().signal, { startMs: 0, probeMinMs: 60_000 }));
    expect(ms).toBeLessThan(STUCK_MS);
    expect(r).toMatchObject({ failed_step: "model" });
    const after = /^session failed: timed out after (\d+(?:\.\d)?) s/.exec(r.note ?? "");
    expect(after, r.note ?? "").not.toBeNull();
    expect(Number(after![1])).toBeLessThan(11);
  });

  test("a start that leaves less than half of wall_s fails the job in clone, and the agent never runs [local]", async () => {
    const w = await world();
    const pidfile = join(w.dir, "agent.pid");
    const grant = review(w, { pidfile, sleep_ms: HOUR_MS }, 2);
    const m = machines(w, (n, _, inner) => (n === 0 ? wait(1_500).then(inner) : undefined));
    const { r, ms } = await timedJob(deps(w, grant, m.local, new AbortController().signal, { startMs: 0 }));
    expect(ms).toBeLessThan(STUCK_MS);
    expect(r).toMatchObject({ failed_step: "clone", note: "clone: step error (JOB_TIME_OVER)" });
    expect(existsSync(pidfile)).toBe(false);
    expect(m.made()).toBe(1);
  });

  test("a first machine that starts only until the job's time ends fails the job in clone, in time [local]", async () => {
    const w = await world();
    const grant = review(w, { sleep_ms: HOUR_MS }, 1);
    let settled = false;
    const m = machines(w, (n, signal) => (n === 0 ? untilAborted(signal, () => (settled = true)) : undefined));
    const { r, ms } = await timedJob(deps(w, grant, m.local, new AbortController().signal));
    expect(ms).toBeLessThan(STUCK_MS);
    expect(r).toMatchObject({ failed_step: "clone", note: "clone: step error (JOB_TIME_OVER)" });
    expect(w.log).toContain("runner: J40: its limit of 11 s has passed: it is ended"); // wall_s and endMs
    expect(settled).toBe(true);
    expect(existsSync(join(w.work, "job"))).toBe(false); // no machine was made: the job's own directory is gone
  });

  test("a lease lost while the probe's machine starts ends that start, and the job gives no result [local]", async () => {
    const w = await world();
    const pidfile = join(w.dir, "agent.pid");
    const grant = review(w, { pidfile, sleep_ms: HOUR_MS }, 1);
    const lost = new AbortController();
    let settled = false;
    const m = machines(w, (n, signal) => {
      if (n !== 1) return undefined;
      setTimeout(() => lost.abort(), 100);
      return untilAborted(signal, () => (settled = true));
    });
    const times = { endMs: HOUR_MS };
    const t0 = performance.now();
    await expect(runJob(deps(w, grant, m.local, lost.signal, times))).rejects.toBeInstanceOf(LeaseLost);
    expect(performance.now() - t0).toBeLessThan(STUCK_MS);
    expect(settled).toBe(true);
    await nothingLeft(w, pidfile);
  });
});
