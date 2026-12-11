// Each run's event log replays to the same end state (issue 17): the factory's `events`,
// read through the owner's read-only query, applied one by one through today's `step` into
// an empty database (server/store.ts replayLoggedEvents, which also checks that each event
// gives the answer the log holds), then every ticket compared with the factory's own.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig } from "../../core/config.ts";
import { init, replayLoggedEvents, type Env, type LoggedEventRow } from "../../server/store.ts";
import { SCHEMA, memory } from "../../server/test/harness.ts";
import { ROOT } from "../../server/test/workerd.ts";
import type { Owner } from "./owner.ts";

// The fields of a ticket the log decides. observe_due and observed_at are the webhook's and the
// observer's timing, written outside `step`.
const DECIDED = ["id", "phase", "park_reason", "approval_no", "work_used", "env_used", "pr", "pr_number", "branch", "head_sha", "slot", "merge_rec", "owner_lane", "owner_ok"] as const;

export function envFor(configText: string): Env {
  const parsed = parseConfig(JSON.parse(configText));
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const hash = (f: string) => createHash("sha256").update(readFileSync(join(ROOT, f), "utf8")).digest("hex");
  return { config: parsed.config, prompts: { build: { file: "prompts/build.md", hash: hash("prompts/build.md") }, review: { file: "prompts/review.md", hash: hash("prompts/review.md") } } };
}

// The event log as `replayLoggedEvents` reads it, through the owner's read-only query: in pages
// under its row cap, up to the last event when the read began, so a long history is read whole.
export async function logRows(o: Owner, page = 5000): Promise<LoggedEventRow[]> {
  const q = async (sql: string, params: number[]) => {
    const res = await o.call("POST", "/factory/sql", { sql, params });
    if (res.status !== 200 || res.body.truncated) throw new Error(`the event log could not be read: ${res.status}`);
    return res.body.rows as Record<string, unknown>[];
  };
  const last = ((await q("SELECT COALESCE(MAX(seq), 0) AS last FROM events", []))[0]!.last as number);
  const rows: LoggedEventRow[] = [];
  while ((rows.at(-1)?.seq ?? 0) < last) {
    const got = (await q(
      `SELECT seq, ts, kind, actor, ticket_id, dedup, payload, actions, rejected, config_hash FROM events WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ${page}`,
      [rows.at(-1)?.seq ?? 0, last],
    )) as unknown as LoggedEventRow[];
    if (got.length === 0) break;
    rows.push(...got);
  }
  return rows;
}

export async function replays(o: Owner, env: Env, given?: readonly LoggedEventRow[]): Promise<{ events: number; tickets: number }> {
  const rows = given ?? (await logRows(o));
  const db = memory();
  init(db, SCHEMA, {
    id: 1, halted: false, halt_reason: null, halt_seq: null, main_sha: null, main_seen_at: null, baseline_sha: null,
    baseline: "unknown", next_token: 1, config_hash: rows[0]?.config_hash ?? "", tick_at: 0,
  });
  if (rows.length === 0) throw new Error("the event log is empty: nothing was replayed");
  replayLoggedEvents(db, env, rows);
  // Every ticket the factory has, not only those the replay made: a ticket missing from the log fails here.
  const ids = db.exec("SELECT id FROM tickets ORDER BY id").map((r) => r.id as number);
  const live = await o.call("POST", "/factory/sql", { sql: "SELECT id FROM tickets WHERE id <= (SELECT COALESCE(MAX(ticket_id), 0) FROM events WHERE seq <= ?) ORDER BY id", params: [rows.at(-1)!.seq] });
  if (live.status !== 200 || live.body.truncated) throw new Error(`the factory's tickets could not be read: ${live.status}`);
  const liveIds = (live.body.rows as { id: number }[]).map((r) => r.id);
  if (JSON.stringify(liveIds) !== JSON.stringify(ids)) throw new Error(`the replay has tickets ${JSON.stringify(ids)}, the factory ${JSON.stringify(liveIds)}`);
  for (const id of ids) {
    const live = await o.ticket(id);
    const again = db.exec(`SELECT ${DECIDED.join(", ")} FROM tickets WHERE id = ?`, [id])[0]!;
    for (const k of DECIDED) {
      const want = typeof live[k] === "boolean" ? Number(live[k]) : k === "merge_rec" ? (live[k] === null ? null : JSON.stringify(live[k])) : live[k];
      if (JSON.stringify(again[k]) !== JSON.stringify(want)) throw new Error(`T${id}: ${k} replays as ${JSON.stringify(again[k])}, the factory has ${JSON.stringify(want)}`);
    }
  }
  return { events: rows.length, tickets: ids.length };
}
