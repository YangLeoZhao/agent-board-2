// The fault conditions of design §3.12, as pure functions of the tables and the
// time: which faults to raise, which to resolve, and when an alert is due again.
// The server turns them into FaultRaised and FaultResolved events (server/do.ts).
import type {
  Config, EffectRow, EventPayloads, FactoryRow, FaultClass, FaultId, FaultRow, JobRow, Json, ProposalReason, ProposalRow, RunnerId, RunnerRow, Seq, TicketId,
  TicketRow, Ts,
} from "../core/types.ts";
import { mayTake, needs, ownWork } from "../core/step.ts";
import { OUTSIDE, type Seat } from "../core/ticket.ts";
import { attemptsToJson, type FailedPark, type FailedAttempt } from "./diagnose.ts";
import { EXPORT_REFUSALS } from "./export.ts";
import { nextRepeatAt } from "./github/alert-helpers.ts";
import { scrubText } from "./log.ts";
import { pausedFor } from "./pause.ts";
import type { DbCalls } from "./sql.ts";

export const MODEL_ACCOUNT_NOTE_MAX = 500;

// Scrubbed, then cut: a cut first could leave a part of a key that no longer looks like one.
export function boundAccountNote(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw.length === 0) return null;
  const note = scrubText(raw);
  if (note.length <= MODEL_ACCOUNT_NOTE_MAX) return note;
  const end = note.charCodeAt(MODEL_ACCOUNT_NOTE_MAX - 1) >= 0xd800 && note.charCodeAt(MODEL_ACCOUNT_NOTE_MAX - 1) <= 0xdbff
    ? MODEL_ACCOUNT_NOTE_MAX - 1
    : MODEL_ACCOUNT_NOTE_MAX;
  return note.slice(0, end);
}

export interface Tables {
  readonly factory: FactoryRow;
  readonly tickets: readonly TicketRow[];
  readonly jobs: readonly JobRow[]; // the queued ones
  readonly holders: readonly RunnerId[]; // the runners holding a live lease
  readonly runners: readonly RunnerRow[];
  readonly faults: readonly FaultRow[];
  readonly effects: readonly EffectRow[];
  readonly ts: (seq: Seq) => Ts; // when an event happened
  readonly lastEvent: (ticket: TicketId) => { readonly seq: Seq; readonly ts: Ts }; // the ticket's last applied event
  readonly resumed: (after: Seq, runners: readonly RunnerId[]) => Ts | null; // when the factory was last resumed, or one of these runners unpaused, after this event, if it was
  readonly invariant: () => EventPayloads["InvariantViolated"]; // the last InvariantViolated, applied or not
  readonly accountNote: (runner: RunnerId) => string | null; // the runner's latest `account` result note in this limit episode
  // Since when the ticket's readings in its current phase have had no fingerprint; null if the latest has one.
  readonly unverifiedSince: (ticket: TicketId, since: Seq) => Ts | null;
  // Why the doctor's proposal for this park of the ticket was dropped, if one was (#406).
  readonly dropped?: (ticket: TicketId, park: Seq) => ProposalReason | null;
  readonly parentOf?: (ticket: TicketId) => TicketId | null; // the ticket this one is the doctor's fix for
  readonly held?: readonly ProposalRow[]; // whose step is due but for a systemic fault or a shut door (core/step.ts stepHeld)
  // Failed build attempts of the ticket's current approval, for `parked` build-budget alerts (#251).
  readonly failedAttempts?: (ticket: TicketId) => readonly FailedAttempt[];
  // The latest BUILDS_FAILING_TICKETS tickets, newest first, that a failed job parked in a row, with no
  // successful build between them (#259, diagnose.ts failedParks); `faults` then holds the builds-failing faults
  // of the latest one's runner raised since its park.
  readonly failedParks?: readonly FailedPark[];
  // The costliest database calls since the previous sweep (#292, sql.ts timedSql).
  readonly calls?: DbCalls;
}

// The tripwire (#259): this many tickets in a row parked by a failed job (BuildFail, BuildEnvFail or ReviewEnvFail), with no build
// that pushed or found nothing to change between them, pause the runner of the last failed attempt.
export const BUILDS_FAILING_TICKETS = 2;

// A database call this long, or reading this many rows, raises `slow-query` (#292). A Durable Object may
// not see time pass during a synchronous call, so the rows it read are measured beside the milliseconds.
export const SLOW_QUERY_MS = 500;
export const SLOW_QUERY_ROWS = 50_000;

