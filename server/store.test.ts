// The store around step: what it writes beside the rows, the order it writes
// them in, repeated events, and each runtime invariant.
import { describe, expect, test } from "vitest";
import { step, type NewEffect, type State, type StepEvent } from "../core/step.ts";
import { events, prng } from "../core/test/events.ts";
import { Run, initial, sha } from "../core/test/fixture.ts";
import type { EffectKind, JobRow, TicketRow } from "../core/types.ts";
import { INVARIANTS, apply, init, load, loadForEvent, rebuild, type Incoming, type Transition } from "./store.ts";
import { SCHEMA, backed, dump, envOf, incoming, memory, seeded } from "./test/harness.ts";

const StoreRun = backed(Run);

test("init writes the schema and the factory row; load reads an empty factory", () => {
  const s = initial(0);
  const db = memory();
  init(db, SCHEMA, s.factory);
  expect(load(db, envOf(s))).toEqual({ ...s, next: { ticket: 1, job: 1, effect: 1, fault: 1, runner: 1 } });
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
    return { before: o.before ?? S, after, tickets, jobs, effects: o.effects ?? [] };
  }
  const breach = (name: string, t: Transition) => INVARIANTS.find(([n]) => n === name)![1](t);
  const rec = { tested: true, reviewed: true, owner: true, approved: true };
  const mergePr: NewEffect = { id: 9, ticket_id: a, kind: "MergePr", payload: { ticket: a, pr: 1, sha: sha("abc"), method: "squash" } };
  const merged = { ...A, phase: "merged" as const, slot: false, slot_seq: null, merge_rec: rec };

  test("are the list of design §13.4, and all hold on a legal transition", () => {
    expect(INVARIANTS.map(([n]) => n)).toEqual([
      "OneJob", "WorkNeedsApproval", "SlotShape", "FrontTested", "MergeRecorded", "MainGreen", "ReviewedMerge", "OwnerMerge",
      "ApprovedMerge", "NoHaltBreach", "LeaseShape", "OneLiveHolder", "MergedStays",
    ]);
    const legal = x([A, B], [JB]);
    for (const [, check] of INVARIANTS) expect(check(legal)).toBeNull();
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

test("loadForEvent omits archived tickets, settled unreferenced jobs, and resolved faults while keeping next accurate", () => {
  const run = new StoreRun();
  // Create a ticket, run a build job to completion (no-change -> parks or rebuilds), stop and archive it.
  const t1 = run.create();
  run.approve(t1);
  run.lease(t1);
  const j1 = run.jobOf(t1);
  run.send("JobReported", {
    job: j1.id, token: j1.token!, runner: 1, observation: null, diff: null,
    result: { pushed: null, pr_number: null, failed_step: null, note: "no change", usage: null, leak: false },
  });
  run.send("Stopped", { ticket: t1 }, t1);
  run.send("TicketArchived", { ticket: t1 }, t1);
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
  expect(working.jobs[j1.id]).toBeUndefined();
  expect(working.faults[faultId]).toBeUndefined();
  expect(working.next.ticket).toBe(t2 + 1);
  expect(working.next.job).toBeGreaterThan(j1.id);
  expect(working.next.fault).toBe(faultId + 1);
  run.rebuilt();
});

test("loadForEvent matches full load() for step and invariants on every random event", () => {
  let partialCount = 0;
  for (let seed = 1; seed <= 2; seed++) {
    const g = prng(seed);
    const start = initial(3);
    const db = seeded(start);
    const env = envOf(start);
    const effectKinds = new Map<number, EffectKind>();
    let n = 0;
    const fresh = () => String(seed * 1_000_000 + ++n);
    const run = new (class extends Run {
      override step(state: State, e: StepEvent) {
        const inc = incoming(e);
        const full = load(db, env);
        const bounded = loadForEvent(db, env, inc);
        if (
          Object.keys(bounded.tickets).length < Object.keys(full.tickets).length
          || Object.keys(bounded.jobs).length < Object.keys(full.jobs).length
          || Object.keys(bounded.faults).length < Object.keys(full.faults).length
        ) {
          partialCount++;
        }
        const rFull = step(full, e);
        const rBounded = step(bounded, e);
        expect(rBounded.actions).toEqual(rFull.actions);
        expect(rBounded.rejected).toEqual(rFull.rejected);
        expect(rBounded.effects).toEqual(rFull.effects);
        expect(rBounded.rows).toEqual(rFull.rows);
        const tFull: Transition = {
          before: full, after: rFull.state, tickets: rFull.rows.tickets, jobs: rFull.rows.jobs, effects: rFull.effects,
        };
        const tBounded: Transition = {
          before: bounded, after: rBounded.state, tickets: rBounded.rows.tickets, jobs: rBounded.rows.jobs, effects: rBounded.effects,
        };
        for (const [name, inv] of INVARIANTS) {
          expect(inv(tBounded), `seed ${seed} seq ${e.seq} ${name}`).toEqual(inv(tFull));
        }
        apply(db, env, inc);
        return super.step(state, e);
      }
    })(start);
    for (let i = 0; i < 500; i++) {
      for (const send of events(run, g, effectKinds, fresh)) send();
      for (const ef of run.last!.effects) effectKinds.set(ef.id, ef.kind);
    }
  }
  expect(partialCount).toBeGreaterThan(0);
}, 30_000);
