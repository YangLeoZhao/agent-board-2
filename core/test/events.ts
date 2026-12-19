// Seeded random events for step, cut from core/step.random.test.ts so that the
// store's random test (server/random.test.ts) drives the same sequences.
import type { EffectKind, JobRow, Observation, TicketRow } from "../types.ts";
import { type Run, fp, reading, sha } from "./fixture.ts";

// mulberry32
export function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    chance: (p: number) => next() < p,
    int: (n: number) => Math.floor(next() * n),
    pick: <V>(xs: readonly V[]): V => xs[Math.floor(next() * xs.length)]!,
    weighted: <V>(xs: readonly [number, V][]): V => {
      let r = next() * xs.reduce((s, [w]) => s + w, 0);
      for (const [w, v] of xs) if ((r -= w) < 0) return v;
      return xs[xs.length - 1]![1];
    },
  };
}
export type Rng = ReturnType<typeof prng>;

// ---------------------------------------------------------------- the event generator

export function events(run: Run, g: Rng, effectKinds: Map<number, EffectKind>, fresh: () => string): (() => void)[] {
  const s = run.state;
  const out: [number, () => void][] = [];
  const tickets = Object.values(s.tickets);
  const active = tickets.filter((t) => !["merged", "parked", "hold", "idle"].includes(t.phase));
  if (active.length < 3 && tickets.length < 12) out.push([1, () => run.create(`t${fresh()}`, "body")]);
  const ci = () => g.weighted<"pending" | "pass" | "fail" | "error">([[2, "pending"], [5, "pass"], [2, "fail"], [0.5, "error"]]);

  for (const t of tickets) {
    const job = t.job_id === null ? null : s.jobs[t.job_id]!;
    out.push([["idle", "hold", "parked"].includes(t.phase) ? 3 : 0.1, () => run.approve(t.id)]);
    out.push([0.05, () => run.send("Approved", { ticket: t.id, spec_hash: "stale" })]);
    out.push([0.2, () => run.send("TicketEdited", { ticket: t.id, version: g.chance(0.9) ? t.version : t.version - 1, title: t.title, body: `b${fresh()}` })]);
    out.push([0.2, () => run.send("Stopped", { ticket: t.id })]);
    out.push([0.03, () => run.send("TicketArchived", { ticket: t.id })]);
    if (job?.state === "queued") {
      out.push([4, () => run.send("LeaseGranted", {
        job: job.id, runner: 1 + g.int(3), token: g.chance(0.95) ? s.factory.next_token : s.factory.next_token + 1,
        head_at_lease: t.head_sha, main_sha: g.chance(0.95) ? s.factory.main_sha : sha(fresh()),
      })]);
    }
    if (job?.state === "leased") {
      out.push([4, () => report(run, g, t, job, fresh)]);
      out.push([0.5, () => run.send("LeaseExpired", { job: job.id, token: job.token! })]);
      out.push([0.2, () => run.send("LeaseExpired", { job: job.id, token: job.token! + 1 })]);
    }
    if (t.pr === "open" && t.effect_id === null) out.push([3, () => run.send("PrObserved", observe(run, g, t, fresh, ci))]);
    if (t.pr === "open" && t.effect_id !== null) out.push([0.1, () => run.send("PrObserved", reading(s, t))]);
    if (t.effect_id !== null) out.push([3, () => answer(run, g, t, effectKinds.get(t.effect_id!)!, fresh)]);
    if (t.ci === "pending" && t.head_sha !== null) {
      out.push([0.2, () => run.send("CiTimedOut", { ticket: t.id, head_sha: t.head_sha! })]);
      out.push([0.2, () => run.send("EffectFailed", { effect: 1, kind: "RerunCi", code: "exhausted" }, t.id)]);
    }
  }
  out.push([s.factory.halted ? 1.5 : 0.15, () => run.send(s.factory.halted ? "Resumed" : "Halted", s.factory.halted ? {} : { reason: "owner", note: null })]);
  out.push([0.8, () => run.send("MainObserved", { main_sha: g.chance(0.7) && s.factory.main_sha ? s.factory.main_sha : sha(`m${fresh()}`), ci: g.weighted([[7, "pass"], [1, "fail"], [1, "pending"], [1, "error"]]) })]);
  out.push([0.02, () => run.send("InvariantViolated", { invariant: "test", ticket: 1, event: 1 })]);
  out.push([0.05, () => run.send("Stopped", { ticket: 999 })]);
  out.push([0.1, () => run.send("RunnerLimited", { runner: 1 + g.int(3) })]);
  out.push([0.3, () => run.send("RunnerRecovered", { runner: 1 + g.int(3) })]);
  out.push([0.05, () => run.send("FaultRaised", { class: "stuck", subject: `T${1 + g.int(3)}`, detail: {} })]);
  out.push([0.05, () => run.send("FaultResolved", { fault: 1 + g.int(3) })]);
  out.push([0.05, () => run.send("FaultAcked", { fault: 1 + g.int(3) })]);
  return [g.weighted(out)];
}

