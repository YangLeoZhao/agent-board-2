// A run's events replay to the same end state (issue 17, issue #192). At the start of a run the
// factory is read whole through the owner's read-only query (a snapshot: every row of every table,
// the same last seq before and after); after each round it is read again. The first snapshot is
// loaded as data into an empty database (server/export.ts), only the events after it are applied
// through today's `step` (server/store.ts replayLoggedEvents, which checks that each gives the
// answer the log holds), the columns written outside `step` are copied from the second, and
// then every row of every table must be the factory's. Events from before the run, answered by
// older code, are not decided again.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig } from "../../core/config.ts";
import { dumpAll, loadSnapshot, tablesOf, type Rows, type Sequence } from "../../server/export.ts";
import type { SqlRow } from "../../server/sql.ts";
import { applyUnlogged, readUnlogged, replayLoggedEvents, type Env, type LoggedEventRow } from "../../server/store.ts";
import { SCHEMA, memory } from "../../server/test/harness.ts";
import { ROOT } from "../../server/test/workerd.ts";
import type { Owner } from "./owner.ts";

export function envFor(configText: string): Env {
  const parsed = parseConfig(JSON.parse(configText));
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const hash = (f: string) => createHash("sha256").update(readFileSync(join(ROOT, f), "utf8")).digest("hex");
  return { config: parsed.config, prompts: { build: { file: "prompts/build.md", hash: hash("prompts/build.md") }, review: { file: "prompts/review.md", hash: hash("prompts/review.md") } } };
}

// Written by `step` and also, outside it, by the webhook (server/github/webhook.ts), so not
// implied by the log: copied from the factory like the UNLOGGED columns, and left out of the
// copies of the ticket that the run's events carry (`ticket_after`).
const WEBHOOK = "observe_due";

export interface Taken extends Rows {
  readonly seq: number;
}

// Every row of every table, in pages under the query's caps, taken again until no event came
// while it was read. Only `step` adds an event and changes a logged column, so the rows are as
// they stood at `seq`; the columns written outside it are only ever copied (store.ts UNLOGGED).
export async function snapshotOf(o: Owner, page = 100, tries = 5): Promise<Taken> {
  // A page cut short by the query's byte cap goes on from its last row.
  const page_ = async (sql: string, params: number[] = []) => {
    const res = await o.call("POST", "/factory/sql", { sql, params });
    if (res.status !== 200) throw new Error(`the factory could not be read: ${res.status}`);
    const rows = res.body.rows as SqlRow[];
    if (res.body.truncated && rows.length === 0) throw new Error("a row is larger than the query's byte cap: read it another way");
    return { rows, truncated: res.body.truncated as boolean };
  };
  const q = async (sql: string, params: number[] = []) => {
    const got = await page_(sql, params);
    if (got.truncated) throw new Error("the factory's list of tables was cut short");
    return got.rows;
  };
  const last = async () => (await q("SELECT COALESCE(MAX(seq), 0) AS n FROM events"))[0]!.n as number;
  for (let i = 0; i < tries; i++) {
    const seq = await last();
    const names = (await q("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name")).map((r) => r.name as string);
    const tables: [string, SqlRow[]][] = [];
    for (const t of names) {
      const rows: SqlRow[] = [];
      for (let after = 0; ; ) {
        const got = await page_(`SELECT rowid AS rowid_, * FROM ${t} WHERE rowid > ? ORDER BY rowid LIMIT ${page}`, [after]);
        for (const { rowid_, ...r } of got.rows) rows.push(r), (after = rowid_ as number);
        if (got.rows.length < page && !got.truncated) break;
      }
      tables.push([t, rows]);
    }
    const sequence = (await q("SELECT name, seq FROM sqlite_sequence ORDER BY name")) as unknown as Sequence[];
    if ((await last()) === seq) return { seq, tables, sequence };
  }
  throw new Error(`the factory took ${tries} events while it was read: read it again when it is quieter`);
}

// The events of `end` after `start`, replayed onto `start`, give `end`: each its logged answer,
// and every row of every table the same. Throws at the first difference.
export function replays(env: Env, start: Taken, end: Taken): { events: number; tickets: number } {
  const db = memory();
  loadSnapshot(db, SCHEMA, start);
  const tail = (end.tables.find(([t]) => t === "events")?.[1] ?? []).filter((e) => (e.seq as number) > start.seq) as unknown as LoggedEventRow[];
  if (tail.length === 0) throw new Error(`no event since seq ${start.seq}: nothing was replayed`);
  replayLoggedEvents(db, env, tail);
  const live = memory();
  loadSnapshot(live, SCHEMA, end);
  applyUnlogged(db, readUnlogged(live));
  for (const r of live.exec(`SELECT id, ${WEBHOOK} FROM tickets`)) db.exec(`UPDATE tickets SET ${WEBHOOK} = ? WHERE id = ?`, [r[WEBHOOK]!, r.id!]);
  for (const d of [db, live]) {
    d.exec("DROP TRIGGER events_no_update");
    d.exec(`UPDATE events SET ticket_after = json_remove(ticket_after, '$.${WEBHOOK}') WHERE seq > ? AND ticket_after IS NOT NULL`, [start.seq]);
  }
  if (dumpAll(db) !== dumpAll(live)) {
    for (const t of tablesOf(live)) {
      const mine = db.exec(`SELECT * FROM ${t} ORDER BY rowid`);
      const theirs = live.exec(`SELECT * FROM ${t} ORDER BY rowid`);
      for (let i = 0; i < Math.max(mine.length, theirs.length); i++) {
        const [a, b] = [mine[i] ?? {}, theirs[i] ?? {}];
        const cols = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((c) => JSON.stringify(a[c]) !== JSON.stringify(b[c]));
        const say = (r: SqlRow) => JSON.stringify(Object.fromEntries(cols.map((c) => [c, r[c]]))).slice(0, 600);
        if (cols.length > 0) throw new Error(`${t} ${String(b.id ?? b.seq ?? a.id ?? a.seq)}: the replay has ${say(a)}, the factory ${say(b)}`);
      }
    }
    throw new Error("the replay's id counters differ from the factory's");
  }
  return { events: tail.length, tickets: live.exec("SELECT COUNT(*) AS n FROM tickets")[0]!.n as number };
}
