// Git on the host, in the host's own clone. Its environment is built from
// nothing, so no global config, hook path or fsmonitor of the runner's user
// can reach it. `init --template=` keeps the machine's template directory out,
// so the clone's own .git is written only by this code. The GitHub token goes
// to git in its environment, never in argv or a file.
//
// Each git runs in a process group of its own, killed whole when the lease is
// lost or GIT_TIMEOUT_MS passes: killing git alone leaves its HTTP helper
// running, with the token in its environment.

import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";

export const AUTHOR = { name: "agent-board factory", email: "factory@agent-board.invalid" };

export interface GitOptions {
  url: string; // the remote, e.g. https://github.com/owner/name.git
  token: () => string; // the current GitHub token: a heartbeat may replace it
  signal: AbortSignal;
  timeoutMs: number;
}

// A stalled connection would otherwise hold the job, and its live lease, forever.
export const GIT_TIMEOUT_MS = 10 * 60_000;
export const GITHUB_TIMEOUT_MS = 30_000;
const OUTPUT_MAX = 64 << 20;

export class Git {
  readonly dir: string;
  private readonly opts: GitOptions;

  constructor(dir: string, opts: GitOptions) {
    this.dir = dir;
    this.opts = opts;
  }

  run(args: readonly string[], input?: string): Promise<string> {
    const basic = Buffer.from(`x-access-token:${this.opts.token()}`).toString("base64");
    const env = {
      PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
      // The machine's own config: on the Mac, Xcode's names the keychain as a
      // credential helper. Untested here: CI cannot write a system config.
      GIT_CONFIG_NOSYSTEM: "1",
      // A refused token would otherwise ask for a password on the terminal
      // the runner was started from, and wait there.
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: AUTHOR.name,
      GIT_AUTHOR_EMAIL: AUTHOR.email,
      GIT_COMMITTER_NAME: AUTHOR.name,
      GIT_COMMITTER_EMAIL: AUTHOR.email,
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
      // Git sends the header on to wherever a redirect points, scoped to the
      // remote's URL or not, so it follows none.
      GIT_CONFIG_KEY_1: "http.followRedirects",
      GIT_CONFIG_VALUE_1: "false",
    };
    return new Promise((resolve, reject) => {
      const { signal, timeoutMs } = this.opts;
      if (signal.aborted) return reject(new Error(`git ${args[0]}: aborted`));
      const child = spawn("git", args, { cwd: this.dir, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      let why: string | null = null;
      const kill = (reason: string) => {
        why ??= reason;
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // the group has already exited
        }
      };
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      const keep = (into: Buffer[]) => (b: Buffer) => {
        into.push(b);
        if ((size += b.length) > OUTPUT_MAX) kill(`more than ${OUTPUT_MAX} bytes of output`);
      };
      child.stdout.on("data", keep(out));
      child.stderr.on("data", keep(err));
      const onAbort = () => kill("aborted");
      signal.addEventListener("abort", onAbort);
      const timer = setTimeout(() => kill(`no answer in ${timeoutMs} ms`), timeoutMs);
      const done = (e: Error | null, code: number | null) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        const stderr = Buffer.concat(err).toString("utf8").trim();
        if (e === null && why === null && code === 0) resolve(Buffer.concat(out).toString("utf8"));
        else reject(new Error(`git ${args[0]}: ${why ?? (stderr || e?.message || `exit ${code}`)}`));
      };
      child.on("error", (e) => done(e, null));
      child.on("close", (code) => done(null, code));
      child.stdin.on("error", () => {}); // git may exit before reading it all
      child.stdin.end(input);
    });
  }

  async clone(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await this.run(["init", "-q", "--template="]);
    await this.run(["remote", "add", "origin", this.opts.url]);
    await this.run(["fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
  }

  // Makes sure a commit is present, fetching it by id if no branch holds it.
  async need(sha: string): Promise<void> {
    if (await this.has(sha)) return;
    await this.run(["fetch", "-q", "origin", sha]);
  }

  has(sha: string): Promise<boolean> {
    return this.run(["cat-file", "-e", `${sha}^{commit}`]).then(() => true, () => false);
  }

  // Pushes `sha` to `branch`. With `expect`, only if the branch is exactly
  // there (a compare-and-swap); without, it overwrites whatever is there.
  async push(sha: string, branch: string, expect: string | null): Promise<void> {
    const ref = `refs/heads/${branch}`;
    const lease = expect === null ? ["--force"] : [`--force-with-lease=${ref}:${expect}`];
    await this.run(["push", "-q", ...lease, "origin", `${sha}:${ref}`]);
  }
}

export interface PullRequests {
  // The number of the open PR from `branch`, opening one if there is none.
  findOrOpen(branch: string, title: string): Promise<number>;
}

export class GitHubPulls implements PullRequests {
  private readonly api: string; // https://api.github.com
  private readonly repo: string;
  private readonly base: string;
  private readonly token: () => string;
  private readonly signal: AbortSignal; // the job's: no call is made, or finished, once the lease is lost
  private readonly timeoutMs: number;

  constructor(api: string, repo: string, base: string, token: () => string, signal: AbortSignal, timeoutMs: number) {
    this.api = api;
    this.repo = repo;
    this.base = base;
    this.token = token;
    this.signal = signal;
    this.timeoutMs = timeoutMs;
  }

  async findOrOpen(branch: string, title: string): Promise<number> {
    const owner = this.repo.split("/")[0]!;
    const head = encodeURIComponent(`${owner}:${branch}`);
    const open = await this.call("GET", `pulls?head=${head}&per_page=100`); // GitHub lists open PRs unless asked otherwise
    if (Array.isArray(open) && open.length > 0) return number(open[0]);
    return number(await this.call("POST", "pulls", { title, head: branch, base: this.base, body: "" }));
  }

  private async call(method: string, path: string, body?: object): Promise<unknown> {
    const res = await fetch(`${this.api}/repos/${this.repo}/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token()}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(this.timeoutMs)]),
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status}`);
    return res.json();
  }
}

function number(pr: unknown): number {
  const n = (pr as { number?: unknown } | null)?.number;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) throw new Error("GitHub: a pull request without a number");
  return n;
}
