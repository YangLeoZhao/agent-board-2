// The types must not drift from the schema. This reads server/schema.sql and
// checks every boolean CHECK (x IN (...)) and enum trigger list against its
// enum array, and every column's name and nullability against the row types.

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { CAP, CAPS } from "./door.ts";
import { SEATS } from "./ticket.ts";
import * as T from "./types.ts";

const schemaSql = (): string => readFileSync(new URL("../server/schema.sql", import.meta.url), "utf8");

interface Table {
  columns: Map<string, { nullable: boolean }>;
  checks: Map<string, (string | number)[]>;
  insertTriggers: Map<string, { values: string[]; nullableGuard: boolean }>;
  updateTriggers: Map<string, { values: string[]; nullableGuard: boolean }>;
}

const parseList = (raw: string): (string | number)[] =>
  raw.split(",").map((v) => v.trim()).map((v) => (/^'.*'$/.test(v) ? v.slice(1, -1) : Number(v)));

function parseSchema(sql: string): Map<string, Table> {
  const tables = new Map<string, Table>();
  for (const m of sql.matchAll(/CREATE TABLE (\w+) \(\n([\s\S]*?)\n\);/g)) {
    const [, name, body] = m as unknown as [string, string, string];
    const table: Table = {
      columns: new Map(),
      checks: new Map(),
      insertTriggers: new Map(),
      updateTriggers: new Map(),
    };
    for (const line of body.split("\n")) {
      const col = /^ {2}([a-z_]+)\s+(INTEGER|TEXT)\b(.*)$/.exec(line);
      if (col) table.columns.set(col[1]!, { nullable: !/NOT NULL|PRIMARY KEY/.test(col[3]!) });
    }
    for (const c of body.matchAll(/CHECK \((\w+) IN\s*\(([^)]*)\)\)/g)) {
      const values = parseList(c[2]!);
      if (table.checks.has(c[1]!)) throw new Error(`${name}.${c[1]} has two IN checks`);
      table.checks.set(c[1]!, values);
    }
    tables.set(name, table);
  }
  const triggerRe =
    /CREATE TRIGGER (\w+) BEFORE (INSERT|UPDATE OF (\w+)) ON (\w+)\s+WHEN (NEW\.(\w+) IS NOT NULL AND )?NEW\.(\w+) NOT IN \(([^)]*)\)\s+BEGIN SELECT RAISE\(ABORT, 'invalid (\w+)\.(\w+)'\); END;/g;
  for (const m of sql.matchAll(triggerRe)) {
    const [, trigName, event, updateCol, tableName, nullGuard, nullCol, col, list, errTable, errCol] = m as unknown as [
      string, string, string, string | undefined, string, string | undefined, string | undefined, string, string, string, string,
    ];
    const table = tables.get(tableName);
    if (!table) throw new Error(`Trigger ${trigName} references unknown table ${tableName}`);
    const isUpdate = event.startsWith("UPDATE");
    const expectedName = `${tableName}_${col}_${isUpdate ? "update" : "insert"}`;
    if (trigName !== expectedName) throw new Error(`Trigger ${trigName} should be named ${expectedName}`);
    if (isUpdate && updateCol !== col) throw new Error(`Trigger ${trigName} updates ${updateCol} but checks ${col}`);
    if (nullGuard && nullCol !== col) throw new Error(`Trigger ${trigName} null-guards ${nullCol} but checks ${col}`);
    if (errTable !== tableName || errCol !== col) throw new Error(`Trigger ${trigName} raises for ${errTable}.${errCol}`);
    const values = parseList(list).map(String);
    const target = isUpdate ? table.updateTriggers : table.insertTriggers;
    if (target.has(col)) throw new Error(`${tableName}.${col} has duplicate ${isUpdate ? "update" : "insert"} trigger`);
    target.set(col, { values, nullableGuard: nullGuard !== undefined });
  }
  return tables;
}

const tables = parseSchema(schemaSql());

