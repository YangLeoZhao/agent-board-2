// The Devin adapter's job: the runner with a different middle step (issue #338).
// The lease, the heartbeat and the report are the runner's (main.ts leaseOnce);
// git, the pull request and the one-line reasons are job.ts's and git.ts's.
// In the middle, Devin works in a session started through his API, on a
// scratch branch `factory-devin/<name>/T<ticket>-j<job>` made at the job's starting commit.
// Devin holds no factory credential and never sees the lease's GitHub token.
// Nothing he says is a fact: the adapter reads from GitHub what he pushed,
// checks it as the runner checks its model's change, and only then
// fast-forwards the ticket's branch. Every path ends the session and deletes
// the scratch branch; a restart ends the sessions it left (endStray) and the
// next job deletes the scratch branches of exactly that form.
//
// failed_step: `clone` is anything before the session, `account` a session
// Devin's account cannot run (the API refuses the key, or the session errs or
// is suspended for usage or credits) or a build's session it cannot end, `model` the session and what it pushed,
// `workflow` a change under .github/workflows/, `push` the hand-in.

import { execFile } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { reason, SENTENCES, type ReasonLine } from "../core/reasons.ts";
import { VERDICTS, type BuildFailedStep, type BuildResult, type Config, type JobInputs, type LeaseGrant, type ReviewResult } from "../core/types.ts";
import { holdsToken, LEAKED } from "./account.ts";
import { addedBytes } from "./added.ts";
import { NOTE_MAX } from "./agent.ts";
import { Git, GIT_TIMEOUT_MS, scrubSecrets, type PullRequests } from "./git.ts";
import { causeMessage, changedLines, ciLogsText, commitMessage, END_MS, firstLine, isWorkflowPushRefusal, JOB_TEARDOWN_MS, keepBuild, LeaseLost, MARKERS_NOTE, parseReview, reviewDiff, START_MS, stepReason, timeOver, type Cause } from "./job.ts";
import { sleep } from "./main.ts";
import { within } from "./timers.ts";

// ---------------------------------------------------------------- the API (docs.devin.ai, v3)

export interface DevinSession {
  session_id: string;
  url: string;
  status: string; // new claimed running exit error suspended resuming
  status_detail: string | null;
  structured_output: Record<string, unknown> | null;
  tags: string[];
}

// Its message names the call by a fixed label and the HTTP status, nothing else.
export class DevinApiError extends Error {
  readonly status: number;
  constructor(method: string, label: string, status: number) {
    super(`Devin ${method} ${label}: ${status}`);
    this.status = status;
  }
}

const DEVIN_TIMEOUT_MS = 30_000;
const LIST_PAGES = 10;

export class DevinApi {
  private readonly base: string;
  private readonly key: string;
  private readonly timeoutMs: number;
  constructor(api: string, org: string, key: string, timeoutMs = DEVIN_TIMEOUT_MS) {
    this.base = `${api}/v3/organizations/${encodeURIComponent(org)}/sessions`;
    this.key = key;
    this.timeoutMs = timeoutMs;
  }

  create(body: object): Promise<DevinSession> {
    return this.call("POST", "", "sessions", body).then(session);
  }

  get(id: string): Promise<DevinSession> {
    return this.call("GET", `/${encodeURIComponent(id)}`, "sessions/{id}").then(session);
  }

  // Terminates the session. One already gone is ended.
  async end(id: string): Promise<void> {
    try {
      await this.call("DELETE", `/${encodeURIComponent(id)}`, "sessions/{id}");
    } catch (e) {
      if (!(e instanceof DevinApiError && (e.status === 404 || e.status === 410))) throw e;
    }
  }

  async message(id: string, text: string): Promise<void> {
    await this.call("POST", `/${encodeURIComponent(id)}/messages`, "sessions/{id}/messages", { message: text });
  }

  // Devin's last message, or null.
  async lastMessage(id: string): Promise<string | null> {
    let last: string | null = null;
    let after: string | null = null;
    for (let page = 0; page < LIST_PAGES; page++) {
      const q = `?first=200${after === null ? "" : `&after=${encodeURIComponent(after)}`}`;
      const r = (await this.call("GET", `/${encodeURIComponent(id)}/messages${q}`, "sessions/{id}/messages")) as Page;
      for (const m of Array.isArray(r?.items) ? r.items : []) {
        const { source, message } = (m ?? {}) as { source?: unknown; message?: unknown };
        if (source === "devin" && typeof message === "string") last = message;
      }
      if (r?.has_next_page !== true || typeof r.end_cursor !== "string") break;
      after = r.end_cursor;
    }
    return last;
  }

  // The sessions carrying `tag`. The filter is checked here too.
  // `cutShort` is called when the last allowed page says there are more.
  async list(tag: string, cutShort: () => void = () => {}): Promise<DevinSession[]> {
    const out: DevinSession[] = [];
    let after: string | null = null;
    for (let page = 0; page < LIST_PAGES; page++) {
      const q = `?first=200&tags=${encodeURIComponent(tag)}${after === null ? "" : `&after=${encodeURIComponent(after)}`}`;
      const r = (await this.call("GET", q, "sessions")) as Page;
      for (const s of Array.isArray(r?.items) ? r.items : []) {
        const parsed = session(s);
        if (parsed.tags.includes(tag)) out.push(parsed);
      }
      if (r?.has_next_page !== true || typeof r.end_cursor !== "string") break;
      if (page === LIST_PAGES - 1) cutShort();
      after = r.end_cursor;
    }
    return out;
  }

