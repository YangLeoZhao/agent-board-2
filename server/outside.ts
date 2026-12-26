// An outside reviewer's list (T197): the review jobs that wait for its answer. The rule has no choice in it: for a
// `check` key, every review job of the seat `claude` made in the last 24 hours that nobody need answer still
// (core/outside.ts `gone`), and that this key has not answered; for the key of a seat (`review:<seat>`, T208), every
// queued job of its seat whose diff is current, however old. Oldest first, each with the head it was listed with and
// never another. A halted factory lists the same.
import { DAY_MS } from "../core/door.ts";
import { gone, type Gone } from "../core/outside.ts";
import { SEATS } from "../core/ticket.ts";
import type { JobId, JobRow, OutsideFinding, OutsideReview, RunnerId, Seat, Sha, TicketId, TicketRow, Ts } from "../core/types.ts";
import { stamp } from "./fresh.ts";
import type { Sql } from "./sql.ts";
import { byId } from "./store.ts";

export const RECENT_REVIEWS = 200; // the newest review jobs read: far more than a day makes
export const LISTED_MAX = 20; // reviews in one answer, the oldest
export const DAY_REVIEWS = 50; // reviews in GET /day, the newest

// ISO 8601 in UTC, to the millisecond.
export const iso = (ts: Ts): string => stamp(ts).replace(/-(\d\d)-(\d\d)Z$/, `:$1:$2.${String(ts % 1000).padStart(3, "0")}Z`);

export interface Recent {
  job: JobRow;
  ticket: TicketRow;
  head: Sha | null; // the job's `listed_head`
  since: Ts; // when the event that made the job came
  gone: Gone | null;
}

// The review jobs of the seat `claude` made in the last 24 hours, oldest first: one for each change.
export function recentReviews(db: Sql, now: Ts): Recent[] {
  const rows = db.exec(`SELECT j.id, j.ticket_id, e.ts FROM jobs j JOIN events e ON e.seq = j.created_seq WHERE j.kind = 'review'
    AND j.seat = 'claude' ORDER BY j.created_seq DESC LIMIT ${RECENT_REVIEWS}`).filter((r) => now - (r.ts as Ts) < DAY_MS);
  return recents(db, rows.reverse());
}

// The queued review jobs of this seat whose diff is current (the seat is in the ticket's `rev_fresh`), oldest first:
// those its key may answer, read from the live jobs (index `live_job`). None waits on a clock.
export function seatReviews(db: Sql, seat: Seat): Recent[] {
  const rows = db.exec(`SELECT j.id, j.ticket_id, e.ts FROM jobs j JOIN events e ON e.seq = j.created_seq
    WHERE j.state IN ('queued', 'leased') AND COALESCE(j.seat, 'build') = ? ORDER BY j.created_seq`, [seat]);
  return recents(db, rows).filter(({ job, ticket, head }) =>
    job.kind === "review" && job.state === "queued" && head !== null && ticket.rev_fresh.includes(seat)).map((r) => ({ ...r, gone: null }));
}

function recents(db: Sql, rows: readonly Record<string, unknown>[]): Recent[] {
  if (rows.length === 0) return [];
  const ids = (key: string) => [JSON.stringify([...new Set(rows.map((r) => r[key] as number))])];
  const jobs = byId<JobRow>(db, "jobs", "id IN (SELECT value FROM json_each(?))", ids("id"));
  const tickets = byId<TicketRow>(db, "tickets", "id IN (SELECT value FROM json_each(?))", ids("ticket_id"));
  return rows.map((r) => {
    const job = jobs[r.id as number]!;
    const ticket = tickets[r.ticket_id as number]!;
    return { job, ticket, head: job.listed_head, since: r.ts as Ts, gone: gone(job, ticket) };
  });
}

// What waits for this runner's answer: how many, and the oldest LISTED_MAX. The words are those the change is
// reviewed against, the job's own; no answer to it, this runner's or another's, or another seat's, is given.
export function reviewsFor(recent: readonly Recent[], runner: RunnerId) {
  const open = recent.filter((r) => r.head !== null && r.gone === null && !r.job.outside.some((a) => a.runner === runner));
  return {
    waiting: open.length,
    reviews: open.slice(0, LISTED_MAX).map(({ job, ticket, head, since }) => ({
      job: job.id,
      ticket: { id: ticket.id, title: job.inputs.ticket.title, body: job.inputs.ticket.body },
      pr: job.inputs.pr_number,
      head,
      since: iso(since),
      merged: ticket.merge_sha !== null, // an answer now is late
    })),
  };
}

export type DayAnswer = Pick<OutsideReview, "runner" | "verdict" | "findings" | "at" | "late" | "moved">;
export interface DayReviewSeat {
  seat: Seat;
  state: "waiting" | "running" | "approve" | "changes" | "called-off" | "failed";
  since: Ts;
  at: Ts | null;
  runner: RunnerId | null; // whose verdict it is
}

export interface DayReview {
  job: JobId;
  ticket: TicketId;
  title: string; // the job's own
  pr: number | null;
  since: Ts; // when the job was made, and listed
  gone: Gone | null;
  answers: DayAnswer[]; // about the head the review is of
  seats: DayReviewSeat[];
}

function reviewState(job: JobRow): DayReviewSeat["state"] {
  if (job.state === "queued") return "waiting";
  if (job.state === "leased") return "running";
  if (job.outcome === "approve" || job.outcome === "changes") return job.outcome;
  return job.park_reason === "cancelled" ? "called-off" : "failed";
}

// For the owner's page (GET /day): one entry per ticket and event that made review jobs.
export function dayReviews(db: Sql, now: Ts): DayReview[] {
  const rows = db.exec(`SELECT j.id, j.ticket_id, e.ts, s.ts AS settled_at,
    CASE WHEN j.outcome IN ('approve', 'changes') THEN json_extract(s.payload, '$.runner') END AS runner
    FROM jobs j JOIN events e ON e.seq = j.created_seq
    LEFT JOIN events s ON s.seq = j.settled_seq WHERE j.kind = 'review'
    ORDER BY j.created_seq DESC LIMIT ${RECENT_REVIEWS}`).filter((r) => now - (r.ts as Ts) < DAY_MS);
  const groups = new Map<string, (Recent & { at: Ts | null; runner: RunnerId | null })[]>();
  for (const [i, recent] of recents(db, rows).entries()) {
    const key = `${recent.job.ticket_id}:${recent.job.created_seq}`;
    const group = groups.get(key) ?? [];
    group.push({ ...recent, at: rows[i]!.settled_at as Ts | null, runner: rows[i]!.runner as RunnerId | null });
    groups.set(key, group);
  }
  const finding = ({ path, line, text }: OutsideFinding): OutsideFinding => ({ path, line, text });
  return [...groups.values()].slice(0, DAY_REVIEWS).map((group) => {
    const { job, head, since, gone } = group.find((r) => r.job.seat === "claude") ?? group[0]!;
    return {
      job: job.id,
      ticket: job.ticket_id,
      title: job.inputs.ticket.title,
      pr: job.inputs.pr_number,
      since,
      gone,
      answers: job.outside.filter((a) => a.head === head).map(({ runner, verdict, findings, at, late, moved }) => (
        { runner, verdict, findings: findings.map(finding), at, late, moved }
      )),
      seats: SEATS.flatMap((seat) => {
        const r = group.find((r) => r.job.seat === seat);
        return r === undefined ? [] : [{ seat, state: reviewState(r.job), since: r.since, at: r.at, runner: r.runner }];
      }),
    };
  });
}