// The slow call of the sweep's window: the slowest one if slow, else the one that read most rows if too many.
function slowCall(c: DbCalls | undefined): { [key: string]: Json } | null {
  if (c === undefined) return null;
  if (c.statement !== null && c.slowest_ms >= SLOW_QUERY_MS) return { ms: c.slowest_ms, statement: c.statement };
  if (c.rows_read_statement !== null && c.slowest_rows_read !== null && c.slowest_rows_read >= SLOW_QUERY_ROWS) {
    return { rows_read: c.slowest_rows_read, statement: c.rows_read_statement };
  }
  return null;
}

interface Candidate {
  readonly subject: string;
  readonly detail: { [key: string]: Json };
  // For a fault resolved by acknowledgement: the event its condition began with.
  // One raised after it was acknowledged already; it is not raised again.
  readonly since?: Seq;
}

interface Condition {
  readonly raise: (v: Tables, now: Ts, timers: Config["timers"]) => Candidate[];
  // "ack": resolved when the owner acknowledges it. Otherwise, whether the condition has ended.
  readonly ended: "ack" | ((f: FaultRow, v: Tables, now: Ts, timers: Config["timers"]) => boolean);
}

// An outside reviewer's queued job this old raises `no-review` (T206): two rounds of the reviewer's 10-minute timer,
// so that one round missed is not an alarm. A constant, not a timer of the config, whose hash every runner must match.
export const OUTSIDE_WAIT_MS = 20 * 60_000;
// A job of a seat outside, which no runner of the factory takes: `no-review` speaks for it, not `no-runner` or `stuck`.
const outsideJob = (j: Pick<JobRow, "seat">): boolean => j.seat !== null && OUTSIDE.includes(j.seat);
const onlyOutside = (t: TicketRow): boolean => t.phase === "review" && t.rev_open.length > 0 && t.rev_open.every((s) => OUTSIDE.includes(s));
// The queued jobs of `seat` that have waited OUTSIDE_WAIT_MS or longer, oldest first. Only one the reviewer may still
// answer counts, as SeatReported requires: its ticket's `rev_fresh` holds the seat and the job was listed with the
// ticket's head. A push while both reviews are open ends that for good, though the job stays queued until Claude's
// verdict calls it off; a new job is made after it, so the wait runs from the job's `created_seq`.
const unanswered = (v: Tables, now: Ts, seat: Seat): JobRow[] =>
  v.jobs.filter((j) => {
    const t = v.tickets.find((x) => x.id === j.ticket_id);
    return j.state === "queued" && j.seat === seat && t !== undefined && t.rev_fresh.includes(seat) && j.listed_head === t.head_sha &&
      now - v.ts(j.created_seq) >= OUTSIDE_WAIT_MS;
  }).sort((a, b) => a.created_seq - b.created_seq);

// A queued job is the owner's wait when the runners that may take it are all paused by the owner (T283): at least one
// enabled runner may take it, and each such one is paused. It raises neither `no-runner` nor `stuck`; its card says so.
const paused = (j: JobRow, t: TicketRow, v: Tables): boolean => pausedFor(j, t, v.runners).length > 0;
// The ticket's queued jobs (`jobs` holds the queued ones; the filter says so).
const queuedJobs = (t: TicketRow, v: Tables): JobRow[] => v.jobs.filter((j) => j.ticket_id === t.id && j.state === "queued");

// When the ticket last moved: its last event, or a later one filed under another ticket that changed its phase or
// made its queued job (SeatsSet, Resumed, the merge slot let go).
const lastMove = (t: TicketRow, v: Tables): { readonly seq: Seq; readonly ts: Ts } => {
  const own = v.lastEvent(t.id);
  const seq = Math.max(t.phase_seq, ...v.jobs.filter((j) => j.ticket_id === t.id).map((j) => j.created_seq));
  return seq > own.seq ? { seq, ts: v.ts(seq) } : own;
};

// Whether the ticket has stood still for `ms` while the factory ran. A halted factory moves nothing, so the wait starts
// again at the resume; so it does when a runner that may take the ticket's queued job is unpaused, as a paused runner's
// job is not stuck (T283). Another runner's unpause, or any pause, does not (T298). The resume is looked for only when
// the last move is old enough.
const stoodStill = (t: TicketRow, v: Tables, now: Ts, ms: number): boolean => {
  const last = lastMove(t, v);
  const able = () => v.runners.filter((r) => queuedJobs(t, v).some((j) => mayTake(r, j, t))).map((r) => r.id);
  return now - last.ts >= ms && now - (v.resumed(last.seq, able()) ?? last.ts) >= ms;
};

