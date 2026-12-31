// Schema migrations (issue #136, #165, #166, design §8).
import { describe, expect, test } from "vitest";
import { initial } from "../core/test/fixture.ts";
import type { FactoryRow } from "../core/types.ts";
import { FAILED_JOB_PARK, BUILT } from "./diagnose.ts";
import { Factory } from "./do.ts";
import { dumpAll, exportSnapshot, restoreSnapshot } from "./export.ts";
import { MemoryBucket } from "./test/bucket.ts";
import {
  LATEST_MIGRATION,
  MIGRATIONS,
  assertNoEventsRewrite,
  currentVersion,
  migrate,
  readSchemaObjects,
  verifySchema,
  type Migration,
} from "./migrations.ts";
import { ConstraintError } from "./sql.ts";
import { init, rebuild } from "./store.ts";
import { SCHEMA, TABLES, dump, memory } from "./test/harness.ts";
import { ENV, FakeAlerts, FakeGitHub, VirtualClock, World } from "./test/world.ts";

// The schemas as migrations 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, and 2 left them.
const FAULT_CLASSES_7 = "'config-mismatch', 'export-failed', 'token-leak', 'builds-failing', 'slow-query')";
const FAULT_CLASSES_6 = "'config-mismatch', 'export-failed', 'token-leak', 'builds-failing')";
const V21_SCHEMA = SCHEMA
  .replaceAll("'no-review', 'after', 'flaky-test')", "'no-review', 'after')")
  .replace(/-- the failed CI readings of pull requests[^\n]*\nCREATE INDEX ci_failures ON [^\n]*\n/, "");
const V20_SCHEMA = V21_SCHEMA.replace("  expects       TEXT NOT NULL DEFAULT '[]',\n", "");
const V19_SCHEMA = V20_SCHEMA
  .replace("  after         TEXT NOT NULL DEFAULT '[]',\n  merged_over   TEXT,\n", "")
  .replaceAll("'no-review', 'after')", "'no-review')");
const CAP_COLUMN = "  proposals_a_day INTEGER NOT NULL DEFAULT 3 CHECK (proposals_a_day BETWEEN 1 AND 12 AND proposals_a_day = CAST(proposals_a_day AS INTEGER)),\n";
const V18_SCHEMA = V19_SCHEMA.replace(CAP_COLUMN, "");
const V17_SCHEMA = V18_SCHEMA.replace("  built_by      INTEGER,\n", "");
const V16_SCHEMA = V17_SCHEMA
  .replace("  asked_at      INTEGER,\n  paused_since  INTEGER\n);", "  asked_at      INTEGER\n);")
  .replace(", 'SeatReported', 'PauseSet')", ", 'SeatReported')");
const V15_SCHEMA = V16_SCHEMA.replaceAll("'slow-query', 'doctor', 'no-review')", "'slow-query', 'doctor')");
const V14_SCHEMA = V15_SCHEMA.replace(", 'SeatsSet', 'SeatReported')", ", 'SeatsSet')");
const V13_SCHEMA = V14_SCHEMA.replace(", 'OutsideReviewed', 'SeatsSet')", ", 'OutsideReviewed')");
const V12_SCHEMA = V13_SCHEMA
  .replace("  seats         TEXT NOT NULL DEFAULT '[\"claude\"]',\n", "")
  .replace(/ {2}rev_(open|fresh|yes) +TEXT NOT NULL DEFAULT '\[\]',\n/g, "")
  .replace("  rev_at        INTEGER NOT NULL DEFAULT 0,\n", "  rev_ok        INTEGER NOT NULL DEFAULT 0,\n  rev_at        INTEGER NOT NULL DEFAULT 0,\n")
  .replace("  seat          TEXT,\n", "")
  .replace("jobs (ticket_id, COALESCE(seat, 'build')) WHERE", "jobs (ticket_id) WHERE")
  .replace(/-- two live jobs of a ticket[^\n]*\n/, "")
  .replace(/CREATE TRIGGER jobs_(side_by_side|seat_\w+) [\s\S]*?END;\n/g, "");
const V11_SCHEMA = V12_SCHEMA
  .replace("  listed_head   TEXT,\n  outside       TEXT NOT NULL DEFAULT '[]',\n", "")
  .replace(/-- the review jobs, newest first[^\n]*\nCREATE INDEX review_jobs ON [^\n]*\n/, "")
  .replace(`  can           TEXT NOT NULL DEFAULT '["build:factory","review"]',\n  asked_at      INTEGER\n`, `  can           TEXT NOT NULL DEFAULT '["build:factory","review"]'\n`)
  .replace(", 'DoorSet', 'OutsideReviewed')", ", 'DoorSet')");
