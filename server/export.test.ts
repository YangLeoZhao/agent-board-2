import { createHash } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import { cpuMs } from "../core/test/load.ts";
import { sha256Hex } from "./auth.ts";
import { EXPORT_VERIFY_MS, Factory } from "./do.ts";
import {
  ReadOnlySqlError,
  SQL_MAX_ROWS,
  assertReadOnlySql,
  exportErrorCode,
  MANIFEST_KEY,
  dumpAll,
  exportSnapshot,
  r2Bucket,
  restoreSnapshot,
  tablesOf,
  verifySnapshot,
  EXPORT_REFUSALS,
  type Manifest,
  runReadOnlySql,
  type ObjectBucket,
  type R2Like,
} from "./export.ts";
import { faultAction } from "./faults.ts";
import { formatFaultBody } from "./github/alerts.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import { LATEST_MIGRATION } from "./migrations.ts";
import { load } from "./store.ts";
import { MemoryBucket } from "./test/bucket.ts";
import { SCHEMA, memory } from "./test/harness.ts";
import { ENV, World } from "./test/world.ts";

describe("export and restore (issues #24, #192)", () => {
  // A factory with every kind of row: tickets, jobs, a runner, effects that ran, a fault alerted.
  const busy = async (): Promise<World> => {
    const w = await new World().start();
    const t1 = await w.create();
    await w.approve(t1);
    await w.lease(t1);
    await w.push(t1);
    await w.alarm();
    await w.send("Halted", { reason: "baseline", note: null });
    await w.alarm();
    return w;
  };

  test("a snapshot of whole rows restores into an empty database as data: every table, the id counters, the migrations", async () => {
    const w = await busy();
    // And the doctor's proposal (#406), for a ticket that parked.
    await w.send("Resumed", {});
    await w.send("RunnerRegistered", { name: "doctor", token_hash: "d".repeat(64), can: ["propose"] });
    await w.send("DoorSet", { open: true });
    const t2 = await w.create();
    await w.approve(t2);
    await w.exhaust(t2);
    await w.send("FixProposed", { runner: 2, parent: t2, park: w.ticket(t2).phase_seq, title: "Fix it", body: "how", then: "retry" }, "runner:2");
    const bucket = new MemoryBucket();
    const r = await exportSnapshot(w.db, bucket, w.clock.now(), 4);
    const m = JSON.parse(bucket.objects.get(MANIFEST_KEY)!) as Manifest;
    expect(m).toMatchObject({ format: 2, seq: r.seq, exported_at: w.clock.now(), migration: LATEST_MIGRATION, chunk_size: 4 });
    expect(new Set(m.chunks.map((c) => c.table))).toEqual(new Set(tablesOf(w.db)));
    expect([...bucket.objects.keys()].sort()).toEqual([MANIFEST_KEY, ...m.chunks.map((c) => `chunks/${c.sha256}.ndjson`)].sort());

    const restored = memory();
    expect(await restoreSnapshot(bucket, restored, SCHEMA)).toEqual(m);
    expect(dumpAll(restored)).toBe(dumpAll(w.db));
    expect(load(restored, ENV)).toEqual(load(w.db, ENV));
    // Effects that ran stay done, and the fault keeps its issue: nothing is brought back as pending.
    expect(restored.exec("SELECT COUNT(*) AS n FROM effects WHERE state = 'done'")[0]!.n).toBeGreaterThan(0);
    expect(restored.exec("SELECT COUNT(*) AS n FROM faults WHERE issue_number IS NOT NULL")[0]!.n).toBeGreaterThan(0);

    // Nothing changed: nothing is written but the manifest. One ticket stopped: its chunk, its
    // job's and a new events chunk (the last one was full) are written.
    bucket.puts.length = 0;
    expect(await exportSnapshot(w.db, bucket, w.clock.now(), 4)).toMatchObject({ written: 0, deleted: 0 });
    expect(bucket.puts).toEqual([MANIFEST_KEY]);
    await w.send("Stopped", { ticket: 1 });
    const again = await exportSnapshot(w.db, bucket, w.clock.now(), 4);
    expect(again).toMatchObject({ written: 3, deleted: 0 }); // the replaced two stay while the manifest before names them
    const into = memory();
    await restoreSnapshot(bucket, into, SCHEMA);
    expect(dumpAll(into)).toBe(dumpAll(w.db));
    expect(into.exec("SELECT phase FROM tickets WHERE id = 1")[0]!.phase).toBe(w.state.tickets[1]!.phase);
  });

  test("the export manifest records the deployed commit and refuses an invalid one (#203)", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    const sha = "a".repeat(40);
    const r = await exportSnapshot(w.db, bucket, w.clock.now(), 4, false, sha);
    expect(r.manifest.commit).toBe(sha);
    const restored = memory();
    expect((await restoreSnapshot(bucket, restored, SCHEMA)).commit).toBe(sha);
    bucket.objects.set(MANIFEST_KEY, JSON.stringify({ ...r.manifest, commit: 123 }));
    await expect(restoreSnapshot(bucket, memory(), SCHEMA)).rejects.toMatchObject({ name: "BadManifest", message: /invalid commit/ });
  });

  test("the id counters are saved as data: a counter above the largest id left comes back as it was", async () => {
    const w = await busy();
    w.db.exec("UPDATE sqlite_sequence SET seq = seq + 5 WHERE name IN ('tickets', 'effects')");
    const bucket = new MemoryBucket();
    await exportSnapshot(w.db, bucket, w.clock.now(), 2);
    const into = memory();
    await restoreSnapshot(bucket, into, SCHEMA);
    expect(into.exec("SELECT name, seq FROM sqlite_sequence ORDER BY name")).toEqual(w.db.exec("SELECT name, seq FROM sqlite_sequence ORDER BY name"));
    expect(into.exec("SELECT seq FROM sqlite_sequence WHERE name = 'tickets'")[0]!.seq).toBe(w.db.exec("SELECT MAX(id) AS n FROM tickets")[0]!.n as number + 5);
  });

  test("a chunk kept from the bucket that no longer matches its name: published but not verified, until a full read-back fails, deletes it, and the next export writes it again", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    expect((await exportSnapshot(w.db, bucket, w.clock.now(), 2, true)).verified).toBe(true);
    const m = JSON.parse(bucket.objects.get(MANIFEST_KEY)!) as Manifest;
    for (const table of ["tickets", "events"]) {
      const key = `chunks/${m.chunks.find((c) => c.table === table)!.sha256}.ndjson`;
      bucket.objects.set(key, bucket.objects.get(key)!.replace("owner:leo", "owner:eve").replace('"t1"', '"t9"'));
      // The hourly export reads back only what it wrote: it publishes, but says it did not verify,
      // and the backup does not restore until a full read-back has found the chunk.
      expect(await exportSnapshot(w.db, bucket, w.clock.now(), 2)).toMatchObject({ written: 0, verified: false });
      await expect(restoreSnapshot(bucket, memory(), SCHEMA)).rejects.toThrow(/does not match its hash/);
      const before = bucket.objects.get(MANIFEST_KEY);
      await expect(exportSnapshot(w.db, bucket, w.clock.now(), 2, true)).rejects.toThrow(/did not match its hash\. A chunk in the bucket did not match its name: it was deleted/);
      expect(bucket.objects.get(MANIFEST_KEY)).toBe(before); // no manifest published over it
      expect(bucket.objects.has(key)).toBe(false);
      expect((await exportSnapshot(w.db, bucket, w.clock.now(), 2, true)).verified).toBe(true);
      const into = memory();
      await restoreSnapshot(bucket, into, SCHEMA);
      expect(dumpAll(into)).toBe(dumpAll(w.db));
    }
  });

  test("an export only extends the history the bucket holds: from a database whose storage was lost it refuses, writing and deleting nothing", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    await exportSnapshot(w.db, bucket, w.clock.now(), 2);
    const backup = dumpAll(w.db);
    const before = JSON.stringify([...bucket.objects]);
    // The object's storage lost: the factory starts on an empty database, with the same bucket.
    const lost = await new World().start(0);
    for (let i = 0; i < 2; i++) {
      await expect(exportSnapshot(lost.db, bucket, lost.clock.now(), 2)).rejects.toMatchObject({ name: "ForeignHistory", message: expect.stringMatching(/^it holds events to seq \d, the backup to seq \d+\. This database is not the one that wrote the backup/) });
      await lost.create(); // and it goes on making events
    }
    for (let i = 0; i < 12; i++) await lost.create(); // past the backup's seq: its events differ
    await expect(exportSnapshot(lost.db, bucket, lost.clock.now(), 2)).rejects.toThrow(/its events 1 to 2 differ from the backup's/);
    expect(JSON.stringify([...bucket.objects])).toBe(before);
    const into = memory();
    await restoreSnapshot(bucket, into, SCHEMA);
    expect(dumpAll(into)).toBe(backup);
    expect(faultAction({ class: "export-failed", detail: { error: "ForeignHistory" } })).toBe(EXPORT_REFUSALS.ForeignHistory);
  });

  test("a database restored from the latest export goes on exporting to it; one restored from an older export refuses", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    await exportSnapshot(w.db, bucket, w.clock.now(), 2);
    const older = bucket.copy();
    await w.create();
    await exportSnapshot(w.db, bucket, w.clock.now(), 2);
    // From the latest: the same history, so it continues, and its next export restores to it.
    const latest = memory();
    await restoreSnapshot(bucket, latest, SCHEMA);
    const go = new World(latest);
    go.restart();
    await go.factory.start();
    await go.create();
    await exportSnapshot(latest, bucket, go.clock.now(), 2);
    const back = memory();
    await restoreSnapshot(bucket, back, SCHEMA);
    expect(dumpAll(back)).toBe(dumpAll(latest));
    // From the older one: refused while behind, and refused once it has gone past with other events.
    const old = memory();
    await restoreSnapshot(older, old, SCHEMA);
    const stale = new World(old);
    await stale.factory.start();
    const kept = JSON.stringify([...bucket.objects]);
    await expect(exportSnapshot(old, bucket, stale.clock.now(), 2)).rejects.toThrow(/holds events to seq \d+, the backup to seq/);
    for (let i = 0; i < 3; i++) await stale.create();
    await expect(exportSnapshot(old, bucket, stale.clock.now(), 2)).rejects.toThrow(/differ from the backup's/);
    expect(JSON.stringify([...bucket.objects])).toBe(kept);
  });

  test("with no manifest before it, an export deletes nothing; an unreadable manifest refuses and says what to do", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    bucket.objects.set(`chunks/${"0".repeat(64)}.ndjson`, "a chunk no manifest names\n");
    await exportSnapshot(w.db, bucket, w.clock.now(), 2);
    expect(bucket.objects.has(`chunks/${"0".repeat(64)}.ndjson`)).toBe(true);
    expect(bucket.deletes).toEqual([]);
    bucket.objects.set(MANIFEST_KEY, "{ cut");
    const before = JSON.stringify([...bucket.objects]);
    await expect(exportSnapshot(w.db, bucket, w.clock.now(), 2)).rejects.toMatchObject({ name: "BadManifest" });
    expect(JSON.stringify([...bucket.objects])).toBe(before);
    expect(faultAction({ class: "export-failed", detail: { error: "BadManifest" } })).toMatch(/delete its manifest\.json: the next export writes a whole new snapshot and deletes no chunk/);
  });

  test("a row that lacks a column, or has one more, refuses, even in a chunk whose hash was made to match", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    await exportSnapshot(w.db, bucket, w.clock.now(), 2);
    for (const change of [(r: Record<string, unknown>) => { delete r.approval_no; }, (r: Record<string, unknown>) => { r.extra = 1; }]) {
      const b = bucket.copy();
      const m = JSON.parse(b.objects.get(MANIFEST_KEY)!) as Manifest;
      const c = m.chunks.find((x) => x.table === "tickets")!;
      const rows = b.objects.get(`chunks/${c.sha256}.ndjson`)!.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l));
      for (const r of rows) change(r);
      const body = rows.map((r) => `${JSON.stringify(r)}\n`).join("");
      const sha = createHash("sha256").update(body).digest("hex");
      b.objects.set(`chunks/${sha}.ndjson`, body);
      b.objects.set(MANIFEST_KEY, JSON.stringify({ ...m, chunks: m.chunks.map((x) => (x === c ? { ...x, sha256: sha } : x)) }));
      const into = memory();
      await expect(restoreSnapshot(b, into, SCHEMA)).rejects.toThrow(/a row of tickets has the columns .*, the schema /);
      expect(tablesOf(into)).toEqual([]);
    }
  });

  test("a manifest that is there must be whole: JSON null, an empty object, a cut string or a gap in its events refuses the export and the restore, changing nothing", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    await exportSnapshot(w.db, bucket, w.clock.now(), 2);
    const m = JSON.parse(bucket.objects.get(MANIFEST_KEY)!) as Manifest;
    const gap = { ...m, chunks: m.chunks.filter((c) => !(c.table === "events" && c.first === 3)) };
    for (const [raw, why] of [["null", /is not an object/], ["{}", /has format undefined, not 2/], ["{ cut", /is not JSON/], [JSON.stringify(gap), /names events from 5, after events to 2/], [JSON.stringify({ ...m, seq: m.seq + 1 }), /its seq is/],
      ["123", /is not an object/], ["[]", /is not an object/], ["true", /is not an object/], ['"x"', /is not an object/],
      [JSON.stringify({ ...m, seq: 0, chunks: [], rows: {}, sequence: [] }), /has no factory row/],
      [JSON.stringify({ ...m, chunks: m.chunks.filter((c) => c.table !== "jobs") }), /counts 1 rows of jobs, its chunks hold 0/]] as const) {
      const b = bucket.copy();
      b.objects.set(MANIFEST_KEY, raw);
      const before = JSON.stringify([...b.objects]);
      await expect(exportSnapshot(w.db, b, w.clock.now(), 2)).rejects.toMatchObject({ name: "BadManifest", message: expect.stringMatching(why) });
      expect(JSON.stringify([...b.objects])).toBe(before);
      await expect(restoreSnapshot(b, memory(), SCHEMA)).rejects.toThrow(why);
    }
  });

  test("the object reads every chunk back at its first export after a start and then daily: verified_at apart from last_ok_at", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    const f = new Factory(w.db, {
      github: w.github, alerts: w.alerts, clock: w.clock, env: w.factory.x.env, schema: SCHEMA, config_hash: w.factory.config_hash,
      export: { bucket },
    }, async () => {});
    await f.start();
    const run = async (ms: number) => {
      w.clock.advance(ms);
      await f.alarm();
      await f.settled();
      return f.exportStatus()!;
    };
    const first = await run(0);
    expect(first).toEqual({ last_ok_at: w.clock.now(), last_error: null, verified_at: w.clock.now() });
    const hour = await run(3_600_000);
    expect(hour).toEqual({ last_ok_at: w.clock.now(), last_error: null, verified_at: first.verified_at });
    const day = await run(EXPORT_VERIFY_MS);
    expect(day.verified_at).toBe(w.clock.now());
  });

  test("a manifest's names are checked before they are used", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    await exportSnapshot(w.db, bucket, w.clock.now(), 2);
    const m = JSON.parse(bucket.objects.get(MANIFEST_KEY)!) as Manifest;
    const asked: string[] = [];
    const spy = { get: async (k: string) => (asked.push(k), bucket.get(k)) };
    bucket.objects.set(MANIFEST_KEY, JSON.stringify({ ...m, chunks: [{ ...m.chunks[0]!, sha256: "../../../etc/passwd" }] }));
    await expect(restoreSnapshot(spy, memory(), SCHEMA)).rejects.toThrow(/manifest\.json has a chunk entry that is not one/);
    expect(asked).toEqual([MANIFEST_KEY]);
  });

  test("an export cut short at any write leaves the snapshot before it restorable, whole", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    await exportSnapshot(w.db, bucket, w.clock.now(), 2);
    const published = dumpAll(w.db);
    for (let i = 0; i < 3; i++) await w.create();
    await w.alarm();
    let cut = 0;
    for (;; cut++) {
      const b = bucket.copy();
      b.failAfter = cut;
      const done = await exportSnapshot(w.db, b, w.clock.now(), 2).then(() => true, () => false);
      const into = memory();
      await restoreSnapshot(b, into, SCHEMA);
      // Until the new manifest is written, the one before; from then on, the new one (deletes come after it).
      const manifestWritten = b.puts.includes(MANIFEST_KEY);
      expect(dumpAll(into), `cut after ${cut} writes`).toBe(manifestWritten ? dumpAll(w.db) : published);
      if (done) break;
    }
    expect(cut).toBeGreaterThan(5);
  });

  test("a restore racing the exports: the chunks of the manifest before stay; one two exports old loses a chunk mid-read, refuses, writes nothing, and succeeds when run again", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    await exportSnapshot(w.db, bucket, w.clock.now(), 2);
    const exportAgain = async () => {
      await w.create();
      await exportSnapshot(w.db, bucket, w.clock.now(), 2);
    };
    // One export while the restore reads: everything it read the manifest for is still there.
    let reads = 0;
    const racing = { get: async (k: string) => (++reads === 3 && (await exportAgain()), bucket.get(k)) };
    const one = memory();
    await restoreSnapshot(racing, one, SCHEMA);
    // Two exports while it reads: a chunk it was going to read is gone.
    reads = 0;
    const late = { get: async (k: string) => (++reads === 3 && (await exportAgain(), await exportAgain()), bucket.get(k)) };
    const into = memory();
    await expect(restoreSnapshot(late, into, SCHEMA)).rejects.toThrow(/is missing: the export moved on while it was read/);
    expect(tablesOf(into)).toEqual([]);
    await restoreSnapshot(bucket, into, SCHEMA);
    expect(dumpAll(into)).toBe(dumpAll(w.db));
  });

  test("a restore refuses, writing nothing: a chunk missing or changed, an event missing, another migration, a database not empty", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    await exportSnapshot(w.db, bucket, w.clock.now(), 2);
    const m = JSON.parse(bucket.objects.get(MANIFEST_KEY)!) as Manifest;
    const key = (table: string) => `chunks/${m.chunks.find((c) => c.table === table)!.sha256}.ndjson`;
    const refused = async (b: MemoryBucket, why: RegExp) => {
      const into = memory();
      await expect(restoreSnapshot(b, into, SCHEMA)).rejects.toThrow(why);
      expect(tablesOf(into)).toEqual([]);
    };
    const lost = bucket.copy();
    lost.objects.delete(key("tickets"));
    await refused(lost, /is missing: the export moved on while it was read/);
    const changed = bucket.copy();
    changed.objects.set(key("tickets"), changed.objects.get(key("tickets"))!.replace('"t1"', '"t2"'));
    await refused(changed, /does not match its hash/);
    const short = bucket.copy();
    short.objects.set(MANIFEST_KEY, JSON.stringify({ ...m, chunks: m.chunks.filter((c) => !(c.table === "events" && c.first === 3)) }));
    await refused(short, /manifest\.json names events from 5, after events to 2/);
    const later = bucket.copy();
    later.objects.set(MANIFEST_KEY, JSON.stringify({ ...m, migration: LATEST_MIGRATION - 1 }));
    await refused(later, new RegExp(`at migration ${LATEST_MIGRATION - 1} and this code at ${LATEST_MIGRATION}: restore it with a commit`));
    await refused(new MemoryBucket(), /no manifest.json/);
    const headless = bucket.copy();
    headless.objects.set(MANIFEST_KEY, JSON.stringify({ ...m, chunks: m.chunks.filter((c) => c.table !== "factory"), rows: { ...m.rows, factory: 0 } }));
    await refused(headless, /has no factory row/);
    // A manifest without its row counts or its id counters.
    for (const field of ["rows", "sequence"]) {
      const bare = bucket.copy();
      bare.objects.set(MANIFEST_KEY, JSON.stringify({ ...m, [field]: undefined }));
      await refused(bare, field === "rows" ? /does not say how many rows each table has/ : /does not hold the id counters/);
    }
    // A manifest that lost an id counter, or holds one below the rows' largest id.
    const uncounted = bucket.copy();
    uncounted.objects.set(MANIFEST_KEY, JSON.stringify({ ...m, sequence: m.sequence.filter((q) => q.name !== "runners") }));
    await refused(uncounted, /the export's id counter of runners is missing/);
    const low = bucket.copy();
    low.objects.set(MANIFEST_KEY, JSON.stringify({ ...m, sequence: m.sequence.map((q) => (q.name === "events" ? { ...q, seq: 1 } : q)) }));
    await refused(low, /the export's id counter of events is 1, below its largest id \d+/);
    // A manifest that lost a chunk of another table, its counts kept.
    const forgot = bucket.copy();
    forgot.objects.set(MANIFEST_KEY, JSON.stringify({ ...m, chunks: m.chunks.filter((c) => c.table !== "jobs") }));
    await refused(forgot, /manifest\.json counts 1 rows of jobs, its chunks hold 0/);
    // One that leaves a table out entirely, its chunks and its count.
    const { jobs: _, ...rest } = m.rows;
    const without = bucket.copy();
    without.objects.set(MANIFEST_KEY, JSON.stringify({ ...m, chunks: m.chunks.filter((c) => c.table !== "jobs"), rows: rest }));
    await refused(without, /the manifest does not count jobs/);
    await expect(restoreSnapshot(bucket, w.db, SCHEMA)).rejects.toThrow(/not empty/);
  });

  test("verifySnapshot accepts a good export and rejects a missing chunk, changed chunk, or wrong migration", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    const res = await exportSnapshot(w.db, bucket, 100, 2);
    const m = res.manifest;
    const key = (table: string) => `chunks/${m.chunks.find((c) => c.table === table)!.sha256}.ndjson`;

    expect(await verifySnapshot(bucket)).toEqual(m);

    const missing = bucket.copy();
    missing.objects.delete(key("events"));
    await expect(verifySnapshot(missing)).rejects.toThrow(/is missing/);

    const changed = bucket.copy();
    changed.objects.set(key("tickets"), changed.objects.get(key("tickets"))!.replace('"t1"', '"t2"'));
    await expect(verifySnapshot(changed)).rejects.toThrow(/does not match its hash/);

    const wrongMigration = bucket.copy();
    wrongMigration.objects.set(MANIFEST_KEY, JSON.stringify({ ...m, migration: LATEST_MIGRATION - 1 }));
    await expect(verifySnapshot(wrongMigration)).rejects.toThrow(
      new RegExp(`at migration ${LATEST_MIGRATION - 1} and this code at ${LATEST_MIGRATION}: restore it with a commit`),
    );

    const wrongSeq = bucket.copy();
    wrongSeq.objects.set(MANIFEST_KEY, JSON.stringify({ ...m, seq: m.seq + 1 }));
    await expect(verifySnapshot(wrongSeq)).rejects.toThrow(
      new RegExp(`names events to ${m.seq}, its seq is ${m.seq + 1}`),
    );
  });

  test("the first export after the deploy: an old-layout export gets its manifest at the object's first alarm, its objects left as they were", async () => {
    const w = await busy();
    const bucket = new MemoryBucket();
    const old = { "events/000000000001-000000000006.ndjson": "{}\n", "state.json": "{}", "unlogged.json": "{}" };
    for (const [k, v] of Object.entries(old)) bucket.objects.set(k, v);
    const f = new Factory(w.db, {
      github: w.github, alerts: w.alerts, clock: w.clock, env: w.factory.x.env, schema: SCHEMA, config_hash: w.factory.config_hash,
      export: { bucket },
    }, async () => {});
    await f.start();
    await f.alarm();
    await f.settled();
    const into = memory();
    await restoreSnapshot(bucket, into, SCHEMA);
    expect(dumpAll(into)).toBe(dumpAll(w.db));
    for (const [k, v] of Object.entries(old)) expect(bucket.objects.get(k)).toBe(v);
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
      async delete(key) {
        store.delete(key);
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
    await b.delete("events/a");
    expect(await b.list("events/")).toEqual(["events/b"]);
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
            "idempotency-key": "sql",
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

  test("exportSnapshot reads the rows in the transaction that reads the last events, before any upload", async () => {
    const w = await new World().start();
    await w.send("Halted", { reason: "baseline", note: null });
    const inner = new MemoryBucket();
    const mutatingBucket: ObjectBucket = {
      get: (k) => inner.get(k),
      list: (p) => inner.list(p),
      delete: (k) => inner.delete(k),
      async put(k, body) {
        // A change while a chunk uploads, as the alarm's tick_at would make.
        w.db.exec("UPDATE factory SET tick_at = 999999 WHERE id = 1");
        await inner.put(k, body);
      },
    };
    const before = dumpAll(w.db);
    await exportSnapshot(w.db, mutatingBucket, w.clock.now());
    const into = memory();
    await restoreSnapshot(inner, into, SCHEMA);
    expect(dumpAll(into)).toBe(before);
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

  test("Factory.alarm() raises export-failed fault once per failing episode, retries at ALERT_RETRY_MS, repeats, resolves on success, and reports export status on authenticated GET /factory (#145)", async () => {
    const { Factory } = await import("./do.ts");
    const bucket = new MemoryBucket();
    let failNext = true;
    let putAttempts = 0;
    const flakyBucket = {
      get: (k: string) => bucket.get(k),
      list: (p: string) => bucket.list(p),
      delete: (k: string) => bucket.delete(k),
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
    expect((await getFactory()).export).toEqual({ last_ok_at: null, last_error: "Error", verified_at: null });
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
    const exportedAt = () => (JSON.parse(bucket.objects.get(MANIFEST_KEY)!) as Manifest).exported_at;
    expect(exportedAt()).toBe(w.clock.now());
    const first = exportedAt();

    // Before interval elapses, another alarm does not export again.
    await w.create();
    w.clock.advance(60_000);
    await f.alarm();
    await f.settled();
    expect(exportedAt()).toBe(first);

    // After interval elapses, the alarm exports again, the new ticket with it.
    w.clock.advance(3_600_000);
    await f.alarm();
    await f.settled();
    expect(exportedAt()).toBe(w.clock.now());
    const into = memory();
    await restoreSnapshot(bucket, into, SCHEMA);
    expect(into.exec("SELECT COUNT(*) AS n FROM tickets")[0]!.n).toBe(2);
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
      delete: (k) => bucket.delete(k),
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

      // The Worker's log gets one short entry without either secret (server/log.ts); fault, event, alert body, and subsequent export hold only the code.
      expect(errLog).toHaveBeenCalledTimes(1);
      const logged = errLog.mock.calls[0]!.map(String).join(" ");
      expect(logged).not.toContain(signedUrlSecret);
      expect(logged).not.toContain(bearerSecret);
      expect(logged.length).toBeLessThan(10_000);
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

  test("runReadOnlySql stops cursor at cap on a 10M-row recursive CTE in under 1 s of processor time (#145)", async () => {
    const w = await new World().start();
    let res: ReturnType<typeof runReadOnlySql> | undefined;
    const ms = await cpuMs(() => {
      res = runReadOnlySql(
        w.db,
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 10000000) SELECT x FROM c",
      );
    });
    expect(res!.truncated).toBe(true);
    expect(res!.rows).toHaveLength(SQL_MAX_ROWS);
    expect(ms).toBeLessThan(1_000);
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

  test("exportSnapshot reads events a bounded chunk per transaction, and full chunks already exported not again (#145, #168)", async () => {
    const w = await new World().start();
    for (let i = 0; i < 12; i++) await w.create();
    let transactions = 0;
    const eventReads: number[] = [];
    const spyingDb = {
      exec: (q: string, p?: readonly (string | number | null)[]) => {
        const rows = w.db.exec(q, p);
        if (q.startsWith("SELECT * FROM events WHERE rowid BETWEEN")) eventReads.push(rows.length);
        return rows;
      },
      iterate: (q: string, p?: readonly (string | number | null)[]) => w.db.iterate(q, p),
      transaction: <R,>(fn: () => R) => (transactions++, w.db.transaction(fn)),
    };
    const bucket = new MemoryBucket();
    const events = w.db.exec("SELECT COUNT(*) AS n FROM events")[0]!.n as number;
    await exportSnapshot(spyingDb, bucket, w.clock.now(), 4);
    expect(eventReads.reduce((a, b) => a + b, 0)).toBe(events);
    expect(eventReads.every((n) => n <= 4)).toBe(true);
    expect(transactions).toBe(Math.ceil(events / 4));
    eventReads.length = 0;
    await w.create();
    const now = w.db.exec("SELECT COUNT(*) AS n FROM events")[0]!.n as number;
    await exportSnapshot(spyingDb, bucket, w.clock.now(), 4);
    // The first and the last events chunk the manifest names, read to prove this database holds them, then the new ones.
    const named = (JSON.parse(bucket.objects.get(MANIFEST_KEY)!) as Manifest).chunks.filter((c) => c.table === "events");
    expect(eventReads.slice(0, 2)).toEqual([4, (events % 4) || 4]);
    expect(eventReads.slice(2)).toEqual([now - Math.floor(events / 4) * 4]);
    expect(named.length).toBeGreaterThan(1);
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
