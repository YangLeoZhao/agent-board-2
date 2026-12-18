// An import (issue #211): an export (export.ts) loaded into an empty factory, the owner's way back
// when the object's storage is lost and a redeploy gives a factory with no history
// (server/owner.ts, `scripts/factory import <prefix>`). It refuses unless the factory is empty (no
// row but its factory row and its migrations), so it never writes over a history, and unless the
// manifest under the prefix is whole and at this factory's migration, and the owner typed the
// phrase that names what will be loaded. Then, in order:
//   1. each chunk the manifest names, read, checked against its hash and loaded into a copy of
//      its table (`import_<table>`, no constraint): one transaction per chunk, so memory holds one;
//   2. one transaction: the copies moved into the tables, the factory row with them, the id
//      counters and every table's count checked, an effect `running` made `pending` (as a start
//      does), and Halted { reason: "owner", note: "restored from <prefix> at seq <seq>, exported
//      <time>" } through `step`.
// The object accepts no event and does no alarm work until 2 ends (server/do.ts). A failure before
// 2 commits drops the copies; a restart leaves the factory empty by the same test, its start drops
// them, and the import can be run again. The halt holds merge calls, branch updates and CI reruns (server/effects.ts)
// until the owner resumes, and the resume reads every open pull request again first; a Notify or
// PostStatus effect pending at the snapshot runs, so an alert comment or a status may be posted
// twice. The export then goes on where the restored history exported (export.ts `historyPrefix`):
// under the same prefix it extends that manifest; a newer backup there refuses it (ForeignHistory)
// and is never written over or deleted.
import type { Actor, Seq, Ts } from "../core/types.ts";
import {
  MANIFEST_KEY, columnsOf, historyPrefix, insertRows, readChunk, readManifest, referencing, settleRows, tablesOf, under,
  type Manifest, type ObjectBucket,
} from "./export.ts";
import { Refused, stamp } from "./fresh.ts";
import { currentVersion } from "./migrations.ts";
import type { Sql } from "./sql.ts";
import { applyInside, factoryRow, type Env } from "./store.ts";

export interface ImportPlan {
  readonly factory: string; // the repository it works on
  readonly prefix: string;
  readonly seq: Seq | null; // what the manifest holds, when there is one
  readonly exported_at: Ts | null;
  readonly migration: number | null;
  readonly events: number | null;
  readonly tickets: number | null;
  readonly confirm: string | null; // the phrase the owner types
  readonly note: string | null; // the Halted event's: a lost answer is read back from the log by it
  readonly refusals: readonly string[]; // empty: it may go ahead
  readonly running: boolean; // an import is under way (server/do.ts)
}

export interface ImportDone {
  readonly seq: Seq; // the Halted event's
  readonly restored: Seq;
  readonly note: string;
  readonly exports_to: string; // where the restored history exports from now on
}

export interface ImportCtx {
  readonly db: Sql;
  readonly env: Env;
  readonly schema: string;
  readonly config_hash: string;
  readonly bucket: ObjectBucket | null;
  readonly fail?: (at: number) => void; // tests: a restart after the chunk at this index is loaded, or (-1) after the Halted event
}

const COPY = "import_";
const PREFIX = /^([A-Za-z0-9._-]+\/)*$/;
const where = (prefix: string): string => (prefix === "" ? "the bucket's root" : prefix);

export const importPhrase = (factory: string, prefix: string, m: Manifest): string =>
  `load seq ${m.seq}, ${m.rows.events ?? 0} events and ${m.rows.tickets ?? 0} tickets, from ${where(prefix)} into ${factory}`;

export const restoredNote = (prefix: string, m: Pick<Manifest, "seq" | "exported_at">): string =>
  `restored from ${where(prefix)} at seq ${m.seq}, exported ${stamp(m.exported_at)}`;

// What the factory holds beyond its factory row and migrations: an import writes over none of it.
export function emptyRefusals(db: Sql): string[] {
  const held = tablesOf(db).filter((t) => t !== "factory" && t !== "schema_migrations" && !t.startsWith(COPY))
    .map((t) => [t, db.exec(`SELECT COUNT(*) AS n FROM ${t}`)[0]!.n as number] as const).filter(([, n]) => n > 0);
  return held.length === 0 ? [] : [`this factory is not empty (${held.map(([t, n]) => `${n} ${t}`).join(", ")}): an import never writes over a history`];
}

