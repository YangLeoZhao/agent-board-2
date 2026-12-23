// The one way server code reaches SQLite: a statement with its parameters,
// and a transaction that commits when `fn` returns and rolls back when it
// throws. A refused constraint (CHECK, UNIQUE, FOREIGN KEY, NOT NULL, or a
// trigger's RAISE) surfaces as ConstraintError on both implementations.
import type { DatabaseSync } from "node:sqlite";

export type SqlValue = string | number | null;
export type SqlRow = Record<string, SqlValue>;

export interface Sql {
  exec(query: string, params?: readonly SqlValue[]): SqlRow[];
  iterate(query: string, params?: readonly SqlValue[]): Iterable<SqlRow>;
  transaction<R>(fn: () => R): R;
  // The rows SQLite read for the latest statement, where the platform counts them (a Durable Object's cursor).
  rowsRead?(): number | null;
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
  readonly sql: { exec(query: string, ...bindings: SqlValue[]): Iterable<SqlRow> & { toArray(): SqlRow[]; readonly rowsRead?: number } };
  transactionSync<R>(fn: () => R): R;
}

// A Durable Object's SQLite. Its errors carry the SQLite code as text.
export function durableSql(storage: DurableStorage): Sql {
  const wrapErr = (err: unknown): never => {
    if (/SQLITE_CONSTRAINT/.test((err as Error).message)) throw new ConstraintError((err as Error).message);
    throw err;
  };
  let last: { readonly rowsRead?: number } | null = null; // the latest statement's cursor
  return {
    exec(query, params = []) {
      last = null;
      try {
        const cursor = (last = storage.sql.exec(query, ...params));
        return cursor.toArray();
      } catch (err) {
        return wrapErr(err);
      }
    },
    iterate(query, params = []) {
      last = null;
      try {
        const cursor = (last = storage.sql.exec(query, ...params));
        return {
          [Symbol.iterator]() {
            const it = cursor[Symbol.iterator]();
            return {
              next() {
                last = cursor; // the walk is the latest statement again
                try {
                  return it.next();
                } catch (err) {
                  return wrapErr(err);
                }
              },
              return() {
                last = cursor;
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
    rowsRead: () => last?.rowsRead ?? null,
  };
}

// The text of a statement as it is shown (#292): its comments dropped and its literals replaced by `?`
// (quoted text, blobs, and numbers in any form), so that neither a parameter nor a value written into
// the text appears; its spaces collapsed; cut to STATEMENT_MAX. Read left to right, so a quote inside a
// `backtick` or [bracket] identifier is the identifier's. Only the code's statements come here: SQL that
// someone else wrote is recorded under a label (timedSql `labelled`).
export const STATEMENT_MAX = 200;
export const statementText = (query: string): string =>
  query
    .replace(/`(?:[^`]|``)*`?|\[[^\]]*\]?|'(?:[^']|'')*'?|"(?:[^"]|"")*"?|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g,
      (m) => (m[0] === "`" || m[0] === "[" ? m : m[0] === "'" || m[0] === '"' ? "?" : " "))
    .replace(/\b[xX]\?/g, "?")
    .replace(/(?<![\w$])\.?\d(?:[eE][+-]\d|[\w.])*/g, "?")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, STATEMENT_MAX);

// The costliest calls since the last `take`: the one that took longest, and the one that read most rows.
export interface DbCalls {
  readonly slowest_ms: number;
  readonly statement: string | null;
  readonly slowest_rows_read: number | null;
  readonly rows_read_statement: string | null;
}

export interface TimedSql extends Sql {
  peek(): DbCalls; // the record so far
  take(): DbCalls; // the record, which then starts again
  // A record `take` returned, merged into what has been recorded since, the larger time and the larger rows
  // read kept with their statements: for a fault sweep that took it and then threw, so the next sees it.
  giveBack(taken: DbCalls): void;
  // The same database, its calls timed and recorded under `label` in place of their text: for SQL that
  // someone outside the code wrote (the owner's read-only query), whose text is never shown.
  labelled(label: string): Sql;
  // As `labelled`, but shown by `peek` only, never in what `take` returns: for a read of a whole table
  // on purpose (the export's), which is never the reason for a slow-query fault.
  exempt(label: string): Sql;
}

// Every call through `inner` timed in milliseconds by `now` (#292), kept in memory only. It changes
// nothing a call does or returns; the text is made when the record is read.
export function timedSql(inner: Sql, now: () => number): TimedSql {
  interface Rec { readonly n: number; readonly query: string | null; readonly label: string | null }
  const none: Rec = { n: -1, query: null, label: null };
  interface Costliest { ms: Rec; rows: Rec }
  const all: Costliest = { ms: none, rows: none }; // what `peek` shows
  const counted: Costliest = { ms: none, rows: none }; // what `take` returns: all but the exempt calls
  const record = (query: string, label: string | null, exempt: boolean, t: number) => {
    const r = inner.rowsRead?.() ?? null;
    for (const c of exempt ? [all] : [all, counted]) {
      if (t > c.ms.n) c.ms = { n: t, query, label };
      if (r !== null && r > c.rows.n) c.rows = { n: r, query, label };
    }
  };
  const shown = (r: Rec) => r.label ?? (r.query === null ? null : statementText(r.query));
  const calls = ({ ms, rows }: Costliest): DbCalls => ({
    slowest_ms: Math.max(ms.n, 0),
    statement: ms.n > 0 ? shown(ms) : null, // at 0 ms (Cloudflare's clock stands still) it is only the first call
    slowest_rows_read: rows.n < 0 ? null : rows.n,
    rows_read_statement: shown(rows),
  });
  const view = (label: string | null, exempt = false): Sql => ({
    exec(query, params) {
      const t0 = now();
      try {
        return inner.exec(query, params);
      } finally {
        record(query, label, exempt, now() - t0);
      }
    },
    // A cursor reads as it is walked: its time is the call's and each step's, recorded when it ends.
    iterate(query, params) {
      let spent = 0;
      let open = true;
      const time = <R>(fn: () => R): R => {
        const t0 = now();
        try {
          return fn();
        } finally {
          spent += now() - t0;
        }
      };
      const end = () => {
        if (open) record(query, label, exempt, spent);
        open = false;
      };
      const rowsOf = time(() => inner.iterate(query, params));
      return {
        [Symbol.iterator]() {
          const it = time(() => rowsOf[Symbol.iterator]());
          return {
            next() {
              try {
                const r = time(() => it.next());
                if (r.done === true) end();
                return r;
              } catch (err) {
                end();
                throw err;
              }
            },
            return() {
              const r = it.return ? it.return() : { done: true as const, value: undefined };
              end();
              return r;
            },
          };
        },
      };
    },
    transaction: (fn) => inner.transaction(fn),
    rowsRead: () => inner.rowsRead?.() ?? null,
  });
  return {
    ...view(null),
    labelled: (label) => view(label),
    exempt: (label) => view(label, true),
    peek: () => calls(all),
    take() {
      const r = calls(counted);
      all.ms = all.rows = counted.ms = counted.rows = none;
      return r;
    },
    giveBack(taken) {
      const ms: Rec = { n: taken.slowest_ms, query: null, label: taken.statement }; // its text is already shown
      const rows: Rec | null = taken.slowest_rows_read === null ? null : { n: taken.slowest_rows_read, query: null, label: taken.rows_read_statement };
      for (const c of [all, counted]) {
        if (ms.n > c.ms.n) c.ms = ms;
        if (rows !== null && rows.n > c.rows.n) c.rows = rows;
      }
    },
  };
}
