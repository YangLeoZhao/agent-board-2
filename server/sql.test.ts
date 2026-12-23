// Both Sql implementations: rows out, transactions that commit or roll back,
// and a refused constraint surfacing as ConstraintError.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { ConstraintError, durableSql, nodeSql, timedSql, type DurableStorage, type Sql, type SqlValue } from "./sql.ts";

// A stand-in for a Durable Object's storage, on node's SQLite. Its errors read
// as workerd's do (seen with miniflare 4.20260730.0), for example
// "CHECK constraint failed: x > 0: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_CHECK)"
// and "no such table: nowhere: SQLITE_ERROR". Issue 07 proves it against workerd itself.
function fakeStorage(db: DatabaseSync): DurableStorage {
  return {
    sql: {
      exec(query: string, ...bindings: SqlValue[]) {
        try {
          const rows = db.prepare(query).all(...bindings) as Record<string, SqlValue>[];
          return {
            toArray: () => rows,
            [Symbol.iterator]: () => rows[Symbol.iterator](),
          };
        } catch (err) {
          const code = (err as { errcode: number }).errcode % 256 === 19 ? "SQLITE_CONSTRAINT (extended: …)" : "SQLITE_ERROR";
          throw new Error(`${(err as Error).message}: ${code}`);
        }
      },
    },
    transactionSync(fn) {
      db.exec("BEGIN");
      try {
        const r = fn();
        db.exec("COMMIT");
        return r;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

const IMPLS: [string, () => Sql][] = [
  ["nodeSql", () => nodeSql(new DatabaseSync(":memory:"))],
  ["durableSql", () => durableSql(fakeStorage(new DatabaseSync(":memory:")))],
];

describe.each(IMPLS)("%s", (_, make) => {
  function table(): Sql {
    const db = make();
    db.exec("CREATE TABLE t (x INTEGER NOT NULL CHECK (x > 0))");
    return db;
  }
  const xs = (db: Sql) => db.exec("SELECT x FROM t ORDER BY x").map((r) => r.x);

  test("binds parameters and returns rows", () => {
    const db = table();
    db.exec("INSERT INTO t (x) VALUES (?), (?)", [2, 1]);
    expect(db.exec("SELECT x FROM t WHERE x > ? ORDER BY x", [0])).toEqual([{ x: 1 }, { x: 2 }]);
  });

  test("a transaction commits what fn wrote and returns its value", () => {
    const db = table();
    expect(db.transaction(() => (db.exec("INSERT INTO t (x) VALUES (1)"), "done"))).toBe("done");
    expect(xs(db)).toEqual([1]);
  });

  test("a transaction rolls back when fn throws, and rethrows", () => {
    const db = table();
    const boom = new Error("boom");
    expect(() => db.transaction(() => {
      db.exec("INSERT INTO t (x) VALUES (1)");
      throw boom;
    })).toThrow(boom);
    expect(xs(db)).toEqual([]);
  });

  test("a refused constraint is a ConstraintError", () => {
    const db = table();
    expect(() => db.exec("INSERT INTO t (x) VALUES (0)")).toThrow(ConstraintError);
    expect(() => db.exec("INSERT INTO t (x) VALUES (NULL)")).toThrow(ConstraintError);
  });

  test("any other error is not, even one that names a constraint", () => {
    const db = table();
    let err: unknown;
    try {
      db.exec("INSERT INTO CONSTRAINTS (x) VALUES (1)"); // "no such table: CONSTRAINTS"
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ConstraintError);
  });
});

test("timedSql: a cursor that throws while it is walked is still timed, and its error reaches the caller", () => {
  let t = 0;
  const boom = new Error("boom");
  const inner: Sql = {
    ...nodeSql(new DatabaseSync(":memory:")),
    iterate: () => ({
      [Symbol.iterator]: () => ({
        next(): IteratorResult<Record<string, SqlValue>> {
          t += 700;
          throw boom;
        },
      }),
    }),
  };
  const db = timedSql(inner, () => t);
  expect(() => [...db.iterate("SELECT x FROM t")]).toThrow(boom);
  expect(db.take()).toMatchObject({ slowest_ms: 700, statement: "SELECT x FROM t" });
});
