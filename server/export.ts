// Getting the data out (design §8.1, issue #24):
// 1. Append-only, restartable export of `events` (NDJSON chunks) plus `UNLOGGED`
//    columns (server/store.ts) to object storage, and full restore/replay into an
//    empty SQLite database.
// 2. Owner-only read-only SQL execution for `POST /factory/sql`, refusing every
//    statement that writes, alters schema, runs pragmas, or chains statements.
import type { Seq, Ts } from "../core/types.ts";
import { MIGRATIONS, type Migration } from "./migrations.ts";
import type { Sql, SqlRow, SqlValue } from "./sql.ts";
import {
  applyUnlogged,
  init,
  readUnlogged,
  replayLoggedEvents,
  type Env,
  type LoggedEventRow,
  type UnloggedSnapshot,
} from "./store.ts";

// ------------------------------------------------------------------ object storage

export interface ObjectBucket {
  get(key: string): Promise<string | null>;
  put(key: string, body: string): Promise<void>;
  list(prefix: string): Promise<readonly string[]>;
}

// Minimal Cloudflare R2 binding surface.
export interface R2Like {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string): Promise<unknown>;
  list(opts: { prefix?: string; cursor?: string }): Promise<{
    objects: readonly { key: string }[];
    truncated: boolean;
    cursor?: string | undefined;
  }>;
}

export function r2Bucket(r2: R2Like): ObjectBucket {
  return {
    async get(key) {
      const obj = await r2.get(key);
      return obj === null ? null : obj.text();
    },
    async put(key, body) {
      await r2.put(key, body);
    },
    async list(prefix) {
      const keys: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await r2.list(cursor === undefined ? { prefix } : { prefix, cursor });
        for (const o of page.objects) keys.push(o.key);
        if (!page.truncated || page.cursor === undefined) break;
        cursor = page.cursor;
      }
      return keys;
    },
  };
}

// The objects under `prefix`, with keys relative to it.
export function under(bucket: ObjectBucket, prefix: string): ObjectBucket {
  if (prefix === "") return bucket;
  return {
    get: (key) => bucket.get(prefix + key),
    put: (key, body) => bucket.put(prefix + key, body),
    list: async (p) => (await bucket.list(prefix + p)).map((k) => k.slice(prefix.length)),
  };
}

// Where this history exports: the bucket's root, or, after a fresh start (server/fresh.ts),
// the prefix its first event names, so that no object of an earlier history is read or overwritten.
export function historyPrefix(db: Sql): string {
  const r = db.exec("SELECT json_extract(payload, '$.export_prefix') AS p FROM events WHERE seq = 1 AND kind = 'HistoryStarted' AND rejected IS NULL")[0];
  return typeof r?.p === "string" ? r.p : "";
}

// The objects an export is made of.
export async function exportKeys(bucket: ObjectBucket): Promise<string[]> {
  const files = (await bucket.list(EVENTS_PREFIX)).filter((k) => CHUNK_RE.test(k));
  for (const k of [UNLOGGED_KEY, STATE_KEY]) if ((await bucket.get(k)) !== null) files.push(k);
  return files.sort();
}

// The columns of an exported event, in the order a chunk's lines hold them.
const EVENT_COLUMNS = "seq, ts, kind, actor, ticket_id, job_id, dedup, payload, actions, rejected, ticket_after, config_hash";

// Events `from` to `to` of `db` as one chunk: its key and body.
export function eventChunk(db: Sql, from: Seq, to: Seq): [key: string, body: string] {
  const rows = db.exec(`SELECT ${EVENT_COLUMNS} FROM events WHERE seq BETWEEN ? AND ? ORDER BY seq`, [from, to]);
  return [`${EVENTS_PREFIX}${padSeq(from)}-${padSeq(to)}.ndjson`, rows.map((r) => JSON.stringify(r)).join("\n") + "\n"];
}

