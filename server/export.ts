// Getting the data out (design §8, issues #24 and #192):
// 1. The export: a snapshot of every table at one seq, in content-addressed chunks named by a
//    manifest, to object storage; and its restore, as data, into an empty SQLite database.
// 2. Owner-only read-only SQL execution for `POST /factory/sql`, refusing every
//    statement that writes, alters schema, runs pragmas, or chains statements.
import { createHash } from "node:crypto";
import type { Seq, Ts } from "../core/types.ts";
import { LATEST_MIGRATION, currentVersion, verifySchema } from "./migrations.ts";
import type { Sql, SqlRow, SqlValue } from "./sql.ts";

// ------------------------------------------------------------------ object storage

export interface ObjectBucket {
  get(key: string): Promise<string | null>;
  put(key: string, body: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<readonly string[]>;
}

// Minimal Cloudflare R2 binding surface.
export interface R2Like {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string): Promise<unknown>;
  delete(key: string): Promise<void>;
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
    delete: (key) => r2.delete(key),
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
    delete: (key) => bucket.delete(prefix + key),
    list: async (p) => (await bucket.list(prefix + p)).map((k) => k.slice(prefix.length)),
  };
}

// Where this history exports: the bucket's root, or, after a fresh start (server/fresh.ts),
// the prefix its first event names, so that no object of an earlier history is read or overwritten.
export function historyPrefix(db: Sql): string {
  const r = db.exec("SELECT json_extract(payload, '$.export_prefix') AS p FROM events WHERE seq = 1 AND kind = 'HistoryStarted' AND rejected IS NULL")[0];
  return typeof r?.p === "string" ? r.p : "";
}

// ------------------------------------------------------------------ export & restore

// An export is a snapshot of the whole database at one seq: every row of every table, `events`
// included, in chunks of up to `size` rows by rowid, each stored under the SHA-256 of its body,
// and a manifest, written last, that names them:
//   <history prefix>manifest.json
//   <history prefix>chunks/<sha256>.ndjson
// A restore reads only what a manifest names and loads it as data: no `step`, no config, no
// prompts, so nothing a deploy changes can alter what it gives back. A chunk already in the
// bucket is not written again, so an export writes what changed; one cut short anywhere leaves
// the last manifest and its chunks whole.
//
// An export only extends the history the bucket holds: when a manifest is there, the database
// must hold its events (to its seq, the first and the last chunk of them the same, and at least one
// event if the manifest has any or none), or the export refuses (`ForeignHistory`) and writes and
// deletes nothing. A database whose storage was lost, or that was restored from an older export, so
// never overwrites the backup. The chunks between the first and the last are not compared: that
// would read the whole log each hour. Events are append-only (schema.sql's triggers), so a database
// that shares both ends with the backup and differs between them can only be built by hand: the
// restore and the import load exactly a manifest's chunks, each checked. With `verifyAll` (server/do.ts:
// at the first export after a start, then daily) every chunk the manifest will name is read back
// before it: one that does not match its name is deleted and the export fails, so the next writes it
// again. A published export is so not a verified one until such a full read-back passes
// (`verified_at` in the owner's GET /factory). After a new
// manifest, every chunk neither it nor the one before names is deleted (none when there was no
// manifest before): a restore still reading an older one then refuses, and is run again.
export const MANIFEST_KEY = "manifest.json";
const CHUNKS = "chunks/";
export const EXPORT_CHUNK_SIZE = 200;
export const SQL_MAX_ROWS = 10_000;
export const SQL_MAX_BYTES = 4 * 1024 * 1024;

export interface ChunkRef {
  readonly table: string;
  readonly first: number; // its rows have rowid first..first+chunk_size-1
  readonly rows: number;
  readonly sha256: string;
}

export interface Manifest {
  readonly format: 2;
  readonly seq: Seq; // the last event: every row is as it stood just after it
  readonly exported_at: Ts;
  readonly migration: number; // the latest version in schema_migrations
  readonly commit?: string | null; // the deployed commit that wrote this export (#203)
  readonly chunk_size: number;
  readonly chunks: readonly ChunkRef[];
  readonly rows: Readonly<Record<string, number>>; // every table's row count: a chunk left out of `chunks` is seen
  readonly sequence: readonly Sequence[]; // the id counters, as sqlite_sequence holds them
}

