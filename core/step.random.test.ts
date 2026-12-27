// step on seeded random sequences of events, 100,000 in all with the seat claude alone, and 20,000 more that start
// with both seats required and also send SeatsSet (T204). For every action
// step applies:
// - commuting: the reducer is enabled on the abstract state before, and the
//   abstract state after is the reducer's result. No abstract field changes
//   outside an action, so the abstraction of the end state is the composition.
// - determinism: settle never finds two factory actions enabled (it throws).
// - queue refinement: each Ticket action is a Queue action or changes nothing in Queue.
// - a job parks with budget-env at exactly the event its ticket does, with one seat or two.
// - the door (#406): the Door state after is the one before, changed by exactly the recorded Door actions,
//   each replayed through core/door.ts; and time alone does what Ripen and Expire do, and no more.
//   The owner's number of proposals a day (T366) is invalid out of 1 to 12, and not enabled when it is the one there is.
// - with two seats, the seat outside's verdict (SeatReported), right and wrong ones, is one of the events; so is the
//   owner's pause of a runner (T282), and no runner paused is granted a job.
// - no review of the seat claude is leased to the runner whose report pushed the head it reviews (T280).
// - an outside reviewer's answer (T196), tried every tenth event and thrown away: taken, and it moves nothing
//   but its job's `outside`. Not one of the events: that would change every sequence.
// It also checks the single-row invariants the schema enforces, that a ticket neither in build nor in review has no
// queued or leased job (with two seats, the other seat's job too), and that every action is reached.
import { isDeepStrictEqual } from "node:util";
import { describe, expect, test } from "vitest";
import * as D from "./door.ts";
import * as O from "./order.ts";
import * as Q from "./queue.ts";
import { abstract, callDoor, callLease, callTicket, doorAbstract, factoryAbstract, leaseAbstract, orderOf, step, type Applied, type State, type StepResult } from "./step.ts";
import * as T from "./ticket.ts";
import { events, prng } from "./test/events.ts";
import { Run, initial, withDoctor } from "./test/fixture.ts";
import type { EffectKind, JobRow, TicketId, TicketRow, Ts } from "./types.ts";

const SEEDS = 100;
const EVENTS = 1000;
const SEEDS_2 = 20; // the second, shorter run, with two seats

// ---------------------------------------------------------------- the checks

