// The store around step: what it writes beside the rows, the order it writes
// them in, repeated events, and each runtime invariant.
import { isDeepStrictEqual } from "node:util";
import { describe, expect, test } from "vitest";
import { DAY_MS, WINDOW_MS } from "../core/door.ts";
import { step, type NewEffect, type State, type StepEvent } from "../core/step.ts";
import { events, prng, type Rng } from "../core/test/events.ts";
import { Run, fp, initial, reading, sha, withDoctor } from "../core/test/fixture.ts";
import type { EffectKind, JobRow, ProposalRow, ReviewResult, TicketId, TicketRow } from "../core/types.ts";
import type { Sql, SqlValue } from "./sql.ts";
import { INVARIANTS, apply, init, load, loadForEvent, rebuild, reviewOf, type Incoming, type Transition } from "./store.ts";
import { DoorRun, OUTSIDE } from "./test/door.ts";
import { SCHEMA, backed, dump, envOf, incoming, memory, opened, seeded } from "./test/harness.ts";

const StoreRun = backed(Run);

test("init writes the schema and the factory row; load reads an empty factory", () => {
  const s = initial(0);
  const db = memory();
  init(db, SCHEMA, s.factory);
  expect(load(db, envOf(s))).toEqual({ ...s, next: { ticket: 1, job: 1, effect: 1, fault: 1, runner: 1, proposal: 1 } });
});

test("a ticket giving up the slot is written before the one taking it, whatever their ids", () => {
  const run = new StoreRun();
  const a = run.create("A");
  const b = run.create("B");
  run.toReview(b);
  run.lease(b);
  run.review(b, "approve");
  run.toReview(a);
  run.lease(a);
  run.review(a, "approve");
  expect(run.ticket(a)).toMatchObject({ phase: "queued", slot: false });
  run.send("PrObserved", run.read(b));
  expect(run.send("MergeAnswered", { ticket: b, outcome: "merged", merge_sha: sha("m1"), observation: null }).actions).toEqual(["MergeOk", "SlotGrant"]);
  expect(load(run.db, envOf(run.state)).tickets[a]).toMatchObject({ phase: "merge", slot: true });
  // Filed under B, the ticket its first action touched, not A, the first row it changed.
  expect(run.db.exec("SELECT ticket_id FROM events WHERE kind = 'MergeAnswered'")).toEqual([{ ticket_id: b }]);
  run.rebuilt();
});

test("runner and fault rows are written, and rebuild", () => {
  const run = new StoreRun(initial(0));
  run.send("RunnerRegistered", { name: "r1", token_hash: "a".repeat(64) });
  run.send("RunnerLimited", { runner: 1 });
  run.send("FaultRaised", { class: "stuck", subject: "factory", detail: { code: "x" } });
  run.send("FaultAcked", { fault: 1 });
  run.send("FaultResolved", { fault: 1 });
  const s = load(run.db, envOf(run.state));
  expect(s.runners[1]).toMatchObject({ name: "r1", enabled: true, limited: true });
  // The credential's hash is in RunnerRegistered's payload, so rebuild restores it (issue 08).
  expect(s.runners[1]!.token_hash).toBe("a".repeat(64));
  expect(s.faults[1]).toMatchObject({ detail: { code: "x" }, raised_seq: 3, acked_seq: 4, resolved_seq: 5 });
  run.rebuilt();
});

test("a runner's asked_at is written outside the log, and the log still rebuilds (T196)", () => {
  const run = new StoreRun(initial(0));
  run.send("RunnerRegistered", { name: "outside", token_hash: "a".repeat(64), can: ["check"] });
  run.db.exec("UPDATE runners SET asked_at = 1234 WHERE id = 1");
  expect(run.db.exec("SELECT asked_at FROM runners")).toEqual([{ asked_at: 1234 }]);
  run.rebuilt();
});

test("the log of tickets reviewed by both seats, the one outside by SeatReported, rebuilds the same tables", () => {
  const s = initial();
  const run = new StoreRun({ ...s, factory: { ...s.factory, seats: ["claude", "instinct"] } });
  run.send("RunnerRegistered", { name: "instinct", token_hash: "7".repeat(64), can: ["review:instinct"] });
  const key = run.state.next.runner - 1;
  const finding = { path: "src/a.ts", line: 1, text: "a finding" };
  const seat = (t: TicketId, verdict: "approve" | "changes") => {
    const j = Object.values(run.state.jobs).findLast((x) => x.ticket_id === t && x.seat === "instinct")!;
    return run.send("SeatReported", { runner: key, job: j.id, head: run.ticket(t).head_sha!, verdict, findings: [finding], diff: [{ path: "src/a.ts", lines: [1] }] });
  };
  const [first, second] = [run.create("A"), run.create("B")];
  // A: the seat outside asks for changes first, then both approve the rework, the seat outside first.
  run.toReview(first);
  expect(seat(first, "changes").actions).toEqual(["Lease", "Deliver", "ReviewChanges", "Cancel"]);
  run.lease(first);
  run.push(first, sha("a2"));
  run.ci(first, "pass", [2]);
  expect(seat(first, "approve").actions).toEqual(["Lease", "Deliver", "ReviewApprove"]);
  expect(seat(first, "approve").rejected).toBe("not-enabled");
  run.lease(first);
  run.review(first, "approve");
  // B: Claude first.
  run.toReview(second);
  run.lease(second);
  run.review(second, "approve");
  expect(seat(second, "approve").actions).toEqual(["Lease", "Deliver", "ReviewApprove"]);
  expect([first, second].map((t) => run.ticket(t).rev_yes)).toEqual([["claude", "instinct"], ["claude", "instinct"]]);
  expect(run.db.exec("SELECT kind, job_id, actions FROM events WHERE kind = 'SeatReported' AND rejected IS NULL").map((e) => e.actions))
    .toEqual(['["Lease","Deliver","ReviewChanges","Cancel"]', '["Lease","Deliver","ReviewApprove"]', '["Lease","Deliver","ReviewApprove"]']);
  run.rebuilt();
});

