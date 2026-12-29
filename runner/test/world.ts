// A world for the runner's tests: local git repositories served over HTTP, a
// fake server that speaks the runner protocol and GitHub's pull-request calls,
// the scripted agent in place of Claude Code, and `main` run against them.
// Everything it creates is removed when the test finishes.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import type {
  Answers, BuildResult, Config, HeartbeatReply, JobContext, JobKind, LeaseGrant, LeaseRequest, ReportReply, ReviewResult,
} from "../../core/types.ts";
import { main, type Os } from "../main.ts";
import type { OpenProposal } from "../replies.ts";
import { GitHttp } from "./git-http.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const FAKE_AGENT = join(ROOT, "runner", "fake-agent.ts");
export const LIMA_FAKE_AGENT = "/usr/local/lib/factory/fake-agent.ts";
export const REPO = "owner/name";
export const PROBE_PASSES = "0";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "Tester", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "Tester", GIT_COMMITTER_EMAIL: "t@t.invalid", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
}

export interface Pr {
  number: number;
  head: string;
  base: string;
  title: string;
  state?: "open" | "closed";
}

export class World {
  readonly dir = mkdtempSync(join(tmpdir(), "runner-test-"));
  readonly origin = join(this.dir, "remote", `${REPO}.git`);
  readonly seed = join(this.dir, "seed");
  readonly factory = join(this.dir, "factory");
  readonly work = join(this.dir, "work");
  readonly log: string[] = [];
  readonly gitHttp = new GitHttp(join(this.dir, "remote"));
  main_sha = "";

  // The fake server's state and its knobs.
  grants: LeaseGrant[] = [];
  leases = 0; // lease requests
  limitedFlags: boolean[] = []; // the `limited` flag of each lease request
  oldImageFlags: (boolean | undefined)[] = [];
  reports: (BuildResult | ReviewResult)[] = [];
  reportAttempts = 0;
  failLeases = 0; // answer the first N lease requests with 503
  failHeartbeats = false; // answer every heartbeat with 500
  failReports = 0; // answer the first N report attempts with 500
  heartbeats = 0;
  heartbeat: () => HeartbeatReply = () => ({ live: true, github: null });
  // The checkers' door. Null: a server from before it, which knows no such call.
  proposals: OpenProposal[] | null = null;
  checkerStatus = 200; // of every answer to the question of what to check
  refuseLease: object | null = null; // the body of a 409 to every lease request
  answers: { id: number; key: string | undefined; body: Answers }[] = []; // every answer sent, taken or not
  answerWith: (number | "drop")[] = []; // the next answers get these statuses, or no reply at all
  calls: string[] = []; // each call to the factory's server but the heartbeats, in order
  pulls: Pr[] = [];
  jobLogs = new Map<number, string | number | { status?: number; body?: string; redirect?: string }>();
  githubToken = "ghs_first";
  githubAuth: string[] = []; // the token on each GitHub call
  logStorageAuth: (string | undefined)[] = []; // authorization header received by the redirect target
  failPulls: boolean | "GET" = false; // fail every pulls call, or only the lookup
  pullsGate: Promise<void> = Promise.resolve(); // the lookup of open PRs is answered once this resolves
  private url = "";
  private logStorageUrl = "";
  private onReport: (() => void) | null = null;
  private configEdit: (c: Config) => void = () => {};

  constructor() {
    for (const d of [this.seed, this.factory, join(this.factory, "prompts"), this.work]) mkdirSync(d, { recursive: true });
    git(this.dir, "init", "-q", "--bare", "-b", "main", this.origin);
    git(this.seed, "init", "-q", "-b", "main");
    git(this.seed, "remote", "add", "origin", this.origin);
    this.commit("main", {
      "README.md": "hello\n",
      "src/a.ts": "line 1\nline 2\nline 3\nline 4\nline 5\n",
      "CLAUDE.md": "build guidance\n",
      "sub/CLAUDE.md": "nested guidance\n",
      ".claude/settings.json": "{\"hooks\":{}}\n",
      ".claude/settings.local.json": "{}\n",
      ".claude/commands/x.md": "a command\n",
      ".mcp.json": "{\"mcpServers\":{}}\n",
    });
    this.main_sha = this.head("main")!;
    this.config();
  }