// Spec `Busy`: the phases the factory moves on its own.
const BUSY: ReadonlySet<string> = new Set(["build", "ci", "review", "queued", "merge", "merging"]);
const T = (id: TicketId) => `T${id}`;
const ticketOf = (f: FaultRow, v: Tables) => v.tickets.find((t) => T(t.id) === f.subject);
const factory = (detail: { [key: string]: Json }): Candidate[] => [{ subject: "factory", detail }];

// An unarchived ticket waiting in `phase` for `s` seconds; the fault ends when it leaves, leaves and comes back, or is archived (#238).
const waiting = (phase: string, s: (t: Config["timers"]) => number): Condition => ({
  raise: (v, now, timers) =>
    v.tickets
      .filter((t) => t.phase === phase && !t.archived && now - v.ts(t.phase_seq) >= s(timers) * 1000)
      .map((t) => ({ subject: T(t.id), detail: { ticket: t.id } })),
  ended: (f, v) => {
    const t = ticketOf(f, v);
    return t?.phase !== phase || t.archived || t.phase_seq > f.raised_seq;
  },
});

// What became of the doctor's one proposal for this park (#406), once the door will do no more for it.
const doctorSaid = (t: TicketRow, v: Tables): string | null => {
  const why = v.dropped?.(t.id, t.phase_seq) ?? null;
  return why === "veto" ? "vetoed" : why === "timeout" ? "timed-out" : why === "door-closed" ? "door-shut" : null;
};

// What keeps the door from any step now (core/step.ts systemic), in the order the owner would look. Null when it is only
// the owner's own halt: every deploy halts the factory, and he knows of it, as the `halted` alert has it.
const holding = (v: Tables): string | null => {
  const f = v.factory;
  if (f.door !== "open") return "door-shut";
  if (f.halted && f.halt_reason !== "owner") return "halted";
  if (f.main_red) return "main-red";
  return v.faults.some((x) => x.class === "builds-failing" && x.resolved_seq === null) ? "builds-failing" : null;
};