test("reviewOf gives a review's findings with its seat, for each seat; null for a build, a review not answered, an unknown job", () => {
  const s = initial();
  const run = new StoreRun({ ...s, factory: { ...s.factory, seats: ["claude", "instinct"] } });
  run.send("RunnerRegistered", { name: "instinct", token_hash: "7".repeat(64), can: ["review:instinct"] });
  const key = run.state.next.runner - 1;
  const theirs = { path: "src/a.ts", line: 1, text: "the seat's finding" };
  const t = run.create();
  run.toReview(t);
  const build = Object.values(run.state.jobs).find((x) => x.ticket_id === t && x.kind === "build")!.id;
  const of = (seat: string) => Object.values(run.state.jobs).findLast((x) => x.ticket_id === t && x.seat === seat)!.id;
  const [claude, instinct] = [of("claude"), of("instinct")];
  expect([reviewOf(run.db, claude), reviewOf(run.db, instinct)]).toEqual([null, null]);
  expect(run.send("SeatReported", { runner: key, job: instinct, head: run.ticket(t).head_sha!, verdict: "approve", findings: [theirs], diff: [{ path: "src/a.ts", lines: [1] }] }).rejected).toBeNull();
  run.lease(t);
  run.review(t, "approve");
  const ours = (run.job(claude).result as ReviewResult).findings;
  expect(reviewOf(run.db, instinct)).toEqual({ seat: "instinct", findings: [theirs] });
  expect(reviewOf(run.db, claude)).toEqual({ seat: "claude", findings: ours });
  expect(run.job(build).result).not.toBeNull();
  expect(reviewOf(run.db, build)).toBeNull();
  expect(reviewOf(run.db, 999)).toBeNull();
  run.rebuilt();
});

describe("a repeated dedup key", () => {
  const halted = (dedup: string, reason: "owner" | "baseline"): Incoming =>
    ({ ts: 5, actor: "owner:leo", ticket_id: null, dedup, kind: "Halted", payload: { reason, note: null } });

  test("writes nothing and gets the first answer", () => {
    const s = initial();
    const db = seeded(s);
    const first = apply(db, envOf(s), halted("d1", "owner"));
    expect(first).toEqual({ seq: 1, actions: ["Halt"], rejected: null });
    const before = dump(db);
    expect(apply(db, envOf(s), halted("d1", "baseline"))).toEqual(first);
    expect(dump(db)).toBe(before);
    expect(apply(db, envOf(s), halted("d2", "baseline"))).toEqual({ seq: 2, actions: [], rejected: "not-enabled" }); // a new key is a new event (an owner's second halt is taken: #211)
  });

  test("gets a first rejection again", () => {
    const s = initial();
    const db = seeded(s);
    const e: Incoming = { ts: 5, actor: "owner:leo", ticket_id: null, dedup: "d", kind: "Approved", payload: { ticket: 9, spec_hash: "x" } };
    expect(apply(db, envOf(s), e)).toEqual({ seq: 1, actions: [], rejected: "invalid" });
    expect(apply(db, envOf(s), e)).toEqual({ seq: 1, actions: [], rejected: "invalid" });
  });
});

describe("the event row", () => {
  const run = new StoreRun();
  run.create("first"); // so that the ticket's id is not its job's
  const t = run.create();
  run.approve(t);
  run.lease(t);
  run.push(t, sha("abc"));
  run.send("Halted", { reason: "owner", note: null });
  run.ci(t, "fail", [1]);
  run.send("Resumed", {});
  run.send("Approved", { ticket: t, spec_hash: "stale" });
  run.send("EffectFailed", { effect: 1, kind: "RerunCi", code: "gone" }, t);
  run.send("EffectFailed", { effect: 2, kind: "PostStatus", code: "gone" }, t);
  const rows = run.db.exec("SELECT seq, kind, ticket_id, job_id, actions, rejected, ticket_after, config_hash FROM events ORDER BY seq")
    .map((r) => ({ ...r, actions: JSON.parse(r.actions as string), ticket_after: r.ticket_after === null ? null : JSON.parse(r.ticket_after as string) }) as Record<string, unknown>);
  const row = (n: number) => rows[n]!; // the n-th event after the one that made the first ticket

  test("is filed under the ticket it made, changed or acted on, and the job its lease action named", () => {
    expect(row(1)).toMatchObject({ kind: "TicketCreated", ticket_id: t, job_id: null, ticket_after: { id: t, phase: "idle" } });
    expect(row(2)).toMatchObject({ kind: "Approved", ticket_id: t, job_id: null, actions: ["Approve"], ticket_after: { phase: "build" } });
    expect(row(3)).toMatchObject({ kind: "LeaseGranted", ticket_id: t, job_id: 1, actions: ["Lease"], ticket_after: null });
    expect(row(4)).toMatchObject({ kind: "JobReported", ticket_id: t, job_id: 1, actions: ["Deliver", "BuildPush"], ticket_after: { phase: "ci" } });
    expect(row(5)).toMatchObject({ kind: "Halted", ticket_id: null, job_id: null, actions: ["Halt"], ticket_after: null });
    expect(row(7)).toMatchObject({ kind: "Resumed", ticket_id: t, actions: ["Resume", "CiRetry"], ticket_after: { ci: "pending", ci_retried: true } });
    expect(row(9)).toMatchObject({ kind: "EffectFailed", ticket_id: t, actions: ["CIDone", "CiEnv"] });
    expect(row(10)).toMatchObject({ kind: "EffectFailed", ticket_id: t, actions: [], rejected: null }); // the caller's ticket
  });

  test("records a rejection with no actions, under the caller's ticket", () => {
    expect(row(8)).toMatchObject({ kind: "Approved", ticket_id: null, job_id: null, actions: [], rejected: "not-enabled", ticket_after: null });
  });

  test("carries the factory's config hash", () => {
    expect(new Set(rows.map((r) => r.config_hash))).toEqual(new Set([run.state.factory.config_hash]));
  });

  test("its effects are pending, due at the event's time, and point back at it", () => {
    const rerun = run.db.exec("SELECT * FROM effects WHERE kind = 'RerunCi'")[0]!;
    const ts = run.db.exec("SELECT ts FROM events WHERE seq = ?", [rerun.created_seq!])[0]!.ts;
    expect(rerun).toMatchObject({ state: "pending", attempts: 0, due: ts, error: null, created_seq: 8, result_seq: null, ticket_id: t });
  });

  test("and the log rebuilds", () => run.rebuilt());
});