export interface Sequence {
  readonly name: string;
  readonly seq: number;
}

export interface ExportResult {
  readonly seq: Seq;
  readonly chunks: number;
  readonly written: number; // chunks this export wrote
  readonly bytes: number;
  readonly deleted: number;
  readonly manifest: Manifest;
  readonly verified: boolean; // every chunk it names was read back and matched
}

const chunkKey = (c: { readonly sha256: string }): string => `${CHUNKS}${c.sha256}.ndjson`;
const sha256 = (body: string): string => createHash("sha256").update(body).digest("hex");
const IDENT = /^[a-z_][a-z0-9_]*$/;

// Every table, `events` and `schema_migrations` included: a table added later is exported too.
export const tablesOf = (db: Sql): string[] =>
  db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name")
    .map((r) => r.name as string);

interface Chunk extends ChunkRef {
  readonly body: string;
}

// Rows first..first+size-1 of `table` as one chunk (`size` rows from `first` for events, which have no gaps).
function chunk(db: Sql, table: string, first: number, size: number): Chunk {
  const rows = db.exec(`SELECT * FROM ${table} WHERE rowid BETWEEN ? AND ? ORDER BY rowid`, [first, first + size - 1]);
  const body = rows.map((r) => `${JSON.stringify(r)}\n`).join("");
  return { table, first, rows: rows.length, sha256: sha256(body), body };
}

// Everything a database holds, as SQLite holds it: every table's rows and the id counters.
export const dumpAll = (db: Sql): string =>
  JSON.stringify([...tablesOf(db).map((t) => [t, db.exec(`SELECT * FROM ${t} ORDER BY rowid`)]), db.exec("SELECT name, seq FROM sqlite_sequence ORDER BY name")]);

// Why an export refused, by the code `export-failed` carries (server/faults.ts names it to the owner).
export const EXPORT_REFUSALS = {
  ForeignHistory:
    "This database is not the one that wrote the backup under its history's prefix: its storage was lost, or it was restored from an older export. " +
    "The backup is intact and nothing was written over it or deleted: do not delete it. Restore from it (node scripts/restore.ts), or, to keep this database, " +
    "start a new history (scripts/factory fresh-start), which exports to a new prefix.",
  BadManifest:
    "The backup's manifest.json cannot be read, so no export can extend it. Nothing was written or deleted. Copy the history's prefix aside, " +
    "then delete its manifest.json: the next export writes a whole new snapshot and deletes no chunk, but the one after it deletes " +
    "the old snapshot's chunks, so from then on the copy is the only backup of the old history.",
  CorruptChunk:
    "A chunk in the bucket did not match its name: it was deleted, and the next export, a minute later, writes it again from the database.",
  BadPlace:
    "place.json, at the bucket's root, names where the backups go since the database was last put back, and it cannot be read, so no export runs: " +
    "the root holds the backups from before. Nothing was written or deleted. Write it again as {\"prefix\":\"after-rollback/<time>/\"}, " +
    "naming the latest place under after-rollback/; delete it only if the database was never put back.",
} as const;

class ExportRefused extends Error {
  readonly detail: string;
  constructor(code: keyof typeof EXPORT_REFUSALS, detail: string) {
    super(`${detail}. ${EXPORT_REFUSALS[code]}`);
    this.name = code;
    this.detail = detail;
  }
}

// The manifest, or null only when there is none. One that is there must be whole: its fields of
// the right kinds, every chunk named by a SHA-256, and its events chunks 1..seq without a gap.
export async function readManifest(bucket: Pick<ObjectBucket, "get">): Promise<Manifest | null> {
  const raw = await bucket.get(MANIFEST_KEY);
  if (raw === null) return null;
  let m: Manifest;
  try {
    m = JSON.parse(raw) as Manifest;
  } catch {
    throw new ExportRefused("BadManifest", `${MANIFEST_KEY} is not JSON`);
  }
  const bad = manifestFault(m);
  if (bad !== null) throw new ExportRefused("BadManifest", `${MANIFEST_KEY} ${bad}`);
  return m;
}

const whole = (n: unknown, min = 0): boolean => Number.isSafeInteger(n) && (n as number) >= min;