export const CONDITIONS: Readonly<Record<FaultClass, Condition>> = {
  parked: {
    raise: (v) =>
      v.tickets
        .filter((t) => t.phase === "parked" && !t.archived)
        .map((t) => {
          const detail: { [key: string]: Json } = { ticket: t.id, reason: t.park_reason };
          if (t.park_reason === "budget-env" || t.park_reason === "budget-work") {
            const attempts = v.failedAttempts?.(t.id) ?? [];
            if (attempts.length > 0) detail.attempts = attemptsToJson(attempts);
          }
          const doctor = doctorSaid(t, v);
          if (doctor !== null) detail.doctor = doctor;
          const parent = v.parentOf?.(t.id) ?? null;
          if (parent !== null) detail.parent = parent;
          return { subject: T(t.id), detail };
        }),
    // It ends too when the doctor's proposal was dropped since, so that a fresh alert says a person is needed (as #201 does).
    ended: (f, v) => {
      const t = ticketOf(f, v);
      return t?.phase !== "parked" || t.archived || (f.detail.doctor ?? null) !== doctorSaid(t, v);
    },
  },
  halted: {
    // An invariant halt raises `invariant` alone: one cause, one alert.
    raise: (v) => {
      const r = v.factory.halt_reason;
      return v.factory.halted && r !== "owner" && r !== "invariant" ? factory({ reason: r }) : [];
    },
    ended: (_, v) => !v.factory.halted,
  },
  invariant: {
    raise: (v) =>
      v.factory.halt_reason === "invariant" ? factory({ ...v.invariant() }) : [],
    ended: (_, v) => !v.factory.halted,
  },
  // At the owner for 4 hours; or sooner, with its reason, when no reading since it came there could
  // vouch for its diff (#201), so no approval can match it. The grace lets an ordinary lag clear first.
  // `owner` is a rest phase so a ticket can be archived there; archiving suppresses/ends this wait (#238).
  "wait-owner": {
    raise: (v, now, timers) =>
      v.tickets.filter((t) => t.phase === "owner" && !t.archived).flatMap((t) => {
        const since = v.unverifiedSince(t.id, t.phase_seq);
        if (since !== null && now - since >= timers.wait_unverified_s * 1000) {
          return [{ subject: T(t.id), detail: { ticket: t.id, reason: "diff-unverified" } }];
        }
        return now - v.ts(t.phase_seq) >= timers.wait_owner_s * 1000 ? [{ subject: T(t.id), detail: { ticket: t.id } }] : [];
      }),
    // A plain wait ends once the diff has been unverified for the grace, so the reason is raised in its place (#201).
    ended: (f, v, now, timers) => {
      const t = ticketOf(f, v);
      if (t?.phase !== "owner" || t.archived || t.phase_seq > f.raised_seq) return true;
      const since = v.unverifiedSince(t.id, t.phase_seq);
      if (f.detail.reason === "diff-unverified") return since === null;
      return since !== null && now - since >= timers.wait_unverified_s * 1000;
    },
  },
  "wait-approve": waiting("hold", (t) => t.wait_approve_s),
  // A queued job no enabled runner that may take it was seen for (#337), naming the capability it needs.
  // With no enabled runner seen at all, one alert for the factory; else one per capability missing, so that
  // an outage of one lane, acknowledged, does not hide another's. A disabled runner may still poll: not counted.
  // A review whose only reviewer seen built its head names that runner, `builder` (T280).
  // A paused runner is not counted as seen, to raise or to end, and a job only paused runners may take is the owner's
  // wait, of which nothing is raised (T283).
  "no-runner": {
    raise: (v, now, timers) => {
      const window = timers.no_runner_s * 1000;
      const seen = v.runners.filter((r) => r.enabled && r.paused_since === null && r.last_seen_at !== null && r.last_seen_at > now - window);
      const blocked = v.jobs.flatMap((j) => {
        const t = v.tickets.find((x) => x.id === j.ticket_id);
        if (j.state !== "queued" || outsideJob(j) || now - v.ts(j.created_seq) < window || t === undefined || seen.some((r) => mayTake(r, j, t)) || paused(j, t, v)) return [];
        const builder = seen.find((r) => r.can.includes("review") && ownWork(r, j, t));
        return [{ job: j.id, needs: needs(j, t), ...(builder === undefined ? {} : { builder: builder.id }) }];
      });
      if (seen.length === 0) return blocked.slice(0, 1).flatMap((d) => factory(d));
      return blocked.map((d) => ({ subject: d.needs, detail: d }));
    },
    // The factory's alert ends when any enabled runner is seen since its raise; a capability's, when each queued job
    // needing it has a runner seen since that may take it, which the runner that built its head is not. With no such
    // job (its ticket stopped, or moved to another lane), it ends too. Either ends when its jobs, each of them, become
    // the owner's wait (T283); the factory's needs some such job.
    ended: (f, v) => {
      const since = (r: RunnerRow) => r.enabled && r.paused_since === null && r.last_seen_at !== null && r.last_seen_at >= v.ts(f.raised_seq);
      const cap = f.subject === "factory" ? null : f.subject;
      const queued = v.jobs.flatMap((j) => {
        const t = v.tickets.find((x) => x.id === j.ticket_id);
        return j.state === "queued" && !outsideJob(j) && t !== undefined && (cap === null || needs(j, t) === cap) ? [paused(j, t, v)] : [];
      });
      const needed = (cap === null && queued.length === 0) || queued.includes(false);
      if (!needed) return true;
      if (cap === null) return v.runners.some(since);
      return v.jobs.every((j) => {
        const t = v.tickets.find((x) => x.id === j.ticket_id);
        return j.state !== "queued" || outsideJob(j) || t === undefined || needs(j, t) !== cap || paused(j, t, v) || v.runners.some((r) => since(r) && mayTake(r, j, t));
      });
    },
  },
  // A seat outside's job queued OUTSIDE_WAIT_MS or longer (T206): one alarm for the seat, with its oldest job, that
  // job's ticket and how many wait. Nothing parks and nothing else is tried; it ends when none of the seat's jobs that
  // may still be answered has waited that long: answered, called off (the ticket stopped), the seat turned off, or
  // its ticket pushed to, which leaves the job queued but unanswerable (`unanswered`).
  "no-review": {
    raise: (v, now) =>
      OUTSIDE.flatMap((seat) => {
        const waiting = unanswered(v, now, seat);
        const oldest = waiting[0];
        return oldest === undefined ? [] : [{ subject: `review:${seat}`, detail: { seat, job: oldest.id, ticket: oldest.ticket_id, waiting: waiting.length } }];
      }),
    ended: (f, v, now) => !OUTSIDE.some((seat) => f.subject === `review:${seat}` && unanswered(v, now, seat).length > 0),
  },
  "model-account": {
    raise: (v) =>
      v.runners
        .filter((r) => r.limited)
        .map((r) => {
          const note = boundAccountNote(v.accountNote(r.id));
          return { subject: `R${r.id}`, detail: note === null ? { runner: r.id } : { runner: r.id, note } };
        }),
    ended: (f, v) => !v.runners.some((r) => `R${r.id}` === f.subject && r.limited),
  },
  // A failed Notify is about the alert channel itself: all of them share one subject,
  // so that a Notify failing for that fault's own alert does not raise another.
  "effect-failed": {
    raise: (v) =>
      v.effects
        .filter((e) => e.state === "failed")
        .map((e) => ({
          subject: e.kind === "Notify" ? "effect:Notify" : `effect:${e.id}`,
          detail: { effect: e.id, kind: e.kind, code: e.error },
          since: e.result_seq ?? e.created_seq, // no result if its EffectFailed could not be applied
        })),
    ended: "ack",
  },
  "merged-outside": {
    raise: (v) =>
      v.tickets
        .filter((t) => t.phase === "parked" && t.park_reason === "merged-outside")
        .map((t) => ({ subject: T(t.id), detail: { ticket: t.id, pr: t.pr_number, merge_sha: t.merge_sha }, since: t.phase_seq })),
    ended: "ack",
  },
  // A ticket whose job waits in line while a runner that may take it holds another lease is not stuck:
  // its queue is moving (T86). A runner of another lane does not count (#337). Nor is one in review for
  // seats outside alone: it waits for their reviewer, of whom `no-review` speaks (T206). Nor is one whose job only
  // paused runners may take: it waits for the owner, who paused them (T283); an open alarm ends then, as `no-runner`'s
  // does, and comes back an hour after the unpause. A paused runner's lease is no moving queue: it takes nothing after (T298).
  stuck: {
    raise: (v, now, timers) =>
      v.factory.halted
        ? []
        : v.tickets
            .filter((t) => BUSY.has(t.phase) && !onlyOutside(t) && stoodStill(t, v, now, timers.stuck_s * 1000))
            .filter((t) => !queuedJobs(t, v).some((j) =>
              paused(j, t, v) || v.runners.some((r) => v.holders.includes(r.id) && r.paused_since === null && mayTake(r, j, t))))
            .map((t) => ({ subject: T(t.id), detail: { ticket: t.id, phase: t.phase } })),
    ended: (f, v) => {
      const t = ticketOf(f, v)!;
      return lastMove(t, v).seq > f.raised_seq || queuedJobs(t, v).some((j) => paused(j, t, v));
    },
  },
  // Raised on demand by RunnerApi when a runner's config_hash differs from the server's
  // or from a queued job's. Acknowledging stops alerts without resolving it (otherwise
  // the runner's next poll would raise a fresh fault): a runner mismatch resolves when
  // that runner reconnects with the matching hash or is disabled, and a job mismatch
  // when the job is no longer queued.
  "config-mismatch": {
    raise: () => [],
    ended: (f, v) =>
      (f.subject.startsWith("J") && !v.jobs.some((j) => `J${j.id}` === f.subject && j.state === "queued")) ||
      (f.subject.startsWith("R") && !v.runners.some((r) => `R${r.id}` === f.subject && r.enabled)),
  },
  // Raised on demand by Factory.scheduledExport when an export fails, and resolved
  // on the next successful export. Acknowledging stops alerts without resolving it.
  "export-failed": {
    raise: () => [],
    ended: () => false,
  },
  // Raised by `step` with the report that carries `leak: true` (core/step.ts JobReported),
  // in the same transaction: the runner found the model token in what the job produced.
  // A suspected leak of the year-long login: it stays open until the owner acknowledges it.
  "token-leak": {
    raise: () => [],
    ended: "ack",
  },
  // Spec Lease `Trip`: the runner is paused (core/step.ts isRunnerPaused) until the owner acknowledges.
  // `since` the latest park: acknowledged, it is not raised again for the same tickets, but one more park is a new start.
  "builds-failing": {
    raise: (v) => tripCandidates(v.failedParks ?? []),
    ended: "ack",
  },
  // Each sweep reads the calls since the one before, so a measurement is seen once: one fault while it is open.
  // The acknowledgement starts a new window, read by the sweep after the one that resolves the fault (do.ts
  // tables), so a slow call after it raises a new fault, and the old one's issue is closed first.
  "slow-query": {
    raise: (v) => {
      const d = slowCall(v.calls);
      return d === null ? [] : factory(d);
    },
    ended: "ack",
  },
  // Raised by `step` with the event that caused it (#406): the breaker shut the doctor's door, which only the
  // owner opens again; or a merged fix closed a ticket in its owner's place, which he should know of.
  // Raised by the sweep: a step that is due is held, once for each cause of the hold, so that what it tells the owner
  // to do is never what he has done. Its ticket's own alert may be long acknowledged.
  doctor: {
    raise: (v) => {
      const cause = holding(v);
      return cause === null ? [] : (v.held ?? []).map((x) => ({
        subject: `P${x.id}`,
        detail: { reason: "held", cause, proposal: x.id, ticket: x.parent, ...(x.ticket === null ? {} : { fix: x.ticket }) },
      }));
    },
    ended: (f, v) => {
      if (f.detail.reason === "held") return f.detail.cause !== holding(v) || !(v.held ?? []).some((x) => `P${x.id}` === f.subject);
      return f.detail.reason === "breaker" ? v.factory.door !== "breaker" : f.acked_seq !== null;
    },
  },
  // A ticket waits for one that stands still, or waits too long. Nothing raises it yet, so it ends at once.
  after: {
    raise: () => [],
    ended: () => true,
  },
};

