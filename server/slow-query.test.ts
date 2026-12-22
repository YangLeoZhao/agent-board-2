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
import { World } from "./test/world.ts";

// The alarm's own write, after the sweep: its time and its id are the values that must not be shown.
const TICK = "UPDATE factory SET tick_at = ? WHERE id = 1";

// A World whose next TICK takes `slow.ms` on its injected clock.
async function world(): Promise<{ w: World; slow: { ms: number } }> {
  const slow = { ms: 0 };
  const db = memory();
  let w: World | undefined;
  const timed: Sql = {
    exec(q: string, p?: readonly SqlValue[]): SqlRow[] {
      if (q === TICK && slow.ms > 0 && w !== undefined) {
        w.clock.advance(slow.ms);
        slow.ms = 0;
      }
      return db.exec(q, p);
    },
    iterate: (q, p) => db.iterate(q, p),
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

  test("a slow call measured between the acknowledgement and the sweep that resolves the fault raises a new one in that sweep (review round 1)", async () => {
    const { w, slow } = await world();
    slow.ms = SLOW_QUERY_MS;
    await w.alarm();
    await w.alarm();
    const [f] = slowFaults(w);
    slow.ms = SLOW_QUERY_MS + 1;
    await w.alarm(); // measured after this sweep, while the first is open
    await w.send("FaultAcked", { fault: f!.id }, "owner:leo");
    await w.alarm(); // resolves the first and raises the second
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

  test("the statement text: literals become ?, spaces collapse, cut to STATEMENT_MAX", () => {
    expect(statementText("SELECT *\n  FROM runners WHERE token_hash = 'secret''s' AND id = 42 AND x > 1.5")).toBe("SELECT * FROM runners WHERE token_hash = ? AND id = ? AND x > ?");
    expect(statementText("SELECT t2.a FROM t2")).toBe("SELECT t2.a FROM t2");
    // review round 1: hex, blobs, exponents, double-quoted text, comments, and an unclosed quote show nothing
    expect(statementText(`SELECT 0xDEADBEEF, X'C0FFEE', 1e+10, .5, "s3cret" -- note: hunter2\nFROM t /* pin 9876 */ WHERE a = 'open`))
      .toBe("SELECT ?, ?, ?, ?, ? FROM t WHERE a = ?");
    expect(statementText(`SELECT ${"x, ".repeat(200)}y`)).toHaveLength(STATEMENT_MAX);
  });
});
