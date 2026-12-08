// A step that is wrong. The transition is rolled back, the event is recorded
// as rejected, and InvariantViolated halts the factory.
import { describe, expect, test, vi } from "vitest";
import type { StepResult } from "../core/step.ts";
import { Run, sha } from "../core/test/fixture.ts";
import type { TicketRow } from "../core/types.ts";
import type { Sql } from "./sql.ts";
import { apply, load, rebuild, type Incoming } from "./store.ts";
import { backed, dump, envOf, seeded } from "./test/harness.ts";

type Mode = "grant-twice" | "constraint" | "throw" | "bad-column" | "every-event" | "constraint-then-throw";
// `from`: the first seq the "every-event" and "constraint-then-throw" modes break.
const broken = vi.hoisted(() => ({ mode: null as Mode | null, from: 0 }));

// The same changes to the returned state and to the changed rows.
function change(r: StepResult, t: TicketRow): StepResult {
  return {
    ...r,
    state: { ...r.state, tickets: { ...r.state.tickets, [t.id]: t } },
    rows: { ...r.rows, tickets: [...r.rows.tickets.filter((x) => x.id !== t.id), t] },
  };
}

vi.mock("../core/step.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../core/step.ts")>();
  return {
    ...real,
    step(...args: Parameters<typeof real.step>): StepResult {
      if (broken.mode === "throw") {
        broken.mode = null; // once: a halt after it would go through
        throw new Error("step is broken");
      }
      const late = args[1].seq >= broken.from;
      if (broken.mode === "constraint-then-throw" && late && args[1].kind === "InvariantViolated") throw new Error("step is broken");
      const r = real.step(...args);
      if (broken.mode === "grant-twice" && r.actions.includes("SlotGrant")) {
        // Every queued ticket is granted the slot, not only the first in line.
        const queued = Object.values(r.state.tickets).filter((t) => t.phase === "queued");
        return queued.reduce((acc, t) => change(acc, { ...t, phase: "merge", slot: true, slot_seq: args[1].seq, queued_seq: null }), r);
      }
      if ((broken.mode === "constraint" || (broken.mode === "constraint-then-throw" && late)) && r.rows.tickets.length > 0) {
        const t = r.rows.tickets[0]!;
        return change(r, { ...t, pr_number: 7 }); // a PR number with no PR
      }
      if (broken.mode === "bad-column" && r.rows.tickets.length > 0) {
        return change(r, { ...r.rows.tickets[0]!, bogus: 1 } as TicketRow); // a column the table does not have
      }
      if (broken.mode === "every-event" && late && r.rejected === null) {
        return change(r, { ...r.state.tickets[1]!, pr_number: 7 }); // InvariantViolated included
      }
      return r;
    },
  };
});

const StoreRun = backed(Run);

// Three tickets reviewed: A holds the slot and its merge call is out; B and C queue behind it.
function threeInLine() {
  const run = new StoreRun();
  const [a, b, c] = ["A", "B", "C"].map((n) => run.create(n)) as [number, number, number];
  for (const t of [a, b, c]) {
    run.toReview(t);
    run.lease(t);
    run.review(t, "approve");
  }
  run.send("PrObserved", run.read(a));
  expect([a, b, c].map((t) => run.ticket(t).phase)).toEqual(["merging", "queued", "queued"]);
  return { run, a, b, c };
}

const event = (run: Run, e: Omit<Incoming, "ts" | "actor" | "dedup" | "ticket_id">, dedup: string | null = null): Incoming =>
  ({ ts: run.ts + 1000, actor: "github", ticket_id: null, dedup, ...e }) as Incoming;

// The last two events.
const events = (db: Sql) =>
  db.exec("SELECT seq, kind, actor, ticket_id, payload, actions, rejected FROM events ORDER BY seq DESC LIMIT 2").reverse()
    .map((r) => ({ ...r, payload: JSON.parse(r.payload as string), actions: JSON.parse(r.actions as string) }) as Record<string, unknown>);

