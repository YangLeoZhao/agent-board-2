// GET /metrics, the pure part: small hand-written timelines in, the last day out.
// For every merged ticket the times per state add up exactly to its cycle time.
import { expect, test } from "vitest";
import type { Usage } from "../core/types.ts";
import { STATES, WINDOW_MS, metrics as metricsAt, type Action, type Metrics, type MetricsEvent, type MetricsFault, type MetricsReview, type PriceTable } from "./metrics.ts";

const M = 60_000;
const H = 60 * M;
const TO = 1_000 * H;
const T = TO - 10 * H; // well inside the window

const ACTOR: Record<string, string> = {
  TicketCreated: "owner:leo", Approved: "owner:leo", Stopped: "owner:leo", TicketEdited: "owner:leo",
  LeaseGranted: "runner:1", JobReported: "runner:1", LeaseExpired: "timer",
  PrObserved: "github", BranchAnswered: "github", MergeAnswered: "github",
};

// Two models, at prices in millionths of a dollar per million tokens (core/config.ts).
const TABLE: PriceTable = {
  models: { build: "big", review: "small" },
  prices: {
    big: { input: 4_000_000, output: 20_000_000, cache_read: 200_000, cache_write: 5_000_000 },
    small: { input: 1_000_000, output: 5_000_000, cache_read: 100_000, cache_write: 1_250_000 },
  },
};
const metrics = (events: readonly MetricsEvent[], to: number, table: PriceTable = TABLE, faults: readonly MetricsFault[] = []): Metrics =>
  metricsAt(events, faults, to, table);

// [minutes after t0, kind, actions, phase after (null: unchanged), park_reason, a report's usage]
type Step = readonly [number, string, readonly Action[], string | null, (string | undefined)?, Usage?];
// Each lease is of a job of its own, and the report or expiry after it is of that job.
let seq = 0;
let jobs = 0;
function life(id: number, t0: number, steps: readonly Step[]): MetricsEvent[] {
  return steps.map(([at, kind, actions, phase, park_reason, usage]) => ({
    seq: ++seq, ts: t0 + at * M, ticket_id: id, kind, actor: ACTOR[kind] ?? "server", actions, phase,
    park_reason: park_reason ?? null, title: kind === "TicketCreated" ? `ticket ${id}` : null,
    job_kind: kind !== "JobReported" ? null : actions.some((a) => a.startsWith("Review")) ? "review" : "build",
    usage: usage ?? null, rev_open: null, settled: null,
    job: actions.includes("Lease") ? ++jobs : actions.includes("Deliver") || actions.includes("Expire") ? jobs : null,
  }));
}

// The build, CI, review and merge of one approved ticket, from `at` minutes.
const toMerged = (at: number): Step[] => [
  [at, "LeaseGranted", ["Lease"], null],
  [at + 10, "JobReported", ["Deliver", "BuildPush"], "ci"],
  [at + 30, "PrObserved", ["CIDone", "CiPass"], "review"],
  [at + 32, "LeaseGranted", ["Lease"], null],
  [at + 42, "JobReported", ["Deliver", "ReviewApprove"], "queued"],
  [at + 43, "PrObserved", ["SlotGrant"], "merge"],
  [at + 44, "PrObserved", ["RequestMerge"], "merging"],
  [at + 47, "MergeAnswered", ["MergeOk"], "merged"],
];
const opened: Step[] = [[0, "TicketCreated", [], "idle"], [1, "Approved", ["Approve"], "build"]];

// The check that must hold, and that the cycle runs from the first Approve to MergeOk.
function sums(m: Metrics, events: readonly MetricsEvent[]): void {
  for (const r of m.tickets.filter((r) => r.outcome === "merged")) {
    expect(STATES.reduce((s, k) => s + r.time[k], 0), `T${r.id}`).toBe(r.cycle_ms);
    const own = events.filter((e) => e.ticket_id === r.id);
    const approve = own.find((e) => e.actions.includes("Approve"))!;
    const merge = own.find((e) => e.actions.includes("MergeOk"))!;
    if (own.every((e, i) => i === 0 || e.ts >= own[i - 1]!.ts)) expect(r.cycle_ms).toBe(merge.ts - approve.ts);
  }
}

