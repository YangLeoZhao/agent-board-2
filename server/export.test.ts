import { describe, expect, test } from "vitest";
import { sha256Hex } from "./auth.ts";
import {
  ReadOnlySqlError,
  assertReadOnlySql,
  exportIncremental,
  r2Bucket,
  restoreFromExport,
  runReadOnlySql,
  type ObjectBucket,
  type R2Like,
} from "./export.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import { SCHEMA, dump, memory } from "./test/harness.ts";
import { World } from "./test/world.ts";

class MemoryBucket implements ObjectBucket {
  readonly objects = new Map<string, string>();
  readonly puts: string[] = [];

  async get(key: string): Promise<string | null> {
    return this.objects.get(key) ?? null;
  }

  async put(key: string, body: string): Promise<void> {
    this.puts.push(key);
    this.objects.set(key, body);
  }

  async list(prefix: string): Promise<readonly string[]> {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

describe("export and restore (issue #24)", () => {
  test("append-only incremental export is restartable and restores into an empty DB with identical tables (including UNLOGGED columns)", async () => {
    const w = await new World().start();
    const bucket = new MemoryBucket();

    const t1 = await w.create();
    await w.approve(t1);
    await w.lease(t1);
    await w.push(t1);
    await w.alarm();

    // First export captures events 1..N plus UNLOGGED columns.
    const r1 = await exportIncremental(w.db, bucket, w.clock.now());
    expect(r1.from_seq).toBe(0);
    expect(r1.exported_events).toBeGreaterThan(0);
    expect(r1.chunk_key).toMatch(/^events\/000000000001-\d{12}\.ndjson$/);
    const firstChunkBody = bucket.objects.get(r1.chunk_key!)!;

    // Second export with no new events writes no new event chunk.
    const r2 = await exportIncremental(w.db, bucket, w.clock.now() + 1000);
    expect(r2.exported_events).toBe(0);
    expect(r2.chunk_key).toBeNull();

    // More activity (including a fault raised & notified -> UNLOGGED fault columns + done effects).
    await w.send("Halted", { reason: "baseline", note: null });
    await w.alarm();

    // Simulate crash where state.json was lost: export recovers last_seq from existing event chunks.
    bucket.objects.delete("state.json");
    const r3 = await exportIncremental(w.db, bucket, w.clock.now());
    expect(r3.from_seq).toBe(r1.last_seq);
    expect(r3.exported_events).toBeGreaterThan(0);
    expect(r3.chunk_key).not.toBe(r1.chunk_key);
    // Append-only: first chunk was never overwritten.
    expect(bucket.objects.get(r1.chunk_key!)).toBe(firstChunkBody);

    // Restore into a completely empty database and verify every table matches byte-for-byte.
    const restored = memory();
    const res = await restoreFromExport(bucket, restored, SCHEMA, w.factory.x.env);
    expect(res.events).toBe(r3.last_seq);
    expect(dump(restored)).toEqual(dump(w.db));

    // Confirm UNLOGGED columns survived (effects are 'done', not brought back as 'pending', and fault issue_number is set).
    const doneEffects = restored.exec("SELECT state FROM effects WHERE state = 'done'");
    expect(doneEffects.length).toBeGreaterThan(0);
    const faults = restored.exec("SELECT issue_number, notify_count FROM faults WHERE issue_number IS NOT NULL");
    expect(faults.length).toBeGreaterThan(0);
  });

  test("r2Bucket adapter paginates list() and forwards get/put", async () => {
    const store = new Map<string, string>();
    const r2: R2Like = {
      async get(key) {
        const v = store.get(key);
        return v === undefined ? null : { text: async () => v };
      },
      async put(key, value) {
        store.set(key, value);
      },
      async list({ prefix = "", cursor }) {
        const all = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
        const start = cursor ? Number(cursor) : 0;
        const page = all.slice(start, start + 1);
        const next = start + 1 < all.length ? String(start + 1) : undefined;
        return {
          objects: page.map((key) => ({ key })),
          truncated: next !== undefined,
          cursor: next,
        };
      },
    };
    const b = r2Bucket(r2);
    await b.put("events/a", "1");
    await b.put("events/b", "2");
    expect(await b.list("events/")).toEqual(["events/a", "events/b"]);
    expect(await b.get("events/a")).toBe("1");
    expect(await b.get("events/missing")).toBeNull();
  });
});

describe("POST /factory/sql read-only SQL endpoint (issue #24)", () => {
  test("assertReadOnlySql refuses every write, DDL, pragma, transaction, and multi-statement form", () => {
    const refused = [
      "",
      "   -- comment only",
      "INSERT INTO tickets (title, body) VALUES ('a', 'b')",
      "UPDATE factory SET halted = 0",
      "DELETE FROM tickets",
      "REPLACE INTO factory (id) VALUES (1)",
      "DROP TABLE tickets",
      "CREATE TABLE evil (x INT)",
      "ALTER TABLE tickets ADD COLUMN x INT",
      "VACUUM",
      "REINDEX",
      "PRAGMA table_info(tickets)",
      "ATTACH DATABASE ':memory:' AS x",
      "DETACH DATABASE x",
      "BEGIN TRANSACTION",
      "COMMIT",
      "ROLLBACK",
      "SELECT 1; DELETE FROM tickets",
      "SELECT 1; SELECT 2",
      "EXPLAIN DELETE FROM tickets",
      "EXPLAIN QUERY PLAN UPDATE factory SET halted = 0",
      "WITH x AS (SELECT 1) DELETE FROM tickets",
      "SELECT 'unclosed string",
      "/* unclosed comment SELECT 1",
    ];
    for (const q of refused) {
      expect(() => assertReadOnlySql(q), `expected refusal for: ${q}`).toThrow(ReadOnlySqlError);
    }

    const allowed = [
      "SELECT id, phase FROM tickets",
      "  -- leading comment\nSELECT * FROM factory;",
      "/* block */ WITH c AS (SELECT id FROM tickets) SELECT * FROM c",
      "EXPLAIN QUERY PLAN SELECT id FROM faults WHERE resolved_seq IS NULL",
      "SELECT 'DELETE FROM tickets; DROP TABLE x' AS msg",
    ];
    for (const q of allowed) {
      expect(() => assertReadOnlySql(q), `expected allowed for: ${q}`).not.toThrow();
    }
  });

  test("POST /factory/sql requires owner auth, runs SELECT with params, and refuses writes with 400", async () => {
    const w = await new World().start();
    const t = await w.create();
    const token = "owner-secret-token";
    const auth: OwnerAuth = {
      access: { issuer: "https://access.test", audience: "aud", email: "leo@test", keys: async () => [] },
      token_hash: await sha256Hex(token),
    };
    const postSql = (body: unknown, authed = true) =>
      owner(
        w.factory,
        auth,
        new Request("http://factory/factory/sql", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(authed ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        }),
      );

    // Unauthenticated -> 401.
    expect((await postSql({ sql: "SELECT 1" }, false)).status).toBe(401);

    // Valid parameterized SELECT -> 200.
    const ok = await postSql({ sql: "SELECT id, phase FROM tickets WHERE id = ?", params: [t] });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ rows: [{ id: t, phase: "idle" }] });

    // Write attempt -> 400 and database unchanged.
    const bad = await postSql({ sql: "DELETE FROM tickets" });
    expect(bad.status).toBe(400);
    expect(runReadOnlySql(w.db, "SELECT COUNT(*) AS n FROM tickets")[0]!.n).toBe(1);

    // Invalid params -> 400.
    expect((await postSql({ sql: "SELECT 1", params: [{ nested: true }] })).status).toBe(400);
  });

  test("exportIncremental snapshots events and unlogged columns atomically before upload", async () => {
    const w = await new World().start();
    await w.send("Halted", { reason: "baseline", note: null });
    const inner = new MemoryBucket();
    const mutatingBucket = {
      get: (k: string) => inner.get(k),
      list: (p: string) => inner.list(p),
      async put(k: string, body: string): Promise<void> {
        // Simulate a concurrent state mutation while the event chunk is uploading.
        if (k.startsWith("events/")) {
          w.db.exec("UPDATE factory SET tick_at = 999999 WHERE id = 1");
        }
        await inner.put(k, body);
      },
    };
    const tickBefore = w.db.exec("SELECT tick_at FROM factory WHERE id = 1")[0]!.tick_at;
    await exportIncremental(w.db, mutatingBucket, w.clock.now());
    const unlogged = JSON.parse((await inner.get("unlogged.json"))!) as { tables: { factory: { tick_at: number }[] } };
    expect(unlogged.tables.factory[0]!.tick_at).toBe(tickBefore);
  });

  test("assertReadOnlySql allows SQLite replace() scalar function in SELECT while rejecting REPLACE INTO", async () => {
    const w = await new World().start();
    await w.create();
    const rows = runReadOnlySql(w.db, "SELECT replace(title, 't', 'T') AS r FROM tickets");
    expect(rows).toHaveLength(1);
    expect(() => assertReadOnlySql("REPLACE INTO tickets (id) VALUES (1)")).toThrow(ReadOnlySqlError);
    expect(() => assertReadOnlySql("INSERT OR REPLACE INTO tickets (id) VALUES (1)")).toThrow(ReadOnlySqlError);
    expect(() => assertReadOnlySql("WITH cte AS (SELECT 1) REPLACE INTO tickets (id) VALUES (1)")).toThrow(ReadOnlySqlError);
  });

  test("Factory.alarm() runs scheduled incremental export on cadence when Wiring.export is set", async () => {
    const { Factory } = await import("./do.ts");
    const bucket = new MemoryBucket();
    const w = await new World().start();
    const f = new Factory(
      w.db,
      {
        github: w.github,
        alerts: w.alerts,
        clock: w.clock,
        env: w.factory.x.env,
        schema: SCHEMA,
        config_hash: w.factory.config_hash,
        export: { bucket, interval_ms: 60_000 },
      },
      async () => {},
    );
    await w.create();
    await f.alarm();
    await f.settled();
    expect(await bucket.get("state.json")).not.toBeNull();
    const firstChunks = await bucket.list("events/");
    expect(firstChunks).toHaveLength(1);

    // Before interval elapses, another alarm does not export again.
    await w.create();
    w.clock.advance(30_000);
    await f.alarm();
    await f.settled();
    expect(await bucket.list("events/")).toHaveLength(1);

    // After interval elapses, alarm exports the new event chunk.
    w.clock.advance(30_000);
    await f.alarm();
    await f.settled();
    expect(await bucket.list("events/")).toHaveLength(2);
  });
});