describe("the runtime invariants", () => {
  // A in `merge`, holding the slot; B building, its job leased by runner 1.
  const run = new Run();
  const a = run.create("A");
  run.toReview(a);
  run.lease(a);
  run.review(a, "approve");
  const b = run.create("B");
  run.approve(b);
  run.lease(b);
  const S = run.state;
  const A = run.ticket(a);
  const B = run.ticket(b);
  const JB = run.jobOf(b);

  function x(tickets: TicketRow[], jobs: JobRow[] = [], o: { effects?: NewEffect[]; halted?: boolean; before?: State } = {}): Transition {
    const after: State = {
      ...S,
      factory: { ...S.factory, halted: o.halted ?? false, halt_reason: o.halted ? "owner" : null },
      tickets: { ...S.tickets, ...Object.fromEntries(tickets.map((t) => [t.id, t])) },
      jobs: { ...S.jobs, ...Object.fromEntries(jobs.map((j) => [j.id, j])) },
    };
    return { before: o.before ?? S, after, tickets, jobs, effects: o.effects ?? [], ts: 0 };
  }
  const breach = (name: string, t: Transition) => INVARIANTS.find(([n]) => n === name)![1](t);
  const rec = { tested: true, reviewed: true, owner: true, approved: true };
  const mergePr: NewEffect = { id: 9, ticket_id: a, kind: "MergePr", payload: { ticket: a, pr: 1, sha: sha("abc"), method: "squash" } };
  const merged = { ...A, phase: "merged" as const, slot: false, slot_seq: null, merge_rec: rec };

  test("are the list of design §13.4, and all hold on a legal transition", () => {
    expect(INVARIANTS.map(([n]) => n)).toEqual([
      "OneJob", "Ordered", "WorkNeedsApproval", "SlotShape", "FrontTested", "MergeRecorded", "MainGreen", "ReviewedMerge", "OwnerMerge",
      "ApprovedMerge", "NoHaltBreach", "LeaseShape", "OneLiveHolder", "MergedStays", "DoorApproval", "MachineRetryOnce",
    ]);
    const legal = x([A, B], [JB]);
    for (const [, check] of INVARIANTS) expect(check(legal)).toBeNull();
  });

  test("Ordered checks a build newly leased, not a build queued or already leased", () => {
    const waiting = { ...B, after: [a] };
    const queued: JobRow = { ...JB, state: "queued", token: null, runner_id: null };
    const before = { ...S, tickets: { [a]: A, [b]: waiting }, jobs: { ...S.jobs, [JB.id]: queued } };
    expect(breach("Ordered", x([waiting], [JB], { before }))).toBe(b);
    expect(breach("Ordered", x([waiting, { ...merged, merged_over: S.factory.main_sha }], [JB], { before }))).toBe(b);
    expect(breach("Ordered", x([waiting, merged], [JB], { before }))).toBeNull();
    expect(breach("Ordered", x([waiting], [queued], { before }))).toBeNull();
    const already = x([waiting], [JB]);
    const bounded = { ...already.after, tickets: { [b]: waiting } };
    expect(breach("Ordered", { ...already, before: bounded, after: bounded })).toBeNull();
  });

  test.each([
    ["OneJob", "a building ticket without a job", x([{ ...B, job_id: null }]), b],
    ["OneJob", "a job of the other kind", x([], [{ ...JB, kind: "review" }]), b],
    ["OneJob", "a job no longer live, seen through the job alone", x([], [{ ...JB, state: "succeeded", token: null, runner_id: null, outcome: "pushed" }]), b],
    ["OneJob", "a job outside build and review", x([{ ...A, job_id: JB.id }]), a],
    ["OneJob", "two live jobs", x([], [{ ...JB, id: 99, state: "queued", token: null, runner_id: null }]), b],
    ["OneJob", "a ticket leaves build and its job stays live", x([{ ...B, phase: "hold", approved: false, job_id: null }]), b],
    ["OneJob", "a job_id naming another ticket's live job", x([{ ...B, job_id: 99 }], [{ ...JB, state: "succeeded", token: null, runner_id: null, outcome: "pushed" }, { ...JB, id: 99, ticket_id: a, runner_id: 2 }]), b],
    ["WorkNeedsApproval", "the owner phase without approval", x([{ ...A, phase: "owner", slot: false, slot_seq: null, approved: false }]), a],
    ["WorkNeedsApproval", "no approval", x([{ ...A, approved: false }]), a],
    ["WorkNeedsApproval", "an approval with no hash", x([{ ...A, approved_hash: null }]), a],
    ["WorkNeedsApproval", "an approval of other text", x([{ ...A, approved_hash: "x" }]), a],
    ["SlotShape", "deciding without the slot", x([{ ...A, slot: false, slot_seq: null }]), a],
    ["SlotShape", "the slot while queued", x([{ ...A, phase: "queued", queued_seq: 5 }]), a],
    ["SlotShape", "two holders", x([A, { ...B, phase: "ci", job_id: null, slot: true, slot_seq: 1 }]), a],
    ["SlotShape", "taking the slot from an unchanged holder", x([{ ...B, phase: "ci", job_id: null, slot: true, slot_seq: 1 }]), b],
    ["SlotShape", "queued with no place in the queue", x([{ ...A, phase: "queued", slot: false, slot_seq: null, queued_seq: null }]), a],
    ["SlotShape", "a place in the queue while not queued", x([{ ...A, queued_seq: 5 }]), a],
    ["FrontTested", "deciding on an untested head", x([{ ...A, ci: "pending" }]), a],
    ["MergeRecorded", "merged with no record", x([{ ...merged, merge_rec: null }]), a],
    ["MergeRecorded", "a record before the merge", x([{ ...A, merge_rec: rec }]), a],
    ["MainGreen", "an untested merge", x([{ ...merged, merge_rec: { ...rec, tested: false } }]), a],
    ["ReviewedMerge", "an unreviewed merge", x([{ ...merged, merge_rec: { ...rec, reviewed: false } }]), a],
    ["OwnerMerge", "a merge without the owner", x([{ ...merged, merge_rec: { ...rec, owner: false } }]), a],
    ["ApprovedMerge", "a merge without approval", x([{ ...merged, merge_rec: { ...rec, approved: false } }]), a],
    ["NoHaltBreach", "a merge call while halted", x([], [], { halted: true, effects: [mergePr] }), a],
    ["LeaseShape", "leased without a token", x([], [{ ...JB, token: null }]), b],
    ["LeaseShape", "a token without a runner", x([], [{ ...JB, runner_id: null }]), b],
    ["LeaseShape", "a token on a queued job", x([], [{ ...JB, state: "queued" }]), b],
    ["OneLiveHolder", "one runner, two leased jobs", x([], [JB, { ...JB, id: 99, ticket_id: a }]), b],
    ["MergedStays", "a merged ticket moves", x([A], [], { before: { ...S, tickets: { ...S.tickets, [a]: merged } } }), a],
  ] as const)("%s: %s", (name, _, t, ticket) => {
    expect(breach(name, t)).toBe(ticket);
  });

  test.each([
    ["OneJob", x([{ ...B, phase: "hold", approved: false, job_id: null }], [{ ...JB, state: "parked", park_reason: "cancelled", token: null, runner_id: null }])],
    ["WorkNeedsApproval", x([{ ...A, phase: "hold", slot: false, slot_seq: null, approved: false }])],
    ["SlotShape", x([{ ...A, phase: "ci" }])],
    ["SlotShape", x([{ ...A, phase: "queued", slot: false, slot_seq: null, queued_seq: 5 }])],
    ["FrontTested", x([{ ...A, phase: "ci", ci: "pending" }])],
    ["MergeRecorded", x([merged])],
    ["MainGreen", x([merged])],
    ["NoHaltBreach", x([], [], { effects: [mergePr] })],
    ["NoHaltBreach", x([], [], { halted: true, effects: [{ ...mergePr, kind: "Notify", payload: { fault: 1 } } as NewEffect] })],
    ["OneLiveHolder", x([], [JB, { ...JB, id: 99, ticket_id: a, runner_id: 2 }])],
    ["MergedStays", x([merged], [], { before: { ...S, tickets: { ...S.tickets, [a]: merged } } })],
  ] as const)("%s holds on the nearest legal transition", (name, t) => {
    expect(breach(name, t)).toBeNull();
  });

  test("OneJob: in review, one job per open seat required and job_id naming the oldest", () => {
    const both = ["claude", "instinct"] as const;
    const s = initial();
    const review = new Run({ ...s, factory: { ...s.factory, seats: both } });
    const id = review.create();
    review.toReview(id);
    const t = review.ticket(id);
    const state = review.state;
    const queued = Object.values(state.jobs).filter((j) => j.state === "queued");
    const claude = queued.find((j) => j.seat === "claude")!;
    const instinct = queued.find((j) => j.seat === "instinct")!;
    const two = [claude, instinct];
    function check(ticket: TicketRow, jobs: JobRow[], seats: State["factory"]["seats"] = both) {
      const after: State = {
        ...state,
        factory: { ...state.factory, seats },
        tickets: { [id]: ticket },
        jobs: Object.fromEntries(jobs.map((j) => [j.id, j])),
      };
      return breach("OneJob", { before: state, after, tickets: [ticket], jobs, effects: [], ts: 0 });
    }

    expect(check(t, two)).toBeNull();
    expect(check(t, two, ["claude"]), "an open seat is not required").toBe(id);
    expect(check(t, [claude]), "an open seat has no job").toBe(id);
    expect(check(t, [...two, { ...claude, id: state.next.job }]), "an open seat has an extra job").toBe(id);
    expect(check(t, [claude, { ...instinct, seat: "claude" }]), "two jobs for one seat and none for the other").toBe(id);
    expect(check({ ...t, job_id: instinct.id }, two), "job_id does not name the oldest job").toBe(id);
    expect(check({ ...t, phase: "ci", job_id: null, rev_fresh: [] }, []), "seats are open outside review").toBe(id);
  });
});

