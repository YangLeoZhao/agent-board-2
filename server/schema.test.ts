// Every constraint in server/schema.sql refuses a row the spec forbids and
// accepts the nearest legal one. Each bad row breaks exactly the constraint it
// is filed under: SQLite names the first one that fails, and the test checks
// the name. A last test fails if the schema has a constraint with no case.
import { describe, expect, test } from "vitest";
import type { Sql, SqlValue } from "./sql.ts";
import { ConstraintError } from "./sql.ts";
import { init } from "./store.ts";
import { SCHEMA, memory } from "./test/harness.ts";

type Row = Record<string, SqlValue>;
type Table = "factory" | "tickets" | "jobs" | "runners" | "events" | "effects" | "faults" | "proposals";

// A new row for each table, legal on top of the base rows below.
const NEW: Record<Table, Row> = {
  factory: { id: 1, config_hash: "c" },
  tickets: { id: 3, title: "t", body: "b", spec_hash: "s", created_seq: 1, phase_seq: 1 },
  jobs: { id: 3, ticket_id: 1, kind: "build", approval_no: 1, cause: "approve", inputs: "{}", max_gen: 1, created_seq: 1, state: "succeeded", outcome: "pushed" },
  runners: { id: 3, name: "r3", token_hash: "h" },
  events: { ts: 0, kind: "TicketCreated", actor: "server", payload: "{}", config_hash: "c" },
  effects: { kind: "Notify", payload: "{}", due: 0, created_seq: 1 },
  faults: { class: "parked", subject: "T3", detail: "{}", raised_seq: 1 },
  proposals: { parent: 1, park_seq: 2, parent_approval: 1, proposer: 1, proposed_at: 0, after_merge: "retry", title: "t", body: "b", state: "dropped", reason: "veto" },
};

function insert(db: Sql, table: string, row: Row): void {
  const cols = Object.keys(row);
  db.exec(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, Object.values(row));
}

// Two runners, two idle tickets with a finished job each, an event, an effect and an open fault.
function base(): Sql {
  const db = memory();
  init(db, SCHEMA, { id: 1, halted: false, halt_reason: null, halt_seq: null, main_sha: null, main_seen_at: null, baseline_sha: null, baseline: "unknown", next_token: 1, config_hash: "c", tick_at: 0, door: "owner", door_streak: 0, seats: ["claude"], main_red: false, proposals_a_day: 3 });
  for (const id of [1, 2]) insert(db, "runners", { ...NEW.runners, id, name: `r${id}` });
  for (const id of [1, 2]) insert(db, "tickets", { ...NEW.tickets, id });
  for (const id of [1, 2]) insert(db, "jobs", { ...NEW.jobs, id, ticket_id: id });
  insert(db, "events", { ...NEW.events, dedup: "k" });
  insert(db, "effects", NEW.effects);
  insert(db, "faults", { ...NEW.faults, subject: "T1" });
  for (const p of [{ park_seq: 1 }, { parent: 2, park_seq: 1 }]) insert(db, "proposals", { ...NEW.proposals, ...p });
  return db;
}

const OK = { approved: 1, approved_hash: "s" }; // a current approval
const LIVE = { outcome: null }; // a job not yet settled

interface Case {
  readonly table: Table;
  readonly constraint: string; // as the schema writes it
  readonly error: string; // what SQLite says
  readonly bad: Row;
  readonly good: Row;
  readonly setup?: string;
}

const check = (table: Table, constraint: string, bad: Row, good: Row, setup?: string): Case =>
  ({ table, constraint: `${table}: ${constraint}`, error: `CHECK constraint failed: ${constraint}`, bad, good, ...(setup === undefined ? {} : { setup }) });
const unique = (table: Table, constraint: string, error: string, setup: string | undefined, bad: Row, good: Row): Case =>
  ({ table, constraint, error: `UNIQUE constraint failed: ${error}`, bad, good, ...(setup === undefined ? {} : { setup }) });
