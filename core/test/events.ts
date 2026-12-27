// Seeded random events for step, cut from core/step.random.test.ts so that the
// store's random test (server/random.test.ts) drives the same sequences.
import { DAY_MS, LIMIT_MS, WINDOW_MS } from "../door.ts";
import type { EffectKind, Finding, JobRow, Observation, TicketRow } from "../types.ts";
import { healable } from "../step.ts";
import { NEEDS } from "../ticket.ts";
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

// `seats`: the owner also sets the seats required (T204) and names earlier tickets (T341).
export function events(run: Run, g: Rng, effectKinds: Map<number, EffectKind>, fresh: () => string, seats = false): (() => void)[] {
  const s = run.state;
  const out: [number, () => void][] = [];
  const tickets = Object.values(s.tickets);
  const active = tickets.filter((t) => !["merged", "parked", "hold", "idle"].includes(t.phase));
  const names = (id: number): { after?: readonly number[] } => {
    if (!seats || !g.chance(0.35)) return {};
    if (g.chance(0.15)) return { after: [id] };
    const earlier = tickets.filter((t) => t.id < id).map((t) => t.id);
    if (earlier.length === 0) return { after: [] };
    return { after: [...new Set(Array.from({ length: g.int(3) }, () => g.pick(earlier)))].sort((a, b) => a - b) };
  };
  if (active.length < 3 && tickets.length < 12) out.push([1, () => run.send("TicketCreated", { title: `t${fresh()}`, body: "body", ...names(s.next.ticket) })]);
  const ci = () => g.weighted<"pending" | "pass" | "fail" | "error">([[2, "pending"], [5, "pass"], [2, "fail"], [0.5, "error"]]);

  // The doctor and the checkers, where the run has their keys (withDoctor). Time jumps while a proposal waits.
  const proposals = Object.values(s.proposals);
  const live = proposals.filter((x) => x.state === "open" || x.state === "approved");
  const claimed = new Set(live.map((x) => x.parent));
  // Left alone more often than the rest, or no fix would ever merge with its parent still parked.
  const calm = new Set(live.flatMap((x) => (x.ticket === null ? [x.parent] : [x.parent, x.ticket])));
  const keys = (can: string) => Object.values(s.runners).filter((r) => r.can.includes(can)).map((r) => r.id);
  const doctor = keys("propose")[0];
  const enabled = (can: string) => keys(can).filter((r) => s.runners[r]!.enabled);
  if (doctor !== undefined) {
    // The owner disables checkers, now and then while they are being waited for. No event enables one again: a new key
    // takes its place, as another runner.
    out.push([live.some((x) => x.state === "open") ? 0.15 : 0.02, () => run.send("RunnerDisabled", { runner: g.pick([...keys("review"), ...keys("check")]) })]);
    const short = enabled("review").length < 3 ? ["build:factory", "review"] : enabled("check").length < 1 ? ["check"] : null;
    if (short !== null) out.push([0.5, () => { const id = fresh(); run.send("RunnerRegistered", { name: `n${id}`, token_hash: id.padStart(64, "0"), can: short }); }]);
    if (live.some((x) => x.state === "open") && g.chance(0.06)) run.ts += g.pick([WINDOW_MS, WINDOW_MS, WINDOW_MS, LIMIT_MS]);
    if (g.chance(0.02)) run.ts += DAY_MS / 2;
    out.push([s.factory.door !== "open" ? 3 : live.some((x) => x.state === "open") ? 0.3 : 0.03, () => run.send("DoorSet", { open: s.factory.door !== "open" || g.chance(0.2) })]);
    // The owner sets the number of proposals a day (T366), now and then out of its bounds.
    out.push([0.05, () => run.send("DoorSet", { proposals_a_day: g.pick([0, 1, 1, 2, 3, 3, 4, 6, 12, 13]) })]);
    for (const t of tickets) {
      if (tickets.length > 24 || t.phase !== "parked" || t.archived) continue;
      const doer = g.chance(0.95) ? doctor : 1;
      out.push([claimed.has(t.id) ? 0.1 : healable(t) ? 25 : 1, () => run.send("FixProposed", {
        runner: doer, parent: t.id, park: g.chance(0.95) ? t.phase_seq : t.phase_seq - 1, title: `fix ${fresh()}`, body: "why, what, how", then: g.pick(["retry", "supersede"] as const),
      })]);
    }
    for (const x of proposals) {
      const yes = () => g.chance(0.98);
      if (x.state === "open") {
        const all = [...keys("review"), ...keys("check"), doctor];
        const due = all.filter((r) => r !== doctor && !x.answers.some((a) => a.runner === r));
        out.push([4, () => run.send("FixChecked", {
          proposal: x.id, runner: g.pick(due.length > 0 && g.chance(0.8) ? due : all), note: "", addresses_failure: yes(), within_ask: yes(), weakens_nothing: yes(), small_enough: yes(),
        })]);
      }
      out.push([live.includes(x) ? 3 : 0.02, () => run.send("FixStep", { proposal: x.id })]);
    }
  }

  // A disabled runner's work goes to another.
  const lessee = (r: number) => (s.runners[r]?.enabled === false ? enabled("review")[0] ?? r : r);
  for (const t of tickets) {
    const job = t.job_id === null ? null : s.jobs[t.job_id]!;
    out.push([claimed.has(t.id) ? 0.03 : ["idle", "hold", "parked"].includes(t.phase) ? 3 : 0.1, () => run.approve(t.id)]);
    out.push([0.05, () => run.send("Approved", { ticket: t.id, spec_hash: "stale" })]);
    const rare = calm.has(t.id) ? 0.1 : 1;
    out.push([0.2 * rare, () => run.send("TicketEdited", { ticket: t.id, version: g.chance(0.9) ? t.version : t.version - 1, title: t.title, body: `b${fresh()}`, ...names(t.id) })]);
    out.push([0.2 * rare, () => run.send("Stopped", { ticket: t.id })]);
    out.push([calm.has(t.id) && t.phase === "merged" ? 0.5 : 0.03, () => run.send("TicketArchived", { ticket: t.id })]);
    if (job?.state === "queued") {
      out.push([4, () => run.send("LeaseGranted", {
        job: job.id, runner: lessee(1 + g.int(3)), token: g.chance(0.95) ? s.factory.next_token : s.factory.next_token + 1,
        head_at_lease: t.head_sha, main_sha: g.chance(0.95) ? s.factory.main_sha : sha(fresh()),
      })]);
    }
    if (job?.state === "leased") {
      out.push([4, () => report(run, g, t, job, fresh)]);
      out.push([0.5 * rare, () => run.send("LeaseExpired", { job: job.id, token: job.token! })]);
      out.push([0.2, () => run.send("LeaseExpired", { job: job.id, token: job.token! + 1 })]);
    }
    if (t.pr === "open" && t.effect_id === null) out.push([claimed.has(t.id) ? 0.2 : 3, () => run.send("PrObserved", observe(run, g, t, fresh, ci))]);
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
  if (seats) out.push([0.4, () => run.send("SeatsSet", { seats: [...g.pick(NEEDS)] })]);
  // The owner pauses a runner, or unpauses it, more often (T282); now and then it is so already, or a key that takes no job.
  if (seats) out.push([0.3, () => run.send("PauseSet", { runner: 1 + g.int(g.chance(0.9) ? 3 : 6), paused: g.chance(0.4) })]);
  // The seat outside answers its queued jobs, now and then wrongly; and a job of another seat or state, rarely.
  const seat = keys("review:instinct")[0];
  if (seats && seat !== undefined) {
    for (const j of Object.values(s.jobs)) {
      const t = s.tickets[j.ticket_id]!;
      const due = j.seat === "instinct" && j.state === "queued";
      if (due || j.id === s.next.job - 1) out.push([due ? 3 : 0.1, () => seatReport(run, g, t, j, seat, fresh)]);
    }
  }
  return [g.weighted(out)];
}

function seatReport(run: Run, g: Rng, t: TicketRow, job: JobRow, seat: number, fresh: () => string): void {
  const kind = g.weighted([[5, "approve"], [3, "changes"], [0.3, "old-head"], [0.3, "outside"], [0.3, "no-path"], [0.3, "empty"], [0.3, "other-key"]] as const);
  const runner = kind === "other-key" ? 1 : seat;
  const verdict = kind === "approve" || kind === "old-head" || kind === "other-key" ? "approve" : "changes";
  const findings = kind === "empty" ? [] : verdict === "approve" && g.chance(0.5) ? [] : [{ path: kind === "no-path" ? null : "a.ts", line: kind === "outside" ? 2 : 1, text: "x" }];
  run.send("SeatReported", {
    runner, job: job.id, head: kind === "old-head" ? (job.listed_head ?? sha(fresh())) : (t.head_sha ?? sha(fresh())),
    verdict, findings: findings as Finding[], diff: findings.length === 0 ? null : [{ path: "a.ts", lines: [1] }],
  }, null, `runner:${runner}`);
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
