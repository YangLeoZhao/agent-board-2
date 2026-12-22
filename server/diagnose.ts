// Stage B of #247 (#251): extract failed build attempts for a parked ticket (for
// the `parked` fault alert) and diagnose whether a failure belongs to the ticket
// or should be fixed outside the factory (`GET /tickets/:id/diagnose`).
import { LEAK_NOTE, type BuildResult, type Json, type TicketId, type TicketRow, type Ts } from "../core/types.ts";
import type { Sql } from "./sql.ts";
import { row } from "./store.ts";

export const REASON_MAX = 240;
export const TAIL_MAX = 400;
export const MAX_ATTEMPTS = 10;
export const ALERT_ATTEMPTS_MAX = 2500;
export const REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface FailedAttempt {
  readonly job: number;
  readonly failed_step: string;
  readonly reason: string | null;
  readonly duration: string | null;
  readonly turns: number | null;
  readonly tail: string | null;
}

export type Diagnosis =
  | {
      readonly ticket: TicketId;
      readonly title: string;
      readonly phase: string;
      readonly park_reason: string | null;
      readonly outcome: "not-parked" | "not-build-budget";
      readonly message: string;
    }
  | {
      readonly ticket: TicketId;
      readonly title: string;
      readonly phase: "parked";
      readonly park_reason: "budget-env" | "budget-work";
      readonly outcome: "ticket" | "outside";
      readonly attempts: readonly FailedAttempt[];
      readonly outside_reason: string | null;
      readonly text: string;
    };

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  /(x-access-token:)[^\s@]+/gi,
];

function scrubText(s: string): string {
  let out = s;
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat, (...args) => {
      const prefix = typeof args[1] === "string" ? args[1] : "";
      return `${prefix}[redacted]`;
    });
  }
  return out;
}

function safeSlice(s: string, max: number): string {
  if (s.length <= max) return s;
  const end = s.charCodeAt(max - 1) >= 0xd800 && s.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max;
  return s.slice(0, end);
}

function cleanOneLine(s: string, max: number): string {
  const cleaned = scrubText(s).replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "").trim();
  return safeSlice(cleaned, max);
}

function cleanTail(s: string, max: number): string | null {
  const normalized = scrubText(s).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim();
  if (normalized === "" || normalized === "(empty)") return null;
  return safeSlice(normalized, max);
}

// Parse the structured fields the runner writes into `result.note` since #244 and #245:
//   - session failed: <reasons>; duration <N.N>s; turns <M|unknown>
//     [optional model message]
//     last stdout:\n<tail>
//   - <step>: <classified cause>
export function parseNote(
  note: string | null,
  usageTurns: number | null,
): { readonly reason: string | null; readonly duration: string | null; readonly turns: number | null; readonly tail: string | null } {
  if (note === null || note.trim() === "") {
    return { reason: null, duration: null, turns: usageTurns, tail: null };
  }
  const normalized = note.replace(/\r\n?/g, "\n");
  const firstLineRaw = normalized.split("\n")[0] ?? "";
  const reason = firstLineRaw.trim() === "" ? null : cleanOneLine(firstLineRaw, REASON_MAX);

  let duration: string | null = null;
  let turns: number | null = usageTurns;
  const sessionMatch = /^session failed: .+; duration (\d+(?:\.\d+)?s); turns (\d+|unknown)\b/.exec(firstLineRaw.trim());
  if (sessionMatch !== null) {
    duration = sessionMatch[1]!;
    if (sessionMatch[2] !== "unknown") {
      const n = Number(sessionMatch[2]);
      if (Number.isSafeInteger(n) && n >= 0) turns = n;
    }
  }

  let tail: string | null = null;
  const tailMarker = "\nlast stdout:\n";
  const redactedMarker = "\nlast stdout: [redacted]";
  const tailIdx = normalized.lastIndexOf(tailMarker);
  const redactedIdx = normalized.lastIndexOf(redactedMarker);
  if (redactedIdx !== -1 && redactedIdx > tailIdx) {
    tail = "[redacted]";
  } else if (tailIdx !== -1) {
    tail = cleanTail(normalized.slice(tailIdx + tailMarker.length), TAIL_MAX);
  }

  return { reason, duration, turns, tail };
}

// Strip per-run duration/turns from a reason so two tickets hitting the same
// failure match across tickets even when their run times or turn counts differ.
export function normalizeReason(reason: string | null): string {
  if (reason === null) return "";
  return reason
    .replace(/; duration \d+(?:\.\d+)?s; turns (?:\d+|unknown)\b.*$/, "")
    .trim();
}

