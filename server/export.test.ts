import { describe, expect, test, vi } from "vitest";
import { sha256Hex } from "./auth.ts";
import { Factory } from "./do.ts";
import {
  ReadOnlySqlError,
  SQL_MAX_ROWS,
  assertReadOnlySql,
  exportErrorCode,
  exportIncremental,
  r2Bucket,
  restoreFromExport,
  runReadOnlySql,
  type ObjectBucket,
  type R2Like,
} from "./export.ts";
import { formatFaultBody } from "./github/alerts.ts";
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
    expect(await ok.json()).toEqual({ rows: [{ id: t, phase: "idle" }], truncated: false });

    // Write attempt -> 400 and database unchanged.
    const bad = await postSql({ sql: "DELETE FROM tickets" });
    expect(bad.status).toBe(400);
    expect(runReadOnlySql(w.db, "SELECT COUNT(*) AS n FROM tickets").rows[0]!.n).toBe(1);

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

  test("assertReadOnlySql allows SQLite replace() scalar function in SELECT while rejecting REPLACE INTO, and runReadOnlySql bounds rows (S1)", async () => {
    const w = await new World().start();
    await w.create();
    await w.create();
    await w.create();
    const res = runReadOnlySql(w.db, "SELECT replace(title, 't', 'T') AS r FROM tickets");
    expect(res.rows).toHaveLength(3);
    expect(res.truncated).toBe(false);

    // Row cap truncates and flags truncated: true.
    const capped = runReadOnlySql(w.db, "SELECT id FROM tickets ORDER BY id", [], { maxRows: 2 });
    expect(capped.rows).toHaveLength(2);
    expect(capped.truncated).toBe(true);

    // Byte cap counts UTF-8 bytes and refuses even an oversized first row.
    const multiByte = runReadOnlySql(w.db, "SELECT '🚀🚀🚀🚀🚀' AS s", [], { maxBytes: 25 });
    expect(multiByte.rows).toEqual([]);
    expect(multiByte.truncated).toBe(true);

    expect(() => assertReadOnlySql("REPLACE INTO tickets (id) VALUES (1)")).toThrow(ReadOnlySqlError);
    expect(() => assertReadOnlySql("INSERT OR REPLACE INTO tickets (id) VALUES (1)")).toThrow(ReadOnlySqlError);
    expect(() => assertReadOnlySql("WITH cte AS (SELECT 1) REPLACE INTO tickets (id) VALUES (1)")).toThrow(ReadOnlySqlError);
  });

  test("restoreFromExport refuses missing middle chunk and missing last chunk (M3), and exportIncremental splits large backlogs into bounded chunks (S5)", async () => {
    const w = await new World().start();
    await w.create();
    await w.create();
    await w.create();
    await w.create();
    await w.create();
    const bucket = new MemoryBucket();
    // Chunk size 2 splits 5 events into 3 chunks (1-2, 3-4, 5-5).
    await exportIncremental(w.db, bucket, w.clock.now(), 2);
    const chunks = (await bucket.list("events/")).slice().sort();
    expect(chunks).toHaveLength(3);

    // Missing middle chunk -> restore refuses.
    const noMiddle = new MemoryBucket();
    for (const [k, v] of bucket.objects) {
      if (k !== chunks[1]) noMiddle.objects.set(k, v);
    }
    await expect(restoreFromExport(noMiddle, memory(), SCHEMA, w.factory.x.env)).rejects.toThrow(/missing event seq/);

    // Missing last chunk -> restore refuses.
    const noLast = new MemoryBucket();
    for (const [k, v] of bucket.objects) {
      if (k !== chunks[2]) noLast.objects.set(k, v);
    }
    await expect(restoreFromExport(noLast, memory(), SCHEMA, w.factory.x.env)).rejects.toThrow(/missing event seq/);

    // Extra uncommitted chunk past unlogged.seq (export crashed before publishing unlogged.json) -> restores cleanly to unlogged.seq.
    const exportedSeq = (JSON.parse((await bucket.get("unlogged.json"))!) as { seq: number }).seq;
    await w.create();
    const partial = new MemoryBucket();
    for (const [k, v] of bucket.objects) partial.objects.set(k, v);
    const extraRow = w.db.exec("SELECT * FROM events ORDER BY seq DESC LIMIT 1")[0]!;
    const extraSeq = String(extraRow.seq).padStart(12, "0");
    await partial.put(`events/${extraSeq}-${extraSeq}.ndjson`, JSON.stringify(extraRow) + "\n");
    const restored = await restoreFromExport(partial, memory(), SCHEMA, w.factory.x.env);
    expect(restored.events).toBe(exportedSeq);
  });

  test("Factory.alarm() raises export-failed fault once per failing episode, retries at ALERT_RETRY_MS, repeats, resolves on success, and reports export status on authenticated GET /factory (#145)", async () => {
    const { Factory } = await import("./do.ts");
    const bucket = new MemoryBucket();
    let failNext = true;
    let putAttempts = 0;
    const flakyBucket = {
      get: (k: string) => bucket.get(k),
      list: (p: string) => bucket.list(p),
      async put(k: string, body: string): Promise<void> {
        putAttempts++;
        if (failNext) throw new Error("r2 unavailable");
        await bucket.put(k, body);
      },
    };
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
        export: { bucket: flakyBucket, interval_ms: 3_600_000 },
      },
      async () => {},
    );
    const token = "owner-export-token";
    const ownerAuth: OwnerAuth = {
      access: { issuer: "https://access.test", audience: "aud", email: "leo@test", keys: async () => [] },
      token_hash: await sha256Hex(token),
    };
    const getFactory = async () =>
      (await (
        await owner(
          f,
          ownerAuth,
          new Request("http://factory/factory", { headers: { authorization: `Bearer ${token}` } }),
        )
      ).json()) as { export: { last_ok_at: number | null; last_error: string | null } };

    await w.create();
    // First attempt fails -> raises export-failed fault, alerts owner, error on authenticated /factory only.
    await f.alarm();
    await f.settled();
    const healthRaw = (await (await owner(f, ownerAuth, new Request("http://factory/healthz"))).json()) as Record<string, unknown>;
    expect(healthRaw).not.toHaveProperty("export");
    expect((await getFactory()).export).toEqual({ last_ok_at: null, last_error: "Error" });
    const openExportFaults = () =>
      Object.values(w.state.faults).filter((x) => x.class === "export-failed" && x.resolved_seq === null);
    expect(openExportFaults()).toHaveLength(1);
    const fault = openExportFaults()[0]!;
    expect(fault.subject).toBe("factory");
    expect(fault.detail).toEqual({ error: "Error" });
    expect(w.alerts.sent.filter((s) => s.fault.id === fault.id)).toHaveLength(1);
    expect(putAttempts).toBe(1);

    // 59s later (< ALERT_RETRY_MS = 60s): NOT retried yet.
    w.clock.advance(59_000);
    await f.alarm();
    await f.settled();
    expect(putAttempts).toBe(1);

    // 1s later (60s = ALERT_RETRY_MS): retried, fails again -> STILL only one export-failed fault
    // and ZERO rejected FaultRaised events logged (#168).
    w.clock.advance(1_000);
    await f.alarm();
    await f.settled();
    expect(putAttempts).toBe(2);
    expect(Object.values(w.state.faults).filter((x) => x.class === "export-failed")).toHaveLength(1);
    expect(
      w.db.exec("SELECT count(*) AS n FROM events WHERE kind = 'FaultRaised' AND rejected IS NOT NULL")[0]!.n,
    ).toBe(0);
    expect(
      w.db.exec("SELECT count(*) AS n FROM events WHERE kind = 'FaultRaised' AND json_extract(payload, '$.class') = 'export-failed'")[0]!.n,
    ).toBe(1);

    // 15 minutes after raise: repeat alert fires like every other fault.
    w.clock.advance(15 * 60_000);
    await f.alarm();
    await f.settled();
    expect(w.alerts.sent.filter((s) => s.fault.id === fault.id).length).toBeGreaterThanOrEqual(2);

    // Next retry succeeds -> clears error, resolves export-failed fault, closes alert.
    failNext = false;
    w.clock.advance(60_000);
    await f.alarm();
    await f.settled();
    const factoryOk = await getFactory();
    expect(factoryOk.export.last_error).toBeNull();
    expect(factoryOk.export.last_ok_at).toBe(w.clock.now());
    expect(openExportFaults()).toHaveLength(0);
    expect(w.state.faults[fault.id]!.resolved_seq).not.toBeNull();
    expect(await bucket.list("events/")).toHaveLength(1);

    // Before interval elapses, another alarm does not export again.
    await w.create();
    w.clock.advance(60_000);
    await f.alarm();
    await f.settled();
    expect(await bucket.list("events/")).toHaveLength(1);

    // After interval elapses, alarm exports the new event chunk.
    w.clock.advance(3_600_000);
    await f.alarm();
    await f.settled();
    expect(await bucket.list("events/")).toHaveLength(2);
  });

  test("export-failed stores only a short error code, never raw secrets or 1 MB messages (#168 item 1)", async () => {
    const signedUrlSecret = "X-Amz-Signature=SECRET_R2_SIGNED_URL_12345";
    const bearerSecret = "Bearer SECRET_BEARER_TOKEN_98765";
    const giantMsg = `PUT https://r2.example/bucket/events/001.ndjson?${signedUrlSecret} failed (${bearerSecret}): ${"x".repeat(1_000_000)}`;
    const bucket = new MemoryBucket();
    let failOnce = true;
    const secretBucket: ObjectBucket = {
      get: (k) => bucket.get(k),
      list: (p) => bucket.list(p),
      put: async (k, body) => {
        if (failOnce) {
          failOnce = false;
          const err = new Error(giantMsg) as Error & { status?: number };
          err.name = "R2Error";
          err.status = 403;
          throw err;
        }
        return bucket.put(k, body);
      },
    };
    const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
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
          export: { bucket: secretBucket, interval_ms: 3_600_000 },
        },
        async () => {},
      );
      await w.create();
      await f.alarm();
      await f.settled();

      // Worker log receives the full error; fault, event, alert body, and subsequent export hold only the code.
      expect(errLog).toHaveBeenCalledTimes(1);
      const fault = Object.values(w.state.faults).find((x) => x.class === "export-failed")!;
      expect(fault).toBeDefined();
      expect(fault.detail).toEqual({ error: "R2Error: 403" });

      const eventRows = w.db.exec("SELECT payload FROM events WHERE kind = 'FaultRaised'");
      const eventJson = JSON.stringify(eventRows);
      expect(eventJson).not.toContain(signedUrlSecret);
      expect(eventJson).not.toContain(bearerSecret);
      expect(eventJson).toContain("R2Error: 403");

      const alertBody = formatFaultBody(fault, "owner");
      expect(alertBody.length).toBeLessThan(65_536);
      expect(alertBody).not.toContain(signedUrlSecret);
      expect(alertBody).not.toContain(bearerSecret);
      expect(alertBody).toContain("R2Error: 403");

      // Next retry succeeds and exports the FaultRaised event chunk to R2; exported data holds neither secret.
      w.clock.advance(60_000);
      await f.alarm();
      await f.settled();
      const exported = [...bucket.objects.values()].join("\n");
      expect(exported).toContain("R2Error: 403");
      expect(exported).not.toContain(signedUrlSecret);
      expect(exported).not.toContain(bearerSecret);

      // Direct unit checks on exportErrorCode for tainted names, raw strings, and error codes.
      expect(exportErrorCode(Object.assign(new Error("secret"), { code: "ECONNRESET" }))).toBe("Error: ECONNRESET");
      expect(exportErrorCode(Object.assign(new Error("secret"), { name: "Bearer LEAKED", status: 500 }))).toBe("Error: 500");
      expect(exportErrorCode("raw string with Bearer SECRET")).toBe("Error");
    } finally {
      errLog.mockRestore();
    }
  });

  test("runReadOnlySql stops cursor at cap on a 10M-row recursive CTE in under 1s (#145)", async () => {
    const w = await new World().start();
    const start = performance.now();
    const res = runReadOnlySql(
      w.db,
      "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 10000000) SELECT x FROM c",
    );
    const elapsedMs = performance.now() - start;
    expect(res.truncated).toBe(true);
    expect(res.rows).toHaveLength(SQL_MAX_ROWS);
    expect(elapsedMs).toBeLessThan(1_000);
  });

  test("runReadOnlySql rejects and rolls back if total_changes() advances during execution (#145)", async () => {
    const w = await new World().start();
    const tickBefore = w.db.exec("SELECT tick_at FROM factory WHERE id = 1")[0]!.tick_at;
    const sneakyDb = {
      exec: (q: string, p?: readonly (string | number | null)[]) => w.db.exec(q, p),
      iterate: (q: string, p?: readonly (string | number | null)[]) => {
        w.db.exec("UPDATE factory SET tick_at = 123456 WHERE id = 1");
        return w.db.iterate!(q, p);
      },
      transaction: <R,>(fn: () => R) => w.db.transaction(fn),
    };
    expect(() => runReadOnlySql(sneakyDb, "SELECT 1 AS n")).toThrow(ReadOnlySqlError);
    // Transaction rolled back: tick_at is unchanged.
    expect(w.db.exec("SELECT tick_at FROM factory WHERE id = 1")[0]!.tick_at).toBe(tickBefore);
  });

  test("exportIncremental reads events in bounded LIMIT pages (fails if chunking is removed) (#145, #168)", async () => {
    const w = await new World().start();
    for (let i = 0; i < 12; i++) await w.create();
    const queries: { q: string; count: number }[] = [];
    const spyingDb = {
      exec: (q: string, p?: readonly (string | number | null)[]) => {
        const rows = w.db.exec(q, p);
        queries.push({ q, count: rows.length });
        return rows;
      },
      iterate: (q: string, p?: readonly (string | number | null)[]) => w.db.iterate(q, p),
      transaction: <R,>(fn: () => R) => w.db.transaction(fn),
    };
    const bucket = new MemoryBucket();
    const chunkSize = 4;
    const res = await exportIncremental(spyingDb, bucket, w.clock.now(), chunkSize);
    expect(res.exported_events).toBeGreaterThanOrEqual(12);
    const chunks = (await bucket.list("events/")).slice().sort();
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    const eventSelects = queries.filter((x) => x.q.includes("FROM events WHERE seq > ?"));
    expect(eventSelects.length).toBeGreaterThanOrEqual(3);
    for (const s of eventSelects) {
      expect(s.q).toMatch(/LIMIT (?:\?|1)$/);
      expect(s.count).toBeLessThanOrEqual(chunkSize);
    }
  });

  test("runReadOnlySql streams durableSql.iterate lazily without materializing all rows (#168)", async () => {
    const { durableSql } = await import("./sql.ts");
    let pulled = 0;
    const db = durableSql({
      sql: {
        exec(query) {
          if (query.includes("total_changes()")) {
            const rows = [{ n: 0 }];
            return { [Symbol.iterator]: () => rows[Symbol.iterator](), toArray: () => rows };
          }
          function* lazy() {
            for (let i = 1; i <= 1_000; i++) {
              pulled++;
              yield { n: i };
            }
          }
          return {
            [Symbol.iterator]: () => lazy(),
            toArray() {
              throw new Error("runReadOnlySql must stream via iterate(), not toArray()");
            },
          };
        },
      },
      transactionSync: (fn) => fn(),
    });

    const res = runReadOnlySql(db, "SELECT n FROM big", [], { maxRows: 5 });
    expect(res.rows).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }]);
    expect(res.truncated).toBe(true);
    // 5 returned rows + 1 peeked row to detect truncation, never all 1,000.
    expect(pulled).toBe(6);
  });
});
