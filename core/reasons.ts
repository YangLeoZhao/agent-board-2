// The fixed reasons a job's step can fail with (T226): the runner writes a line only from this table,
// the server accepts exactly the lines it can make. A reason is a template of fixed text and holes,
// `<sub>`, `<n>` and so on, each hole one of HOLES; the line is `<step>: <text>`. A model's words are
// never a reason: no hole takes a space, so no sentence passes for one.
import { BUILD_FAILED_STEPS, LEAK_NOTE, type BuildFailedStep } from "./types.ts";

// The kinds of value a reason may carry, each with the source of the regular expression it must fit.
export const HOLES = {
  sub: "[a-z-]+",
  n: "\\d+",
  exit: "-?\\d+",
  status: "\\d{3}",
  cmd: "[A-Za-z0-9._-]+",
  code: "[A-Za-z0-9_-]{1,32}",
  field: "[a-z_]+",
  word: "[a-z_]{1,40}",
  path: "[^ ]+",
  method: "GET|POST|PUT|PATCH|DELETE",
  call: "[a-z/{}]+",
} as const;

export const STEP_REASONS = {
  // git (runner/git.ts)
  "git-aborted": "git <sub>: aborted",
  "git-no-answer": "git <sub>: no answer in <n> ms",
  "git-output": "git <sub>: more than <n> bytes of output",
  "git-exit": "git <sub>: exit <exit>",
  "git-failed": "git <sub> failed",
  // Lima, the sandbox (runner/sandbox-lima.ts, runner/sandbox.ts)
  "output-exceeds": "<cmd>: output exceeds <n> bytes",
  "copyout-tar": "copyOut: tar in the sandbox failed (exit <exit>)",
  "copyout-size": "copyOut: archive exceeded <n> bytes",
  "copyout-size-of": "copyOut: archive exceeded <n> bytes (<n>)",
  "copyout-prune": "copyOut: invalid prune path",
  "copyin-tar": "copyIn: tar in the sandbox failed (exit <exit>)",
  "listdirs-ssh": "listDirs: ssh to the sandbox failed (exit <exit>)",
  "listdirs-unsafe": "listDirs: unsafe path",
  "ssh": "ssh to the sandbox failed (exit <exit>)",
  "limactl": "limactl <sub> failed (exit <exit>)",
  "end-session": "ending the agent's session in the sandbox failed (exit <exit>)",
  "outlived": "the agent's processes outlived its session in the sandbox (<n> kills)",
  "root-command": "a root command in the sandbox failed (exit <exit>)",
  "lima-image": "the prepared Lima image is missing",
  "fence": "the sandbox's network fence is not up",
  "sandbox-destroyed": "sandbox destroyed",
  "empty-command": "empty command",
  "git-init": "the sandbox's git init failed",
  // tar (runner/tar.ts)
  "tar-size-octal": "tar: a header's size field is not octal",
  "tar-mode-octal": "tar: a header's mode field is not octal",
  "tar-checksum-octal": "tar: a header's checksum field is not octal",
  "tar-checksum": "tar: a header's checksum does not match",
  "tar-past-end": "tar: an entry's data runs past the end of the archive",
  "tar-long-name": "tar: a long name or link is longer than PATH_MAX",
  "tar-pax": "tar: pax headers are not supported",
  "tar-max-data": "tar: the archive unpacks to more than MAX_DATA bytes",
  "tar-no-end": "tar: the archive does not end in two zero blocks",
  "tar-hard-link": "tar: hard link target not in archive",
  "tar-entry-type": "tar: unsupported entry type",
  "tar-unsafe": "tar: unsafe path",
  "tar-non-dir": "tar: path passes through a non-directory",
  "tar-invalid": "tar: invalid archive",
  // the job (runner/job.ts)
  "session-failed": "the session failed",
  "token": "the token is in the session's output",
  "markers": "the session left conflict markers",
  "unresolved": "the session left the merge unresolved",
  "review-invalid": "review.json is invalid",
  "review-file": "review.json is invalid: the file is missing, not a regular file, too large, or could not be copied",
  "review-json": "review.json is invalid: not JSON",
  "review-keys": "review.json is invalid: its keys are not exactly verdict and findings",
  "review-verdict": "review.json is invalid: its verdict is not approve or changes",
  "review-findings": "review.json is invalid: its findings are not a list",
  "review-no-finding": "review.json is invalid: it asks for changes with no finding",
  "review-finding-keys": "review.json is invalid: finding <n>: its keys are not exactly path, line and text",
  "review-finding-types": "review.json is invalid: finding <n>: its path, line or text is of the wrong type",
  "review-finding-text": "review.json is invalid: finding <n>: its text is empty or too long",
  "review-finding-path": "review.json is invalid: finding <n>: its path is not in the change",
  "review-finding-line": "review.json is invalid: finding <n>: its line is not one the change adds",
  "too-big": "the change is <n> files and <n> bytes",
  "lease-field": "the lease has no <field>",
  "prompt-outside": "prompt is outside the factory",
  "prompt-hash": "prompt does not match its hash",
  // the Devin adapter (runner/devin.ts)
  "timed-out": "timed out",
  "devin-unknown": "the state of the job's Devin session is unknown",
  "devin-error": "the Devin session ended in error",
  "devin-gone": "the Devin session is gone",
  "devin-suspended": "Devin suspended the session: <word>",
  "history-rewritten": "the branch's history was rewritten",
  "main-not-merged": "main is not merged into the branch",
  "review-base": "the branch did not leave main at the commit the review is checked against",
  "devin-not-ended": "the Devin session could not be ended, so its review does not count",
  "review-moved": "the branch moved during the review: the reviewer may have pushed",
  "touches-workflows": "the change touches .github/workflows/",
  "touches-submodule": "the change touches a submodule",
  "touches-withheld": "the change touches a file the factory withholds",
  "devin-status": "Devin <method> <call>: <status>",
  "devin-bad-json": "Devin <method> <call>: bad JSON",
  // the GitHub API (runner/git.ts)
  "github-status": "GitHub <method> <path>: <status>",
  "github-no-number": "GitHub: a pull request without a number",
  // any other error
  "step-error": "step error",
  "step-error-code": "step error (<code>)",
  "redacted": "[redacted]",
} as const;