// Each CHECK list in the schema, and the enum it must equal. A 0/1 list is a boolean column.
const BOOL = [0, 1];
const enums: Record<string, readonly (string | number)[]> = {
  "factory.halted": BOOL,
  "factory.halt_reason": T.HALT_REASONS,
  "factory.baseline": T.BASELINES,
  "factory.door": T.DOORS,
  "tickets.phase": T.PHASES,
  "tickets.park_reason": T.TICKET_PARK_REASONS,
  "tickets.slot": BOOL,
  "tickets.pr": T.PR_STATES,
  "tickets.ci": T.CI_STATES,
  "jobs.kind": T.JOB_KINDS,
  "jobs.seat": SEATS,
  "jobs.cause": T.JOB_CAUSES,
  "jobs.state": T.JOB_STATES,
  "jobs.park_reason": T.JOB_PARK_REASONS,
  "jobs.outcome": T.JOB_OUTCOMES,
  "effects.kind": T.EFFECT_KINDS,
  "effects.state": T.EFFECT_STATES,
  "events.kind": T.EVENT_KINDS,
  "events.rejected": T.EVENT_REJECTIONS,
  "faults.class": T.FAULT_CLASSES,
  "proposals.after_merge": T.THENS,
  "proposals.state": T.PROPOSAL_STATES,
  "proposals.reason": T.PROPOSAL_REASONS,
};

// Exactly the keys of R, and exactly its nullable keys: checked by tsc.
type NullableKeys<R> = { [K in keyof R]-?: null extends R[K] ? K : never }[keyof R];
type Exactly<All, A extends readonly unknown[]> = [All] extends [A[number]] ? A : { missing: Exclude<All, A[number]> };
function columns<R>() {
  return <const C extends readonly (keyof R & string)[], const N extends readonly NullableKeys<R>[]>(
    all: C & Exactly<keyof R, C>,
    nullable: N & Exactly<NullableKeys<R>, N>,
  ) => ({ all: [...all] as string[], nullable: [...nullable] as string[] });
}

// EventRow and EffectRow are unions over `kind`; their shared columns are checked on one member.
type Distribute<R> = R extends unknown ? { [K in keyof R]: R[K] } : never;
type OneOf<R> = Pick<Distribute<R>, keyof Distribute<R>>;

const rowTypes = {
  factory: columns<T.FactoryRow>()(
    ["id", "halted", "halt_reason", "halt_seq", "main_sha", "main_seen_at", "baseline_sha", "baseline",
      "next_token", "config_hash", "tick_at", "door", "door_streak", "main_red", "seats", "proposals_a_day"],
    ["halt_reason", "halt_seq", "main_sha", "main_seen_at", "baseline_sha"],
  ),
  tickets: columns<T.TicketRow>()(
    ["id", "title", "body", "spec_hash", "version", "created_seq", "archived",
      "phase", "phase_seq", "park_reason", "job_id", "job_fresh", "slot", "slot_seq", "queued_seq", "effect_id",
      "approved", "approved_hash", "approval_no", "approved_by", "approved_seq",
      "max_work", "max_env", "work_used", "env_used",
      "pr", "pr_number", "pr_gen", "branch", "head_sha", "up_to_date", "diff_fp", "owner_lane", "owner_ok",
      "owner_reviews", "observed_at", "observed_seq", "observe_due",
      "ci", "ci_retried", "ci_red", "ci_since", "ci_seen", "rev_at",
      "pinned", "merge_sha", "merge_rec", "lane", "hard", "rev_open", "rev_fresh", "rev_yes", "built_by", "after", "merged_over", "expects"],
    ["park_reason", "job_id", "slot_seq", "queued_seq", "effect_id", "approved_hash", "approved_by", "approved_seq",
      "pr_number", "branch", "head_sha", "diff_fp", "owner_reviews", "observed_at", "observed_seq", "observe_due",
      "ci_since", "ci_seen", "merge_sha", "merge_rec", "built_by", "merged_over"],
  ),
  jobs: columns<T.JobRow>()(
    ["id", "ticket_id", "kind", "approval_no", "cause", "inputs", "state", "park_reason", "gen", "max_gen",
      "token", "runner_id", "leased_at", "expires_at", "head_at_lease", "result", "outcome", "usage",
      "created_seq", "settled_seq", "listed_head", "outside", "seat"],
    ["park_reason", "token", "runner_id", "leased_at", "expires_at", "head_at_lease", "result", "outcome",
      "usage", "settled_seq", "listed_head", "seat"],
  ),
  runners: columns<T.RunnerRow>()(
    ["id", "name", "token_hash", "enabled", "last_seen_at", "limited", "limited_since", "version", "can", "asked_at", "paused_since"],
    ["last_seen_at", "limited_since", "version", "asked_at", "paused_since"],
  ),
  events: columns<OneOf<T.EventRow>>()(
    ["seq", "ts", "kind", "actor", "ticket_id", "job_id", "dedup", "payload", "actions", "rejected",
      "ticket_after", "config_hash"],
    ["ticket_id", "job_id", "dedup", "rejected", "ticket_after"],
  ),
  effects: columns<OneOf<T.EffectRow>>()(
    ["id", "kind", "ticket_id", "payload", "state", "attempts", "due", "error", "created_seq", "result_seq", "started_at", "fault_id"],
    ["ticket_id", "error", "result_seq", "started_at", "fault_id"],
  ),
  faults: columns<T.FaultRow>()(
    ["id", "class", "subject", "detail", "raised_seq", "acked_seq", "resolved_seq", "notified_at",
      "notify_count", "issue_number"],
    ["acked_seq", "resolved_seq", "notified_at", "issue_number"],
  ),
  proposals: columns<T.ProposalRow>()(
    ["id", "parent", "park_seq", "parent_approval", "proposer", "proposed_at", "after_merge", "title", "body", "answers",
      "state", "reason", "ticket"],
    ["reason", "ticket"],
  ),
};