// Runner-side steps outside the model's session: preparing the sandbox (`clone`),
// pushing (`push`, `workflow`), model account errors (`account`), lease expiry (`expired`),
// or host/sandbox copy-out/tar/ssh failures reported under `failed_step: "model"`.
const RUNNER_MODEL_REASON_PATTERNS: readonly RegExp[] = [
  /^model:\s*copyOut:/,
  /^model:\s*tar:/,
  /^model:\s*listDirs:/,
  /^model:\s*ssh to the sandbox/,
  /^model:\s*limactl /,
  /^model:\s*sandbox destroyed$/,
  /^model:\s*a root command in the sandbox/,
  /^model:\s*ending the agent's session/,
  /^model:\s*the agent's processes outlived/,
  /^model:\s*[A-Za-z0-9._-]+: output exceeds \d+ bytes$/,
  /^model:\s*git /,
];

export function isRunnerSideAttempt(a: Pick<FailedAttempt, "failed_step" | "reason">): boolean {
  if (a.failed_step === "clone" || a.failed_step === "push" || a.failed_step === "workflow" || a.failed_step === "account" || a.failed_step === "expired") {
    return true;
  }
  if (a.failed_step === "model" && a.reason !== null) {
    return RUNNER_MODEL_REASON_PATTERNS.some((p) => p.test(a.reason!));
  }
  return false;
}

const BUILD_PARK_ACTIONS = new Set(["BuildFail", "BuildEnvFail", "BuildNoChange"]);

function parkedInBuild(db: Sql, phaseSeq: number): boolean {
  const r = db.exec("SELECT actions FROM events WHERE seq = ?", [phaseSeq])[0];
  if (r === undefined || typeof r.actions !== "string") return false;
  const actions = JSON.parse(r.actions) as unknown;
  return Array.isArray(actions) && actions.some((a) => typeof a === "string" && BUILD_PARK_ACTIONS.has(a));
}

export function parkedBuildAttempts(db: Sql, ticket: TicketId): FailedAttempt[] {
  const t = row<TicketRow>(db, "tickets", ticket);
  if (t === undefined || t.phase !== "parked") return [];
  if (t.park_reason !== "budget-env" && t.park_reason !== "budget-work") return [];
  if (!parkedInBuild(db, t.phase_seq)) return [];
  return failedBuildAttempts(db, ticket);
}

// Read all failed build attempts of a ticket's current approval from SQLite.
export function failedBuildAttempts(db: Sql, ticket: TicketId): FailedAttempt[] {
  const approved = db.exec(
    "SELECT seq FROM events WHERE ticket_id = ? AND kind = 'Approved' AND rejected IS NULL ORDER BY seq DESC LIMIT 1",
    [ticket],
  )[0];
  const since = typeof approved?.seq === "number" ? approved.seq : 0;

  const rows = db.exec(
    `SELECT e.kind, e.payload, j.kind AS job_kind
     FROM events AS e
     LEFT JOIN jobs AS j ON j.id = COALESCE(e.job_id, json_extract(e.payload, '$.job'))
     WHERE e.ticket_id = ? AND e.seq > ? AND e.rejected IS NULL
       AND e.kind IN ('JobReported', 'LeaseExpired')
     ORDER BY e.seq ASC`,
    [ticket, since],
  );

  const out: FailedAttempt[] = [];
  for (const r of rows) {
    if (r.job_kind !== "build") continue;
    const payload = JSON.parse(r.payload as string) as Record<string, unknown>;
    const job = typeof payload.job === "number" ? payload.job : null;
    if (job === null) continue;
    if (r.kind === "LeaseExpired") {
      out.push({ job, failed_step: "expired", reason: "lease expired", duration: null, turns: null, tail: null });
      continue;
    }
    const result = payload.result as BuildResult | undefined;
    if (result === undefined) continue;
    const isNoChange = result.failed_step === null && result.pushed === null;
    if (result.failed_step === null && !isNoChange) continue;
    const note = result.leak ? LEAK_NOTE : result.note;
    const usageTurns = typeof result.usage?.turns === "number" ? result.usage.turns : null;
    const parsed = parseNote(note, usageTurns);
    out.push({
      job,
      failed_step: result.failed_step ?? "no-change",
      reason: parsed.reason ?? (isNoChange ? "build made no changes" : null),
      duration: parsed.duration,
      turns: parsed.turns,
      tail: result.leak ? null : parsed.tail,
    });
  }
  return out.slice(-MAX_ATTEMPTS);
}

