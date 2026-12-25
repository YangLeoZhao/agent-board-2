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
export const SENTENCES: Readonly<Record<"leak" | "markers" | "unresolved" | "workflow", ReasonLine>> = {
  leak: LEAK_NOTE as ReasonLine,
  markers: "the runner found conflict markers left in the tree: nothing was committed or pushed" as ReasonLine,
  unresolved: "the session left the merge unresolved" as ReasonLine,
  workflow:
    "GitHub refused the push because it changes a file under .github/workflows/ and the builder App lacks the workflows permission. Handle this change as the owner." as ReasonLine,
};