  private async call(method: string, path: string, label: string, body?: object): Promise<unknown> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // The key goes nowhere else: a redirect is a 3xx, refused below. Not "error": on Node 22
      // an answer that stalls after its headers then outlives the signal and hangs for ever (T374).
      redirect: "manual",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new DevinApiError(method, label, res.status);
    }
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Devin ${method} ${label}: bad JSON`); // never quotes the body
    }
  }
}

interface Page {
  items?: unknown;
  has_next_page?: unknown;
  end_cursor?: unknown;
}

function session(v: unknown): DevinSession {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  if (typeof o.session_id !== "string" || o.session_id === "" || typeof o.status !== "string") throw new Error("Devin: a session without an id or a status");
  return {
    session_id: o.session_id,
    url: typeof o.url === "string" ? o.url : "",
    status: o.status,
    status_detail: typeof o.status_detail === "string" ? o.status_detail : null,
    structured_output: typeof o.structured_output === "object" && o.structured_output !== null && !Array.isArray(o.structured_output) ? (o.structured_output as Record<string, unknown>) : null,
    tags: Array.isArray(o.tags) ? o.tags.filter((t): t is string => typeof t === "string") : [],
  };
}

const ENDED = new Set(["exit", "error"]);
export const FACTORY_TAG = "factory";
// Names this factory and this adapter: the sweep ends only sessions carrying it.
// Each adapter owns its names: `name` is the one it is registered under, so
// two adapters on one repository never sweep each other's sessions or branches.
export const ADAPTER_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const adapterTag = (repo: string, name: string) => `factory-devin-${repo.replace(/\//g, "--").replace(/[^A-Za-z0-9-]+/g, "-")}-${name}`;
export const scratchPrefix = (name: string) => `factory-devin/${name}/`;
const scratchRef = (name: string) => new RegExp(`^refs/heads/factory-devin/${name}/T\\d+-j\\d+$`);

// Ends every session of this adapter still alive: it holds one job at a time
// and sweeps before each, so any is left from a job it no longer holds.
export async function endStray(devin: DevinApi, log: (l: string) => void, tag: string): Promise<void> {
  const cutShort = () => log(`runner: Devin: the session list is cut short after ${LIST_PAGES} pages; later sessions were not looked at`);
  for (const s of await devin.list(tag, cutShort)) {
    if (ENDED.has(s.status)) continue;
    await devin.end(s.session_id);
    log(`runner: Devin: ended stray session ${s.session_id} (${s.tags.filter((t) => /^[TJ]\d+$/.test(t)).join(" ")})`);
  }
}

// ---------------------------------------------------------------- the prompt (shown to Leo in #338's pull request)

export const NUDGE = "No one can answer during this job. Finish with the structured answer, or push nothing and say why.";

export const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    outcome: { type: "string", enum: ["pushed", "no-change", "cannot"] },
    note: { type: "string", maxLength: NOTE_MAX },
  },
  required: ["outcome", "note"],
  additionalProperties: false,
} as const;

export const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: VERDICTS },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          line: { type: ["integer", "null"] },
          text: { type: "string" },
        },
        required: ["path", "line", "text"],
        additionalProperties: false,
      },
    },
    note: { type: "string", maxLength: NOTE_MAX },
  },
  required: ["verdict", "findings", "note"],
  additionalProperties: false,
} as const;

const PROMPT_CI_LOG_BYTES = 16 * 1024;

export function promptText(inputs: JobInputs, scratch: string, ciLogs: string): string {
  const c = inputs.context;
  const cause =
    c.cause === "review-changes"
      ? `The factory's review asked for these changes; address exactly those and keep the rest:\n${c.findings.map((f) => `- ${f.path}${f.line === null ? "" : `:${f.line}`}: ${f.text}`).join("\n")}\n`
      : c.cause === "ci-failed"
        ? `CI failed on commit ${c.sha}. The end of its failing logs:\n\n${ciLogs.trimEnd()}\n\nMake it pass.\n`
        : c.cause === "conflict"
          ? `Merge ${c.main_sha} into the branch and resolve so that both main's change and the ticket's survive.\n`
          : c.cause === "build-failed" || c.cause === "no-change"
            ? "The branch holds any earlier work: read the ticket again and finish it.\n"
            : "";
  return `You are building one ticket for the repository ${inputs.repo}. Work on the branch \`${scratch}\`, which already exists, and push your commits to that branch only. Do not open a pull request, do not merge, and do not push to any other branch: the factory does those.
${cause}Follow the repository's instruction files. Make the change the ticket asks for and nothing else. Add or update tests for the behaviour you change, and never loosen a test to make it pass. Check your work as the instruction files say. If the ticket needs no change or cannot be done as written, push nothing and say why. No one will answer questions during this job. End with a few sentences: what you changed, how you tested it, and anything you could not do.

The ticket: ${inputs.ticket.title}
${inputs.ticket.body}
`;
}

export function reviewPromptText(inputs: JobInputs, commit: string, base: string): string {
  return `You are reviewing one change to the repository ${inputs.repo} before it merges. The change is the branch ${inputs.branch} at commit ${commit}; compare it with commit ${base}, where that branch left main. The ticket it was made for is at the end of this message. Push nothing, open or merge nothing, and write nothing on the pull request: your only output is the structured answer.

Judge whether the diff does what the ticket asks, correctly, and only that. Read the code around each change, not only the diff. CI runs the tests, so spend your attention on what tests miss: behaviour the ticket asks for that is missing or wrong, unhandled edge cases and errors, and tests loosened or deleted until they pass. Code the ticket did not ask for is a reason to ask for changes. Improvements you would like beyond the ticket are not: they belong in another ticket.

Your verdict is \`approve\` if the change can merge as it is, or \`changes\` if something must change first. \`changes\` needs at least one finding. With \`approve\`, a finding is a remark: it is posted on the pull request, and nobody has to act on it. The builder starts a new session and sees only your findings, so each one must say what is wrong and why on its own.

Give the review as the structured answer: \`verdict\`, and \`findings\`, a list that is empty when there are none. Each finding has \`path\`, \`line\` and \`text\`. The whole review is rejected for a finding that cannot be placed:
- \`path\` is a file the change touches.
- \`line\` is a line the change adds, numbered as in the new file, or \`null\` for a finding about a whole file or removed code.
- \`text\` is not empty and has at most 2000 characters.

No one will answer questions during this job. In \`note\`, in a few sentences, say what you checked and why you decided as you did.

The ticket: ${inputs.ticket.title}
${inputs.ticket.body}
`;
}

// ---------------------------------------------------------------- the job

export interface DevinJobDeps {
  grant: LeaseGrant;
  config: Config;
  devin: DevinApi;
  apiKey: string; // only to search for it: it never leaves in a log, a report or a push
  maxAcu: number;
  mode: string; // devin_mode: one of the modes Devin documents (devin-main.ts DEVIN_MODES)
  modeHard: string; // devin_mode for a ticket its author marked hard
  name: string; // the adapter's registered name (ADAPTER_NAME)
  workDir: string;
  gitUrl: string;
  githubToken: () => string;
  githubTokens: () => string[];
  pulls: PullRequests;
  quota: Quota;
  signal: AbortSignal;
  log: (line: string) => void;
  // A build's leak whose session may still be alive: the adapter is limited, and the probe's sweep ends it.
  unended: () => void;
  pollMs?: number;
  startMs?: number;
  endMs?: number;
  teardownMs?: number;
}