describe("a step that grants the slot twice", () => {
  test("is rolled back, recorded as rejected, and halts the factory with reason invariant", () => {
    const { run, a, b } = threeInLine();
    const unchanged = dump(run.db, ["tickets", "jobs", "runners", "effects", "faults"]);
    const seq = run.seq + 1;
    const merged = event(run, { kind: "MergeAnswered", payload: { ticket: a, outcome: "merged", merge_sha: sha("m1"), observation: null } }, "answer-1");

    broken.mode = "grant-twice";
    try {
      expect(apply(run.db, envOf(run.state), merged)).toEqual({ seq, actions: [], rejected: "invariant" });
      expect(dump(run.db, ["tickets", "jobs", "runners", "effects", "faults"])).toBe(unchanged);
      expect(load(run.db, envOf(run.state)).factory).toMatchObject({ halted: true, halt_reason: "invariant", halt_seq: seq + 1 });
      expect(events(run.db)).toEqual([
        { seq, kind: "MergeAnswered", actor: "github", ticket_id: null, payload: merged.payload, actions: [], rejected: "invariant" },
        { seq: seq + 1, kind: "InvariantViolated", actor: "server", ticket_id: b, payload: { invariant: "SlotShape", ticket: b, event: seq }, actions: ["Halt"], rejected: null },
      ]);
      // Sent again, it is answered from the record and writes nothing.
      const after = dump(run.db);
      expect(apply(run.db, envOf(run.state), merged)).toEqual({ seq, actions: [], rejected: "invariant" });
      expect(dump(run.db)).toBe(after);
      // Replayed with the same step, the log gives the same tables.
      const into = seeded(run.start);
      rebuild(run.db, into, envOf(run.start));
      expect(dump(into)).toBe(dump(run.db));
    } finally {
      broken.mode = null;
    }
  });
});

describe("an invariant broken while the factory is already halted", () => {
  test.each([
    ["owner", (run: Run) => run.send("Halted", { reason: "owner", note: null })],
    ["baseline", (run: Run) => run.send("MainObserved", { main_sha: sha("m9"), ci: "fail" })],
  ] as const)("changes the halt reason from %s to invariant", (reason, halt) => {
    const run = new StoreRun();
    const t = run.create();
    halt(run);
    const halted = load(run.db, envOf(run.state)).factory;
    expect(halted).toMatchObject({ halted: true, halt_reason: reason });
    broken.mode = "constraint";
    try {
      const approve = event(run, { kind: "Approved", payload: { ticket: t, spec_hash: run.ticket(t).spec_hash } });
      expect(apply(run.db, envOf(run.state), { ...approve, actor: "owner:leo" }).rejected).toBe("invariant");
    } finally {
      broken.mode = null;
    }
    expect(load(run.db, envOf(run.state)).factory).toEqual({ ...halted, halt_reason: "invariant" });
    expect(events(run.db)[1]).toMatchObject({ kind: "InvariantViolated", actions: [], rejected: null });
  });
});

describe("a step that writes a row a CHECK refuses", () => {
  test("is rolled back and halts the factory, naming the ticket", () => {
    const run = new StoreRun();
    const t = run.create();
    const unchanged = dump(run.db, ["tickets", "jobs", "effects"]);
    const seq = run.seq + 1;
    broken.mode = "constraint";
    try {
      const approve = event(run, { kind: "Approved", payload: { ticket: t, spec_hash: run.ticket(t).spec_hash } });
      expect(apply(run.db, envOf(run.state), { ...approve, actor: "owner:leo" })).toEqual({ seq, actions: [], rejected: "invariant" });
    } finally {
      broken.mode = null;
    }
    expect(dump(run.db, ["tickets", "jobs", "effects"])).toBe(unchanged);
    expect(load(run.db, envOf(run.state)).factory).toMatchObject({ halted: true, halt_reason: "invariant" });
    expect(events(run.db)[1]).toMatchObject({ kind: "InvariantViolated", payload: { invariant: "constraint", ticket: t, event: seq } });
  });
});

