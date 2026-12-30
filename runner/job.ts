// One leased job: the build steps and the review steps. The runner writes the
// result from what it mechanically observed. No field is copied from model
// output except review findings, which are validated first; the session's
// last message is the `note`, for the owner, and decides nothing.
//
// Trust boundary: the host holds the GitHub token and its own clone. The
// sandbox gets a copy of the tree with its own throwaway git; the host moves
// file contents only and never reads the sandbox's `.git`, so no hook or
// config written in the sandbox can run on the host.
//
// failed_step: `clone` is anything before the session (clone, sandbox, inputs),
// `model` the session and what it produced, `push` the commit, the push and
// the pull request, `workflow` a push GitHub refused because it touches
// `.github/workflows/` and the builder App lacks `workflows` permission.
// A failed session is `model` if the probe then passes and `account` if it
// fails (account.ts). The token in the tree, the note or the findings fails
// the job as `model` with `leak`, before anything is committed or sent.

import { createHash } from "node:crypto";
import { constants as C } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, readlink, rm, rmdir, writeFile } from "node:fs/promises";
import { join, normalize } from "node:path";
import type {
  BuildFailedStep, BuildResult, Config, Finding, JobInputs, LeaseGrant, ReviewResult, Verdict,
} from "../core/types.ts";
import { VERDICTS } from "../core/types.ts";
import { FINDINGS_MAX } from "../core/outside.ts";
import { reason, SENTENCES, stepLine, type Reason, type ReasonLine, type StepReasonId } from "../core/reasons.ts";
import { holdsToken, LEAKED, probe } from "./account.ts";
import { addedBytes } from "./added.ts";
import { BUILD_BASH, commandWords, LONG_COMMAND_MS, NOTE_MAX, REVIEW_BASH, runAgent, type Fill, type Outcome } from "./agent.ts";
import { CI_LOG_DEFAULT_TIMEOUT_MS, Git, GIT_TIMEOUT_MS, JobLogError, scrubSecrets, tailUtf8, type PullRequests } from "./git.ts";
import { copyTree, type Keep, type Sandbox, type Sandboxes } from "./sandbox.ts";
import { within } from "./timers.ts";
import { WorkLog } from "./work.ts";
import { scrubText } from "../server/log.ts";

// The server takes a lease back at `leased_at + wall_s + 300 s` (HARD_LIMIT_GRACE_MS), whatever the heartbeats say,
// and a job that is taken back reports nothing. So the whole job has one limit, which covers every step, a slow
// start, a hanging copy or removal of a machine and the probe alike: END_MS after `wall_s` everything still running
// is ended, and JOB_TEARDOWN_MS later nothing is waited for. The runner's clock starts when the lease's answer
// arrives, so the rest must hold the lease request's own timeout, 40 s, and two sendings of the report, 30 s each,
// with 1 s between them: 150 + 30 + 40 + 60 + 1 = 281 s, under 300 s (job-time.test.ts pins the sum). A probe is
// not started with less than PROBE_MIN_MS left: reporting first and probing after would need the server to accept
// a correction from `model` to `account`. What this costs: a session that ran to its limit on an account that is
// also at its limit can be reported once as a plain timeout; the next job's probe finds the account.
export const START_MS = 60_000; // clone and start of the machine that cost the session nothing
export const END_MS = 150_000; // this long after `wall_s`, everything still running is ended
export const JOB_TEARDOWN_MS = 30_000; // this long after that, nothing is waited for
export const PROBE_MIN_MS = 60_000; // the least time left of the job for which a probe is started

export interface JobDeps {
  grant: LeaseGrant;
  config: Config;
  sandboxes: Sandboxes;
  modelToken: string; // the subscription token, for the agent only
  promptRoot: string; // where `inputs.prompt.file` is found
  workDir: string; // a fresh host directory for this job
  gitUrl: string; // the remote of `inputs.repo`
  githubToken: () => string;
  githubTokens?: () => readonly string[]; // every GitHub token held during this job, for scrubbing
  logTimeoutMs?: number; // total wall-clock bound for fetching all CI logs
  pulls: PullRequests;
  signal: AbortSignal; // aborted when the lease is lost
  log?: (line: string) => void;
  // For tests, in place of the constants above.
  startMs?: number;
  endMs?: number;
  teardownMs?: number;
  probeMinMs?: number;
  longCommandMs?: number; // in place of LONG_COMMAND_MS
  workCommandMs?: number; // in place of WORK_COMMAND_MS (runner/work.ts)
}

// A job under way: `ending` is aborted by the lost lease and by the job's own limit, `d.signal` by the first alone.
interface Run extends JobDeps {
  ending: AbortSignal;
  startedAt: number;
  at: At;
  work: WorkLog;
}

// The step under way, and the session's outcome once there is one: what a job ended by its time reports.
interface At {
  step: BuildFailedStep;
  outcome: Outcome | null;
}

export class LeaseLost extends Error {}

// The cause of a step ended by the job's limit: stepReason gives `<step>: step error (JOB_TIME_OVER)`.
export function timeOver(): Error {
  return Object.assign(new Error("the job's time is over"), { code: "JOB_TIME_OVER" });
}

// Probe 17 (scripts/github-probes/probes/17-git-push-workflow.ts) records GitHub's
// real refusal when the builder App pushes a change under .github/workflows/.
const WORKFLOW_PUSH_REFUSAL =
  /refusing to allow a GitHub App to create or update workflow\b[\s\S]*without `workflows` permission/i;

export const WORKFLOW_NOTE = SENTENCES.workflow;

export function isWorkflowPushRefusal(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return WORKFLOW_PUSH_REFUSAL.test(msg);
}

// Why a step failed: a reason of core/reasons.ts the runner names itself, or an error it caught,
// which stepReason reads through FIXED_STEP_PATTERNS. A plain string is neither.
export type Cause = Reason | { readonly caught: unknown };

// `<step>: ` and the reason's line, or the caught error's message.
export function causeMessage(step: BuildFailedStep, cause: Cause): string {
  if (!("caught" in cause)) return stepLine(step, cause);
  return `${step}: ${cause.caught instanceof Error ? cause.caught.message : String(cause.caught)}`;
}

export class StepFailed extends Error {
  readonly step: BuildFailedStep;
  readonly outcome: Outcome | null;
  readonly leak: boolean;
  readonly sentence: ReasonLine | null; // the note, in place of the session's
  readonly why: Cause;

  constructor(
    step: BuildFailedStep,
    cause: Cause,
    outcome: Outcome | null = null,
    leak = false,
    sentence: ReasonLine | null = null,
  ) {
    super(causeMessage(step, cause));
    this.step = step;
    this.outcome = outcome;
    this.leak = leak;
    this.sentence = sentence;
    this.why = cause;
  }
}