describe("the runtime invariants of the door (#406), read from the rows alone", () => {
  const run = new DoorRun();
  opened.splice(opened.indexOf(run), 1);
  const { parent, proposal, fix } = run.landed();
  const landed = run.state;
  run.step1(proposal);
  // As `commit` sees each: the fix's birth, and its parent's retry.
  const child = { ...landed.tickets[fix]!, phase: "build" as const };
  const p = landed.proposals[proposal]!;
  const birth = (over: { p?: Partial<ProposalRow>; t?: Partial<TicketRow>; f?: Partial<State["factory"]>; ts?: number; none?: true } = {}): Transition => {
    const t = { ...child, ...over.t };
    const { [fix]: _, ...tickets } = landed.tickets;
    const proposals = over.none ? {} : { [p.id]: { ...p, ...over.p } };
    return {
      before: { ...landed, factory: { ...landed.factory, ...over.f }, tickets }, after: { ...landed, tickets: { ...tickets, [fix]: t }, proposals },
      tickets: [t], jobs: [], effects: [], ts: over.ts ?? p.proposed_at + WINDOW_MS,
    };
  };
  const retry = (over: { p?: Partial<ProposalRow>; was?: Partial<TicketRow>; fix?: Partial<TicketRow> } = {}): Transition => ({
    before: { ...landed, tickets: { ...landed.tickets, [parent]: { ...landed.tickets[parent]!, ...over.was } } },
    after: { ...run.state, tickets: { ...run.state.tickets, [fix]: { ...landed.tickets[fix]!, ...over.fix } }, proposals: { [p.id]: { ...run.state.proposals[p.id]!, ...over.p } } },
    tickets: [run.state.tickets[parent]!], jobs: [], effects: [], ts: 0,
  });
  const breach = (name: string, x: Transition) => INVARIANTS.find(([n]) => n === name)![1](x);
  const no = p.answers.map((a) => ({ ...a, within_ask: false }));

  test("hold on the machine's two steps", () => {
    expect(breach("DoorApproval", birth())).toBeNull();
    expect(breach("DoorApproval", birth({ t: { phase: "idle" }, none: true }))).toBeNull(); // a ticket of the owner's
    expect(breach("MachineRetryOnce", retry())).toBeNull();
  });

  test.each([
    ["no proposal", birth({ none: true })],
    ["other words", birth({ t: { body: "other" } })],
    ["one pass", birth({ p: { answers: p.answers.slice(0, 1) } })],
    ["one runner's pass twice", birth({ p: { answers: [p.answers[0]!, p.answers[0]!] } })],
    ["an outside pass", birth({ p: { answers: [p.answers[0]!, { ...p.answers[1]!, runner: OUTSIDE }] } })],
    ["the proposer's own pass", birth({ p: { proposer: p.answers[0]!.runner } })],
    ["a veto beside two passes", birth({ p: { answers: [...p.answers, { ...no[0]!, runner: OUTSIDE }] } })],
    ["an open window", birth({ ts: p.proposed_at + WINDOW_MS - 1 })],
    ["a shut door", birth({ f: { door: "breaker" } })],
    ["a halted factory", birth({ f: { halted: true, halt_reason: "owner" } })],
  ])("DoorApproval: born with %s", (_, x) => expect(breach("DoorApproval", x)).toBe(fix));

  test.each([
    ["no fix", retry({ p: { state: "approved" } })],
    ["a fix for an earlier approval", retry({ p: { parent_approval: 0 } })],
    ["a fix that has not merged", retry({ fix: { phase: "parked" } })],
    ["an archived ticket", retry({ was: { archived: true } })],
    ["edited words", retry({ was: { approved_hash: null } })],
  ])("MachineRetryOnce: retried with %s", (_, x) => expect(breach("MachineRetryOnce", x)).toBe(parent));
});

