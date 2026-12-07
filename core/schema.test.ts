// The types must not drift from the schema. This reads the SQL of design §8
// (server/schema.sql once that file replaces it) and checks every
// CHECK (x IN (...)) list against its enum array, and every column's name and
// nullability against the row types.

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import * as T from "./types.ts";

const root = new URL("../", import.meta.url);

function schemaSql(): string {
  const file = new URL("server/schema.sql", root);
  if (existsSync(file)) return readFileSync(file, "utf8");
  const doc = readFileSync(new URL("research/v2-tech-design.md", root), "utf8");
  const section = doc.slice(doc.indexOf("\n## 8. Storage"), doc.indexOf("\n## 9. "));
  const sql = /```sql\n([\s\S]*?)```/.exec(section)?.[1];
  if (sql === undefined) throw new Error("no sql block in design §8");
  return sql;
}

interface Table {
  columns: Map<string, { nullable: boolean }>;
  checks: Map<string, (string | number)[]>;
}

function parseSchema(sql: string): Map<string, Table> {
  const tables = new Map<string, Table>();
  for (const m of sql.matchAll(/CREATE TABLE (\w+) \(\n([\s\S]*?)\n\);/g)) {
    const [, name, body] = m as unknown as [string, string, string];
    const table: Table = { columns: new Map(), checks: new Map() };
    for (const line of body.split("\n")) {
      const col = /^ {2}([a-z_]+)\s+(INTEGER|TEXT)\b(.*)$/.exec(line);
      if (col) table.columns.set(col[1]!, { nullable: !/NOT NULL|PRIMARY KEY/.test(col[3]!) });
    }
    for (const c of body.matchAll(/CHECK \((\w+) IN\s*\(([^)]*)\)\)/g)) {
      const values = c[2]!.split(",").map((v) => v.trim()).map((v) => (/^'.*'$/.test(v) ? v.slice(1, -1) : Number(v)));
      if (table.checks.has(c[1]!)) throw new Error(`${name}.${c[1]} has two IN checks`);
      table.checks.set(c[1]!, values);
    }
    tables.set(name, table);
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
  "tickets.phase": T.PHASES,
  "tickets.park_reason": T.TICKET_PARK_REASONS,
  "tickets.slot": BOOL,
  "tickets.pr": T.PR_STATES,
  "tickets.ci": T.CI_STATES,
  "jobs.kind": T.JOB_KINDS,
  "jobs.cause": T.JOB_CAUSES,
  "jobs.state": T.JOB_STATES,
  "jobs.park_reason": T.JOB_PARK_REASONS,
  "jobs.outcome": T.JOB_OUTCOMES,
  "effects.kind": T.EFFECT_KINDS,
  "effects.state": T.EFFECT_STATES,
  "events.kind": T.EVENT_KINDS,
  "events.rejected": T.EVENT_REJECTIONS,
  "faults.class": T.FAULT_CLASSES,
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
      "next_token", "config_hash", "tick_at"],
    ["halt_reason", "halt_seq", "main_sha", "main_seen_at", "baseline_sha"],
  ),
  tickets: columns<T.TicketRow>()(
    ["id", "title", "body", "spec_hash", "version", "created_seq", "archived",
      "phase", "phase_seq", "park_reason", "job_id", "job_fresh", "slot", "slot_seq", "queued_seq", "effect_id",
      "approved", "approved_hash", "approval_no", "approved_by", "approved_seq",
      "max_work", "max_env", "work_used", "env_used",
      "pr", "pr_number", "pr_gen", "branch", "head_sha", "up_to_date", "diff_fp", "owner_lane", "owner_ok",
      "owner_review_sha", "observed_at", "observed_seq", "observe_due",
      "ci", "ci_retried", "ci_since", "ci_seen", "rev_ok", "rev_at", "rev_fp", "rev_job_id",
      "pinned", "pinned_sha", "merge_sha", "merge_rec"],
    ["park_reason", "job_id", "slot_seq", "queued_seq", "effect_id", "approved_hash", "approved_by", "approved_seq",
      "pr_number", "branch", "head_sha", "diff_fp", "owner_review_sha", "observed_at", "observed_seq", "observe_due",
      "ci_since", "ci_seen", "rev_fp", "rev_job_id", "pinned_sha", "merge_sha", "merge_rec"],
  ),
  jobs: columns<T.JobRow>()(
    ["id", "ticket_id", "kind", "approval_no", "cause", "inputs", "state", "park_reason", "gen", "max_gen",
      "token", "runner_id", "leased_at", "expires_at", "head_at_lease", "result", "outcome", "usage",
      "created_seq", "settled_seq"],
    ["park_reason", "token", "runner_id", "leased_at", "expires_at", "head_at_lease", "result", "outcome",
      "usage", "settled_seq"],
  ),
  runners: columns<T.RunnerRow>()(
    ["id", "name", "token_hash", "enabled", "last_seen_at", "limited", "limited_since", "version"],
    ["last_seen_at", "limited_since", "version"],
  ),
  events: columns<OneOf<T.EventRow>>()(
    ["seq", "ts", "kind", "actor", "ticket_id", "job_id", "dedup", "payload", "actions", "rejected",
      "ticket_after", "config_hash"],
    ["ticket_id", "job_id", "dedup", "rejected", "ticket_after"],
  ),
  effects: columns<OneOf<T.EffectRow>>()(
    ["id", "kind", "ticket_id", "payload", "state", "attempts", "due", "error", "created_seq", "result_seq"],
    ["ticket_id", "error", "result_seq"],
  ),
  faults: columns<T.FaultRow>()(
    ["id", "class", "subject", "detail", "raised_seq", "acked_seq", "resolved_seq", "notified_at",
      "notify_count", "issue_number"],
    ["acked_seq", "resolved_seq", "notified_at", "issue_number"],
  ),
};

describe("schema", () => {
  test("has the seven tables of design §2", () => {
    expect([...tables.keys()].sort()).toEqual(Object.keys(rowTypes).sort());
  });

  test("every CHECK (x IN (...)) list has an enum, and every listed enum has its CHECK", () => {
    const found = [...tables].flatMap(([t, table]) => [...table.checks.keys()].map((c) => `${t}.${c}`));
    expect(found.sort()).toEqual(Object.keys(enums).sort());
  });

  test.each(Object.entries(enums))("%s equals its enum array", (key, values) => {
    const [t, c] = key.split(".") as [string, string];
    expect(tables.get(t)?.checks.get(c)).toEqual([...values]);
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
