// Git on the host, in the host's own clone. Only the runner's code and the
// repository's committed contents reach it: no system or global config, no
// hooks, no fsmonitor, no credential helper. The GitHub token goes to git in
// its environment, never in argv or a file.

import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";

export const AUTHOR = { name: "agent-board factory", email: "factory@agent-board.invalid" };

export interface GitOptions {
  url: string; // the remote, e.g. https://github.com/owner/name.git
  token: () => string; // the current GitHub token: a heartbeat may replace it
  signal: AbortSignal;
}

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
      HOME: "/nonexistent",
      LANG: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_LFS_SKIP_SMUDGE: "1",
      GIT_AUTHOR_NAME: AUTHOR.name,
      GIT_AUTHOR_EMAIL: AUTHOR.email,
      GIT_COMMITTER_NAME: AUTHOR.name,
      GIT_COMMITTER_EMAIL: AUTHOR.email,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    };
    const hardened = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "credential.helper=",
      "-c", "commit.gpgSign=false", "-c", "core.autocrlf=false"];
    return new Promise((resolve, reject) => {
      const child = execFile("git", [...hardened, ...args],
        { cwd: this.dir, env, signal: this.opts.signal, maxBuffer: 64 << 20 },
        (err, stdout, stderr) => (err ? reject(new Error(`git ${args[0]}: ${stderr.trim() || err.message}`)) : resolve(stdout)));
      if (input !== undefined) child.stdin?.end(input);
    });
  }

  async clone(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await this.run(["init", "-q", "--template="]);
    await this.run(["remote", "add", "origin", this.opts.url]);
    await this.run(["fetch", "-q", "--no-tags", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
  }

  // Makes sure a commit is present, fetching it by id if no branch holds it.
  async need(sha: string): Promise<void> {
    if (await this.has(sha)) return;
    await this.run(["fetch", "-q", "--no-tags", "origin", sha]);
  }

  has(sha: string): Promise<boolean> {
    return this.run(["cat-file", "-e", `${sha}^{commit}`]).then(() => true, () => false);
  }


  // Pushes `sha` to `branch`. With `expect`, only if the branch is exactly
  // there (a compare-and-swap); without, it overwrites whatever is there.
  async push(sha: string, branch: string, expect: string | null): Promise<void> {
    const ref = `refs/heads/${branch}`;
    const lease = expect === null ? ["--force"] : [`--force-with-lease=${ref}:${expect}`];
    await this.run(["push", "-q", "--no-verify", ...lease, "origin", `${sha}:${ref}`]);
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

  constructor(api: string, repo: string, base: string, token: () => string) {
    this.api = api;
    this.repo = repo;
    this.base = base;
    this.token = token;
  }

  async findOrOpen(branch: string, title: string): Promise<number> {
    const owner = this.repo.split("/")[0]!;
    const head = encodeURIComponent(`${owner}:${branch}`);
    const open = await this.call("GET", `pulls?head=${head}&state=open&per_page=100`);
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
      signal: AbortSignal.timeout(30_000),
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
