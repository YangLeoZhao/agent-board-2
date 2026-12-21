// The real world: the deployed factory, the sandbox repository on GitHub, and the runner as
// a launchd job on the Mac (scripts/runner-service/). Leo runs it from his own account on
// the Mac (scripts/e2e/main.ts): GitHub actions are his, through `gh` and git with his
// sign-in; the runner is stopped and started with sudo launchctl; the server is restarted
// by deploying it again. Every outside command goes through `exec`, which the test of
// this file replaces (real.test.ts), so a wrong command fails in CI, not on Leo's time.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Owner } from "./owner.ts";
import type { Plan, World } from "./world.ts";

export type Exec = (cmd: string, args: readonly string[], opts?: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv }) => string;
export const run: Exec = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], ...opts }).trim();

export const LABEL = "com.agentboard2.runner";
export const PLIST = `/Library/LaunchDaemons/${LABEL}.plist`;
export const SANDBOX_REPO = "YangLeoZhao/factory-sandbox";
const PROBES_REPO = "YangLeoZhao/agent-board-2";
export const PROBES_STALE_MS = 3 * 60 * 60 * 1000; // probes.yml's 150-minute timeout and 30 minutes' margin

export function checkRehearsalRepo(repo: string): string | null {
  return repo === SANDBOX_REPO
    ? null
    : `e2e: refusing to run the rehearsal against ${repo} (only ${SANDBOX_REPO} is allowed); the rehearsal is retired until a sandbox deployment exists again`;
}

// Also verify the live Worker's GET /factory repo so a sandbox checkout pointed at a non-sandbox
// FACTORY_URL refuses before any scenario or owner mutation; fails closed if unverified (#240).
export async function checkDeployedRepo(
  owner: Pick<Owner, "info">,
): Promise<{ readonly refuse: string | null; readonly commit: string | null }> {
  let info: { readonly repo: string | null; readonly commit: string | null };
  try {
    info = await owner.info();
  } catch (e) {
    return {
      refuse: `e2e: could not verify the Worker's repo from GET /factory (${(e as Error).message}); refusing to run the rehearsal (only ${SANDBOX_REPO} is allowed)`,
      commit: null,
    };
  }
  if (info.repo === null || info.repo === "") {
    return {
      refuse: `e2e: GET /factory did not report a repo; refusing to run the rehearsal (only ${SANDBOX_REPO} is allowed)`,
      commit: info.commit,
    };
  }
  return { refuse: checkRehearsalRepo(info.repo), commit: info.commit };
}

export interface RealOptions {
  readonly url: string; // the Worker
  readonly token: string; // the owner's token
  readonly repo: string; // factory.deploy.json's repo.name
  readonly clone: string; // a clone of the sandbox repository, with Leo's push access
  readonly checkout: string; // agent-board-2 at the deployed commit, for `scripts/deploy/deploy.sh deploy`
  readonly configText: string; // factory.deploy.json
  readonly exec?: Exec;
  readonly log?: (line: string) => void;
}

export class RealWorld implements World {
  readonly name = "real" as const;
  // A session on Leo's account can stop on its usage limit; the runner waits it out (design §9).
  readonly patienceMs = 3 * 60 * 60 * 1000;
  readonly owner: Owner;
  readonly configText: string;
  private readonly o: RealOptions;
  private readonly exec: Exec;

  constructor(o: RealOptions) {
    const refused = checkRehearsalRepo(o.repo);
    if (refused !== null) throw new Error(refused);
    this.o = o;
    this.exec = o.exec ?? run;
    this.configText = o.configText;
    this.owner = new Owner(() => o.url, o.token, (l) => this.log(l));
  }

  log(line: string): void {
    (this.o.log ?? ((l: string) => console.log(l)))(`${new Date().toISOString()} ${line}`);
  }

  // The real model gets the words, which say exactly what is wanted; a reviewer reads them as the
  // requirement, so nothing of the scripted plan is added but the CI rule, which names the file
  // the sandbox's workflow reads for this ticket (as scripts/e2e/agent.ts writes it locally). The
  // rule asked for is the last build's, the one the review sees; a first build that writes another
  // is told so by the cause of its job (prompts/build.md).
  body(words: string, plan: Plan): string {
    const rules = (plan.build ?? []).map((b) => b.ci).filter((c) => c !== undefined);
    const [first, last] = [rules[0], rules.at(-1)];
    const lines = [words, ""];
    if (typeof last === "string") {
      lines.push(`- Create \`.e2e/ci/T<n>\`, where <n> is this ticket's number (the first line of ../job/ticket.md reads "# T<n>: ..."), containing exactly the line \`${last}\`.`);
      if (typeof first === "string" && first !== last) {
        lines.push(`- Builder: when the \`cause\` in ../job/context.json is \`approve\`, write \`${first}\` in it instead. CI is expected to fail on that; the build after it, with cause \`ci-failed\`, writes \`${last}\`.`);
      }
    }
    return `${lines.join("\n")}\n`;
  }

