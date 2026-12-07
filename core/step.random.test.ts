// step on seeded random sequences of events, 100,000 in all. For every action
// step applies:
// - commuting: the reducer is enabled on the abstract state before, and the
//   abstract state after is the reducer's result. No abstract field changes
//   outside an action, so the abstraction of the end state is the composition.
// - determinism: settle never finds two factory actions enabled (it throws).
// - queue refinement: each Ticket action is a Queue action or changes nothing in Queue.
// - a job parks with budget-env at exactly the event its ticket does.
// It also checks the single-row invariants the schema enforces, and that every action is reached.
import { isDeepStrictEqual } from "node:util";
import { describe, expect, test } from "vitest";
import * as Q from "./queue.ts";
import { abstract, callLease, callTicket, factoryAbstract, leaseAbstract, type Applied, type State, type StepResult } from "./step.ts";
import * as T from "./ticket.ts";
import { Run, fp, initial, reading, sha } from "./test/fixture.ts";
import type { EffectKind, JobRow, Observation, TicketId, TicketRow } from "./types.ts";

const SEEDS = 100;
const EVENTS = 1000;

// mulberry32
function prng(seed: number) {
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
type Rng = ReturnType<typeof prng>;

// ---------------------------------------------------------------- the event generator

function events(run: Run, g: Rng, effectKinds: Map<number, EffectKind>, fresh: () => string): (() => void)[] {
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
        head_at_lease: t.head_sha,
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
  if (job.kind === "build") {
    const kind = g.weighted([[6, "push"], [1, "none"], [1, "model"], [1.5, "env"], [0.3, "bad"]] as const);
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
      job: job.id, token, observation: o,
      result: { pushed, pr_number: pr, failed_step: kind === "model" ? "model" : kind === "env" ? g.pick(["clone", "account", "push"] as const) : null, note: null, usage: null },
    });
    return;
  }
  const kind = g.weighted([[6, "approve"], [2, "changes"], [1, "failed"], [0.3, "wrong-sha"], [0.3, "empty"]] as const);
  run.send("JobReported", {
    job: job.id, token, observation: null,
    result: {
      sha: kind === "wrong-sha" ? sha(fresh()) : job.head_at_lease!,
      verdict: kind === "approve" ? "approve" : kind === "changes" || kind === "empty" ? "changes" : null,
      findings: kind === "changes" ? [{ path: "a.ts", line: 1, text: "x" }] : [],
      failed_step: kind === "failed" ? g.pick(["clone", "model", "account"] as const) : null, note: null, usage: null,
    },
  });
}

function observe(run: Run, g: Rng, t: TicketRow, fresh: () => string, ci: () => "pending" | "pass" | "fail" | "error"): Observation {
  const o = reading(run.state, t);
  const moved = g.chance(0.06);
  const head = moved ? sha(fresh()) : o.head_sha;
  const diff = moved ? fp(head) : o.diff_fp;
  const lane = moved && g.chance(0.3) ? !o.owner_lane : o.owner_lane;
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
    owner_review: lane && g.chance(0.5) && diff !== null ? { state: "approved", sha: head, fp: g.chance(0.9) ? diff : fp(fresh()) } : null,
    ci: { sha: g.chance(0.95) ? head : sha(fresh()), state: ci(), runs },
  };
}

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
        owner_review: o.owner_review !== null && g.chance(0.6) ? { ...o.owner_review, sha: head } : null,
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

// ---------------------------------------------------------------- the checks

type Abs = Omit<T.TicketState, "halted">;
const strip = (s: T.TicketState): Abs => {
  const { halted: _, ...rest } = s;
  return rest;
};
const absOf = (st: State, t: TicketRow): Abs => strip(abstract(t, st.factory, t.job_id === null ? null : st.jobs[t.job_id]!));
const leaseOf = (j: JobRow) => ({ st: j.state, gen: j.gen, tok: j.token ?? 0, holder: j.runner_id });
const leaseProj = (s: { st: Record<string, string>; gen: Record<string, number>; tok: Record<string, number>; holder: Record<string, string | null> }, j: string) => ({
  st: s.st[j], gen: s.gen[j], tok: s.tok[j], holder: s.holder[j] === null ? null : Number(s.holder[j]!.slice(1)),
});

function fail(msg: string, ctx: unknown): never {
  throw new Error(`${msg}\n${JSON.stringify(ctx, null, 1).slice(0, 4000)}`);
}

