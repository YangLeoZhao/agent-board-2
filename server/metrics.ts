// GET /metrics: the last 24 hours of the factory's work, computed from the event log on
// every call (design §11). Nothing is stored. This is the pure part: the timelines of the
// tickets with an event in the window and the faults raised in it in, plain JSON out; the window's end and the
// price table are passed in.
import type { DoorAction, LeaseAction, TicketAction } from "../core/step.ts";
import { OUTSIDE, SEATS, type Seat } from "../core/ticket.ts";
import type { JobId, JobOutcome, Price, Seq, Sha, TicketId, Ts, Usage } from "../core/types.ts";

export const WINDOW_MS = 24 * 60 * 60 * 1000;

// An action as the event log names it: a name that is no action of the spec's does not compile.
export type Action = TicketAction | LeaseAction | `Door.${DoorAction}`;

// One event of a ticket's timeline, as the route reads it.
export interface MetricsEvent {
  readonly seq: Seq;
  readonly ts: Ts;
  readonly ticket_id: TicketId;
  readonly kind: string;
  readonly actor: string;
  readonly actions: readonly Action[];
  readonly phase: string | null; // from `ticket_after`: null keeps the phase before
  readonly park_reason: string | null; // from `ticket_after`
  readonly rev_open: readonly Seat[] | null; // from `ticket_after`: null keeps the seats before; one from before the column has []
  readonly job: JobId | null; // the job the event is about: `events.job_id`, else its payload's `job`
  readonly settled: Seq | null; // a LeaseGranted's: the seq at which its job was settled (`jobs.settled_seq`); else null
  readonly title: string | null; // from a TicketCreated payload, or the doctor's fix as the FixStep that made it left it (#406)
  // From a JobReported payload's result: a build's carries `pushed`, a review's `verdict`.
  readonly job_kind: "build" | "review" | null;
  readonly usage: Usage | null;
}

// A fault, with the timestamps of its raised, acked and resolved events (null: not yet).
export interface MetricsFault {
  readonly class: string;
  readonly raised_at: Ts;
  readonly acked_at: Ts | null;
  readonly resolved_at: Ts | null;
}

export interface MetricsReview {
  readonly ticket_id: TicketId;
  readonly approval_no: number;
  readonly seat: Seat;
  readonly created_seq: Seq;
  readonly settled_seq: Seq;
  readonly created_at: Ts;
  readonly settled_at: Ts;
  readonly outcome: JobOutcome | null;
  readonly sha: Sha | null;
}

// The config's `models` and `prices` (design §3.13): a price is in millionths of a dollar per million tokens.
export interface PriceTable {
  readonly models: { readonly build: string; readonly review: string };
  readonly prices: Readonly<Record<string, Price>>;
}

export const TOKENS = ["input", "output", "cache_read", "cache_write"] as const;
export type Tokens = Record<(typeof TOKENS)[number], number>;

export const STATES = ["waiting_runner", "waiting_review", "job_running", "ci", "owner", "slot", "other"] as const;
export type State = (typeof STATES)[number];
export type Times = Record<State, number>;

// Reworks by cause, named as the job causes are (jobs.cause), and environment failures by action.
export const REWORKS = ["review-changes", "build-failed", "no-change", "ci-failed", "conflict"] as const;
export const ENV_FAILURES = ["BuildEnvFail", "ReviewEnvFail", "Expire"] as const satisfies readonly Action[];
export interface Counts {
  reworks: Record<(typeof REWORKS)[number], number>;
  env_failures: Record<(typeof ENV_FAILURES)[number], number>;
  ci_runs: number; // times the phase became `ci`
}

export interface Spread {
  readonly median_ms: number | null;
  readonly max_ms: number | null;
  readonly n: number;
}

export interface CostSpread {
  readonly median: number | null;
  readonly max: number | null;
  readonly n: number;
}

export interface TicketMetrics {
  readonly id: TicketId;
  readonly title: string | null;
  readonly outcome: "merged" | "parked" | "in_flight";
  readonly cycle_ms: number | null;
  readonly time: Times;
  readonly counts: Counts;
  readonly tokens: Tokens;
  readonly turns: number;
  readonly cost_usd: number;
  readonly jobs_without_usage: number;
}