function report(run: Run, g: Rng, t: TicketRow, job: JobRow, fresh: () => string): void {
  const token = g.chance(0.95) ? job.token! : job.token! - 1;
  const runner = g.chance(0.95) ? job.runner_id! : 1 + (job.runner_id! % 3); // another runner's report on a live token
  if (job.kind === "build") {
    const kind = g.weighted([[6, "push"], [1, "none"], [1, "model"], [0.5, "workflow"], [1.5, "env"], [0.3, "bad"]] as const);
    const pushed = kind === "push" ? sha(fresh()) : kind === "bad" ? "not-a-sha" : null;
    const pr = t.pr_number ?? 1000 * t.id + t.pr_gen;
    const o: Observation | null =
      pushed === null || kind === "bad"
        ? null
        : {
            ...reading(run.state, t), pr_number: pr, head_sha: g.chance(0.9) ? pushed : sha(fresh()), behind_by: g.chance(0.8) ? 0 : 1,
            diff_fp: fp(pushed), owner_lane: g.chance(0.25), owner_review: null, ci: { sha: pushed, state: "pending", runs: [] },
          };
    run.send("JobReported", {
      job: job.id, token, runner, observation: o, diff: null,
      result: { pushed, pr_number: pr, failed_step: kind === "model" ? "model" : kind === "workflow" ? "workflow" : kind === "env" ? g.pick(["clone", "account", "push"] as const) : null, note: null, usage: null, leak: false },
    });
    return;
  }
  const kind = g.weighted([[6, "approve"], [2, "changes"], [1, "failed"], [0.3, "wrong-sha"], [0.3, "empty"], [0.3, "outside"]] as const);
  run.send("JobReported", {
    job: job.id, token, runner, observation: null,
    diff: [{ path: "a.ts", lines: kind === "outside" ? [2] : [1] }],
    result: {
      sha: kind === "wrong-sha" ? sha(fresh()) : job.head_at_lease!,
      verdict: kind === "approve" ? "approve" : kind === "changes" || kind === "empty" || kind === "outside" ? "changes" : null,
      findings: kind === "changes" || kind === "outside" ? [{ path: "a.ts", line: 1, text: "x" }] : [],
      failed_step: kind === "failed" ? g.pick(["clone", "model", "account"] as const) : null, note: null, usage: null, leak: false,
    },
  });
}

function observe(run: Run, g: Rng, t: TicketRow, fresh: () => string, ci: () => "pending" | "pass" | "fail" | "error"): Observation {
  const o = reading(run.state, t);
  const moved = g.chance(0.06);
  const head = moved ? sha(fresh()) : o.head_sha;
  const diff = moved ? fp(head) : o.diff_fp;
  const lane = g.chance(moved ? 0.3 : 0.05) ? !o.owner_lane : o.owner_lane;
  const runs = t.ci === "pending" && g.chance(0.7) ? [Number(fresh())] : [...(t.ci_seen ?? [])];
  return {
    ...o,
    state: g.chance(0.015) ? "closed" : "open",
    merged: g.chance(0.005),
    merge_sha: null,
    base_ref: g.chance(0.005) ? "other" : o.base_ref,
    head_sha: head,
    diff_fp: diff,
    behind_by: g.chance(0.15) ? 1 + g.int(2) : o.behind_by,
    owner_lane: lane,
    // A few review ids, so one review recurs across heads and diffs, as a review GitHub keeps or moves does.
    owner_review: lane && g.chance(0.5) ? ownerReview(String(1 + g.int(3)), g.chance(0.3), g.chance(0.8)) : null,
    ci: { sha: g.chance(0.95) ? head : sha(fresh()), state: ci(), runs },
  };
}

// An approving review as the adapter reports it; sometimes another owner's older approval of the same path is present too.
const ownerReview = (id: string, other: boolean, on_head: boolean) =>
  ({ state: "approved" as const, id, present: other && id !== "1" ? `1,${id}` : id, on_head });

function answer(run: Run, g: Rng, t: TicketRow, kind: EffectKind, fresh: () => string): void {
  const o = reading(run.state, t);
  if (kind === "UpdateBranch") {
    const outcome = g.weighted([[7, "updated"], [1.5, "conflict"], [1.5, "error"]] as const);
    const head = outcome === "updated" ? sha(fresh()) : o.head_sha;
    run.send("BranchAnswered", {
      ticket: t.id, outcome, sha: outcome === "updated" ? head : null,
      observation: {
        ...o, head_sha: head, behind_by: outcome === "updated" ? 0 : o.behind_by,
        diff_fp: g.chance(0.9) ? o.diff_fp : fp(fresh()),
        owner_review: o.owner_review !== null && g.chance(0.6) ? o.owner_review : null,
        ci: { sha: head, state: "pending", runs: [] },
      },
    });
    return;
  }
  const outcome = g.weighted([[7.5, "merged"], [1, "refused"], [1.5, "error"]] as const);
  if (outcome === "merged") {
    run.send("MergeAnswered", { ticket: t.id, outcome, merge_sha: sha(fresh()), observation: null });
    return;
  }
  const change = g.weighted([[1, "behind"], [1, "head"], [0.3, "closed"], [3, "none"]] as const);
  const head = change === "head" ? sha(fresh()) : o.head_sha;
  run.send("MergeAnswered", {
    ticket: t.id, outcome, merge_sha: null,
    observation: {
      ...o, head_sha: head, diff_fp: change === "head" ? fp(head) : o.diff_fp, behind_by: change === "behind" ? 1 : 0,
      state: change === "closed" ? "closed" : "open", owner_review: g.chance(0.8) ? o.owner_review : null,
    },
  });
}