export type StepReasonId = keyof typeof STEP_REASONS;

// One value per hole of the template, in order.
type Args<T extends string> = T extends `${string}<${infer H}>${infer R}` ? [string | number, ...Args<R>] : [];

export interface Reason {
  readonly id: StepReasonId;
  readonly args: readonly (string | number)[];
}

export function reason<I extends StepReasonId>(id: I, ...args: Args<(typeof STEP_REASONS)[I]>): Reason {
  return { id, args };
}

declare const REASON_LINE: unique symbol;
// A line made from the table: by stepLine, or one of SENTENCES.
export type ReasonLine = string & { readonly [REASON_LINE]: true };

const IDS = Object.keys(STEP_REASONS) as StepReasonId[];
const HOLE_RE = /<([a-z]+)>/g;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

function readerOf(template: string): RegExp {
  const body = template.split(HOLE_RE).map((part, i) => {
    if (i % 2 === 0) return escape(part);
    if (!Object.hasOwn(HOLES, part)) throw new Error(`reasons: no hole <${part}>`);
    return `(${HOLES[part as keyof typeof HOLES]})`;
  });
  return new RegExp(`^(${BUILD_FAILED_STEPS.join("|")}): ${body.join("")}$`);
}

const READERS: ReadonlyMap<StepReasonId, RegExp> = new Map(IDS.map((id) => [id, readerOf(STEP_REASONS[id])]));
const holeCount = (id: StepReasonId) => STEP_REASONS[id].split(HOLE_RE).length >> 1;

// `<step>: <text>` with the reason's values in its holes. A value that does not fit its hole, or a control
// character (the server reads a note's first line only), gives `<step>: step error`.
export function stepLine(step: BuildFailedStep, r: Reason): ReasonLine {
  let i = 0;
  const line = `${step}: ${STEP_REASONS[r.id].replace(HOLE_RE, () => String(r.args[i++]))}`;
  const fits = r.args.length === holeCount(r.id) && READERS.get(r.id)!.test(line) && !/[\x00-\x1f\x7f]/.test(line);
  return (fits ? line : `${step}: ${STEP_REASONS["step-error"]}`) as ReasonLine;
}

// The step and the reason of a line stepLine can make, or null.
export function readStepLine(line: string): { step: BuildFailedStep; id: StepReasonId } | null {
  for (const id of IDS) {
    const m = READERS.get(id)!.exec(line);
    if (m !== null) return { step: m[1] as BuildFailedStep, id };
  }
  return null;
}

