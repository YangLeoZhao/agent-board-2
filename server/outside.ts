// An outside reviewer's list (T197): the review jobs that wait for its answer. The rule has no choice in it: every
// review job made in the last 24 hours that nobody need answer still (core/outside.ts `gone`), and that this key has
// not answered, oldest first, each with the head it was listed with and never another. A halted factory lists the same.
import { DAY_MS } from "../core/door.ts";
import { gone, type Gone } from "../core/outside.ts";
import type { JobId, JobRow, OutsideFinding, OutsideReview, RunnerId, Sha, TicketId, TicketRow, Ts } from "../core/types.ts";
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

// The review jobs made in the last 24 hours, oldest first.
export function recentReviews(db: Sql, now: Ts): Recent[] {
  const rows = db.exec(`SELECT j.id, j.ticket_id, e.ts FROM jobs j JOIN events e ON e.seq = j.created_seq WHERE j.kind = 'review'
    ORDER BY j.created_seq DESC LIMIT ${RECENT_REVIEWS}`).filter((r) => now - (r.ts as Ts) < DAY_MS);
  if (rows.length === 0) return [];
  const ids = (key: string) => [JSON.stringify([...new Set(rows.map((r) => r[key] as number))])];
  const jobs = byId<JobRow>(db, "jobs", "id IN (SELECT value FROM json_each(?))", ids("id"));
  const tickets = byId<TicketRow>(db, "tickets", "id IN (SELECT value FROM json_each(?))", ids("ticket_id"));
  return rows.reverse().map((r) => {
    const job = jobs[r.id as number]!;
    const ticket = tickets[r.ticket_id as number]!;
    return { job, ticket, head: job.listed_head, since: r.ts as Ts, gone: gone(job, ticket) };
  });
}

// What waits for this runner's answer: how many, and the oldest LISTED_MAX. The words are those the change is
// reviewed against, the job's own; no answer to it, this runner's or another's, is given.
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
export interface DayReview {
  job: JobId;
  ticket: TicketId;
  title: string; // the job's own
  pr: number | null;
  since: Ts; // when the job was made, and listed
  gone: Gone | null;
  answers: DayAnswer[]; // about the head the review is of
}

// For the owner's page (GET /day): the newest DAY_REVIEWS review jobs of the last 24 hours, newest first, each with
// the outside reviewers' answers to it and their times. No ticket body is in it.
export function dayReviews(db: Sql, now: Ts): DayReview[] {
  const finding = ({ path, line, text }: OutsideFinding): OutsideFinding => ({ path, line, text });
  return recentReviews(db, now).reverse().slice(0, DAY_REVIEWS).map(({ job, head, since, gone }) => ({
    job: job.id,
    ticket: job.ticket_id,
    title: job.inputs.ticket.title,
    pr: job.inputs.pr_number,
    since,
    gone,
    answers: job.outside.filter((a) => a.head === head).map(({ runner, verdict, findings, at, late, moved }) => (
      { runner, verdict, findings: findings.map(finding), at, late, moved }
    )),
  }));
}