const NO_REWORKS = { "review-changes": 0, "build-failed": 0, "no-change": 0, "ci-failed": 0, conflict: 0 };
const NO_ENV = { BuildEnvFail: 0, ReviewEnvFail: 0, Expire: 0 };
const NO_TOKENS = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
const NO_ALERTS = { raised: { count: 0, by_class: {} }, acknowledged: 0, time_to_ack: { median_ms: null, max_ms: null, n: 0 }, resolved_without_ack: 0, open: 0 };
const NO_COST = { cost_per_merge: { median: null, max: null, n: 0 }, cost_total_usd: 0, jobs_without_usage: 0 };

test("a straight path: each interval goes to the state after its earlier event", () => {
  const es = life(1, T, [...opened, ...toMerged(3)]);
  const m = metrics(es, TO);
  sums(m, es);
  expect(m.window).toEqual({ from: TO - WINDOW_MS, to: TO });
  expect(m.tickets).toEqual([{
    id: 1, title: "ticket 1", outcome: "merged", cycle_ms: 49 * M,
    time: { waiting_runner: 4 * M, waiting_review: 0, job_running: 20 * M, ci: 20 * M, owner: 0, slot: 5 * M, other: 0 },
    counts: { reworks: NO_REWORKS, env_failures: NO_ENV, ci_runs: 1 },
    tokens: NO_TOKENS, turns: 0, cost_usd: 0, jobs_without_usage: 2,
  }]);
  expect(m.counts).toEqual({ merged: 1, parked: {}, in_flight: 0 });
  expect(m.merged.cycle).toEqual({ median_ms: 49 * M, max_ms: 49 * M, n: 1 });
  expect(m.merged.time.job_running).toEqual({ median_ms: 20 * M, max_ms: 20 * M, n: 1 });
  expect(m.totals).toEqual({
    reworks: NO_REWORKS, env_failures: NO_ENV, ci_runs: { total: 1, per_merge: 1 }, unattended_merges: 1,
    cost_per_merge: { median: 0, max: 0, n: 1 }, cost_total_usd: 0, jobs_without_usage: 2,
  });
});

test("a rework loop: each cause is counted, a clean branch update is not a conflict, and CI runs are counted", () => {
  const es = life(2, T, [
    ...opened,
    [3, "LeaseGranted", ["Lease"], null],
    [10, "JobReported", ["Deliver", "BuildFail"], "build"],
    [12, "LeaseGranted", ["Lease"], null],
    [20, "JobReported", ["Deliver", "BuildPush"], "ci"],
    [30, "PrObserved", ["CIDone", "CiRetry"], null],
    [40, "PrObserved", ["CIDone", "CiBlame"], "build"],
    [41, "LeaseGranted", ["Lease"], null],
    [50, "JobReported", ["Deliver", "BuildPush"], "ci"],
    [60, "PrObserved", ["CIDone", "CiPass"], "review"],
    [61, "LeaseGranted", ["Lease"], null],
    [70, "JobReported", ["Deliver", "ReviewChanges"], "build"],
    [71, "LeaseGranted", ["Lease"], null],
    [80, "JobReported", ["Deliver", "BuildNoChange"], "ci"],
    [90, "PrObserved", ["CIDone", "CiPass"], "queued"],
    [91, "PrObserved", ["SlotGrant"], "merge"],
    [92, "BranchAnswered", ["UpdateBranch"], "build"], // a conflict
    [93, "LeaseGranted", ["Lease"], null],
    [100, "JobReported", ["Deliver", "BuildPush"], "ci"],
    [110, "PrObserved", ["CIDone", "CiPass"], "merge"],
    [111, "BranchAnswered", ["UpdateBranch"], "ci"], // clean
    [120, "PrObserved", ["CIDone", "CiPass"], "merge"],
    [121, "PrObserved", ["RequestMerge"], "merging"],
    [125, "MergeAnswered", ["MergeOk"], "merged"],
  ]);
  const m = metrics(es, TO);
  sums(m, es);
  const reworks = { "review-changes": 1, "build-failed": 1, "no-change": 1, "ci-failed": 1, conflict: 1 };
  expect(m.tickets[0]!.counts).toEqual({ reworks, env_failures: NO_ENV, ci_runs: 5 });
  expect(m.tickets[0]!.time).toEqual({ waiting_runner: 8 * M, waiting_review: 0, job_running: 49 * M, ci: 59 * M, owner: 0, slot: 8 * M, other: 0 });
  expect(m.totals.reworks).toEqual(reworks);
  expect(m.totals.ci_runs).toEqual({ total: 5, per_merge: 5 });
});