// A review.json that broke a rule: the reason names the first rule broken, never the file's words.
export class ReviewInvalid extends Error implements Reason {
  readonly id: StepReasonId;
  readonly args: readonly (string | number)[];
  constructor(r: Reason) {
    super("review.json is invalid");
    this.id = r.id;
    this.args = r.args;
  }
}

// Strict allowlist of runner-owned error shapes: every match gives a reason of
// core/reasons.ts with strictly validated facts, never archive-provided paths,
// link targets, or free-form subprocess stderr.
const FIXED_STEP_PATTERNS: readonly [RegExp, (...groups: string[]) => Reason][] = [
  // git (runner/git.ts)
  [/^git ([a-z-]+): aborted$/, (sub) => reason("git-aborted", sub)],
  [/^git ([a-z-]+): no answer in (\d+) ms$/, (sub, ms) => reason("git-no-answer", sub, ms)],
  [/^git ([a-z-]+): more than (\d+) bytes of output$/, (sub, n) => reason("git-output", sub, n)],
  [/^git ([a-z-]+): exit (-?\d+)$/, (sub, code) => reason("git-exit", sub, code)],
  [/^git ([a-z-]+):/, (sub) => reason("git-failed", sub)],
  // Lima / defaultRun / sandbox (runner/sandbox-lima.ts, runner/sandbox.ts)
  [/^(?:.*\/)?([A-Za-z0-9._-]+): output exceeds (\d+) bytes$/, (cmd, n) => reason("output-exceeds", cmd, n)],
  [/^copyOut: tar in the sandbox failed \(exit (-?\d+)\)$/, (code) => reason("copyout-tar", code)],
  [/^copyOut: archive exceeded (\d+) bytes$/, (n) => reason("copyout-size", n)],
  [/^copyOut: archive exceeded (\d+) bytes \((\d+)\)$/, (n, of) => reason("copyout-size-of", n, of)],
  [/^copyOut: cannot prune/, () => reason("copyout-prune")],
  [/^copyIn: tar in the sandbox failed \(exit (-?\d+)\)$/, (code) => reason("copyin-tar", code)],
  [/^listDirs: ssh to the sandbox failed \(exit (-?\d+)\)$/, (code) => reason("listdirs-ssh", code)],
  [/^listDirs: unsafe path/, () => reason("listdirs-unsafe")],
  [/^ssh to the sandbox failed \(exit (-?\d+)\)/, (code) => reason("ssh", code)],
  [/^limactl ([a-z-]+) failed \(exit (-?\d+)\)$/, (sub, code) => reason("limactl", sub, code)],
  [/^ending the agent's session in the sandbox failed \(exit (-?\d+)\)$/, (code) => reason("end-session", code)],
  [/^the agent's processes outlived its session in the sandbox \((\d+) kills\)$/, (n) => reason("outlived", n)],
  [/^a root command in the sandbox failed \(exit (-?\d+)\)(?:: |$)/, (code) => reason("root-command", code)],
  [/^the prepared Lima image is missing(?:: |$)/, () => reason("lima-image")],
  [/^the sandbox's network fence is not up(?:: |$)/, () => reason("fence")],
  [/^sandbox destroyed$/, () => reason("sandbox-destroyed")],
  [/^empty command$/, () => reason("empty-command")],
  [/^the sandbox's git init failed$/, () => reason("git-init")],
  // tar (runner/tar.ts) — fixed labels only, never archive-provided paths/links/types
  [/^tar: a header's size field is not octal$/, () => reason("tar-size-octal")],
  [/^tar: a header's mode field is not octal$/, () => reason("tar-mode-octal")],
  [/^tar: a header's checksum field is not octal$/, () => reason("tar-checksum-octal")],
  [/^tar: a header's checksum does not match$/, () => reason("tar-checksum")],
  [/^tar: an entry's data runs past the end of the archive$/, () => reason("tar-past-end")],
  [/^tar: a long name or link is longer than PATH_MAX$/, () => reason("tar-long-name")],
  [/^tar: pax headers are not supported$/, () => reason("tar-pax")],
  [/^tar: the archive unpacks to more than MAX_DATA bytes$/, () => reason("tar-max-data")],
  [/^tar: the archive does not end in two zero blocks$/, () => reason("tar-no-end")],
  [/^tar: hard link /, () => reason("tar-hard-link")],
  [/^tar: unsupported entry type /, () => reason("tar-entry-type")],
  [/^tar: unsafe path /, () => reason("tar-unsafe")],
  [/^tar: .* passes through a non-directory$/, () => reason("tar-non-dir")],
  [/^tar:/, () => reason("tar-invalid")],
  // job (runner/job.ts)
  [/^the lease has no ([a-z_]+)$/, (field) => reason("lease-field", field)],
  [/^prompt .* is outside the factory$/, () => reason("prompt-outside")],
  [/^prompt .* does not match its hash$/, () => reason("prompt-hash")],
  // the Devin adapter (runner/devin.ts)
  [/^Devin (GET|POST|DELETE) ([a-z/{}]+): (\d{3})$/, (method, call, status) => reason("devin-status", method, call, status)],
  [/^Devin (GET|POST|DELETE) ([a-z/{}]+): bad JSON$/, (method, call) => reason("devin-bad-json", method, call)],
  // GitHub API (runner/git.ts)
  [/^GitHub (GET|POST|PUT|PATCH|DELETE) ([^ ]+): (\d{3})$/, (method, path, status) => reason("github-status", method, path, status)],
  [/^GitHub: a pull request without a number$/, () => reason("github-no-number")],
];

function jobSecrets(d: JobDeps): string[] {
  return [d.modelToken, ...(d.githubTokens ? d.githubTokens() : [d.githubToken()])].filter((s) => s !== "");
}

function classifyCaught(rawCause: unknown): Reason {
  if (rawCause instanceof ReviewInvalid) return rawCause;
  const raw = rawCause instanceof Error ? rawCause.message : String(rawCause);
  const oneLine = raw.replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "").trim();

  for (const [pattern, format] of FIXED_STEP_PATTERNS) {
    const match = pattern.exec(oneLine);
    if (match !== null) return format(...match.slice(1));
  }

  const code = rawCause instanceof Error && "code" in rawCause && typeof rawCause.code === "string"
    ? rawCause.code.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32)
    : "";
  return code !== "" ? reason("step-error-code", code) : reason("step-error");
}

// The one-line reason of a failed step: a line of core/reasons.ts, never free
// text, with every secret scrubbed; `token` is the one that must not appear at all.
export function stepReason(step: BuildFailedStep, cause: Cause, secrets: readonly string[], token: string): ReasonLine {
  const r = "caught" in cause ? classifyCaught(cause.caught) : cause;
  const line = stepLine(step, { id: r.id, args: r.args.map((a) => (typeof a === "string" ? scrubSecrets(a, secrets) : a)) });
  return holdsToken(line, token) ? stepLine(step, reason("redacted")) : line;
}

function formatStepReason(d: JobDeps, e: StepFailed): ReasonLine {
  return stepReason(e.step, e.why, jobSecrets(d), d.modelToken);
}

function outcomeWithStepReason(d: JobDeps, e: StepFailed, reason: string): Outcome {
  // No session to report: the runner's own reason is the note.
  if (e.outcome === null) return { ok: false, note: reason, usage: null, result: null, failure: null };
  if (e.sentence !== null) return { ...e.outcome, note: e.sentence };
  if (!e.outcome.ok) return e.outcome;
  // Never slice a note that already holds the model token: truncating could
  // break an encoded token before sealed() inspects it.
  if (e.outcome.note !== null && holdsToken(e.outcome.note, d.modelToken)) return e.outcome;
  const note = e.outcome.note === null || e.outcome.note === ""
    ? reason
    : `${reason}\n\n${e.outcome.note}`;
  return { ...e.outcome, note: note.slice(0, NOTE_MAX) };
}

// ---------------------------------------------------------------- what the sandbox sees

// Names compare as a case-insensitive file system and git's HFS+ check see
// them, so `.GIT`, `.g‌it` or `.mcp.jſon` cannot pass for something else.
// NFKC folds `ſ` to `s`, which toLowerCase does not.
const IGNORABLE = /[‌-‏‪-‮⁪-⁯﻿]/g;
const parts = (rel: string) => rel.split("/").map((p) => p.replace(IGNORABLE, "").normalize("NFKC").toLowerCase());

// The repository's own configuration, which would make the agent run hooks or
// connect servers. Left out going in, ignored coming back.
const WITHHELD = new Set([".claude/settings.json", ".claude/settings.local.json", ".mcp.json"]);
// A review also leaves out every instruction file, so a change cannot
// instruct its own reviewer.
const INSTRUCTIONS = new Set([
  "claude.md", "claude.local.md", "agents.md", "agents.local.md", "agents.override.md",
  ".cursorrules", ".windsurfrules",
]);
const INSTRUCTION_DIRS = new Set([".claude", ".cursor"]);
const INSTRUCTION_PATHS = new Set([".github/copilot-instructions.md"]);

// prune: the guest's .git (the throwaway repo jobFiles makes, and anything
// the agent puts in it) is never brought back, so it is not shipped back:
// it would count against the Lima sandbox's archive bound for nothing.
export const keepBuild: Keep = Object.assign((rel: string) => {
  const p = parts(rel);
  return !p.includes(".git") && !WITHHELD.has(p.join("/"));
}, { prune: [".git"] });

export const keepReview: Keep = (rel) => {
  const p = parts(rel);
  const joined = p.join("/");
  return keepBuild(rel)
    && !p.some((seg) => INSTRUCTION_DIRS.has(seg))
    && !INSTRUCTIONS.has(p.at(-1)!)
    && !INSTRUCTION_PATHS.has(joined)
    && !joined.startsWith(".github/instructions/");
};

const all: Keep = () => true;

// ---------------------------------------------------------------- the job

// A result, or LeaseLost, at most `wall_s` + END_MS + JOB_TEARDOWN_MS after it began, whatever hangs.
// Every result but a leak's tells what the job's time went to (runner/work.ts).
export async function runJob(d: JobDeps): Promise<BuildResult | ReviewResult> {
  const startedAt = performance.now();
  const at: At = { step: "clone", outcome: null };
  const work = new WorkLog();
  const say = (l: string) => d.log?.(`runner: J${d.grant.job}: ${l}`);
  const limit = d.grant.inputs.limits.wall_s * 1000 + (d.endMs ?? END_MS);
  const r = await within(limit, d.teardownMs ?? JOB_TEARDOWN_MS, d.signal, say, (ending) => steps({ ...d, ending, startedAt, at, work }));
  if (r !== null) return withWork(r, work);
  if (d.signal.aborted) throw new LeaseLost();
  return withWork(sealed(d, failedResult(d, new StepFailed(at.step, { caught: timeOver() }, at.outcome))), work);
}

function withWork<R extends BuildResult | ReviewResult>(r: R, work: WorkLog): R {
  return r.leak ? r : { ...r, work: work.report() };
}

async function steps(d: Run): Promise<BuildResult | ReviewResult> {
  let sandbox: Sandbox | null = null;
  // A copy may still be writing into the sandbox: the destroy in `finally`,
  // after it, is the one that must succeed. Unhandled, a failure here would
  // end the runner.
  const kill = () => void sandbox?.destroy().catch(() => {});
  d.ending.addEventListener("abort", kill);
  const sandboxFor = async () => {
    sandbox = await timed(d, "sandbox-start", () => d.work.part("vm", () => d.sandboxes.create(d.ending)));
    if (d.ending.aborted) kill();
    return sandbox;
  };
  try {
    await mkdir(d.workDir, { recursive: true });
    return sealed(d, d.grant.kind === "build" ? await build(d, sandboxFor) : await review(d, sandboxFor));
  } finally {
    // The signal outlives the job: it joins the runner's stop.
    d.ending.removeEventListener("abort", kill);
    if (sandbox !== null) await timed(d, "sandbox-destroy", () => sandbox!.destroy());
    await rm(d.workDir, { recursive: true, force: true });
  }
}

// A step that ends after the lease is lost gives no result, however it ended.
// It starts no work after the loss either: the step before it ended in
// LeaseLost, and the first one begins with a git call, which refuses.
// One that the job's limit broke fails as that step, with the session's outcome if there is one.
async function step<T>(d: Run, name: BuildFailedStep, fn: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  d.at.step = name;
  try {
    const v = await fn();
    if (d.signal.aborted) throw new LeaseLost();
    return v;
  } catch (e) {
    if (d.signal.aborted) throw new LeaseLost();
    if (e instanceof StepFailed) throw e;
    throw d.ending.aborted ? new StepFailed(name, { caught: timeOver() }, d.at.outcome) : new StepFailed(name, { caught: e });
  } finally {
    timing(d, `step-${name}`, performance.now() - startedAt);
  }
}

async function build(d: Run, sandboxFor: () => Promise<Sandbox>): Promise<BuildResult> {
  const { inputs, head_at_lease, main_sha } = d.grant;
  const git = hostGit(d);
  try {
    const { sandbox, fill, before, markers, base } = await step(d, "clone", async () => {
      const fill = await promptFill(d, d.config.models.effort);
      const first = await timed(d, "clone-git", () => d.work.part("clone", async () => {
        await git.clone();
        // A new PR starts from the main this clone fetched. An existing one
        // from exactly the head the lease saw.
        let start: string;
        if (inputs.pr_number === null) start = await fetchedMain(d, git, main_sha);
        else await git.need((start = need(head_at_lease, "head_at_lease")));
        await git.run(["checkout", "-q", "--no-track", "-B", inputs.branch, start]);
        return inputs.pr_number === null ? start : null;
      }));
      const merged = inputs.context.cause === "conflict" ? await fetchedMain(d, git, inputs.context.main_sha) : null;
      const markers = merged === null ? null : await mergeMain(git, merged);
      const before = await manifest(git.dir, keepBuild);
      const sandbox = await sandboxFor();
      await timed(d, "copy-in", () => sandbox.copyIn(git.dir, sandbox.work, keepBuild));
      const context = markers === null ? inputs.context : { ...inputs.context, main_sha: merged, conflicts: markers.conflicts };
      const files: Record<string, string> = {
        "ticket.md": ticketText(inputs),
        "context.json": JSON.stringify(context, null, 2),
      };
      if (inputs.context.cause === "ci-failed") {
        files["ci-logs.txt"] = await ciLogsText(d, inputs.context.runs);
      }
      await timed(d, "copy-inputs", () => jobFiles(d, sandbox, files));
      // The main this build is based on, for the report: the one a conflict build
      // merged, or the one a first build started from; null if it kept the ticket's head.
      const base = merged ?? first;
      return { sandbox, fill, before, markers, base };
    });

    const { outcome, changed } = await step(d, "model", async () => {
      const outcome = await timed(d, "model-session", () => session(d, sandbox, d.config.agent.build, fill));
      const out = join(d.workDir, "out");
      // The guest wrote what comes back: an archive it broke is the session's failure.
      // Prune git-ignored, untracked paths decided by the host's base-commit rules
      // before tar runs in the guest so ignored directories (e.g. node_modules)
      // never count against the VM archive bound.
      await timed(d, "copy-out", async () => {
        const copyKeep = await buildCopyOutKeep(git, sandbox);
        await sandbox.copyOut(sandbox.work, out, copyKeep);
      }).catch((e: unknown) => {
        throw new StepFailed("model", { caught: e }, outcome);
      });
      // copyOut refuses a link; this refuses anything but a directory, before
      // anything reads `out`.
      if ((await lstat(out).catch(() => null))?.isDirectory() !== true) {
        throw new StepFailed("model", { caught: Object.assign(new Error("the work directory came back as no directory"), { code: "ENOTDIR" }) }, outcome);
      }
      const { max_files, max_bytes } = inputs.limits;
      // `git.dir` still holds the tree before the session: what each changed file adds.
      const added = await addedSizes(git.dir, before, out, await manifest(out, keepBuild), max_bytes);
      await clearKept(git.dir, keepBuild);
      await copyTree(out, git.dir, keepBuild);
      const ignored = await ignoredPaths(git);
      const after = await manifest(git.dir, (rel) => keepBuild(rel) && !ignored.has(rel));
      if (await treeHoldsToken(git.dir, before, after, d.modelToken) || holdsToken(outcome.note ?? "", d.modelToken)) {
        throw new StepFailed("model", reason("token"), outcome, true);
      }
      const changed = changes(before, after, added);
      if (changed.files > max_files || changed.bytes > max_bytes) {
        throw new StepFailed("model", reason("too-big", changed.files, changed.bytes), outcome);
      }
      // After the size check. It counts what the change adds, so a changed file read
      // here may be larger than the limit, as it was before the session; what came
      // back from the VM is bounded by copyOut's archive bound, as before.
      if (markers !== null && (await markersLeft(git.dir, markers, before, after))) {
        throw new StepFailed("model", reason("markers"), outcome, false, SENTENCES.markers);
      }
      return { outcome, changed };
    });
    const hasMerge = inputs.context.cause === "conflict" && (await hasMergeHead(git));
    if (changed.files === 0 && !hasMerge) return { ...buildResult(inputs, null, null, outcome), base };

    return await step(d, "push", async () => {
      try {
        await git.run(["add", "-A"]);
      } catch (e) {
        if (hasMerge && (await hasUnmerged(git))) {
          throw new StepFailed("push", reason("unresolved"), outcome, false, SENTENCES.unresolved);
        }
        throw e;
      }
      if (hasMerge && (await hasUnmerged(git))) {
        throw new StepFailed("push", reason("unresolved"), outcome, false, SENTENCES.unresolved);
      }
      const t = inputs.ticket;
      await git.run(["commit", "-q", "-F", "-"], commitMessage(t, d.grant.job));
      const sha = (await git.run(["rev-parse", "HEAD"])).trim();
      // A ticket with no PR yet has nothing to protect: the branch is the
      // factory's own, and an earlier lease may have pushed to it and died.
      try {
        await git.push(sha, inputs.branch, inputs.pr_number === null ? null : need(head_at_lease, "head_at_lease"));
      } catch (e) {
        if (isWorkflowPushRefusal(e)) throw new StepFailed("workflow", { caught: e }, outcome, false, SENTENCES.workflow);
        throw e;
      }
      const pr = inputs.pr_number ?? (await d.pulls.findOrOpen(inputs.branch, `T${t.id}: ${firstLine(t.title)}`));
      return { ...buildResult(inputs, sha, pr, outcome), base };
    });
  } catch (e) {
    if (!(e instanceof StepFailed)) throw e;
    return failedResult(d, e) as BuildResult;
  }
}

// Checks out the head a review is of. Its base, where the branch left main, and its diff from there: what a finding may point into.
export async function reviewDiff(git: Git, main_sha: string, head: string): Promise<{ base: string; diff: string }> {
  await git.need(head);
  await git.need(main_sha);
  await git.run(["checkout", "-q", "--detach", head]);
  const base = (await git.run(["merge-base", main_sha, head])).trim();
  // Paths as they are, so a finding can name a file with a non-ASCII name.
  return { base, diff: await git.run(["-c", "core.quotePath=false", "diff", base, head]) };
}

async function review(d: Run, sandboxFor: () => Promise<Sandbox>): Promise<ReviewResult> {
  const { inputs, main_sha } = d.grant;
  const sha = d.grant.head_at_lease ?? "";
  const git = hostGit(d);
  try {
    const { sandbox, fill, lines } = await step(d, "clone", async () => {
      const fill = await promptFill(d, d.config.models.effort);
      const head = need(d.grant.head_at_lease, "head_at_lease");
      const { diff } = await d.work.part("clone", async () => {
        await git.clone();
        return reviewDiff(git, main_sha, head);
      });
      const sandbox = await sandboxFor();
      await sandbox.copyIn(git.dir, sandbox.work, keepReview);
      await jobFiles(d, sandbox, { "ticket.md": ticketText(inputs), "diff.patch": diff });
      return { sandbox, fill, lines: changedLines(diff) };
    });

    return await step(d, "model", async () => {
      const outcome = await session(d, sandbox, d.config.agent.review, fill);
      const file = join(d.workDir, "review.json");
      // The file alone: a directory there comes out empty.
      const text = await sandbox.copyOut(join(sandbox.job, "review.json"), file, () => false, REVIEW_MAX)
        .then(() => readRegular(file, REVIEW_MAX)).catch(() => null);
      const verdict = text === null ? { invalid: reason("review-file") } : parseReview(text, lines);
      if ("invalid" in verdict) throw new StepFailed("model", verdict.invalid, outcome);
      return { sha, ...verdict, failed_step: null, note: outcome.note, usage: outcome.usage, leak: false };
    });
  } catch (e) {
    if (!(e instanceof StepFailed)) throw e;
    return failedResult(d, e) as ReviewResult;
  }
}

// The result of a job whose step `e` failed.
function failedResult(d: JobDeps, e: StepFailed): BuildResult | ReviewResult {
  const { step } = e;
  if (d.grant.kind === "review" && (step === "push" || step === "workflow")) throw e; // a review pushes nothing
  const reason = formatStepReason(d, e);
  d.log?.(`runner: J${d.grant.job}: step failed: ${reason}`);
  const outcome = outcomeWithStepReason(d, e, reason);
  if (d.grant.kind === "build" || step === "push" || step === "workflow") {
    return { ...buildResult(d.grant.inputs, null, null, outcome), failed_step: step, ...(e.leak ? LEAKED : {}) };
  }
  const sha = d.grant.head_at_lease ?? "";
  return { sha, verdict: null, findings: [], failed_step: step, note: outcome.note, usage: outcome.usage, leak: false };
}

// ---------------------------------------------------------------- steps

function hostGit(d: Run): Git {
  return new Git(join(d.workDir, "clone"), { url: d.gitUrl, token: d.githubToken, signal: d.ending, timeoutMs: GIT_TIMEOUT_MS });
}

// The main this clone fetched, or `known` (from the lease) when git's main is
// behind it: the safe choice when git lags, not a proven one.
async function fetchedMain(d: JobDeps, git: Git, known: string): Promise<string> {
  const { sha, lags } = await git.main(d.config.repo.main, known);
  if (lags) d.log?.(`runner: J${d.grant.job}: git's main is behind the one the lease names; using ${sha}`);
  return sha;
}

function need(sha: string | null, what: string): string {
  if (sha === null) throw new Error(`the lease has no ${what}`);
  return sha;
}

// The prompt file, word for word, checked against the hash the job recorded.
async function promptFill(d: JobDeps, effort: string): Promise<Fill> {
  const { file, hash } = d.grant.inputs.prompt;
  const rel = normalize(file);
  if (rel.startsWith("..")) throw new Error(`prompt ${file} is outside the factory`);
  const text = await readFile(join(d.promptRoot, rel), "utf8");
  if (createHash("sha256").update(text).digest("hex") !== hash) throw new Error(`prompt ${file} does not match its hash`);
  const { model, limits } = d.grant.inputs;
  return { "{prompt}": text, "{model}": model, "{effort}": effort, "{max_turns}": String(limits.max_turns) };
}

const UNMERGED_KINDS: Record<string, string> = {
  UU: "both modified",
  DU: "deleted by us",
  UD: "deleted by them",
  AA: "added by both",
  DD: "deleted by both",
  AU: "added by us",
  UA: "added by them",
};

// Main merged in, with any conflict markers left in the tree for the agent.
// Returns the files git wrote markers into (for `markersLeft`) and every
// unmerged path with its conflict kind (for `../job/context.json`).
async function mergeMain(git: Git, main: string): Promise<Markers> {
  await git.need(main);
  await git.run(["merge", "-q", "--no-commit", "--no-ff", main]).catch(() => {});
  await git.run(["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
  const conflicts: ConflictEntry[] = [];
  const status = (await git.run(["status", "--porcelain=v1", "-z"])).split("\0");
  for (let i = 0; i < status.length; i++) {
    const entry = status[i]!;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") i++;
    const kind = UNMERGED_KINDS[xy];
    if (kind !== undefined) conflicts.push({ path, kind });
  }
  const unmerged = (await git.run(["diff", "--name-only", "--diff-filter=U", "-z"])).split("\0").filter((p) => p !== "");
  const label = theirs(main);
  const files = new Map<string, RegExp>();
  // Each path, then the attribute's name and its value: `unspecified`, or the size.
  const attr = (await git.run(["check-attr", "-z", "--stdin", "conflict-marker-size"], unmerged.map((p) => `${p}\0`).join(""))).split("\0");
  for (let i = 0; i + 2 < attr.length; i += 3) {
    const size = Number.parseInt(attr[i + 2]!, 10);
    if (label.test((await regularText(git.dir, attr[i]!)) ?? "")) files.set(attr[i]!, marker(size > 0 ? size : 7));
  }
  return { label, files, conflicts };
}

async function hasMergeHead(git: Git): Promise<boolean> {
  return git.run(["rev-parse", "-q", "--verify", "MERGE_HEAD"]).then(() => true, () => false);
}

async function hasUnmerged(git: Git): Promise<boolean> {
  return (await git.run(["ls-files", "-u"])).length > 0;
}

// Writes the job's data files into the sandbox, and gives the sandbox's tree
// its own throwaway git so the agent can use git inside.
async function jobFiles(d: JobDeps, sandbox: Sandbox, files: Record<string, string>): Promise<void> {
  const dir = join(d.workDir, "job");
  await mkdir(dir);
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  await sandbox.copyIn(dir, sandbox.job, all);
  const init = "git init -q && git add -A && git -c user.name=sandbox -c user.email=sandbox@sandbox.invalid commit -q --allow-empty -m base";
  const r = await sandbox.exec(["sh", "-c", init], {
    cwd: sandbox.work, env: { PATH: sandbox.path, HOME: sandbox.home, LANG: "C.UTF-8" }, timeoutMs: 300_000,
  });
  if (r.code !== 0) throw new Error("the sandbox's git init failed");
}

// The session keeps its whole `wall_s` if what came before took up to START_MS;
// the rest comes off it. With less than half of `wall_s` left there is none, and
// the job fails in `clone`: a slow machine is not the ticket's fault.
// A failed session is followed by the probe, in a fresh sandbox (account.ts).
// The session's own is destroyed first: nothing more runs there, and one
// machine at a time. The probe gets what is left of the job's time, and is not
// started with less than PROBE_MIN_MS. A probe that could not run, or was not
// started, says nothing: `model`.
async function session(d: Run, sandbox: Sandbox, template: readonly string[], fill: Fill): Promise<Outcome> {
  const wallMs = d.grant.inputs.limits.wall_s * 1000;
  const limitMs = Math.floor(Math.min(wallMs, wallMs + (d.startMs ?? START_MS) - (performance.now() - d.startedAt)));
  if (limitMs < wallMs / 2) throw new StepFailed("clone", { caught: timeOver() });
  const outcome = await d.work.part("session", () => runAgent(
    sandbox,
    template,
    fill,
    d.modelToken,
    limitMs,
    (name, ms) => timing(d, `command-est-${name}`, ms),
    (command, ms, ended, exit) => {
      longCommand(d, command, ms, ended);
      d.work.command(command, ms, ended, exit, d.workCommandMs);
    },
    d.grant.kind === "review" ? REVIEW_BASH : BUILD_BASH,
    () => jobSecrets(d),
  ));
  d.at.outcome = outcome;
  if (outcome.ok) return outcome;
  if (outcome.failure !== null) d.log?.(`runner: J${d.grant.job}: ${outcome.failure}`);
  // After a lost lease the probe makes nothing, and step() gives no result.
  await sandbox.destroy().catch(() => {});
  const leftMs = wallMs + (d.endMs ?? END_MS) - (performance.now() - d.startedAt);
  if (leftMs < (d.probeMinMs ?? PROBE_MIN_MS)) {
    d.log?.(`runner: J${d.grant.job}: no probe: ${Math.max(0, Math.floor(leftMs / 1000))} s are left of the job's time`);
    throw new StepFailed("model", reason("session-failed"), outcome);
  }
  const account = await probe(d.sandboxes, d.config, d.grant.inputs.model, d.modelToken, d.log ?? (() => {}), d.ending);
  throw new StepFailed(account === false ? "account" : "model", reason("session-failed"), outcome);
}

async function timed<T>(d: JobDeps, name: string, fn: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  try {
    return await fn();
  } finally {
    timing(d, name, performance.now() - startedAt);
  }
}

function timing(d: JobDeps, name: string, ms: number): void {
  try {
    d.log?.(`runner: J${d.grant.job}: timing ${name} ${Math.round(Math.max(0, ms))} ms`);
  } catch {
    // Timing must not change a job's result.
  }
}

// A command that ran long is named in the runner's log only, never in a result.
function longCommand(d: JobDeps, command: string, ms: number, ended: boolean): void {
  try {
    if (ms < (d.longCommandMs ?? LONG_COMMAND_MS)) return;
    const words = commandWords(command, jobSecrets(d), d.modelToken);
    d.log?.(`runner: J${d.grant.job}: long command, ${Math.round(ms / 1000)} s${ended ? "" : ", unfinished"}: ${words}`);
  } catch {
    // The log must not change a job's result.
  }
}

// The last search before a result leaves: a note or a finding holding the
// token is not sent, and the job fails as `model`.
function sealed<R extends BuildResult | ReviewResult>(d: JobDeps, r: R): R {
  const findings = "findings" in r ? r.findings.map((f) => `${f.path}\n${f.text}`) : [];
  if (![r.note ?? "", ...findings].some((t) => holdsToken(t, d.modelToken))) return r;
  d.log?.(`runner: J${d.grant.job}: the model token is in the session's output; it is not sent`);
  if ("findings" in r) return { ...r, verdict: null, findings: [], ...LEAKED };
  // A leak reports no base: the server refuses one with a commit there.
  const { base: _base, ...rest } = r;
  return { ...rest, ...LEAKED } as R;
}

// The paths, link targets and contents of every file the session added or changed.
async function treeHoldsToken(root: string, before: Map<string, Entry>, after: Map<string, Entry>, token: string): Promise<boolean> {
  for (const [rel, e] of after) {
    if (before.get(rel)?.id === e.id) continue;
    if (holdsToken(rel, token) || holdsToken(e.id, token)) return true;
    if (e.id.startsWith("link:")) continue;
    if (holdsToken(await readFile(join(root, rel)), token)) return true;
  }
  return false;
}

export const CI_LOG_MAX_BYTES = 64 * 1024;
const CI_LOG_MAX_RUNS = 32;

// Fetches the tail of each failing job's log for a `ci-failed` build. Never
// fails the job if GitHub cannot be reached, bounds total time and size, and
// scrubs secrets before trimming.
export async function ciLogsText(
  d: Pick<JobDeps, "pulls" | "modelToken" | "githubToken" | "githubTokens" | "signal" | "logTimeoutMs">,
  runs: readonly number[],
  maxBytes: number = CI_LOG_MAX_BYTES,
): Promise<string> {
  if (d.pulls.jobLog === undefined) {
    return "CI logs could not be fetched: log fetching is not configured.\n";
  }
  if (runs.length === 0) {
    return "CI logs could not be fetched: no failing runs recorded.\n";
  }
  const timeoutMs = d.logTimeoutMs ?? CI_LOG_DEFAULT_TIMEOUT_MS;
  const totalTimeout = AbortSignal.timeout(timeoutMs);
  const fetchSignal = AbortSignal.any([d.signal, totalTimeout]);
  const selected = runs.slice(0, CI_LOG_MAX_RUNS);
  const headers = selected.map((id) => `=== run ${id} ===\n`);
  const overhead = headers.reduce((sum, h) => sum + Buffer.byteLength(h, "utf8"), 0) + (selected.length - 1) * 2 + 1;
  const perRun = Math.max(0, Math.floor((maxBytes - overhead) / selected.length));
  const secrets = () => [d.modelToken, ...(d.githubTokens ? d.githubTokens() : [d.githubToken()])];
  const parts: string[] = [];
  for (let i = 0; i < selected.length; i++) {
    if (d.signal.aborted) break;
    const id = selected[i]!;
    const header = headers[i]!;
    if (totalTimeout.aborted) {
      parts.push(`${header}${tailUtf8("Could not fetch CI log (timed out).", perRun)}`);
      continue;
    }
    try {
      const raw = await d.pulls.jobLog(id, {
        signal: fetchSignal,
        timeoutMs,
        tailBytes: perRun,
        secrets: secrets(),
      });
      const scrubbed = scrubSecrets(raw, secrets());
      parts.push(`${header}${tailUtf8(scrubbed, perRun)}`);
    } catch (e) {
      if (d.signal.aborted) break;
      const reason = e instanceof JobLogError
        ? e.message
        : totalTimeout.aborted ? "timed out" : "unavailable";
      parts.push(`${header}${tailUtf8(`Could not fetch CI log (${reason}).`, perRun)}`);
    }
  }
  if (parts.length === 0) return "";
  return tailUtf8(`${parts.join("\n\n")}\n`, maxBytes);
}

function ticketText(inputs: JobInputs): string {
  return `# T${inputs.ticket.id}: ${inputs.ticket.title}\n\n${inputs.ticket.body}\n`;
}

export function firstLine(s: string): string {
  return s.split("\n")[0]!.trim();
}

// The factory's commit message: the ticket's title, number and the job, then
// each whole line of the ticket's body that is `Changes test: <path>`, for CI.
// It is public, so it is scrubbed by the server's rule.
export function commitMessage(ticket: JobInputs["ticket"], job: number): string {
  const tests = ticket.body.match(/^Changes test: \S+$/gm) ?? [];
  return scrubText(`T${ticket.id}: ${firstLine(ticket.title)}\n\nTicket: T${ticket.id}\nJob: J${job}\n${tests.map((l) => `${l}\n`).join("")}`);
}

function buildResult(inputs: JobInputs, pushed: string | null, pr: number | null, o: Outcome | null): BuildResult {
  return { pushed, pr_number: pr ?? inputs.pr_number, failed_step: null, note: o?.note ?? null, usage: o?.usage ?? null, leak: false };
}

// ---------------------------------------------------------------- trees

interface Entry {
  id: string;
  size: number;
}

export async function manifest(root: string, keep: Keep, rel = "", out = new Map<string, Entry>()): Promise<Map<string, Entry>> {
  for (const name of await readdir(join(root, rel))) {
    const r = rel === "" ? name : `${rel}/${name}`;
    if (!keep(r)) continue;
    const p = join(root, r);
    const st = await lstat(p);
    if (st.isDirectory()) await manifest(root, keep, r, out);
    else if (st.isSymbolicLink()) {
      const target = await readlink(p);
      out.set(r, { id: `link:${target}`, size: Buffer.byteLength(target) });
    } else if (st.isFile()) {
      const hash = createHash("sha256").update(await readFile(p)).digest("hex");
      out.set(r, { id: `${st.mode & 0o111 ? "exec" : "file"}:${hash}`, size: st.size });
    }
  }
  return out;
}

// Files added, changed or removed, and the bytes of what was added or changed:
// `added`'s count for a path it holds, the whole size for any other.
export function changes(before: Map<string, Entry>, after: Map<string, Entry>, added: Map<string, number>): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  for (const [r, e] of after) {
    if (before.get(r)?.id !== e.id) {
      files++;
      bytes += added.get(r) ?? e.size;
    }
  }
  for (const r of before.keys()) if (!after.has(r)) files++;
  return { files, bytes };
}

// For each path a regular file both before (in `root`) and after (in `out`),
// the bytes its change adds: nothing if its contents are the same (its mode
// alone changed), `addedBytes` if not. A file that grew by more than
// `max_bytes` is not read: it counts whole, which is over the limit anyway.
export async function addedSizes(root: string, before: Map<string, Entry>, out: string, now: Map<string, Entry>, max_bytes: number): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  for (const [r, e] of now) {
    const was = before.get(r);
    if (was === undefined || was.id === e.id || !regular(was) || !regular(e)) continue;
    if (e.size - was.size > max_bytes) continue;
    sizes.set(r, hashOf(was) === hashOf(e) ? 0 : addedBytes(await readFile(join(root, r)), await readFile(join(out, r))));
  }
  return sizes;
}

const regular = (e: Entry) => e.id.startsWith("file:") || e.id.startsWith("exec:");
const hashOf = (e: Entry) => e.id.slice(e.id.indexOf(":") + 1);

// Removes every kept entry of the host's tree, leaving `.git` and the
// withheld files, so the copy that comes back replaces it exactly.
async function clearKept(root: string, keep: Keep, rel = ""): Promise<void> {
  for (const name of await readdir(join(root, rel))) {
    const r = rel === "" ? name : `${rel}/${name}`;
    if (!keep(r)) continue;
    const p = join(root, r);
    if ((await lstat(p)).isDirectory()) {
      await clearKept(root, keep, r);
      await rmdir(p).catch(() => {}); // still holds a withheld file
    } else await rm(p);
  }
}

export const REVIEW_MAX = 1 << 20;

export async function readRegular(file: string, max: number): Promise<string> {
  const f = await open(file, C.O_RDONLY | C.O_NOFOLLOW);
  try {
    const st = await f.stat();
    // A directory fails the read; a link the open. A FIFO the copy skipped.
    if (st.size > max) throw new Error(`${file} is over ${max} bytes`);
    return await f.readFile("utf8");
  } finally {
    await f.close();
  }
}

// Untracked files and wholly-ignored directories git's own ignore rules skip.
async function ignoredPaths(git: Git): Promise<Set<string>> {
  const out = await git.run(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  const ignored = new Set<string>();
  for (const entry of out.split("\0")) {
    if (entry === "") continue;
    ignored.add(entry.endsWith("/") ? entry.slice(0, -1) : entry);
  }
  return ignored;
}

const PRUNE_MAX_DEPTH = 6;
const PRUNE_MAX_DIRS = 500;
const PRUNE_MAX_PATHS = 200;

// Walks the guest work tree level by level without descending into ignored
// directories, deciding every prune with the host's base-commit checkout
// (`git ls-files` for tracked paths, `git check-ignore --no-index` for the
// base commit's ignore rules). Tracked paths and their ancestors are never
// pruned; guest .gitignore changes decide nothing here.
export async function buildCopyOutKeep(git: Git, sandbox: Sandbox): Promise<Keep> {
  if (!sandbox.listDirs) return keepBuild;
  const tracked = new Set(
    (await git.run(["ls-files", "-z"])).split("\0").filter((p) => p !== ""),
  );
  const trackedAncestors = new Set<string>();
  for (const p of tracked) {
    const segs = p.split("/");
    for (let i = 1; i < segs.length; i++) trackedAncestors.add(segs.slice(0, i).join("/"));
  }

  const pruned: string[] = [];
  let frontier: string[] = [""];
  let visitedDirs = 0;

  for (let depth = 0; depth < PRUNE_MAX_DEPTH && frontier.length > 0 && pruned.length < PRUNE_MAX_PATHS; depth++) {
    let entries;
    try {
      entries = await sandbox.listDirs(sandbox.work, frontier);
    } catch {
      // Pre-pruning is best-effort (e.g. a directory listing over SSH_OUTPUT_MAX):
      // stop walking and still attempt copyOut with whatever paths were already pruned.
      break;
    }
    const candidates: { path: string; dir: boolean; query: string }[] = [];
    const nextFrontier: string[] = [];

    for (const entry of entries) {
      if (!keepBuild(entry.path)) continue;
      if (tracked.has(entry.path)) continue;
      if (trackedAncestors.has(entry.path)) {
        if (entry.dir && visitedDirs < PRUNE_MAX_DIRS) {
          visitedDirs++;
          nextFrontier.push(entry.path);
        }
        continue;
      }
      candidates.push({
        path: entry.path,
        dir: entry.dir,
        query: entry.dir ? `${entry.path}/` : entry.path,
      });
    }

    if (candidates.length > 0) {
      const ignored = await git.checkIgnored(candidates.map((c) => c.query));
      for (const c of candidates) {
        if (ignored.has(c.query)) {
          if (pruned.length < PRUNE_MAX_PATHS) pruned.push(c.path);
        } else if (c.dir && visitedDirs < PRUNE_MAX_DIRS) {
          visitedDirs++;
          nextFrontier.push(c.path);
        }
      }
    }

    frontier = nextFrontier;
  }

  if (pruned.length === 0) return keepBuild;
  const prunedSet = new Set(pruned);
  const isPruned = (rel: string): boolean => {
    let cur = rel;
    for (;;) {
      if (prunedSet.has(cur)) return true;
      const slash = cur.lastIndexOf("/");
      if (slash < 0) return false;
      cur = cur.slice(0, slash);
    }
  };
  return Object.assign(
    (rel: string) => keepBuild(rel) && !isPruned(rel),
    { ...(keepBuild.prune === undefined ? {} : { prune: keepBuild.prune }), prunePaths: pruned },
  );
}

// ---------------------------------------------------------------- conflict markers

// Git writes a conflict as `<<<<<<< HEAD`, `=======` and `>>>>>>> <main>`, each
// at the start of a line, its run as long as the path's conflict-marker-size
// attribute (7 by default), then a space or the line's end: LF, CRLF or EOF. A
// conflicted file is one git left unmerged and wrote main's label into: never
// a binary file, a link or a submodule, which git does not mark. It is
// resolved when it holds no `<<<<<<<` or `>>>>>>>` line of its size, or is
// gone. `=======` alone is not counted: it is also a heading's underline.
// Main's label in any other file the session changed is a conflict it moved
// there. A Markdown quote of main's SHA at a line's start (`> <main>`) looks
// the same and is refused too: accepted, as no build needs to write one. A
// resolution that drops main's side holds no marker: that is the review's.
// The note of a build refused for its markers, in place of the session's own,
// which may claim the conflict was resolved.
export const MARKERS_NOTE = SENTENCES.markers;
export const UNRESOLVED_MERGE_NOTE = SENTENCES.unresolved;

interface ConflictEntry {
  path: string;
  kind: string;
}

interface Markers {
  label: RegExp;
  files: Map<string, RegExp>;
  conflicts: ConflictEntry[];
}

const marker = (size: number) => new RegExp(`(?:^|\\n)(?:<{${size}}|>{${size}})(?:[ \\r\\n]|$)`);
const theirs = (main: string) => new RegExp(`(?:^|\\n)>+ ${main}`);

// The file's bytes one to one as text, or null if it is not a regular file
// inside the tree: no part of its path may be a link.
async function regularText(root: string, rel: string): Promise<string | null> {
  const segs = rel.split("/");
  for (let i = 1; i <= segs.length; i++) {
    const st = await lstat(join(root, ...segs.slice(0, i))).catch(() => null);
    if (st === null || st.isSymbolicLink()) return null;
    if (i === segs.length && st.isFile()) return (await readFile(join(root, rel))).toString("latin1");
  }
  return null;
}

async function markersLeft(root: string, m: Markers, before: Map<string, Entry>, after: Map<string, Entry>): Promise<boolean> {
  const paths = new Set(m.files.keys());
  for (const [rel, e] of after) if (before.get(rel)?.id !== e.id) paths.add(rel);
  for (const rel of paths) {
    const text = await regularText(root, rel);
    if (text !== null && (m.label.test(text) || (m.files.get(rel)?.test(text) ?? false))) return true;
  }
  return false;
}

// ---------------------------------------------------------------- the review file

import { changedLines } from "../core/diff.ts";
export { changedLines };

const FINDING_TEXT_MAX = 2000;

// The review, or the first rule it broke; a finding is numbered from 1.
export function parseReview(text: string, lines: Map<string, Set<number>>): { verdict: Verdict; findings: Finding[] } | { invalid: Reason } {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { invalid: reason("review-json") };
  }
  if (!exactKeys(v, ["verdict", "findings"])) return { invalid: reason("review-keys") };
  const { verdict, findings } = v as { verdict: unknown; findings: unknown };
  if (!(VERDICTS as readonly unknown[]).includes(verdict)) return { invalid: reason("review-verdict") };
  if (!Array.isArray(findings)) return { invalid: reason("review-findings") };
  if (verdict === "changes" && findings.length === 0) return { invalid: reason("review-no-finding") };
  if (findings.length > FINDINGS_MAX) return { invalid: reason("review-invalid") }; // the one rule reported with no rule named
  for (const [i, f] of findings.entries()) {
    const n = i + 1;
    if (!exactKeys(f, ["path", "line", "text"])) return { invalid: reason("review-finding-keys", n) };
    const { path, line, text } = f as { path: unknown; line: unknown; text: unknown };
    if (typeof path !== "string" || (line !== null && typeof line !== "number") || typeof text !== "string") {
      return { invalid: reason("review-finding-types", n) };
    }
    if (text === "" || text.length > FINDING_TEXT_MAX) return { invalid: reason("review-finding-text", n) };
    if (!lines.has(path)) return { invalid: reason("review-finding-path", n) };
    if (line !== null && !lines.get(path)!.has(line)) return { invalid: reason("review-finding-line", n) };
  }
  return { verdict: verdict as Verdict, findings: findings as Finding[] };
}

export function exactKeys(v: unknown, keys: string[]): boolean {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => own.includes(k));
}
