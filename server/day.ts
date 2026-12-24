// GET /day: every job of the last 24 hours, one entry per lease, with its runner, times and
// outcome, for the owner's timeline per runner. Only the event log has them: a job that ends
// loses its runner and lease time (core/step.ts). This is the pure part: the events of the
// tickets with an event in the window in, one entry per lease out; then each runner's sums of them.
import { LEAK_NOTE, type JobId, type JobKind, type RunnerId, type RunnerRow, type Seq, type TicketId, type Ts } from "../core/types.ts";
import { normalizeReason, parseNote } from "./diagnose.ts";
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
  // A JobReported's `failed_step`, `leak` and the first 1,000 characters of its note; else null.
  readonly failed_step: string | null;
  readonly leak: boolean | null;
  readonly note: string | null;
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
  // A failed or timed-out job's step, from its report, and its reason in plain words; else null. The
  // reason is made only from a first line the runner writes (parseNote): never a model's words.
  readonly failed_step: string | null;
  readonly reason: string | null;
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

// A reason of parseNote, without its duration and turns (normalizeReason), in plain words: a sandbox that
// could not be made or started is `VM did not start`; any other loses its leading `<step>: ` or
// `session failed: ` (no other accepted reason begins with a lowercase word and a colon). Nothing else is reworded.
export function plainReason(reason: string): string {
  if (/^clone: limactl (?:create|start) failed \(exit -?\d+\)$/.test(reason)) return "VM did not start";
  return reason.replace(/^(?:session failed|[a-z]+): /, "");
}

// Why a job ended by `e` failed, for a failed or timed-out one: its report's step and its reason.
function why(e: DayEvent, ended: DayOutcome): Pick<DayJob, "failed_step" | "reason"> {
  if (ended !== "failed" && ended !== "timeout") return { failed_step: null, reason: null };
  const reason = normalizeReason(parseNote(e.leak === true ? LEAK_NOTE : e.note, null).reason);
  return { failed_step: e.failed_step, reason: reason === "" ? null : plainReason(reason) };
}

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
        out.push({ seq, job, runner, kind, ticket: e.ticket_id, pr: pr.get(e.ticket_id) ?? null, start, end: e.ts, outcome: ended, ...why(e, ended) });
      }
    }
    if (e.kind === "LeaseGranted" && e.actions.includes("Lease") && e.job !== null && e.runner !== null && e.job_kind !== null) {
      open.set(e.ticket_id, { job: e.job, runner: e.runner, kind: e.job_kind, start: e.ts, seq: e.seq });
    }
  }
  for (const [ticket, { seq, job, runner, kind, start }] of open) {
    out.push({ seq, job, runner, kind, ticket, pr: pr.get(ticket) ?? null, start, end: null, outcome: "running", failed_step: null, reason: null });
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

// A runner as GET /factory gives it, without its credential.
export type DayRunnerRow = Pick<RunnerRow, "id" | "name" | "can" | "enabled" | "limited" | "last_seen_at">;

// One runner's day: since when it could work in the window, the jobs that ended in it, and the time
// spent on each kind inside it. `failed` counts the jobs whose work did not survive; a stopped job is the owner's.
export interface DayRunner extends DayRunnerRow {
  readonly online: boolean; // seen within the online span
  readonly since: Ts;
  readonly builds: number;
  readonly reviews: number;
  readonly failed: number;
  readonly build_ms: number;
  readonly review_ms: number;
}

const FAILED: readonly DayOutcome[] = ["failed", "timeout", "lost"];

// Each runner's sums over `jobs` (dayJobs), in id order. `registered` is when each runner registered in the
// window, by name; one not in it was there before, so its `since` is `from`. The factory keeps no record of
// when a runner was offline, so an offline hour after `since` counts as available. A job that began before
// the window is counted from `from`, a running one up to `to`. A disabled runner with no job is left out.
export function dayRunners(
  runners: readonly DayRunnerRow[], registered: ReadonlyMap<string, Ts>, jobs: readonly DayJob[],
  window: { readonly from: Ts; readonly to: Ts }, online_ms: number,
): DayRunner[] {
  const { from, to } = window;
  return [...runners].sort((a, b) => a.id - b.id).flatMap((r) => {
    const own = jobs.filter((j) => j.runner === r.id);
    if (!r.enabled && own.length === 0) return [];
    const ended = (kind: JobKind) => own.filter((j) => j.kind === kind && j.end !== null).length;
    const busy = (kind: JobKind) => own.filter((j) => j.kind === kind).reduce((ms, j) => ms + (j.end ?? to) - Math.max(j.start, from), 0);
    return [{
      id: r.id, name: r.name, can: r.can, enabled: r.enabled, limited: r.limited, last_seen_at: r.last_seen_at,
      online: r.last_seen_at !== null && r.last_seen_at > to - online_ms,
      since: Math.max(from, registered.get(r.name) ?? from),
      builds: ended("build"),
      reviews: ended("review"),
      failed: own.filter((j) => FAILED.includes(j.outcome)).length,
      build_ms: busy("build"),
      review_ms: busy("review"),
    }];
  });
}