export interface Metrics {
  readonly window: { readonly from: Ts; readonly to: Ts };
  readonly counts: { readonly merged: number; readonly parked: Record<string, number>; readonly in_flight: number };
  readonly merged: { readonly cycle: Spread; readonly time: Record<State, Spread> };
  readonly totals: {
    readonly reworks: Counts["reworks"];
    readonly env_failures: Counts["env_failures"];
    readonly ci_runs: { readonly total: number; readonly per_merge: number | null };
    readonly unattended_merges: number;
    // The estimate (design §11): over the merged tickets, and over every ticket in the window.
    readonly cost_per_merge: CostSpread;
    readonly cost_total_usd: number;
    readonly jobs_without_usage: number;
  };
  readonly tickets: readonly TicketMetrics[];
  readonly reviews: {
    readonly seats: Partial<Record<Seat, { answered: number; changes: number; time: Spread }>>;
    readonly both: number;
    readonly apart: Spread;
    readonly disagreed: number;
  };
  // Time to awareness (design §11): of the faults raised in the window, from raised to acknowledged.
  readonly alerts: {
    readonly raised: { readonly count: number; readonly by_class: Record<string, number> };
    readonly acknowledged: number;
    readonly time_to_ack: Spread;
    readonly resolved_without_ack: number;
    readonly open: number; // neither acknowledged nor resolved
  };
}

// A review whose open seats are all outside, with nothing leased, waits for that reviewer, not for a runner.
function stateOf(phase: string | null, leased: boolean, open: readonly Seat[]): State {
  if (leased) return "job_running";
  switch (phase) {
    case "review": return open.length > 0 && open.every((s) => OUTSIDE.includes(s)) ? "waiting_review" : "waiting_runner";
    case "build": return "waiting_runner";
    case "ci": return "ci";
    case "owner": case "hold": return "owner";
    case "queued": case "merge": case "merging": return "slot";
    default: return "other";
  }
}

const zeroTimes = (): Times => ({ waiting_runner: 0, waiting_review: 0, job_running: 0, ci: 0, owner: 0, slot: 0, other: 0 });
const zeroCounts = (): Counts => ({
  reworks: { "review-changes": 0, "build-failed": 0, "no-change": 0, "ci-failed": 0, conflict: 0 },
  env_failures: { BuildEnvFail: 0, ReviewEnvFail: 0, Expire: 0 },
  ci_runs: 0,
});

const REWORK_OF: Readonly<Partial<Record<Action, (typeof REWORKS)[number]>>> = {
  ReviewChanges: "review-changes", BuildFail: "build-failed", BuildNoChange: "no-change", CiBlame: "ci-failed",
};

// The reworks and environment failures one event's actions count for. `UpdateBranch` is one action for a
// clean update and a conflict (spec/Ticket.tla): a conflict reworks, so the ticket is in `build` after it,
// or parked on its work budget; a clean update leaves it in `ci`.
function tally(c: Counts, e: MetricsEvent): void {
  for (const a of e.actions) {
    const r = REWORK_OF[a];
    if (r !== undefined) c.reworks[r]++;
    if (a === "UpdateBranch" && (e.phase === "build" || (e.phase === "parked" && e.park_reason === "budget-work"))) c.reworks.conflict++;
    if ((ENV_FAILURES as readonly string[]).includes(a)) c.env_failures[a as (typeof ENV_FAILURES)[number]]++;
  }
}

// A ticket's reported jobs, each priced at the list price of the model the config names for its kind.
// A job's report is accepted once (`Deliver`), and each retry is a job of its own; a report without
// usage counts as zero and is counted. Costs are summed in the price's units times tokens, then divided once.
function cost(es: readonly MetricsEvent[], table: PriceTable): Pick<TicketMetrics, "tokens" | "turns" | "cost_usd" | "jobs_without_usage"> {
  const tokens: Tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  let turns = 0;
  let units = 0;
  let jobs_without_usage = 0;
  for (const e of es) {
    if (e.kind !== "JobReported" || e.job_kind === null || !e.actions.includes("Deliver")) continue;
    if (e.usage === null) {
      jobs_without_usage++;
      continue;
    }
    const price = table.prices[table.models[e.job_kind]]!; // parseConfig: every model in `models` has a price
    for (const k of TOKENS) {
      tokens[k] += e.usage[k];
      units += e.usage[k] * price[k];
    }
    turns += e.usage.turns;
  }
  return { tokens, turns, cost_usd: units / 1e12, jobs_without_usage };
}

interface Walked {
  readonly row: TicketMetrics;
  readonly merged_at: Ts | null;
  readonly parked_at: Ts | null;
  readonly park_reason: string | null;
  readonly unattended: boolean;
}

