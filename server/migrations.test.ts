// Schema migrations (issue #136, design §8).
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { Factory } from "./do.ts";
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

function makeFactory(db: ReturnType<typeof memory>, schema = SCHEMA) {
  const clock = new VirtualClock();
  return new Factory(
    db,
    {
      schema,
      env: ENV,
      github: new FakeGitHub(),
      alerts: new FakeAlerts(clock),
      clock,
      config_hash: "a".repeat(64),
    },
    () => Promise.resolve(),
  );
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
    // Seed an existing event + fault row to prove migration 1 preserves data while rebuilding `faults`.
    legacy.exec(
      "INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'FaultRaised', 'timer', '{}', ?)",
      ["a".repeat(64)],
    );
    legacy.exec(
      "INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('parked', 'T1', '{\"ticket\":1}', 1)",
    );
    expect(currentVersion(legacy)).toBe(0);

    await makeFactory(legacy).start();

    expect(currentVersion(legacy)).toBe(LATEST_MIGRATION);
    // Existing row survived migration 1 and new 'config-mismatch' class is accepted.
    const kept = legacy.exec("SELECT class, subject FROM faults WHERE subject = 'T1'");
    expect(kept).toEqual([{ class: "parked", subject: "T1" }]);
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

  test("rejects any migration statement that rewrites the append-only events table", () => {
    expect(() => assertNoEventsRewrite("UPDATE events SET payload = '{}'")).toThrow(/may not rewrite the events table/);
    expect(() => assertNoEventsRewrite("DELETE FROM events WHERE seq = 1")).toThrow(/may not rewrite the events table/);
    expect(() => assertNoEventsRewrite("DROP TABLE events")).toThrow(/may not rewrite the events table/);
    expect(() => assertNoEventsRewrite("ALTER TABLE events ADD COLUMN foo TEXT")).toThrow(/may not rewrite the events table/);
    // Creating an index on events is allowed.
    expect(() => assertNoEventsRewrite("CREATE INDEX idx_ev ON events (seq)")).not.toThrow();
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