// What the owner should do about a fault, for the alert and the page (`action` on `GET /faults`),
// from its ids alone; null where its class and subject say enough.
export function faultAction(f: Pick<FaultRow, "class" | "detail"> & { readonly id?: FaultId }): string | null {
  if (f.class === "wait-owner" && f.detail.reason === "diff-unverified") {
    return "GitHub's compare has not said what this PR changes (it lags, or lists 300 files or more), so no approval can match it. " +
      "It is read again every minute and goes on by itself once GitHub catches up, or after a push. " +
      "If it never does, merge it by hand on GitHub or stop the ticket.";
  }
  if (f.class === "config-mismatch" && f.detail.reason === "protocol-mismatch") {
    const id = Number.isSafeInteger(f.detail.runner) ? `R${f.detail.runner}` : "?";
    const rp = f.detail.runner_protocol ?? "unknown";
    const sp = f.detail.server_protocol ?? "?";
    const sc = typeof f.detail.server_commit === "string" ? ` (server commit ${f.detail.server_commit.slice(0, 10)})` : "";
    return `Runner ${id} sent protocol ${rp}, but the server requires protocol ${sp}${sc}. Reinstall the runner from the deployed commit (scripts/runner-service/install.sh).`;
  }
  if (f.class === "export-failed" && typeof f.detail.error === "string" && Object.hasOwn(EXPORT_REFUSALS, f.detail.error)) {
    return EXPORT_REFUSALS[f.detail.error as keyof typeof EXPORT_REFUSALS];
  }
  if (f.class === "builds-failing") return buildsFailingAction(f);
  const t = (k: string) => (Number.isSafeInteger(f.detail[k]) ? `T${f.detail[k]}` : "T?");
  if (f.class === "parked" && f.detail.doctor !== undefined) {
    const why = { vetoed: "was refused by a checker", "timed-out": "did not get its two passes within 2 hours", "door-shut": "was dropped because the doctor's door shut" };
    return `The doctor's fix for ${t("ticket")} ${why[f.detail.doctor as keyof typeof why]}: ` +
      "nothing more is tried for this park. Read it with `scripts/factory get proposals`.";
  }
  if (f.class === "parked" && f.detail.parent !== undefined) {
    return `${t("ticket")} is the doctor's fix for ${t("parent")}: no other fix is tried for ${t("parent")} until ${t("ticket")} merges or is archived.`;
  }
  if (f.class === "doctor" && f.detail.reason === "held") {
    const why = { "door-shut": "the doctor's door is shut (`scripts/factory door open`)", halted: "the factory is halted (`scripts/factory resume`)", "main-red": "main is red", "builds-failing": "a `builds-failing` alert is open" };
    return `${f.detail.fix === undefined ? `The doctor's fix for ${t("ticket")} has its two passes` : `The doctor's fix ${t("fix")} for ${t("ticket")} has merged`}, ` +
      `and nothing goes on for ${t("ticket")} because ${why[f.detail.cause as keyof typeof why]}. It goes on by itself once that ends.`;
  }
  if (f.class === "doctor" && f.detail.reason === "breaker") {
    return `The doctor's last two fixes parked, the second ${t("ticket")}, for ${t("parent")}: its door is shut, and nothing is proposed, approved or retried. ` +
      "Read them with `scripts/factory get proposals`; then open it with `scripts/factory door open`.";
  }
  if (f.class === "doctor") {
    return `The doctor's fix ${t("fix")} merged, and closed ${t("ticket")} in its place. That it merged does not show that it does all ${t("ticket")} asked: ` +
      `compare them, and create a ticket for what is missing. \`scripts/factory ack ${f.id !== undefined ? f.id : "<fault>"}\` stops the reminders.`;
  }
  if (f.class === "no-review") {
    const seat = typeof f.detail.seat === "string" ? f.detail.seat : "?";
    const n = Number.isSafeInteger(f.detail.waiting) ? f.detail.waiting as number : 0;
    return `The reviewer outside for the seat ${seat} has not answered for 20 minutes. When this alarm was raised, ${n === 1 ? "1 review" : `${n} reviews`} waited, ` +
      `the oldest job J${Number.isSafeInteger(f.detail.job) ? f.detail.job : "?"} for ${t("ticket")}. Nothing parks and nothing else is tried: the tickets wait. ` +
      `Wait, for this ends by itself once the reviewer answers; ask the reviewer; or stop requiring the seat ${seat}, which lets the waiting tickets go on at once.`;
  }
  if (f.class === "no-runner" && f.detail.builder !== undefined) {
    const r = Number.isSafeInteger(f.detail.builder) ? `R${f.detail.builder}` : "R?";
    return `Runner ${r} built the change that job J${Number.isSafeInteger(f.detail.job) ? f.detail.job : "?"} reviews, or was reviewing it when somebody pushed, and a runner never reviews what may be its own: ` +
      `it is the only reviewer seen, so the review waits. Start another runner that holds \`review\`.`;
  }
  if (f.class === "slow-query") {
    const cost = typeof f.detail.ms === "number" ? `took ${f.detail.ms} ms` : `read ${Number.isSafeInteger(f.detail.rows_read) ? f.detail.rows_read : "?"} rows`;
    const fid = f.id !== undefined ? String(f.id) : "<fault>";
    return `A database call ${cost}: ${typeof f.detail.statement === "string" ? f.detail.statement : "?"}. ` +
      "The factory does one thing at a time, so every ticket waited for it; a call slows as the history grows. " +
      `Find what it reads too much of (an index, or a bound). \`scripts/factory ack ${fid}\` stops the reminders.`;
  }
  if (f.class !== "token-leak") return null;
  const id = (k: string) => (Number.isSafeInteger(f.detail[k]) ? String(f.detail[k]) : "?");
  const fid = f.id !== undefined ? String(f.id) : "<fault>";
  return `Runner R${id("runner")} found the model token in what job J${id("job")} produced for ticket T${id("ticket")}. ` +
    `Nothing was pushed or sent. Ticket T${id("ticket")} is parked (token-leak) and runner R${id("runner")} is paused from new leases until acknowledged ` +
    `(if it is the only runner, other tickets' jobs wait in the queue until then). ` +
    `Recover: rotate the token on runner R${id("runner")}, then run \`scripts/factory ack ${fid}\`.`;
}

