// The one way server code reaches SQLite: a statement with its parameters,
// and a transaction that commits when `fn` returns and rolls back when it
// throws. A refused constraint (CHECK, UNIQUE, FOREIGN KEY, NOT NULL, or a
// trigger's RAISE) surfaces as ConstraintError on both implementations.
import type { DatabaseSync } from "node:sqlite";

export type SqlValue = string | number | null;
export type SqlRow = Record<string, SqlValue>;

export interface Sql {
  exec(query: string, params?: readonly SqlValue[]): SqlRow[];
  iterate?(query: string, params?: readonly SqlValue[]): Iterable<SqlRow>;
  transaction<R>(fn: () => R): R;
}

export class ConstraintError extends Error {}

// Node's built-in SQLite, for tests. SQLITE_CONSTRAINT is primary result code 19.
export function nodeSql(db: DatabaseSync): Sql {
  const wrapErr = (err: unknown): never => {
    if (((err as { errcode?: number }).errcode ?? 0) % 256 === 19) throw new ConstraintError((err as Error).message);
    throw err;
  };
  const run = (query: string, params: readonly SqlValue[]): SqlRow[] => {
    try {
      return db.prepare(query).all(...params) as SqlRow[];
    } catch (err) {
      return wrapErr(err);
    }
  };
  return {
    exec: (query, params = []) => run(query, params),
    iterate(query, params = []) {
      try {
        const it = db.prepare(query).iterate(...params) as IterableIterator<SqlRow>;
        return {
          [Symbol.iterator]() {
            return {
              next() {
                try {
                  return it.next();
                } catch (err) {
                  return wrapErr(err);
                }
              },
              return() {
                return it.return ? it.return() : { done: true as const, value: undefined };
              },
            };
          },
        };
      } catch (err) {
        return wrapErr(err);
      }
    },
    transaction(fn) {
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

// The part of a Durable Object's `ctx.storage` this uses. Its SQL API refuses
// BEGIN and COMMIT: a transaction is `transactionSync`.
export interface DurableStorage {
  readonly sql: { exec(query: string, ...bindings: SqlValue[]): Iterable<SqlRow> & { toArray(): SqlRow[] } };
  transactionSync<R>(fn: () => R): R;
}

// A Durable Object's SQLite. Its errors carry the SQLite code as text.
export function durableSql(storage: DurableStorage): Sql {
  const wrapErr = (err: unknown): never => {
    if (/SQLITE_CONSTRAINT/.test((err as Error).message)) throw new ConstraintError((err as Error).message);
    throw err;
  };
  return {
    exec(query, params = []) {
      try {
        return storage.sql.exec(query, ...params).toArray();
      } catch (err) {
        return wrapErr(err);
      }
    },
    iterate(query, params = []) {
      try {
        const cursor = storage.sql.exec(query, ...params);
        return {
          [Symbol.iterator]() {
            const it = cursor[Symbol.iterator]();
            return {
              next() {
                try {
                  return it.next();
                } catch (err) {
                  return wrapErr(err);
                }
              },
              return() {
                return it.return ? it.return() : { done: true as const, value: undefined };
              },
            };
          },
        };
      } catch (err) {
        return wrapErr(err);
      }
    },
    transaction: (fn) => storage.transactionSync(fn),
  };
}
