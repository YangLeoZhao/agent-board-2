// GET /metrics, the pure part: small hand-written timelines in, the last day out.
// For every merged ticket the times per state add up exactly to its cycle time.
import { expect, test } from "vitest";
import { STATES, WINDOW_MS, metrics, type Metrics, type MetricsEvent, type MetricsFault } from "./metrics.ts";

const M = 60_000;
const H = 60 * M;
const TO = 1_000 * H;
const T = TO - 10 * H; // well inside the window

const ACTOR: Record<string, string> = {
  TicketCreated: "owner:leo", Approved: "owner:leo", Stopped: "owner:leo", TicketEdited: "owner:leo",
  LeaseGranted: "runner:1", JobReported: "runner:1", LeaseExpired: "timer",
  PrObserved: "github", BranchAnswered: "github", MergeAnswered: "github",
};

// [minutes after t0, kind, actions, phase after (null: unchanged), park_reason]
type Step = readonly [number, string, readonly string[], string | null, string?];
let seq = 0;
function life(id: number, t0: number, steps: readonly Step[]): MetricsEvent[] {
  return steps.map(([at, kind, actions, phase, park_reason]) => ({
    seq: ++seq, ts: t0 + at * M, ticket_id: id, kind, actor: ACTOR[kind] ?? "server", actions, phase,
    park_reason: park_reason ?? null, title: kind === "TicketCreated" ? `ticket ${id}` : null,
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

test("a straight path: each interval goes to the state after its earlier event", () => {
  const es = life(1, T, [...opened, ...toMerged(3)]);
  const m = metrics(es, TO);
  sums(m, es);
  expect(m.window).toEqual({ from: TO - WINDOW_MS, to: TO });
  expect(m.tickets).toEqual([{
    id: 1, title: "ticket 1", outcome: "merged", cycle_ms: 49 * M,
    time: { waiting_runner: 4 * M, job_running: 20 * M, ci: 20 * M, owner: 0, slot: 5 * M, other: 0 },
    counts: { reworks: NO_REWORKS, env_failures: NO_ENV, ci_runs: 1 },
  }]);
  expect(m.counts).toEqual({ merged: 1, parked: {}, in_flight: 0 });
  expect(m.merged.cycle).toEqual({ median_ms: 49 * M, max_ms: 49 * M, n: 1 });
  expect(m.merged.time.job_running).toEqual({ median_ms: 20 * M, max_ms: 20 * M, n: 1 });
  expect(m.totals).toEqual({ reworks: NO_REWORKS, env_failures: NO_ENV, ci_runs: { total: 1, per_merge: 1 }, unattended_merges: 1 });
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
  expect(m.tickets[0]!.time).toEqual({ waiting_runner: 8 * M, job_running: 49 * M, ci: 59 * M, owner: 0, slot: 8 * M, other: 0 });
  expect(m.totals.reworks).toEqual(reworks);
  expect(m.totals.ci_runs).toEqual({ total: 5, per_merge: 5 });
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
  expect(m.tickets[0]!.time).toEqual({ waiting_runner: 2 * M + 7 * M + M + M, job_running: 30 * M + 10 * M + M + 7 * M, ci: 10 * M, owner: 0, slot: 5 * M, other: 0 });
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

test("a negative interval counts as zero, and the times still add up to the cycle time", () => {
  const es = life(9, T, [...opened, ...toMerged(3)]);
  const back = es.map((e) => (e.kind === "JobReported" && e.actions.includes("BuildPush") ? { ...e, ts: e.ts - 20 * M } : e));
  const m = metrics(back, TO);
  sums(m, back);
  expect(m.tickets[0]!.time.job_running).toBe(10 * M); // the build's own interval is negative: zero
  expect(m.tickets[0]!.time.ci).toBe(40 * M);
});

test("an empty window", () => {
  expect(metrics([], TO)).toEqual({
    window: { from: TO - WINDOW_MS, to: TO },
    counts: { merged: 0, parked: {}, in_flight: 0 },
    merged: {
      cycle: { median_ms: null, max_ms: null, n: 0 },
      time: Object.fromEntries(STATES.map((k) => [k, { median_ms: null, max_ms: null, n: 0 }])),
    },
    totals: { reworks: NO_REWORKS, env_failures: NO_ENV, ci_runs: { total: 0, per_merge: null }, unattended_merges: 0 },
    alerts: { raised: { count: 0, by_class: {} }, acknowledged: 0, time_to_ack: { median_ms: null, max_ms: null, n: 0 }, resolved_without_ack: 0, open: 0 },
    tickets: [],
  });
});

test("alerts: time to awareness over the faults raised in the window; one raised before it is left out", () => {
  // [raised, acked, resolved] in minutes after T (null: not yet); seqs 100 + 10 * id + 0, 1, 2.
  const at: Record<number, readonly [number, number | null, number | null]> = {
    1: [0, 30, null], // acknowledged, still open
    2: [10, 20, 90], // acknowledged, then resolved
    3: [20, null, 40], // resolved without acknowledgement
    4: [30, null, null], // open
  };
  const classOf: Record<number, MetricsFault["class"]> = { 1: "stuck", 2: "stuck", 3: "no-runner", 4: "parked", 5: "stuck" };
  const tsOf = new Map<number, number>();
  const fault = (id: number, [r, a, z]: readonly [number, number | null, number | null], t0: number): MetricsFault => {
    const s = 100 + 10 * id;
    tsOf.set(s, t0 + r * M);
    if (a !== null) tsOf.set(s + 1, t0 + a * M);
    if (z !== null) tsOf.set(s + 2, t0 + z * M);
    return { id, class: classOf[id]!, raised_seq: s, acked_seq: a === null ? null : s + 1, resolved_seq: z === null ? null : s + 2 };
  };
  const before = fault(5, [0, 600, null], TO - WINDOW_MS - 2 * H); // raised before the window, acked in it
  const faults = [before, ...Object.entries(at).map(([id, t]) => fault(Number(id), t, T))];
  expect(metrics([], TO, faults, tsOf).alerts).toEqual({
    raised: { count: 4, by_class: { stuck: 2, "no-runner": 1, parked: 1 } },
    acknowledged: 2,
    time_to_ack: { median_ms: 20 * M, max_ms: 30 * M, n: 2 },
    resolved_without_ack: 1,
    open: 1,
  });
});