// The import's copies of the tables, left by an import cut short: dropped at the object's start.
export function dropCopies(db: Sql): void {
  for (const t of db.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB '${COPY}*'`)) db.exec(`DROP TABLE ${t.name as string}`);
}

async function read(c: ImportCtx, prefix: string): Promise<{ plan: ImportPlan; manifest: Manifest | null }> {
  const factory = c.env.config.repo.name;
  const refusals = emptyRefusals(c.db);
  let m: Manifest | null = null;
  if (c.bucket === null) refusals.push("no export bucket is bound");
  else if (!PREFIX.test(prefix)) refusals.push(`${JSON.stringify(prefix)} is not a prefix: "" (the bucket's root) or names ending in /, e.g. history/2026-12-15T21-47-23Z/`);
  else {
    try {
      m = await readManifest(under(c.bucket, prefix));
      if (m === null) refusals.push(`there is no ${MANIFEST_KEY} under ${where(prefix)}: name a history's prefix (its first event's export_prefix) or an archive's`);
      else if (m.seq === 0) refusals.push(`the export under ${where(prefix)} holds no event: there is nothing to import`);
    } catch (err) {
      refusals.push(`${MANIFEST_KEY} under ${where(prefix)} cannot be read: ${(err as { detail?: string }).detail ?? (err as Error).message}`);
    }
  }
  const at = currentVersion(c.db);
  // Issue #203: once a manifest names the commit that wrote it, this names that commit.
  if (m !== null && m.migration !== at) {
    refusals.push(`the export is at migration ${m.migration} and this factory at ${at}: deploy a commit whose last migration in server/migrations.ts is ${m.migration}, import, then deploy this one again (its start migrates the factory)`);
  }
  const plan: ImportPlan = {
    factory, prefix, seq: m?.seq ?? null, exported_at: m?.exported_at ?? null, migration: m?.migration ?? null,
    events: m?.rows.events ?? null, tickets: m?.rows.tickets ?? null, confirm: m === null ? null : importPhrase(factory, prefix, m),
    note: m === null ? null : restoredNote(prefix, m), refusals, running: false,
  };
  return { plan, manifest: m };
}

export const importPlan = async (c: ImportCtx, prefix: string): Promise<ImportPlan> => (await read(c, prefix)).plan;

export async function importHistory(c: ImportCtx, actor: Actor, prefix: unknown, confirm: unknown, now: Ts): Promise<ImportDone> {
  if (typeof prefix !== "string") throw new Refused(["prefix: a string"]);
  const { plan: p, manifest: m } = await read(c, prefix);
  if (m === null || p.refusals.length > 0) throw new Refused(p.refusals);
  if (confirm !== p.confirm) throw new Refused([`type the confirmation exactly: ${p.confirm}`]);
  const { db } = c;
  const bucket = under(c.bucket!, prefix);
  const columns = columnsOf(db);
  const note = restoredNote(prefix, m);
  try {
    // 1. Each chunk into the copy of its table.
    db.transaction(() => {
      dropCopies(db);
      for (const [t, cols] of columns) db.exec(`CREATE TABLE ${COPY}${t} (${cols.join(", ")})`);
    });
    for (const [i, chunk] of m.chunks.entries()) {
      const rows = await readChunk(bucket, chunk);
      db.transaction(() => insertRows(db, columns, chunk.table, rows, `${COPY}${chunk.table}`));
      c.fail?.(i);
    }
    // 2. All at once: the rows, the factory row among them, and the Halted event.
    return db.transaction(() => {
      const busy = emptyRefusals(db);
      if (busy.length > 0) throw new Refused(busy);
      db.exec("PRAGMA defer_foreign_keys = ON");
      db.exec("DELETE FROM factory");
      db.exec("DELETE FROM schema_migrations");
      db.exec("DELETE FROM sqlite_sequence");
      const indexes = referencing(db, c.schema);
      for (const [t, cols] of columns) {
        // An empty table is left alone: an INSERT from no rows would still start its id counter.
        if ((m.rows[t] ?? 0) > 0) db.exec(`INSERT INTO ${t} (${cols.join(", ")}) SELECT ${cols.join(", ")} FROM ${COPY}${t} ORDER BY rowid`);
        db.exec(`DROP TABLE ${COPY}${t}`);
      }
      indexes();
      settleRows(db, { sequence: m.sequence, counts: m.rows });
      db.exec("UPDATE factory SET config_hash = ? WHERE id = 1", [c.config_hash]);
      db.exec("UPDATE effects SET state = 'pending' WHERE state = 'running'");
      const a = applyInside(db, c.env, { ts: now, actor, ticket_id: null, dedup: null, kind: "Halted", payload: { reason: "owner", note } });
      if (!factoryRow(db).halted) throw new Error(`the restored factory did not halt (${String(a.rejected)})`);
      c.fail?.(-1);
      return { seq: a.seq, restored: m.seq, note, exports_to: historyPrefix(db) };
    });
  } catch (err) {
    dropCopies(db); // a restart instead leaves them to the object's start
    throw err instanceof Refused ? err : new Refused([`the import stopped: ${(err as Error).message}; the factory is still empty, run it again`]);
  }
}