export const POLL_MS = 20_000;
// After the nudge, polls Devin may still read as his last turn's end before he has seen it.
const NUDGE_POLLS = 3;
const ACCOUNT_SUSPENSIONS = new Set([
  "usage_limit_exceeded", "out_of_credits", "out_of_quota", "no_quota_allocation", "payment_declined",
  "org_usage_limit_exceeded", "user_usage_limit_exceeded", "total_session_limit_exceeded", "contract_expired", "error",
]);
const WAITING = new Set(["waiting_for_user", "waiting_for_approval"]);
const REFUSED = new Set([401, 402, 403]);

// A suspension that says the account has nothing left. `error` says only that the session failed.
export const nothingLeft = (detail: string): boolean => ACCOUNT_SUSPENSIONS.has(detail) && detail !== "error";

export const WORKFLOW_NOTE_DEVIN = SENTENCES.workflowDevin;

// The API refusing the key, or the account's standing, is the account's failure.
function account(e: unknown): never {
  throw e instanceof DevinApiError && REFUSED.has(e.status) ? new Failed("account", { caught: e }) : e;
}

class Failed extends Error {
  readonly step: BuildFailedStep;
  readonly why: Cause;
  readonly note: ReasonLine | null;
  readonly leak: boolean;
  constructor(step: BuildFailedStep, cause: Cause, note: ReasonLine | null = null, leak = false) {
    super(causeMessage(step, cause));
    this.step = step;
    this.why = cause;
    this.note = note;
    this.leak = leak;
  }
}

export async function runDevinJob(d: DevinJobDeps): Promise<BuildResult | ReviewResult> {
  const startedAt = performance.now();
  const { grant: g } = d;
  const secrets = () => [d.apiKey, ...d.githubTokens()];
  const say = (l: string) => d.log(scrubSecrets(`runner: J${g.job}: ${l}`, secrets()));
  const at: At = { step: "clone", note: null, result: null, ended: false, search: null };
  const limit = g.inputs.limits.wall_s * 1000 + (d.endMs ?? END_MS);
  let r = await within(limit, d.teardownMs ?? JOB_TEARDOWN_MS, d.signal, say, (signal) => steps({ ...d, signal, lost: d.signal, startedAt, at }, say));
  if (r === null) {
    if (d.signal.aborted) throw new LeaseLost();
    r = at.result;
  }
  if (r === null) {
    // What he pushed was not looked at in time: it is searched before the job is given up,
    // or the search already running is waited for.
    r = failed(d, at.search !== null && (await at.search()) ? leaked() : new Failed(at.step, { caught: timeOver() }), at.note, say);
  }
  if (g.kind === "build" && r.leak && !at.ended) d.unended();
  return r;
}

interface At {
  step: BuildFailedStep;
  note: string | null;
  result: BuildResult | ReviewResult | null;
  ended: boolean; // the session is known to be ended
  // The search of what a build pushed, for a build given up before it was looked at: set in endBuild,
  // run once at most; a second call gets the same promise.
  search: (() => Promise<boolean>) | null;
}

interface Run extends DevinJobDeps {
  lost: AbortSignal;
  startedAt: number;
  at: At;
}

function sessionLimit(d: Run): number {
  const wallMs = d.grant.inputs.limits.wall_s * 1000;
  const ms = Math.min(wallMs, wallMs + (d.startMs ?? START_MS) - (performance.now() - d.startedAt));
  if (ms < wallMs / 2) throw new Failed("clone", { caught: timeOver() });
  return ms;
}