test("a branch update that conflicts and so parks the ticket on its work budget is still a conflict rework", () => {
  const es = life(18, T, [...opened, [3, "BranchAnswered", ["UpdateBranch"], "parked", "budget-work"]]);
  const m = metrics(es, TO);
  expect(m.totals.reworks.conflict).toBe(1);
});

test("an environment retry: an expired lease ends the job's running time and counts once per action", () => {
  const es = life(3, T, [
    ...opened,
    [3, "LeaseGranted", ["Lease"], null],
    [33, "LeaseExpired", ["Expire", "BuildEnvFail"], "build"],
    [40, "LeaseGranted", ["Lease"], null],
    [50, "JobReported", ["Deliver", "BuildPush"], "ci"],
    [60, "PrObserved", ["CIDone", "CiPass"], "review"],
    [61, "LeaseGranted", ["Lease"], null],
    [62, "JobReported", ["Deliver", "ReviewEnvFail"], "review"],
    [63, "LeaseGranted", ["Lease"], null],
    [70, "JobReported", ["Deliver", "ReviewApprove"], "queued"],
    [71, "PrObserved", ["SlotGrant"], "merge"],
    [72, "PrObserved", ["RequestMerge"], "merging"],
    [75, "MergeAnswered", ["MergeOk"], "merged"],
  ]);
  const m = metrics(es, TO);
  sums(m, es);
  const env = { BuildEnvFail: 1, ReviewEnvFail: 1, Expire: 1 };
  expect(m.tickets[0]!.counts.env_failures).toEqual(env);
  expect(m.totals.env_failures).toEqual(env);
  expect(m.tickets[0]!.time).toEqual({ waiting_runner: 2 * M + 7 * M + M + M, waiting_review: 0, job_running: 30 * M + 10 * M + M + 7 * M, ci: 10 * M, owner: 0, slot: 5 * M, other: 0 });
});

test("a parked ticket is counted by its reason, has no cycle time, and is left out of the merged tickets' spreads", () => {
  const es = life(4, T, [
    ...opened,
    [3, "LeaseGranted", ["Lease"], null],
    [10, "JobReported", ["Deliver", "BuildFail"], "build"],
    [12, "LeaseGranted", ["Lease"], null],
    [20, "JobReported", ["Deliver", "BuildFail"], "parked", "budget-work"],
  ]);
  const m = metrics(es, TO);
  expect(m.counts).toEqual({ merged: 0, parked: { "budget-work": 1 }, in_flight: 0 });
  expect(m.tickets[0]).toMatchObject({ id: 4, outcome: "parked", cycle_ms: null });
  expect(m.tickets[0]!.counts.reworks["build-failed"]).toBe(2);
  expect(m.merged.cycle).toEqual({ median_ms: null, max_ms: null, n: 0 });
  expect(m.totals.ci_runs).toEqual({ total: 0, per_merge: null });
});

