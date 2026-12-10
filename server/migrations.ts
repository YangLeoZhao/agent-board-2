// Numbered schema migrations (design §8). Applied in order inside a transaction
// when the Durable Object starts; each applied number is recorded in
// `schema_migrations`. A migration never rewrites `events`.
import type { Ts } from "../core/types.ts";
import type { Sql } from "./sql.ts";

export interface Migration {
  readonly version: number;
  readonly description: string;
  readonly statements: readonly string[];
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: "add config-mismatch and export-failed fault classes to faults CHECK constraint (PR #107, PR #146)",
    statements: [
      `CREATE TABLE faults_new (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  class         TEXT NOT NULL CHECK (class IN
                ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve',
                 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed')),
  subject       TEXT NOT NULL,
  detail        TEXT NOT NULL,
  raised_seq    INTEGER NOT NULL,
  acked_seq     INTEGER,
  resolved_seq  INTEGER,
  notified_at   INTEGER,
  notify_count  INTEGER NOT NULL DEFAULT 0,
  issue_number  INTEGER
)`,
      `INSERT INTO faults_new (id, class, subject, detail, raised_seq, acked_seq, resolved_seq, notified_at, notify_count, issue_number)
       SELECT id, class, subject, detail, raised_seq, acked_seq, resolved_seq, notified_at, notify_count, issue_number FROM faults`,
      `DROP TABLE faults`,
      `ALTER TABLE faults_new RENAME TO faults`,
      `CREATE UNIQUE INDEX open_fault ON faults (class, subject) WHERE resolved_seq IS NULL`,
      `CREATE INDEX fault_subjects ON faults (class, subject, raised_seq)`,
    ],
  },
  {
    version: 2,
    description: "add account_reports partial index on events (PR #127)",
    statements: [
      `CREATE INDEX IF NOT EXISTS account_reports ON events (json_extract(payload, '$.runner'), seq DESC) WHERE kind = 'JobReported' AND rejected IS NULL AND json_extract(payload, '$.result.failed_step') = 'account'`,
    ],
  },
  {
    version: 3,
    description: "add live_notify partial index on effects (PR #131)",
    statements: [
      `CREATE INDEX IF NOT EXISTS live_notify ON effects (id) WHERE kind = 'Notify' AND state IN ('pending', 'running')`,
    ],
  },
  {
    version: 4,
    description: "add runner_recoveries partial index on events (PR #147)",
    statements: [
      `CREATE INDEX IF NOT EXISTS runner_recoveries ON events (json_extract(payload, '$.runner'), seq DESC) WHERE kind = 'RunnerRecovered' AND rejected IS NULL`,
    ],
  },
  {
    version: 5,
    description: "add token-leak fault class to faults CHECK constraint (#116)",
    statements: [
      `CREATE TABLE faults_new (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  class         TEXT NOT NULL CHECK (class IN
                ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve',
                 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak')),
  subject       TEXT NOT NULL,
  detail        TEXT NOT NULL,
  raised_seq    INTEGER NOT NULL,
  acked_seq     INTEGER,
  resolved_seq  INTEGER,
  notified_at   INTEGER,
  notify_count  INTEGER NOT NULL DEFAULT 0,
  issue_number  INTEGER
)`,
      `INSERT INTO faults_new (id, class, subject, detail, raised_seq, acked_seq, resolved_seq, notified_at, notify_count, issue_number)
       SELECT id, class, subject, detail, raised_seq, acked_seq, resolved_seq, notified_at, notify_count, issue_number FROM faults`,
      `DROP TABLE faults`,
      `ALTER TABLE faults_new RENAME TO faults`,
      `CREATE UNIQUE INDEX open_fault ON faults (class, subject) WHERE resolved_seq IS NULL`,
      `CREATE INDEX fault_subjects ON faults (class, subject, raised_seq)`,
    ],
  },
];

export const LATEST_MIGRATION = MIGRATIONS.length === 0 ? 0 : MIGRATIONS[MIGRATIONS.length - 1]!.version;