const fk = (table: Table, column: string, bad: Row, good: Row): Case =>
  ({ table, constraint: `${table}.${column} REFERENCES`, error: "FOREIGN KEY constraint failed", bad, good });

const CASES: readonly Case[] = [
  check("factory", "id = 1", { id: 2 }, {}, "DELETE FROM factory"),
  check("factory", "halted IN (0, 1)", { halted: 2 }, { halted: 1, halt_reason: "owner" }, "DELETE FROM factory"),
  check("factory", "(halted = 1) = (halt_reason IS NOT NULL)", { halted: 1 }, { halted: 1, halt_reason: "owner" }, "DELETE FROM factory"),
  check("factory", "(halted = 1) = (halt_reason IS NOT NULL)", { halt_reason: "owner" }, {}, "DELETE FROM factory"),
  check("factory", "proposals_a_day BETWEEN 1 AND 12 AND proposals_a_day = CAST(proposals_a_day AS INTEGER)", { proposals_a_day: 0 }, { proposals_a_day: 1 }, "DELETE FROM factory"),
  check("factory", "proposals_a_day BETWEEN 1 AND 12 AND proposals_a_day = CAST(proposals_a_day AS INTEGER)", { proposals_a_day: 13 }, { proposals_a_day: 12 }, "DELETE FROM factory"),
  check("factory", "proposals_a_day BETWEEN 1 AND 12 AND proposals_a_day = CAST(proposals_a_day AS INTEGER)", { proposals_a_day: 2.5 }, { proposals_a_day: 2 }, "DELETE FROM factory"),
  check("factory", "proposals_a_day BETWEEN 1 AND 12 AND proposals_a_day = CAST(proposals_a_day AS INTEGER)", { proposals_a_day: 2.0001 }, { proposals_a_day: 2.0 }, "DELETE FROM factory"),

  check("tickets", "slot IN (0, 1)", { phase: "ci", slot: 2, ...OK }, { phase: "ci", slot: 1, slot_seq: 1, ...OK }),
  check("tickets", "slot = 0 OR phase IN ('merge', 'ci', 'merging')", { phase: "queued", slot: 1, slot_seq: 1, ...OK }, { phase: "ci", slot: 1, slot_seq: 1, ...OK }),
  check("tickets", "phase NOT IN ('merge', 'merging') OR slot = 1", { phase: "merging", ...OK }, { phase: "merging", slot: 1, slot_seq: 1, ...OK }),
  check("tickets", "(slot = 1) = (slot_seq IS NOT NULL)", { slot_seq: 5 }, { slot_seq: null }),
  check("tickets", "(slot = 1) = (slot_seq IS NOT NULL)", { phase: "ci", slot: 1, ...OK }, { phase: "ci", slot: 1, slot_seq: 5, ...OK }),
  check("tickets", "(phase IN ('build', 'review')) = (job_id IS NOT NULL)", { phase: "review", ...OK }, { phase: "review", job_id: 1, ...OK }),
  check("tickets", "(phase IN ('build', 'review')) = (job_id IS NOT NULL)", { job_id: 1 }, {}),
  check("tickets", "phase NOT IN ('build', 'ci', 'review', 'owner', 'queued', 'merge', 'merging') OR (approved = 1 AND approved_hash IS spec_hash)", { phase: "owner", approved: 1, approved_hash: "other" }, { phase: "owner", ...OK }),
  check("tickets", "phase NOT IN ('build', 'ci', 'review', 'owner', 'queued', 'merge', 'merging') OR (approved = 1 AND approved_hash IS spec_hash)", { phase: "queued", approved: 0, approved_hash: "s" }, { phase: "hold", approved_hash: "s" }),
  check("tickets", "phase NOT IN ('build', 'ci', 'review', 'owner', 'queued', 'merge', 'merging') OR (approved = 1 AND approved_hash IS spec_hash)", { phase: "ci", approved: 1, approved_hash: null }, { phase: "ci", ...OK }),
  check("tickets", "(phase = 'merged') = (merge_rec IS NOT NULL)", { phase: "merged" }, { phase: "merged", merge_rec: "{}" }),
  check("tickets", "(phase = 'merged') = (merge_rec IS NOT NULL)", { merge_rec: "{}" }, {}),
  check("tickets", "work_used BETWEEN 0 AND max_work", { work_used: 2, max_work: 1 }, { work_used: 1, max_work: 1 }),
  check("tickets", "work_used BETWEEN 0 AND max_work", { work_used: -1 }, { work_used: 0 }),
  check("tickets", "env_used BETWEEN 0 AND max_env", { env_used: 4, max_env: 3 }, { env_used: 3, max_env: 3 }),
  check("tickets", "env_used BETWEEN 0 AND max_env", { env_used: -1 }, { env_used: 0 }),
  check("tickets", "(phase = 'parked') = (park_reason IS NOT NULL)", { phase: "parked" }, { phase: "parked", park_reason: "budget-env" }),
  check("tickets", "(phase = 'parked') = (park_reason IS NOT NULL)", { park_reason: "budget-env" }, {}),
  check("tickets", "(pr = 'none') = (pr_number IS NULL)", { pr_number: 9 }, { pr: "open", pr_number: 9 }),
  check("tickets", "(pr = 'none') = (pr_number IS NULL)", { pr: "open" }, { pr: "open", pr_number: 9 }),
  check("tickets", "(phase = 'queued') = (queued_seq IS NOT NULL)", { phase: "queued", ...OK }, { phase: "queued", queued_seq: 4, ...OK }),
  check("tickets", "(phase = 'queued') = (queued_seq IS NOT NULL)", { queued_seq: 4 }, {}),
  unique("tickets", "one_slot", "tickets.slot", "UPDATE tickets SET phase = 'merge', slot = 1, slot_seq = 1, approved = 1, approved_hash = 's' WHERE id = 1",
    { phase: "ci", slot: 1, slot_seq: 2, ...OK }, { phase: "ci", ...OK }),
  unique("tickets", "pr_of", "tickets.pr_number", "UPDATE tickets SET pr = 'open', pr_number = 9 WHERE id = 1", { pr: "open", pr_number: 9 }, { pr: "closed", pr_number: 9 }),
  fk("tickets", "job_id", { phase: "build", job_id: 99, ...OK }, { phase: "build", job_id: 1, ...OK }),
  fk("tickets", "effect_id", { effect_id: 99 }, { effect_id: 1 }),

  check("jobs", "max_gen >= 1", { max_gen: 0 }, { max_gen: 2 }),
  check("jobs", "(state = 'leased') = (token IS NOT NULL)", { state: "leased", ...LIVE }, { state: "leased", token: 1, runner_id: 1, ...LIVE }),
  check("jobs", "(state = 'leased') = (token IS NOT NULL)", { token: 1, runner_id: 1 }, {}),
  check("jobs", "(token IS NOT NULL) = (runner_id IS NOT NULL)", { state: "leased", token: 1, ...LIVE }, { state: "leased", token: 1, runner_id: 1, ...LIVE }),
  check("jobs", "(token IS NOT NULL) = (runner_id IS NOT NULL)", { runner_id: 1 }, {}),
  check("jobs", "gen <= max_gen", { gen: 2, max_gen: 1 }, { gen: 1, max_gen: 1 }),
  check("jobs", "(state = 'succeeded') = (outcome IS NOT NULL)", { ...LIVE }, {}),
  check("jobs", "(state = 'succeeded') = (outcome IS NOT NULL)", { state: "queued", ticket_id: 2 }, { state: "queued", ticket_id: 2, ...LIVE }),
  check("jobs", "(state = 'parked') = (park_reason IS NOT NULL)", { park_reason: "cancelled" }, { state: "parked", park_reason: "cancelled", ...LIVE }),
  check("jobs", "(state = 'parked') = (park_reason IS NOT NULL)", { state: "parked", ...LIVE }, { state: "parked", park_reason: "cancelled", ...LIVE }),
  unique("jobs", "live_job", "index 'live_job'", "UPDATE jobs SET kind = 'review', seat = 'claude', state = 'queued', outcome = NULL WHERE id = 1",
    { kind: "review", seat: "claude", state: "queued", ...LIVE }, { kind: "review", seat: "instinct", state: "queued", ...LIVE }),
  unique("jobs", "runner_job", "jobs.runner_id", "UPDATE jobs SET state = 'leased', outcome = NULL, token = 1, runner_id = 1 WHERE id = 1",
    { state: "leased", ticket_id: 2, token: 2, runner_id: 1, ...LIVE }, { state: "leased", ticket_id: 2, token: 2, runner_id: 2, ...LIVE }),
  fk("jobs", "ticket_id", { ticket_id: 99 }, { ticket_id: 2 }),
  fk("jobs", "runner_id", { state: "leased", token: 1, runner_id: 99, ...LIVE }, { state: "leased", token: 1, runner_id: 2, ...LIVE }),

  unique("runners", "runners.name UNIQUE", "runners.name", undefined, { name: "r1" }, { name: "r9" }),

  unique("events", "events.dedup UNIQUE", "events.dedup", undefined, { dedup: "k" }, { dedup: "k2" }),

  check("proposals", "(ticket IS NULL) = (state IN ('open', 'dropped'))", { state: "approved", reason: null }, { state: "approved", reason: null, ticket: 1 }),
  check("proposals", "(ticket IS NULL) = (state IN ('open', 'dropped'))", { ticket: 1 }, {}),
  check("proposals", "(reason IS NOT NULL) = (state IN ('dropped', 'lapsed'))", { state: "open" }, { state: "open", reason: null }),
  check("proposals", "(reason IS NOT NULL) = (state IN ('dropped', 'lapsed'))", { reason: null }, {}),
  unique("proposals", "one_per_park", "proposals.parent, proposals.park_seq", undefined, { park_seq: 1 }, { park_seq: 2 }),
  unique("proposals", "live_fix", "proposals.parent", "UPDATE proposals SET state = 'open', reason = NULL WHERE id = 1", { state: "open", reason: null }, {}),
  unique("proposals", "fix_ticket", "proposals.ticket", "UPDATE proposals SET state = 'retried', reason = NULL, ticket = 1 WHERE id = 1",
    { state: "retried", reason: null, ticket: 1 }, { state: "retried", reason: null, ticket: 2 }),
  fk("proposals", "parent", { parent: 99 }, { parent: 2 }),
  fk("proposals", "proposer", { proposer: 99 }, { proposer: 2 }),
  fk("proposals", "ticket", { state: "retried", reason: null, ticket: 99 }, { state: "retried", reason: null, ticket: 1 }),

  unique("faults", "open_fault", "faults.class, faults.subject", undefined, { subject: "T1" }, { subject: "T1", resolved_seq: 2 }),
];