async function steps(d: Run, say: (l: string) => void): Promise<BuildResult | ReviewResult> {
  const { grant: g, lost, at } = d;
  const { inputs } = g;
  const review = g.kind === "review";
  const scratch = `${scratchPrefix(d.name)}T${inputs.ticket.id}-j${g.job}`;
  const tag = adapterTag(d.config.repo.name, d.name);
  const clone = join(d.workDir, "clone");
  const git = new Git(clone, { url: d.gitUrl, token: d.githubToken, signal: d.signal, timeoutMs: GIT_TIMEOUT_MS });
  let sessionId: string | null = null;
  let createTried = false;
  let endTried = false;
  let scratchMade = false;
  // A build's session is ended before what he pushed is looked at, or the build is
  // the account's failure: nothing is handed in while he can still push.
  const endBuild = async (): Promise<void> => {
    if (review || sessionId === null || endTried) return;
    endTried = true;
    let searched: Promise<boolean> | null = null;
    at.search = () => (searched ??= holdsKey(d, clone, scratch, start, say));
    if (at.ended) return;
    at.step = "account"; // if the job's limit comes first
    const e = await endSession(d, sessionId, say, d.signal);
    if (e !== null) throw new Failed("account", { caught: e });
    at.ended = true;
  };
  let start = "";
  try {
    await mkdir(d.workDir, { recursive: true });
    start = review || inputs.pr_number !== null ? need(g.head_at_lease, "head_at_lease") : g.main_sha;
    const main = !review && inputs.context.cause === "conflict" ? inputs.context.main_sha : null;
    await git.clone();
    const change = review ? await reviewDiff(git, g.main_sha, start) : null;
    const lines = change === null ? null : changedLines(change.diff);
    if (!review) {
      await git.need(start);
      if (main !== null) await git.need(main);
      // Only names of exactly the factory's own form: Devin's own branches are his.
      for (const ref of (await git.run(["ls-remote", "--heads", "origin", `refs/heads/${scratchPrefix(d.name)}*`])).split("\n")) {
        const name = ref.split("\t")[1];
        if (name !== undefined && scratchRef(d.name).test(name) && name !== `refs/heads/${scratch}`) await git.run(["push", "-q", "origin", `:${name}`]);
      }
      await git.push(start, scratch, null);
      scratchMade = true;
    }
    await endStray(d.devin, d.log, tag).catch(account);
    const ciLogs = !review && inputs.context.cause === "ci-failed"
      ? await ciLogsText({ pulls: d.pulls, modelToken: d.apiKey, githubToken: d.githubToken, githubTokens: d.githubTokens, signal: d.signal }, inputs.context.runs, PROMPT_CI_LOG_BYTES)
      : "";

    if (d.signal.aborted) throw new LeaseLost();
    const limit = sessionLimit(d);
    at.step = "model";
    createTried = true;
    const created = await createSession(d, tag, `J${g.job}`, say, {
      prompt: change !== null ? reviewPromptText(inputs, start, change.base) : promptText(inputs, scratch, ciLogs),
      title: `T${inputs.ticket.id}: ${firstLine(inputs.ticket.title)}`,
      repos: [inputs.repo],
      tags: [FACTORY_TAG, tag, `T${inputs.ticket.id}`, `J${g.job}`],
      max_acu_limit: d.maxAcu,
      // The hard mark of issue #368: absent means false.
      devin_mode: (inputs.ticket as { hard?: boolean }).hard === true ? d.modeHard : d.mode,
      structured_output_schema: review ? REVIEW_SCHEMA : OUTPUT_SCHEMA,
      structured_output_required: true,
      resumable: false, // a disposable session (the API's own words)
    });
    sessionId = created.session_id;
    say(`Devin session ${sessionId} ${created.url}`);
    // A failed read of the branch is the environment's, not Devin's.
    const pushed = review
      ? async () => false
      : async () => (await git.run(["ls-remote", "origin", `refs/heads/${scratch}`]).catch((e: unknown) => {
          throw new Failed("push", { caught: e });
        })).split("\t")[0]!.trim() !== start;
    const done = await wait(d, sessionId, say, pushed, review ? "verdict" : "outcome", limit);
    at.ended = done.status === "exit";
    const said = done.structured_output?.["note"];
    at.note = await noteOf(d, sessionId, typeof said === "string" ? said : null);
    if (lines !== null) {
      // A session still alive could push after the look at the branch: it ends first.
      if (!at.ended) at.ended = (await endSession(d, sessionId, say)) === null;
      if (!at.ended) throw new Failed("model", reason("devin-not-ended"));
      // git matches the end of a name: `x/refs/heads/<branch>` is listed too.
      const ref = `refs/heads/${inputs.branch}`;
      const now = (await git.run(["ls-remote", "origin", ref])).split("\n").find((l) => l.split("\t")[1] === ref)?.split("\t")[0];
      if (now !== start) throw new Failed("model", reason("review-moved"));
      const { note: _, ...given } = done.structured_output ?? {};
      const v = done.structured_output === null ? { invalid: reason("review-file") } : parseReview(JSON.stringify(given), lines);
      if ("invalid" in v) throw new Failed("model", v.invalid);
      if (v.findings.some((f) => holdsToken(`${f.path}\n${f.text}`, d.apiKey))) throw new Failed("model", reason("token"), null, true);
      if (lost.aborted) throw new LeaseLost();
      return at.result = { sha: start, ...v, failed_step: null, note: at.note, usage: null, leak: false };
    }

    await endBuild();
    // The time went to Devin's API, not to his work.
    if (d.signal.aborted) throw new Failed("clone", { caught: timeOver() });
    at.step = "model";
    // What he pushed, from GitHub; his answer decides nothing.
    await git.run(["fetch", "-q", "origin", `+refs/heads/${scratch}:refs/remotes/origin/${scratch}`]);
    const head = (await git.run(["rev-parse", `refs/remotes/origin/${scratch}^{commit}`])).trim();
    at.search = null; // what he pushed is looked at here
    if (head === start) return at.result = result(inputs, null, null, at.note);
    if (!(await isAncestor(git, start, head))) throw new Failed("model", reason("history-rewritten"));
    if (main !== null && !(await isAncestor(git, main, head))) throw new Failed("model", reason("main-not-merged"));
    // Measured from git, not from a tree filtered for a sandbox: Devin commits to
    // git directly. Against the start, with main merged in for a conflict, as the
    // runner measures: every path, mode and gitlink, the bytes the change adds, and
    // every new blob and path searched for the key. Only this tree is handed in,
    // in a commit made here: none of his commits, blobs or parents is pushed.
    const base = await baseTree(git, start, main);
    const entries = await diffRaw(git, base.tree, head);
    if (entries.some((e) => holdsToken(e.path, d.apiKey))) throw leaked();
    // A key inside a file about to be refused is still a leak, and said so.
    for (const e of entries) {
      if (!keepBuild(e.path) && e.status !== "D" && e.newMode !== GITLINK && holdsToken(await git.run(["cat-file", "blob", e.newSha]), d.apiKey)) throw leaked();
    }
    if (entries.some((e) => e.oldMode === GITLINK || e.newMode === GITLINK)) throw new Failed("model", reason("touches-submodule"));
    if (entries.some((e) => !keepBuild(e.path))) throw new Failed("model", reason("touches-withheld"));
    if (entries.some((e) => e.path.startsWith(".github/workflows/"))) throw new Failed("workflow", reason("touches-workflows"), WORKFLOW_NOTE_DEVIN);
    const { max_files, max_bytes } = inputs.limits;
    const overFiles = entries.length > max_files;
    const sizes = await blobSizes(git, entries);
    const added = entries.filter((e) => e.status !== "D");
    const bytes = await changeBytes(git, added, sizes, overFiles, max_bytes, d.signal);
    if (overFiles || bytes > max_bytes) throw new Failed("model", reason("too-big", entries.length, bytes));
    const sizesOf = main === null ? new Map<string, number>() : await markerSizes(git, head, [...added.map((e) => e.path), ...base.conflicted]);
    for (const e of added) {
      const blob = await git.run(["cat-file", "blob", e.newSha]);
      if (holdsToken(blob, d.apiKey)) throw leaked();
      if (main !== null && e.newMode !== SYMLINK && holdsMarkers(blob, main, sizesOf.get(e.path))) throw new Failed("model", reason("markers"), MARKERS_NOTE);
    }
    // A conflicted file he left as git wrote it is not in the diff: read it at the head.
    for (const path of base.conflicted) {
      const blob = await git.run(["cat-file", "blob", `${head}:${path}`]).catch(() => "");
      if (main !== null && holdsMarkers(blob, main, sizesOf.get(path))) throw new Failed("model", reason("markers"), MARKERS_NOTE);
    }
    // As the runner: no change is no change, except a conflict job's merge.
    if (main === null && entries.length === 0) return at.result = result(inputs, null, null, at.note);

    at.step = "push";
    // The ticket's branch gets one commit of the factory's, as the runner makes it:
    // the measured tree, the start as parent (and main's commit for a conflict).
    const t = inputs.ticket;
    const tree = (await git.run(["rev-parse", `${head}^{tree}`])).trim();
    const sha = (await git.run(["commit-tree", tree, "-p", start, ...(main === null ? [] : ["-p", main]), "-F", "-"], commitMessage(t, g.job))).trim();
    try {
      await git.push(sha, inputs.branch, inputs.pr_number === null ? null : need(g.head_at_lease, "head_at_lease"));
    } catch (e) {
      if (isWorkflowPushRefusal(e)) throw new Failed("workflow", reason("touches-workflows"), WORKFLOW_NOTE_DEVIN);
      throw e;
    }
    const pr = inputs.pr_number ?? (await d.pulls.findOrOpen(inputs.branch, `T${inputs.ticket.id}: ${firstLine(inputs.ticket.title)}`));
    if (lost.aborted) throw new LeaseLost();
    return at.result = result(inputs, sha, pr, at.note);
  } catch (e) {
    if (lost.aborted) throw new LeaseLost();
    let f = e instanceof Failed ? e : new Failed(at.step, { caught: d.signal.aborted ? timeOver() : e });
    // His last message, as the runner's note is the session's, if it is not yet read.
    if (!d.signal.aborted && !f.leak && sessionId !== null && at.note === null) {
      at.note = await noteOf(d, sessionId, null).catch((n: unknown) => (n instanceof Failed ? ((f = n), null) : null));
      if (lost.aborted) throw new LeaseLost();
    }
    if (!f.leak) {
      try {
        await endBuild();
      } catch (n) {
        say(`the build had failed: ${stepReason(f.step, f.why, [d.apiKey, ...d.githubTokens()], d.apiKey)}`);
        f = n as Failed;
      }
      if (lost.aborted) throw new LeaseLost();
      // Given up before what he pushed was looked at: a key in it is still a leak.
      if (at.search !== null && (await at.search())) f = leaked();
      if (lost.aborted) throw new LeaseLost();
    }
    return at.result = failed(d, f, at.note, say);
  } finally {
    // Not on the job's signal: a lost lease or a stop is exactly when these must run.
    if (sessionId !== null && !at.ended && !endTried) at.ended = (await endSession(d, sessionId, say)) === null;
    // A create whose outcome is unknown may have made a session: one best-effort
    // sweep of this job's sessions (the adapter's tag and J<id>).
    if (sessionId === null && createTried) {
      const mine = await d.devin.list(tag).catch(() => null);
      if (mine === null) say("could not look for this job's Devin session; the sweep at the next job, start or probe ends it");
      for (const s of mine ?? []) if (s.tags.includes(`J${g.job}`) && !ENDED.has(s.status)) await endSession(d, s.session_id, say);
    }
    if (scratchMade) {
      const cleanup = new Git(clone, { url: d.gitUrl, token: d.githubToken, signal: AbortSignal.timeout(60_000), timeoutMs: 60_000 });
      await cleanup.run(["push", "-q", "origin", `:refs/heads/${scratch}`]).catch((e: unknown) => say(`could not delete ${scratch}: ${reasonOf(e)}`));
    }
    await rm(d.workDir, { recursive: true, force: true });
  }
}