// The builds-failing candidate for the latest parks, newest first: on the runner of the latest one's last failed attempt.
function tripCandidates(parks: readonly FailedPark[]): Candidate[] {
  const last = parks[0];
  if (parks.length < BUILDS_FAILING_TICKETS || last === undefined || last.runner === null) return [];
  // Each ticket with its last failed attempt and that attempt's reason line (#251).
  const tickets = [...parks].reverse().map((p) => ({
    ticket: p.ticket, job: p.job, review: p.review, attempts: attemptsToJson(p.attempt === null ? [] : [p.attempt]),
  }));
  return [{ subject: `R${last.runner}`, detail: { runner: last.runner, tickets }, since: last.seq }];
}

// The tickets of a builds-failing fault's detail, as written by its condition above.
export function tripTickets(detail: { readonly [key: string]: Json }): TicketId[] {
  const ts = Array.isArray(detail.tickets) ? detail.tickets : [];
  return ts.flatMap((t) => (t !== null && typeof t === "object" && !Array.isArray(t) && Number.isSafeInteger(t.ticket) ? [t.ticket as TicketId] : []));
}

// What to read for each ticket: `diagnose` for a failed build; a failed review's job, since `diagnose` reads builds only.
function tripReads(detail: { readonly [key: string]: Json }): string[] {
  const ts = Array.isArray(detail.tickets) ? detail.tickets : [];
  return ts.flatMap((t) => {
    if (t === null || typeof t !== "object" || Array.isArray(t) || !Number.isSafeInteger(t.ticket)) return [];
    return [t.review === true && Number.isSafeInteger(t.job) ? `\`scripts/factory get jobs/${t.job}\`` : `\`scripts/factory diagnose ${t.ticket}\``];
  });
}