describe("rebuild against a log that step no longer agrees with", () => {
  test.each([
    ["an event logged as invalid that step now accepts", "TicketCreated", { title: "t", body: "b" }, "[]", "invalid"],
    ["an event logged with other actions", "Halted", { reason: "owner", note: null }, "[]", null],
  ] as const)("throws for %s", (_, kind, payload, actions, rejected) => {
    const s = initial();
    const db = seeded(s);
    db.exec("INSERT INTO events (seq, ts, kind, actor, payload, actions, rejected, config_hash) VALUES (1, 5, ?, 'owner:leo', ?, ?, ?, ?)",
      [kind, JSON.stringify(payload), actions, rejected, s.factory.config_hash]);
    expect(() => rebuild(db, seeded(s), envOf(s))).toThrow(/rebuild: event 1 was logged as .* and replays as/);
  });
});

test("a job's result and usage are stored and read back", () => {
  const run = new StoreRun();
  const t = run.create();
  run.approve(t);
  run.lease(t);
  const j = run.jobOf(t);
  const usage = { input: 10, output: 20, cache_read: 3, cache_write: 4, turns: 5 };
  run.send("JobReported", {
    job: j.id, token: j.token!, runner: 1, observation: null, diff: null,
    result: { pushed: null, pr_number: null, failed_step: null, note: "nothing to do", usage, leak: false },
  });
  expect(load(run.db, envOf(run.state)).jobs[j.id]).toMatchObject({ usage, result: { note: "nothing to do", usage } });
  run.rebuilt();
});

test("loadForEvent omits tickets at rest it is not given (archived parked, archived held, idle, merged), settled unreferenced jobs, and resolved faults while keeping next accurate", () => {
  const run = new StoreRun();
  // A ticket parked on its work budget and archived, an idle one, and a merged one.
  const t1 = run.create();
  run.toReview(t1);
  park(run, t1);
  run.send("TicketArchived", { ticket: t1 }, t1);
  const j1 = Object.values(run.state.jobs).find((j) => j.ticket_id === t1)!;
  const idle = run.create();
  const held = run.create();
  run.approve(held);
  run.send("Stopped", { ticket: held }, held);
  run.send("TicketArchived", { ticket: held }, held);
  const done = run.create();
  run.toReview(done);
  merge(run, done, false);
  // Raise and resolve a fault.
  run.send("FaultRaised", { class: "no-runner", subject: "factory", detail: { reason: "none" } });
  const faultId = Object.keys(run.state.faults).map(Number)[0]!;
  run.send("FaultResolved", { fault: faultId });
  // Create a second active ticket.
  const t2 = run.create();
  const unrelated: Incoming = {
    ts: 999, actor: "owner:leo", ticket_id: t2, dedup: null,
    kind: "TicketEdited", payload: { ticket: t2, version: 1, title: "new", body: "body" },
  };
  const working = loadForEvent(run.db, envOf(run.state), unrelated);
  expect(Object.keys(working.tickets).map(Number)).toEqual([t2]);
  expect([idle, held, done].map((id) => working.tickets[id])).toEqual([undefined, undefined, undefined]);
  expect(working.jobs[j1.id]).toBeUndefined();
  expect(working.faults[faultId]).toBeUndefined();
  expect(working.next.ticket).toBe(t2 + 1);
  expect(working.next.job).toBeGreaterThan(j1.id);
  expect(working.next.fault).toBe(faultId + 1);
  run.rebuilt();
});

test("loadForEvent loads rest tickets named by create and edit, and merged tickets named by a build lease", () => {
  const run = new StoreRun();
  const earlier = run.create();
  const unnamed = run.create();
  const replacement = run.create();
  const id = run.state.next.ticket;
  const base = { ts: 999, actor: "owner:leo", ticket_id: null, dedup: null } as const;
  const loaded = (e: Incoming) => Object.keys(loadForEvent(run.db, envOf(run.state), e).tickets).map(Number);
  const create = { kind: "TicketCreated", payload: { title: "dependent", body: "b", after: [earlier] } } as const;
  expect(loaded({ ...base, ...create })).toEqual([earlier]);
  expect(run.send(create.kind, create.payload).rejected).toBeNull();
  const edit = { kind: "TicketEdited", payload: { ticket: id, version: 1, title: "dependent", body: "b", after: [replacement] } } as const;
  expect(loaded({ ...base, ...edit })).toEqual([replacement, id]);
  expect(run.send(edit.kind, edit.payload).rejected).toBeNull();
  expect(loaded({ ...base, kind: "TicketEdited", payload: { ticket: id, version: 2, title: "dependent", body: "b" } })).toEqual([id]);
  expect(run.approve(id).rejected).toBeNull();
  const offer = () => ({
    ...base, kind: "LeaseGranted" as const,
    payload: { job: run.jobOf(id).id, runner: 1, token: run.state.factory.next_token, head_at_lease: null, main_sha: run.state.factory.main_sha },
  });
  expect(loaded(offer())).toEqual([replacement, id]);
  run.lease(id);
  expect(run.last!.rejected).toBe("not-enabled");
  run.toReview(replacement);
  merge(run, replacement, false);
  expect(loaded(offer())).toEqual([replacement, id]);
  run.lease(id);
  expect(run.last!.rejected).toBe("not-enabled");
  run.send("MainObserved", { main_sha: run.ticket(replacement).merge_sha!, ci: "pass" });
  run.lease(id);
  expect(run.last!.rejected).toBeNull();
  const following = { kind: "MainObserved", payload: { main_sha: run.state.factory.main_sha!, ci: "pass" } } as const;
  expect(loaded({ ...base, ...following })).toEqual([id]);
  expect(run.send(following.kind, following.payload).rejected).toBeNull();
  expect(run.ticket(unnamed).phase).toBe("idle");
  run.rebuilt();
});

