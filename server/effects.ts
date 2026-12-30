// The effect executor. `step` writes effects in the transaction of their event;
// this carries each one out after the commit, against GitHubPort and AlertPort,
// with its own attempts and backoff, so that a failing effect holds up no other.
//
// Every effect is safe to carry out twice. An answer is applied through `apply`
// with the effect's own dedup key, so an answer recorded just before a restart is
// found again, and never applied twice. This file writes only the effect's run
// state and a fault's alert columns (store.ts, UNLOGGED); every other change is
// an event.
import { ownerStands } from "../core/observe.ts";
import type { AlertPort, Clock, GitHubPort } from "../core/ports.ts";
import type { EffectId, EffectKind, EffectRow, Event, FaultId, FaultRow, Seq, TicketId, TicketRow, Ts } from "../core/types.ts";
import type { ReadFiles } from "./expects.ts";
import type { Sql } from "./sql.ts";
import { mainRead } from "./resume.ts";
import { apply, factoryRow, row, type Env } from "./store.ts";

export interface Ctx {
  readonly db: Sql;
  readonly env: Env;
  readonly github: GitHubPort;
  readonly alerts: AlertPort;
  readonly clock: Clock;
  readonly files?: ReadFiles; // main's files at a commit, for what a ticket expects of it (server/expects.ts)
}

// Seconds to wait after each failed attempt. Five attempts, then `failed`.
export const BACKOFF_S = [5, 15, 60, 300] as const;
// MergePr and UpdateBranch: three retries over 60 seconds, then the answer `error`.
// Until a reading for that answer can be taken, it is tried again every 40 seconds.
export const ANSWER_BACKOFF_S = [5, 15, 40] as const;
const ANSWERED: ReadonlySet<EffectKind> = new Set(["MergePr", "UpdateBranch"]);

export const dedupOf = (id: EffectId): string => `effect:${id}`;

const read = (db: Sql, where: string, params: (string | number)[]): EffectRow[] =>
  db.exec(`SELECT * FROM effects WHERE ${where}`, params)
    .map((r) => ({ ...r, payload: JSON.parse(r.payload as string) }) as EffectRow)
    .sort((a, b) => a.id - b.id);

// While the factory is halted, no merge call, branch update or CI rerun is started
// (DESIGN.md, Humans): they wait, pending, for the owner's Resume.
const WRITES: readonly EffectKind[] = ["MergePr", "UpdateBranch", "RerunCi"];
// The alerts of one title (class and subject) go out in order: a Notify waits while an earlier one is not
// finished, so that a resolution never closes the issue before the raise has opened it, and a new fault's
// alert never adopts, by its title, the issue that an earlier fault's resolution is still to close.
// Uses the `live_notify` partial index (server/schema.sql).
const IN_ORDER = `NOT (kind = 'Notify' AND EXISTS (SELECT 1 FROM effects AS e WHERE e.kind = 'Notify' AND e.id < effects.id
  AND e.state IN ('pending', 'running') AND (SELECT class || ' ' || subject FROM faults WHERE id = json_extract(e.payload, '$.fault'))
    IS (SELECT class || ' ' || subject FROM faults WHERE id = json_extract(effects.payload, '$.fault'))))`;
export const WAITING = `state = 'pending' AND (kind NOT IN (${WRITES.map((k) => `'${k}'`).join(", ")}) OR (SELECT halted FROM factory WHERE id = 1) = 0) AND ${IN_ORDER}`;

export const dueEffects = (db: Sql, now: Ts): EffectRow[] =>
  read(db, `state = 'pending' AND due <= ? AND ${WAITING}`, [now]);

// Not carried out now, and not a failed attempt: tried again at `due`.
class Deferred extends Error {
  readonly due: Ts;
  constructor(due: Ts) {
    super("deferred");
    this.due = due;
  }
}