const V10_SCHEMA = V11_SCHEMA.replace("  main_red      INTEGER NOT NULL DEFAULT 0,\n", "");
const V9_SCHEMA = V10_SCHEMA
  .replace("  door          TEXT NOT NULL DEFAULT 'owner',\n  door_streak   INTEGER NOT NULL DEFAULT 0,\n", "")
  .replace(/CREATE TRIGGER factory_door_\w+ [\s\S]*?END;\n/g, "")
  .replace(/-- The doctor's proposals[\s\S]*?(?=CREATE TABLE schema_migrations)/, "")
  .replace(", 'FixProposed', 'FixChecked', 'FixStep', 'DoorSet')", ")")
  .replaceAll("'slow-query', 'doctor')", "'slow-query')");
const V8_SCHEMA = V9_SCHEMA.replace("  hard          INTEGER NOT NULL DEFAULT 0,\n", "");
const V7_SCHEMA = V8_SCHEMA
  .replace("  lane          TEXT NOT NULL DEFAULT 'factory',\n", "")
  .replace(`  version       TEXT,\n  can           TEXT NOT NULL DEFAULT '["build:factory","review"]'\n`, "  version       TEXT\n");
const V6_SCHEMA = V7_SCHEMA.replaceAll(FAULT_CLASSES_7, FAULT_CLASSES_6);
const V5_SCHEMA = V6_SCHEMA
  .replaceAll(FAULT_CLASSES_6, "'config-mismatch', 'export-failed', 'token-leak')")
  .replace(/-- the tripwire's last successful build[^\n]*\nCREATE INDEX built ON [^\n]*\n/, "")
  .replace(/-- the tickets a failed job parked on a budget[^\n]*\nCREATE INDEX failed_job_parks ON [^\n]*\n/, "");
const V4_SCHEMA = V5_SCHEMA
  .replace(
    "  rev_at        INTEGER NOT NULL DEFAULT 0,\n  pinned        INTEGER NOT NULL DEFAULT 0,\n",
    "  rev_at        INTEGER NOT NULL DEFAULT 0,\n  rev_fp        TEXT,\n  rev_job_id    INTEGER REFERENCES jobs (id),\n  pinned        INTEGER NOT NULL DEFAULT 0,\n  pinned_sha    TEXT,\n",
  )
  .replace("CREATE INDEX working ON tickets (id) WHERE phase NOT IN ('idle', 'hold', 'parked', 'merged');\n", "")
  .replace("CREATE INDEX listed ON tickets (id) WHERE archived = 0 AND phase != 'merged';\n", "")
  .replace("CREATE INDEX recent_merged ON tickets (phase_seq DESC) WHERE archived = 0 AND phase = 'merged';\n", "");
const V3_SCHEMA = V4_SCHEMA
  .replaceAll(
    "('budget-work', 'budget-env', 'pr-closed', 'merged-outside', 'workflow-change', 'token-leak')",
    "('budget-work', 'budget-env', 'pr-closed', 'merged-outside', 'workflow-change')",
  )
  .replaceAll(
    "('pushed', 'no-change', 'model-failed', 'workflow-refused', 'token-leak', 'approve', 'changes')",
    "('pushed', 'no-change', 'model-failed', 'workflow-refused', 'approve', 'changes')",
  );
const V2_SCHEMA = V3_SCHEMA.replace("  owner_reviews TEXT,", "  owner_review_sha TEXT,");

function makeFactory(db: ReturnType<typeof memory>, schema = SCHEMA, migrations: readonly Migration[] = MIGRATIONS) {
  const clock = new VirtualClock();
  // The code of a schema before migration 10 wrote no door into the factory row, before 11 no main_red, before 13 no
  // seats, and before 19 no proposals_a_day.
  const empty = currentVersion(db) === 0 && db.exec("SELECT 1 FROM sqlite_master").length === 0;
  if (!schema.includes("  proposals_a_day ") && schema.includes("  seats ") && empty) {
    const eighteen: Omit<FactoryRow, "proposals_a_day"> = {
      id: 1, halted: false, halt_reason: null, halt_seq: null, main_sha: null, main_seen_at: null, baseline_sha: null,
      baseline: "unknown", next_token: 1, config_hash: "a".repeat(64), tick_at: clock.now(),
      door: "owner", door_streak: 0, seats: ["claude"], main_red: false,
    };
    init(db, schema, eighteen as FactoryRow, migrations);
  }
  if (!schema.includes("  seats ") && empty) {
    const { seats: _s, proposals_a_day: _p, ...twelve } = initial().factory;
    const { main_red: _, ...ten } = twelve;
    const { door: __, door_streak: ___, ...nine } = ten;
    init(db, schema, (schema.includes("main_red") ? twelve : schema.includes("door_streak") ? ten : nine) as FactoryRow, migrations);
  }
  const f = new Factory(
    db,
    {
      schema,
      migrations,
      env: ENV,
      github: new FakeGitHub(),
      alerts: new FakeAlerts(clock),
      clock,
      config_hash: "a".repeat(64),
    },
    () => Promise.resolve(),
  );
  if (!schema.includes("main_red")) f.nextAlarm = () => clock.now(); // that code read no main_red, and before 10 no proposals
  return f;
}

describe("schema migrations (#136, #165, #166)", () => {
  test("extends an enum on tickets (FK parent) and events (append-only) via trigger drop/recreate with existing rows (#166)", async () => {
    const db = memory();
    const factory = makeFactory(db);
    await factory.start();
    // Seed existing rows across FK parent/child tables and append-only events.
    await factory.submit({
      ts: 1_000,
      actor: "owner:leo",
      ticket_id: null,
      dedup: null,
      kind: "RunnerRegistered",
      payload: { name: "r1", token_hash: "b".repeat(64) },
    });
    await factory.submit({
      ts: 1_100,
      actor: "owner:leo",
      ticket_id: null,
      dedup: null,
      kind: "TicketCreated",
      payload: { title: "T1", body: "body" },
    });
    db.exec(
      "INSERT INTO jobs (ticket_id, kind, approval_no, cause, inputs, state, outcome, max_gen, created_seq) VALUES (1, 'build', 1, 'approve', '{}', 'succeeded', 'pushed', 1, 2)",
    );
    db.exec(
      "INSERT INTO effects (kind, ticket_id, payload, due, created_seq) VALUES ('Notify', 1, '{}', 2000, 2)",
    );
    db.exec("UPDATE tickets SET effect_id = 1 WHERE id = 1");

    const beforeTickets = db.exec("SELECT * FROM tickets ORDER BY id");
    const beforeJobs = db.exec("SELECT * FROM jobs ORDER BY id");
    const beforeEvents = db.exec("SELECT * FROM events ORDER BY seq");
    const beforeSeq = db.exec("SELECT * FROM sqlite_sequence ORDER BY name");

    // Before migration, the new enum values are refused.
    expect(() =>
      db.exec("UPDATE tickets SET phase = 'parked', park_reason = 'superseded' WHERE id = 1"),
    ).toThrow(ConstraintError);
    expect(() =>
      db.exec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1200, 'TicketSuperseded', 'owner:leo', '{}', ?)", [
        "a".repeat(64),
      ]),
    ).toThrow(ConstraintError);

    const newTicketParkValues = "('budget-work', 'budget-env', 'pr-closed', 'merged-outside', 'workflow-change', 'token-leak', 'superseded')";
    const oldTicketParkValues = "('budget-work', 'budget-env', 'pr-closed', 'merged-outside', 'workflow-change', 'token-leak')";
    const oldEventKindList =
      "('TicketCreated', 'TicketEdited', 'Approved', 'Stopped', 'Halted', 'Resumed', 'TicketArchived', 'FaultAcked', 'RunnerRegistered', 'RunnerDisabled', 'LeaseGranted', 'RunnerLimited', 'RunnerRecovered', 'JobReported', 'LeaseExpired', 'CiTimedOut', 'FaultRaised', 'FaultResolved', 'PrObserved', 'MainObserved', 'BranchAnswered', 'MergeAnswered', 'EffectFailed', 'InvariantViolated', 'HistoryStarted', 'FixProposed', 'FixChecked', 'FixStep', 'DoorSet', 'OutsideReviewed', 'SeatsSet', 'SeatReported', 'PauseSet')";
    const newEventKindList = oldEventKindList.replace(")", ", 'TicketSuperseded')");

    const nextSchema = SCHEMA
      .replaceAll(oldTicketParkValues, newTicketParkValues)
      .replace(oldEventKindList, newEventKindList);
    expect(nextSchema).not.toBe(SCHEMA);

    const nextMigrations: readonly Migration[] = [
      ...MIGRATIONS,
      {
        version: LATEST_MIGRATION + 1,
        description: "add superseded to tickets.park_reason and TicketSuperseded to events.kind",
        statements: [
          "DROP TRIGGER tickets_park_reason_insert",
          `CREATE TRIGGER tickets_park_reason_insert BEFORE INSERT ON tickets
  WHEN NEW.park_reason IS NOT NULL AND NEW.park_reason NOT IN ${newTicketParkValues}
  BEGIN SELECT RAISE(ABORT, 'invalid tickets.park_reason'); END`,
          "DROP TRIGGER tickets_park_reason_update",
          `CREATE TRIGGER tickets_park_reason_update BEFORE UPDATE OF park_reason ON tickets
  WHEN NEW.park_reason IS NOT NULL AND NEW.park_reason NOT IN ${newTicketParkValues}
  BEGIN SELECT RAISE(ABORT, 'invalid tickets.park_reason'); END`,
          "DROP TRIGGER events_kind_insert",
          `CREATE TRIGGER events_kind_insert BEFORE INSERT ON events
  WHEN NEW.kind NOT IN ${newEventKindList}
  BEGIN SELECT RAISE(ABORT, 'invalid events.kind'); END`,
        ],
      },
    ];

    await makeFactory(db, nextSchema, nextMigrations).start();

    expect(currentVersion(db)).toBe(LATEST_MIGRATION + 1);
    // Existing rows and sqlite_sequence are preserved byte-for-byte without rebuilding any table.
    expect(db.exec("SELECT * FROM tickets ORDER BY id")).toEqual(beforeTickets);
    expect(db.exec("SELECT * FROM jobs ORDER BY id")).toEqual(beforeJobs);
    expect(db.exec("SELECT * FROM events ORDER BY seq")).toEqual(beforeEvents);
    expect(db.exec("SELECT * FROM sqlite_sequence ORDER BY name")).toEqual(beforeSeq);

    // Schema matches a fresh database created from nextSchema.
    const fresh = memory();
    await makeFactory(fresh, nextSchema, nextMigrations).start();
    expect(readSchemaObjects(db)).toEqual(readSchemaObjects(fresh));

    // New enum values are accepted; unlisted values are still refused.
    db.exec("UPDATE tickets SET phase = 'parked', park_reason = 'superseded' WHERE id = 1");
    expect(() =>
      db.exec("UPDATE tickets SET park_reason = 'bogus' WHERE id = 1"),
    ).toThrow(ConstraintError);
    db.exec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1200, 'TicketSuperseded', 'owner:leo', '{}', ?)", [
      "a".repeat(64),
    ]);
    expect(() =>
      db.exec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1201, 'BogusKind', 'owner:leo', '{}', ?)", [
        "a".repeat(64),
      ]),
    ).toThrow(ConstraintError);
    // Append-only triggers remain intact.
    expect(() => db.exec("UPDATE events SET actor = 'x' WHERE seq = 1")).toThrow(/events is append-only/);
    expect(() => db.exec("DELETE FROM events WHERE seq = 1")).toThrow(/events is append-only/);
  });

  test("a failing migration rolls back completely, leaving the previous version unchanged, and refuses to start", async () => {
    const db = memory();
    await makeFactory(db).start();
    expect(currentVersion(db)).toBe(LATEST_MIGRATION);

    const broken: readonly Migration[] = [
      ...MIGRATIONS,
      {
        version: LATEST_MIGRATION + 1,
        description: "partial write then failure",
        statements: [
          "CREATE TABLE should_not_persist (id INTEGER PRIMARY KEY)",
          "THIS IS NOT VALID SQL",
        ],
      },
    ];

    expect(() => migrate(db, SCHEMA, 2_000, broken)).toThrow();
    expect(currentVersion(db)).toBe(LATEST_MIGRATION);
    expect(db.exec("SELECT name FROM sqlite_master WHERE name = 'should_not_persist'")).toEqual([]);
    // Original schema is still intact.
    expect(() => verifySchema(db, SCHEMA)).not.toThrow();
  });

  // The object's start no longer throws on it: it only reads (server/recovery.test.ts).
  test("migrate refuses a database marked with a newer schema version than the code knows", async () => {
    const db = memory();
    await makeFactory(db).start();
    db.exec("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [LATEST_MIGRATION + 1, 2_000]);

    expect(() => migrate(db, SCHEMA, 3_000)).toThrow(
      `Database schema version ${LATEST_MIGRATION + 1} is newer than this code supports (${LATEST_MIGRATION})`,
    );
  });

  test("detects drift: adding a statement to schema.sql without a migration, or vice versa, fails verification", async () => {
    const db = memory();
    await makeFactory(db).start();

    // 1. Extra statement in schema.sql without a migration -> missing object error.
    const withExtraInSchema = `${SCHEMA}\nCREATE INDEX extra_idx ON tickets (id);\n`;
    expect(() => verifySchema(db, withExtraInSchema)).toThrow(/missing index extra_idx/);
    await expect(makeFactory(db, withExtraInSchema).start()).rejects.toThrow(/missing index extra_idx/);

    // 2. Extra object applied by a migration that is not in schema.sql -> unexpected object error.
    db.exec("CREATE INDEX rogue_idx ON tickets (id)");
    expect(() => verifySchema(db, SCHEMA)).toThrow(/unexpected index rogue_idx/);
    await expect(makeFactory(db).start()).rejects.toThrow(/unexpected index rogue_idx/);
  });

  test("rolls back a migration's statements when inserting its schema_migrations row fails (#165)", async () => {
    const db = memory();
    await makeFactory(db).start();
    const extra: readonly Migration[] = [
      ...MIGRATIONS,
      {
        version: LATEST_MIGRATION + 1,
        description: "statements succeed, version insert fails on NOT NULL applied_at",
        statements: ["CREATE TABLE should_not_persist_v (id INTEGER PRIMARY KEY)"],
      },
    ];

    expect(() => migrate(db, SCHEMA, null as unknown as number, extra)).toThrow(/NOT NULL constraint failed/);
    expect(currentVersion(db)).toBe(LATEST_MIGRATION);
    expect(db.exec("SELECT name FROM sqlite_master WHERE name = 'should_not_persist_v'")).toEqual([]);
    expect(() => verifySchema(db, SCHEMA)).not.toThrow();
  });

  test("a restored export keeps schema_migrations as it was: a non-idempotent migration does not re-run, and code at a later migration refuses it (#165, #192)", async () => {
    const src = memory();
    const srcFactory = makeFactory(src);
    await srcFactory.start();
    await srcFactory.submit({
      ts: 1_000,
      actor: "owner:leo",
      ticket_id: null,
      dedup: null,
      kind: "RunnerRegistered",
      payload: { name: "r1", token_hash: "b".repeat(64) },
    });

    const bucket = new MemoryBucket();
    await exportSnapshot(src, bucket, 2_000);

    // Restore + factory start.
    const restored = memory();
    await restoreSnapshot(bucket, restored, SCHEMA);
    expect(restored.exec("SELECT * FROM schema_migrations ORDER BY version")).toEqual(src.exec("SELECT * FROM schema_migrations ORDER BY version"));
    await makeFactory(restored).start();
    expect(currentVersion(restored)).toBe(LATEST_MIGRATION);

    // Code with a migration that cannot run twice (ADD COLUMN) refuses the export, naming the
    // migration to restore it at; restored at that one, the newer code's start migrates it once.
    const schemaWithZz = SCHEMA.replace(
      "  paused_since  INTEGER\n);",
      "  paused_since  INTEGER,\n  zz            TEXT\n);",
    );
    expect(schemaWithZz).not.toBe(SCHEMA);
    const migrationsWithZz: readonly Migration[] = [
      ...MIGRATIONS,
      {
        version: LATEST_MIGRATION + 1,
        description: "hypothetical non-idempotent ADD COLUMN",
        statements: ["ALTER TABLE runners ADD COLUMN zz TEXT"],
      },
    ];
    await expect(restoreSnapshot(bucket, memory(), schemaWithZz, LATEST_MIGRATION + 1)).rejects.toThrow(
      `the export is at migration ${LATEST_MIGRATION} and this code at ${LATEST_MIGRATION + 1}: restore it with a commit whose last migration in server/migrations.ts is ${LATEST_MIGRATION}`,
    );
    const older = memory();
    await restoreSnapshot(bucket, older, SCHEMA);
    await expect(makeFactory(older, schemaWithZz, migrationsWithZz).start()).resolves.toBeUndefined();
    expect(currentVersion(older)).toBe(LATEST_MIGRATION + 1);
    await expect(makeFactory(older, schemaWithZz, migrationsWithZz).start()).resolves.toBeUndefined();
  });

  test("refuses every events-rewrite bypass through migrate() using an allowlist (#165)", async () => {
    const db = memory();
    const factory = makeFactory(db);
    await factory.start();
    await factory.submit({
      ts: 1_000,
      actor: "owner:leo",
      ticket_id: null,
      dedup: null,
      kind: "RunnerRegistered",
      payload: { name: "r1", token_hash: "b".repeat(64) },
    });
    const beforeEvents = db.exec("SELECT * FROM events ORDER BY seq");

    const bypasses = [
      "UPDATE events SET payload = '{}'",
      "DELETE FROM events WHERE seq = 1",
      "DROP TABLE events",
      "ALTER TABLE events ADD COLUMN foo TEXT",
      "INSERT OR REPLACE INTO events (seq, ts, kind, actor, payload, config_hash) VALUES (1, 1, 'Resumed', 'attacker', '{}', 'h')",
      "UPDATE OR IGNORE events SET actor = 'attacker'",
      "DELETE FROM main.events",
      "WITH x AS (SELECT 1) DELETE FROM events",
      "/* comment */ DELETE FROM events",
      "DROP TRIGGER events_no_update",
      "DROP TRIGGER events_no_delete",
      "DROP TRIGGER IF EXISTS events_no_update",
      "DROP TRIGGER events_kind_insert; DELETE FROM events",
      "CREATE TRIGGER events_kind_insert AFTER INSERT ON events BEGIN DELETE FROM events; END",
      "CREATE TRIGGER events_kind_insert BEFORE INSERT ON events WHEN NEW.kind NOT IN ('Resumed') BEGIN DELETE FROM events; END",
      "CREATE TRIGGER events_kind_update BEFORE UPDATE ON events WHEN NEW.kind NOT IN ('Resumed') BEGIN SELECT RAISE(ABORT, 'x'); END",
      "CREATE INDEX idx_ev ON events (seq); DELETE FROM events",
      "UPDATE factory SET main_red = 0; DELETE FROM events",
      "UPDATE factory SET main_red = (SELECT 1 FROM events); UPDATE events SET payload = '{}'",
      "SELECT '--'; DELETE FROM events",
      "UPDATE tickets SET title = '--'; DELETE FROM events",
      "UPDATE tickets SET title = '/*'; DELETE FROM events; SELECT '*/'",
      "UPDATE factory SET halt_reason = '--'; DELETE FROM events",
      "CREATE INDEX i ON events (seq) WHERE kind = '--'; DELETE FROM events",
      "UPDATE tickets SET title = 'it''s --'; DELETE FROM events",
      'UPDATE tickets SET "a--" = 1; DELETE FROM events',
      "UPDATE tickets SET `a--` = 1; DELETE FROM events",
      "UPDATE tickets SET [a--] = 1; DELETE FROM events",
      "/* it's */ DELETE FROM events",
      "-- it's\nDELETE FROM events",
    ];

    for (const stmt of bypasses) {
      const bad: readonly Migration[] = [
        ...MIGRATIONS,
        { version: LATEST_MIGRATION + 1, description: "bypass", statements: [stmt] },
      ];
      expect(() => migrate(db, SCHEMA, 2_000, bad)).toThrow(/may not rewrite the events table/);
      expect(currentVersion(db)).toBe(LATEST_MIGRATION);
      expect(db.exec("SELECT * FROM events ORDER BY seq")).toEqual(beforeEvents);
    }

    // Reading events to set the factory row, creating an index on events and replacing an events BEFORE INSERT enum trigger are allowed.
    expect(() => assertNoEventsRewrite("UPDATE factory SET main_red = (SELECT COUNT(*) > 0 FROM events)")).not.toThrow();
    expect(() => assertNoEventsRewrite("CREATE INDEX idx_ev ON events (seq)")).not.toThrow();
    expect(() => assertNoEventsRewrite("/* c */ CREATE INDEX IF NOT EXISTS idx_ev ON events (seq) WHERE rejected IS NULL;")).not.toThrow();
    expect(() => assertNoEventsRewrite("DROP TRIGGER events_kind_insert")).not.toThrow();
    expect(() => assertNoEventsRewrite("DROP TRIGGER IF EXISTS events_rejected_insert;")).not.toThrow();
    expect(() =>
      assertNoEventsRewrite(
        "CREATE TRIGGER events_kind_insert BEFORE INSERT ON events WHEN NEW.kind NOT IN ('TicketCreated', 'Resumed') BEGIN SELECT RAISE(ABORT, 'invalid events.kind'); END;",
      ),
    ).not.toThrow();
    expect(() =>
      assertNoEventsRewrite(
        "CREATE TRIGGER events_rejected_insert BEFORE INSERT ON events WHEN NEW.rejected IS NOT NULL AND NEW.rejected NOT IN ('invalid', 'duplicate') BEGIN SELECT RAISE(ABORT, 'invalid events.rejected'); END",
      ),
    ).not.toThrow();
    expect(() =>
      assertNoEventsRewrite("UPDATE factory SET halt_reason = '--' WHERE (SELECT COUNT(*) FROM events) > 0"),
    ).not.toThrow();
    for (const m of MIGRATIONS) {
      for (const stmt of m.statements) expect(() => assertNoEventsRewrite(stmt)).not.toThrow();
    }
  });

  test("ignores Cloudflare Durable Object internal _cf_* tables on restart without hiding non-_cf_ tables", async () => {
    const db = memory();
    await makeFactory(db).start();
    db.exec("CREATE TABLE _cf_METADATA (key INTEGER PRIMARY KEY, value BLOB)");
    db.exec("CREATE INDEX _cf_meta_idx ON _cf_METADATA (key)");
    await expect(makeFactory(db).start()).resolves.toBeUndefined();
    // A table like scf_cache must NOT be hidden by SQLite LIKE '_' wildcarding.
    db.exec("CREATE TABLE scf_cache (id INTEGER PRIMARY KEY)");
    await expect(makeFactory(db).start()).rejects.toThrow(/unexpected table scf_cache/);
  });

  test("migration 2 upgrades a version-1 database with existing rows and accepts workflow-change and workflow-refused (#90)", async () => {
    const v1Schema = V2_SCHEMA
      .replaceAll(
        "('budget-work', 'budget-env', 'pr-closed', 'merged-outside', 'workflow-change')",
        "('budget-work', 'budget-env', 'pr-closed', 'merged-outside')",
      )
      .replaceAll(
        "('pushed', 'no-change', 'model-failed', 'workflow-refused', 'approve', 'changes')",
        "('pushed', 'no-change', 'model-failed', 'approve', 'changes')",
      );
    expect(v1Schema).not.toBe(SCHEMA);
    const db = memory();
    const v1Migrations = MIGRATIONS.filter((m) => m.version <= 1);
    await makeFactory(db, v1Schema, v1Migrations).start();
    expect(currentVersion(db)).toBe(1);

    // Seed existing v1 rows (ticket, job referencing ticket, and event) before migrating.
    db.exec(
      "INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'TicketCreated', 'owner:leo', '{}', ?)",
      ["a".repeat(64)],
    );
    db.exec(
      "INSERT INTO tickets (title, body, spec_hash, created_seq, phase, phase_seq) VALUES ('T1', 'b', ?, 1, 'idle', 1)",
      ["s".repeat(64)],
    );
    db.exec(
      "INSERT INTO jobs (ticket_id, kind, approval_no, cause, inputs, state, max_gen, created_seq) VALUES (1, 'build', 1, 'approve', '{}', 'queued', 3, 1)",
    );
    db.exec("UPDATE tickets SET phase = 'build', job_id = 1, approved = 1, approved_hash = spec_hash WHERE id = 1");

    // Before migration 2, the v1 triggers reject the new enum values.
    expect(() =>
      db.exec("UPDATE tickets SET phase = 'parked', park_reason = 'workflow-change', job_id = NULL WHERE id = 1"),
    ).toThrow(ConstraintError);
    expect(() =>
      db.exec("UPDATE jobs SET state = 'succeeded', outcome = 'workflow-refused' WHERE id = 1"),
    ).toThrow(ConstraintError);

    const beforeTickets = db.exec("SELECT id, title, body, spec_hash, created_seq FROM tickets ORDER BY id");
    const beforeJobs = db.exec("SELECT id, ticket_id, kind, approval_no, cause FROM jobs ORDER BY id");
    const beforeEvents = db.exec("SELECT * FROM events ORDER BY seq");

    // Apply actual MIGRATIONS (running migration 2) and verify schema matches SCHEMA.
    await makeFactory(db, SCHEMA, MIGRATIONS).start();
    expect(currentVersion(db)).toBe(LATEST_MIGRATION);
    expect(db.exec("SELECT id, title, body, spec_hash, created_seq FROM tickets ORDER BY id")).toEqual(beforeTickets);
    expect(db.exec("SELECT id, ticket_id, kind, approval_no, cause FROM jobs ORDER BY id")).toEqual(beforeJobs);
    expect(db.exec("SELECT * FROM events ORDER BY seq")).toEqual(beforeEvents);

    // After migration 2, both existing-row UPDATE and new-row INSERT accept the new values, while invalid values still fail.
    expect(() =>
      db.exec("UPDATE tickets SET phase = 'parked', park_reason = 'workflow-change', job_id = NULL WHERE id = 1"),
    ).not.toThrow();
    expect(() =>
      db.exec("UPDATE jobs SET state = 'succeeded', outcome = 'workflow-refused' WHERE id = 1"),
    ).not.toThrow();
    expect(() =>
      db.exec(
        "INSERT INTO tickets (title, body, spec_hash, created_seq, phase, phase_seq, park_reason) VALUES ('T2', 'b', ?, 1, 'parked', 1, 'workflow-change')",
        ["t".repeat(64)],
      ),
    ).not.toThrow();
    expect(() =>
      db.exec(
        "INSERT INTO jobs (ticket_id, kind, approval_no, cause, inputs, state, outcome, max_gen, created_seq) VALUES (2, 'build', 1, 'approve', '{}', 'succeeded', 'workflow-refused', 3, 1)",
      ),
    ).not.toThrow();
    expect(() =>
      db.exec("UPDATE tickets SET park_reason = 'bogus' WHERE id = 1"),
    ).toThrow(ConstraintError);
    expect(() =>
      db.exec("UPDATE jobs SET outcome = 'bogus' WHERE id = 1"),
    ).toThrow(ConstraintError);
  });
  test("migration 3 renames owner_review_sha to owner_reviews and keeps no old value: a commit is not a review (#180)", async () => {
    const db = memory();
    await makeFactory(db, V2_SCHEMA, MIGRATIONS.filter((m) => m.version <= 2)).start();
    expect(currentVersion(db)).toBe(2);
    db.exec(
      "INSERT INTO tickets (title, body, spec_hash, created_seq, phase, phase_seq, owner_review_sha) VALUES ('T1', 'b', ?, 1, 'idle', 1, ?)",
      ["s".repeat(64), "c".repeat(40)],
    );
    await makeFactory(db, SCHEMA, MIGRATIONS).start();
    expect(currentVersion(db)).toBe(LATEST_MIGRATION);
    expect(db.exec("SELECT id, title, owner_reviews FROM tickets")).toEqual([{ id: 1, title: "T1", owner_reviews: null }]);
    expect(db.exec("SELECT name FROM pragma_table_info('tickets') WHERE name = 'owner_review_sha'")).toEqual([]);
  });

  test("migration 4 upgrades a v3 database to accept token-leak park_reason and outcome (#204)", async () => {
    expect(V3_SCHEMA).not.toBe(SCHEMA);
    const db = memory();
    const v3Migrations = MIGRATIONS.filter((m) => m.version <= 3);
    await makeFactory(db, V3_SCHEMA, v3Migrations).start();
    expect(currentVersion(db)).toBe(3);

    db.exec(
      "INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'TicketCreated', 'owner:leo', '{}', ?)",
      ["a".repeat(64)],
    );
    db.exec(
      "INSERT INTO tickets (title, body, spec_hash, created_seq, phase, phase_seq) VALUES ('T1', 'body', ?, 1, 'idle', 1)",
      ["s".repeat(64)],
    );
    db.exec(
      "INSERT INTO jobs (ticket_id, kind, approval_no, cause, inputs, state, max_gen, created_seq) VALUES (1, 'build', 1, 'approve', '{}', 'queued', 3, 1)",
    );

    expect(() => db.exec("UPDATE tickets SET phase = 'parked', park_reason = 'token-leak' WHERE id = 1")).toThrow(ConstraintError);
    expect(() => db.exec("UPDATE jobs SET state = 'succeeded', outcome = 'token-leak' WHERE id = 1")).toThrow(ConstraintError);

    await makeFactory(db, SCHEMA, MIGRATIONS).start();
    expect(currentVersion(db)).toBe(LATEST_MIGRATION);
    expect(() => db.exec("UPDATE tickets SET phase = 'parked', park_reason = 'token-leak' WHERE id = 1")).not.toThrow();
    expect(() => db.exec("UPDATE jobs SET state = 'succeeded', outcome = 'token-leak' WHERE id = 1")).not.toThrow();
    expect(() => db.exec("UPDATE tickets SET park_reason = 'bogus' WHERE id = 1")).toThrow(ConstraintError);
    expect(() => db.exec("UPDATE jobs SET outcome = 'bogus' WHERE id = 1")).toThrow(ConstraintError);
  });

  test("migration 5 drops rev_fp, rev_job_id, pinned_sha, adds working/listed/recent_merged indexes, and restores a v4 export (#227)", async () => {
    expect(V4_SCHEMA).not.toBe(SCHEMA);
    const db = memory();
    const v4Migrations = MIGRATIONS.filter((m) => m.version <= 4);
    await makeFactory(db, V4_SCHEMA, v4Migrations).start();
    expect(currentVersion(db)).toBe(4);

    db.exec(
      "INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'TicketCreated', 'owner:leo', '{}', ?)",
      ["a".repeat(64)],
    );
    db.exec(
      "INSERT INTO tickets (title, body, spec_hash, created_seq, phase, phase_seq) VALUES ('T1', 'body', ?, 1, 'idle', 1)",
      ["s".repeat(64)],
    );
    db.exec(
      "INSERT INTO jobs (ticket_id, kind, approval_no, cause, inputs, state, outcome, max_gen, created_seq) VALUES (1, 'build', 1, 'approve', '{}', 'succeeded', 'pushed', 3, 1)",
    );
    db.exec("UPDATE tickets SET rev_fp = ?, rev_job_id = 1, pinned_sha = ? WHERE id = 1", ["f".repeat(64), "a".repeat(40)]);

    // Format-2 export written at migration 4 (still carrying the three dropped columns).
    const bucket = new MemoryBucket();
    const exported = await exportSnapshot(db, bucket, 2000, 10);
    expect(exported.manifest.migration).toBe(4);

    // Direct upgrade from v4 -> v5.
    await makeFactory(db, SCHEMA, MIGRATIONS).start();
    expect(currentVersion(db)).toBe(LATEST_MIGRATION);
    const cols = db.exec("SELECT name FROM pragma_table_info('tickets')").map((r) => r.name);
    expect(cols).not.toContain("rev_fp");
    expect(cols).not.toContain("rev_job_id");
    expect(cols).not.toContain("pinned_sha");
    const indexes = db.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tickets'").map((r) => r.name);
    expect(indexes).toEqual(expect.arrayContaining(["working", "listed", "recent_merged"]));
    expect(db.exec("SELECT id, title, phase FROM tickets")).toEqual([{ id: 1, title: "T1", phase: "idle" }]);

    // Restore the v4 export (restore at v4 schema, then run migrations on start) -> matches direct upgrade.
    const restored = memory();
    await restoreSnapshot(bucket, restored, V4_SCHEMA, 4);
    expect(currentVersion(restored)).toBe(4);
    await makeFactory(restored, SCHEMA, MIGRATIONS).start();
    expect(currentVersion(restored)).toBe(LATEST_MIGRATION);
    // Align migration 5's applied_at timestamp before comparing whole-DB dump.
    const appliedAt = db.exec("SELECT applied_at FROM schema_migrations WHERE version = 5")[0]!.applied_at!;
    restored.exec("UPDATE schema_migrations SET applied_at = ? WHERE version = 5", [appliedAt]);
    expect(dumpAll(restored)).toBe(dumpAll(db));
  });

  test("migration 6 upgrades a v5 database: faults.class accepts builds-failing, and the tripwire's indexes serve its reads (#259)", async () => {
    expect(V5_SCHEMA).not.toBe(SCHEMA);
    expect(V5_SCHEMA).not.toContain("builds-failing");
    expect(V5_SCHEMA).not.toContain("failed_job_parks");
    const db = memory();
    await makeFactory(db, V5_SCHEMA, MIGRATIONS.filter((m) => m.version <= 5)).start();
    expect(currentVersion(db)).toBe(5);
    db.exec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'TicketCreated', 'owner:leo', '{}', ?)", ["a".repeat(64)]);
    const fault = "INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('builds-failing', 'R1', '{}', 1)";
    expect(() => db.exec(fault)).toThrow(ConstraintError);

    await makeFactory(db, SCHEMA, MIGRATIONS).start();
    expect(currentVersion(db)).toBe(LATEST_MIGRATION);
    expect(() => db.exec(fault)).not.toThrow();
    expect(() => db.exec("UPDATE faults SET class = 'bogus'")).toThrow(ConstraintError);
    verifySchema(db, SCHEMA);
    const plan = (q: string) => db.exec(`EXPLAIN QUERY PLAN ${q}`).map((r) => String(r.detail));
    expect(plan(`SELECT 1 FROM jobs WHERE ${BUILT} AND settled_seq > 1 AND settled_seq < 9 LIMIT 1`).join()).toContain("INDEX built");
    expect(plan(`SELECT seq FROM events WHERE ${FAILED_JOB_PARK} AND seq < 9 AND ts >= 0 ORDER BY seq DESC LIMIT 1`).join()).toContain("INDEX failed_job_parks");
  });

  test("migration 7 upgrades a v6 database: faults.class accepts slow-query (#292)", async () => {
    expect(V6_SCHEMA).not.toBe(SCHEMA);
    expect(V6_SCHEMA).not.toContain("slow-query");
    const db = memory();
    await makeFactory(db, V6_SCHEMA, MIGRATIONS.filter((m) => m.version <= 6)).start();
    expect(currentVersion(db)).toBe(6);
    db.exec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'TicketCreated', 'owner:leo', '{}', ?)", ["a".repeat(64)]);
    const fault = "INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('slow-query', 'factory', '{}', 1)";
    expect(() => db.exec(fault)).toThrow(ConstraintError);

    await makeFactory(db, V7_SCHEMA, MIGRATIONS.filter((m) => m.version <= 7)).start();
    expect(currentVersion(db)).toBe(7);
    expect(() => db.exec(fault)).not.toThrow();
    expect(() => db.exec("UPDATE faults SET class = 'bogus'")).toThrow(ConstraintError);
    verifySchema(db, V7_SCHEMA);
  });

  test("migration 8 upgrades a v7 database: its tickets are in lane factory and its runners keep build:factory and review (#337)", async () => {
    expect(V7_SCHEMA).not.toBe(SCHEMA);
    expect(V7_SCHEMA).not.toMatch(/^ {2}(lane|can) +TEXT/m);
    const db = memory();
    await makeFactory(db, V7_SCHEMA, MIGRATIONS.filter((m) => m.version <= 7)).start();
    db.exec("INSERT INTO runners (name, token_hash) VALUES ('mac', ?)", ["h".repeat(64)]);
    db.exec("INSERT INTO tickets (title, body, spec_hash, created_seq, phase_seq) VALUES ('t', 'b', ?, 1, 1)", ["s".repeat(64)]);

    await makeFactory(db, V8_SCHEMA, MIGRATIONS.filter((m) => m.version <= 8)).start();
    expect(currentVersion(db)).toBe(8);
    expect(db.exec("SELECT lane FROM tickets")).toEqual([{ lane: "factory" }]);
    expect(db.exec("SELECT can FROM runners")).toEqual([{ can: '["build:factory","review"]' }]);
    verifySchema(db, V8_SCHEMA);
  });

  test("migration 9 upgrades a v8 database: its tickets are not hard (#368)", async () => {
    expect(V8_SCHEMA).not.toBe(SCHEMA);
    expect(V8_SCHEMA).not.toMatch(/^ {2}hard +INTEGER/m);
    const db = memory();
    await makeFactory(db, V8_SCHEMA, MIGRATIONS.filter((m) => m.version <= 8)).start();
    db.exec("INSERT INTO tickets (title, body, spec_hash, created_seq, phase_seq) VALUES ('t', 'b', ?, 1, 1)", ["s".repeat(64)]);

    await makeFactory(db, V9_SCHEMA, MIGRATIONS.filter((m) => m.version <= 9)).start();
    expect(currentVersion(db)).toBe(9);
    expect(db.exec("SELECT hard FROM tickets")).toEqual([{ hard: 0 }]);
    verifySchema(db, V9_SCHEMA);
  });

  test("migration 10 upgrades a v9 database: the doctor's door is there, shut, with no proposal (#406)", async () => {
    expect(V9_SCHEMA).not.toMatch(/door|proposals|doctor|Fix(Proposed|Checked|Step)|DoorSet/);
    const db = memory();
    await makeFactory(db, V9_SCHEMA, MIGRATIONS.filter((m) => m.version <= 9)).start();
    db.exec("INSERT INTO runners (name, token_hash) VALUES ('mac', ?)", ["h".repeat(64)]);
    db.exec("INSERT INTO tickets (title, body, spec_hash, created_seq, phase, park_reason, phase_seq) VALUES ('t', 'b', ?, 1, 'parked', 'budget-work', 1)", ["s".repeat(64)]);
    const was = db.exec("SELECT * FROM tickets");

    await makeFactory(db, V10_SCHEMA, MIGRATIONS.filter((m) => m.version <= 10)).start();
    expect(currentVersion(db)).toBe(10);
    verifySchema(db, V10_SCHEMA);
    expect(db.exec("SELECT * FROM tickets")).toEqual(was);
    expect(db.exec("SELECT door, door_streak FROM factory")).toEqual([{ door: "owner", door_streak: 0 }]);
    expect(db.exec("SELECT * FROM proposals")).toEqual([]);
    const f = makeFactory(db, SCHEMA, MIGRATIONS); // the latest code opens it
    await f.start();
    const e = { ts: 5, actor: "owner:leo", ticket_id: null, dedup: null } as const;
    expect(await f.submit({ ...e, kind: "DoorSet", payload: { open: true } })).toMatchObject({ actions: ["Door.Reopen"], rejected: null });
    expect(db.exec("SELECT door FROM factory")).toEqual([{ door: "open" }]);
  });

  // A v10 database holding the log, and the rows it left, of a factory that read main so.
  async function readMain(readings: readonly ("pass" | "fail" | "pending" | "error")[]) {
    const now = memory();
    const f = makeFactory(now);
    await f.start();
    const first = now.exec("SELECT * FROM factory")[0]!;
    for (const [i, ci] of readings.entries()) {
      await f.submit({ ts: i + 1, actor: "github", ticket_id: null, dedup: null, kind: "MainObserved", payload: { main_sha: String(i % 2).repeat(40), ci } });
    }
    const db = memory();
    await makeFactory(db, V10_SCHEMA, MIGRATIONS.filter((m) => m.version <= 10)).start();
    db.exec("DELETE FROM factory");
    for (const table of TABLES) {
      for (const { main_red: _, seats: _s, proposals_a_day: _p, after: _after, merged_over: _over, expects: _expects, ...row } of now.exec(`SELECT * FROM ${table} ORDER BY rowid`)) {
        db.exec(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
      }
    }
    expect(db.exec("SELECT COUNT(*) AS n FROM events")).toEqual([{ n: readings.length }]);
    return { db, first };
  }

  test.each([
    [["fail"], "red", 1], [["pass", "fail", "pending"], "unknown", 1], [["fail", "pending", "error", "pending"], "unknown", 1],
    [["fail", "pass"], "green", 0], [["fail", "pending", "pass", "pending"], "unknown", 0], [["pending"], "unknown", 0], [[], "unknown", 0],
  ] as const)("migration 11 upgrades a v10 database whose log read main %j (baseline %s) to main_red %i, as its rebuild has it (#406)", async (readings, baseline, main_red) => {
    expect(V10_SCHEMA).not.toBe(SCHEMA);
    expect(V10_SCHEMA).not.toContain("main_red");
    const { db, first } = await readMain(readings);
    expect(db.exec("SELECT baseline FROM factory")).toEqual([{ baseline }]);

    migrate(db, SCHEMA, 2_000);
    expect(currentVersion(db)).toBe(LATEST_MIGRATION);
    verifySchema(db, SCHEMA);
    expect(db.exec("SELECT baseline, main_red FROM factory")).toEqual([{ baseline, main_red }]);
    const fresh = memory();
    init(fresh, SCHEMA, { ...(first as unknown as FactoryRow), halted: false, main_red: false, seats: ["claude"] });
    rebuild(db, fresh, ENV);
    expect(dump(fresh)).toBe(dump(db));
  });

  test("migration 11 passes over a refused reading, and reads the log from its end without sorting it (#406)", async () => {
    const { db } = await readMain(["pass"]);
    db.exec("INSERT INTO events (ts, kind, actor, payload, rejected, config_hash) VALUES (9, 'MainObserved', 'github', '{\"ci\":\"fail\"}', 'invariant', 'c')");
    const update = MIGRATIONS.find((m) => m.version === 11)!.statements[1]!;
    const query = /\((SELECT .* LIMIT 1)\)/.exec(update)![1]!;
    expect(db.exec(`EXPLAIN QUERY PLAN ${query}`).map((r) => r.detail)).toEqual(["SCAN events"]); // by its key, newest first: no TEMP B-TREE
    migrate(db, SCHEMA, 2_000);
    expect(db.exec("SELECT main_red FROM factory")).toEqual([{ main_red: 0 }]);
  });

  test("migration 12 upgrades a v11 database: a review job has no listed head and no outside answer, a runner never asked, and OutsideReviewed is taken (T196)", async () => {
    expect(V11_SCHEMA).not.toMatch(/^ {2}(listed_head|outside|asked_at) |review_jobs|OutsideReviewed/m);
    const db = memory();
    await makeFactory(db, V11_SCHEMA, MIGRATIONS.filter((m) => m.version <= 11)).start();
    db.exec(`INSERT INTO runners (name, token_hash, can) VALUES ('outside', ?, '["check"]')`, ["h".repeat(64)]);
    db.exec("INSERT INTO tickets (title, body, spec_hash, created_seq, phase_seq, head_sha) VALUES ('t', 'b', ?, 1, 1, ?)", ["s".repeat(64), "a".repeat(40)]);
    db.exec("INSERT INTO jobs (ticket_id, kind, approval_no, cause, inputs, state, max_gen, created_seq) VALUES (1, 'review', 1, 'ci-passed', '{}', 'queued', 1, 1)");
    db.exec("UPDATE tickets SET phase = 'review', job_id = 1, approved = 1, approved_hash = spec_hash WHERE id = 1");
    const answer = "INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'OutsideReviewed', 'runner:1', '{}', ?)";
    expect(() => db.exec(answer, ["a".repeat(64)])).toThrow(ConstraintError);
    const was = { tickets: db.exec("SELECT * FROM tickets"), jobs: db.exec("SELECT * FROM jobs"), runners: db.exec("SELECT * FROM runners") };

    await makeFactory(db, V12_SCHEMA, MIGRATIONS.filter((m) => m.version <= 12)).start();
    expect(currentVersion(db)).toBe(12);
    verifySchema(db, V12_SCHEMA);
    expect(db.exec("SELECT * FROM tickets")).toEqual(was.tickets);
    expect(db.exec("SELECT * FROM jobs")).toEqual(was.jobs.map((j) => ({ ...j, listed_head: null, outside: "[]" })));
    expect(db.exec("SELECT * FROM runners")).toEqual(was.runners.map((r) => ({ ...r, asked_at: null })));
    expect(() => db.exec(answer, ["a".repeat(64)])).not.toThrow();
    expect(() => db.exec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1001, 'BogusKind', 'runner:1', '{}', ?)", ["a".repeat(64)])).toThrow(ConstraintError);
  });

  test("migration 13 upgrades a v12 database: each review job and approval is the seat claude's, and the rows are those today's code makes of the same history", async () => {
    const w = await new World().start(2);
    const [build, review, merge, stale] = [await w.create(), await w.create(), await w.create(), await w.create()];
    await w.approve(build);
    await w.toMerge(merge);
    for (const t of [review, stale]) {
      await w.approve(t);
      await w.lease(t);
      await w.push(t);
      await w.send("PrObserved", { ...w.github.pr(50 + t), ci: { sha: w.ticket(t).head_sha!, state: "pass", runs: [t] } }, "github");
    }
    await w.lease(stale);
    const other = "e".repeat(40);
    await w.send("PrObserved", { ...w.github.pr(50 + stale), head_sha: other, ci: { sha: other, state: "pending", runs: [] } }, "github");
    expect([build, review, merge, stale].map((t) => [w.ticket(t).phase, w.ticket(t).rev_fresh, w.ticket(t).rev_yes])).toEqual(
      [["build", [], []], ["review", ["claude"], []], ["merge", [], ["claude"]], ["review", [], []]]);

    const db = memory();
    await makeFactory(db, V12_SCHEMA, MIGRATIONS.filter((m) => m.version <= 12)).start();
    db.exec("DELETE FROM factory");
    db.transaction(() => {
      db.exec("PRAGMA defer_foreign_keys = ON");
      for (const table of TABLES) {
        for (const { seats: _, seat: __, rev_open: ___, paused_since: ____, built_by: _____, proposals_a_day: ______, after: _after, merged_over: _over, expects: _expects, rev_fresh, rev_yes, ...now } of w.db.exec(`SELECT * FROM ${table} ORDER BY rowid`)) {
          const row = table === "tickets" ? { ...now, rev_ok: rev_yes === "[]" ? 0 : 1, job_fresh: rev_fresh === "[]" ? now.job_fresh! : 1 } : now;
          db.exec(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
        }
      }
    });
    migrate(db, V13_SCHEMA, 2_000, MIGRATIONS.filter((m) => m.version <= 13));
    expect(currentVersion(db)).toBe(13);
    for (const table of ["factory", "tickets", "jobs"]) {
      expect(db.exec(`SELECT * FROM ${table} ORDER BY id`)).toEqual(w.db.exec(`SELECT * FROM ${table} ORDER BY id`).map(({ built_by: _, proposals_a_day: __, after: _after, merged_over: _over, expects: _expects, ...row }) => row));
    }
  });

  test("migration 14 upgrades a v13 database: its rows stay as they are, and SeatsSet is taken (T204)", async () => {
    expect(V13_SCHEMA).not.toMatch(/SeatsSet/);
    const db = memory();
    await makeFactory(db, V13_SCHEMA, MIGRATIONS.filter((m) => m.version <= 13)).start();
    expect(currentVersion(db)).toBe(13);
    verifySchema(db, V13_SCHEMA);
    const set = "INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'SeatsSet', 'owner:leo', '{\"seats\":[\"claude\"]}', ?)";
    expect(() => db.exec(set, ["a".repeat(64)])).toThrow(ConstraintError);
    const was = Object.fromEntries(TABLES.map((t) => [t, db.exec(`SELECT * FROM ${t} ORDER BY rowid`)]));

    await makeFactory(db, V14_SCHEMA, MIGRATIONS.filter((m) => m.version <= 14)).start();
    expect(currentVersion(db)).toBe(14);
    verifySchema(db, V14_SCHEMA);
    for (const t of TABLES) expect(db.exec(`SELECT * FROM ${t} ORDER BY rowid`)).toEqual(was[t]);
    expect(() => db.exec(set, ["a".repeat(64)])).not.toThrow();
    expect(() => db.exec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1001, 'BogusKind', 'owner:leo', '{}', ?)", ["a".repeat(64)])).toThrow(ConstraintError);
  });

  test("migration 15 upgrades a v14 database: its rows stay as they are, and SeatReported is taken", async () => {
    expect(V14_SCHEMA).not.toMatch(/SeatReported/);
    expect(V14_SCHEMA).toMatch(/'SeatsSet'\)/);
    const db = memory();
    await makeFactory(db, V14_SCHEMA, MIGRATIONS.filter((m) => m.version <= 14)).start();
    expect(currentVersion(db)).toBe(14);
    verifySchema(db, V14_SCHEMA);
    const answer = "INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'SeatReported', 'runner:1', '{}', ?)";
    expect(() => db.exec(answer, ["a".repeat(64)])).toThrow(ConstraintError);
    const was = Object.fromEntries(TABLES.map((t) => [t, db.exec(`SELECT * FROM ${t} ORDER BY rowid`)]));

    await makeFactory(db, V15_SCHEMA, MIGRATIONS.filter((m) => m.version <= 15)).start();
    expect(currentVersion(db)).toBe(15);
    verifySchema(db, V15_SCHEMA);
    for (const t of TABLES) expect(db.exec(`SELECT * FROM ${t} ORDER BY rowid`)).toEqual(was[t]);
    expect(() => db.exec(answer, ["a".repeat(64)])).not.toThrow();
    expect(() => db.exec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1001, 'BogusKind', 'runner:1', '{}', ?)", ["a".repeat(64)])).toThrow(ConstraintError);
  });

  test("migration 16 upgrades a v15 database: its rows stay as they are, and faults.class takes no-review (T206)", async () => {
    expect(V15_SCHEMA).not.toBe(SCHEMA);
    expect(V15_SCHEMA).not.toContain("no-review");
    const db = memory();
    await makeFactory(db, V15_SCHEMA, MIGRATIONS.filter((m) => m.version <= 15)).start();
    expect(currentVersion(db)).toBe(15);
    verifySchema(db, V15_SCHEMA);
    db.exec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'TicketCreated', 'owner:leo', '{}', ?)", ["a".repeat(64)]);
    db.exec("INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('stuck', 'T1', '{}', 1)");
    const fault = "INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('no-review', 'review:instinct', '{}', 1)";
    expect(() => db.exec(fault)).toThrow(ConstraintError);
    expect(() => db.exec("UPDATE faults SET class = 'no-review'")).toThrow(ConstraintError);
    const was = Object.fromEntries(TABLES.map((t) => [t, db.exec(`SELECT * FROM ${t} ORDER BY rowid`)]));

    await makeFactory(db, V16_SCHEMA, MIGRATIONS.filter((m) => m.version <= 16)).start();
    expect(currentVersion(db)).toBe(16);
    verifySchema(db, V16_SCHEMA);
    for (const t of TABLES) expect(db.exec(`SELECT * FROM ${t} ORDER BY rowid`)).toEqual(was[t]);
    expect(() => db.exec(fault)).not.toThrow();
    expect(() => db.exec("UPDATE faults SET class = 'bogus'")).toThrow(ConstraintError);
  });

  test("migration 17 upgrades a v16 database: its rows stay as they are, no runner is paused, and PauseSet is taken (T282)", async () => {
    expect(V16_SCHEMA).not.toBe(SCHEMA);
    expect(V16_SCHEMA).not.toMatch(/paused_since|PauseSet/);
    const db = memory();
    await makeFactory(db, V16_SCHEMA, MIGRATIONS.filter((m) => m.version <= 16)).start();
    expect(currentVersion(db)).toBe(16);
    verifySchema(db, V16_SCHEMA);
    db.exec("INSERT INTO runners (name, token_hash, limited, limited_since) VALUES ('r1', ?, 1, 500)", ["h".repeat(64)]);
    db.exec(`INSERT INTO runners (name, token_hash, can) VALUES ('outside', ?, '["check"]')`, ["i".repeat(64)]);
    const pause = "INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'PauseSet', 'owner:leo', '{\"runner\":1,\"paused\":true}', ?)";
    expect(() => db.exec(pause, ["a".repeat(64)])).toThrow(ConstraintError);
    const was = Object.fromEntries(TABLES.map((t) => [t, db.exec(`SELECT * FROM ${t} ORDER BY rowid`)]));
    expect(was.runners).toHaveLength(2);

    await makeFactory(db, V17_SCHEMA, MIGRATIONS.filter((m) => m.version <= 17)).start();
    expect(currentVersion(db)).toBe(17);
    verifySchema(db, V17_SCHEMA);
    for (const t of TABLES) {
      expect(db.exec(`SELECT * FROM ${t} ORDER BY rowid`)).toEqual(t === "runners" ? was[t]!.map((r) => ({ ...r, paused_since: null })) : was[t]);
    }
    expect(() => db.exec(pause, ["a".repeat(64)])).not.toThrow();
    expect(() => db.exec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1001, 'BogusKind', 'owner:leo', '{}', ?)", ["a".repeat(64)])).toThrow(ConstraintError);
  });

  test("migration 18 upgrades a v17 database: its rows stay as they are, and no head has a builder, so no review is refused (T280)", async () => {
    expect(V17_SCHEMA).not.toBe(SCHEMA);
    expect(V17_SCHEMA).not.toMatch(/built_by/);
    const db = memory();
    await makeFactory(db, V17_SCHEMA, MIGRATIONS.filter((m) => m.version <= 17)).start();
    expect(currentVersion(db)).toBe(17);
    verifySchema(db, V17_SCHEMA);
    db.exec("INSERT INTO runners (name, token_hash) VALUES ('r1', ?)", ["h".repeat(64)]);
    db.exec("INSERT INTO tickets (title, body, spec_hash, created_seq, phase_seq, pr, pr_number, head_sha) VALUES ('a', 'b', 'h', 1, 1, 'open', 7, ?)", ["c".repeat(40)]);
    db.exec("INSERT INTO tickets (title, body, spec_hash, created_seq, phase_seq) VALUES ('d', 'e', 'i', 2, 2)");
    const was = Object.fromEntries(TABLES.map((t) => [t, db.exec(`SELECT * FROM ${t} ORDER BY rowid`)]));
    expect(was.tickets).toHaveLength(2);

    await makeFactory(db, V18_SCHEMA, MIGRATIONS.filter((m) => m.version <= 18)).start();
    expect(currentVersion(db)).toBe(18);
    verifySchema(db, V18_SCHEMA);
    for (const t of TABLES) {
      expect(db.exec(`SELECT * FROM ${t} ORDER BY rowid`)).toEqual(t === "tickets" ? was[t]!.map((r) => ({ ...r, built_by: null })) : was[t]);
    }
  });

  test("migration 19 upgrades a v18 database: its rows stay as they are, the doctor has 3 proposals a day, and only a whole number from 1 to 12 is taken (T366)", async () => {
    expect(V18_SCHEMA).not.toBe(SCHEMA);
    expect(V18_SCHEMA).not.toMatch(/proposals_a_day/);
    const db = memory();
    await makeFactory(db, V18_SCHEMA, MIGRATIONS.filter((m) => m.version <= 18)).start();
    expect(currentVersion(db)).toBe(18);
    verifySchema(db, V18_SCHEMA);
    db.exec("INSERT INTO runners (name, token_hash) VALUES ('r1', ?)", ["h".repeat(64)]);
    db.exec("INSERT INTO tickets (title, body, spec_hash, created_seq, phase_seq) VALUES ('a', 'b', 'h', 1, 1)");
    db.exec("UPDATE factory SET door = 'open', door_streak = 1");
    const was = Object.fromEntries(TABLES.map((t) => [t, db.exec(`SELECT * FROM ${t} ORDER BY rowid`)]));

    await makeFactory(db, V19_SCHEMA, MIGRATIONS.filter((m) => m.version <= 19)).start();
    expect(currentVersion(db)).toBe(19);
    verifySchema(db, V19_SCHEMA);
    for (const t of TABLES) {
      expect(db.exec(`SELECT * FROM ${t} ORDER BY rowid`)).toEqual(t === "factory" ? was[t]!.map((r) => ({ ...r, proposals_a_day: 3 })) : was[t]);
    }
    for (const bad of [0, 13, 2.5, null]) expect(() => db.exec("UPDATE factory SET proposals_a_day = ?", [bad]), String(bad)).toThrow(ConstraintError);
    for (const good of [1, 12]) db.exec("UPDATE factory SET proposals_a_day = ?", [good]);
    expect(db.exec("SELECT proposals_a_day FROM factory")).toEqual([{ proposals_a_day: 12 }]);
  });

  test("a v18 log replays with 3 proposals a day, and after migration 19 the owner sets the number (T366)", async () => {
    const db = memory();
    await makeFactory(db, V18_SCHEMA, MIGRATIONS.filter((m) => m.version <= 18)).start();
    const f = makeFactory(db);
    await f.start();
    const e = { ts: 5, actor: "owner:leo", ticket_id: null, dedup: null } as const;
    expect(await f.submit({ ...e, kind: "DoorSet", payload: { proposals_a_day: 3 } })).toMatchObject({ actions: [], rejected: "not-enabled" });
    expect(await f.submit({ ...e, kind: "DoorSet", payload: { proposals_a_day: 5 } })).toMatchObject({ actions: ["Door.SetCap"], rejected: null });
    expect(db.exec("SELECT proposals_a_day FROM factory")).toEqual([{ proposals_a_day: 5 }]);
    const fresh = memory();
    init(fresh, SCHEMA, { ...(db.exec("SELECT * FROM factory")[0] as unknown as FactoryRow), halted: false, main_red: false, seats: ["claude"], proposals_a_day: 3 });
    rebuild(db, fresh, ENV);
    expect(dump(fresh)).toBe(dump(db));
  });

  test("a v17 log in which a runner reviewed its own build rebuilds after migration 18, and from then the builder is refused its review (T280)", async () => {
    // v17's code knew no builder: runner 1 builds the head, and takes its review.
    const w = await new World().start(2);
    const t = await w.create();
    await w.approve(t);
    await w.lease(t, 1);
    await w.push(t);
    w.db.exec("UPDATE tickets SET built_by = NULL"); // what the v17 code wrote
    await w.ciPass(t);
    await w.lease(t, 1);
    expect(w.state.jobs[w.ticket(t).job_id!]).toMatchObject({ kind: "review", state: "leased", runner_id: 1 });
    await w.review(t, "approve");
    expect(w.ticket(t)).toMatchObject({ phase: "merge", built_by: null });

    const db = memory();
    await makeFactory(db, V17_SCHEMA, MIGRATIONS.filter((m) => m.version <= 17)).start();
    db.exec("DELETE FROM factory");
    db.transaction(() => {
      db.exec("PRAGMA defer_foreign_keys = ON");
      for (const table of TABLES) {
        for (const { built_by: _, proposals_a_day: __, after: _after, merged_over: _over, expects: _expects, ...row } of w.db.exec(`SELECT * FROM ${table} ORDER BY rowid`)) {
          db.exec(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
        }
      }
    });
    const up = new World(db);
    up.clock.t = w.clock.now() + 60_000;
    await up.start(0);
    expect(db.exec("SELECT applied_at FROM schema_migrations WHERE version = 18")).toEqual([{ applied_at: up.clock.now() }]);
    for (const table of ["tickets", "jobs"]) expect(db.exec(`SELECT * FROM ${table} ORDER BY id`)).toEqual(w.db.exec(`SELECT * FROM ${table} ORDER BY id`));

    const rebuilt = async () => {
      const fresh = memory();
      const clock = new VirtualClock();
      await new Factory(fresh, { schema: SCHEMA, env: ENV, github: new FakeGitHub(), alerts: new FakeAlerts(clock), clock, config_hash: "c".repeat(64) }, () => Promise.resolve()).start();
      rebuild(db, fresh, ENV);
      for (const table of ["tickets", "jobs"]) expect(fresh.exec(`SELECT * FROM ${table} ORDER BY id`)).toEqual(db.exec(`SELECT * FROM ${table} ORDER BY id`));
    };
    await rebuilt();

    // A build after the upgrade: its runner is refused the review, and the other takes it.
    const u = await up.create();
    await up.approve(u);
    await up.lease(u, 1);
    await up.push(u);
    await up.ciPass(u);
    expect(up.ticket(u)).toMatchObject({ phase: "review", built_by: 1 });
    await up.lease(u, 1);
    expect(up.events().at(-1)).toMatchObject({ kind: "LeaseGranted", rejected: "not-enabled" });
    expect(up.state.jobs[up.ticket(u).job_id!]).toMatchObject({ kind: "review", state: "queued" });
    await up.lease(u, 2);
    expect(up.state.jobs[up.ticket(u).job_id!]).toMatchObject({ kind: "review", state: "leased", runner_id: 2 });
    await rebuilt();
  });

  test("migration 20 upgrades a v19 database: no ticket names an earlier one, and faults.class takes after (T341)", async () => {
    const db = memory();
    await makeFactory(db, V19_SCHEMA, MIGRATIONS.filter((m) => m.version <= 19)).start();
    expect(currentVersion(db)).toBe(19);
    verifySchema(db, V19_SCHEMA);
    db.exec("INSERT INTO tickets (title, body, spec_hash, created_seq, phase_seq) VALUES ('a', 'b', 'h', 1, 1), ('c', 'd', 'i', 2, 2)");
    const was = db.exec("SELECT * FROM tickets ORDER BY id");
    const fault = "INSERT INTO faults (class, subject, raised_seq, detail) VALUES ('after', 'T2', 1, '{}')";
    expect(() => db.exec(fault)).toThrow(ConstraintError);

    await makeFactory(db, V20_SCHEMA, MIGRATIONS.filter((m) => m.version <= 20)).start();
    expect(currentVersion(db)).toBe(20);
    verifySchema(db, V20_SCHEMA);
    expect(db.exec("SELECT * FROM tickets ORDER BY id")).toEqual(was.map((r) => ({ ...r, after: "[]", merged_over: null })));
    expect(() => db.exec(fault)).not.toThrow();
    expect(db.exec("SELECT class, subject FROM faults")).toEqual([{ class: "after", subject: "T2" }]);
  });

  test("a v19 merge rebuilds without merged_over, and a merge after migration 20 keeps it (T341)", async () => {
    const merge = async (w: World) => {
      const main = w.github.main;
      await w.send("MainObserved", main, "github");
      const t = await w.create();
      await w.toMerging(t);
      await w.alarm();
      expect(w.ticket(t)).toMatchObject({ phase: "merged", merged_over: main.main_sha });
      return t;
    };

    const w = await new World().start(2);
    const t = await merge(w);
    const db = memory();
    await makeFactory(db, V19_SCHEMA, MIGRATIONS.filter((m) => m.version <= 19)).start();
    db.exec("DELETE FROM factory");
    db.transaction(() => {
      db.exec("PRAGMA defer_foreign_keys = ON");
      for (const table of TABLES) {
        for (const { after: _after, merged_over: _over, expects: _expects, ...row } of w.db.exec(`SELECT * FROM ${table} ORDER BY rowid`)) {
          db.exec(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
        }
      }
    });

    const up = new World(db);
    up.clock.t = w.clock.now() + 60_000;
    await up.start(0);
    expect(up.ticket(t)).toMatchObject({ phase: "merged", merged_over: null });
    const rebuilt = async () => {
      const fresh = memory();
      await makeFactory(fresh).start();
      rebuild(db, fresh, ENV);
      for (const table of ["tickets", "jobs"]) expect(fresh.exec(`SELECT * FROM ${table} ORDER BY id`)).toEqual(db.exec(`SELECT * FROM ${table} ORDER BY id`));
    };
    await rebuilt();

    await merge(up);
    await rebuilt();
  });

  test("migration 21 upgrades a v20 database: no ticket expects anything, its log rebuilds, and an expect is kept as a list (T352)", async () => {
    expect(V20_SCHEMA).not.toBe(SCHEMA);
    expect(V20_SCHEMA).not.toMatch(/expects/);
    const w = await new World().start(1);
    const [built, idle] = [await w.create(), await w.create()];
    await w.approve(built);
    const db = memory();
    await makeFactory(db, V20_SCHEMA, MIGRATIONS.filter((m) => m.version <= 20)).start();
    expect(currentVersion(db)).toBe(20);
    verifySchema(db, V20_SCHEMA);
    db.exec("DELETE FROM factory");
    db.transaction(() => {
      db.exec("PRAGMA defer_foreign_keys = ON");
      for (const table of TABLES) {
        for (const { expects: _expects, ...row } of w.db.exec(`SELECT * FROM ${table} ORDER BY rowid`)) {
          db.exec(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
        }
      }
    });
    const was = Object.fromEntries(TABLES.map((t) => [t, db.exec(`SELECT * FROM ${t} ORDER BY rowid`)]));

    const up = new World(db);
    up.clock.t = w.clock.now() + 60_000;
    await up.start(0);
    expect(currentVersion(db)).toBe(LATEST_MIGRATION);
    verifySchema(db, SCHEMA);
    for (const t of TABLES) {
      expect(db.exec(`SELECT * FROM ${t} ORDER BY rowid`)).toEqual(t === "tickets" ? was[t]!.map((r) => ({ ...r, expects: "[]" })) : was[t]);
    }
    expect([built, idle].map((t) => up.ticket(t).expects)).toEqual([[], []]);
    const rebuilt = async () => {
      const fresh = memory();
      await makeFactory(fresh).start();
      rebuild(db, fresh, ENV);
      for (const table of ["tickets", "jobs"]) expect(fresh.exec(`SELECT * FROM ${table} ORDER BY id`)).toEqual(db.exec(`SELECT * FROM ${table} ORDER BY id`));
    };
    await rebuilt();

    const expects = [{ path: "core/step.ts", text: "export const MAX_AFTER = 8;" }, { path: "server/schema.sql", text: null }];
    expect(await up.send("TicketEdited", { ticket: idle, version: 1, title: up.ticket(idle).title, body: "b", expects })).toMatchObject({ actions: ["Edit"], rejected: null });
    expect(up.ticket(idle).expects).toEqual(expects);
    expect(db.exec("SELECT expects FROM tickets WHERE id = ?", [idle])).toEqual([{ expects: JSON.stringify(expects) }]);
    await rebuilt();
  });

  test("migration 22 upgrades a v21 database: its rows stay as they are, faults.class takes flaky-test, and ci_failures serves the read of failed CI readings (T443)", async () => {
    expect(V21_SCHEMA).not.toBe(SCHEMA);
    expect(V21_SCHEMA).not.toMatch(/flaky-test|ci_failures/);
    const db = memory();
    await makeFactory(db, V21_SCHEMA, MIGRATIONS.filter((m) => m.version <= 21)).start();
    expect(currentVersion(db)).toBe(21);
    verifySchema(db, V21_SCHEMA);
    const event = (ts: number, kind: string, payload: object, rejected: string | null = null) =>
      db.exec("INSERT INTO events (ts, kind, actor, payload, rejected, config_hash) VALUES (?, ?, 'github', ?, ?, ?)", [ts, kind, JSON.stringify(payload), rejected, "a".repeat(64)]);
    const seqs = (rows: { seq?: unknown }[]) => rows.map((r) => r.seq);
    const last = () => db.exec("SELECT MAX(seq) AS seq FROM events")[0]!.seq;
    event(1000, "PrObserved", { ticket: 1, ci: { state: "fail", failed_in: ["scripts/deploy/rollback.test.ts"] } });
    const failed = last();
    event(1100, "PrObserved", { ticket: 1, ci: { state: "pass" } });
    event(1200, "PrObserved", { ticket: 2, ci: { state: "fail" } }, "invariant");
    event(1300, "PrObserved", { ticket: 2, ci: { state: "fail" } });
    const later = last();
    event(1400, "MainObserved", { main_sha: "b".repeat(40), ci: "fail" });
    db.exec("INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('stuck', 'T1', '{}', 1)");
    const fault = "INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('flaky-test', 'scripts/deploy/rollback.test.ts', '{}', 1)";
    expect(() => db.exec(fault)).toThrow(ConstraintError);
    expect(() => db.exec("UPDATE faults SET class = 'flaky-test'")).toThrow(ConstraintError);
    const was = Object.fromEntries(TABLES.map((t) => [t, db.exec(`SELECT * FROM ${t} ORDER BY rowid`)]));
    expect(was.events).toHaveLength(5);

    await makeFactory(db, SCHEMA, MIGRATIONS).start();
    expect(currentVersion(db)).toBe(22);
    expect(LATEST_MIGRATION).toBe(22);
    verifySchema(db, SCHEMA);
    for (const t of TABLES) expect(db.exec(`SELECT * FROM ${t} ORDER BY rowid`)).toEqual(was[t]);
    expect(() => db.exec(fault)).not.toThrow();
    expect(() => db.exec("UPDATE faults SET class = 'bogus'")).toThrow(ConstraintError);

    const read = "SELECT seq FROM events WHERE kind = 'PrObserved' AND rejected IS NULL AND json_extract(payload, '$.ci.state') = 'fail' AND ts >= ? ORDER BY ts, seq";
    expect(db.exec(`EXPLAIN QUERY PLAN ${read}`, [0]).map((r) => r.detail)).toEqual(["SEARCH events USING INDEX ci_failures (ts>?)"]);
    expect(db.exec("SELECT SUM(ncell) AS n FROM dbstat WHERE name = 'ci_failures'")).toEqual([{ n: 2 }]);
    expect(seqs(db.exec(read, [0]))).toEqual([failed, later]);
    expect(seqs(db.exec(read, [1300]))).toEqual([later]);
    event(1500, "PrObserved", { ticket: 3, ci: { state: "fail" } });
    const third = last();
    expect(seqs(db.exec(read, [0]))).toEqual([failed, later, third]);
  });
});