// A finished history for the differential test below: merged tickets (their PR read closed, or
// left open), idle ones, held and parked ones on an open PR, some of each archived, and faults.
function history(run: Run, g: Rng, n: number): void {
  for (let i = 0; i < n; i++) {
    const id = run.create(`h${i}`, "body");
    const kind = g.weighted([[6, "merged"], [2, "idle"], [1, "hold"], [1, "pushed"], [1.5, "parked"]] as const);
    if (kind === "idle") continue;
    run.toReview(id, sha(`h-${id}`));
    if (kind === "hold") run.send("Stopped", { ticket: id });
    else if (kind === "pushed") {
      // Held after a rework push GitHub did not show yet: the post-push guard reads its builds.
      run.lease(id);
      run.review(id, "changes");
      run.lease(id);
      run.push(id, sha(`h-${id}-2`), { head_sha: run.ticket(id).head_sha! });
      run.send("Stopped", { ticket: id });
    } else if (kind === "parked") park(run, id);
    else merge(run, id, g.chance(0.5));
    if (g.chance(0.3)) run.send("TicketArchived", { ticket: id });
    if (g.chance(0.2)) {
      run.send("FaultRaised", { class: "stuck", subject: `T${id}`, detail: {} });
      if (g.chance(0.8)) run.send("FaultResolved", { fault: run.state.next.fault - 1 });
    }
  }
}

function merge(run: Run, id: TicketId, observed: boolean): void {
  run.lease(id);
  run.review(id, "approve");
  run.send("PrObserved", run.read(id));
  const merge_sha = sha(`merged-${id}`);
  run.send("MergeAnswered", { ticket: id, outcome: "merged", merge_sha, observation: observed ? run.read(id, { state: "closed", merged: true, merge_sha }) : null });
  expect(run.ticket(id).phase).toBe("merged");
}

// Reviews that ask for changes until the work budget runs out.
function park(run: Run, id: TicketId): void {
  for (let i = 0; run.ticket(id).phase !== "parked"; i++) {
    const t = run.ticket(id);
    if (i > 30) throw new Error(`T${id} stuck in ${t.phase}`);
    if (t.job_id !== null && run.job(t.job_id).state === "queued") run.lease(id);
    else if (t.phase === "review") run.review(id, "changes");
    else if (t.phase === "build") run.push(id, sha(`h-${id}-${i}`));
    else if (t.phase === "ci") run.ci(id, "pass", [id * 100 + i]);
    else throw new Error(`T${id} in ${t.phase}`);
  }
}

// An event naming an old row: a ticket of the history, one of its jobs, or a fault.
function oldEvent(run: Run, g: Rng, past: readonly TicketId[], fresh: () => string): void {
  const s = run.state;
  const t = s.tickets[g.pick(past)]!;
  const jobs = Object.values(s.jobs).filter((j) => j.ticket_id === t.id);
  const faults = Object.keys(s.faults).map(Number);
  const fault = faults.length === 0 ? 1 : g.pick(faults);
  const moved = sha(fresh());
  const out: [number, () => void][] = [
    [2, () => run.approve(t.id)],
    [1, () => run.send("TicketEdited", { ticket: t.id, version: t.version, title: t.title, body: `b${fresh()}` })],
    [1, () => run.send("Stopped", { ticket: t.id })],
    [1, () => run.send("TicketArchived", { ticket: t.id })],
    [0.5, () => run.send("CiTimedOut", { ticket: t.id, head_sha: t.head_sha ?? moved })],
    [0.5, () => run.send("MergeAnswered", { ticket: t.id, outcome: "merged", merge_sha: moved, observation: null })],
    [0.5, () => run.send("EffectFailed", { effect: 1, kind: g.pick(["RerunCi", "MergePr"] as const), code: "exhausted" }, t.id)],
    [0.5, () => run.send("FaultAcked", { fault })],
    [0.5, () => run.send("FaultResolved", { fault })],
  ];
  if (t.pr_number !== null) {
    // A moved head, or a CI result on the head it has.
    out.push([4, () => run.send("PrObserved", g.chance(0.5)
      ? reading(s, t, { head_sha: moved, diff_fp: fp(moved), ci: { sha: moved, state: "pending", runs: [] } })
      : reading(s, t, { ci: { sha: t.head_sha ?? moved, state: g.pick(["pass", "fail", "pending"] as const), runs: [Number(fresh())] } }))]);
  }
  if (jobs.length > 0) {
    const j = g.pick(jobs);
    out.push([0.5, () => run.send("LeaseExpired", { job: j.id, token: 1 + g.int(s.factory.next_token) })]);
    out.push([0.5, () => run.send("LeaseGranted", { job: j.id, runner: 1, token: s.factory.next_token, head_at_lease: t.head_sha, main_sha: s.factory.main_sha })]);
  }
  g.weighted(out)();
}

// GitHub lagging behind a rework push (#190): the report's reading still shows the old head, and so
// does the next reading of the PR. The post-push guard then reads the ticket's pushed builds.
function lag(run: Run, g: Rng): boolean {
  const s = run.state;
  const reads = Object.values(s.tickets).flatMap((t) => t.pr !== "open" || t.observed_at !== null ? [] : Object.values(s.jobs)
    .filter((j) => j.ticket_id === t.id && j.head_at_lease !== null && j.result !== null && "pushed" in j.result && j.result.pushed === t.head_sha)
    .map((j) => () => run.send("PrObserved", reading(s, t, { head_sha: j.head_at_lease!, ci: { sha: j.head_at_lease!, state: "pending", runs: [] } }))));
  const pushes = Object.values(s.tickets).flatMap((t) => {
    const j = t.job_id === null ? null : s.jobs[t.job_id]!;
    return t.pr !== "open" || j?.state !== "leased" || j.kind !== "build" ? [] : [() => run.push(t.id, sha(`lag-${s.factory.next_token}-${t.id}`), { head_sha: t.head_sha! })];
  });
  const all = [...reads, ...reads, ...pushes];
  if (all.length === 0) return false;
  g.pick(all)();
  return true;
}