function checkCommuting(before: State, r: StepResult): void {
  const known = new Map<TicketId, Abs>(Object.values(before.tickets).map((t) => [t.id, absOf(before, t)]));
  const jobs = new Map(Object.values(before.jobs).map((j) => [j.id, leaseOf(j)]));
  let halted = before.factory.halted;
  let next = before.factory.next_token;
  for (const a of r.trace) {
    if (a.spec === "Ticket") {
      const s0 = a.ticket === null ? factoryAbstract(a.before.factory) : abstract(a.before.ticket!, a.before.factory, a.before.job);
      if (s0.halted !== halted) fail(`${a.action}: halted changed outside an action`, a);
      if (a.ticket !== null) {
        const k = known.get(a.ticket);
        const mine = strip(s0);
        // Approve stamps the budgets from config before the reducer runs: MaxWork and MaxEnv are constants to it.
        const same = a.action === "Approve" ? isDeepStrictEqual({ ...k, maxWork: 0, maxEnv: 0 }, { ...mine, maxWork: 0, maxEnv: 0 }) : isDeepStrictEqual(k, mine);
        if (!same) fail(`${a.action} on T${a.ticket}: the abstract state changed outside an action`, { known: k, before: mine });
      }
      const s1 = callTicket(a.action, s0, a.args);
      if (s1 === null) fail(`${a.action}: not enabled on the abstract state before`, { s0, a });
      const got = a.ticket === null ? factoryAbstract(a.after.factory) : abstract(a.after.ticket!, a.after.factory, a.after.job);
      if (!isDeepStrictEqual(got, s1)) fail(`${a.action}: the state after is not the reducer's`, { want: s1, got });
      halted = got.halted;
      if (a.ticket !== null) known.set(a.ticket, strip(got));
      if (a.after.job !== null && !jobs.has(a.after.job.id)) {
        if (!isDeepStrictEqual(leaseOf(a.after.job), { st: "queued", gen: 0, tok: 0, holder: null })) fail("a new job is not Lease's Init", a.after.job);
        jobs.set(a.after.job.id, leaseOf(a.after.job));
      }
    } else {
      const j0 = a.before.job!;
      if (!isDeepStrictEqual(jobs.get(j0.id), leaseOf(j0)) || a.before.factory.next_token !== next) fail(`${a.action}: the lease changed outside an action`, a);
      const { k, s, j } = leaseAbstract(j0, a.before.factory, a.runner, a.runnerBusy);
      const s1 = callLease(a.action, k, s, j, a.runner, a.out === null ? null : { job: j, tok: a.tok!, out: a.out });
      if (s1 === null) fail(`${a.action}: not enabled on the lease before`, a);
      const got = leaseAbstract(a.after.job!, a.after.factory, null, false);
      if (!isDeepStrictEqual(leaseProj(got.s, j), leaseProj(s1, j)) || got.s.next !== s1.next) fail(`${a.action}: the lease after is not the reducer's`, { want: s1, got: got.s });
      jobs.set(j0.id, leaseOf(a.after.job!));
      next = s1.next;
    }
  }
  const end = r.state;
  if (end.factory.halted !== halted) fail("halted changed outside an action", r.actions);
  if (end.factory.next_token !== next) fail("next_token changed outside an action", r.actions);
  for (const t of Object.values(end.tickets)) {
    const k = known.get(t.id);
    if (k === undefined) {
      if (!isDeepStrictEqual(absOf(end, t), strip(T.Init(0, 0)))) fail(`T${t.id} was created in a state other than Init`, t);
    } else if (!isDeepStrictEqual(absOf(end, t), k)) fail(`T${t.id}: the end state is not the actions' composition`, { k, end: absOf(end, t), actions: r.actions });
  }
  for (const j of Object.values(end.jobs)) {
    if (!isDeepStrictEqual(jobs.get(j.id), leaseOf(j))) fail(`J${j.id}: the end state is not the actions' composition`, { want: jobs.get(j.id), got: leaseOf(j) });
  }
}

// Each ticket's Queue state (design §5.4). Idle is a Queue ticket that has not started, so it is `work`.
function queueOf(rows: Map<TicketId, TicketRow>): Q.QueueState {
  const ts = [...rows.values()];
  const st = (t: TicketRow): Q.St =>
    t.phase === "queued" ? "queued" : t.phase === "merge" ? "front" : t.phase === "ci" && t.slot ? "testing"
      : t.phase === "merging" ? "merging" : t.phase === "merged" ? "merged" : t.phase === "hold" || t.phase === "parked" ? "parked" : "work";
  const by = <V>(f: (t: TicketRow) => V) => Object.fromEntries(ts.map((t) => [String(t.id), f(t)]));
  const holder = ts.find((t) => t.slot);
  return {
    st: by(st), base: by((t) => (t.up_to_date ? 1 : 0)), tested: by((t) => t.ci === "pass"), work: by(() => 0),
    queue: ts.filter((t) => t.phase === "queued").sort((a, b) => a.queued_seq! - b.queued_seq! || a.id - b.id).map((t) => String(t.id)),
    holder: holder === undefined ? null : String(holder.id), main: 1,
    grants: by(() => 0), upd: by(() => 0), nAdvance: 0, nFail: 0, bad: false,
  };
}
const qProj = (q: Q.QueueState) => ({ st: q.st, queue: q.queue, holder: q.holder });