export function attemptsToJson(attempts: readonly FailedAttempt[]): Json {
  return attempts.map((a) => ({
    job: a.job,
    failed_step: a.failed_step,
    reason: a.reason,
    duration: a.duration,
    turns: a.turns,
    tail: a.tail,
  }));
}

export function attemptsFromJson(raw: unknown): FailedAttempt[] {
  if (!Array.isArray(raw)) return [];
  const out: FailedAttempt[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.job !== "number" || typeof o.failed_step !== "string") continue;
    out.push({
      job: o.job,
      failed_step: o.failed_step,
      reason: typeof o.reason === "string" ? cleanOneLine(o.reason, REASON_MAX) : null,
      duration: typeof o.duration === "string" ? cleanOneLine(o.duration, 32) : null,
      turns: typeof o.turns === "number" && Number.isSafeInteger(o.turns) && o.turns >= 0 ? o.turns : null,
      tail: typeof o.tail === "string" ? cleanTail(o.tail, TAIL_MAX) : null,
    });
  }
  return out.slice(-MAX_ATTEMPTS);
}

// Inline code span whose backtick fence is longer than any backtick run in `s`,
// keeping @mentions, #refs, HTML, and links inert in GitHub alert bodies.
function inlineCode(s: string): string {
  let maxTicks = 0;
  for (const m of s.matchAll(/`+/g)) {
    if (m[0].length > maxTicks) maxTicks = m[0].length;
  }
  const fence = "`".repeat(maxTicks + 1);
  const pad = s.startsWith("`") || s.endsWith("`") ? " " : "";
  return `${fence}${pad}${s}${pad}${fence}`;
}

function formatAttemptLine(a: FailedAttempt, markdown: boolean): string {
  const meta: string[] = [];
  if (a.duration !== null) meta.push(`duration ${a.duration}`);
  if (a.turns !== null) meta.push(`turns ${a.turns}`);
  const metaStr = meta.length > 0 ? ` (${meta.join(", ")})` : "";
  const norm = normalizeReason(a.reason);
  const reasonStr = norm !== "" ? (markdown ? inlineCode(norm) : norm) : "(no reason recorded)";
  return `- J${a.job} (${a.failed_step}): ${reasonStr}${metaStr}`;
}

export function formatAttemptsMarkdown(attempts: readonly FailedAttempt[], quote: (text: string) => string): string {
  const blocks: string[] = ["Failed build attempts:"];
  let len = blocks[0]!.length;
  for (const a of attempts) {
    const head = formatAttemptLine(a, true);
    const tailBlock = a.tail !== null ? `\n${quote(a.tail)}` : "";
    const entry = `${head}${tailBlock}`;
    if (len + entry.length + 1 > ALERT_ATTEMPTS_MAX) {
      if (len + head.length + 1 <= ALERT_ATTEMPTS_MAX) {
        blocks.push(head);
        len += head.length + 1;
      } else {
        blocks.push("- (truncated)");
        break;
      }
      continue;
    }
    blocks.push(entry);
    len += entry.length + 1;
  }
  return blocks.join("\n");
}

function findMatchingParkedTicket(
  db: Sql,
  ticket: TicketId,
  attempts: readonly FailedAttempt[],
  now: Ts,
): { readonly other: TicketId; readonly failed_step: string; readonly reason: string } | null {
  // Match only the parking (final) attempt of this ticket against the parking (final)
  // attempt of another ticket parked in the last 24h, so unrelated earlier retries do not match.
  const final = attempts.at(-1);
  if (final === undefined) return null;
  const finalReason = normalizeReason(final.reason);
  if (finalReason === "") return null;

  const cutoff = now - REPEAT_WINDOW_MS;
  const others = db.exec(
    `SELECT t.id, t.phase_seq
     FROM tickets AS t
     JOIN events AS e ON e.seq = t.phase_seq
     WHERE t.id != ? AND t.phase = 'parked' AND t.park_reason IN ('budget-env', 'budget-work') AND e.ts >= ?
     ORDER BY e.ts DESC
     LIMIT 50`,
    [ticket, cutoff],
  );

  for (const r of others) {
    const otherId = r.id as number;
    if (!parkedInBuild(db, r.phase_seq as number)) continue;
    const otherFinal = failedBuildAttempts(db, otherId).at(-1);
    if (otherFinal === undefined) continue;
    if (otherFinal.failed_step === final.failed_step && normalizeReason(otherFinal.reason) === finalReason) {
      return { other: otherId, failed_step: final.failed_step, reason: finalReason };
    }
  }

  // Also check `parked` faults raised in the last 24h so reapproving another ticket
  // does not hide its recent matching park.
  const faults = db.exec(
    `SELECT f.detail
     FROM faults AS f
     JOIN events AS e ON e.seq = f.raised_seq
     WHERE f.class = 'parked' AND e.ts >= ?
     ORDER BY e.ts DESC
     LIMIT 50`,
    [cutoff],
  );
  for (const r of faults) {
    if (typeof r.detail !== "string") continue;
    const detail = JSON.parse(r.detail) as Record<string, unknown>;
    const otherId = typeof detail.ticket === "number" ? detail.ticket : null;
    if (otherId === null || otherId === ticket) continue;
    if (detail.reason !== "budget-env" && detail.reason !== "budget-work") continue;
    const otherFinal = attemptsFromJson(detail.attempts).at(-1);
    if (otherFinal === undefined) continue;
    if (otherFinal.failed_step === final.failed_step && normalizeReason(otherFinal.reason) === finalReason) {
      return { other: otherId, failed_step: final.failed_step, reason: finalReason };
    }
  }
  return null;
}

export function diagnoseTicket(db: Sql, ticket: TicketId, now: Ts): Diagnosis | null {
  const t = row<TicketRow>(db, "tickets", ticket);
  if (t === undefined) return null;
  if (t.phase !== "parked") {
    return {
      ticket: t.id,
      title: t.title,
      phase: t.phase,
      park_reason: t.park_reason,
      outcome: "not-parked",
      message: `T${t.id} (${t.title}) is in phase ${t.phase}, not parked; nothing to diagnose.`,
    };
  }
  if ((t.park_reason !== "budget-env" && t.park_reason !== "budget-work") || !parkedInBuild(db, t.phase_seq)) {
    return {
      ticket: t.id,
      title: t.title,
      phase: "parked",
      park_reason: t.park_reason,
      outcome: "not-build-budget",
      message: `T${t.id} (${t.title}) is parked (${t.park_reason ?? "unknown"}), not on a build failure budget; nothing to diagnose.`,
    };
  }

  const attempts = failedBuildAttempts(db, t.id);

  // Outside cause 1: every failed attempt failed in a runner step outside the model's session.
  if (attempts.length > 0 && attempts.every(isRunnerSideAttempt)) {
    const last = attempts[attempts.length - 1]!;
    const detail = `${last.failed_step}${last.reason !== null ? ` — ${normalizeReason(last.reason)}` : ""}`;
    const outside_reason = `every failed attempt (${attempts.length}) failed in a runner step outside the model session (${detail})`;
    return {
      ticket: t.id,
      title: t.title,
      phase: "parked",
      park_reason: t.park_reason,
      outcome: "outside",
      attempts,
      outside_reason,
      text: `A factory ticket would fail the same way: fix this outside the factory (${outside_reason}).`,
    };
  }

  // Outside cause 2: the same failed_step and reason parked another ticket in the last 24 hours.
  const shared = findMatchingParkedTicket(db, t.id, attempts, now);
  if (shared !== null) {
    const outside_reason = `the same failure (${shared.failed_step}: ${shared.reason}) also parked T${shared.other} in the last 24 hours`;
    return {
      ticket: t.id,
      title: t.title,
      phase: "parked",
      park_reason: t.park_reason,
      outcome: "outside",
      attempts,
      outside_reason,
      text: `A factory ticket would fail the same way: fix this outside the factory (${outside_reason}).`,
    };
  }

  const recordedLines = attempts.length > 0
    ? attempts.map((a) => {
        const line = formatAttemptLine(a, false);
        return a.tail !== null ? `${line}\n  last stdout:\n${a.tail.split("\n").map((l) => `    ${l}`).join("\n")}` : line;
      }).join("\n")
    : `- parked with ${t.park_reason} (no failed build job records found)`;

  const k = attempts.length > 0 ? attempts.length : t.env_used + t.work_used;
  const text = [
    `T${t.id} (${t.title}) failed to build ${k} ${k === 1 ? "time" : "times"}.`,
    "",
    "What was recorded:",
    recordedLines,
    "",
    "Find the cause and fix it; change nothing else; say in the pull request what to file again.",
  ].join("\n");

  return {
    ticket: t.id,
    title: t.title,
    phase: "parked",
    park_reason: t.park_reason,
    outcome: "ticket",
    attempts,
    outside_reason: null,
    text,
  };
}