// expect's deep equality is slow: it only explains a difference.
const same = <V>(actual: V, expected: V, at = ""): void => {
  if (!isDeepStrictEqual(actual, expected)) expect(actual, at).toEqual(expected);
};

// The gate for the per-event working set (#217): on every event of ten seeds, from an empty start or after a fresh
// start, over a finished history, `step` and the invariants give the same answer on loadForEvent's
// rows as on every row.
test("loadForEvent matches full load() for step and invariants on every random event", () => {
  let partial = 0;
  let lagged = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const g = prng(seed);
    const start = withDoctor(initial(3));
    const db = seeded(start);
    const env = envOf(start);
    const effectKinds = new Map<number, EffectKind>();
    let n = 0;
    const fresh = () => String(seed * 1_000_000 + ++n);
    // The run follows the database: its state is the full load, stepped.
    const run = new (class extends Run {
      override step(_state: State, e: StepEvent) {
        const inc = incoming(e);
        const full = load(db, env);
        const bounded = loadForEvent(db, env, inc);
        if (Object.keys(bounded.tickets).length < Object.keys(full.tickets).length || Object.keys(bounded.jobs).length < Object.keys(full.jobs).length) partial++;
        same([bounded.next, bounded.factory, bounded.runners], [full.next, full.factory, full.runners]);
        const rFull = step(full, e);
        const rBounded = step(bounded, e);
        const at = `seed ${seed} seq ${e.seq} ${e.kind}`;
        same([rBounded.rejected, rBounded.actions, rBounded.effects, rBounded.rows], [rFull.rejected, rFull.actions, rFull.effects, rFull.rows], at);
        const tFull: Transition = { before: full, after: rFull.state, tickets: rFull.rows.tickets, jobs: rFull.rows.jobs, effects: rFull.effects, ts: e.ts };
        const tBounded: Transition = { before: bounded, after: rBounded.state, tickets: rBounded.rows.tickets, jobs: rBounded.rows.jobs, effects: rBounded.effects, ts: e.ts };
        same(INVARIANTS.map(([, inv]) => inv(tBounded)), INVARIANTS.map(([, inv]) => inv(tFull)), at);
        same(apply(db, env, inc), { seq: e.seq, actions: rFull.actions, rejected: rFull.rejected }, at);
        for (const ef of rFull.effects) effectKinds.set(ef.id, ef.kind);
        return rFull;
      }
    })(start);
    if (seed % 2 === 1) {
      run.send("HistoryStarted", {
        archive: "a", export_prefix: "p", previous: { last_seq: 9, tickets: 9 },
        next: { ticket: 400 + seed, job: 600 + seed, effect: 800 + seed, fault: 200 + seed, token: 50 + seed },
        runners: Object.values(start.runners).map((r) => ({ id: r.id, name: r.name, token_hash: String(r.id).repeat(64), enabled: true, limited: false, limited_since: null, can: r.can })),
      });
      expect(run.last!.rejected).toBeNull();
      run.send("Resumed", {});
    }
    history(run, g, seed <= 2 ? 0 : 20 + g.int(40));
    const past = Object.keys(run.state.tickets).map(Number);
    const old = new Set(past);
    // The random events see only the tickets made since, and old ones made active again.
    const view = new Proxy(run, {
      get: (r, k) => {
        if (k !== "state") {
          const v = Reflect.get(r, k);
          return typeof v === "function" ? v.bind(r) : v;
        }
        const tickets = Object.fromEntries(Object.entries(r.state.tickets).filter(([, t]) => !old.has(t.id) || !["merged", "parked", "hold", "idle"].includes(t.phase)));
        return { ...r.state, tickets };
      },
    });
    for (let i = 0; i < 500; i++) {
      if (past.length > 0 && g.chance(0.2)) oldEvent(run, g, past, fresh);
      else if (g.chance(0.1) && lag(run, g)) lagged++;
      else for (const send of events(view, g, effectKinds, fresh, seed % 2 === 0)) send();
    }
  }
  expect(partial).toBeGreaterThan(0);
  expect(lagged).toBeGreaterThan(0);
}, 120_000);

