// Schema migrations (issue #136, design §8).
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { Factory } from "./do.ts";
import { exportIncremental, restoreFromExport, type ObjectBucket } from "./export.ts";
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
import { init } from "./store.ts";
import { SCHEMA, memory } from "./test/harness.ts";
import { ENV, FakeAlerts, FakeGitHub, VirtualClock } from "./test/world.ts";

const SCHEMA_1544857 = readFileSync(new URL("./test/schema-1544857.sql", import.meta.url), "utf8");

function makeFactory(db: ReturnType<typeof memory>, schema = SCHEMA, migrations: readonly Migration[] = MIGRATIONS) {
  const clock = new VirtualClock();
  return new Factory(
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
}

function fakeBucket(): ObjectBucket {
  const store = new Map<string, string>();
  return {
    get: async (key) => store.get(key) ?? null,
    put: async (key, body) => { store.set(key, body); },
    list: async (prefix) => [...store.keys()].filter((k) => k.startsWith(prefix)).sort(),
  };
}

describe("schema migrations (#136)", () => {
  test("brings a database created from the 1544857 schema forward to match a fresh schema.sql database", async () => {
    const legacy = memory();
    init(legacy, SCHEMA_1544857, {
      id: 1,
      halted: false,
      halt_reason: null,
      halt_seq: null,
      main_sha: null,
      main_seen_at: null,
      baseline_sha: null,
      baseline: "unknown",
      next_token: 1,
      config_hash: "a".repeat(64),
      tick_at: 1_000,
    });
    // Seed an existing event + fault rows (with all columns populated) to prove migration 1
    // preserves whole rows and sqlite_sequence while rebuilding `faults`.
    legacy.exec(
      "INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'FaultRaised', 'timer', '{}', ?)",
      ["a".repeat(64)],
    );
    legacy.exec(
      "INSERT INTO faults (class, subject, detail, raised_seq, acked_seq, resolved_seq, notified_at, notify_count, issue_number) VALUES ('parked', 'T1', '{\"ticket\":1}', 1, 1, 2, 1500, 3, 42)",
    );
    legacy.exec(
      "INSERT INTO faults (class, subject, detail, raised_seq, notified_at, notify_count, issue_number) VALUES ('stuck', 'T2', '{\"ticket\":2}', 1, 1600, 1, 43)",
    );
    expect(currentVersion(legacy)).toBe(0);
    const beforeFaults = legacy.exec("SELECT * FROM faults ORDER BY id");
    const beforeEvents = legacy.exec("SELECT * FROM events ORDER BY seq");
    const beforeSeq = legacy.exec("SELECT * FROM sqlite_sequence ORDER BY name");

    await makeFactory(legacy).start();

    expect(currentVersion(legacy)).toBe(LATEST_MIGRATION);
    // Whole rows of faults, events, and sqlite_sequence are preserved byte-for-byte.
    expect(legacy.exec("SELECT * FROM faults ORDER BY id")).toEqual(beforeFaults);
    expect(legacy.exec("SELECT * FROM events ORDER BY seq")).toEqual(beforeEvents);
    expect(legacy.exec("SELECT * FROM sqlite_sequence ORDER BY name")).toEqual(beforeSeq);
    // New 'config-mismatch' class is accepted after migration 1.
    legacy.exec(
      "INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('config-mismatch', 'R1', '{}', 2)",
    );

    // Both new indexes exist and full schema matches a fresh database created from schema.sql.
    const migratedObjects = readSchemaObjects(legacy);
    expect(migratedObjects.has("index:account_reports")).toBe(true);
    expect(migratedObjects.has("index:live_notify")).toBe(true);

    const fresh = memory();
    await makeFactory(fresh).start();
    expect(currentVersion(fresh)).toBe(LATEST_MIGRATION);
    expect(migratedObjects).toEqual(readSchemaObjects(fresh));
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

  test("refuses to start on a database marked with a newer schema version than the code knows", async () => {
    const db = memory();
    await makeFactory(db).start();
    db.exec("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [LATEST_MIGRATION + 1, 2_000]);

    await expect(makeFactory(db).start()).rejects.toThrow(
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

  test("restoring an export stamps schema_migrations so a non-idempotent migration does not re-run (#165)", async () => {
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

    const bucket = fakeBucket();
    await exportIncremental(src, bucket, 2_000);

    // Default schema restore + factory start.
    const restored = memory();
    await restoreFromExport(bucket, restored, SCHEMA, ENV);
    expect(currentVersion(restored)).toBe(LATEST_MIGRATION);
    await makeFactory(restored).start();
    expect(currentVersion(restored)).toBe(LATEST_MIGRATION);

    // With a hypothetical migration that cannot run twice (ADD COLUMN), restoring into an empty DB
    // built from the matching schema must already be stamped so starting the factory does not re-run it.
    const schemaWithZz = SCHEMA.replace(
      "  version       TEXT\n);",
      "  version       TEXT,\n  zz            TEXT\n);",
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

    const restoredZz = memory();
    await restoreFromExport(bucket, restoredZz, schemaWithZz, ENV, migrationsWithZz);
    expect(currentVersion(restoredZz)).toBe(LATEST_MIGRATION + 1);
    await expect(makeFactory(restoredZz, schemaWithZz, migrationsWithZz).start()).resolves.toBeUndefined();
    expect(currentVersion(restoredZz)).toBe(LATEST_MIGRATION + 1);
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
      "CREATE INDEX idx_ev ON events (seq); DELETE FROM events",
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

    // Creating an index on events is allowed.
    expect(() => assertNoEventsRewrite("CREATE INDEX idx_ev ON events (seq)")).not.toThrow();
    expect(() => assertNoEventsRewrite("/* c */ CREATE INDEX IF NOT EXISTS idx_ev ON events (seq) WHERE rejected IS NULL;")).not.toThrow();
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

  test("upgrades an unversioned post-#146 database that already contains an export-failed fault row", async () => {
    const db = memory();
    // Simulate a database created on main after #146/#147 (before schema_migrations existed).
    await makeFactory(db).start();
    db.exec("DROP TABLE schema_migrations");
    db.exec(
      "INSERT INTO events (ts, kind, actor, payload, actions, config_hash) VALUES (1000, 'FaultRaised', 'system', '{}', '[]', ?)",
      ["h".repeat(64)],
    );
    db.exec(
      "INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('export-failed', 'export', '{\"error\":\"R2 down\"}', 1)",
    );

    await expect(makeFactory(db).start()).resolves.toBeUndefined();
    expect(currentVersion(db)).toBe(LATEST_MIGRATION);
    expect(db.exec("SELECT class, subject FROM faults")).toEqual([{ class: "export-failed", subject: "export" }]);
  });

  test("migration 5 upgrades a version-4 database: its faults kept, token-leak accepted (#116)", async () => {
    // schema.sql as it was at version 4: no token-leak class.
    const schema4 = SCHEMA.replace(", 'token-leak'))", "))");
    expect(schema4).not.toBe(SCHEMA);
    const db = memory();
    init(db, SCHEMA_1544857, {
      id: 1, halted: false, halt_reason: null, halt_seq: null, main_sha: null, main_seen_at: null, baseline_sha: null,
      baseline: "unknown", next_token: 1, config_hash: "a".repeat(64), tick_at: 1_000,
    });
    migrate(db, schema4, 1_000, MIGRATIONS.slice(0, 4));
    expect(currentVersion(db)).toBe(4);
    db.exec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'FaultRaised', 'timer', '{}', ?)", ["a".repeat(64)]);
    // An open fault, alerted twice; an acknowledged and resolved one; one never alerted: every column set somewhere.
    db.exec(`INSERT INTO faults (id, class, subject, detail, raised_seq, acked_seq, resolved_seq, notified_at, notify_count, issue_number) VALUES
      (3, 'export-failed', 'factory', '{"error":"R2 down"}', 1, NULL, NULL, 1500, 2, 41),
      (7, 'merged-outside', 'T4', '{"ticket":4,"pr":57}', 1, 1, 1, 1200, 5, 42),
      (9, 'stuck', 'T5', '{"ticket":5,"phase":"ci"}', 1, NULL, NULL, NULL, 0, NULL)`);
    const before = db.exec("SELECT * FROM faults ORDER BY id");
    expect(() => db.exec("INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('token-leak', 'J1', '{}', 1)")).toThrow();

    await makeFactory(db).start();
    expect(currentVersion(db)).toBe(5);
    expect(db.exec("SELECT * FROM faults ORDER BY id")).toEqual(before);
    // The next id follows the largest kept one, as AUTOINCREMENT promised before.
    db.exec("INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('stuck', 'T6', '{}', 1)");
    expect(db.exec("SELECT MAX(id) AS id FROM faults")).toEqual([{ id: 10 }]);
    db.exec("INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('token-leak', 'J1', '{\"job\":1,\"ticket\":1,\"runner\":1}', 1)");
  });
});