test("a ticket waiting on the owner: owner and hold count as the owner's time, and a stop makes its merge attended", () => {
  const waits = life(5, T, [
    ...opened, ...toMerged(3).slice(0, 5),
    [46, "PrObserved", ["ToOwner"], "owner"],
    [346, "PrObserved", ["OwnerApprove", "FromOwner"], "queued"],
    [347, "PrObserved", ["SlotGrant"], "merge"],
    [348, "PrObserved", ["RequestMerge"], "merging"],
    [350, "MergeAnswered", ["MergeOk"], "merged"],
  ]);
  const stopped = life(6, T, [
    ...opened,
    [3, "Stopped", ["Stop"], "hold"],
    [63, "Approved", ["Approve"], "build"],
    ...toMerged(64),
  ]);
  const es = [...waits, ...stopped];
  const m = metrics(es, TO);
  sums(m, es);
  expect(m.tickets.map((r) => [r.id, r.time.owner])).toEqual([[5, 300 * M], [6, 60 * M]]);
  expect(m.tickets[1]!.cycle_ms).toBe(110 * M); // from the first Approve
  expect(m.totals.unattended_merges).toBe(1);
  expect(m.merged.time.owner).toEqual({ median_ms: 180 * M, max_ms: 300 * M, n: 2 });
});

test("a ticket whose first events are before the window brings its whole timeline; the window's totals count only the window", () => {
  const start = TO - WINDOW_MS - 2 * H;
  const early = life(7, start, [
    ...opened,
    [3, "LeaseGranted", ["Lease"], null],
    [10, "JobReported", ["Deliver", "BuildFail"], "build"], // before the window
    [12, "LeaseGranted", ["Lease"], null],
    [180, "JobReported", ["Deliver", "BuildFail"], "build"], // in it
    ...toMerged(181),
  ]);
  const gone = life(8, start, [...opened, ...toMerged(3)]); // every event before the window
  const es = [...early, ...gone];
  const m = metrics(es, TO);
  sums(m, es);
  expect(m.tickets.map((r) => r.id)).toEqual([7]);
  expect(m.tickets[0]).toMatchObject({ title: "ticket 7", outcome: "merged", cycle_ms: 227 * M });
  expect(m.tickets[0]!.counts.reworks["build-failed"]).toBe(2);
  expect(m.totals.reworks["build-failed"]).toBe(1);
  expect(m.counts.merged).toBe(1);
});

test("a ticket merged or parked before the window is listed for a later event in it, but not counted", () => {
  const start = TO - WINDOW_MS - 2 * H;
  const late: Step = [180, "PrObserved", [], null]; // in the window
  const merged = life(16, start, [...opened, ...toMerged(3), late]);
  const parked = life(17, start, [
    ...opened,
    [3, "LeaseGranted", ["Lease"], null],
    [10, "JobReported", ["Deliver", "BuildFail"], "parked", "budget-work"],
    late,
  ]);
  const m = metrics([...merged, ...parked], TO);
  expect(m.tickets.map((r) => r.id)).toEqual([16, 17]);
  expect(m.counts).toEqual({ merged: 0, parked: {}, in_flight: 0 });
  expect(m.merged.cycle.n).toBe(0);
});

test("a negative interval counts as zero, and the times still add up to the cycle time", () => {
  const es = life(9, T, [...opened, ...toMerged(3)]);
  const back = es.map((e) => (e.kind === "JobReported" && e.actions.includes("BuildPush") ? { ...e, ts: e.ts - 20 * M } : e));
  const m = metrics(back, TO);
  sums(m, back);
  expect(m.tickets[0]!.time.job_running).toBe(10 * M); // the build's own interval is negative: zero
  expect(m.tickets[0]!.time.ci).toBe(40 * M);
});

test("an owner's edit before the merge makes it attended; an edit after the merge does not", () => {
  const edited = life(19, T, [
    [0, "TicketCreated", [], "idle"],
    [1, "TicketEdited", [], null],
    [2, "Approved", ["Approve"], "build"],
    ...toMerged(3),
  ]);
  const later = life(20, T, [...opened, ...toMerged(2), [60, "TicketEdited", [], null]]);
  const es = [...edited, ...later];
  const m = metrics(es, TO);
  sums(m, es);
  expect(m.counts.merged).toBe(2);
  expect(m.totals.unattended_merges).toBe(1);
  expect(metrics(edited, TO).totals.unattended_merges).toBe(0);
});

