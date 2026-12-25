// An outside reviewer's answer to a review (T196): whether anybody need answer it still, and what a well-formed
// answer is. Its answers are recorded and timed (step.ts `OutsideReviewed`), and hold up nothing: no spec action
// reads them.
import { bodyOk, titleOk } from "./door.ts";
import { VERDICTS, type JobRow, type OutsideFinding, type TicketRow, type Verdict } from "./types.ts";

export const FINDINGS_MAX = 20;
export const FINDING_MAX = 1_000; // characters of a finding's text

export type Gone = "moved" | "stopped";

// Why nobody need answer the review any more, or null. A review job is listed with one head, the pull request's
// when the job was made: it is moved once the ticket's head is another. A merge alone takes nothing off the list.
export function gone(
  job: Pick<JobRow, "state" | "listed_head">,
  ticket: Pick<TicketRow, "head_sha" | "phase" | "archived">,
): Gone | null {
  if (job.listed_head === null || job.listed_head !== ticket.head_sha) return "moved";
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
