// Git on the host, in the host's own clone. Its environment is built from
// nothing, so no global config, template, hook path or fsmonitor of the
// runner's user can reach it, and the clone's own .git is written only by this
// code. The GitHub token goes to git in its environment, never in argv or a file.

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
      // The machine's own config: on the Mac, Xcode's names the keychain as a
      // credential helper. Untested here: CI cannot write a system config.
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: AUTHOR.name,
      GIT_AUTHOR_EMAIL: AUTHOR.email,
      GIT_COMMITTER_NAME: AUTHOR.name,
      GIT_COMMITTER_EMAIL: AUTHOR.email,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    };
    return new Promise((resolve, reject) => {
      const child = execFile("git", args,
        { cwd: this.dir, env, signal: this.opts.signal, maxBuffer: 64 << 20 },
        (err, stdout, stderr) => (err ? reject(new Error(`git ${args[0]}: ${stderr.trim() || err.message}`)) : resolve(stdout)));
      if (input !== undefined) child.stdin?.end(input);
    });
  }

  async clone(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await this.run(["init", "-q"]);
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
  // Plain-text log of one Actions job (check-run id), if available.
  jobLog?(jobId: number, signal?: AbortSignal): Promise<string>;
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

  async jobLog(jobId: number, signal?: AbortSignal): Promise<string> {
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
    const res = await fetch(`${this.api}/repos/${this.repo}/actions/jobs/${jobId}/logs`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${this.token()}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
      redirect: "manual",
      signal: sig,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error(`GitHub jobLog ${jobId}: redirect without location`);
      // Follow the signed log URL without forwarding the GitHub token.
      const blob = await fetch(location, { signal: sig });
      if (!blob.ok) throw new Error(`GitHub jobLog ${jobId}: ${blob.status}`);
      return blob.text();
    }
    if (!res.ok) throw new Error(`GitHub jobLog ${jobId}: ${res.status}`);
    return res.text();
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