const leaked = () => new Failed("model", reason("token"), null, true);

// The search for the key in what a build pushed, made when the build is given up
// before it was looked at: each path and each file that differs from the start,
// submodules aside. On its own limit, not the job's signal, which may have fired.
// What cannot be searched is said in the log, and is no leak.
const SEARCH_MS = 20_000;
const SEARCH_MAX_BYTES = 16 << 20;

async function holdsKey(d: Run, clone: string, scratch: string, start: string, say: (l: string) => void): Promise<boolean> {
  const git = new Git(clone, { url: d.gitUrl, token: d.githubToken, signal: AbortSignal.timeout(SEARCH_MS), timeoutMs: SEARCH_MS });
  try {
    const ref = `refs/factory-search/${scratch}`;
    await git.run(["fetch", "-q", "--no-write-fetch-head", "origin", `+refs/heads/${scratch}:${ref}`]);
    const head = (await git.run(["rev-parse", `${ref}^{commit}`])).trim();
    const entries = await diffRaw(git, start, head);
    if (entries.some((e) => holdsToken(e.path, d.apiKey))) return true;
    const files = entries.filter((e) => e.status !== "D" && e.newMode !== GITLINK);
    const sizes = await blobSizes(git, files);
    let big = 0;
    for (const e of files) {
      if (sizes.get(e.newSha)! > SEARCH_MAX_BYTES) big++;
      else if (holdsToken(await git.run(["cat-file", "blob", e.newSha]), d.apiKey)) return true;
    }
    if (big > 0) say(`${big} files above 16 MB in what the build pushed were not searched for the API key`);
    return false;
  } catch (e) {
    say(`what the build pushed could not be searched for the API key: ${reasonOf(e)}`);
    return false;
  }
}

// After a create refused with 402 or 403, which the alarm shows. Devin documents a 403 as no more than "Forbidden".
export const CREATE_REFUSED_NOTE = "Devin took the same key a moment before, to list its sessions. So the account may have nothing left, or the key may no longer start sessions: look at both. The adapter asks again once an hour.";

const createRefused = (f: Failed): boolean => "caught" in f.why && f.why.caught instanceof DevinApiError
  && f.why.caught.message.startsWith("Devin POST sessions:") && (f.why.caught.status === 402 || f.why.caught.status === 403);