test("an empty window", () => {
  expect(metrics([], TO)).toEqual({
    window: { from: TO - WINDOW_MS, to: TO },
    counts: { merged: 0, parked: {}, in_flight: 0 },
    merged: {
      cycle: { median_ms: null, max_ms: null, n: 0 },
      time: Object.fromEntries(STATES.map((k) => [k, { median_ms: null, max_ms: null, n: 0 }])),
    },
    totals: { reworks: NO_REWORKS, env_failures: NO_ENV, ci_runs: { total: 0, per_merge: null }, unattended_merges: 0, ...NO_COST },
    tickets: [],
    reviews: { seats: {}, both: 0, apart: { median_ms: null, max_ms: null, n: 0 }, disagreed: 0 },
    alerts: NO_ALERTS,
  });
});

// T90: the estimated cost, from each accepted report's usage at the list price of its kind's model.
const BUILD: Usage = { input: 1_000, output: 2_000, cache_read: 1_000_000, cache_write: 10_000, turns: 30 };
const REVIEW: Usage = { input: 500, output: 1_000, cache_read: 200_000, cache_write: 4_000, turns: 8 };
const BUILD_USD = (1_000 * 4 + 2_000 * 20 + 1_000_000 * 0.2 + 10_000 * 5) / 1e6; // 0.294, at "big"
const REVIEW_USD = (500 * 1 + 1_000 * 5 + 200_000 * 0.1 + 4_000 * 1.25) / 1e6; // 0.0305, at "small"

// The build, CI, review and merge of `toMerged`, with usage in both reports.
const toMergedWithUsage = (at: number): Step[] => toMerged(at).map((s) =>
  s[1] !== "JobReported" ? s : [s[0], s[1], s[2], s[3], undefined, s[2].includes("BuildPush") ? BUILD : REVIEW]);

test("a ticket with one build and one review: each job is priced at its own model's list price", () => {
  const es = life(10, T, [...opened, ...toMergedWithUsage(3)]);
  const m = metrics(es, TO);
  sums(m, es);
  expect(m.tickets[0]).toMatchObject({
    tokens: { input: 1_500, output: 3_000, cache_read: 1_200_000, cache_write: 14_000 }, turns: 38, jobs_without_usage: 0,
  });
  expect(m.tickets[0]!.cost_usd).toBeCloseTo(BUILD_USD + REVIEW_USD, 12);
  expect(m.tickets[0]!.cost_usd).toBe(0.3245);
  expect(m.totals.cost_per_merge).toEqual({ median: m.tickets[0]!.cost_usd, max: m.tickets[0]!.cost_usd, n: 1 });
  expect(m.totals.cost_total_usd).toBe(m.tickets[0]!.cost_usd);
  expect(m.totals.jobs_without_usage).toBe(0);
  // The price table decides: with one model for both kinds, the review costs the build model's price.
  const one = metrics(es, TO, { models: { build: "big", review: "big" }, prices: TABLE.prices });
  expect(one.tickets[0]!.cost_usd).toBeCloseTo(BUILD_USD + (500 * 4 + 1_000 * 20 + 200_000 * 0.2 + 4_000 * 5) / 1e6, 12);
});

test("a retried build: every attempt's report is counted, and the times still add up", () => {
  const es = life(11, T, [
    ...opened,
    [3, "LeaseGranted", ["Lease"], null],
    [10, "JobReported", ["Deliver", "BuildFail"], "build", undefined, BUILD],
    [12, "LeaseGranted", ["Lease"], null],
    [20, "JobReported", ["Deliver", "BuildNoChange"], "build", undefined, BUILD],
    ...toMergedWithUsage(21),
  ]);
  const m = metrics(es, TO);
  sums(m, es);
  expect(m.tickets[0]).toMatchObject({ outcome: "merged", turns: 3 * 30 + 8, jobs_without_usage: 0 });
  expect(m.tickets[0]!.tokens.input).toBe(3 * 1_000 + 500);
  expect(m.tickets[0]!.cost_usd).toBeCloseTo(3 * BUILD_USD + REVIEW_USD, 12);
});