interface EnumCase {
  readonly table: Table;
  readonly column: string;
  readonly bad: Row;
  readonly good: Row;
  readonly setup?: string;
}

const ENUM_CASES: readonly EnumCase[] = [
  { table: "factory", column: "halt_reason", bad: { halted: 1, halt_reason: "bored" }, good: { halted: 1, halt_reason: "invariant" }, setup: "DELETE FROM factory" },
  { table: "factory", column: "baseline", bad: { baseline: "pink" }, good: { baseline: "red" }, setup: "DELETE FROM factory" },
  { table: "factory", column: "door", bad: { door: "ajar" }, good: { door: "breaker" }, setup: "DELETE FROM factory" },
  { table: "tickets", column: "phase", bad: { phase: "done" }, good: { phase: "hold" } },
  { table: "tickets", column: "park_reason", bad: { phase: "parked", park_reason: "tired" }, good: { phase: "parked", park_reason: "pr-closed" } },
  { table: "tickets", column: "pr", bad: { pr: "gone", pr_number: 9 }, good: { pr: "closed", pr_number: 9 } },
  { table: "tickets", column: "ci", bad: { ci: "weird" }, good: { ci: "error" } },
  { table: "jobs", column: "kind", bad: { kind: "deploy" }, good: { kind: "review" } },
  { table: "jobs", column: "seat", bad: { seat: "third" }, good: { seat: "claude" } },
  { table: "jobs", column: "cause", bad: { cause: "whim" }, good: { cause: "conflict" } },
  { table: "jobs", column: "state", bad: { state: "lost", ...LIVE }, good: { state: "queued", ticket_id: 2, ...LIVE } },
  { table: "jobs", column: "park_reason", bad: { state: "parked", park_reason: "bored", ...LIVE }, good: { state: "parked", park_reason: "budget-env", ...LIVE } },
  { table: "jobs", column: "outcome", bad: { outcome: "meh" }, good: { outcome: "changes" } },
  { table: "events", column: "kind", bad: { kind: "Nope" }, good: { kind: "InvariantViolated" } },
  { table: "events", column: "rejected", bad: { rejected: "tired" }, good: { rejected: "invariant" } },
  { table: "effects", column: "kind", bad: { kind: "Email" }, good: { kind: "PostStatus" } },
  { table: "effects", column: "state", bad: { state: "lost" }, good: { state: "dropped" } },
  { table: "faults", column: "class", bad: { class: "boredom" }, good: { class: "doctor" } },
  { table: "proposals", column: "after_merge", bad: { after_merge: "redo" }, good: { after_merge: "supersede" } },
  { table: "proposals", column: "state", bad: { state: "lost", ticket: 1, reason: null }, good: { state: "superseded", ticket: 1, reason: null } },
  { table: "proposals", column: "reason", bad: { reason: "whim" }, good: { reason: "timeout" } },
];