// One ticket's whole timeline. Each interval between two consecutive events goes to the state the ticket
// was in after the earlier one, from its first approval (or its first event, if it has none) to its merge
// (or its last event). A merged ticket's cycle time is the sum of those intervals, so the times per state
// add up to it exactly; with a clock that never goes back it is MergeOk's ts less the first Approve's.
function walk(es: readonly MetricsEvent[], from: Ts, window: Counts, table: PriceTable): Walked {
  const start = Math.max(0, es.findIndex((e) => e.actions.includes("Approve")));
  const mergeAt = es.findIndex((e) => e.actions.includes("MergeOk"));
  const end = mergeAt < 0 ? es.length - 1 : mergeAt;
  const time = zeroTimes();
  const counts = zeroCounts();
  let phase: string | null = null;
  // The ticket's leased jobs, each with the seq that settled it. An outside seat's answer leases and delivers its
  // job in one event, so it neither starts nor ends the running time of another.
  const leased = new Map<JobId | null, Seq | null>();
  let open: readonly Seat[] = [];
  let parked_at: Ts | null = null;
  let park_reason: string | null = null;
  let title: string | null = null;
  for (const [i, e] of es.entries()) {
    const before = phase;
    if (e.actions.includes("Lease")) leased.set(e.job, e.settled);
    if (e.actions.includes("Deliver") || e.actions.includes("Expire")) leased.delete(e.job);
    for (const [job, settled] of leased) if (settled === e.seq) leased.delete(job);
    if (e.phase !== null) phase = e.phase;
    if (e.rev_open !== null) open = e.rev_open;
    if (phase === "ci" && before !== "ci") counts.ci_runs++;
    if (phase === "parked" && before !== "parked") [parked_at, park_reason] = [e.ts, e.park_reason];
    if (title === null) title = e.title;
    tally(counts, e);
    if (e.ts >= from) tally(window, e);
    if (i >= start && i < end) time[stateOf(phase, leased.size > 0, open)] += Math.max(0, es[i + 1]!.ts - e.ts);
  }
  const outcome = phase === "merged" ? "merged" : phase === "parked" ? "parked" : "in_flight";
  const cycle_ms = outcome === "merged" ? STATES.reduce((s, k) => s + time[k], 0) : null;
  // Unattended: the owner's only events up to the merge are the ticket's creation and its approvals.
  const unattended = mergeAt >= 0 &&
    es.slice(0, mergeAt + 1).every((e) => !e.actor.startsWith("owner:") || e.kind === "TicketCreated" || e.kind === "Approved");
  return {
    row: { id: es[0]!.ticket_id, title, outcome, cycle_ms, time, counts, ...cost(es, table) },
    merged_at: outcome === "merged" && mergeAt >= 0 ? es[mergeAt]!.ts : null,
    parked_at: outcome === "parked" ? parked_at : null,
    park_reason,
    unattended,
  };
}

function summary(values: readonly number[]): CostSpread {
  if (values.length === 0) return { median: null, max: null, n: 0 };
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return { median: v.length % 2 === 1 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2, max: v.at(-1)!, n: v.length };
}

function spread(values: readonly number[]): Spread {
  const { median, max, n } = summary(values);
  return { median_ms: median, max_ms: max, n };
}

function reviewMetrics(
  jobs: readonly MetricsReview[], from: Ts, to: Ts, byTicket: ReadonlyMap<TicketId, readonly MetricsEvent[]>,
): Metrics["reviews"] {
  const answered = jobs.filter((j) => j.settled_at >= from && j.settled_at <= to && (j.outcome === "approve" || j.outcome === "changes"));
  const seats: Metrics["reviews"]["seats"] = {};
  for (const seat of SEATS) {
    const own = answered.filter((j) => j.seat === seat);
    if (own.length > 0) seats[seat] = {
      answered: own.length,
      changes: own.filter((j) => j.outcome === "changes").length,
      time: spread(own.map((j) => Math.max(0, j.settled_at - j.created_at))),
    };
  }

  const pushes = new Map<TicketId, Seq[]>();
  const batches = new Map<string, MetricsReview[][]>();
  for (const job of answered) {
    let ticketPushes = pushes.get(job.ticket_id);
    if (ticketPushes === undefined) {
      ticketPushes = (byTicket.get(job.ticket_id) ?? []).filter((e) => e.actions.includes("BuildPush") || e.actions.includes("OtherPush")).map((e) => e.seq);
      pushes.set(job.ticket_id, ticketPushes);
    }
    const push = ticketPushes.findLast((seq) => seq <= job.created_seq);
    const key = `${job.ticket_id}:${job.approval_no}:${push ?? ""}`;
    const diffs = batches.get(key) ?? [];
    const same = (diff: readonly MetricsReview[]) =>
      diff.some((j) => j.created_seq === job.created_seq || (job.sha !== null && j.sha === job.sha));
    batches.set(key, [...diffs.filter((diff) => !same(diff)), [job, ...diffs.filter(same).flat()]]);
  }

  const apart: number[] = [];
  let disagreed = 0;
  for (const diffs of batches.values()) for (const diff of diffs) {
    const first = new Map<Seat, MetricsReview>();
    for (const j of diff.sort((a, b) => a.settled_seq - b.settled_seq)) {
      if (j.outcome === "approve" && !first.has(j.seat)) first.set(j.seat, j);
    }
    const [a, b] = first.values();
    if (a !== undefined && b !== undefined) apart.push(Math.max(0, b.settled_at - a.settled_at));
    // The first changes calls off the other review, so a disagreement only sees an approval that came first.
    if (diff.some((j) => j.outcome === "changes" && [...first.values()].some((a) => a.seat !== j.seat && a.settled_seq < j.settled_seq))) disagreed++;
  }
  return { seats, both: apart.length, apart: spread(apart), disagreed };
}