function manifestFault(m: Manifest): string | null {
  if (typeof m !== "object" || m === null || Array.isArray(m)) return "is not an object";
  if (m.format !== 2) return `has format ${String(m.format)}, not 2`;
  if (!whole(m.seq) || !whole(m.exported_at) || !whole(m.migration) || !whole(m.chunk_size, 1)) return "lacks its seq, time, migration or chunk size";
  if (m.commit !== undefined && m.commit !== null && (typeof m.commit !== "string" || !/^[0-9a-f]{40}$/.test(m.commit))) return "has an invalid commit";
  if (typeof m.rows !== "object" || m.rows === null || Array.isArray(m.rows) || !Object.values(m.rows).every((n) => whole(n))) return "does not say how many rows each table has";
  if (!Array.isArray(m.sequence) || !m.sequence.every((q) => typeof q === "object" && q !== null && typeof q.name === "string" && whole(q.seq))) return "does not hold the id counters";
  if (!Array.isArray(m.chunks)) return "names no chunks";
  let next = 1;
  for (const c of m.chunks) {
    if (typeof c !== "object" || c === null || typeof c.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(c.sha256) || typeof c.table !== "string" || !IDENT.test(c.table) || !whole(c.first, 1) || !whole(c.rows, 1)) {
      return "has a chunk entry that is not one";
    }
    if (c.table !== "events") continue;
    if (c.first !== next) return `names events from ${c.first}, after events to ${next - 1}`;
    next += c.rows;
  }
  if (next - 1 !== m.seq) return `names events to ${next - 1}, its seq is ${m.seq}`;
  // Its chunks hold the rows it counts, and a factory row: an export always has one.
  const held: Record<string, number> = {};
  for (const c of m.chunks) held[c.table] = (held[c.table] ?? 0) + c.rows;
  for (const t of new Set([...Object.keys(m.rows), ...Object.keys(held)])) {
    if ((held[t] ?? 0) !== m.rows[t]) return `counts ${String(m.rows[t])} rows of ${t}, its chunks hold ${held[t] ?? 0}`;
  }
  if (m.rows.factory !== 1) return "has no factory row";
  return null;
}

// Where `db`'s history exports in the bucket.
export const historyBucket = (root: ObjectBucket, db: Sql): ObjectBucket => under(root, historyPrefix(db));

// Where the backups go since the database was last put back (server/do.ts goBack): `place.json`, at the bucket's root,
// names a place, `{"prefix":"after-rollback/<time>/"}`, and every history exports under it, then under its own prefix.
// With none, they go to the root, as before there was a way back. The backups from before stay where they are, unread,
// unmoved and undeleted: going back writes this one object and nothing else, however long the log. Other versions of
// the code read the object, so its shape must not change.
export const PLACE_KEY = "place.json";
export const PLACE = "after-rollback/";
const PLACED = /^after-rollback\/[A-Za-z0-9._-]+\/$/;

// The place `place.json` names, or "" (the root) only when there is none. One that is there and names no place stops
// the exports (`BadPlace`): taken for the root, they would go back to the backups from before the way back.
export async function place(root: Pick<ObjectBucket, "get">): Promise<string> {
  const raw = await root.get(PLACE_KEY);
  if (raw === null) return "";
  let p: unknown;
  try {
    p = JSON.parse(raw);
  } catch {
    throw new ExportRefused("BadPlace", `${PLACE_KEY} is not JSON`);
  }
  const prefix = typeof p === "object" && p !== null && !Array.isArray(p) ? (p as { prefix?: unknown }).prefix : undefined;
  if (typeof prefix !== "string" || !PLACED.test(prefix)) throw new ExportRefused("BadPlace", `${PLACE_KEY} does not name a place ${PLACE}<time>/`);
  return prefix;
}

// The backups from now on go to `prefix`: one write, of `place.json`.
export async function moveOn(root: Pick<ObjectBucket, "put">, prefix: string): Promise<void> {
  if (!PLACED.test(prefix)) throw new Error(`${JSON.stringify(prefix)} is not a place ${PLACE}<time>/`);
  await root.put(PLACE_KEY, JSON.stringify({ prefix }));
}