const squash = (s: string) => s.replace(/\s+/g, " ");

function refused(run: () => void): string {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(ConstraintError);
    return squash((err as Error).message);
  }
  throw new Error("accepted");
}

describe("each constraint refuses a forbidden row and accepts the nearest legal one", () => {
  test.each(CASES.map((c) => [c.constraint, c] as const))("%s", (_, c) => {
    const db = base();
    if (c.setup !== undefined) db.exec(c.setup);
    expect(refused(() => insert(db, c.table, { ...NEW[c.table], ...c.bad }))).toContain(squash(c.error));
    insert(db, c.table, { ...NEW[c.table], ...c.good });
  });
});

describe("each enum trigger refuses a forbidden value on INSERT and UPDATE and accepts the nearest legal one", () => {
  test.each(ENUM_CASES.map((c) => [`${c.table}.${c.column}`, c] as const))("%s", (_, c) => {
    const err = `invalid ${c.table}.${c.column}`;
    const db = base();
    if (c.setup !== undefined) db.exec(c.setup);
    expect(refused(() => insert(db, c.table, { ...NEW[c.table], ...c.bad }))).toContain(err);
    insert(db, c.table, { ...NEW[c.table], ...c.good });
    if (c.table !== "events") {
      // BEFORE UPDATE OF <column> refuses the forbidden value and accepts the legal one.
      const db2 = base();
      const targetId = c.table === "factory" || c.table === "effects" || c.table === "faults" ? 1 : 2;
      const badRow = c.bad;
      const badCols = Object.keys(badRow);
      expect(
        refused(() =>
          db2.exec(
            `UPDATE ${c.table} SET ${badCols.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`,
            [...Object.values(badRow), targetId],
          ),
        ),
      ).toContain(err);
      const goodRow = c.good;
      const goodCols = Object.keys(goodRow);
      db2.exec(
        `UPDATE ${c.table} SET ${goodCols.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`,
        [...Object.values(goodRow), targetId],
      );
    }
  });
});