describe("schema", () => {
  test("has the seven tables of design §2, proposals (#406) and schema_migrations", () => {
    expect([...tables.keys()].sort()).toEqual([...Object.keys(rowTypes), "schema_migrations"].sort());
  });

  test("every boolean CHECK and enum trigger has an enum, and every listed enum is enforced", () => {
    const checkKeys = [...tables].flatMap(([t, table]) => [...table.checks.keys()].map((c) => `${t}.${c}`));
    const insertKeys = [...tables].flatMap(([t, table]) => [...table.insertTriggers.keys()].map((c) => `${t}.${c}`));
    const updateKeys = [...tables].flatMap(([t, table]) => [...table.updateTriggers.keys()].map((c) => `${t}.${c}`));
    // Booleans stay as table CHECKs; all text enums live in triggers.
    expect(checkKeys.sort()).toEqual(["factory.halted", "tickets.slot"]);
    expect([...checkKeys, ...insertKeys].sort()).toEqual(Object.keys(enums).sort());
    // Every mutable table's enum trigger has a matching BEFORE UPDATE trigger; append-only events has INSERT only.
    expect(updateKeys.sort()).toEqual(insertKeys.filter((k) => !k.startsWith("events.")).sort());
  });

  test.each(Object.entries(enums))("%s equals its enum array", (key, values) => {
    const [t, c] = key.split(".") as [string, string];
    const table = tables.get(t)!;
    if (values === BOOL) {
      expect(table.checks.get(c)).toEqual([...values]);
      return;
    }
    const nullable = table.columns.get(c)!.nullable;
    const ins = table.insertTriggers.get(c);
    expect(ins).toEqual({ values: [...values], nullableGuard: nullable });
    if (t !== "events") {
      expect(table.updateTriggers.get(c)).toEqual({ values: [...values], nullableGuard: nullable });
    }
  });

  // The bounds are CAPS' (core/door.ts), and a column declared INTEGER keeps a fraction as it is: the CAST refuses one.
  test("factory.proposals_a_day starts at CAP and holds only a whole number of CAPS (T366)", () => {
    const line = schemaSql().split("\n").find((l) => /^ {2}proposals_a_day /.test(l));
    expect(CAPS).toEqual(Array.from({ length: CAPS.length }, (_, i) => CAPS[0]! + i));
    expect(line).toBe(`  proposals_a_day INTEGER NOT NULL DEFAULT ${CAP} CHECK (proposals_a_day BETWEEN ${CAPS[0]} AND ${CAPS.at(-1)} AND proposals_a_day = CAST(proposals_a_day AS INTEGER)),`);
  });

  test.each(Object.entries(rowTypes))("%s columns and nullability match the row type", (t, row) => {
    const table = tables.get(t)!;
    expect([...table.columns.keys()]).toEqual(row.all);
    const nullable = [...table.columns].filter(([, c]) => c.nullable).map(([n]) => n);
    expect(nullable).toEqual(row.all.filter((c) => row.nullable.includes(c)));
  });
});

// Every event and effect kind has a payload type, and every payload type a
// kind; every job cause has a context shape.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const kindChecks: [
  Same<T.EventKind, keyof T.EventPayloads>,
  Same<T.EffectKind, keyof T.EffectPayloads>,
  Same<T.JobCause, T.JobContext["cause"]>,
] = [true, true, true];

test("event and effect kinds match their payload maps, and job causes their contexts", () => {
  expect(kindChecks).toEqual([true, true, true]);
  expect(new Set(T.EVENT_KINDS).size).toBe(T.EVENT_KINDS.length);
});
