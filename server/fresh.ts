// A fresh start of the factory's history (issue #192), run by the owner (server/owner.ts,
// `scripts/factory fresh-start`). It refuses unless the factory is halted and idle, and the
// owner has typed the phrase that names what will be discarded. Then, in order:
//   1. a final export of the whole history to its place in the bucket, which must succeed;
//   2. a copy of that export under `archive/<when>-seq<last>/`, read back and compared, then
//      checked event by event against the database (a lost chunk is written again from it);
//      the original objects are left where they are;
//   3. one transaction (store.ts `startAfresh`): every table made again, stamped at the
//      latest migration, its first event HistoryStarted naming the archive. The new history
//      exports under `history/<when>/`.
// A failure before 3 changes no row; 3 is all or nothing.
import type { AlertPort } from "../core/ports.ts";
import type { Actor, Ts } from "../core/types.ts";
import { eventChunk, exportIncremental, exportKeys, historyPrefix, missingEvents, under, type ObjectBucket } from "./export.ts";
import type { Migration } from "./migrations.ts";
import type { Sql } from "./sql.ts";
import { historyCount, startAfresh, type Env, type FreshPoint, type HistoryCount } from "./store.ts";

export interface FreshPlan extends HistoryCount {
  readonly factory: string; // the repository it works on
  readonly confirm: string; // the phrase the owner types
  readonly refusals: readonly string[]; // empty: it may go ahead
  readonly running: boolean; // a fresh start is under way (server/do.ts)
}

export interface FreshDone {
  readonly seq: 1;
  readonly discarded: HistoryCount;
  readonly archive: string;
  readonly export_prefix: string;
}

export interface FreshCtx {
  readonly db: Sql;
  readonly env: Env;
  readonly alerts: AlertPort;
  readonly schema: string;
  readonly migrations: readonly Migration[];
  readonly bucket: ObjectBucket | null;
  readonly busy: () => string[]; // work of the object's own still out, checked just before the transaction
  readonly fail?: (at: FreshPoint | "exported" | "archived") => void; // tests: a restart at this point
}

export const phrase = (factory: string, c: HistoryCount): string =>
  `discard ${c.events} events and ${c.tickets} tickets of ${factory}`;

const list = (db: Sql, sql: string): string[] => db.exec(sql).map((r) => r.x as string);

// "Idle", exactly: what must hold of the tables. Each line is a refusal, and says what to do.
export function idleRefusals(db: Sql): string[] {
  const out: string[] = [];
  if (db.exec("SELECT halted FROM factory WHERE id = 1")[0]!.halted !== 1) out.push("the factory is not halted: run `scripts/factory halt` first");
  for (const x of list(db, "SELECT 'job ' || id || ' (T' || ticket_id || ', ' || kind || ') is ' || state AS x FROM jobs WHERE state IN ('queued', 'leased')")) {
    out.push(`${x}: wait for it to finish, or stop its ticket`);
  }
  for (const x of list(db, "SELECT 'effect ' || id || ' (' || kind || ') is ' || state AS x FROM effects WHERE state IN ('pending', 'running')")) {
    out.push(`${x}: wait for it (a merge, branch update or CI rerun waits until resume: resume, let it finish, halt again)`);
  }
  for (const x of list(db, "SELECT 'T' || id || ' has a merge call out' AS x FROM tickets WHERE phase = 'merging'")) out.push(`${x}: wait for its answer`);
  for (const x of list(db, "SELECT 'T' || id || ' holds the merge slot' AS x FROM tickets WHERE slot = 1")) out.push(`${x}: wait for it to merge or leave the slot`);
  for (const x of list(db, "SELECT 'fault ' || id || ' (' || class || ' ' || subject || ') is open' AS x FROM faults WHERE resolved_seq IS NULL AND acked_seq IS NULL")) {
    out.push(`${x}: end its condition (archive a parked ticket) or acknowledge it (close its alert issue, or \`scripts/factory ack <fault>\`)`);
  }
  return out;
}

// The alert issues still open on GitHub: left open they would be orphaned, and a new fault
// with the same title would adopt one. The owner closes them.
async function openIssues(c: FreshCtx): Promise<string[]> {
  const out: string[] = [];
  for (const r of c.db.exec("SELECT id, issue_number FROM faults WHERE issue_number IS NOT NULL ORDER BY id")) {
    let closed: boolean;
    try {
      closed = await c.alerts.isClosed(r.issue_number as number);
    } catch {
      out.push(`alert issue #${r.issue_number} (fault ${r.id}) could not be read: try again`);
      continue;
    }
    if (!closed) out.push(`alert issue #${r.issue_number} (fault ${r.id}) is open on GitHub: close it`);
  }
  return out;
}