function checkQueue(before: State, r: StepResult): void {
  const rows = new Map(Object.values(before.tickets).map((t) => [t.id, t]));
  const K: Q.QueueConst = { tickets: [], maxWork: Infinity, maxAdvance: Infinity, maxFail: Infinity, useSlot: true, strictBase: true };
  for (const a of r.trace) {
    if (a.spec !== "Ticket" || a.ticket === null) continue;
    const q0 = queueOf(rows);
    rows.set(a.ticket, a.after.ticket!);
    const q1 = queueOf(rows);
    if (isDeepStrictEqual(qProj(q0), qProj(q1))) continue;
    const t = String(a.ticket);
    // A new approval starts a new Queue ticket.
    if (a.action === "Approve" && q1.st[t] === "work" && isDeepStrictEqual(q0.queue, q1.queue) && q0.holder === q1.holder) continue;
    const k = { ...K, tickets: Object.keys(q0.st) };
    const tries: [string, Q.QueueState | null][] = [
      ["Ready", Q.Ready(k, q0, t, q0.base[t]!)], ["Grant", Q.Grant(k, q0, t)], ["Update", Q.Update(k, q0, t)],
      ["Conflict", Q.Conflict(k, q0, t)], ["CiPass", Q.CiPass(k, q0, t)], ["CiFail", Q.CiFail(k, q0, t)],
      ["Request", Q.Request(k, q0, t)], ["Merged", Q.Merged(k, q0, t)], ["Refused", Q.Refused(k, q0, t)],
      ["Failed", Q.Failed(k, q0, t)], ["Leave", Q.Leave(k, q0, t)], ["Stop", Q.Stop(k, q0, t)],
    ];
    if (!tries.some(([, q]) => q !== null && isDeepStrictEqual(qProj(q), qProj(q1))))
      fail(`${a.action} on T${t} is no Queue action`, { before: qProj(q0), after: qProj(q1) });
  }
}

// The env-retry pair: a job parks with budget-env exactly when its ticket's
// BuildEnvFail or ReviewEnvFail parks the ticket. (A ticket can also park on
// CiEnv in the event its job succeeded: that job is not parked.)
function checkBudgetEnv(before: State, r: StepResult): void {
  const jobsParked = Object.values(r.state.jobs)
    .filter((j) => j.park_reason === "budget-env" && before.jobs[j.id]?.state !== "parked")
    .map((j) => j.id);
  const byTicket = r.trace
    .filter((a) => a.spec === "Ticket" && (a.action === "BuildEnvFail" || a.action === "ReviewEnvFail") && a.after.ticket!.phase === "parked")
    .map((a) => a.before.ticket!.job_id!);
  if (!isDeepStrictEqual(jobsParked.sort(), byTicket.sort())) fail("a job and its ticket parked with budget-env at different events", { jobsParked, byTicket, actions: r.actions });
}