// Events 1 to `last` of `db` that the export at `bucket` lacks, as runs [from, to]. An event it
// holds that differs from the database's, or an `unlogged.json` not at `last`, throws.
export async function missingEvents(bucket: ObjectBucket, db: Sql, last: Seq): Promise<[Seq, Seq][]> {
  const held = new Map<Seq, string>();
  for (const key of (await bucket.list(EVENTS_PREFIX)).filter((k) => CHUNK_RE.test(k))) {
    for (const line of ((await bucket.get(key)) ?? "").split("\n")) {
      if (line.trim() === "") continue;
      const row = JSON.parse(line) as SqlRow;
      held.set(row.seq as Seq, JSON.stringify(row));
    }
  }
  const unlogged = await bucket.get(UNLOGGED_KEY);
  if (unlogged === null || (JSON.parse(unlogged) as UnloggedFile).seq !== last) throw new Error(`the export's ${UNLOGGED_KEY} is not at seq ${last}`);
  const runs: [Seq, Seq][] = [];
  for (const r of db.iterate(`SELECT ${EVENT_COLUMNS} FROM events WHERE seq <= ? ORDER BY seq`, [last])) {
    const seq = r.seq as Seq;
    const got = held.get(seq);
    if (got === undefined) {
      const run = runs.at(-1);
      if (run !== undefined && run[1] === seq - 1) run[1] = seq;
      else runs.push([seq, seq]);
    } else if (got !== JSON.stringify(r)) throw new Error(`the export's event ${seq} differs from the database's`);
  }
  return runs;
}

// ------------------------------------------------------------------ export & restore

const EVENTS_PREFIX = "events/";
const STATE_KEY = "state.json";
const UNLOGGED_KEY = "unlogged.json";
const CHUNK_RE = /^events\/(\d+)-(\d+)\.ndjson$/;
export const EXPORT_CHUNK_SIZE = 500;
export const SQL_MAX_ROWS = 10_000;
export const SQL_MAX_BYTES = 4 * 1024 * 1024;

function padSeq(seq: Seq): string {
  return String(seq).padStart(12, "0");
}

interface ExportState {
  readonly last_seq: Seq;
  readonly exported_at: Ts;
}

interface UnloggedFile {
  readonly seq: Seq;
  readonly exported_at: Ts;
  readonly tables: UnloggedSnapshot;
}

export interface ExportResult {
  readonly from_seq: Seq;
  readonly last_seq: Seq;
  readonly exported_events: number;
  readonly chunk_key: string | null;
}

async function lastExportedSeq(bucket: ObjectBucket): Promise<Seq> {
  let last = 0;
  const raw = await bucket.get(STATE_KEY);
  if (raw !== null) {
    const parsed = JSON.parse(raw) as Partial<ExportState>;
    if (typeof parsed.last_seq === "number" && Number.isInteger(parsed.last_seq) && parsed.last_seq > last) {
      last = parsed.last_seq;
    }
  }
  // Recover the true high-water mark from written event chunks if a prior run
  // crashed after writing a chunk and before updating state.json.
  for (const key of await bucket.list(EVENTS_PREFIX)) {
    const m = CHUNK_RE.exec(key);
    if (m !== null) {
      const end = Number(m[2]);
      if (Number.isInteger(end) && end > last) last = end;
    }
  }
  return last;
}

// Append-only, restartable export of `events` past the last exported `seq`, plus
// the current `UNLOGGED` columns so a restore reproduces every table without
// re-executing effects that already ran.
// Note: `readUnlogged(db)` scans effects/faults/jobs/runners once per export (hourly
// when `Wiring.export` is configured), outside the regular 60s alarm hot path.
export async function exportIncremental(
  db: Sql,
  root: ObjectBucket,
  now: Ts,
  chunkSize = EXPORT_CHUNK_SIZE,
): Promise<ExportResult> {
  const bucket = under(root, historyPrefix(db));
  const fromSeq = await lastExportedSeq(bucket);
  let cursor = fromSeq;
  let lastSeq = fromSeq;
  let exportedEvents = 0;
  let chunkKey: string | null = null;
  let unloggedTables!: UnloggedSnapshot;

  // Read `events` in bounded pages of `chunkSize` and upload each chunk before
  // reading the next. Once a page reaches the current tip of `events`, snapshot
  // `UNLOGGED` in that same synchronous transaction so events and unlogged match
  // the exact same point in time.
  for (;;) {
    const batch = db.transaction(() => {
      const page = db.exec(
        `SELECT ${EVENT_COLUMNS} FROM events WHERE seq > ? ORDER BY seq LIMIT ?`,
        [cursor, chunkSize],
      );
      if (page.length < chunkSize) {
        return { page, unlogged: readUnlogged(db) };
      }
      const nextCursor = page[page.length - 1]!.seq as Seq;
      const more = db.exec("SELECT 1 FROM events WHERE seq > ? LIMIT 1", [nextCursor]).length > 0;
      return { page, unlogged: more ? null : readUnlogged(db) };
    });

    if (batch.page.length > 0) {
      const first = batch.page[0]!.seq as Seq;
      const end = batch.page[batch.page.length - 1]!.seq as Seq;
      cursor = end;
      lastSeq = end;
      exportedEvents += batch.page.length;
      chunkKey = `${EVENTS_PREFIX}${padSeq(first)}-${padSeq(end)}.ndjson`;
      const ndjson = batch.page.map((r) => JSON.stringify(r)).join("\n") + "\n";
      await bucket.put(chunkKey, ndjson);
    }

    if (batch.unlogged !== null) {
      unloggedTables = batch.unlogged;
      break;
    }
  }

  const unlogged: UnloggedFile = {
    seq: lastSeq,
    exported_at: now,
    tables: unloggedTables,
  };
  await bucket.put(UNLOGGED_KEY, JSON.stringify(unlogged));

  const state: ExportState = { last_seq: lastSeq, exported_at: now };
  await bucket.put(STATE_KEY, JSON.stringify(state));

  return {
    from_seq: fromSeq,
    last_seq: lastSeq,
    exported_events: exportedEvents,
    chunk_key: chunkKey,
  };
}