  private gh(args: readonly string[]): string {
    return this.exec("gh", ["api", ...args]);
  }

  async push(branch: string, files: Record<string, string | null>, message: string): Promise<string> {
    const c = this.o.clone;
    this.exec("git", ["-C", c, "fetch", "-q", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    this.exec("git", ["-C", c, "checkout", "-q", "-B", branch, `origin/${branch}`]);
    for (const [path, text] of Object.entries(files)) {
      const at = join(c, path);
      if (text === null) rmSync(at, { force: true });
      else {
        mkdirSync(dirname(at), { recursive: true });
        writeFileSync(at, text);
      }
    }
    this.exec("git", ["-C", c, "add", "-A"]);
    this.exec("git", ["-C", c, "commit", "-q", "-m", message]);
    this.exec("git", ["-C", c, "push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
    return this.exec("git", ["-C", c, "rev-parse", "HEAD"]);
  }

  // The probes (.github/workflows/probes.yml) use the same sandbox and merge into its main, and the
  // rehearsal moves the main they merge into (#207). A run of that workflow not completed, or a probe's
  // branch (`probe/<run>/...`) with a pull request open, is the probes running: the rehearsal does not
  // start. scripts/github-probes/run.ts refuses the other way round.
  // A run that has not started (queued behind another in the workflow's concurrency group, which waits) is
  // live. A started one is live until PROBES_STALE_MS after its latest attempt started (`run_started_at`; a
  // re-run keeps `created_at`): the workflow's 150-minute timeout and a margin. A pull request is live until
  // PROBES_STALE_MS after its last update. Older ones are left over from a cancelled or stuck run: reported,
  // with the command that clears each, but they do not block.
  probesRunning(now = Date.now()): { refuse: string | null; stale: string | null } {
    const runs: { id: number; status: string; created_at: string; run_started_at?: string; updated_at?: string }[] = JSON.parse(this.gh([
      `repos/${PROBES_REPO}/actions/workflows/probes.yml/runs?per_page=20`, "--jq",
      '[.workflow_runs[] | select(.status != "completed") | {id, status, created_at, run_started_at, updated_at}]']) || "[]");
    const started = (r: (typeof runs)[number]) => r.status === "in_progress" && !!r.run_started_at;
    const prs: { number: number; ref: string; updated_at: string }[] = JSON.parse(this.gh([`repos/${this.o.repo}/pulls?state=open&per_page=100`, "--jq",
      '[.[] | select(.head.ref | startswith("probe/")) | {number, ref: .head.ref, updated_at}]']) || "[]");
    const fresh = (at: string) => now - Date.parse(at) < PROBES_STALE_MS;
    const liveRun = (r: (typeof runs)[number]) => !started(r) || fresh(r.run_started_at!);
    const run = (r: (typeof runs)[number]) =>
      `run ${r.id} (${started(r) ? `in progress since ${r.run_started_at}` : `${r.status} since ${r.created_at}, not started`}; clear: gh run cancel ${r.id} -R ${PROBES_REPO})`;
    const pr = (p: (typeof prs)[number]) => `#${p.number} ${p.ref} (updated ${p.updated_at}; clear: gh api -X PATCH repos/${this.o.repo}/pulls/${p.number} -f state=closed)`;
    const [liveRuns, livePrs] = [runs.filter(liveRun), prs.filter((p) => fresh(p.updated_at))];
    const [oldRuns, oldPrs] = [runs.filter((r) => !liveRun(r)), prs.filter((p) => !fresh(p.updated_at))];
    const list = (rs: typeof runs, ps: typeof prs) => [...rs.map(run), ...ps.map(pr)].join("; ");
    return {
      refuse: liveRuns.length + livePrs.length === 0 ? null
        : `e2e: the probes are running against the sandbox: ${list(liveRuns, livePrs)}. Start the rehearsal once they end.`,
      stale: oldRuns.length + oldPrs.length === 0 ? null
        : `e2e: left over from probes runs over ${PROBES_STALE_MS / 3_600_000} hours old, not counted as running: ${list(oldRuns, oldPrs)}`,
    };
  }

  // Main's review rules, read as Leo (an admin): whether GitHub keeps an approval across a branch update
  // may turn on them (#207), so a run records them before and after. Classic protection and a ruleset's
  // pull-request rule are read apart; one that is absent (classic answers 404) or unreadable is recorded so.
  reviewRules(): string {
    const read = (args: readonly string[]) => {
      try {
        return this.gh(args);
      } catch (e) {
        return `unread (${String((e as Error).message).split("\n")[0]})`;
      }
    };
    const classic = read([`repos/${this.o.repo}/branches/main/protection/required_pull_request_reviews`, "--jq",
      "{dismiss_stale_reviews, require_code_owner_reviews, require_last_push_approval, required_approving_review_count}"]);
    const ruleset = read([`repos/${this.o.repo}/rules/branches/main`, "--jq", '[.[] | select(.type == "pull_request") | .parameters]']);
    return `classic ${classic}; ruleset ${ruleset}`;
  }

  async approvePr(pr: number, sha: string): Promise<void> {
    this.gh(["-X", "POST", `repos/${this.o.repo}/pulls/${pr}/reviews`, "-f", "event=APPROVE", "-f", `commit_id=${sha}`]);
  }
  async updatePr(pr: number, head: string): Promise<void> {
    this.gh(["-X", "PUT", `repos/${this.o.repo}/pulls/${pr}/update-branch`, "-f", `expected_head_sha=${head}`]);
  }
  async parents(sha: string): Promise<string[]> {
    return JSON.parse(this.gh([`repos/${this.o.repo}/commits/${sha}`, "--jq", "[.parents[].sha]"]));
  }
  async closePr(pr: number): Promise<void> {
    this.gh(["-X", "PATCH", `repos/${this.o.repo}/pulls/${pr}`, "-f", "state=closed"]);
  }
  // As Leo, around the factory. Branch protection binds admins too (setup record 1.5): this
  // merge is refused unless the PR meets the rules, which a factory PR in `ci` does not, and unless its
  // head is still `sha`.
  async mergePr(pr: number, sha: string): Promise<string> {
    return this.gh(["-X", "PUT", `repos/${this.o.repo}/pulls/${pr}/merge`, "-f", "merge_method=squash", "-f", `sha=${sha}`, "--jq", ".sha"]);
  }
  async mainSha(): Promise<string> {
    return this.gh([`repos/${this.o.repo}/git/ref/heads/main`, "--jq", ".object.sha"]);
  }

  // sudo for launchctl (§6.3), asked for once before the first scenario: `sudo -v` prompts on the terminal,
  // and nothing else sees the password. A timer keeps the credential fresh with `sudo -n -v`, which never
  // prompts, until `stop`, so a run of any length is unattended after its start (#237).
  holdSudo(everyMs = 60_000): { stop(): void } {
    this.exec("sudo", ["-v"]);
    let warned = false;
    const timer = setInterval(() => {
      try {
        this.exec("sudo", ["-n", "-v"]);
      } catch (e) {
        if (!warned) this.log(`sudo: the credential was not kept fresh, so launchctl will fail without prompting: ${String((e as Error).message).split("\n")[0]}`);
        warned = true;
      }
    }, everyMs);
    timer.unref();
    return { stop: () => clearInterval(timer) };
  }

  // Killed, not stopped: no report goes out, and the job's lease must expire (design §6.3).
  // Then booted out, so launchd does not start it again before the scenario does.
  // `-n` fails fast if the credential lapsed instead of prompting and stalling the run (#237).
  async killRunner(): Promise<void> {
    this.exec("sudo", ["-n", "launchctl", "kill", "SIGKILL", `system/${LABEL}`]);
    this.exec("sudo", ["-n", "launchctl", "bootout", `system/${LABEL}`]);
    this.log("runner: killed and booted out");
  }
  async startRunner(): Promise<void> {
    this.exec("sudo", ["-n", "launchctl", "bootstrap", "system", PLIST]);
    this.log("runner: bootstrapped");
  }
  checkoutCommit(): string {
    return this.exec("git", ["-C", this.o.checkout, "rev-parse", "HEAD"]);
  }
  // A deploy of the same commit through deploy.sh starts the Durable Object afresh,
  // sets BUILD_COMMIT from HEAD, and waits for /factory to answer with that commit (#232).
  // Pass DEPLOY_WAIT_S=600 because Cloudflare can take longer than the script's 180 s default
  // to switch the Durable Object to a new commit when checkout HEAD is ahead of what is live.
  async restartServer(): Promise<void> {
    const tokenFile = process.env.FACTORY_TOKEN_FILE;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DEPLOY_WAIT_S: process.env.DEPLOY_WAIT_S ?? "600",
      ...(tokenFile ? { FACTORY_TOKEN_FILE: resolve(tokenFile) } : {}),
    };
    this.exec("bash", ["scripts/deploy/deploy.sh", "deploy", this.o.url], { cwd: this.o.checkout, env });
    this.log("server: deployed again");
  }
  // GitHub's answer cannot be held: the restart races the merge call instead (design §6.8).
  holdMergeAnswer(): { release(): void } {
    return { release() {} };
  }
}
