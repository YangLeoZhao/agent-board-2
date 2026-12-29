// The way back from a rollout that changed the database (T312): `GET /factory/recovery`, the owner's read of
// what runs and what stands against going back. An older Worker on a newer database answers it, and nothing
// else (`onlyRecovery`): so it reads only the columns it names, on a schema that may be later than its own.
// `POST /factory/recovery` (T313) puts the database back to a bookmark of the platform's history (`Past`), and only
// to a point the server gave itself (T332): this event, this bookmark, and the factory halted then.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { RunnerId, Seq, TicketId, Ts } from "../core/types.ts";
import { HARD_LIMIT_GRACE_MS } from "./do.ts";
import { json } from "./http.ts";
import { currentVersion } from "./migrations.ts";
import type { Sql } from "./sql.ts";

export const RECOVERY = "/factory/recovery";

export interface RecoveryStatus {
  readonly commit: string | null; // the commit that runs
  readonly code_migration: number; // the last migration the code knows
  readonly migration: number; // the database's
  readonly too_new: boolean;
  readonly halted: boolean;
  readonly now: Ts;
  readonly last_seq: Seq; // the log's end
  // What came after event `seq`: how many events, which tickets, its time and the next one's.
  readonly after: { readonly seq: Seq; readonly ts: Ts | null; readonly next_ts: Ts | null; readonly events: number; readonly tickets: TicketId[] };
  readonly runners: { readonly id: RunnerId; readonly name: string; readonly enabled: boolean }[];
  readonly refusals: string[]; // what stands against going back
  readonly point: RecoveryPoint | null; // of the log's end (Factory.point), or null: none to go back to
  readonly confirm: string; // the phrase the owner types to go back to `after.seq`
}

// The platform's history of the database (server/do.ts `pastOf`): it keeps 30 days, and a bookmark names one moment.
export interface Past {
  now(): Promise<string>; // the bookmark of this moment
  backAtNextStart(bookmark: string): Promise<string>; // the database is put back at the next start: the bookmark that undoes it
  restart(): void; // the object restarts a moment later (do.ts RESTART_MS)
}

// A moment to go back to: the log's end, the platform's bookmark of it, and the server's proof that it gave both
// together while the factory was halted. An undo's proof is null when the factory was not halted: it cannot be gone back to.
export interface RecoveryPoint {
  readonly seq: Seq;
  readonly bookmark: string;
  readonly proof: string | null;
}

// The proof is an HMAC-SHA-256 of `[seq, bookmark]` under a key made from the secret, so that the secret itself signs
// nothing here. An undo is proven by one version of the code and checked by another: what goes in, the key's label
// and the JSON of the pair, must never change. Nothing is stored, so a new secret voids every point given before it.
const pointKey = (secret: string): Buffer => createHmac("sha256", secret).update("factory recovery point 1: key").digest();
const proofOf = (secret: string, seq: Seq, bookmark: string): string =>
  createHmac("sha256", pointKey(secret)).update(JSON.stringify([seq, bookmark])).digest("hex");

export const pointOf = (secret: string, seq: Seq, bookmark: string): RecoveryPoint => ({ seq, bookmark, proof: proofOf(secret, seq, bookmark) });

// Whether the server gave this point: 64 hex digits, compared in constant time.
export function proven(secret: string, point: RecoveryPoint): boolean {
  if (typeof point.proof !== "string" || !/^[0-9a-f]{64}$/.test(point.proof)) return false;
  return timingSafeEqual(Buffer.from(point.proof, "hex"), Buffer.from(proofOf(secret, point.seq, point.bookmark), "hex"));
}

export const NOT_PROVEN = `the point is not one this server gave (GET ${RECOVERY}, the factory halted): made up, put together from others, or given before the webhook secret was changed (the old secret makes it valid again)`;

export const recoveryPhrase = (seq: Seq): string => `go back to seq ${seq}`;

// From the moment the platform has the bookmark until the restart: what it would write would be forgotten.
export const RESTORING = "the database is being put back: wait for the object to restart";

export const tooNewText = (database: number, code: number): string =>
  `the database is at migration ${database}, newer than this code's ${code}: only ${RECOVERY} answers`;

// The 503 for any request but the recovery read and the way back while the database is too new, or null.
export const onlyRecovery = (tooNew: string | null, method: string, path: string): Response | null =>
  tooNew === null || ((method === "GET" || method === "POST") && path === RECOVERY) ? null : json(503, { error: tooNew });

// `migration`: the code's last. With no `seq`, of the log's end. `point`: of the log's end, read just before.
export function recoveryStatus(db: Sql, code: { commit: string | null; migration: number }, now: Ts, seq?: Seq, point: RecoveryPoint | null = null): RecoveryStatus {
  const migration = currentVersion(db);
  const too_new = migration > code.migration;
  const halted = db.exec("SELECT halted FROM factory WHERE id = 1")[0]!.halted === 1;
  const last_seq = db.exec("SELECT COALESCE(MAX(seq), 0) AS n FROM events")[0]!.n as Seq;
  const at = seq ?? last_seq;
  const ts = (db.exec("SELECT ts FROM events WHERE seq = ?", [at])[0]?.ts ?? null) as Ts | null;
  const next_ts = (db.exec("SELECT ts FROM events WHERE seq > ? ORDER BY seq LIMIT 1", [at])[0]?.ts ?? null) as Ts | null;
  const events = db.exec("SELECT COUNT(*) AS n FROM events WHERE seq > ?", [at])[0]!.n as number;
  const tickets = db.exec("SELECT DISTINCT ticket_id FROM events WHERE seq > ? AND ticket_id IS NOT NULL ORDER BY ticket_id", [at])
    .map((r) => r.ticket_id as TicketId);
  const runners = db.exec("SELECT id, name, enabled FROM runners ORDER BY id")
    .map((r) => ({ id: r.id as RunnerId, name: r.name as string, enabled: r.enabled === 1 }));

  // On a database too new nothing runs: no event is taken and no call is made, so only a lease with time left
  // stands against going back (its runner may still report). Its end is do.ts `deadline`.
  const refusals: string[] = [];
  if (!too_new && !halted) refusals.push("the factory is not halted: halt it first (POST /factory/halt)");
  const leases = db.exec(
    "SELECT id, ticket_id, runner_id, MIN(expires_at, leased_at + json_extract(inputs, '$.limits.wall_s') * 1000 + ?) AS ends FROM jobs WHERE state = 'leased' ORDER BY id",
    [HARD_LIMIT_GRACE_MS],
  );
  for (const j of leases) {
    if (too_new && (j.ends as Ts) <= now) continue;
    refusals.push(`job ${j.id} of ticket ${j.ticket_id} is leased to runner ${j.runner_id}: stop the ticket, or wait for the lease to end`);
  }
  if (!too_new) {
    for (const e of db.exec("SELECT id, kind, ticket_id FROM effects WHERE state = 'running' ORDER BY id")) {
      const of = e.ticket_id === null ? "" : ` of ticket ${e.ticket_id}`;
      refusals.push(`effect ${e.id} (${e.kind})${of} is a call that is out: wait for its answer`);
    }
  }

  return {
    commit: code.commit, code_migration: code.migration, migration, too_new, halted, now, last_seq,
    after: { seq: at, ts, next_ts, events, tickets }, runners, refusals, point, confirm: recoveryPhrase(at),
  };
}
