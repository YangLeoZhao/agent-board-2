// Every database call timed in milliseconds, and a slow one raises `slow-query` (#292).
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import type { FaultRow } from "../core/types.ts";
import { CONDITIONS, SLOW_QUERY_MS, SLOW_QUERY_ROWS, faultAction } from "./faults.ts";
import { formatFaultBody } from "./github/alerts.ts";
import { owner } from "./owner.ts";
import { durableSql, nodeSql, statementText, STATEMENT_MAX, timedSql, type DurableStorage, type Sql, type SqlRow, type SqlValue } from "./sql.ts";
import { OWNER_TOKEN, ownerAuth } from "./test/access.ts";
import { memory } from "./test/harness.ts";
import { ENV, World } from "./test/world.ts";
import { EXPORT_SCAN, factoryObject, OWNER_QUERY, type DurableState } from "./do.ts";
import { historyBucket, readManifest } from "./export.ts";
import { MemoryBucket } from "./test/bucket.ts";
import { SCHEMA } from "./test/harness.ts";
import { row } from "./store.ts";

// The alarm's own write, after the sweep: its time and its id are the values that must not be shown.
const TICK = "UPDATE factory SET tick_at = ? WHERE id = 1";

// A World whose next TICK takes `slow.ms` on its injected clock.
async function world(): Promise<{ w: World; slow: { ms: number; on: string } }> {
  const slow = { ms: 0, on: TICK };
  const db = memory();
  let w: World | undefined;
  const lag = (q: string) => {
    if (q === slow.on && slow.ms > 0 && w !== undefined) {
      w.clock.advance(slow.ms);
      slow.ms = 0;
    }
  };
  const timed: Sql = {
    exec(q: string, p?: readonly SqlValue[]): SqlRow[] {
      lag(q);
      return db.exec(q, p);
    },
    iterate: (q, p) => {
      lag(q);
      return db.iterate(q, p);
    },
    transaction: (fn) => db.transaction(fn),
  };
  w = await new World(timed).start(1);
  return { w, slow };
}

const slowFaults = (w: World): FaultRow[] => Object.values(w.state.faults).filter((f) => f.class === "slow-query");

