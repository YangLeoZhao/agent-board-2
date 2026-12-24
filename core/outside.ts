// An outside reviewer's answer to a review (T196): which head a review job is of, whether anybody need answer it
// still, and what a well-formed answer is. Its answers are recorded and timed (step.ts `OutsideReviewed`), and
// hold up nothing: no spec action reads them.
import { bodyOk, titleOk } from "./door.ts";
import { VERDICTS, type JobRow, type OutsideFinding, type Sha, type TicketRow, type Verdict } from "./types.ts";

export const FINDINGS_MAX = 20;
export const FINDING_MAX = 1_000; // characters of a finding's text

// The head a review job is of. Its row names none until it is leased; until then its lease will name the ticket's.
export const reviewHead = (job: Pick<JobRow, "head_at_lease">, ticket: Pick<TicketRow, "head_sha">): Sha | null =>
  job.head_at_lease ?? ticket.head_sha;

export type Gone = "moved" | "stopped";

// Why nobody need answer the review any more, or null. A push before the lease clears `job_fresh` (OtherPush):
// the job is still the ticket's, and its lease would name the new head. A merge alone takes nothing off the list.
export function gone(
  job: Pick<JobRow, "id" | "state" | "head_at_lease">,
  ticket: Pick<TicketRow, "head_sha" | "job_id" | "job_fresh" | "phase" | "archived">,
): Gone | null {
  if (reviewHead(job, ticket) !== ticket.head_sha || (ticket.job_id === job.id && !ticket.job_fresh)) return "moved";
  if (ticket.phase === "merged") return null;
  if (job.state === "parked" || ticket.archived || ticket.phase === "hold" || ticket.phase === "parked" || ticket.phase === "idle") return "stopped";
  return null;
}

const KEYS = ["line", "path", "text"];

function findingOk(f: unknown): f is OutsideFinding {
  if (typeof f !== "object" || f === null || Array.isArray(f)) return false;
  const keys = Object.keys(f).sort();
  if (keys.length !== KEYS.length || keys.some((k, i) => k !== KEYS[i])) return false;
  const { path, line, text } = f as Record<string, unknown>;
  return (path === null || titleOk(path)) &&
    (line === null || (Number.isInteger(line) && (line as number) > 0 && path !== null)) &&
    bodyOk(text) && text.length <= FINDING_MAX;
}

// A verdict, and at most FINDINGS_MAX well-formed findings: at least one when it asks for changes.
export function reviewOk(verdict: unknown, findings: unknown): findings is OutsideFinding[] {
  return VERDICTS.includes(verdict as Verdict) && Array.isArray(findings) && findings.length <= FINDINGS_MAX &&
    (verdict !== "changes" || findings.length > 0) && findings.every(findingOk);
}