test("a report without usage counts as zero and is counted; a refused report is not a job's", () => {
  const es = life(12, T, [
    ...opened,
    [3, "LeaseGranted", ["Lease"], null],
    [10, "JobReported", ["Deliver", "BuildPush"], "ci"], // no usage
    [11, "JobReported", [], null, undefined, BUILD], // refused (a stale token): no action
    [30, "PrObserved", ["CIDone", "CiPass"], "review"],
    [32, "LeaseGranted", ["Lease"], null],
    [42, "JobReported", ["Deliver", "ReviewApprove"], "queued", undefined, REVIEW],
    [43, "PrObserved", ["SlotGrant"], "merge"],
    [44, "PrObserved", ["RequestMerge"], "merging"],
    [47, "MergeAnswered", ["MergeOk"], "merged"],
  ]);
  const m = metrics(es, TO);
  sums(m, es);
  expect(m.tickets[0]).toMatchObject({ tokens: { input: 500, output: 1_000, cache_read: 200_000, cache_write: 4_000 }, turns: 8, jobs_without_usage: 1 });
  expect(m.tickets[0]!.cost_usd).toBeCloseTo(REVIEW_USD, 12);
  expect(m.totals.jobs_without_usage).toBe(1);
});

test("the cost per merge is over the merged tickets; the window's total is over every ticket in it", () => {
  const cheap = life(13, T, [...opened, ...toMergedWithUsage(3).map((s) => (s[5] === BUILD ? [s[0], s[1], s[2], s[3]] as Step : s))]);
  const dear = life(14, T, [...opened, ...toMergedWithUsage(3)]);
  const open = life(15, T, [...opened, [3, "LeaseGranted", ["Lease"], null], [10, "JobReported", ["Deliver", "BuildFail"], "build", undefined, BUILD]]);
  const es = [...cheap, ...dear, ...open];
  const m = metrics(es, TO);
  sums(m, es);
  expect(m.tickets.map((r) => r.outcome)).toEqual(["merged", "merged", "in_flight"]);
  const { median, max, n } = m.totals.cost_per_merge;
  expect(n).toBe(2);
  expect(median).toBeCloseTo((REVIEW_USD + BUILD_USD + REVIEW_USD) / 2, 12);
  expect(max).toBeCloseTo(BUILD_USD + REVIEW_USD, 12);
  expect(m.totals.cost_total_usd).toBeCloseTo(REVIEW_USD + (BUILD_USD + REVIEW_USD) + BUILD_USD, 12);
  expect(m.totals.jobs_without_usage).toBe(1);
});

// T92: time to awareness, over the faults raised in the window.
test("alerts: an acknowledged fault, one resolved without acknowledgement, one still open, and one raised before the window", () => {
  const faults: MetricsFault[] = [
    { class: "parked", raised_at: TO - WINDOW_MS - H, acked_at: T, resolved_at: null }, // raised before the window: left out
    { class: "parked", raised_at: T, acked_at: T + 30 * M, resolved_at: T + 40 * M }, // acknowledged, then resolved
    { class: "stuck", raised_at: T, acked_at: T + 10 * M, resolved_at: null }, // acknowledged
    { class: "wait-owner", raised_at: T + H, acked_at: null, resolved_at: T + 2 * H }, // resolved without acknowledgement
    { class: "stuck", raised_at: T + 2 * H, acked_at: null, resolved_at: null }, // still open
  ];
  expect(metrics([], TO, TABLE, faults).alerts).toEqual({
    raised: { count: 4, by_class: { parked: 1, stuck: 2, "wait-owner": 1 } },
    acknowledged: 2,
    time_to_ack: { median_ms: 20 * M, max_ms: 30 * M, n: 2 },
    resolved_without_ack: 1,
    open: 1,
  });
});