// The whole-line notes the runner sends in place of the session's own.
export const SENTENCES: Readonly<Record<"leak" | "markers" | "unresolved" | "workflow" | "workflowDevin", ReasonLine>> = {
  leak: LEAK_NOTE as ReasonLine,
  markers: "the runner found conflict markers left in the tree: nothing was committed or pushed" as ReasonLine,
  unresolved: "the session left the merge unresolved" as ReasonLine,
  workflow:
    "GitHub refused the push because it changes a file under .github/workflows/ and the builder App lacks the workflows permission. Handle this change as the owner." as ReasonLine,
  // the Devin adapter (runner/devin.ts)
  workflowDevin:
    "Devin's change touches a file under .github/workflows/, which the builder App cannot push. Nothing reached the ticket's branch. Handle this change as the owner." as ReasonLine,
};

// The line of a failed model session (T227): `session failed: <clauses><suffix>; duration <n>s; turns <n>`,
// then `; session printed <n> result lines` when the session printed more than one. The runner writes it with
// sessionLine, the server reads it with readSessionLine; both use the texts below and no others.
export const REASON_MAX = 240;
export const KNOWN_SUBTYPES = [
  "error_max_turns",
  "error_during_execution",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
] as const;
export const UNKNOWN_SUBTYPE = "unknown";
export const SESSION_SUFFIXES = [
  "process outlived successful result",
  "after successful result",
  "earlier successful result before trailing output",
] as const;
export type SessionSuffix = (typeof SESSION_SUFFIXES)[number];

const SESSION_FAILED = "session failed: ";
const CLAUSE_SEP = ", ";
const TIMED_OUT = "timed out after ";
const TIMED_OUT_UNIT = " s";
const EXIT_CODE = "exit code ";
const KILLED = "exit code null (killed by signal)";
const NO_RESULT = "no result line";
const SUBTYPE = "result subtype ";
const IS_ERROR = "is_error";
const SUFFIX_OPEN = " (";
const SUFFIX_CLOSE = ")";
const DURATION = "; duration ";
export const DURATION_UNIT = "s";
const TURNS = "; turns ";
const TURNS_UNKNOWN = "unknown";
const PRINTED = "; session printed ";
const RESULT_LINES = " result lines";

export interface SessionFailure {
  readonly timedOutS: string | null;
  readonly exit: number | "signal" | null;
  // `subtype` null is `success`.
  readonly result: "none" | { readonly subtype: string | null; readonly isError: boolean };
  readonly suffix: SessionSuffix | null;
  readonly durationS: string;
  readonly turns: number | null;
  // Null unless the session printed more than one result line.
  readonly results: number | null;
}

export function sessionLine(f: SessionFailure): string {
  const clauses: string[] = [];
  if (f.timedOutS !== null) clauses.push(`${TIMED_OUT}${f.timedOutS}${TIMED_OUT_UNIT}`);
  if (f.exit === "signal") clauses.push(KILLED);
  else if (f.exit !== null) clauses.push(`${EXIT_CODE}${f.exit}`);
  if (f.result === "none") clauses.push(NO_RESULT);
  else {
    if (f.result.subtype !== null) clauses.push(`${SUBTYPE}${f.result.subtype}`);
    if (f.result.isError) clauses.push(IS_ERROR);
  }
  const suffix = f.suffix === null ? "" : `${SUFFIX_OPEN}${f.suffix}${SUFFIX_CLOSE}`;
  const turns = f.turns === null ? TURNS_UNKNOWN : String(f.turns);
  const results = f.results === null ? "" : `${PRINTED}${f.results}${RESULT_LINES}`;
  return `${SESSION_FAILED}${clauses.join(CLAUSE_SEP)}${suffix}${DURATION}${f.durationS}${DURATION_UNIT}${TURNS}${turns}${results}`;
}