function checkRows(r: StepResult): void {
  const s = r.state;
  const f = s.factory;
  if (f.halted !== (f.halt_reason !== null)) fail("factory: halted without a reason", f);
  const ts = Object.values(s.tickets);
  if (ts.filter((t) => t.slot).length > 1) fail("two tickets hold the slot", ts.filter((t) => t.slot).map((t) => t.id));
  const open = ts.filter((t) => t.pr === "open").map((t) => t.pr_number);
  if (new Set(open).size !== open.length) fail("two open tickets share a PR", open);
  for (const t of ts) {
    const j = t.job_id === null ? null : s.jobs[t.job_id]!;
    const bad =
      (t.slot && !["merge", "ci", "merging"].includes(t.phase)) ? "SlotShape" :
      (["merge", "merging"].includes(t.phase) && !t.slot) ? "SlotShape" :
      (t.slot !== (t.slot_seq !== null)) ? "slot_seq" :
      (["build", "review"].includes(t.phase) !== (j !== null)) ? "OneJob" :
      (j !== null && (j.kind !== t.phase || !["queued", "leased"].includes(j.state))) ? "OneJob kind" :
      (["build", "ci", "review", "owner", "queued", "merge", "merging"].includes(t.phase) && !(t.approved && t.approved_hash === t.spec_hash)) ? "WorkNeedsApproval" :
      ((t.phase === "merged") !== (t.merge_rec !== null)) ? "MergeRecorded" :
      (t.merge_rec !== null && !Object.values(t.merge_rec).every(Boolean)) ? "the merge invariants" :
      (t.work_used > t.max_work || t.env_used > t.max_env) ? "budgets" :
      ((t.phase === "parked") !== (t.park_reason !== null)) ? "park_reason" :
      ((t.pr === "none") !== (t.pr_number === null)) ? "pr_number" :
      ((t.phase === "queued") !== (t.queued_seq !== null)) ? "queued_seq" : null;
    if (bad !== null) fail(`T${t.id}: ${bad}`, t);
  }
  const live = new Map<number, number>();
  const held = new Map<number, number>();
  for (const j of Object.values(s.jobs)) {
    const bad =
      ((j.state === "leased") !== (j.token !== null)) ? "LeaseShape" :
      ((j.token !== null) !== (j.runner_id !== null)) ? "LeaseShape holder" :
      (j.gen > j.max_gen) ? "gen" :
      ((j.state === "succeeded") !== (j.outcome !== null)) ? "outcome" :
      ((j.state === "parked") !== (j.park_reason !== null)) ? "park_reason" : null;
    if (bad !== null) fail(`J${j.id}: ${bad}`, j);
    if (j.state === "queued" || j.state === "leased") live.set(j.ticket_id, (live.get(j.ticket_id) ?? 0) + 1);
    if (j.state === "leased") held.set(j.runner_id!, (held.get(j.runner_id!) ?? 0) + 1);
  }
  if ([...live.values(), ...held.values()].some((n) => n > 1)) fail("two live jobs for a ticket, or two leases for a runner", { live: [...live], held: [...held] });
  if (f.halted && r.effects.some((e) => ["MergePr", "UpdateBranch", "RerunCi"].includes(e.kind))) fail("NoHaltBreach", r.effects);
}

// ---------------------------------------------------------------- the runs

const TICKET_ACTIONS = [
  "Approve", "Edit", "Stop", "Halt", "Resume", "OwnerApprove", "OwnerRevoke", "BuildPush", "BuildNoChange", "BuildFail",
  "BuildEnvFail", "ReviewApprove", "ReviewChanges", "ReviewEnvFail", "CIDone", "CiPass", "CiRetry", "CiBlame", "Baseline",
  "CiEnv", "CiAgain", "Unqueue", "NeedReview", "ToOwner", "FromOwner", "SlotGrant", "UpdateBranch", "UpdateError",
  "RequestMerge", "PrClosed", "MergeOk", "MergeRefused", "MergeError", "OtherPush", "MainAdvances", "OtherClose",
];
const LEASE_ACTIONS = ["Lease", "Expire", "Cancel", "Deliver"];

describe("step on random events", () => {
  test(`${SEEDS * EVENTS} events: commuting, determinism, queue refinement, budget-env`, () => {
    const seen = new Map<string, number>();
    let rejected = 0;
    let merged = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const g = prng(seed);
      const run = new Run(initial(3));
      const effectKinds = new Map<number, EffectKind>();
      let n = 0;
      const fresh = () => String(seed * 1_000_000 + ++n);
      for (let i = 0; i < EVENTS; i++) {
        const before = run.state;
        try {
          for (const send of events(run, g, effectKinds, fresh)) send();
          const r = run.last!;
          if (r.rejected !== null) {
            rejected++;
            if (run.state !== before) fail("a rejected event changed the state", r.rejected);
            continue;
          }
          for (const e of r.effects) effectKinds.set(e.id, e.kind);
          for (const a of r.actions) seen.set(a, (seen.get(a) ?? 0) + 1);
          checkCommuting(before, r);
          checkQueue(before, r);
          checkBudgetEnv(before, r);
          checkRows(r);
        } catch (err) {
          throw new Error(`seed ${seed}, event ${i}: ${(err as Error).message}`);
        }
      }
      merged += Object.values(run.state.tickets).filter((t) => t.phase === "merged").length;
    }
    console.log(`actions: ${JSON.stringify(Object.fromEntries([...seen].sort()))}\nrejected events: ${rejected}, tickets merged: ${merged}`);
    const missing = [...TICKET_ACTIONS, ...LEASE_ACTIONS].filter((a) => !seen.has(a));
    expect(missing).toEqual([]);
  }, 120_000);
});