test("alerts: no fault raised in the window", () => {
  const before: MetricsFault = { class: "halted", raised_at: TO - WINDOW_MS - 1, acked_at: null, resolved_at: null };
  expect(metrics([], TO, TABLE, [before]).alerts).toEqual(NO_ALERTS);
});

test("alerts: an acknowledgement stamped before its fault was raised counts as zero", () => {
  const early: MetricsFault = { class: "stuck", raised_at: T, acked_at: T - M, resolved_at: null };
  expect(metrics([], TO, TABLE, [early]).alerts.time_to_ack).toEqual({ median_ms: 0, max_ms: 0, n: 1 });
});

// T207: a review for both seats. The factory's own job (claude) is leased by a runner; the seat outside (instinct)
// answers in one event that leases and delivers its job. [minutes, kind, actions, phase, the open seats after
// (null: unchanged), the job, the job's settling minute for a lease].
type SeatStep = readonly [number, string, readonly Action[], string | null, readonly ("claude" | "instinct")[] | null, number | null, number?];
function seated(id: number, t0: number, steps: readonly SeatStep[]): MetricsEvent[] {
  const base = seq;
  const seqAt = (minute: number) => base + 1 + steps.findIndex((s) => s[0] === minute);
  return steps.map(([at, kind, actions, phase, open, job, settles]) => ({
    seq: ++seq, ts: t0 + at * M, ticket_id: id, kind, actor: ACTOR[kind] ?? (kind === "SeatReported" ? "runner:2" : "server"), actions, phase,
    park_reason: null, title: null, job_kind: null, usage: null, rev_open: open, job, settled: settles === undefined ? null : seqAt(settles),
  }));
}
const BOTH = ["claude", "instinct"] as const;
const built: SeatStep[] = [
  [0, "TicketCreated", [], "idle", [], null],
  [1, "Approved", ["Approve"], "build", [], null],
  [3, "LeaseGranted", ["Lease"], null, null, 1, 13],
  [13, "JobReported", ["Deliver", "BuildPush"], "ci", [], 1],
  [30, "PrObserved", ["CIDone", "CiPass"], "review", BOTH, null],
];
const merges = (at: number): SeatStep[] => [
  [at, "PrObserved", ["SlotGrant"], "merge", null, null],
  [at + 1, "PrObserved", ["RequestMerge"], "merging", null, null],
  [at + 4, "MergeAnswered", ["MergeOk"], "merged", null, null],
];