function buildsFailingAction(f: Pick<FaultRow, "detail"> & { readonly id?: FaultId }): string {
  const r = Number.isSafeInteger(f.detail.runner) ? `R${f.detail.runner}` : "R?";
  const ts = tripTickets(f.detail);
  const fid = f.id !== undefined ? String(f.id) : "<fault>";
  return `Tickets ${ts.map((t) => `T${t}`).join(" and ")} ran out of attempts on failed jobs in a row, with no successful build between them: ` +
    `the runner or its build machine is likely broken, not the tickets. Runner ${r} takes no work until acknowledged ` +
    `(if it is the only runner, every ticket's jobs wait in the queue until then). ` +
    `Diagnose: ${tripReads(f.detail).join(", ")}. Fix the runner, then run \`scripts/factory ack ${fid}\` to resume.`;
}

export type FaultEvent =
  | { readonly kind: "FaultRaised"; readonly payload: EventPayloads["FaultRaised"] }
  | { readonly kind: "FaultResolved"; readonly payload: EventPayloads["FaultResolved"] };

// The faults to resolve, then the faults to raise. One fault is open per class and
// subject; one that the owner acknowledged is not raised again for the same start.
export function faultEvents(v: Tables, now: Ts, timers: Config["timers"]): FaultEvent[] {
  const out: FaultEvent[] = [];
  for (const f of v.faults) {
    if (f.resolved_seq !== null) continue;
    const ended = CONDITIONS[f.class].ended;
    if (ended === "ack" ? f.acked_seq !== null : ended(f, v, now, timers)) out.push({ kind: "FaultResolved", payload: { fault: f.id } });
  }
  const raised = new Set<string>();
  for (const [cls, c] of Object.entries(CONDITIONS) as [FaultClass, Condition][]) {
    for (const k of c.raise(v, now, timers)) {
      if (!fresh(cls, k, v.faults) || raised.has(`${cls} ${k.subject}`)) continue;
      raised.add(`${cls} ${k.subject}`);
      out.push({ kind: "FaultRaised", payload: { class: cls, subject: k.subject, detail: k.detail } });
    }
  }
  return out;
}