// Export `db` into `bucket`. Full chunks of events never change: those the last manifest names
// and the bucket holds are kept unread. The events after them are read a chunk per transaction,
// until one reaches the last event; that transaction reads every other table too, so the rows
// are as they stood just after it. Only the bodies of chunks the bucket lacks are kept in memory.
// `scan` is the same database, for the reads of a whole table: the object passes one that is timed under
// EXPORT_SCAN (do.ts) and is never the reason for a slow-query fault.
export async function exportSnapshot(db: Sql, bucket: ObjectBucket, now: Ts, size = EXPORT_CHUNK_SIZE, verifyAll = false, commit: string | null = null, scan: Sql = db): Promise<ExportResult> {
  const prev = await readManifest(bucket);
  if (prev !== null) {
    const ev = prev.chunks.filter((c) => c.table === "events");
    const foreign = db.transaction(() => {
      const last = db.exec("SELECT COALESCE(MAX(seq), 0) AS n FROM events")[0]!.n as number;
      if (last < prev.seq) return `it holds events to seq ${last}, the backup to seq ${prev.seq}`;
      if (prev.seq === 0 && last > 0) return "the backup holds no event, so nothing shows that this database extends it";
      for (const c of new Set([ev[0], ev.at(-1)])) {
        if (c !== undefined && chunk(db, "events", c.first, c.rows).sha256 !== c.sha256) return `its events ${c.first} to ${c.first + c.rows - 1} differ from the backup's`;
      }
      return null;
    });
    if (foreign !== null) throw new ExportRefused("ForeignHistory", foreign);
  }
  const held = new Set(await bucket.list(CHUNKS));
  const refs: ChunkRef[] = [];
  if (prev?.chunk_size === size) {
    for (const c of prev.chunks) {
      if (c.table === "events" && c.rows === size && c.first === refs.length * size + 1 && held.has(chunkKey(c))) refs.push(c);
    }
  }
  let written = 0;
  let bytes = 0;
  const put = async (c: Chunk): Promise<void> => {
    if (c.rows === 0) return;
    refs.push({ table: c.table, first: c.first, rows: c.rows, sha256: c.sha256 });
    if (held.has(chunkKey(c))) return;
    await bucket.put(chunkKey(c), c.body);
    held.add(chunkKey(c));
    written++;
    bytes += c.body.length;
  };
  for (let first = refs.length * size + 1; ; first += size) {
    const got = db.transaction(() => {
      const events = chunk(db, "events", first, size);
      if (events.rows === size && db.exec("SELECT 1 FROM events WHERE seq >= ? LIMIT 1", [first + size]).length > 0) return { events, last: null };
      const rest: Chunk[] = [];
      for (const t of tablesOf(db)) {
        if (t === "events") continue;
        // A whole-table read through `scan`: the chunks this table has.
        for (const b of scan.exec(`SELECT DISTINCT (rowid - 1) / CAST(? AS INTEGER) AS b FROM ${t} ORDER BY b`, [size])) {
          const c = chunk(db, t, (b.b as number) * size + 1, size);
          rest.push(held.has(chunkKey(c)) ? { ...c, body: "" } : c);
        }
      }
      const seq = db.exec("SELECT COALESCE(MAX(seq), 0) AS n FROM events")[0]!.n as Seq;
      // A whole-table read through `scan`: each table's count, for the manifest.
      const rows = Object.fromEntries(tablesOf(db).map((t) => [t, scan.exec(`SELECT COUNT(*) AS n FROM ${t}`)[0]!.n as number]));
      const sequence = db.exec("SELECT name, seq FROM sqlite_sequence ORDER BY name") as unknown as Sequence[];
      return { events, last: { seq, migration: currentVersion(db), rest, rows, sequence } };
    });
    await put(got.events);
    if (got.last === null) continue;
    for (const c of got.last.rest) await put(c);
    // With `verifyAll`, every chunk the manifest will name is read back, so that the backup is
    // known restorable, not only published. 8 at a time.
    const check = verifyAll ? refs : [];
    for (let i = 0; i < check.length; i += 8) {
      await Promise.all(check.slice(i, i + 8).map(async (c) => {
        const body = await bucket.get(chunkKey(c));
        if (body !== null && sha256(body) === c.sha256) return;
        if (body !== null) await bucket.delete(chunkKey(c));
        throw new ExportRefused("CorruptChunk", `chunk ${c.sha256} (${c.table} from ${c.first}) ${body === null ? "is gone" : "did not match its hash"}`);
      }));
    }
    const { seq, migration, rows, sequence } = got.last;
    const manifest: Manifest = { format: 2, seq, exported_at: now, migration, commit, chunk_size: size, chunks: refs, rows, sequence };
    await bucket.put(MANIFEST_KEY, JSON.stringify(manifest));
    const named = new Set([...refs, ...(prev?.chunks ?? [])].map(chunkKey));
    let deleted = 0;
    for (const k of prev === null ? [] : held) {
      if (named.has(k)) continue;
      await bucket.delete(k);
      deleted++;
    }
    return { seq: manifest.seq, chunks: refs.length, written, bytes, deleted, manifest, verified: verifyAll };
  }
}

