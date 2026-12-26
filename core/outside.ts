// An outside reviewer's answer to a review (T196): whether anybody need answer it still, and what a well-formed
// answer is. Its answers are recorded and timed (step.ts `OutsideReviewed`), and hold up nothing: no spec action
// reads them.
import { bodyOk, titleOk } from "./door.ts";
import { VERDICTS, type Finding, type JobRow, type OutsideFinding, type TicketRow, type Verdict } from "./types.ts";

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

// Characters no reader sees, refused in a seat's finding (SeatReported): its text may reach a build and is posted on
// the pull request. Written out: \p{...} classes change with the engine's Unicode version, and a replay must answer the same.
const HIDDEN =
  /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}\ud800-\udfff]/u; // the last: unpaired surrogates

// A seat's answer: a `check` key's, each finding on a path, and none with a hidden character.
export function seatReviewOk(verdict: unknown, findings: unknown): findings is Finding[] {
  return reviewOk(verdict, findings) && findings.every((f) => f.path !== null && !HIDDEN.test(f.path) && !HIDDEN.test(f.text));
}
