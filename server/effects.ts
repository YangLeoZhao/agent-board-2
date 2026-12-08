// The effect executor. `step` writes effects in the transaction of their event;
// this carries each one out after the commit, against GitHubPort and AlertPort,
// with its own attempts and backoff, so that a failing effect holds up no other.
//
// Every effect is safe to carry out twice. An answer is applied through `apply`
// with the effect's own dedup key, so an answer recorded just before a restart is
// found again, and never applied twice. This file writes only the effect's run
// state and a fault's alert columns (store.ts, UNLOGGED); every other change is
// an event.
import type { State } from "../core/step.ts";
import type { AlertPort, Clock, GitHubPort } from "../core/ports.ts";
import type { EffectId, EffectKind, EffectRow, Event, FaultId, Seq, Ts } from "../core/types.ts";
import type { Sql } from "./sql.ts";
import { apply, load, type Env } from "./store.ts";

export interface Ctx {
  readonly db: Sql;
  readonly env: Env;
  readonly github: GitHubPort;
  readonly alerts: AlertPort;
  readonly clock: Clock;
}

// Seconds to wait after each failed attempt. Five attempts, then `failed`.
export const BACKOFF_S = [5, 15, 60, 300] as const;
// MergePr and UpdateBranch: three retries over 60 seconds, then the answer `error`.
// Until a reading for that answer can be taken, it is tried again every 40 seconds.
export const ANSWER_BACKOFF_S = [5, 15, 40] as const;
const ANSWERED: ReadonlySet<EffectKind> = new Set(["MergePr", "UpdateBranch"]);

export const dedupOf = (id: EffectId): string => `effect:${id}`;

const read = (db: Sql, where: string, params: (string | number)[]): EffectRow[] =>
  db.exec(`SELECT * FROM effects WHERE ${where} ORDER BY id`, params).map((r) => ({ ...r, payload: JSON.parse(r.payload as string) }) as EffectRow);

export const dueEffects = (db: Sql, now: Ts): EffectRow[] => read(db, "state = 'pending' AND due <= ?", [now]);

// The ticket moved on before the effect ran, so it would do nothing useful.
function dropped(s: State, e: EffectRow): boolean {
  switch (e.kind) {
    case "RerunCi": {
      const t = s.tickets[e.payload.ticket]!;
      return t.head_sha !== e.payload.sha || t.ci !== "pending";
    }
    case "ProbeMain":
      return s.factory.baseline !== "probing" || s.factory.baseline_sha !== e.payload.main_sha;
    case "PostStatus": {
      // A status for a phase or head that is gone. Review findings are posted whatever came after.
      const t = s.tickets[e.payload.ticket]!;
      return e.payload.review_job === null && (t.phase !== e.payload.phase || t.head_sha !== e.payload.sha);
    }
    default:
      return false;
  }
}

// Sends a fault's alert, and records it on the fault.
export async function notify(x: Ctx, fault: FaultId): Promise<void> {
  const f = load(x.db, x.env).faults[fault]!;
  const { issue_number } = await x.alerts.notify(f);
  x.db.exec("UPDATE faults SET notified_at = ?, notify_count = notify_count + 1, issue_number = ? WHERE id = ?", [x.clock.now(), issue_number, fault]);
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
      const a = await gh.mergePr(p);
      // step needs a reading with every answer but `merged`: one without is a failed attempt.
      if (a.outcome !== "merged" && a.observation === null) throw new Error("answer without a reading");
      return { kind: "MergeAnswered", payload: { ticket: p.ticket, ...a } };
    }
    case "UpdateBranch": {
      const p = e.payload;
      if (giveUp) {
        const o = await gh.observePr(load(x.db, x.env).tickets[p.ticket]!.pr_number!);
        return { kind: "BranchAnswered", payload: { ticket: p.ticket, outcome: "error", sha: null, observation: o } };
      }
      return { kind: "BranchAnswered", payload: { ticket: p.ticket, ...(await gh.updateBranch(p)) } };
    }
    case "RerunCi":
      await gh.rerunCi(e.payload);
      return null;
    case "ProbeMain":
      return { kind: "MainObserved", payload: await gh.observeMain() };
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

// Carries out one pending effect that is due.
export async function carryOut(x: Ctx, e: EffectRow): Promise<void> {
  const attempts = e.attempts + 1;
  x.db.exec("UPDATE effects SET state = 'running', attempts = ? WHERE id = ?", [attempts, e.id]);
  // Its answer was recorded before a restart: only the bookkeeping was lost.
  const before = x.db.exec("SELECT seq FROM events WHERE dedup = ?", [dedupOf(e.id)])[0];
  if (before !== undefined) return finish(x, e.id, "done", before.seq as Seq, null);
  if (dropped(load(x.db, x.env), e)) return finish(x, e.id, "dropped", null, null);
  const answers = ANSWERED.has(e.kind);
  const delays: readonly number[] = answers ? ANSWER_BACKOFF_S : BACKOFF_S;
  let ev: Event | null;
  try {
    try {
      ev = await call(x, e, answers && attempts > delays.length + 1);
    } catch (err) {
      if (answers && attempts === delays.length + 1) ev = await call(x, e, true);
      else throw err;
    }
  } catch {
    if (answers || attempts <= delays.length) {
      const wait = delays[Math.min(attempts, delays.length) - 1]!;
      x.db.exec("UPDATE effects SET state = 'pending', due = ?, error = 'call-failed' WHERE id = ?", [x.clock.now() + wait * 1000, e.id]);
      return;
    }
    const seq = answer(x, e, { kind: "EffectFailed", payload: { effect: e.id, kind: e.kind, code: "call-failed" } });
    return finish(x, e.id, "failed", seq, "call-failed");
  }
  finish(x, e.id, "done", ev === null ? null : answer(x, e, ev), null);
}