test("two seats: an outside answer neither starts nor ends the running time; waiting on the seat outside alone is waiting_review", () => {
  // The outside approval first, inside the factory's lease: the lease runs on to its own report.
  const first = seated(21, T, [
    ...built,
    [32, "LeaseGranted", ["Lease"], null, null, 2, 42],
    [35, "SeatReported", ["Lease", "Deliver", "ReviewApprove"], "review", ["claude"], 3],
    [42, "JobReported", ["Deliver", "ReviewApprove"], "queued", [], 2],
    ...merges(43),
  ]);
  // The outside approval last: after the factory's verdict the ticket waits on the seat outside alone.
  const last = seated(22, T, [
    ...built,
    [32, "LeaseGranted", ["Lease"], null, null, 2, 42],
    [42, "JobReported", ["Deliver", "ReviewApprove"], "review", ["instinct"], 2],
    [50, "SeatReported", ["Lease", "Deliver", "ReviewApprove"], "queued", [], 3],
    ...merges(51),
  ]);
  // An outside changes calls the factory's leased job off: its running time ends there, at the seq that settled it.
  const called = seated(23, T, [
    ...built,
    [32, "LeaseGranted", ["Lease"], null, null, 2, 36],
    [36, "SeatReported", ["Lease", "Deliver", "ReviewChanges", "Cancel"], "build", [], 3],
    [37, "LeaseGranted", ["Lease"], null, null, 4, 47],
    [47, "JobReported", ["Deliver", "BuildPush"], "ci", [], 4],
    [60, "PrObserved", ["CIDone", "CiPass"], "review", BOTH, null],
    [61, "LeaseGranted", ["Lease"], null, null, 5, 71],
    [63, "SeatReported", ["Lease", "Deliver", "ReviewApprove"], "review", ["claude"], 6],
    [71, "JobReported", ["Deliver", "ReviewApprove"], "queued", [], 5],
    ...merges(72),
  ]);
  const es = [...first, ...last, ...called];
  const m = metrics(es, TO);
  sums(m, es);
  expect(m.tickets.map((r) => [r.id, r.cycle_ms, r.time])).toEqual([
    // 1-3 and 30-32 wait for a runner; 3-13 and 32-42 run; 13-30 is CI; 42-47 the slot.
    [21, 46 * M, { waiting_runner: 4 * M, waiting_review: 0, job_running: 20 * M, ci: 17 * M, owner: 0, slot: 5 * M, other: 0 }],
    // ...and 42-50 waits on the seat outside alone; 50-55 the slot.
    [22, 54 * M, { waiting_runner: 4 * M, waiting_review: 8 * M, job_running: 20 * M, ci: 17 * M, owner: 0, slot: 5 * M, other: 0 }],
    // 1-3, 30-32, 36-37, 60-61 wait; 3-13, 32-36, 37-47, 61-71 run; 13-30 and 47-60 are CI; 71-76 the slot.
    [23, 75 * M, { waiting_runner: 6 * M, waiting_review: 0, job_running: 34 * M, ci: 30 * M, owner: 0, slot: 5 * M, other: 0 }],
  ]);
  expect(m.merged.time.waiting_review).toEqual({ median_ms: 0, max_ms: 8 * M, n: 3 });
});

test("review times use verdicts, and approval gaps and disagreements are per diff", () => {
  const job = (ticket_id: number, seat: MetricsReview["seat"], created_seq: number, settled: number,
    outcome: MetricsReview["outcome"] = "approve", sha: MetricsReview["sha"] = "head"): MetricsReview => ({
    ticket_id, seat, created_seq, settled_seq: settled, created_at: T + created_seq, settled_at: T + settled, approval_no: 1, outcome, sha,
  });
  const event = (ticket_id: number, seq: number, action: Action): MetricsEvent => ({
    seq, ts: T + seq, ticket_id, kind: "JobReported", actor: "runner:1", actions: ["Deliver", action], phase: "ci",
    park_reason: null, rev_open: null, title: null, job: null, settled: null, job_kind: "build", usage: null,
  });
  const jobs = [
    job(1, "claude", 100, 112), job(1, "instinct", 100, 107, "approve", "another-head"),
    job(2, "claude", 200, 208), job(2, "instinct", 200, 224),
    job(3, "claude", 300, 307, "changes"), job(3, "instinct", 300, 307, null, null),
    job(4, "claude", 400, 411), job(4, "instinct", 420, 429), // even the same SHA across a push is not one diff
    job(5, "claude", 500, 504), job(5, "instinct", 500, 510, "changes"),
    job(5, "instinct", 520, 533), // the rework pushed nothing; Claude's approval stands
    job(6, "claude", 600, 605, "token-leak"),
    { ...job(7, "claude", 700, 720), settled_at: TO - WINDOW_MS - 1 },
    { ...job(7, "instinct", 700, 721), settled_at: TO + 1 },
  ];
  expect(metricsAt([event(4, 415, "BuildPush"), event(5, 515, "BuildNoChange")], [], TO, TABLE, jobs).reviews).toEqual({
    seats: {
      claude: { answered: 5, changes: 1, time: { median_ms: 8, max_ms: 12, n: 5 } },
      instinct: { answered: 5, changes: 1, time: { median_ms: 10, max_ms: 24, n: 5 } },
    },
    both: 3,
    apart: { median_ms: 16, max_ms: 29, n: 3 }, // gaps of 5, 16, and 29
    disagreed: 1,
  });
});