function failed(d: DevinJobDeps, f: Failed, note: string | null, say: (l: string) => void): BuildResult | ReviewResult {
  const { grant: g } = d;
  const review = g.kind === "review";
  if (f.leak) {
    say("the Devin API key is in what the session produced; it is not sent");
    return review
      ? { sha: g.head_at_lease ?? "", verdict: null, findings: [], usage: null, ...LEAKED }
      : { ...result(g.inputs, null, null, null), ...LEAKED };
  }
  if (review && (f.step === "push" || f.step === "workflow")) throw f;
  const reason = stepReason(f.step, f.why, [d.apiKey, ...d.githubTokens()], d.apiKey);
  say(`step failed: ${reason}`);
  const more = createRefused(f) ? CREATE_REFUSED_NOTE : note;
  const text = (f.note ?? (more === null || more === "" ? reason : `${reason}\n\n${more}`)).slice(0, NOTE_MAX);
  if (!review || f.step === "push" || f.step === "workflow") {
    return { ...result(g.inputs, null, null, text), failed_step: f.step };
  }
  return { sha: g.head_at_lease ?? "", verdict: null, findings: [], failed_step: f.step, note: text, usage: null, leak: false };
}

// Polls the session until his turn is over; throws a Failed for every other end.
// A turn is over at `exit`, `finished`, a structured answer, or waiting for a
// user or an approval: a finished turn commonly reads `waiting_for_user`
// (#338, amendment of Dec 23). Then only the scratch branch decides. Waiting
// never fails a job: one nudge if he ended with no answer and nothing pushed,
// and the next such end is measured as it is (no change, with his note).
// A review's answer is its verdict, so it ends no turn: he may still change it while he works.
async function wait(d: DevinJobDeps, id: string, say: (l: string) => void, pushed: () => Promise<boolean>, answerKey: "outcome" | "verdict", limit: number): Promise<DevinSession> {
  const deadline = performance.now() + limit;
  const review = answerKey === "verdict";
  let nudged = false;
  let worked = false; // seen working since the nudge
  let polls = 0; // since the nudge
  for (;;) {
    if (d.signal.aborted) throw new LeaseLost();
    if (performance.now() >= deadline) throw new Failed("model", reason("timed-out"));
    let s: DevinSession | null = null;
    try {
      s = await d.devin.get(id);
    } catch (e) {
      if (!(e instanceof DevinApiError)) say(`Devin: ${reasonOf(e)}`);
      else if (REFUSED.has(e.status)) throw new Failed("account", { caught: e });
      else if (e.status === 404 || e.status === 410) throw new Failed("model", reason("devin-gone"));
      else say(`Devin: ${e.message}`);
    }
    if (d.signal.aborted) throw new LeaseLost();
    if (s !== null) {
      const detail = s.status_detail ?? "";
      if (s.status === "error") throw new Failed("account", reason("devin-error"));
      if (s.status === "suspended") {
        if (detail === "inactivity" || (detail === "user_request" && !review)) return s;
        if (nothingLeft(detail)) d.quota.gone();
        throw new Failed(ACCOUNT_SUSPENSIONS.has(detail) ? "account" : "model", reason("devin-suspended", /^[a-z_]{1,40}$/.test(detail) ? detail : "unknown"));
      }
      const answered = typeof s.structured_output?.[answerKey] === "string";
      const over = s.status === "exit" || detail === "finished" || WAITING.has(detail) || (answered && !review);
      if (nudged && detail === "working") worked = true;
      if (over && (answered || s.status === "exit")) return s;
      if (over && !nudged) {
        if (await pushed()) return s;
        await d.devin.message(id, NUDGE);
        say("Devin's turn ended with no answer and nothing pushed; nudged him once");
        nudged = true;
      } else if (over && (worked || polls >= NUDGE_POLLS)) return s;
      if (nudged) polls++;
    }
    await sleep(Math.max(0, Math.min(d.pollMs ?? POLL_MS, deadline - performance.now())), d.signal);
  }
}

const CREATE_TRIES = 3;
const END_TRIES = 5;
// A build is handed in only once its session is ended: about 4 minutes of tries.
const BUILD_END_TRIES = 8;
const BUILD_END_PAUSES_MS = [5_000, 10_000, 20_000, 40_000, 60_000];

// A busy API (429, 5xx) or an answer lost may have created the session. So
// after any failed create, nothing is created again until a SUCCESSFUL read of
// this adapter's sessions shows none live for the job, read again just before
// the repeat; a live one is adopted (extras ended): never two sessions for one
// job. A read that keeps failing leaves the state unknown: the job fails as the
// environment's (`clone`, never the ticket's work budget), and the sweep at the
// next job or start ends any session it made. The API refusing the key or the
// account, on the create or the read, is `account`.
async function createSession(d: DevinJobDeps, tag: string, job: string, say: (l: string) => void, body: object): Promise<DevinSession> {
  for (let i = 1; ; i++) {
    let failure: unknown;
    try {
      return await d.devin.create(body);
    } catch (e) {
      failure = e;
    }
    if (failure instanceof DevinApiError && REFUSED.has(failure.status)) {
      // 401 is the key's. Any other refusal can come while the list of sessions is still answered: only a session that runs says it is over.
      if (failure.status !== 401) d.quota.gone();
      throw new Failed("account", { caught: failure });
    }
    const answered = failure instanceof DevinApiError ? failure.status : "nothing";
    const found = await jobSession(d, tag, job);
    if (found !== null) {
      say(`Devin: the create answered ${answered}, but made session ${found.session_id}: adopted`);
      return found;
    }
    const again = !(failure instanceof DevinApiError) || failure.status === 429 || failure.status >= 500;
    if (!again || i >= CREATE_TRIES) throw new Failed("clone", { caught: failure });
    await sleep(d.pollMs ?? POLL_MS, d.signal);
    if (d.signal.aborted) throw new LeaseLost();
    const late = await jobSession(d, tag, job);
    if (late !== null) {
      say(`Devin: the create answered ${answered}, but made session ${late.session_id}: adopted`);
      return late;
    }
  }
}

const LIST_TRIES = 3;

// The live session of this adapter tagged for the job, or null, read
// successfully; extras are ended. Throws when the read cannot be made.
async function jobSession(d: DevinJobDeps, tag: string, job: string): Promise<DevinSession | null> {
  for (let i = 1; ; i++) {
    try {
      const mine = (await d.devin.list(tag)).filter((s) => s.tags.includes(job) && !ENDED.has(s.status));
      for (const extra of mine.slice(1)) await d.devin.end(extra.session_id).catch(() => {});
      return mine[0] ?? null;
    } catch (e) {
      if (e instanceof DevinApiError && REFUSED.has(e.status)) throw new Failed("account", { caught: e });
      if (i >= LIST_TRIES) throw new Failed("clone", reason("devin-unknown"));
      await sleep(d.pollMs ?? POLL_MS, d.signal);
      if (d.signal.aborted) throw new LeaseLost();
    }
  }
}