const halted = (x: Ctx): boolean => factoryRow(x.db).halted;
const ticket = (x: Ctx, id: TicketId): TicketRow => row<TicketRow>(x.db, "tickets", id)!;

// The ticket moved on before the effect ran, so it would do nothing useful.
function dropped(x: Ctx, e: EffectRow): boolean {
  switch (e.kind) {
    case "RerunCi": {
      const t = ticket(x, e.payload.ticket);
      return t.head_sha !== e.payload.sha || t.ci !== "pending";
    }
    case "ProbeMain": {
      const f = factoryRow(x.db);
      return f.baseline !== "probing" || f.baseline_sha !== e.payload.main_sha;
    }
    case "PostStatus": {
      // A status for a phase or head that is gone. Review findings are posted whatever came after.
      const t = ticket(x, e.payload.ticket);
      return e.payload.review_job === null && (t.phase !== e.payload.phase || t.head_sha !== e.payload.sha);
    }
    default:
      return false;
  }
}

// Sends a fault's alert, and records it on the fault.
export async function notify(x: Ctx, fault: FaultId): Promise<void> {
  const f = row<FaultRow>(x.db, "faults", fault)!;
  const { issue_number } = await x.alerts.notify(f);
  x.db.exec(
    "UPDATE faults SET notified_at = ?, notify_count = notify_count + 1, issue_number = COALESCE(?, issue_number) WHERE id = ?",
    [x.clock.now(), issue_number, fault],
  );
}

// One attempt. Returns the answer event, if the kind has one. `giveUp` answers `error`.
async function call(x: Ctx, e: EffectRow, giveUp: boolean): Promise<Event | null> {
  const gh = x.github;
  switch (e.kind) {
    case "MergePr": {
      const p = e.payload;
      // Step 1 of every attempt: a merge whose response was lost is found merged, and not called again.
      const o = await gh.observePr(p.pr);
      if (o.merged && o.head_sha === p.sha && o.merge_sha !== null) {
        return { kind: "MergeAnswered", payload: { ticket: p.ticket, outcome: "merged", merge_sha: o.merge_sha, observation: null } };
      }
      if (giveUp) return { kind: "MergeAnswered", payload: { ticket: p.ticket, outcome: "error", merge_sha: null, observation: o } };
      // On the owner lane, by the ticket or by this reading, the approval the ticket accepted must still stand on this
      // reading (#180): a merge queued under an approval that no longer binds (dismissed, another diff, none
      // recorded since migration 3, or a lane the reading newly finds) is answered refused, and the call is not made.
      // The answer is the one GitHub's code-owner rule would give; step maps it as any refused answer: MergeError
      // (MergeAllowed holds), then OwnerRevoke from the reading. Like the merged answer above, a call whose answer the
      // reading already gives is not made.
      const t = ticket(x, p.ticket);
      if ((t.owner_lane || o.owner_lane) && !ownerStands(t, o)) return { kind: "MergeAnswered", payload: { ticket: p.ticket, outcome: "refused", merge_sha: null, observation: o } };
      const stopIfHalted = (): void => {
        if (halted(x)) throw new Deferred(x.clock.now()); // halted during the reading: the call is not started
      };
      stopIfHalted();
      const a = await gh.mergePr(p, stopIfHalted);
      // step needs a reading with every answer but `merged`: one without is a failed attempt.
      if (a.outcome !== "merged" && a.observation === null) throw new Error("answer without a reading");
      return { kind: "MergeAnswered", payload: { ticket: p.ticket, ...a } };
    }
    case "UpdateBranch": {
      const p = e.payload;
      if (giveUp) {
        // The update may have been made all the same, and its answer lost: a new head may be the factory's own (T398).
        const o = await gh.observePr(ticket(x, p.ticket).pr_number!);
        return { kind: "BranchAnswered", payload: { ticket: p.ticket, outcome: "error", sha: null, observation: o, own_update: true } };
      }
      const go = (): void => {
        if (!halted(x)) return;
        throw new Deferred(x.clock.now()); // halted during the adapter's reading: the write is not started
      };
      return { kind: "BranchAnswered", payload: { ticket: p.ticket, ...(await gh.updateBranch(p, go)) } };
    }
    case "RerunCi":
      await gh.rerunCi(e.payload);
      return null;
    case "ProbeMain": {
      const seen = factoryRow(x.db).main_seen_at;
      const m = await gh.observeMain();
      // Main read since this one began: this reading may be of an older main. The newer one decides.
      if (factoryRow(x.db).main_seen_at !== seen) return null;
      // Main's checks are still running: ask again at the next sweep, without counting an attempt.
      if (m.ci === "pending") throw new Deferred(x.clock.now() + x.env.config.timers.sweep_active_s * 1000);
      return { kind: "MainObserved", payload: m };
    }
    case "Notify":
      await notify(x, e.payload.fault);
      return null;
    case "PostStatus":
      await gh.postStatus(e.payload);
      return null;
  }
}