describe("slow-query (#292)", () => {
  test("a slow call raises the fault once, a fast one does not; acknowledged, the same measurement does not raise it again, a later slow call does", async () => {
    const { w, slow } = await world();
    await w.alarm();
    await w.alarm();
    expect(slowFaults(w)).toEqual([]);

    slow.ms = SLOW_QUERY_MS - 1; // fast enough
    await w.alarm();
    await w.alarm();
    expect(slowFaults(w)).toEqual([]);

    slow.ms = SLOW_QUERY_MS;
    await w.alarm(); // measured after this sweep
    expect(slowFaults(w)).toEqual([]);
    await w.alarm(); // raised by the next
    await w.alarm();
    const [f] = slowFaults(w);
    expect(slowFaults(w)).toHaveLength(1);
    expect(f).toMatchObject({ subject: "factory", resolved_seq: null, detail: { ms: SLOW_QUERY_MS, statement: "UPDATE factory SET tick_at = ? WHERE id = ?" } });
    expect(w.alerts.sent.filter((a) => a.fault.class === "slow-query")).toHaveLength(1); // the existing alert path

    await w.send("FaultAcked", { fault: f!.id }, "owner:leo");
    await w.alarm();
    await w.alarm();
    expect(slowFaults(w)).toHaveLength(1);
    expect(slowFaults(w)[0]!.resolved_seq).not.toBeNull();

    slow.ms = SLOW_QUERY_MS + 100;
    await w.alarm();
    await w.alarm();
    expect(slowFaults(w)).toHaveLength(2);
    expect(slowFaults(w)[1]).toMatchObject({ resolved_seq: null, detail: { ms: SLOW_QUERY_MS + 100 } });
  });

  test("a slow call measured for a sweep that throws is seen by a later sweep, and raises the fault once (T128)", async () => {
    const slow = { ms: 0, on: TICK };
    const fail = { on: false };
    const db = memory();
    let w: World | undefined;
    const lag = (q: string) => {
      if (q === slow.on && slow.ms > 0 && w !== undefined) {
        w.clock.advance(slow.ms);
        slow.ms = 0;
      }
    };
    const timed: Sql = {
      exec(q: string, p?: readonly SqlValue[]): SqlRow[] {
        lag(q);
        if (fail.on && q.includes("FROM effects WHERE state = 'failed' AND fault_id IS NULL")) {
          fail.on = false;
          throw new Error("the read of failed effects failed");
        }
        return db.exec(q, p);
      },
      iterate: (q, p) => {
        lag(q);
        return db.iterate(q, p);
      },
      transaction: (fn) => db.transaction(fn),
    };
    w = await new World(timed).start(1);
    await w.alarm();
    await w.alarm();
    slow.ms = SLOW_QUERY_MS;
    await w.alarm(); // measured after this sweep
    fail.on = true;
    await expect(w.alarm()).rejects.toThrow(); // the sweep that took it throws
    await w.alarm();
    await w.alarm();
    expect(slowFaults(w).map((f) => f.detail.ms)).toEqual([SLOW_QUERY_MS]);
  });

  test("a slow call before the acknowledgement is the old fault's: it raises nothing after it (review round 3)", async () => {
    const { w, slow } = await world();
    slow.ms = SLOW_QUERY_MS;
    await w.alarm();
    await w.alarm();
    const [f] = slowFaults(w);
    slow.ms = SLOW_QUERY_MS + 1;
    await w.alarm(); // measured after this sweep, while the fault is open
    await w.send("FaultAcked", { fault: f!.id }, "owner:leo"); // a new window starts
    await w.alarm();
    await w.alarm();
    await w.alarm();
    expect(slowFaults(w).map((x) => x.resolved_seq === null)).toEqual([false]);
  });

  test("a slow call after the acknowledgement raises a new fault, in the sweep after the one that resolves the old (review rounds 1 and 3)", async () => {
    const { w, slow } = await world();
    slow.ms = SLOW_QUERY_MS;
    await w.alarm();
    await w.alarm();
    const [f] = slowFaults(w);
    await w.send("FaultAcked", { fault: f!.id }, "owner:leo");
    slow.on = "SELECT 'probe'";
    slow.ms = SLOW_QUERY_MS + 1;
    w.factory.x.db.exec("SELECT 'probe'"); // after the acknowledgement, before the sweep that resolves it
    await w.alarm(); // resolves the old fault only: its issue is closed before a new one is opened
    expect(slowFaults(w).map((x) => x.resolved_seq === null)).toEqual([false]);
    await w.alarm();
    expect(slowFaults(w).map((x) => [x.resolved_seq === null, x.detail.ms])).toEqual([[false, SLOW_QUERY_MS], [true, SLOW_QUERY_MS + 1]]);
  });

  test("a replayed acknowledgement (the same request key) does not start the window again (review round 4)", async () => {
    const { w, slow } = await world();
    const auth = await ownerAuth(async () => []);
    const ack = (id: number) =>
      owner(w.factory, auth, new Request(`http://factory/faults/${id}/ack`, { method: "POST", headers: { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": "ack-once" }, body: "{}" }));
    slow.ms = SLOW_QUERY_MS;
    await w.alarm();
    await w.alarm();
    const [f] = slowFaults(w);
    expect((await ack(f!.id)).status).toBe(200);
    slow.on = "SELECT 'probe'";
    slow.ms = SLOW_QUERY_MS + 1;
    w.factory.x.db.exec("SELECT 'probe'"); // after the acknowledgement
    expect((await ack(f!.id)).status).toBe(200); // the reply was lost: the owner retries with the same key
    await w.alarm();
    await w.alarm();
    expect(slowFaults(w).map((x) => [x.resolved_seq === null, x.detail.ms])).toEqual([[false, SLOW_QUERY_MS], [true, SLOW_QUERY_MS + 1]]);
  });

  test("the alert's statement text carries no parameter values, and says how to stop the reminders", async () => {
    const { w, slow } = await world();
    slow.ms = 750;
    await w.alarm();
    const tickAt = w.clock.now(); // the value TICK wrote
    await w.alarm();
    const f = slowFaults(w)[0]!;
    const body = formatFaultBody(f, "@owner");
    expect(body).toContain("- ms: `750`");
    expect(body).toContain("- statement: `UPDATE factory SET tick_at = ? WHERE id = ?`");
    expect(body).not.toContain(String(tickAt));
    expect(faultAction(f)).toContain(`took 750 ms: UPDATE factory SET tick_at = ? WHERE id = ?.`);
    expect(faultAction(f)).toContain(`scripts/factory ack ${f.id}`);
  });

  test("GET /factory shows the slowest call since the last sweep", async () => {
    const { w, slow } = await world();
    const auth = await ownerAuth(async () => []);
    const get = async () => (await (await owner(w.factory, auth, new Request("http://factory/factory", { headers: { authorization: `Bearer ${OWNER_TOKEN}` } }))).json() as { db: unknown }).db as { slowest_ms: number };
    await w.alarm();
    slow.ms = 42;
    await w.alarm();
    expect(await get()).toEqual({ slowest_ms: 42, statement: "UPDATE factory SET tick_at = ? WHERE id = ?", slowest_rows_read: null, rows_read_statement: null });
    await w.alarm(); // the sweep takes it
    expect((await get()).slowest_ms).toBe(0);
  });

  test("rows read, where the platform counts them, raise it at SLOW_QUERY_ROWS while the clock reads 0 ms", () => {
    const calls = { slowest_ms: 0, statement: "SELECT ?", slowest_rows_read: SLOW_QUERY_ROWS - 1, rows_read_statement: "SELECT * FROM events" };
    const raise = (c: typeof calls) => CONDITIONS["slow-query"].raise({ calls: c } as never, 0, {} as never);
    expect(raise(calls)).toEqual([]);
    expect(raise({ ...calls, slowest_rows_read: SLOW_QUERY_ROWS }).map((k) => k.detail)).toEqual([{ rows_read: SLOW_QUERY_ROWS, statement: "SELECT * FROM events" }]);
    expect(faultAction({ class: "slow-query", detail: { rows_read: SLOW_QUERY_ROWS, statement: "SELECT * FROM events" } })).toContain(`read ${SLOW_QUERY_ROWS} rows: SELECT * FROM events.`);
    expect(CONDITIONS["slow-query"].raise({} as never, 0, {} as never)).toEqual([]); // no record yet
  });
});

describe("review round 2 (#292)", () => {
  test("the owner's read-only query is timed under a fixed label: its text reaches neither GET /factory nor the alert", async () => {
    const { w, slow } = await world();
    const auth = await ownerAuth(async () => []);
    const send = (path: string, init: RequestInit = {}) =>
      owner(w.factory, auth, new Request(`http://factory${path}`, { headers: { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": "q", "content-type": "application/json" }, ...init }));
    const sql = "SELECT 'harmless-sentinel' AS s, id AS sentinel_column FROM factory -- sentinel comment";
    await w.alarm(); // a fresh window
    slow.on = sql;
    slow.ms = SLOW_QUERY_MS;
    expect((await send("/factory/sql", { method: "POST", body: JSON.stringify({ sql, params: [] }) })).status).toBe(200);
    const shown = (await (await send("/factory")).json() as { db: unknown }).db;
    expect(shown).toMatchObject({ slowest_ms: SLOW_QUERY_MS, statement: OWNER_QUERY });
    expect(JSON.stringify(shown)).not.toContain("sentinel");
    await w.alarm();
    const f = slowFaults(w)[0]!;
    expect(f.detail).toEqual({ ms: SLOW_QUERY_MS, statement: OWNER_QUERY });
    expect(formatFaultBody(f, "@owner")).not.toContain("sentinel");
    expect(faultAction(f)).not.toContain("sentinel");
  });

  test("the production object hands its wiring the timed database: the GitHub adapter's reads are timed too", async () => {
    const raw = new DatabaseSync(":memory:");
    const w = new World();
    let wired: Sql | undefined;
    let lag = false; // only the wiring's own read below is slow
    const ctx: DurableState = {
      storage: {
        sql: {
          exec: (q: string, ...b: SqlValue[]) => {
            if (lag && q === "SELECT * FROM tickets WHERE id = ?") w.clock.advance(SLOW_QUERY_MS);
            const rows = raw.prepare(q).all(...b) as SqlRow[];
            return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
          },
        },
        transactionSync: (fn) => fn(),
        setAlarm: async () => {},
      },
      blockConcurrencyWhile: (fn) => fn(),
      waitUntil: () => {},
    };
    const Obj = factoryObject((_env, db) => {
      wired = db;
      return { github: w.github, alerts: w.alerts, clock: w.clock, env: ENV, schema: SCHEMA, config_hash: "c".repeat(64) };
    });
    const obj = new Obj(ctx, {});
    await obj.factory.settled();
    lag = true;
    expect(row(wired!, "tickets", 1)).toBeUndefined(); // what prNumberForTicket does (server/prod/wiring.ts)
    expect(obj.factory.dbCalls()).toMatchObject({ slowest_ms: SLOW_QUERY_MS, statement: "SELECT * FROM tickets WHERE id = ?" });
  });
});

describe("timedSql (#292)", () => {
  // A Durable Object's storage over Node's SQLite, its cursor counting rows read as the platform's does.
  function storage(db: DatabaseSync): DurableStorage {
    return {
      sql: {
        exec(query: string, ...bindings: SqlValue[]) {
          const rows = db.prepare(query).all(...bindings) as SqlRow[];
          return Object.assign(rows[Symbol.iterator](), { toArray: () => rows, rowsRead: rows.length * 10, [Symbol.iterator]() { return rows[Symbol.iterator](); } });
        },
      },
      transactionSync: (fn) => fn(),
    };
  }

  test("changes nothing a call returns or throws, and keeps the slowest by time and by rows read", () => {
    let t = 0;
    const raw = new DatabaseSync(":memory:");
    const plain = nodeSql(raw);
    const db = timedSql(durableSql(storage(raw)), () => t);
    plain.exec("CREATE TABLE t (x INTEGER)");
    for (let i = 0; i < 5; i++) plain.exec("INSERT INTO t VALUES (?)", [i]);
    const q = "SELECT x FROM t WHERE x >= ? ORDER BY x";
    expect(db.exec(q, [2])).toEqual(plain.exec(q, [2]));
    expect([...db.iterate(q, [0])]).toEqual(plain.exec(q, [0]));
    expect(() => db.exec("SELECT nope FROM t")).toThrow();
    expect(db.take()).toMatchObject({ slowest_ms: 0, slowest_rows_read: 50, rows_read_statement: "SELECT x FROM t WHERE x >= ? ORDER BY x" });
    // a walk's time is its steps' time, recorded when it ends; time between steps is not the call's
    const walk = timedSql(nodeSql(raw), () => (t += 1));
    const it = walk.iterate("SELECT x FROM t", [])[Symbol.iterator]();
    it.next();
    t += 1000;
    expect(walk.peek().statement).toBeNull();
    it.return!();
    expect(walk.peek()).toMatchObject({ slowest_ms: 3, statement: "SELECT x FROM t" });
    const timed = timedSql(nodeSql(raw), () => (t += 7));
    timed.exec("SELECT count(*) FROM t WHERE x = ?", [123456]);
    expect(timed.take()).toEqual({ slowest_ms: 7, statement: "SELECT count(*) FROM t WHERE x = ?", slowest_rows_read: null, rows_read_statement: null });
    expect(timed.peek()).toEqual({ slowest_ms: 0, statement: null, slowest_rows_read: null, rows_read_statement: null });
  });

  test("giveBack merges a taken record into what has been recorded since, the larger time and rows read kept (T128)", () => {
    let t = 0;
    const raw = new DatabaseSync(":memory:");
    nodeSql(raw).exec("CREATE TABLE t (x INTEGER)");
    nodeSql(raw).exec("INSERT INTO t VALUES (1), (2)");
    const db = timedSql(durableSql(storage(raw)), () => (t += 5));
    db.exec("SELECT x FROM t WHERE x = ?", [1]);
    const taken = db.take();
    expect(taken).toEqual({ slowest_ms: 5, statement: "SELECT x FROM t WHERE x = ?", slowest_rows_read: 10, rows_read_statement: "SELECT x FROM t WHERE x = ?" });
    db.exec("SELECT x FROM t");
    db.giveBack({ ...taken, slowest_ms: 9 });
    expect(db.take()).toEqual({ slowest_ms: 9, statement: "SELECT x FROM t WHERE x = ?", slowest_rows_read: 20, rows_read_statement: "SELECT x FROM t" });
    db.giveBack(taken);
    expect(db.peek()).toEqual(taken);
    expect(db.take()).toEqual(taken);
  });

  test("a window whose calls all took 0 ms shows no statement; one with a call that took time shows it; rows read alike in both (T118)", () => {
    let t = 0;
    const raw = new DatabaseSync(":memory:");
    nodeSql(raw).exec("CREATE TABLE t (x INTEGER)");
    nodeSql(raw).exec("INSERT INTO t VALUES (1), (2)");
    const db = timedSql(durableSql(storage(raw)), () => t);
    const rowsRead = { slowest_rows_read: 20, rows_read_statement: "SELECT x FROM t" };
    db.exec("SELECT count(*) FROM t WHERE x = ?", [1]);
    db.exec("SELECT x FROM t");
    expect(db.take()).toEqual({ slowest_ms: 0, statement: null, ...rowsRead });
    const tick = timedSql(durableSql(storage(raw)), () => (t += 5));
    tick.exec("SELECT count(*) FROM t WHERE x = ?", [1]);
    tick.exec("SELECT x FROM t");
    expect(tick.take()).toEqual({ slowest_ms: 5, statement: "SELECT count(*) FROM t WHERE x = ?", ...rowsRead });
  });

  test("the statement text: literals become ?, spaces collapse, cut to STATEMENT_MAX", () => {
    expect(statementText("SELECT *\n  FROM runners WHERE token_hash = 'secret''s' AND id = 42 AND x > 1.5")).toBe("SELECT * FROM runners WHERE token_hash = ? AND id = ? AND x > ?");
    expect(statementText("SELECT t2.a FROM t2")).toBe("SELECT t2.a FROM t2");
    // review round 1: hex, blobs, exponents, double-quoted text, comments, and an unclosed quote show nothing
    expect(statementText(`SELECT 0xDEADBEEF, X'C0FFEE', 1e+10, .5, "s3cret" -- note: hunter2\nFROM t /* pin 9876 */ WHERE a = 'open`))
      .toBe("SELECT ?, ?, ?, ?, ? FROM t WHERE a = ?");
    // review round 3: a quote inside a backtick or bracket identifier is the identifier's
    expect(statementText("SELECT `a\"b`, [c\"d] FROM t WHERE x = 'v\"secret-tail'")).toBe("SELECT `a\"b`, [c\"d] FROM t WHERE x = ?");
    expect(statementText(`SELECT ${"x, ".repeat(200)}y`)).toHaveLength(STATEMENT_MAX);
  });
});

describe("the export's whole-table reads (T117)", () => {
  // A Durable Object's storage over Node's SQLite. Its cursor counts rows read as the platform would: a
  // statement over `big` reads every row of it, unless it reads a range of rowids; any other, the rows it returns.
  function storage(raw: DatabaseSync): DurableStorage {
    return {
      sql: {
        exec(query: string, ...bindings: SqlValue[]) {
          const rows = raw.prepare(query).all(...bindings) as SqlRow[];
          const read = /\bFROM big\b(?! WHERE rowid BETWEEN)/.test(query) ? (raw.prepare("SELECT COUNT(*) AS n FROM big").get() as { n: number }).n : rows.length;
          return Object.assign(rows[Symbol.iterator](), { toArray: () => rows, rowsRead: read, [Symbol.iterator]() { return rows[Symbol.iterator](); } });
        },
      },
      transactionSync(fn) {
        raw.exec("BEGIN");
        try {
          const r = fn();
          raw.exec("COMMIT");
          return r;
        } catch (err) {
          raw.exec("ROLLBACK");
          throw err;
        }
      },
    };
  }

  test("an export over a table past SLOW_QUERY_ROWS raises no fault, its reads shown under EXPORT_SCAN; an ordinary read of it still raises one", async () => {
    const raw = new DatabaseSync(":memory:");
    const w = new World(durableSql(storage(raw)));
    const bucket = new MemoryBucket();
    w.restart(w.db, bucket);
    await w.start(1);
    raw.exec("CREATE TABLE big (x INTEGER)");
    raw.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${SLOW_QUERY_ROWS}) INSERT INTO big SELECT i FROM n`);

    await w.alarm(); // the first export
    const manifest = (await readManifest(historyBucket(bucket, w.db)))!;
    expect(manifest.rows.big).toBe(SLOW_QUERY_ROWS);
    const shown = w.factory.dbCalls();
    expect(shown).toMatchObject({ slowest_rows_read: SLOW_QUERY_ROWS, rows_read_statement: EXPORT_SCAN });
    expect(JSON.stringify(shown)).not.toMatch(/FROM big|SELECT COUNT|SELECT DISTINCT/); // never their text
    await w.alarm(); // the sweep takes it
    await w.alarm();
    expect(slowFaults(w)).toEqual([]);

    w.factory.x.db.exec("SELECT COUNT(*) AS n FROM big");
    await w.alarm();
    expect(slowFaults(w).map((f) => f.detail)).toEqual([{ rows_read: SLOW_QUERY_ROWS, statement: "SELECT COUNT(*) AS n FROM big" }]);
  });

  test("timedSql: an exempt call is timed and shown under its label by peek, never in what take returns", () => {
    let t = 0;
    const raw = new DatabaseSync(":memory:");
    raw.exec("CREATE TABLE t (x INTEGER)");
    const plain = nodeSql(raw);
    const lag = new Map<string, number>(); // what a statement takes on the clock
    const inner: Sql = {
      exec: (q, p) => {
        t += lag.get(q) ?? 0;
        return plain.exec(q, p);
      },
      iterate: (q, p) => plain.iterate(q, p),
      transaction: (fn) => plain.transaction(fn),
    };
    const db = timedSql(inner, () => t);
    const scan = "SELECT COUNT(*) AS n FROM t WHERE x <> 'sentinel'";
    lag.set(scan, SLOW_QUERY_MS);
    expect(db.exempt(EXPORT_SCAN).exec(scan)).toEqual([{ n: 0 }]);
    expect([...db.exempt(EXPORT_SCAN).iterate("SELECT x FROM t")]).toEqual([]);
    expect(db.peek()).toEqual({ slowest_ms: SLOW_QUERY_MS, statement: EXPORT_SCAN, slowest_rows_read: null, rows_read_statement: null });
    expect(db.take()).toEqual({ slowest_ms: 0, statement: null, slowest_rows_read: null, rows_read_statement: null });
    expect(db.peek().statement).toBeNull(); // take starts both again

    lag.set(scan, SLOW_QUERY_MS + 1);
    lag.set("SELECT x FROM t", SLOW_QUERY_MS);
    db.exempt(EXPORT_SCAN).exec(scan);
    db.exec("SELECT x FROM t");
    expect(db.peek()).toMatchObject({ slowest_ms: SLOW_QUERY_MS + 1, statement: EXPORT_SCAN });
    expect(db.take()).toMatchObject({ slowest_ms: SLOW_QUERY_MS, statement: "SELECT x FROM t" }); // an ordinary call still counts
  });
});