export async function plan(c: FreshCtx): Promise<FreshPlan> {
  const count = historyCount(c.db);
  const factory = c.env.config.repo.name;
  const refusals = [...idleRefusals(c.db), ...(await openIssues(c))];
  if (c.bucket === null) refusals.push("no export bucket is bound: the old history could not be archived");
  return { factory, ...count, confirm: phrase(factory, count), refusals, running: false };
}

export class Refused extends Error {
  readonly refusals: readonly string[];
  constructor(refusals: readonly string[]) {
    super(`fresh start refused: ${refusals.join("; ")}`);
    this.refusals = refusals;
  }
}

// A time as YYYY-MM-DDTHH-MM-SSZ, for object keys (days to a civil date: H. Hinnant's algorithm).
export function stamp(ts: Ts): string {
  const z = Math.floor(ts / 86_400_000) + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  const s = Math.floor((ts % 86_400_000) / 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${y}-${two(m)}-${two(d)}T${two(Math.floor(s / 3600))}-${two(Math.floor(s / 60) % 60)}-${two(s % 60)}Z`;
}

export async function freshStart(c: FreshCtx, actor: Actor, confirm: unknown, now: Ts): Promise<FreshDone> {
  const p = await plan(c);
  if (confirm !== p.confirm) throw new Refused([`type the confirmation exactly: ${p.confirm}`, ...p.refusals]);
  if (p.refusals.length > 0) throw new Refused(p.refusals);
  const bucket = c.bucket!;
  const count: HistoryCount = { last_seq: p.last_seq, events: p.events, tickets: p.tickets };
  const from = historyPrefix(c.db);
  const archive = `archive/${stamp(now)}-seq${count.last_seq}/`;
  const export_prefix = `history/${stamp(now)}/`;

  // 1. The final export.
  const done = await exportIncremental(c.db, bucket, now);
  if (done.last_seq !== count.last_seq) throw new Refused([`the final export reached seq ${done.last_seq}, not ${count.last_seq}: the history moved, run it again`]);
  c.fail?.("exported");

  // 2. The archive: into places that hold nothing yet, each object read back.
  for (const prefix of [archive, export_prefix]) {
    if ((await bucket.list(prefix)).length > 0) throw new Refused([`${prefix} already holds objects: wait a second and run it again`]);
  }
  const source = under(bucket, from);
  const keys = await exportKeys(source);
  if (!keys.includes("state.json") || !keys.includes("unlogged.json")) throw new Refused(["the final export is incomplete: nothing was changed"]);
  for (const key of keys) {
    const body = (await source.get(key))!;
    await bucket.put(archive + key, body);
    if ((await bucket.get(archive + key)) !== body) throw new Refused([`the archive copy of ${key} does not match: nothing was changed`]);
  }
  // The archive must hold every event the database does, as the database holds it: a chunk the
  // export lost is written again into the archive, from the database, and read back.
  const held = under(bucket, archive);
  const complete = async (): Promise<[number, number][]> => {
    try {
      return await missingEvents(held, c.db, count.last_seq);
    } catch (err) {
      throw new Refused([`the archive cannot be trusted: ${(err as Error).message}; nothing was changed`]);
    }
  };
  for (const [a, b] of await complete()) {
    const [key, body] = eventChunk(c.db, a, b);
    await bucket.put(archive + key, body);
  }
  const still = await complete();
  if (still.length > 0) throw new Refused([`the archive still lacks events ${JSON.stringify(still)}: nothing was changed`]);
  c.fail?.("archived");

  // 3. The new history. Awaits came between: the alert issues are read again, then idle, the
  // object's own calls and the count are checked again, with no await before the transaction.
  const issues = await openIssues(c);
  const again = [...issues, ...idleRefusals(c.db), ...c.busy()];
  if (again.length > 0) throw new Refused(again);
  try {
    startAfresh(c.db, c.env, c.schema, { ts: now, actor, archive, export_prefix, expect: count }, c.migrations, c.fail);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("fresh start: the history moved")) throw new Refused([`${err.message}: run it again`]);
    throw err;
  }
  return { seq: 1, discarded: count, archive, export_prefix };
}