// Restore an exported bucket into an empty database `into` and replay every event
// through `step`, then apply the exported `UNLOGGED` columns.
export async function restoreFromExport(
  bucket: ObjectBucket,
  into: Sql,
  schema: string,
  env: Env,
  migrations: readonly Migration[] = MIGRATIONS,
): Promise<{ readonly events: number }> {
  if (into.exec("SELECT name FROM sqlite_master WHERE name = 'factory'").length === 0) {
    init(into, schema, {
      id: 1,
      halted: false,
      halt_reason: null,
      halt_seq: null,
      main_sha: null,
      main_seen_at: null,
      baseline_sha: null,
      baseline: "unknown",
      next_token: 1,
      config_hash: "",
      tick_at: 0,
    }, migrations);
  }

  const keys = [...(await bucket.list(EVENTS_PREFIX))].filter((k) => CHUNK_RE.test(k)).sort();
  const bySeq = new Map<Seq, LoggedEventRow>();
  for (const key of keys) {
    const text = await bucket.get(key);
    if (text === null) continue;
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      const row = JSON.parse(line) as LoggedEventRow;
      if (!bySeq.has(row.seq)) bySeq.set(row.seq, row);
    }
  }
  const rawUnlogged = await bucket.get(UNLOGGED_KEY);
  if (rawUnlogged === null) {
    throw new Error(`restoreFromExport: missing ${UNLOGGED_KEY}`);
  }
  const unlogged = JSON.parse(rawUnlogged) as UnloggedFile;
  if (typeof unlogged.seq !== "number" || !Number.isInteger(unlogged.seq) || unlogged.seq < 0) {
    throw new Error(`restoreFromExport: invalid ${UNLOGGED_KEY} seq`);
  }

  const ordered = [...bySeq.values()].filter((e) => e.seq <= unlogged.seq).sort((a, b) => a.seq - b.seq);
  // Refuse incomplete exports: events 1..unlogged.seq must all be present and contiguous.
  // Extra events with seq > unlogged.seq (from an interrupted later export) are ignored so
  // the last published snapshot remains restorable.
  for (let i = 0; i < unlogged.seq; i++) {
    const expected = i + 1;
    const got = ordered[i]?.seq;
    if (got !== expected) {
      throw new Error(`restoreFromExport: missing event seq ${expected} (expected 1..${unlogged.seq}, got ${ordered.length} events)`);
    }
  }

  replayLoggedEvents(into, env, ordered);
  applyUnlogged(into, unlogged.tables);

  return { events: ordered.length };
}

const SAFE_ERROR_TOKEN = /^[A-Za-z0-9_.-]{1,40}$/;

// Structured code-only summary for an export failure (#168 item 1, design §3.12).
// Never includes `err.message` or raw strings so secrets and unbounded bodies cannot
// enter the append-only event log, exports, or GitHub alert issues.
export function exportErrorCode(err: unknown): string {
  const name =
    err instanceof Error && SAFE_ERROR_TOKEN.test(err.name) ? err.name : "Error";
  if (typeof err === "object" && err !== null) {
    const rec = err as { status?: unknown; code?: unknown };
    if (typeof rec.status === "number" && Number.isInteger(rec.status) && rec.status >= 100 && rec.status <= 599) {
      return `${name}: ${rec.status}`;
    }
    if (typeof rec.code === "number" && Number.isInteger(rec.code)) {
      return `${name}: ${rec.code}`;
    }
    if (typeof rec.code === "string" && SAFE_ERROR_TOKEN.test(rec.code)) {
      return `${name}: ${rec.code}`;
    }
  }
  return name;
}