// DELETE until the session is ended. A 409 is tried again; for a build, every
// error but a refused key (BUILD_END_TRIES, longer pauses). After a failed
// DELETE, a session that reads as ended is over. `build` is the build's signal:
// once it has fired, the pause ends and the try after it is the last. One still
// not ended is ended by the sweep at the next job, start or probe (endStray). Null once ended, else the error.
async function endSession(d: Pick<DevinJobDeps, "devin" | "pollMs">, id: string, say: (l: string) => void, build: AbortSignal | null = null): Promise<unknown> {
  const tries = build ? BUILD_END_TRIES : END_TRIES;
  for (let i = 1; ; i++) {
    const last = i >= tries || build?.aborted === true;
    try {
      await d.devin.end(id);
      say(`ended Devin session ${id}`);
      return null;
    } catch (e) {
      if (ENDED.has((await d.devin.get(id).catch(() => null))?.status ?? "")) {
        say(`ended Devin session ${id}`);
        return null;
      }
      const again = build ? !(e instanceof DevinApiError && REFUSED.has(e.status)) : e instanceof DevinApiError && e.status === 409;
      if (!again || last) {
        say(`could not end Devin session ${id}: ${reasonOf(e)}; the sweep at the next job or start ends it`);
        return e;
      }
      const pause = build ? BUILD_END_PAUSES_MS[Math.min(i, BUILD_END_PAUSES_MS.length) - 1]! : 5_000;
      await sleep(Math.min(pause, d.pollMs ?? (build ? pause : POLL_MS)), build ?? new AbortController().signal);
    }
  }
}

// ---------------------------------------------------------------- the account's quota

// A session suspended because the account has nothing left keeps the adapter
// limited until a session has run again: the probe's list of sessions is
// answered with no quota too. Once every `everyMs`, the probe asks with one
// tiny session (askQuota). While the account has nothing left, `file` holds the
// time of the next question, so an adapter started again is limited from its
// first lease request. A file that cannot be read, or holds no time, also says
// nothing is left, the question due; a time beyond `everyMs` counts as `everyMs`.
// Only a missing file says all is well. A file that cannot be written is a log line.
export const QUOTA_ASK_MS = 60 * 60_000;
export const QUOTA_WAIT_MS = 5 * 60_000; // below no_runner_s: the adapter asks for no work meanwhile
export const QUOTA_PROMPT = "Reply with the single word ok. Do nothing else.";

export class Quota {
  out = false;
  askAt = 0; // while out: 0 means that the question is due
  readonly everyMs: number;
  private readonly file: string | null;
  private readonly log: (l: string) => void;
  constructor(everyMs = QUOTA_ASK_MS, file: string | null = null, log: (l: string) => void = () => {}) {
    this.everyMs = everyMs;
    this.file = file;
    this.log = log;
    if (file === null) return;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT") return;
      this.out = true;
      log(`devin: the quota file could not be read (${(e as { code?: string }).code ?? "unknown"}): nothing left, the question due`);
      return;
    }
    this.out = true;
    const at = /^\d+$/.test(text.trim()) ? Number(text.trim()) : 0;
    const now = Date.now();
    this.askAt = at <= now ? 0 : Math.min(at, now + everyMs);
  }
  gone(): void {
    this.out = true;
    this.askAt = Date.now() + this.everyMs;
    if (this.file === null) return;
    try {
      writeFileSync(this.file, `${this.askAt}\n`, { mode: 0o600 });
    } catch (e) {
      this.log(`devin: the quota file could not be written (${(e as { code?: string }).code ?? "unknown"})`);
    }
  }
  back(): void {
    this.out = false;
    if (this.file === null) return;
    try {
      rmSync(this.file, { force: true });
    } catch (e) {
      this.log(`devin: the quota file could not be removed (${(e as { code?: string }).code ?? "unknown"})`);
    }
  }
}

export interface QuotaAsk extends Pick<DevinJobDeps, "devin" | "log" | "pollMs"> {
  tag: string; // the adapter's own (adapterTag)
  waitMs?: number;
}

// One session in the cheapest mode, with no repository: true if it came to its
// end, false if the account still has nothing left, null for anything else.
// It is ended whatever happened.
export async function askQuota(d: QuotaAsk, stop: AbortSignal): Promise<boolean | null> {
  const say = (l: string) => d.log(`runner: Devin: ${l}`);
  let id: string | null = null;
  let how = "";
  let back: boolean | null = null;
  const answer = (a: boolean | null, why: string) => ((back = a), (how = why), a);
  try {
    if (stop.aborted) return answer(null, "stopped");
    const created = await d.devin.create({
      prompt: QUOTA_PROMPT,
      title: "factory: does the account run a session again?",
      tags: [FACTORY_TAG, d.tag],
      devin_mode: "lite",
      max_acu_limit: 1,
      memory_enabled: false,
      structured_output_required: false,
      resumable: false,
    });
    id = created.session_id;
    const deadline = performance.now() + (d.waitMs ?? QUOTA_WAIT_MS);
    for (;;) {
      if (stop.aborted) return answer(null, "stopped");
      if (performance.now() >= deadline) return answer(null, "not over in time");
      let s: DevinSession | null = null;
      try {
        s = await d.devin.get(id);
      } catch (e) {
        if (e instanceof DevinApiError && REFUSED.has(e.status)) return answer(false, `refused (${e.status})`);
        if (e instanceof DevinApiError && (e.status === 404 || e.status === 410)) return answer(null, "gone");
      }
      if (stop.aborted) return answer(null, "stopped");
      if (performance.now() >= deadline) return answer(null, "not over in time"); // a late answer is not used
      if (s !== null) {
        const detail = s.status_detail ?? "";
        if (s.status === "exit" || (s.status === "suspended" && detail === "inactivity")) return answer(true, "came to its end");
        if (s.status === "suspended") return nothingLeft(detail) ? answer(false, `suspended: ${detail}`) : answer(null, `suspended: ${/^[a-z_]{1,40}$/.test(detail) ? detail : "unknown"}`);
        if (s.status === "error") return answer(null, "ended in error");
        if (detail === "finished" || WAITING.has(detail)) return answer(true, "came to its end");
      }
      await sleep(Math.max(0, Math.min(d.pollMs ?? POLL_MS, deadline - performance.now())), stop);
    }
  } catch (e) {
    if (e instanceof DevinApiError && REFUSED.has(e.status)) return answer(false, `create refused (${e.status})`);
    return answer(null, `create failed: ${reasonOf(e)}`);
  } finally {
    if (id !== null) await endSession(d, id, say);
    say(`the quota session${id === null ? "" : ` ${id}`} ${how}: ${back === true ? "the account runs sessions again" : "still limited"}`);
  }
}