const DECIMAL_RE = /^\d+(?:\.\d+)?$/;
// A whole number as the runner writes it: no sign, no leading zero, safe.
function count(s: string): number | null {
  if (!/^(?:0|[1-9]\d*)$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

// Cuts `<head><value><unit>` off the end of `line` (the last `head`), or null.
function cutTail(line: string, head: string, unit: string): { readonly rest: string; readonly value: string } | null {
  if (!line.endsWith(unit)) return null;
  const at = line.lastIndexOf(head, line.length - unit.length);
  if (at === -1) return null;
  return { rest: line.slice(0, at), value: line.slice(at + head.length, line.length - unit.length) };
}

// Cuts the clause `first` off the front of `rest` when it is followed by another clause or the end, or null.
function cutClause(rest: string, first: string): string | null {
  if (!rest.startsWith(first)) return null;
  const after = rest.slice(first.length);
  if (after === "") return after;
  if (!after.startsWith(CLAUSE_SEP) || after.length === CLAUSE_SEP.length) return null;
  return after.slice(CLAUSE_SEP.length);
}

const isKnownSubtype = (s: string) => (KNOWN_SUBTYPES as readonly string[]).includes(s);

// The fields of a line sessionLine can make, or null. The tail is read from the end, so a subtype holding
// a comma or a semicolon cannot move it; a subtype that is not one of KNOWN_SUBTYPES reads as `unknown`.
export function readSessionLine(line: string): SessionFailure | null {
  if (!line.startsWith(SESSION_FAILED)) return null;
  let rest = line.slice(SESSION_FAILED.length);

  let results: number | null = null;
  if (rest.endsWith(RESULT_LINES)) {
    const t = cutTail(rest, PRINTED, RESULT_LINES);
    const n = t === null ? null : count(t.value);
    if (t === null || n === null || n < 2) return null;
    results = n;
    rest = t.rest;
  }
  const turnsTail = cutTail(rest, TURNS, "");
  if (turnsTail === null) return null;
  const turns = turnsTail.value === TURNS_UNKNOWN ? null : count(turnsTail.value);
  if (turns === null && turnsTail.value !== TURNS_UNKNOWN) return null;
  const durationTail = cutTail(turnsTail.rest, DURATION, DURATION_UNIT);
  if (durationTail === null || !DECIMAL_RE.test(durationTail.value)) return null;
  rest = durationTail.rest;
  let suffix: SessionSuffix | null = null;
  for (const s of SESSION_SUFFIXES) {
    const text = `${SUFFIX_OPEN}${s}${SUFFIX_CLOSE}`;
    if (rest.endsWith(text)) {
      suffix = s;
      rest = rest.slice(0, -text.length);
      break;
    }
  }

  // The clauses, in their order: a timeout, an exit, then what the result line said.
  let clauses = 0;
  let timedOutS: string | null = null;
  if (rest.startsWith(TIMED_OUT)) {
    const end = rest.indexOf(CLAUSE_SEP);
    const clause = end === -1 ? rest : rest.slice(0, end);
    if (!clause.endsWith(TIMED_OUT_UNIT)) return null;
    const value = clause.slice(TIMED_OUT.length, -TIMED_OUT_UNIT.length);
    const after = DECIMAL_RE.test(value) ? cutClause(rest, clause) : null;
    if (after === null) return null;
    timedOutS = value;
    rest = after;
    clauses++;
  }
  let exit: number | "signal" | null = null;
  const killed = cutClause(rest, KILLED);
  if (killed !== null) {
    exit = "signal";
    rest = killed;
    clauses++;
  } else if (rest.startsWith(EXIT_CODE)) {
    const end = rest.indexOf(CLAUSE_SEP);
    const clause = end === -1 ? rest : rest.slice(0, end);
    const value = clause.slice(EXIT_CODE.length);
    const n = value.startsWith("-") ? count(value.slice(1)) : count(value);
    const after = n === null || value === "-0" ? null : cutClause(rest, clause);
    if (after === null) return null;
    exit = value.startsWith("-") ? -n! : n!;
    rest = after;
    clauses++;
  }
  let result: SessionFailure["result"] = { subtype: null, isError: false };
  if (rest === NO_RESULT) {
    result = "none";
    rest = "";
    clauses++;
  } else if (rest === IS_ERROR) {
    result = { subtype: null, isError: true };
    rest = "";
    clauses++;
  } else if (rest.startsWith(SUBTYPE)) {
    const tail = `${CLAUSE_SEP}${IS_ERROR}`;
    const isError = rest.endsWith(tail);
    const sub = rest.slice(SUBTYPE.length, isError ? -tail.length : undefined);
    if (sub.length > REASON_MAX) return null;
    result = { subtype: isKnownSubtype(sub) ? sub : UNKNOWN_SUBTYPE, isError };
    rest = "";
    clauses++;
  }
  if (rest !== "" || clauses === 0) return null;
  return { timedOutS, exit, result, suffix, durationS: durationTail.value, turns, results };
}