function finish(x: Ctx, id: EffectId, state: "done" | "dropped" | "failed", result: Seq | null, error: string | null): void {
  x.db.exec("UPDATE effects SET state = ?, result_seq = ?, error = ? WHERE id = ?", [state, result, error, id]);
}

function answer(x: Ctx, e: EffectRow, ev: Event): Seq {
  const actor = ev.kind === "EffectFailed" ? "server" : "github";
  return apply(x.db, x.env, { ts: x.clock.now(), actor, ticket_id: e.ticket_id, dedup: dedupOf(e.id), ...ev }).seq;
}

// Carries out one pending effect that is due. A call that fails, or an answer that
// `apply` throws on, is a failed attempt: backed off, and at the last attempt failed.
export async function carryOut(x: Ctx, e: EffectRow): Promise<void> {
  const attempts = e.attempts + 1;
  x.db.exec("UPDATE effects SET state = 'running', attempts = ?, started_at = ? WHERE id = ?", [attempts, x.clock.now(), e.id]);
  // Its answer was recorded before a restart: only the bookkeeping was lost.
  const before = x.db.exec("SELECT seq FROM events WHERE dedup = ?", [dedupOf(e.id)])[0];
  if (before !== undefined) return finish(x, e.id, "done", before.seq as Seq, null);
  if (dropped(x, e)) return finish(x, e.id, "dropped", null, null);
  const answers = ANSWERED.has(e.kind);
  const delays: readonly number[] = answers ? ANSWER_BACKOFF_S : BACKOFF_S;
  let code = "call-failed";
  let result: Seq | null;
  try {
    let ev: Event | null;
    try {
      ev = await call(x, e, answers && attempts > delays.length + 1);
    } catch (err) {
      if (answers && attempts === delays.length + 1 && !(err instanceof Deferred)) ev = await call(x, e, true);
      else throw err;
    }
    code = "answer-failed";
    result = ev === null ? null : answer(x, e, ev);
    if (ev?.kind === "MainObserved") mainRead(x); // a reading of main itself, in its own turn (server/resume.ts)
  } catch (err) {
    if (err instanceof Deferred) {
      x.db.exec("UPDATE effects SET state = 'pending', attempts = ?, due = ? WHERE id = ?", [e.attempts, err.due, e.id]);
      return;
    }
    if (answers || attempts <= delays.length) {
      const wait = delays[Math.min(attempts, delays.length) - 1]!;
      x.db.exec("UPDATE effects SET state = 'pending', due = ?, error = ? WHERE id = ?", [x.clock.now() + wait * 1000, code, e.id]);
      return;
    }
    let seq: Seq | null = null;
    try {
      seq = answer(x, e, { kind: "EffectFailed", payload: { effect: e.id, kind: e.kind, code } });
    } finally {
      finish(x, e.id, "failed", seq, code); // the fault follows from this row, even if the event could not be applied
    }
    return;
  }
  finish(x, e.id, "done", result, null);
}