test("jobs_side_by_side: a live build and any other live job of its ticket are refused, whichever comes second", () => {
  for (const [first, second] of [["build", "review"], ["review", "build"]] as const) {
    const db = base();
    const live = (kind: string) => ({ ...NEW.jobs, id: null, kind, seat: kind === "review" ? "instinct" : null, state: "queued", ...LIVE });
    insert(db, "jobs", live(first));
    expect(refused(() => insert(db, "jobs", live(second)))).toContain("two live jobs outside a review");
    insert(db, "jobs", { ...live(second), ticket_id: 2 });
  }
});

describe("the append-only triggers", () => {
  test.each(["events_no_update", "events_no_delete"])("%s refuses; a new event is accepted", (name) => {
    const db = base();
    const statement = name === "events_no_update" ? "UPDATE events SET actor = 'x' WHERE seq = 1" : "DELETE FROM events WHERE seq = 1";
    expect(refused(() => db.exec(statement))).toContain("events is append-only");
    insert(db, "events", NEW.events);
    expect(db.exec("SELECT COUNT(*) AS n FROM events")[0]!.n).toBe(2);
  });
});

describe("NOT NULL", () => {
  const db = base();
  const columns = Object.keys(NEW).flatMap((t) =>
    db.exec(`PRAGMA table_info(${t})`).filter((c) => c.notnull === 1).map((c) => [t as Table, c.name as string] as const));

  test.each(columns)("%s.%s refuses NULL", (table, column) => {
    const fresh = base();
    if (table === "factory") fresh.exec("DELETE FROM factory");
    expect(refused(() => insert(fresh, table, { ...NEW[table], [column]: null }))).toContain(`NOT NULL constraint failed: ${table}.${column}`);
    insert(fresh, table, NEW[table]);
  });
});