const GITLINK = "160000";
const SYMLINK = "120000";

interface RawEntry {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: string;
  path: string;
}

// The tree the change is measured against: the start, or for a conflict the
// start with main merged in and any conflict written as markers, as the runner sees it.
async function baseTree(git: Git, start: string, main: string | null): Promise<{ tree: string; conflicted: string[] }> {
  if (main === null) return { tree: start, conflicted: [] };
  await git.run(["checkout", "-q", "--detach", start]);
  await git.run(["merge", "-q", "--no-commit", "--no-ff", main]).catch(() => {});
  const conflicted = (await git.run(["diff", "--name-only", "--diff-filter=U", "-z"])).split("\0").filter((p) => p !== "");
  await git.run(["add", "-A"]);
  const tree = (await git.run(["write-tree"])).trim();
  await git.run(["reset", "-q", "--hard"]);
  return { tree, conflicted };
}

async function diffRaw(git: Git, base: string, head: string): Promise<RawEntry[]> {
  const parts = (await git.run(["-c", "core.quotePath=false", "diff", "--raw", "-z", "--no-renames", "--no-abbrev", base, head])).split("\0");
  const out: RawEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [oldMode, newMode, oldSha, newSha, status] = parts[i]!.replace(/^:/, "").split(" ");
    out.push({ oldMode: oldMode!, newMode: newMode!, oldSha: oldSha!, newSha: newSha!, status: status!, path: parts[i + 1]! });
  }
  return out;
}

const execFileAsync = promisify(execFile);
const regularMode = (mode: string): boolean => mode === "100644" || mode === "100755";

async function readBlob(git: Git, sha: string, signal: AbortSignal): Promise<Buffer> {
  const { stdout } = await execFileAsync("git", ["cat-file", "blob", sha], {
    cwd: git.dir, encoding: "buffer", signal, timeout: GIT_TIMEOUT_MS, maxBuffer: 100 << 20,
    env: {
      PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout;
}

async function blobSizes(git: Git, entries: readonly RawEntry[]): Promise<Map<string, number>> {
  const shas = new Set<string>();
  for (const e of entries) {
    if (e.status !== "A") shas.add(e.oldSha);
    if (e.status !== "D") shas.add(e.newSha);
  }
  if (shas.size === 0) return new Map();
  const out = await git.run(["cat-file", "--batch-check=%(objectsize)"], `${[...shas].join("\n")}\n`);
  const sizes = out.trim().split("\n").map(Number);
  if (sizes.length !== shas.size || sizes.some((n) => !Number.isSafeInteger(n) || n < 0)) throw new Error("git cat-file: invalid blob sizes");
  return new Map([...shas].map((sha, i) => [sha, sizes[i]!]));
}

async function changeBytes(git: Git, entries: readonly RawEntry[], sizes: ReadonlyMap<string, number>, overFiles: boolean, max_bytes: number, signal: AbortSignal): Promise<number> {
  let bytes = 0;
  for (const e of entries) {
    if (e.status === "M" && e.oldSha === e.newSha) continue;
    const size = sizes.get(e.newSha)!;
    if (!overFiles && e.status === "M" && regularMode(e.oldMode) && regularMode(e.newMode) && size - sizes.get(e.oldSha)! <= max_bytes) {
      bytes += addedBytes(await readBlob(git, e.oldSha, signal), await readBlob(git, e.newSha, signal));
    } else {
      bytes += size;
    }
  }
  return bytes;
}

// Each path's conflict-marker-size, where the runner reads it: git's
// attributes, here in the head's tree.
async function markerSizes(git: Git, head: string, paths: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (paths.length === 0) return out;
  await git.run(["checkout", "-q", "--detach", head]);
  const attr = (await git.run(["check-attr", "-z", "--stdin", "conflict-marker-size"], paths.map((p) => `${p}\0`).join(""))).split("\0");
  for (let i = 0; i + 2 < attr.length; i += 3) {
    const size = Number.parseInt(attr[i + 2]!, 10);
    if (size > 0) out.set(attr[i]!, size);
  }
  return out;
}

// A conflict left in the tree: a `<<<<<<<` or `>>>>>>>` line of the path's
// marker size (7 by default), or main's label, as job.ts checks.
function holdsMarkers(text: string, main: string, size = 7): boolean {
  return new RegExp(`(?:^|\\n)(?:<{${size}}|>{${size}})(?:[ \\r\\n]|$)`).test(text) || new RegExp(`(?:^|\\n)>+ ${main}`).test(text);
}

// His note, or his last message: bounded and scrubbed as the runner's note is,
// and never sent if it holds the API key.
async function noteOf(d: DevinJobDeps, id: string, said: string | null): Promise<string | null> {
  const text = said ?? (await d.devin.lastMessage(id).catch(() => null));
  if (text === null) return null;
  if (holdsToken(text, d.apiKey)) throw new Failed("model", reason("token"), null, true);
  return scrubSecrets(text, d.githubTokens()).slice(0, NOTE_MAX);
}

async function isAncestor(git: Git, a: string, b: string): Promise<boolean> {
  try {
    await git.run(["merge-base", "--is-ancestor", a, b]);
    return true;
  } catch (e) {
    if (/^git merge-base: exit 1$/.test(reasonOf(e))) return false;
    throw e;
  }
}

function need(sha: string | null, what: string): string {
  if (sha === null) throw new Error(`the lease has no ${what}`);
  return sha;
}

function reasonOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function result(inputs: JobInputs, pushed: string | null, pr: number | null, note: string | null): BuildResult {
  return { pushed, pr_number: pr ?? inputs.pr_number, failed_step: null, note, usage: null, leak: false };
}
