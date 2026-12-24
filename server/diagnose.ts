// Stage B of #247 (#251): extract failed build attempts for a parked ticket (for
// the `parked` fault alert) and diagnose whether a failure belongs to the ticket
// or should be fixed outside the factory (`GET /tickets/:id/diagnose`).
//
// Security rule (#251 amendment): neither the alert nor `diagnose` carries raw
// session stdout or model-written notes. Only job id, failed_step, duration,
// turns, and the runner's own first-line reason are kept; anything after the
// first line is never read. Full notes stay behind `scripts/factory get jobs/<id>`.
import { LEAK_NOTE, type BuildResult, type Json, type ReviewResult, type RunnerId, type TicketId, type TicketRow, type Ts } from "../core/types.ts";
import type { Sql } from "./sql.ts";
import { row } from "./store.ts";

export const REASON_MAX = 240;
export const MAX_ATTEMPTS = 10;
export const ALERT_ATTEMPTS_MAX = 2500;
export const REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const NO_REASON = "no reason recorded";

export interface FailedAttempt {
  readonly job: number;
  readonly failed_step: string;
  readonly reason: string | null;
  readonly duration: string | null;
  readonly turns: number | null;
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

// Known first-line shapes written by the runner itself (`runner/agent.ts` and `runner/job.ts`).
// Any other first line (e.g. model-written text) is rejected and rendered as `no reason recorded`.
const KNOWN_SUBTYPES = new Set([
  "error_max_turns",
  "error_during_execution",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
]);
const SESSION_CLAUSE =
  "(?:timed out after \\d+(?:\\.\\d+)? s|exit code -?\\d+|exit code null \\(killed by signal\\)|no result line|result subtype (?:error_max_turns|error_during_execution|error_max_budget_usd|error_max_structured_output_retries|unknown)|is_error)";
const SESSION_SUFFIX =
  "(?: \\((?:process outlived successful result|after successful result|earlier successful result before trailing output)\\))?";
const SESSION_LINE_RE = new RegExp(
  `^session failed: ${SESSION_CLAUSE}(?:, ${SESSION_CLAUSE})*${SESSION_SUFFIX}; duration (\\d+(?:\\.\\d+)?s); turns (\\d+|unknown)$`,
);
const SESSION_ENVELOPE_RE = new RegExp(
  `^session failed: (.+?)(${SESSION_SUFFIX}); duration (\\d+(?:\\.\\d+)?s); turns (\\d+|unknown)$`,
);
const STEP_PREFIX_RE = /^(clone|model|push|workflow|account|review|report): (.+)$/;
const STEP_CAUSE_PATTERNS: readonly RegExp[] = [
  /^git [a-z-]+: (?:aborted|no answer in \d+ ms|more than \d+ bytes of output|exit -?\d+)$/,
  /^git [a-z-]+ failed$/,
  /^[A-Za-z0-9._-]+: output exceeds \d+ bytes$/,
  /^copyOut: (?:tar in the sandbox failed \(exit -?\d+\)|archive exceeded \d+ bytes(?: \(\d+\))?|invalid prune path)$/,
  /^copyIn: tar in the sandbox failed \(exit -?\d+\)$/,
  /^listDirs: (?:ssh to the sandbox failed \(exit -?\d+\)|unsafe path)$/,
  /^ssh to the sandbox failed \(exit -?\d+\)$/,
  /^limactl [a-z-]+ failed \(exit -?\d+\)$/,
  /^ending the agent's session in the sandbox failed \(exit -?\d+\)$/,
  /^the agent's processes outlived its session in the sandbox \(\d+ kills\)$/,
  /^a root command in the sandbox failed \(exit -?\d+\)$/,
  /^the prepared Lima image is missing$/,
  /^the sandbox's network fence is not up$/,
  /^(?:sandbox destroyed|empty command|the sandbox's git init failed)$/,
  /^tar: (?:a header's (?:size|mode|checksum) field is not octal|a header's checksum does not match|an entry's data runs past the end of the archive|a long name or link is longer than PATH_MAX|pax headers are not supported|the archive unpacks to more than MAX_DATA bytes|the archive does not end in two zero blocks|hard link target not in archive|unsupported entry type|unsafe path|path passes through a non-directory|invalid archive)$/,
  /^(?:the session failed|the token is in the session's output|the session left conflict markers|review\.json is invalid)$/,
  /^the change is \d+ files and \d+ bytes$/,
  /^the lease has no [a-z_]+$/,
  /^prompt (?:is outside the factory|does not match its hash)$/,
  /^GitHub (?:GET|POST|PUT|PATCH|DELETE) [^ ]+: \d{3}$/,
  /^GitHub: a pull request without a number$/,
  /^step error(?: \([A-Za-z0-9_-]{1,32}\))?$/,
  /^\[redacted\]$/,
];
const MARKERS_NOTE = "the runner found conflict markers left in the tree: nothing was committed or pushed";
const EXACT_RUNNER_NOTES = new Set([LEAK_NOTE, MARKERS_NOTE]);
const SYNTHETIC_REASONS = new Set([LEAK_NOTE, MARKERS_NOTE, "lease expired", "build made no changes"]);

function isStepReason(line: string): boolean {
  const m = STEP_PREFIX_RE.exec(line);
  if (m === null) return false;
  return STEP_CAUSE_PATTERNS.some((p) => p.test(m[2]!));
}

function isAcceptedReason(line: string): boolean {
  return SESSION_LINE_RE.test(line) || isStepReason(line) || SYNTHETIC_REASONS.has(line);
}

function parseSessionLine(
  line: string,
  usageTurns: number | null,
): { readonly reason: string; readonly duration: string; readonly turns: number | null } | null {
  const m = SESSION_ENVELOPE_RE.exec(line);
  if (m === null) return null;
  let rest = m[1]!;
  const suffix = m[2]!;
  const duration = m[3]!;
  const rawTurns = m[4]!;
  const clauses: string[] = [];

  const timeout = /^timed out after \d+(?:\.\d+)? s(?=, |$)/.exec(rest);
  if (timeout !== null) {
    clauses.push(timeout[0]);
    rest = rest.slice(timeout[0].length);
    if (rest.startsWith(", ")) {
      rest = rest.slice(2);
      if (rest === "") return null;
    }
  }
  const exit = /^(?:exit code -?\d+|exit code null \(killed by signal\))(?=, |$)/.exec(rest);
  if (exit !== null) {
    clauses.push(exit[0]);
    rest = rest.slice(exit[0].length);
    if (rest.startsWith(", ")) {
      rest = rest.slice(2);
      if (rest === "") return null;
    }
  }
  if (rest === "no result line" || rest === "is_error") {
    clauses.push(rest);
    rest = "";
  } else if (rest.startsWith("result subtype ")) {
    const hasIsError = rest.endsWith(", is_error");
    const sub = hasIsError ? rest.slice("result subtype ".length, -", is_error".length) : rest.slice("result subtype ".length);
    if (sub.length > REASON_MAX) return null;
    clauses.push(KNOWN_SUBTYPES.has(sub) ? `result subtype ${sub}` : "result subtype unknown");
    if (hasIsError) clauses.push("is_error");
    rest = "";
  }
  if (rest !== "" || clauses.length === 0) return null;

  let turns: number | null = usageTurns;
  if (rawTurns !== "unknown") {
    const n = Number(rawTurns);
    if (Number.isSafeInteger(n) && n >= 0) turns = n;
  }
  const reason = `session failed: ${clauses.join(", ")}${suffix}; duration ${duration}; turns ${rawTurns}`;
  return { reason: cleanOneLine(reason, REASON_MAX), duration, turns };
}

// Parse only the first line of `result.note`; nothing after the first newline is read.
export function parseNote(
  note: string | null,
  usageTurns: number | null,
): { readonly reason: string | null; readonly duration: string | null; readonly turns: number | null } {
  if (note === null || note === "") {
    return { reason: null, duration: null, turns: usageTurns };
  }
  const nl = note.indexOf("\n");
  const firstLine = scrubText(nl === -1 ? note : note.slice(0, nl)).trim();
  if (firstLine === "") {
    return { reason: null, duration: null, turns: usageTurns };
  }

  const session = parseSessionLine(firstLine, usageTurns);
  if (session !== null) return session;

  if (isStepReason(firstLine) || EXACT_RUNNER_NOTES.has(firstLine)) {
    return { reason: cleanOneLine(firstLine, REASON_MAX), duration: null, turns: usageTurns };
  }

  return { reason: null, duration: null, turns: usageTurns };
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

// Why a ticket parked, for the doctor and the checkers (#406): its failed builds by their allowlisted reasons, and for
// any other park one fixed line. Never a review's findings or a note: those are a model's words.
export interface FailureLine {
  readonly job: number | null; // null: no job failed
  readonly step: string;
  readonly reason: string;
}
const PARK_LINES: Readonly<Record<string, readonly [step: string, reason: string]>> = {
  ReviewChanges: ["review", "a review asked for changes"],
  ReviewEnvFail: ["review", "the review gave no verdict"],
  CiBlame: ["ci", "CI failed on the change"],
  CiEnv: ["ci", "CI ended without judging the change"],
  UpdateBranch: ["update", "main could not be brought into the branch"],
  UpdateError: ["update", "main could not be brought into the branch"],
  MergeError: ["merge", "GitHub did not carry out the merge"],
};

export function failureLines(db: Sql, ticket: TicketId): FailureLine[] {
  const t = row<TicketRow>(db, "tickets", ticket);
  if (t === undefined || t.phase !== "parked") return [];
  const builds = parkedBuildAttempts(db, ticket);
  if (builds.length > 0) return builds.map((a) => ({ job: a.job, step: a.failed_step, reason: normalizeReason(a.reason) || NO_REASON }));
  const e = db.exec("SELECT actions, json_extract(payload, '$.job') AS job FROM events WHERE seq = ?", [t.phase_seq])[0];
  const line = (JSON.parse((e?.actions as string | undefined) ?? "[]") as string[]).map((a) => (Object.hasOwn(PARK_LINES, a) ? PARK_LINES[a] : undefined)).findLast((l) => l !== undefined);
  const budget = t.park_reason === "budget-work" || t.park_reason === "budget-env";
  return !budget || line === undefined
    ? [{ job: null, step: "park", reason: t.park_reason ?? NO_REASON }]
    : [{ job: typeof e?.job === "number" ? e.job : null, step: line[0], reason: line[1] }];
}

// Read all failed build attempts of a ticket since its approval, or the machine's retry of it (#406), from SQLite.
export function failedBuildAttempts(db: Sql, ticket: TicketId): FailedAttempt[] {
  const approved = db.exec(
    "SELECT seq FROM events WHERE ticket_id = ? AND (kind = 'Approved' OR (kind = 'FixStep' AND instr(actions, '\"MachineRetry\"') > 0)) AND rejected IS NULL ORDER BY seq DESC LIMIT 1",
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
    const a = attemptOf(r.kind as string, JSON.parse(r.payload as string) as Record<string, unknown>);
    if (a !== null) out.push(a);
  }
  return out.slice(-MAX_ATTEMPTS);
}

// A job's JobReported or LeaseExpired as a failed attempt, or null if it did not fail. A review
// that failed is one with no verdict (ReviewEnvFail): `no-verdict` when no step failed.
function attemptOf(kind: string, payload: Record<string, unknown>): FailedAttempt | null {
  const job = typeof payload.job === "number" ? payload.job : null;
  if (job === null) return null;
  if (kind === "LeaseExpired") return { job, failed_step: "expired", reason: "lease expired", duration: null, turns: null };
  const result = payload.result as BuildResult | ReviewResult | undefined;
  if (result === undefined) return null;
  const note = result.leak ? LEAK_NOTE : result.note;
  const usageTurns = typeof result.usage?.turns === "number" ? result.usage.turns : null;
  if (!("pushed" in result)) {
    if (result.failed_step === null && result.verdict !== null) return null;
    const parsed = parseNote(note, usageTurns);
    return { job, failed_step: result.failed_step ?? "no-verdict", reason: parsed.reason, duration: parsed.duration, turns: parsed.turns };
  }
  const isNoChange = result.failed_step === null && result.pushed === null;
  if (result.failed_step === null && !isNoChange) return null;
  const parsed = parseNote(note, usageTurns);
  return {
    job,
    failed_step: result.failed_step ?? "no-change",
    reason: parsed.reason ?? (isNoChange ? "build made no changes" : null),
    duration: parsed.duration,
    turns: parsed.turns,
  };
}

// The tripwire's reads (#259), each through a partial index of schema.sql, word for word:
// `built`, the build jobs that pushed or found nothing to change, and `failed_job_parks`, the accepted
// reports and lease expiries of a failed job (BuildFail, BuildEnvFail, ReviewEnvFail) that parked a ticket
// on a budget. A park because a review asked for changes, or for CI, a branch update or a merge, is not one.
export const BUILT = "kind = 'build' AND outcome IN ('pushed', 'no-change')";
export const FAILED_JOB_PARK =
  "kind IN ('JobReported', 'LeaseExpired') AND rejected IS NULL AND json_extract(ticket_after, '$.park_reason') IN ('budget-work', 'budget-env') AND (instr(actions, '\"BuildFail\"') > 0 OR instr(actions, '\"BuildEnvFail\"') > 0 OR instr(actions, '\"ReviewEnvFail\"') > 0)";

export interface FailedPark {
  readonly ticket: TicketId;
  readonly seq: number; // the event that parked it
  readonly runner: RunnerId | null; // the runner of its last failed attempt
  readonly attempt: FailedAttempt | null; // that attempt, with the reason line of #251
  readonly job: number | null; // its job, and whether that job was a review (`diagnose` reads builds only)
  readonly review: boolean;
}

// The latest `n` tickets, newest first, that a failed job parked in a row on one runner (#337): the runner
// of the latest park's last failed attempt. Parks by other runners are passed over; a build job of that
// runner that pushed or found nothing to change, settled between one park and the next, ends the streak.
// A success after the latest park does not undo the streak (the sweep may run after it). A ticket stopped
// or archived since still counts.
// Only parks from when migration 6 was applied on count (`TRIPWIRE_FROM`, inclusive: an expiry offered as the object starts shares its millisecond): an incident from before the tripwire
// existed does not pause a runner on the deploy. A new database records every migration at its creation.
export const TRIPWIRE_FROM = "SELECT applied_at FROM schema_migrations WHERE version = 6";
// The parks read at most per walk, other runners' included: the walk is bounded, and a runner whose previous park
// lies further back than this many parks of the factory starts a new streak.
export const PARKS_READ = 20;

export function failedParks(db: Sql, n: number): FailedPark[] {
  const applied = db.exec(TRIPWIRE_FROM)[0]?.applied_at;
  const from = typeof applied === "number" ? applied : 0;
  const out: FailedPark[] = [];
  let before = Number.MAX_SAFE_INTEGER; // the next park read is older than this
  for (let read = 0; out.length < n && read < PARKS_READ; read++) {
    const seen = out.map((p) => p.ticket);
    const not = seen.length === 0 ? "" : ` AND ticket_id NOT IN (${seen.map(() => "?").join(", ")})`;
    const r = db.exec(
      `SELECT seq, kind, ticket_id, payload FROM events WHERE ${FAILED_JOB_PARK} AND seq < ? AND ts >= ?${not} ORDER BY seq DESC LIMIT 1`,
      [before, from, ...seen],
    )[0];
    if (r === undefined) break;
    before = r.seq as number;
    const payload = JSON.parse(r.payload as string) as Record<string, unknown>;
    const ticket = r.ticket_id as TicketId;
    // A lease expiry names no runner: the lease it ended was granted to one, among the ticket's events.
    const granted = () =>
      db.exec(
        "SELECT json_extract(payload, '$.runner') AS runner FROM events WHERE ticket_id = ? AND seq < ? AND kind = 'LeaseGranted' AND rejected IS NULL AND json_extract(payload, '$.job') = ? AND json_extract(payload, '$.token') = ? ORDER BY seq DESC LIMIT 1",
        [ticket, r.seq as number, payload.job as number, payload.token as number],
      )[0]?.runner;
    const found = r.kind === "JobReported" ? payload.runner : granted();
    const runner = typeof found === "number" ? found : null;
    const first = out[0];
    if (first !== undefined) {
      // That runner's success since this park (a success settles with its report, which names the runner).
      const built = db.exec(
        `SELECT 1 FROM jobs WHERE ${BUILT} AND settled_seq > ? AND settled_seq < ? AND EXISTS (SELECT 1 FROM events WHERE seq = jobs.settled_seq AND kind = 'JobReported' AND json_extract(payload, '$.runner') = ?) LIMIT 1`,
        [r.seq as number, out.at(-1)!.seq, first.runner],
      );
      if (built.length > 0) break;
      if (runner !== first.runner) continue;
    }
    const job = typeof payload.job === "number" ? payload.job : null;
    const review = job !== null && db.exec("SELECT kind FROM jobs WHERE id = ?", [job])[0]?.kind === "review";
    out.push({ ticket, seq: r.seq as number, runner, attempt: attemptOf(r.kind as string, payload), job, review });
  }
  return out;
}

export function attemptsToJson(attempts: readonly FailedAttempt[]): Json {
  return attempts.map((a) => ({
    job: a.job,
    failed_step: a.failed_step,
    reason: a.reason,
    duration: a.duration,
    turns: a.turns,
  }));
}

export function attemptsFromJson(raw: unknown): FailedAttempt[] {
  if (!Array.isArray(raw)) return [];
  const out: FailedAttempt[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.job !== "number" || typeof o.failed_step !== "string") continue;
    const rawReason = typeof o.reason === "string" ? scrubText(o.reason).trim() : null;
    const reason = rawReason !== null && isAcceptedReason(rawReason) ? cleanOneLine(rawReason, REASON_MAX) : null;
    out.push({
      job: o.job,
      failed_step: o.failed_step,
      reason,
      duration: typeof o.duration === "string" ? cleanOneLine(o.duration, 32) : null,
      turns: typeof o.turns === "number" && Number.isSafeInteger(o.turns) && o.turns >= 0 ? o.turns : null,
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

export function formatAttemptLine(a: FailedAttempt, markdown: boolean): string {
  const meta: string[] = [];
  if (a.duration !== null) meta.push(`duration ${a.duration}`);
  if (a.turns !== null) meta.push(`turns ${a.turns}`);
  const metaStr = meta.length > 0 ? ` (${meta.join(", ")})` : "";
  const norm = normalizeReason(a.reason);
  const reasonStr = norm !== "" ? (markdown ? inlineCode(norm) : norm) : NO_REASON;
  return `- J${a.job} (${a.failed_step}): ${reasonStr}${metaStr}`;
}

export function formatAttemptsMarkdown(attempts: readonly FailedAttempt[]): string {
  const blocks: string[] = ["Failed build attempts:"];
  let len = blocks[0]!.length;
  for (const a of attempts) {
    const line = formatAttemptLine(a, true);
    if (len + line.length + 1 > ALERT_ATTEMPTS_MAX) {
      blocks.push("- (truncated)");
      break;
    }
    blocks.push(line);
    len += line.length + 1;
  }
  return blocks.join("\n");
}

function findMatchingParkedTicket(
  db: Sql,
  ticket: TicketId,
  attempts: readonly FailedAttempt[],
  now: Ts,
): { readonly other: TicketId; readonly failed_step: string; readonly reason: string } | null {
  const final = attempts.at(-1);
  if (final === undefined || final.failed_step === "no-change") return null;
  const finalReason = normalizeReason(final.reason);
  if (finalReason === "") return null;
  const matches = (other: FailedAttempt | undefined): boolean =>
    other !== undefined && other.failed_step === final.failed_step && normalizeReason(other.reason) === finalReason;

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
    if (matches(otherFinal)) {
      return { other: otherId, failed_step: final.failed_step, reason: finalReason };
    }
  }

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
    if (matches(otherFinal)) {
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

  const park_reason = t.park_reason;
  const attempts = failedBuildAttempts(db, t.id);
  const outside = (outside_reason: string): Diagnosis => ({
    ticket: t.id,
    title: t.title,
    phase: "parked",
    park_reason,
    outcome: "outside",
    attempts,
    outside_reason,
    text: `A factory ticket would fail the same way: fix this outside the factory (${outside_reason}).`,
  });

  if (attempts.length > 0 && attempts.every(isRunnerSideAttempt)) {
    const last = attempts[attempts.length - 1]!;
    const detail = `${last.failed_step}${last.reason !== null ? ` — ${normalizeReason(last.reason)}` : ""}`;
    const outside_reason = `every failed attempt (${attempts.length}) failed in a runner step outside the model session (${detail})`;
    return outside(outside_reason);
  }

  const shared = findMatchingParkedTicket(db, t.id, attempts, now);
  if (shared !== null) {
    const outside_reason = `the same failure (${shared.failed_step}: ${shared.reason}) also parked T${shared.other} in the last 24 hours`;
    return outside(outside_reason);
  }

  const recordedLines = attempts.length > 0
    ? attempts.map((a) => `${formatAttemptLine(a, true)}\n  full output: scripts/factory get jobs/${a.job}`).join("\n")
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