// Rows to load: every table's, the id counters, and, from a manifest, how many rows each table has.
export interface Rows {
  readonly tables: readonly (readonly [table: string, rows: readonly SqlRow[]])[];
  readonly sequence: readonly Sequence[];
  readonly counts?: Readonly<Record<string, number>>;
}

export interface Snapshot extends Rows {
  readonly manifest: Manifest;
}

async function requireManifest(bucket: Pick<ObjectBucket, "get">, latest: number): Promise<Manifest> {
  const m = await readManifest(bucket);
  if (m === null) throw new Error(`no ${MANIFEST_KEY}: not an export, or one written before exports were snapshots (issue #192), which the commit before them restores`);
  if (m.migration !== latest) {
    throw new Error(`the export is at migration ${m.migration} and this code at ${latest}: restore it with a commit whose last migration in server/migrations.ts is ${m.migration}; the factory's next start migrates it`);
  }
  return m;
}

// The snapshot a bucket's manifest names: every chunk read and checked against its hash, and
// the events exactly 1..seq. Anything else refuses, before anything is written.
export async function readSnapshot(bucket: Pick<ObjectBucket, "get">, latest = LATEST_MIGRATION): Promise<Snapshot> {
  const m = await requireManifest(bucket, latest);
  const tables: [string, SqlRow[]][] = [];
  for (const c of m.chunks) tables.push([c.table, await readChunk(bucket, c)]);
  const seq = tables.reduce((n, [t, rows]) => n + (t === "events" ? rows.length : 0), 0);
  if (seq !== m.seq) throw new Error(`the export's events end at ${seq}, its manifest says ${m.seq}`);
  return { manifest: m, tables, sequence: m.sequence, counts: m.rows };
}

// Same checks as `readSnapshot`, retaining no parsed rows and returning only the manifest.
export async function verifySnapshot(bucket: Pick<ObjectBucket, "get">, latest = LATEST_MIGRATION): Promise<Manifest> {
  const m = await requireManifest(bucket, latest);
  let seq = 0;
  for (const c of m.chunks) {
    const rows = await readChunk(bucket, c);
    if (c.table === "events") seq += rows.length;
  }
  if (seq !== m.seq) throw new Error(`the export's events end at ${seq}, its manifest says ${m.seq}`);
  return m;
}

// One chunk a manifest names, read and checked: its hash, its row count, and for events their seqs.
export async function readChunk(bucket: Pick<ObjectBucket, "get">, c: ChunkRef): Promise<SqlRow[]> {
  const body = await bucket.get(chunkKey(c));
  const at = `chunk ${c.sha256} (${c.table} from ${c.first})`;
  if (body === null) throw new Error(`${at} is missing: the export moved on while it was read (read it again), or lost it`);
  if (sha256(body) !== c.sha256) throw new Error(`${at} does not match its hash`);
  const rows = body.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as SqlRow);
  if (rows.length !== c.rows) throw new Error(`${at} holds ${rows.length} rows, its manifest says ${c.rows}`);
  if (c.table === "events") rows.forEach((r, i) => { if (r.seq !== c.first + i) throw new Error(`the export lacks event ${c.first + i}`); });
  return rows;
}

// A snapshot loaded as data into `into`, an empty database, in one transaction: the schema, then
// every row as it was. Tickets, jobs and effects point at each other, so foreign keys are checked
// at the end of the transaction. Until then SQLite looks up the referencing rows of each row
// inserted: an index on every referencing column while the rows load, dropped before the end,
// keeps that a lookup and not a scan. Then the id counters, as they were (not only the largest id
// left), and, from a manifest, every table's row count, so that a chunk the manifest lost refuses.
export function loadSnapshot(into: Sql, schema: string, s: Rows): void {
  if (tablesOf(into).length > 0) throw new Error("the database to restore into is not empty");
  into.transaction(() => {
    into.exec("PRAGMA defer_foreign_keys = ON");
    for (const statement of schema.split(/;\n/)) if (statement.trim() !== "") into.exec(statement);
    const indexes = referencing(into, schema);
    const columns = columnsOf(into);
    for (const [table, rows] of s.tables) insertRows(into, columns, table, rows);
    indexes();
    settleRows(into, s);
  });
  verifySchema(into, schema);
}

