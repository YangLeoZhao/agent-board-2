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
// them, and the import can be run again. A snapshot already halted stays halted, and the log still
// records the import: its Halted is taken (core/step.ts). A halt of the owner's or an invariant's
// keeps its reason and halt_seq; a halt because main was red becomes the owner's from this event, so
// the restored factory never resumes itself. The halt holds merge calls, branch updates and CI reruns (server/effects.ts)
// until the owner resumes, and the resume reads every open pull request again first; a Notify or
// PostStatus effect pending at the snapshot runs, so an alert comment or a status may be posted
// twice.
// Ticket and fault ids go on from the snapshot's, so ids used after it could be used again. So the
// plan reads GitHub (`RecoveryReads`) and refuses while it holds what the snapshot does not know and
// a restored factory would take as its own: a `factory/T<n>-…` branch, or an open pull request from
// one, for a ticket above the snapshot's (a new T<n> would push to that branch and adopt the pull
// request: runner/git.ts), and an open alert issue no fault of the snapshot holds (`notify` adopts an
// open issue by its title). Each refusal names the command that clears it; it is checked again just
// before the rows go in. A branch or pull request of a ticket the snapshot holds is no collision: the
// readings after the resume take it as it is now. The export then goes on where the restored history exported (export.ts `historyPrefix`),
// under the place of the backups (export.ts `place`): under the same prefix it extends that manifest; a newer backup there refuses
// it (ForeignHistory) and is never written over or deleted. While `place.json` names a place, an import from the root, a history
// or another place is refused: those hold the backups from before the database was last put back.
import type { Actor, Seq, Ts } from "../core/types.ts";
import {
  MANIFEST_KEY, PLACE_KEY, columnsOf, historyPrefix, insertRows, place, readChunk, readManifest, referencing, settleRows, tablesOf, under,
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
  readonly exports_to: string; // where the restored history exports from now on: the whole path, the place's, then the history's
}

// What a recovery reads from GitHub: server/github/calls.ts and alerts.ts.
export interface RecoveryReads {
  factoryRefs(): Promise<readonly { readonly branch: string; readonly pr: number | null }[]>; // every factory/T… branch (pr null) and open pull request from one
  openAlerts(): Promise<readonly { readonly number: number; readonly title: string }[]>; // the open alert issues the factory opened
}

export interface ImportCtx {
  readonly recovery: RecoveryReads | null;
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
  return held.length === 0 ? [] : [`this factory is not empty (${held.map(([t, n]) => `${n} ${t}`).join(", ")}): an import never writes over a history. ` +
    "If this is the factory redeployed after a loss and it took an event first (a halt, a runner's registration), it cannot be emptied: " +
    "change the object's name in server/worker.ts (idFromName(\"factory\")), deploy, and import into that new, empty factory; send it nothing before the import"];
}

// The import's copies of the tables, left by an import cut short: dropped at the object's start.
export function dropCopies(db: Sql): void {
  for (const t of db.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB '${COPY}*'`)) db.exec(`DROP TABLE ${t.name as string}`);
}

// What GitHub holds that the snapshot does not know and a restored factory would take as its own.
async function unknownOnGitHub(c: ImportCtx, bucket: Pick<ObjectBucket, "get">, m: Manifest): Promise<string[]> {
  if (c.recovery === null) return ["GitHub cannot be read here, so branches and alert issues made after the backup cannot be ruled out"];
  // The next ticket id the restored factory gives (store.ts nextIds), and the alert issues its faults hold.
  const events1 = m.chunks.find((x) => x.table === "events" && x.first === 1);
  const first = events1 === undefined ? undefined : (await readChunk(bucket, events1))[0];
  const floor = first?.kind === "HistoryStarted" && first.rejected === null ? (JSON.parse(first.payload as string) as { next: { ticket: number } }).next.ticket : 1;
  const last = m.chunks.filter((x) => x.table === "tickets").at(-1);
  const top = last === undefined ? 0 : Math.max(...(await readChunk(bucket, last)).map((r) => r.id as number));
  const next = Math.max(floor, top + 1);
  const held = new Set<number>();
  for (const x of m.chunks.filter((x) => x.table === "faults")) for (const r of await readChunk(bucket, x)) if (r.issue_number !== null) held.add(r.issue_number as number);
  let refs, alerts;
  try {
    [refs, alerts] = await Promise.all([c.recovery.factoryRefs(), c.recovery.openAlerts()]);
  } catch (err) {
    return [`GitHub could not be read (${(err as Error).message}): run it again`];
  }
  const repo = c.env.config.repo.name;
  const out: string[] = [];
  for (const r of refs) {
    // The names the factory gives (core/step.ts), or a branch under one, which a push to that name
    // would meet; only the given name itself goes into a command, never other text.
    const [, num, gen, under] = /^factory\/T(\d+)-(\d+)(\/.*)?$/.exec(r.branch) ?? [];
    const n = Number(num);
    if (!(n >= next)) continue;
    if (under !== undefined) {
      if (r.pr === null) out.push(`a branch under factory/T${n}-${gen}/ is on GitHub, and T${n} is not in the backup: a new T${n}'s first push to factory/T${n}-${gen} would fail. Delete it on GitHub (its name is not repeated here)`);
      continue; // a pull request from it is not adopted: that goes by the exact name
    }
    out.push(r.pr === null
      ? `branch ${r.branch} is on GitHub, and T${n} is not in the backup: a new T${n} would push to it. Delete it: gh api -X DELETE repos/${repo}/git/refs/heads/${r.branch}`
      : `pull request #${r.pr} from ${r.branch} is open, and T${n} is not in the backup: a new T${n} would adopt it. Close it: gh api -X PATCH repos/${repo}/pulls/${r.pr} -f state=closed`);
  }
  for (const a of alerts) {
    if (held.has(a.number)) continue;
    out.push(`alert issue #${a.number} (${a.title}) is open, and no fault in the backup holds it: a new fault with that title would adopt it. Close it: gh api -X PATCH repos/${c.env.config.alerts.repo}/issues/${a.number} -f state=closed`);
  }
  return out;
}

