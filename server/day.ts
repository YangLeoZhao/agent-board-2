// GET /day: every job of the last 24 hours, one entry per lease, with its runner, times and
// outcome, for the owner's timeline per runner. Only the event log has them: a job that ends
// loses its runner and lease time (core/step.ts). This is the pure part: the events of the
// tickets with an event in the window in, one entry per lease out.
import type { JobId, JobKind, RunnerId, Seq, TicketId, Ts } from "../core/types.ts";
import { WINDOW_MS } from "./metrics.ts";

// One event of a ticket's timeline, as the route reads it: an accepted one (its actions are not empty).
export interface DayEvent {
  readonly seq: Seq;
  readonly ts: Ts;
  readonly ticket_id: TicketId;
  readonly kind: string;
  readonly actions: readonly string[];
  // A LeaseGranted's job and runner, from its payload, and the job's kind, from `jobs`; else null.
  readonly job: JobId | null;
  readonly runner: RunnerId | null;
  readonly job_kind: JobKind | null;
  readonly changed: boolean; // `ticket_after` is set: the event changed the ticket
  readonly pr: number | null; // `ticket_after`'s pr_number, when changed
}

export type DayOutcome = "running" | "lost" | "stopped" | "failed" | "timeout" | "ok";

export interface DayJob {
  readonly job: JobId;
  readonly runner: RunnerId;
  readonly kind: JobKind;
  readonly ticket: TicketId;
  readonly pr: number | null; // as known when the job ended, or now if it runs
  readonly start: Ts;
  readonly end: Ts | null; // null: it runs
  readonly outcome: DayOutcome;
}

// The ticket actions of a report the job's work did not survive.
const FAILURES = ["BuildFail", "BuildEnvFail", "BuildWorkflow", "BuildLeak", "ReviewEnvFail", "ReviewLeak"];

// The outcome of a lease ended by an event with these actions, after `ms` (design: the note is never
// parsed, so a failure that lasted the wall limit of its kind is the honest sign of a timeout).
function outcome(actions: readonly string[], ms: number, wall_ms: number): DayOutcome {
  if (actions.includes("Expire")) return "lost";
  if (actions.includes("Cancel")) return "stopped";
  if (!actions.some((a) => FAILURES.includes(a))) return "ok";
  return ms >= wall_ms ? "timeout" : "failed";
}

const ENDS = ["Deliver", "Expire", "Cancel"];

// The leases that run, or ended at or after `from`, oldest start first. A ticket has at most one
// job at a time, so the open lease is kept per ticket; `wall_ms` is each kind's wall limit.
export function dayJobs(events: readonly DayEvent[], from: Ts, wall_ms: Readonly<Record<JobKind, number>>): DayJob[] {
  const open = new Map<TicketId, { job: JobId; runner: RunnerId; kind: JobKind; start: Ts; seq: Seq }>();
  const pr = new Map<TicketId, number | null>();
  const out: (DayJob & { seq: Seq })[] = [];
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    if (e.changed) pr.set(e.ticket_id, e.pr);
    const lease = open.get(e.ticket_id);
    if (lease !== undefined && e.actions.some((a) => ENDS.includes(a))) {
      open.delete(e.ticket_id);
      if (e.ts >= from) {
        const { seq, job, runner, kind, start } = lease;
        const ended = outcome(e.actions, e.ts - start, wall_ms[kind]);
        out.push({ seq, job, runner, kind, ticket: e.ticket_id, pr: pr.get(e.ticket_id) ?? null, start, end: e.ts, outcome: ended });
      }
    }
    if (e.kind === "LeaseGranted" && e.actions.includes("Lease") && e.job !== null && e.runner !== null && e.job_kind !== null) {
      open.set(e.ticket_id, { job: e.job, runner: e.runner, kind: e.job_kind, start: e.ts, seq: e.seq });
    }
  }
  for (const [ticket, { seq, job, runner, kind, start }] of open) {
    out.push({ seq, job, runner, kind, ticket, pr: pr.get(ticket) ?? null, start, end: null, outcome: "running" });
  }
  return out.sort((a, b) => a.start - b.start || a.seq - b.seq).map(({ seq: _, ...j }) => j);
}

// The merges in each of the 24 equal parts of the window that starts at `from`, oldest first: an event with
// MergeOk at or after `from`. The last part also holds an event at the very time of the read.
export function mergesByHour(events: readonly DayEvent[], from: Ts): number[] {
  const hours = new Array<number>(24).fill(0);
  for (const e of events) {
    if (e.ts >= from && e.actions.includes("MergeOk")) hours[Math.min(23, Math.floor((e.ts - from) / (WINDOW_MS / 24)))]! += 1;
  }
  return hours;
}