// An index on every column that references another table, while rows load; the returned function drops them.
export function referencing(into: Sql, schema: string): () => void {
  const refs = [...schema.matchAll(/^CREATE TABLE (\w+) \(([\s\S]*?)\n\);/gm)]
    .flatMap(([, t, body]) => [...body!.matchAll(/^\s*(\w+)\s[^\n]*REFERENCES /gm)].map(([, c]) => [`restore_${t}_${c}`, t!, c!] as const));
  for (const [index, t, c] of refs) into.exec(`CREATE INDEX ${index} ON ${t} (${c})`);
  return () => { for (const [index] of refs) into.exec(`DROP INDEX ${index}`); };
}

// Every table of the schema and its columns.
export const columnsOf = (db: Sql): Map<string, string[]> =>
  new Map(tablesOf(db).map((t) => [t, db.exec("SELECT name FROM pragma_table_info(?) ORDER BY name", [t]).map((r) => r.name as string)]));

// Rows of `table` inserted into `as` (the table itself, or the import's copy of it, server/import.ts).
// Every column, and only the schema's: a column left out would load as its default.
export function insertRows(into: Sql, columns: ReadonlyMap<string, readonly string[]>, table: string, rows: readonly SqlRow[], as = table): void {
  const want = columns.get(table);
  if (want === undefined) throw new Error(`the export has a table ${table} the schema lacks`);
  for (const r of rows) {
    const cols = Object.keys(r);
    if ([...cols].sort().join(",") !== want.join(",")) throw new Error(`a row of ${table} has the columns ${[...cols].sort().join(", ")}, the schema ${want.join(", ")}`);
    into.exec(`INSERT INTO ${as} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, Object.values(r));
  }
}

// After the rows, in their transaction: the id counters as they were, every table's row count, the factory row.
export function settleRows(into: Sql, s: Pick<Rows, "sequence" | "counts">): void {
  const known = new Set(tablesOf(into));
  // Every counter the rows made must come back, as high as they made it or higher.
  for (const g of into.exec("SELECT name, seq FROM sqlite_sequence")) {
    const q = s.sequence.find((x) => x.name === g.name);
    if (q === undefined || !(q.seq >= (g.seq as number))) throw new Error(`the export's id counter of ${String(g.name)} is ${q === undefined ? "missing" : `${q.seq}, below its largest id ${String(g.seq)}`}`);
  }
  into.exec("DELETE FROM sqlite_sequence");
  for (const q of s.sequence) {
    if (!known.has(q.name)) throw new Error(`the export counts ids of a table ${q.name} the schema lacks`);
    into.exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", [q.name, q.seq]);
  }
  // A manifest counts every table of the schema (an empty one as 0): one it leaves out entirely
  // would otherwise restore empty. A snapshot read whole (scripts/e2e/replay.ts) has no counts.
  if (s.counts !== undefined) {
    for (const t of known) {
      const n = into.exec(`SELECT COUNT(*) AS n FROM ${t}`)[0]!.n;
      if (n !== s.counts[t]) throw new Error(s.counts[t] === undefined ? `the manifest does not count ${t}` : `${t} has ${String(n)} rows, the manifest says ${String(s.counts[t])}`);
    }
  }
  if (into.exec("SELECT 1 FROM factory WHERE id = 1").length === 0) throw new Error("the export has no factory row");
}

// The restore, into a database nothing runs on. A factory takes a restored history only through
// the import (server/import.ts), which logs Halted before anything can act on it.
export async function restoreSnapshot(bucket: Pick<ObjectBucket, "get">, into: Sql, schema: string, latest = LATEST_MIGRATION): Promise<Manifest> {
  const s = await readSnapshot(bucket, latest);
  loadSnapshot(into, schema, s);
  return s.manifest;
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