test("a step that throws is not swallowed, and writes nothing", () => {
  const run = new StoreRun();
  const t = run.create();
  const before = dump(run.db);
  broken.mode = "throw";
  try {
    expect(() => apply(run.db, envOf(run.state), event(run, { kind: "Stopped", payload: { ticket: t } }))).toThrow("step is broken");
  } finally {
    broken.mode = null;
  }
  expect(dump(run.db)).toBe(before);
});

describe("a step broken for InvariantViolated too", () => {
  test.each([["running", false], ["halted by the owner", true]] as const)("still records the event and halts the factory, %s", (_, ownerHalt) => {
    const run = new StoreRun();
    const t = run.create();
    if (ownerHalt) run.send("Halted", { reason: "owner", note: null });
    const haltSeq = ownerHalt ? run.seq : null;
    const unchanged = dump(run.db, ["tickets", "jobs", "effects"]);
    const seq = run.seq + 1;
    const approve: Incoming = { ...event(run, { kind: "Approved", payload: { ticket: t, spec_hash: run.ticket(t).spec_hash } }), actor: "owner:leo" };
    broken.mode = "every-event";
    broken.from = seq;
    try {
      expect(apply(run.db, envOf(run.state), approve)).toEqual({ seq, actions: [], rejected: "invariant" });
      expect(dump(run.db, ["tickets", "jobs", "effects"])).toBe(unchanged);
      expect(load(run.db, envOf(run.state)).factory).toMatchObject({ halted: true, halt_reason: "invariant", halt_seq: haltSeq ?? seq + 1 });
      expect(events(run.db)).toEqual([
        { seq, kind: "Approved", actor: "owner:leo", ticket_id: null, payload: approve.payload, actions: [], rejected: "invariant" },
        { seq: seq + 1, kind: "InvariantViolated", actor: "server", ticket_id: t, payload: { invariant: "constraint", ticket: t, event: seq }, actions: [], rejected: "invariant" },
      ]);
      const into = seeded(run.start);
      rebuild(run.db, into, envOf(run.start));
      expect(dump(into)).toBe(dump(run.db));
    } finally {
      broken.mode = null;
    }
  });
});

test("a write that fails for another reason is not swallowed, and writes nothing", () => {
  const run = new StoreRun();
  const t = run.create();
  const before = dump(run.db);
  broken.mode = "bad-column";
  try {
    const approve = event(run, { kind: "Approved", payload: { ticket: t, spec_hash: run.ticket(t).spec_hash } });
    expect(() => apply(run.db, envOf(run.state), { ...approve, actor: "owner:leo" })).toThrow(/bogus/);
  } finally {
    broken.mode = null;
  }
  expect(dump(run.db)).toBe(before);
});

test("rebuild does not swallow an error from step", () => {
  const run = new StoreRun();
  run.create();
  broken.mode = "throw";
  try {
    expect(() => rebuild(run.db, seeded(run.start), envOf(run.start))).toThrow("step is broken");
  } finally {
    broken.mode = null;
  }
});

test("a step that throws on InvariantViolated still halts the factory, and the log rebuilds", () => {
  const run = new StoreRun();
  const t = run.create();
  const seq = run.seq + 1;
  broken.mode = "constraint-then-throw";
  broken.from = seq;
  try {
    const approve = event(run, { kind: "Approved", payload: { ticket: t, spec_hash: run.ticket(t).spec_hash } });
    expect(apply(run.db, envOf(run.state), { ...approve, actor: "owner:leo" })).toEqual({ seq, actions: [], rejected: "invariant" });
    expect(load(run.db, envOf(run.state)).factory).toMatchObject({ halted: true, halt_reason: "invariant", halt_seq: seq + 1 });
    expect(events(run.db).map((e) => [e.kind, e.rejected])).toEqual([["Approved", "invariant"], ["InvariantViolated", "invariant"]]);
    const into = seeded(run.start);
    rebuild(run.db, into, envOf(run.start));
    expect(dump(into)).toBe(dump(run.db));
  } finally {
    broken.mode = null;
  }
});