  // Commits `files` on `branch` of the seed clone and pushes it to origin.
  commit(branch: string, files: Record<string, string | null>, message = "change"): string {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) git(this.seed, "rm", "-q", path);
      else {
        mkdirSync(dirname(join(this.seed, path)), { recursive: true });
        writeFileSync(join(this.seed, path), text);
      }
    }
    git(this.seed, "add", "-A");
    git(this.seed, "commit", "-q", "-m", message);
    git(this.seed, "push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`);
    return git(this.seed, "rev-parse", "HEAD");
  }

  head(branch: string): string | null {
    try {
      return git(this.origin, "rev-parse", "-q", "--verify", `refs/heads/${branch}^{commit}`);
    } catch {
      return null;
    }
  }

  // factory.config.json with the scripted agent in place of `claude`. Under
  // the Lima sandbox the script's host path means nothing inside the VM, so
  // the image's copy of it is named instead (build-image installs it there).
  config(edit: (c: Config) => void = () => {}): void {
    this.configEdit = edit;
    this.writeConfig(process.env["RUNNER_SANDBOX"] === "lima");
  }

  // Switches factory.config.json back to the host's scripted agent for a test
  // that forces LocalSandboxes even when RUNNER_SANDBOX=lima is set.
  useLocalAgent(): void {
    this.writeConfig(false);
  }

  private writeConfig(lima: boolean): void {
    const c = JSON.parse(readFileSync(join(ROOT, "factory.config.json"), "utf8")) as Config;
    const agent0 = lima ? LIMA_FAKE_AGENT : FAKE_AGENT;
    for (const k of ["build", "review"] as const) c.agent[k] = [agent0, ...c.agent[k].slice(1)];
    // The stand-in's prompt is a JSON script: `0` does nothing, so the probe
    // passes. The real prompt, which the stand-in cannot parse, fails it.
    c.agent.probe = [agent0, ...c.agent.probe.slice(1, -1), PROBE_PASSES];
    this.configEdit(c);
    writeFileSync(join(this.factory, "factory.config.json"), JSON.stringify(c));
  }

  // A lease for ticket 12, whose prompt file is the agent's script.
  grant(kind: JobKind, script: object, over: Partial<LeaseGrant> & { pr_number?: number | null; context?: JobContext; wall_s?: number; max_files?: number; max_bytes?: number; title?: string; body?: string; hard?: boolean } = {}): LeaseGrant {
    const text = JSON.stringify(script);
    const file = `prompts/${kind}.md`;
    writeFileSync(join(this.factory, file), text);
    const { pr_number = null, context = { cause: kind === "build" ? "approve" : "ci-passed" }, wall_s = 60, max_files = 60, max_bytes = 400000, title = "Add a feature", body = "The body.", hard, ...rest } = over;
    const g: LeaseGrant = {
      job: 40, token: 91, kind,
      inputs: {
        ticket: { id: 12, title, body, spec_hash: "h", ...(hard === undefined ? {} : { hard }) },
        repo: REPO, branch: "factory/T12-1", pr_number,
        prompt: { file, hash: createHash("sha256").update(text).digest("hex") },
        model: "claude-opus-5-5",
        limits: { wall_s, max_turns: 150, max_files, max_bytes },
        context, config_hash: "c",
      },
      head_at_lease: null, main_sha: this.main_sha,
      github: { token: this.githubToken, expires: Date.now() + 3_600_000 },
      heartbeat_s: 30,
      ...rest,
    };
    this.grants.push(g);
    return g;
  }

  runnerConfig(over: Record<string, string | undefined> = {}): string {
    writeFileSync(join(this.dir, "credential"), "runner-credential\n");
    writeFileSync(join(this.dir, "model-token"), "model-token-for-tests\n", { mode: 0o600 });
    const path = join(this.dir, "runner.json");
    writeFileSync(path, JSON.stringify({
      server: this.url, credential_file: join(this.dir, "credential"), token_file: join(this.dir, "model-token"),
      work_dir: this.work, github_api: this.url, git_url: `${this.gitHttp.url}/{repo}.git`,
      factory_config: join(this.factory, "factory.config.json"), ...over,
    }));
    return path;
  }

  // Runs the runner until the server has a report, or until `until` resolves.
  async run(opts: { env?: Record<string, string>; os?: FakeOs; until?: Promise<void>; runner?: Record<string, string | undefined> } = {}): Promise<number> {
    const stop = new AbortController();
    onTestFinished(() => stop.abort()); // a test that timed out leaves no runner behind
    const reported = new Promise<void>((r) => (this.onReport = r));
    void (opts.until ?? reported).then(() => stop.abort());
    const env = opts.env ?? {
      RUNNER_UNSAFE_LOCAL: "1",
      ...(process.env["RUNNER_SANDBOX"] === "lima" ? { RUNNER_SANDBOX: "lima" } : {}),
    };
    this.writeConfig(env["RUNNER_SANDBOX"] === "lima");
    return main([this.runnerConfig(opts.runner)], env, opts.os ?? new FakeOs(), stop.signal, (l) => this.log.push(l));
  }

  get result(): BuildResult & ReviewResult {
    return this.reports.at(-1) as BuildResult & ReviewResult;
  }

  async serve(): Promise<void> {
    const server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    server.unref();
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const storage = createServer((req, res) => {
      this.logStorageAuth.push(req.headers.authorization);
      const id = Number(req.url?.replace(/^\/blob\//, ""));
      const entry = this.jobLogs.get(id);
      if (typeof entry === "string") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end(entry);
        return;
      }
      if (entry && typeof entry === "object") {
        res.writeHead(entry.status ?? 200, { "content-type": "text/plain; charset=utf-8" });
        res.end(entry.body ?? "");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => storage.listen(0, "127.0.0.1", r));
    storage.unref();
    this.logStorageUrl = `http://127.0.0.1:${(storage.address() as AddressInfo).port}`;
    await this.gitHttp.listen();
    onTestFinished(async () => {
      server.closeAllConnections();
      server.close();
      storage.closeAllConnections();
      storage.close();
      await this.gitHttp.close();
      rmSync(this.dir, { recursive: true, force: true });
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body = "";
    for await (const chunk of req) body += chunk;
    const send = (status: number, v?: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(v === undefined ? undefined : JSON.stringify(v));
    };
    const auth = req.headers.authorization ?? "";
    if (/^\/(runner|checker)\//.test(req.url ?? "") && req.url !== "/runner/heartbeat") this.calls.push(`${req.method} ${req.url}`);
    if (req.url?.startsWith("/checker/") && this.proposals !== null) {
      if (auth !== "Bearer runner-credential") return send(401);
      if (req.method === "GET" && this.checkerStatus !== 200) return send(this.checkerStatus, { error: "as the test says" });
      if (req.method === "GET") return send(200, { proposals: this.proposals });
      const id = Number(/^\/checker\/proposals\/(\d+)\/answer$/.exec(req.url)?.[1]);
      const answers = JSON.parse(body) as Answers;
      this.answers.push({ id, key: req.headers["idempotency-key"] as string | undefined, body: answers });
      const status = this.answerWith.shift();
      if (status === "drop") return void req.socket.destroy();
      if (status !== undefined) return send(status, { error: "as the test says" });
      this.proposals = this.proposals.filter((p) => p.id !== id);
      const { note: _, ...said } = answers;
      return send(200, { recorded: true, verdict: Object.values(said).every((v) => v) ? "pass" : "veto" });
    }
    if (req.url?.startsWith("/runner/")) {
      if (auth !== "Bearer runner-credential") return send(401);
      if (req.url === "/runner/lease") {
        const lease = JSON.parse(body) as LeaseRequest;
        this.oldImageFlags.push(lease.old_image);
        if (++this.leases <= this.failLeases) return send(503);
        if (this.refuseLease !== null) return send(409, this.refuseLease);
        this.limitedFlags.push(lease.limited);
        const g = this.grants.shift();
        if (g === undefined) return void setTimeout(() => send(204), 50);
        return send(200, g);
      }
      if (req.url === "/runner/heartbeat") {
        this.heartbeats++;
        if (this.failHeartbeats) return send(500);
        return send(200, this.heartbeat());
      }
      if (req.url === "/runner/report") {
        if (++this.reportAttempts <= this.failReports) return send(500);
        this.reports.push((JSON.parse(body) as { result: BuildResult | ReviewResult }).result);
        send(200, { accepted: true } satisfies ReportReply);
        return this.onReport?.();
      }
    }
    const pulls = `/repos/${REPO}/pulls`;
    if (req.url?.startsWith(pulls)) {
      this.githubAuth.push(auth.replace(/^Bearer /, ""));
      if (this.failPulls === true || (this.failPulls === "GET" && req.method === "GET")) return send(502, { message: "Server Error" });
      if (req.method === "GET") {
        await this.pullsGate;
        const q = new URL(req.url, this.url).searchParams;
        const state = q.get("state") ?? "open"; // GitHub's default
        return send(200, this.pulls.filter((p) => `owner:${p.head}` === q.get("head") && (state === "all" || (p.state ?? "open") === state)));
      }
      const { title, head, base } = JSON.parse(body) as Pr;
      const pr = { number: 57 + this.pulls.length, head, base, title };
      this.pulls.push(pr);
      return send(201, pr);
    }
    const logsPrefix = `/repos/${REPO}/actions/jobs/`;
    if (req.url?.startsWith(logsPrefix) && req.url.endsWith("/logs")) {
      this.githubAuth.push(auth.replace(/^Bearer /, ""));
      const id = Number(req.url.slice(logsPrefix.length, -"/logs".length));
      const entry = this.jobLogs.get(id);
      if (entry === undefined) return send(404);
      if (typeof entry === "number") return send(entry);
      const location = typeof entry === "object" && entry.redirect !== undefined
        ? entry.redirect
        : `${this.logStorageUrl}/blob/${id}`;
      res.writeHead(302, { location });
      res.end();
      return;
    }
    send(404);
  }
}

export class FakeOs implements Os {
  awake: number[] = []; // pids a caffeinate assertion was taken for
  released = 0;
  readonly v1Loaded: boolean;
  constructor(v1Loaded = false) {
    this.v1Loaded = v1Loaded;
  }
  keepAwake(pid: number): Promise<{ stop(): void }> {
    this.awake.push(pid);
    return Promise.resolve({ stop: () => void this.released++ });
  }
  launchdLoaded(label: string): Promise<boolean> {
    return Promise.resolve(label === "com.agentboard.runner" && this.v1Loaded);
  }
}

export async function world(): Promise<World> {
  const w = new World();
  await w.serve();
  return w;
}