// `halted` and `need` are the factory's, not the ticket's: each changes for every ticket in one action on one of them.
type Abs = Omit<T.TicketState, "halted" | "need">;
const strip = (s: T.TicketState): Abs => {
  const { halted: _, need: __, ...rest } = s;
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
  // Every job made in the event starts as Lease's Init: a review asks each seat at once, and the trace has only the ticket's own.
  const INIT = { st: "queued", gen: 0, tok: 0, holder: null } as const;
  for (const j of Object.values(r.state.jobs)) if (before.jobs[j.id] === undefined) jobs.set(j.id, INIT);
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
      if (a.after.job !== null && before.jobs[a.after.job.id] === undefined && !isDeepStrictEqual(leaseOf(a.after.job), jobs.get(a.after.job.id))) {
        fail("a new job is not Lease's Init", a.after.job);
      }
    } else if (a.spec === "Lease") {
      const j0 = a.before.job!;
      if (!isDeepStrictEqual(jobs.get(j0.id), leaseOf(j0)) || a.before.factory.next_token !== next) fail(`${a.action}: the lease changed outside an action`, a);
      const { k, s, j } = leaseAbstract(j0, a.before.factory, a.runner, a.runnerBusy, a.runnerPaused, a.runnerCan);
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
  const born = r.trace.flatMap((a) => (a.spec === "Door" && a.action === "ApproveFix" ? [a.ticket] : []));
  for (const t of Object.values(end.tickets)) {
    const k = known.get(t.id);
    if (k === undefined && born.includes(t.id)) {
      const { max_work, max_env } = end.config.budgets;
      if (!isDeepStrictEqual(absOf(end, t), strip(T.Born(max_work, max_env, before.factory.halted)!))) fail(`T${t.id} was born in a state other than Born`, t);
      if (!isDeepStrictEqual(leaseOf(end.jobs[t.job_id!]!), INIT)) fail("a new job is not Lease's Init", t);
    } else if (k === undefined) {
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
    if ((a.action === "Approve" || a.action === "MachineRetry") && q1.st[t] === "work" && isDeepStrictEqual(q0.queue, q1.queue) && q0.holder === q1.holder) continue;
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
    .flatMap((a) => (a.spec === "Ticket" && (a.action === "BuildEnvFail" || a.action === "ReviewEnvFail") && a.after.ticket!.phase === "parked" ? [a.before.ticket!.job_id!] : []));
  if (!isDeepStrictEqual(jobsParked.sort(), byTicket.sort())) fail("a job and its ticket parked with budget-env at different events", { jobsParked, byTicket, actions: r.actions });
}

// The Door state, less what no rule reads: whether a ticket not parked may heal, who is disabled while no proposal is
// being checked (it is read off the rows when one is), and all but its end of a parent
// that was archived, which the door no longer watches (its server phase may move on, from `owner`).
function doorProj(s: D.DoorState, st: State): unknown[] {
  return Object.keys(s.phase).sort().map((t): unknown[] => {
    const over = t.startsWith("T") && (st.tickets[Number(t.slice(1))]!.archived || s.phase[t] === "merged");
    return over ? [t, "over", s.phase[t] === "superseded", s.fixes[t]] : [
      t, s.phase[t], s.origin[t], s.parent[t], s.after[t], s.phase[t] === "parked" && s.healable[t], s.fixes[t], s.proposer[t], s.passes[t], s.failed[t], s.ripe[t], s.retries[t], s.by[t],
    ];
  }).concat([[s.used, s.systemic, s.door, s.streak, s.cap], Object.values(s.phase).includes("proposed") ? s.off : []]);
}

function checkDoor(before: State, r: StepResult, was: Ts, ts: Ts): void {
  // Time first, alone: the window closes, the limit passes, a day ends.
  let clock = doorAbstract(before, was).s;
  const { k: k0, s: now } = doorAbstract(before, ts);
  for (const x of Object.keys(now.phase)) {
    if (now.ripe[x] !== clock.ripe[x]) clock = D.Ripen(k0, clock, x) ?? fail(`${x}: ripe, and Ripen is not enabled`, clock);
    if (now.failed[x] !== clock.failed[x]) clock = D.Expire(k0, clock, x) ?? fail(`${x}: failed, and Expire is not enabled`, clock);
  }
  if (now.used > clock.used || !isDeepStrictEqual(doorProj({ ...clock, used: now.used }, before), doorProj(now, before))) fail("time changed the door", { clock, now });
  const made = r.trace.flatMap((a) => (a.spec === "Door" && a.action === "Propose" ? [a.args as string[]] : []))[0];
  let { k, s } = doorAbstract(before, ts, made === undefined ? {} : { parent: Number(made[0]!.slice(1)), proposal: Number(made[1]!.slice(1)) });
  for (const a of r.trace) if (a.spec === "Door") s = callDoor(a.action, k, s, a.args) ?? fail(`Door.${a.action}: not enabled on the state before`, { a, s });
  const end = doorAbstract(r.state, ts).s;
  // A pass that is void past the limit leaves the proposal expired at once: Expire is the clock's, and never recorded.
  if (r.actions.includes("Door.Disable")) for (const x of Object.keys(end.failed)) if (end.failed[x] && !s.failed[x]) s = D.Expire(k, s, x) ?? fail(`${x}: failed, and Expire is not enabled`, s);
  // `systemic` is the factory's and the faults': the environment's to change.
  const [want, got] = [doorProj({ ...s, systemic: end.systemic }, r.state), doorProj(end, r.state)];
  if (!isDeepStrictEqual(got, want)) {
    const [w, g] = [want, got].map((x, i, all) => x.filter((_, j) => !isDeepStrictEqual(x[j], all[1 - i]![j])));
    fail(`the door is not the recorded actions' composition (${r.actions.join(", ")})`, { want: w, got: g });
  }
}

// A refused FixStep: the door owes that proposal nothing. A step it wrongly refused would be owed for ever.
function checkOwed(before: State, run: Run): void {
  const e = run.sent!;
  if (e.kind !== "FixStep") return;
  const { k, s } = doorAbstract(before, e.ts);
  const owed = (["Drop", "ApproveFix", "AfterFix"] as const).filter((a) => callDoor(a, k, s, [`P${e.payload.proposal}`]) !== null);
  if (owed.length > 0) fail(`a FixStep was refused with ${owed.join(" and ")} enabled`, s);
}

function checkRows(r: StepResult): void {
  const s = r.state;
  const f = s.factory;
  if (f.halted !== (f.halt_reason !== null)) fail("factory: halted without a reason", f);
  if ((f.baseline === "red" && !f.main_red) || (f.baseline === "green" && f.main_red)) fail("factory: main_red is not what main's last verdict was", f);
  const ts = Object.values(s.tickets);
  if (ts.filter((t) => t.slot).length > 1) fail("two tickets hold the slot", ts.filter((t) => t.slot).map((t) => t.id));
  const open = ts.filter((t) => t.pr === "open").map((t) => t.pr_number);
  if (new Set(open).size !== open.length) fail("two open tickets share a PR", open);
  const order = orderOf(s.tickets, f.main_sha);
  for (const t of ts) {
    const j = t.job_id === null ? null : s.jobs[t.job_id]!;
    if ((["ci", "review", "owner", "queued", "merge", "merging", "merged"].includes(t.phase) || (t.phase === "build" && j?.state === "leased")) &&
      !O.ready(order, t.id)) fail("a ticket works before all it names have merged", t);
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
  // A ticket neither in build nor in review has no live job: not its own, and not another seat's.
  const idle = [...live.keys()].filter((t) => !["build", "review"].includes(s.tickets[t]!.phase));
  if (idle.length > 0) fail("a live job for a ticket neither in build nor in review", idle.map((t) => s.tickets[t]));
  // A ticket in review has a live job for each seat it asked; any other, one at most.
  const most = (t: TicketId) => Math.max(1, s.tickets[t]!.rev_open.length);
  if ([...live].some(([t, n]) => n > most(t)) || [...held.values()].some((n) => n > 1)) fail("more live jobs for a ticket than its seats, or two leases for a runner", { live: [...live], held: [...held] });
  if (f.halted && r.effects.some((e) => ["MergePr", "UpdateBranch", "RerunCi"].includes(e.kind))) fail("NoHaltBreach", r.effects);
}

// Who pushed each head, by each accepted report that pushed it: `${ticket} ${sha}`.
type Pushers = Map<string, number>;
const pushedBy = (p: Pushers, j: JobRow): number | undefined => p.get(`${j.ticket_id} ${j.head_at_lease}`);
function checkOwnReview(r: StepResult, p: Pushers): void {
  for (const j of Object.values(r.state.jobs)) {
    if (j.kind === "review" && j.seat === "claude" && j.state === "leased" && pushedBy(p, j) === j.runner_id) fail(`J${j.id}: a review leased to the runner that pushed its head`, j);
  }
}

// An answer to the newest review job by the enabled `check` key, on the state reached; false when there is no such
// job or key. It must be taken with no action, effect or trace, and change nothing but that job's `outside`.
function checkOutside(run: Run): boolean {
  const s = run.state;
  const job = Object.values(s.jobs).filter((j) => j.kind === "review").sort((a, b) => b.id - a.id)[0];
  const key = Object.values(s.runners).find((r) => r.enabled && r.can.includes("check"));
  if (job === undefined || key === undefined) return false;
  const head = job.listed_head;
  if (head === null) return false;
  const r = step(s, {
    seq: run.seq + 1, ts: run.ts, actor: `runner:${key.id}`, ticket_id: null, kind: "OutsideReviewed",
    payload: { runner: key.id, job: job.id, head, verdict: "changes", findings: [{ path: null, line: null, text: "outside" }] },
  });
  if (r.rejected !== null || r.actions.length > 0 || r.effects.length > 0 || r.trace.length > 0) fail("an outside answer was refused, or did something", r);
  const outside = r.state.jobs[job.id]!.outside;
  if (outside.length !== job.outside.length + 1) fail("an outside answer was not recorded", outside);
  if (!isDeepStrictEqual(r.state, { ...s, jobs: { ...s.jobs, [job.id]: { ...job, outside } } })) fail("an outside answer changed more than its job's answers", r.rows);
  return true;
}

// ---------------------------------------------------------------- the runs

const TICKET_ACTIONS = [
  "Approve", "Edit", "Stop", "Halt", "Resume", "OwnerApprove", "OwnerRevoke", "BuildPush", "BuildNoChange", "BuildFail",
  "BuildEnvFail", "BuildWorkflow", "ReviewApprove", "ReviewChanges", "ReviewEnvFail", "CIDone", "CiPass", "CiRetry", "CiBlame", "Baseline",
  "CiEnv", "CiAgain", "Unqueue", "NeedReview", "ToOwner", "FromOwner", "SlotGrant", "UpdateBranch", "UpdateError",
  "RequestMerge", "MachineRetry", "PrClosed", "MergeOk", "MergeRefused", "MergeError", "OtherPush", "MainAdvances", "OtherClose", "OwnerLaneChange",
];
const LEASE_ACTIONS = ["Lease", "Expire", "Cancel", "Deliver"];
const DOOR_ACTIONS = [
  "OwnerApprove", "OwnerArchive", "OwnerEdit", "OwnerHold", "Close", "Reopen", "Disable", "Park", "Merge", "CheckPass", "CheckFail",
  "Propose", "ApproveFix", "Drop", "AfterFix", "SetCap",
].map((a) => `Door.${a}`);

interface Tally {
  readonly seen: Map<string, number>;
  readonly ends: Set<string>; // how proposals ended
  rejected: number;
  merged: number;
  outside: number;
  readonly seat: Map<string, number>; // SeatReported: each verdict taken, and the refusals
  paused: number; // grants refused to a runner the owner paused (T282)
  own: number; // grants of a review refused to the runner that pushed its head (T280)
  readonly caps: Set<string>; // DoorSet with a number (T366): the number, and how it was taken
  orderRefused: number;
  orderGranted: number;
}

// `seeds` runs of `count` events each from `start`, every check on every event.
function runs(seeds: number, count: number, start: () => State, seats: boolean): Tally {
  const tally: Tally = { seen: new Map(), ends: new Set(), rejected: 0, merged: 0, outside: 0, seat: new Map(), paused: 0, own: 0, caps: new Set(), orderRefused: 0, orderGranted: 0 };
  const { seen, ends } = tally;
  for (let seed = 1; seed <= seeds; seed++) {
    const g = prng(seed + 100);
    const run = new Run(start());
    const effectKinds = new Map<number, EffectKind>();
    const pushers: Pushers = new Map();
    let n = 0;
    const fresh = () => String(seed * 1_000_000 + ++n);
    for (let i = 0; i < count; i++) {
      const before = run.state;
      const was = run.ts;
      try {
        for (const send of events(run, g, effectKinds, fresh, seats)) send();
        if (i % 10 === 9 && checkOutside(run)) tally.outside++;
        const r = run.last!;
        const e = run.sent!;
        if (e.kind === "SeatReported") {
          const k = r.rejected ?? e.payload.verdict;
          tally.seat.set(k, (tally.seat.get(k) ?? 0) + 1);
        }
        if (e.kind === "DoorSet" && "proposals_a_day" in e.payload) {
          const n = e.payload.proposals_a_day;
          const want = !D.CAPS.includes(n) ? "invalid" : n === before.factory.proposals_a_day ? "not-enabled" : null;
          if (r.rejected !== want) fail(`DoorSet ${n} on ${before.factory.proposals_a_day}: ${r.rejected}, not ${want}`, r.actions);
          tally.caps.add(`${n} ${r.rejected}`);
        }
        if (e.kind === "LeaseGranted" && (before.runners[e.payload.runner]?.paused_since ?? null) !== null) {
          if (r.rejected === null) fail(`a runner the owner paused was granted J${e.payload.job}`, before.runners[e.payload.runner]);
          tally.paused++;
        }
        const offered = e.kind === "LeaseGranted" ? before.jobs[e.payload.job] : undefined;
        if (offered?.kind === "build" && offered.state === "queued") {
          const t = before.tickets[offered.ticket_id]!;
          const order = orderOf(before.tickets, before.factory.main_sha);
          const starts = O.Start({ n: before.next.ticket - 1 }, { ...order, told: {} }, t.id) !== null;
          if (t.after.length > 0) {
            const without = { ...before, tickets: { ...before.tickets, [t.id]: { ...t, after: [] } } };
            if (step(without, e).rejected === null) {
              if ((r.rejected === null) !== starts) fail("lease does not agree with Order.Start", { t, order, r });
              if (starts) tally.orderGranted++;
              else tally.orderRefused++;
            }
          }
          if (r.rejected === null && !starts) fail("build leased without Order.Start", { t, order });
        }
        if (e.kind === "LeaseGranted" && offered?.kind === "review" && offered.seat === "claude" &&
          pushedBy(pushers, { ...offered, head_at_lease: before.tickets[offered.ticket_id]!.head_sha }) === e.payload.runner) {
          if (r.rejected === null) fail(`J${offered.id} was granted to the runner that pushed its head`, offered);
          tally.own++;
        }
        if (r.rejected !== null) {
          tally.rejected++;
          if (run.state !== before) fail("a rejected event changed the state", r.rejected);
          checkOwed(before, run);
          continue;
        }
        for (const e of r.effects) effectKinds.set(e.id, e.kind);
        for (const a of r.actions) seen.set(a, (seen.get(a) ?? 0) + 1);
        checkCommuting(before, r);
        checkQueue(before, r);
        checkBudgetEnv(before, r);
        checkDoor(before, r, was, run.ts);
        for (const x of r.rows.proposals) ends.add(`${x.after_merge} ${x.state} ${x.reason}`);
        if (e.kind === "JobReported" && "pushed" in e.payload.result && e.payload.result.pushed !== null) {
          pushers.set(`${before.jobs[e.payload.job]!.ticket_id} ${e.payload.result.pushed}`, e.payload.runner);
        }
        checkRows(r);
        checkOwnReview(r, pushers);
      } catch (err) {
        throw new Error(`seed ${seed}, event ${i}: ${(err as Error).message}`);
      }
    }
    tally.merged += Object.values(run.state.tickets).filter((t) => t.phase === "merged").length;
  }
  console.log(`actions: ${JSON.stringify(Object.fromEntries([...seen].sort()))}\nrejected events: ${tally.rejected}, tickets merged: ${tally.merged}, outside answers: ${tally.outside}, grants refused to a paused runner: ${tally.paused}, reviews refused to their builder: ${tally.own}, seat reports: ${JSON.stringify(Object.fromEntries(tally.seat))}`);
  return tally;
}

// Both seats required, and a key for the seat outside, so that SeatsSet may turn it on again. That key is never
// leased a job: it answers with SeatReported, and so does the setting let a ticket that waits for it go on.
function withBothSeats(): State {
  const s = withDoctor(initial(3));
  const id = s.next.runner;
  const key = { ...s.runners[1]!, id, name: `r${id}`, token_hash: "i".repeat(64), can: ["review:instinct"] };
  return { ...s, factory: { ...s.factory, seats: ["claude", "instinct"] }, runners: { ...s.runners, [id]: key }, next: { ...s.next, runner: id + 1 } };
}

describe("step on random events", () => {
  test(`${SEEDS * EVENTS} events: commuting, determinism, queue refinement, budget-env, the door, no review its builder's`, () => {
    const { seen, ends, outside, own, caps } = runs(SEEDS, EVENTS, () => withDoctor(initial(3)), false);
    expect(own).toBeGreaterThan(1_000);
    // The number of proposals a day (T366): set, out of bounds, and the one there is.
    expect(["0 invalid", "13 invalid", "1 null", "12 null", "3 not-enabled"].filter((x) => !caps.has(x))).toEqual([]);
    const missing = [...TICKET_ACTIONS, ...LEASE_ACTIONS, ...DOOR_ACTIONS].filter((a) => !seen.has(a));
    expect(missing).toEqual([]);
    expect(outside).toBeGreaterThan(1_000);
    for (const then of ["retry", "supersede"]) {
      const over = ["dropped veto", "dropped timeout", "dropped park-over", "dropped door-closed", "lapsed park-over", "lapsed archived", then === "retry" ? "retried null" : "superseded null"];
      expect(over.filter((x) => !ends.has(`${then} ${x}`))).toEqual([]);
    }
  }, 120_000);

  test(`${SEEDS_2 * EVENTS} events with both seats, SeatsSet (T204), SeatReported and PauseSet (T282): the same checks`, () => {
    const { seen, merged, seat, paused, own, orderRefused, orderGranted } = runs(SEEDS_2, EVENTS, withBothSeats, true);
    expect(paused).toBeGreaterThan(100);
    expect(own).toBeGreaterThan(100);
    expect(orderRefused).toBeGreaterThan(0);
    expect(orderGranted).toBeGreaterThan(0);
    // The seat's verdicts, both taken, and refused for each of its reasons.
    expect(["approve", "changes", "invalid", "not-enabled"].filter((k) => !seat.has(k))).toEqual([]);
    // What the seats move: a setting, a review alone or beside another, its job cancelled, and merges past it.
    const missing = ["SetSeats", "ReviewMoved", "NeedReview", "ReviewApprove", "ReviewChanges", "ReviewEnvFail", "Cancel", "SlotGrant", "MergeOk"].filter((a) => !seen.has(a));
    expect(missing).toEqual([]);
    expect(merged).toBeGreaterThan(0);
  }, 60_000);
});