// Where backups went before the place `placed` was named: the root, a history's prefix, or another place (an earlier
// code's `before-rollback/<time>/` among them). The rest of such a prefix, after its place, is where it goes on.
const OLDER = /^(after|before)-rollback\/([^/]+\/)?/;
const before = (prefix: string, placed: string): boolean =>
  placed !== "" && !prefix.startsWith(placed) && (prefix === "" || prefix.startsWith("history/") || OLDER.test(prefix));

async function read(c: ImportCtx, prefix: string): Promise<{ plan: ImportPlan; manifest: Manifest | null; placed: string }> {
  const factory = c.env.config.repo.name;
  const refusals = emptyRefusals(c.db);
  let m: Manifest | null = null;
  let placed = "";
  if (c.bucket === null) refusals.push("no export bucket is bound");
  else if (!PREFIX.test(prefix)) refusals.push(`${JSON.stringify(prefix)} is not a prefix: "" (the bucket's root) or names ending in /, e.g. history/2026-12-15T21-47-23Z/`);
  else {
    try {
      placed = await place(c.bucket);
    } catch (err) {
      refusals.push(`the place of the backups cannot be read: ${(err as Error).message}`);
    }
    if (before(prefix, placed)) {
      const right = placed + prefix.replace(OLDER, "");
      refusals.push(`${PLACE_KEY} names ${placed}: the backups since the database was last put back are there, and ${where(prefix)} holds older ones, ` +
        `which would load the state from before it. Import from ${right}. To load the older backup all the same, delete ${PLACE_KEY} first: ` +
        "the backups then go on where they went before the database was put back");
    }
    try {
      m = await readManifest(under(c.bucket, prefix));
      if (m === null) refusals.push(`there is no ${MANIFEST_KEY} under ${where(prefix)}: name a history's prefix (its first event's export_prefix) or an archive's`);
      else if (m.seq === 0) refusals.push(`the export under ${where(prefix)} holds no event: there is nothing to import`);
    } catch (err) {
      refusals.push(`${MANIFEST_KEY} under ${where(prefix)} cannot be read: ${(err as { detail?: string }).detail ?? (err as Error).message}`);
    }
  }
  const at = currentVersion(c.db);
  if (m !== null && m.migration !== at) {
    const deploy = typeof m.commit === "string" ? `deploy ${m.commit}, the commit that wrote it,` : `deploy a commit whose last migration in server/migrations.ts is ${m.migration}`;
    refusals.push(`the export is at migration ${m.migration} and this factory at ${at}: ${deploy} import, then deploy this one again (its start migrates the factory)`);
  }
  if (m !== null && m.seq > 0 && refusals.length === 0) {
    try {
      refusals.push(...(await unknownOnGitHub(c, under(c.bucket!, prefix), m)));
    } catch (err) {
      refusals.push(`the backup could not be read: ${(err as Error).message}`);
    }
  }
  const plan: ImportPlan = {
    factory, prefix, seq: m?.seq ?? null, exported_at: m?.exported_at ?? null, migration: m?.migration ?? null,
    events: m?.rows.events ?? null, tickets: m?.rows.tickets ?? null, confirm: m === null ? null : importPhrase(factory, prefix, m),
    note: m === null ? null : restoredNote(prefix, m), refusals, running: false,
  };
  return { plan, manifest: m, placed };
}

export const importPlan = async (c: ImportCtx, prefix: string): Promise<ImportPlan> => (await read(c, prefix)).plan;

export async function importHistory(c: ImportCtx, actor: Actor, prefix: unknown, confirm: unknown, now: Ts): Promise<ImportDone> {
  if (typeof prefix !== "string") throw new Refused(["prefix: a string"]);
  const { plan: p, manifest: m, placed } = await read(c, prefix);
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
    const late = await unknownOnGitHub(c, bucket, m); // GitHub again, after the awaits
    if (late.length > 0) throw new Refused(late);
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
      if (a.rejected !== null || !factoryRow(db).halted) throw new Error(`the restored factory's Halted was not taken (${String(a.rejected)})`);
      c.fail?.(-1);
      return { seq: a.seq, restored: m.seq, note, exports_to: placed + historyPrefix(db) };
    });
  } catch (err) {
    dropCopies(db); // a restart instead leaves them to the object's start
    throw err instanceof Refused ? err : new Refused([`the import stopped: ${(err as Error).message}; the factory is still empty, run it again`]);
  }
}