// ------------------------------------------------------------------ read-only SQL

export class ReadOnlySqlError extends Error {}

const FORBIDDEN_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "DROP",
  "CREATE",
  "ALTER",
  "VACUUM",
  "REINDEX",
  "ATTACH",
  "DETACH",
  "PRAGMA",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "ANALYZE",
]);

// Tokenize SQL outside string literals, quoted identifiers, and comments.
// Rejects unclosed literals/comments and any embedded semicolon (multi-statement).
function scanSqlTokens(sql: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = sql.length;
  let sawSemicolon = false;

  while (i < n) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) throw new ReadOnlySqlError("unclosed block comment");
      i = end + 2;
      continue;
    }
    if (sawSemicolon) {
      throw new ReadOnlySqlError("multiple SQL statements are not allowed");
    }
    if (ch === ";") {
      sawSemicolon = true;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new ReadOnlySqlError("unclosed quoted literal");
      tokens.push("LITERAL");
      continue;
    }
    if (ch === "[") {
      const end = sql.indexOf("]", i + 1);
      if (end === -1) throw new ReadOnlySqlError("unclosed bracketed identifier");
      i = end + 1;
      tokens.push("IDENT");
      continue;
    }
    if (ch === "(") {
      tokens.push("(");
      i++;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(sql[j]!)) j++;
      tokens.push(sql.slice(i, j).toUpperCase());
      i = j;
      continue;
    }
    i++;
  }
  return tokens;
}

export function assertReadOnlySql(sql: string): void {
  const tokens = scanSqlTokens(sql);
  if (tokens.length === 0) throw new ReadOnlySqlError("empty SQL statement");

  const first = tokens[0]!;
  if (first === "EXPLAIN") {
    const rest = tokens[1] === "QUERY" && tokens[2] === "PLAN" ? tokens[3] : tokens[1];
    if (rest !== "SELECT" && rest !== "WITH") {
      throw new ReadOnlySqlError("only read-only SELECT, WITH, or EXPLAIN SELECT queries are allowed");
    }
  } else if (first !== "SELECT" && first !== "WITH") {
    throw new ReadOnlySqlError("only read-only SELECT, WITH, or EXPLAIN SELECT queries are allowed");
  }

  for (let k = 0; k < tokens.length; k++) {
    const tok = tokens[k]!;
    if (FORBIDDEN_KEYWORDS.has(tok) || (tok === "REPLACE" && tokens[k + 1] !== "(")) {
      throw new ReadOnlySqlError(`statement keyword ${tok} is not allowed in read-only SQL`);
    }
  }
}

export interface ReadOnlySqlOptions {
  readonly maxRows?: number;
  readonly maxBytes?: number;
}

export interface ReadOnlySqlResult {
  readonly rows: SqlRow[];
  readonly truncated: boolean;
}

// There is no write path around step; an owner who needs to force a state uses a spec command,
// or it is a spec change. Runs inside a transaction that rolls back if total_changes() advances
// (engine-level second defense behind the SQL tokenizer) and bounds both row count and byte size.
export function runReadOnlySql(
  db: Sql,
  sql: string,
  params: readonly SqlValue[] = [],
  opts: ReadOnlySqlOptions = {},
): ReadOnlySqlResult {
  assertReadOnlySql(sql);
  const maxRows = opts.maxRows ?? SQL_MAX_ROWS;
  const maxBytes = opts.maxBytes ?? SQL_MAX_BYTES;
  return db.transaction(() => {
    const before = Number(db.exec("SELECT total_changes() AS n")[0]?.n ?? 0);
    const encoder = new TextEncoder();
    const rows: SqlRow[] = [];
    let bytes = 2; // "[]"
    let truncated = false;
    const cursor = db.iterate(sql, params);
    for (const r of cursor) {
      if (rows.length >= maxRows) {
        truncated = true;
        break;
      }
      const size = encoder.encode(JSON.stringify(r)).byteLength + (rows.length > 0 ? 1 : 0);
      if (bytes + size > maxBytes) {
        truncated = true;
        break;
      }
      rows.push(r);
      bytes += size;
    }
    const after = Number(db.exec("SELECT total_changes() AS n")[0]?.n ?? 0);
    if (after !== before) {
      throw new ReadOnlySqlError("read-only SQL must not modify the database");
    }
    return { rows, truncated };
  });
}