// None open for its class and subject, and none raised since its start (one acknowledged is not raised again).
function fresh(cls: FaultClass, k: Candidate, faults: readonly FaultRow[]): boolean {
  const same = faults.filter((f) => f.class === cls && f.subject === k.subject);
  return !same.some((f) => f.resolved_seq === null) && !same.some((f) => k.since !== undefined && f.raised_seq > k.since);
}

// The tripwire alone, run as each event from outside is applied (server/do.ts submit), so that the
// pause holds before the next lease is granted, not only from the next alarm's sweep. `faults`: the
// candidate runner's builds-failing faults, open or raised since the latest park.
export function tripEvents(parks: readonly FailedPark[], faults: readonly FaultRow[]): FaultEvent[] {
  return tripCandidates(parks).filter((k) => fresh("builds-failing", k, faults))
    .map((k) => ({ kind: "FaultRaised", payload: { class: "builds-failing", subject: k.subject, detail: k.detail } }));
}

// The alert schedule: at the raise, then at each offset of `repeat_s` from it,
// then every last offset (900 and 3600: at 0, 15, 60, 120 ... minutes). The first
// alert is the Notify effect of the raise; this says when the next one is due, or
// null once the fault is acknowledged or resolved. A fault whose first alert has not
// gone out yet is due at the first offset all the same.
export function alertDue(f: FaultRow, raisedAt: Ts, repeat_s: readonly number[]): Ts | null {
  if (f.acked_seq !== null || f.resolved_seq !== null) return null;
  return nextRepeatAt(raisedAt, f.notified_at ?? raisedAt, repeat_s);
}