const CREATE_MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version       INTEGER PRIMARY KEY,
  applied_at    INTEGER NOT NULL
)`;

// Rejects any migration statement that rewrites or alters the append-only event log.
// Adding an index on `events` is allowed; mutating or dropping the table/rows is not.
const EVENTS_MUTATION = /^\s*(?:UPDATE|DELETE\s+FROM|INSERT\s+INTO|REPLACE\s+INTO|DROP\s+TABLE|ALTER\s+TABLE)\s+(?:IF\s+EXISTS\s+)?["`[]?events["`\]]?\b/i;

export function assertNoEventsRewrite(statement: string): void {
  const stripped = statement.replace(/--[^\n]*/g, "").trim();
  if (EVENTS_MUTATION.test(stripped)) {
    throw new Error(`Migration may not rewrite the events table: ${stripped.slice(0, 80)}`);
  }
}

export function normalizeSql(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*\(\s*/g, "(")
    .replace(/\s*\)\s*/g, ")")
    .replace(/\s*,\s*/g, ", ")
    .replace(/^(CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER)\s+)(?:IF\s+NOT\s+EXISTS\s+)?["`[]?(\w+)["`\]]?/i, "$1$2")
    .replace(/;\s*$/, "")
    .trim();
}

export interface SchemaObject {
  readonly type: "table" | "index" | "trigger";
  readonly name: string;
  readonly sql: string;
}

export function parseSchemaObjects(schema: string): Map<string, SchemaObject> {
  const out = new Map<string, SchemaObject>();
  for (const raw of schema.split(/;\n/)) {
    const norm = normalizeSql(raw);
    if (norm === "") continue;
    const m = /^CREATE\s+(?:UNIQUE\s+)?(TABLE|INDEX|TRIGGER)\s+(\w+)/i.exec(norm);
    if (m === null) continue;
    const type = m[1]!.toLowerCase() as SchemaObject["type"];
    const name = m[2]!;
    out.set(`${type}:${name}`, { type, name, sql: norm });
  }
  return out;
}

export function readSchemaObjects(db: Sql): Map<string, SchemaObject> {
  const out = new Map<string, SchemaObject>();
  const rows = db.exec(
    "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND tbl_name NOT GLOB '_cf_*' AND sql IS NOT NULL ORDER BY type, name",
  );
  for (const r of rows) {
    const type = r.type as SchemaObject["type"];
    const name = r.name as string;
    const sql = normalizeSql(r.sql as string);
    out.set(`${type}:${name}`, { type, name, sql });
  }
  return out;
}

export function verifySchema(db: Sql, schema: string): void {
  const expected = parseSchemaObjects(schema);
  const actual = readSchemaObjects(db);
  for (const [key, exp] of expected) {
    const got = actual.get(key);
    if (got === undefined) {
      throw new Error(`Schema mismatch: missing ${exp.type} ${exp.name}`);
    }
    if (got.sql !== exp.sql) {
      throw new Error(`Schema mismatch: ${exp.type} ${exp.name} does not match schema.sql`);
    }
  }
  for (const [key, got] of actual) {
    if (!expected.has(key)) {
      throw new Error(`Schema mismatch: unexpected ${got.type} ${got.name}`);
    }
  }
}

export function currentVersion(db: Sql): number {
  const hasTable =
    db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").length > 0;
  if (!hasTable) return 0;
  const row = db.exec("SELECT MAX(version) AS v FROM schema_migrations")[0];
  return typeof row?.v === "number" ? row.v : 0;
}

// Record all migrations up to `migrations`'s latest as applied on a freshly initialized database.
export function stampLatest(db: Sql, now: Ts, migrations: readonly Migration[] = MIGRATIONS): void {
  db.transaction(() => {
    db.exec(CREATE_MIGRATIONS_TABLE);
    for (const m of migrations) {
      db.exec("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)", [m.version, now]);
    }
  });
}

// Bring an existing database forward through `migrations`, then verify its schema matches `schema`.
export function migrate(
  db: Sql,
  schema: string,
  now: Ts,
  migrations: readonly Migration[] = MIGRATIONS,
): void {
  const latest = migrations.length === 0 ? 0 : migrations[migrations.length - 1]!.version;
  const current = currentVersion(db);
  if (current > latest) {
    throw new Error(`Database schema version ${current} is newer than this code supports (${latest})`);
  }
  for (const m of migrations) {
    if (m.version <= current) continue;
    for (const stmt of m.statements) assertNoEventsRewrite(stmt);
    db.transaction(() => {
      db.exec(CREATE_MIGRATIONS_TABLE);
      for (const stmt of m.statements) db.exec(stmt);
      db.exec("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [m.version, now]);
    });
  }
  verifySchema(db, schema);
}