// The working set's cost does not grow with history (#217): over 5,000 merged tickets, 2,000 held or parked
// ones (archived or not), 10,000 settled
// jobs and their events, every statement loadForEvent runs reads through an index, and it loads only
// the live and named rows.
test("loadForEvent's queries read no table whole, and its rows do not grow with history", () => {
  const run = new StoreRun(initial(3));
  history(run, prng(7), 12);
  const live = run.create();
  run.toReview(live);
  run.lease(live);
  const old = Number(Object.keys(run.state.tickets)[0]);
  const db = run.db;
  opened.splice(opened.indexOf(run), 1); // rows below are made by no event: no rebuild could make them
  const cols = (table: string, skip: string[]) =>
    db.exec(`SELECT name FROM pragma_table_info('${table}')`).map((c) => c.name as string).filter((c) => !skip.includes(c)).join(", ");
  const many = (n: number) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n})`;
  const merged = Object.values(run.state.tickets).find((t) => t.phase === "merged")!;
  const tc = cols("tickets", ["id", "pr"]);
  db.exec(`${many(5000)} INSERT INTO tickets (${tc}, pr) SELECT ${tc}, 'closed' FROM tickets, n WHERE tickets.id = ?`, [merged.id]);
  // Tickets at rest that pile up too: held and archived, parked and not (#217 review).
  const rc = cols("tickets", ["id", "pr", "phase", "park_reason", "merge_rec", "archived"]);
  db.exec(`${many(2000)} INSERT INTO tickets (${rc}, pr, phase, park_reason, merge_rec, archived)
    SELECT ${rc}, 'closed', CASE i % 2 WHEN 0 THEN 'hold' ELSE 'parked' END, CASE i % 2 WHEN 0 THEN NULL ELSE 'budget-work' END, NULL, i % 4 = 0
    FROM tickets, n WHERE tickets.id = ?`, [merged.id]);
  const job = Object.values(run.state.jobs).find((j) => j.state === "succeeded")!;
  const jc = cols("jobs", ["id", "ticket_id"]);
  const top = (table: string) => db.exec(`SELECT MAX(id) AS n FROM ${table}`)[0]!.n as number;
  db.exec(`${many(10000)} INSERT INTO jobs (${jc}, ticket_id) SELECT ${jc}, ? - i / 2 FROM jobs, n WHERE jobs.id = ?`, [top("tickets"), job.id]);
  db.exec(`${many(10000)} INSERT INTO events (seq, ts, kind, actor, ticket_id, job_id, payload, actions, config_hash)
    SELECT 100000 + i, 0, 'LeaseExpired', 'timer', ? - i / 2, ? - i, '{}', '[]', 'c' FROM n`, [top("tickets"), top("jobs")]);
  // Finished proposals pile up too (#406), one of them for the live ticket.
  db.exec(`${many(3000)} INSERT INTO proposals (parent, park_seq, parent_approval, proposer, proposed_at, after_merge, title, body, state, reason, ticket)
    SELECT ? - i, 1, 1, 1, ?, 'retry', 't', 'b', CASE i % 2 WHEN 0 THEN 'dropped' ELSE 'retried' END, CASE i % 2 WHEN 0 THEN 'veto' END, CASE i % 2 WHEN 0 THEN NULL ELSE ? - i END FROM n`,
  [top("tickets"), -2 * DAY_MS, top("tickets") - 3000]);
  db.exec("INSERT INTO proposals (parent, park_seq, parent_approval, proposer, proposed_at, after_merge, title, body, state, reason) VALUES (?, 1, 1, 1, ?, 'retry', 't', 'b', 'dropped', 'veto')", [live, -2 * DAY_MS]);
  const t = run.ticket(live);
  const j = run.jobOf(live);
  const ofKind = (kind: string, payload: object, ticket_id: TicketId | null = null): Incoming =>
    ({ ts: run.ts, actor: "owner:leo", ticket_id, dedup: null, kind, payload }) as Incoming;
  const cases = [
    ofKind("TicketEdited", { ticket: old, version: 1, title: "x", body: "y" }, old),
    ofKind("PrObserved", reading(run.state, t)),
    ofKind("JobReported", { job: j.id, token: j.token, runner: 1 }),
    ofKind("FaultAcked", { fault: 1 }),
    ofKind("MainObserved", { main_sha: sha("m9"), ci: "pass" }),
    ofKind("FixProposed", { runner: 1, parent: old, park: 1, title: "x", body: "y", then: "retry" }),
    ofKind("FixStep", { proposal: 7 }),
  ];
  const partial = new Set(db.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND sql LIKE '% WHERE %'").map((r) => r.name as string));
  for (const e of cases) {
    const seen: [string, readonly SqlValue[]][] = [];
    const s = loadForEvent({ ...db, exec: (q, p = []) => (seen.push([q, p]), db.exec(q, p)) }, envOf(run.state), e);
    expect(Object.keys(s.tickets).length, e.kind).toBeLessThanOrEqual(15);
    expect(Object.keys(s.jobs).length, e.kind).toBeLessThanOrEqual(5);
    expect(Object.values(s.proposals).map((x) => x.parent), e.kind).toContain(live);
    expect(Object.keys(s.proposals).length, e.kind).toBeLessThanOrEqual(3);
    for (const [q, p] of seen) {
      for (const { detail } of db.exec(`EXPLAIN QUERY PLAN ${q}`, p)) {
        const scan = /^SCAN (\w+)(?: USING (?:COVERING )?INDEX (\w+))?/.exec(detail as string);
        if (scan === null || scan[1] === "runners" || scan[1] === "json_each" || scan[1] === "CONSTANT") continue;
        expect(partial.has(scan[2] ?? ""), `${e.kind}: ${detail as string} in ${q}`).toBe(true);
      }
    }
  }
  // #227: the active-tickets walk in loadForEvent uses `working` (skipping the 2,000 held/parked rows)
  // and fails this check if `working` is dropped.
  const activePlan = () =>
    db.exec("EXPLAIN QUERY PLAN SELECT id FROM tickets WHERE phase NOT IN ('idle', 'hold', 'parked', 'merged')")
      .map((r) => r.detail as string);
  expect(activePlan().some((d) => /USING (?:COVERING )?INDEX working\b/.test(d))).toBe(true);
  db.exec("DROP INDEX working");
  expect(activePlan().some((d) => /USING (?:COVERING )?INDEX working\b/.test(d))).toBe(false);
});

test("loadForEvent handles >100 bound ids via json_each and mismatched ticket_id vs payload.ticket (#227)", () => {
  const run = new StoreRun(initial(3));
  // Create 110 active tickets (each with a live build job) so `referenced` exceeds DO's 100-bind limit.
  const ids: number[] = [];
  for (let i = 0; i < 110; i++) {
    const id = run.create(`t${i}`);
    run.approve(id);
    ids.push(id);
  }
  const idleA = run.create("idleA");
  const idleB = run.create("idleB");
  // An event whose ticket_id differs from payload.ticket must load both tickets and match full load().
  const mismatched: Incoming = {
    ts: run.ts + 1, actor: "owner:leo", ticket_id: idleA, dedup: null,
    kind: "TicketEdited", payload: { ticket: idleB, version: 1, title: "newB", body: "body" },
  };
  const env = envOf(run.state);
  const full = load(run.db, env);
  const bounded = loadForEvent(run.db, env, mismatched);
  expect(Object.keys(bounded.tickets).length).toBe(112);
  expect(bounded.tickets[idleA]).toBeDefined();
  expect(bounded.tickets[idleB]).toBeDefined();
  expect(Object.keys(bounded.jobs).length).toBe(110);
  const e = { seq: run.seq + 1, ts: mismatched.ts, kind: mismatched.kind, actor: mismatched.actor, payload: mismatched.payload } as StepEvent;
  const rFull = step(full, e);
  const rBounded = step(bounded, e);
  same([rBounded.rejected, rBounded.actions, rBounded.effects, rBounded.rows], [rFull.rejected, rFull.actions, rFull.effects, rFull.rows]);
});

// Small statements (#217): the next ids are one statement, and the event's config_hash is the factory
// row the transition loaded. An owner's event cost 15 statements before.
test("an owner's event costs at most nine statements", () => {
  const run = new StoreRun();
  const t = run.create();
  let n = 0;
  const counted: Sql = { ...run.db, exec: (q, p) => (n++, run.db.exec(q, p)) };
  apply(counted, envOf(run.state), { ts: run.ts + 1, actor: "owner:leo", ticket_id: null, dedup: null, kind: "TicketEdited", payload: { ticket: t, version: 1, title: "x", body: "y" } });
  expect(n).toBeLessThanOrEqual(9);
});