test("every constraint and trigger in the schema has a case", () => {
  const found = new Set<string>();
  for (const m of SCHEMA.matchAll(/CREATE TABLE (\w+) \(\n([\s\S]*?)\n\);/g)) {
    const [, table, body] = m as unknown as [string, string, string];
    for (let i = body.indexOf("CHECK ("); i >= 0; i = body.indexOf("CHECK (", i + 1)) {
      let depth = 0;
      let j = i + 6;
      for (; ; j++) {
        if (body[j] === "(") depth++;
        if (body[j] === ")" && --depth === 0) break;
      }
      found.add(`${table}: ${squash(body.slice(i + 7, j))}`);
    }
    for (const c of body.matchAll(/^ {2}(\w+) .*\bUNIQUE\b/gm)) found.add(`${table}.${c[1]} UNIQUE`);
    for (const c of body.matchAll(/^ {2}(\w+) .*\bREFERENCES\b/gm)) found.add(`${table}.${c[1]} REFERENCES`);
  }
  for (const m of SCHEMA.matchAll(/CREATE UNIQUE INDEX (\w+)/g)) found.add(m[1]!);
  expect(found.size).toBe(24 + 7 + 2 + 8);
  expect(new Set(CASES.map((c) => c.constraint))).toEqual(found);

  const expectedTriggers = [
    "events_no_update",
    "events_no_delete",
    "jobs_side_by_side",
    ...ENUM_CASES.flatMap((c) =>
      c.table === "events" ? [`${c.table}_${c.column}_insert`] : [`${c.table}_${c.column}_insert`, `${c.table}_${c.column}_update`],
    ),
  ];
  expect([...SCHEMA.matchAll(/CREATE TRIGGER (\w+)/g)].map((m) => m[1]).sort()).toEqual(expectedTriggers.sort());
});