// The faults raised in the window; one raised before it is left out. A negative time to ack counts as zero.
function alerts(faults: readonly MetricsFault[], from: Ts): Metrics["alerts"] {
  const raised = faults.filter((f) => f.raised_at >= from);
  const by_class: Record<string, number> = {};
  for (const f of raised) by_class[f.class] = (by_class[f.class] ?? 0) + 1;
  const acked = raised.filter((f) => f.acked_at !== null);
  return {
    raised: { count: raised.length, by_class },
    acknowledged: acked.length,
    time_to_ack: spread(acked.map((f) => Math.max(0, f.acked_at! - f.raised_at))),
    resolved_without_ack: raised.filter((f) => f.acked_at === null && f.resolved_at !== null).length,
    open: raised.filter((f) => f.acked_at === null && f.resolved_at === null).length,
  };
}

// The tickets with an event in [to - WINDOW_MS, ...], each with its whole timeline. Counts and the merged
// tickets' spreads are of tickets merged or parked in the window; `totals` of the actions in the window.
export function metrics(
  events: readonly MetricsEvent[], faults: readonly MetricsFault[], to: Ts, table: PriceTable, reviews: readonly MetricsReview[] = [],
): Metrics {
  const from = to - WINDOW_MS;
  const byTicket = new Map<TicketId, MetricsEvent[]>();
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    const es = byTicket.get(e.ticket_id) ?? [];
    es.push(e);
    byTicket.set(e.ticket_id, es);
  }
  const window = zeroCounts();
  const walked = [...byTicket.values()]
    .filter((es) => es.some((e) => e.ts >= from))
    .map((es) => walk(es, from, window, table))
    .sort((a, b) => a.row.id - b.row.id);
  const merged = walked.filter((w) => w.merged_at !== null && w.merged_at >= from);
  const parked: Record<string, number> = {};
  for (const w of walked) {
    if (w.parked_at !== null && w.parked_at >= from) parked[w.park_reason ?? "unknown"] = (parked[w.park_reason ?? "unknown"] ?? 0) + 1;
  }
  const ciRuns = merged.reduce((s, w) => s + w.row.counts.ci_runs, 0);
  return {
    window: { from, to },
    counts: { merged: merged.length, parked, in_flight: walked.filter((w) => w.row.outcome === "in_flight").length },
    merged: {
      cycle: spread(merged.map((w) => w.row.cycle_ms!)),
      time: Object.fromEntries(STATES.map((k) => [k, spread(merged.map((w) => w.row.time[k]))])) as Record<State, Spread>,
    },
    totals: {
      reworks: window.reworks,
      env_failures: window.env_failures,
      ci_runs: { total: ciRuns, per_merge: merged.length === 0 ? null : ciRuns / merged.length },
      unattended_merges: merged.filter((w) => w.unattended).length,
      cost_per_merge: summary(merged.map((w) => w.row.cost_usd)),
      cost_total_usd: walked.reduce((s, w) => s + w.row.cost_usd, 0),
      jobs_without_usage: walked.reduce((s, w) => s + w.row.jobs_without_usage, 0),
    },
    tickets: walked.map((w) => w.row),
    reviews: reviewMetrics(reviews, from, to, byTicket),
    alerts: alerts(faults, from),
  };
}
