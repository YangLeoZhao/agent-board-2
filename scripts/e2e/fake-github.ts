// A stand-in for GitHub and factory-sandbox, backed by a real git repository, for the
// local runs of scripts/e2e/. The runner clones and pushes over git's HTTP protocol
// (runner/test/git-http.ts), and every REST answer the adapter and the runner read is
// computed from that repository with git. Its rules are the sandbox's branch protection
// (setup record 1.5), and its answers are those GitHub gave the probes on Dec 10, 2026
// (scripts/e2e/recorded.json, checked by scripts/e2e/fake-github.test.ts).
//
// Why a third fake: the probes' (scripts/github-probes/fake-sandbox.ts) keeps files in
// memory, so a real runner cannot push to it; the simulation's (server/sim/github.ts) sits
// behind GitHubPort and never sees HTTP. This one is the only one a runner and the deployed
// Worker can both talk to.
//
// CI: the `ci` check of a ticket's branch (`factory/T<id>-<n>`) ends as `.e2e/ci/T<id>`
// in its head's tree says: absent or "pass", "fail", "flaky" (fails, then passes when
// re-run), "error" (times out, then passes when re-run) or "hang". The rule names its
// ticket, so one merged into main touches no other ticket, and main's own CI reads none.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GitHttp } from "../../runner/test/git-http.ts";
import { normalizeOwner, ownersForFile, parseCodeowners } from "../../server/github/codeowners.ts";
import { REVIEW_ACROSS } from "../../server/sim/github.ts";

export type Webhook = (event: string, payload: Record<string, unknown>) => void;

export interface FakeOptions {
  readonly repo: string; // owner/name
  readonly owner: string; // the code owner's login
  readonly installations: Readonly<Record<string, string>>; // installation id -> the App's bot login
  readonly ciMs?: number; // how long a check run takes
  readonly codeowners?: string;
  readonly checks?: readonly string[]; // required check names to emit per commit
}

interface Pull {
  number: number;
  head: string; // the branch
  sha: string; // the head as GitHub last saw it
  author: string;
  title: string;
  state: "open" | "closed";
  merged: boolean;
  merge_commit_sha: string | null;
}
interface Review { id: number; pr: number; user: string; state: string; commit_id: string }
interface CheckRun { id: number; name: string; head_sha: string; status: string; conclusion: string | null; suite: number; started: number; attempt: number; rule: string }
interface WorkflowRun { id: number; suite: number; head_sha: string; attempt: number }
interface Issue { number: number; title: string; body: string; state: string; user: string; comments: { id: number; user: string; body: string }[] }
interface Status { id: number; sha: string; context: string; state: string; at: number }

const RECORDED = {
  stale: { status: 409, message: "Head branch was modified. Review and try the merge again." },
  approval: { status: 405, message: "At least 1 approving review is required by reviewers with write access." },
  merged: { status: 200, message: "Pull Request successfully merged" },
  conflict: { status: 409, message: "Merge conflict" },
  self: { status: 422, message: "Unprocessable Entity" },
};

export class FakeGitHub {
  readonly opts: Required<FakeOptions>;
  readonly dir: string;
  readonly bare: string;
  private readonly work: string;
  private readonly gitHttp: GitHttp;
  private readonly server: Server;
  url = ""; // the REST API
  gitUrl = ""; // runner.json's git_url: `${gitUrl}` with {repo}
  webhook: Webhook | null = null;
  // While set, a merge call is carried out at once and answered only when this resolves:
  // a server restarted meanwhile never hears the answer (design §6.8).
  mergeHold: Promise<void> | null = null;
  now: () => number = () => Date.now();
  // How long a check run takes from now on; a fixture may stretch it so a re-run stays pending.
  ciMs: number;
  // What GitHub's merge of main does with an approval when the diff is unchanged: it has done both (#207).
  updateFate: "moved" | "dismissed" = REVIEW_ACROSS.apiUpdate;
  // What the tests read: every API request, method and path.
  readonly requests: { method: string; path: string; who: string }[] = [];

  private ids = 1000;
  private readonly pulls = new Map<number, Pull>();
  private readonly issues = new Map<number, Issue>();
  private readonly reviews: Review[] = [];
  private readonly runs: CheckRun[] = [];
  private readonly workflows: WorkflowRun[] = [];
  private readonly statuses: Status[] = [];
  private readonly tokens = new Map<string, string>(); // token -> login
  private readonly webFlow = new Set<string>(); // commits GitHub made: branch updates
  private refs = new Map<string, string>(); // branch -> sha, as last seen
  private nextNumber = 1;
  private ticker: NodeJS.Timeout | null = null;

  constructor(opts: FakeOptions) {
    this.opts = { ciMs: 300, codeowners: `owned/ @${opts.owner}\n/.github/ @${opts.owner}\n`, checks: ["ci"], ...opts };
    this.ciMs = this.opts.ciMs;
    this.dir = mkdtempSync(join(tmpdir(), "fake-github-"));
    this.bare = join(this.dir, "git", `${opts.repo}.git`);
    this.work = join(this.dir, "work");
    this.gitHttp = new GitHttp(join(this.dir, "git"));
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<this> {
    mkdirSync(dirname(this.bare), { recursive: true });
    this.git(["init", "-q", "--bare", "-b", "main", this.bare], this.dir);
    this.git(["clone", "-q", this.bare, this.work], this.dir);
    this.write({ "README.md": "factory sandbox\n", CODEOWNERS: this.opts.codeowners, "src/app.py": "def answer():\n    return 41\n" });
    this.commitAndPush("main", "initial", this.opts.owner);
    await this.gitHttp.listen();
    this.gitUrl = `${this.gitHttp.url}/{repo}.git`;
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    this.sync();
    this.ticker = setInterval(() => this.tick(), 50);
    return this;
  }

  async close(): Promise<void> {
    if (this.ticker !== null) clearInterval(this.ticker);
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
    await this.gitHttp.close();
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 });
  }

  // ------------------------------------------------------------------ git

  git(args: readonly string[], cwd = this.bare, env: Record<string, string> = {}): string {
    return execFileSync("git", args, {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: this.dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...env },
    }).trimEnd();
  }

  private tryGit(args: readonly string[]): { ok: boolean; out: string } {
    try {
      return { ok: true, out: this.git(args) };
    } catch (e) {
      return { ok: false, out: String((e as { stdout?: string }).stdout ?? "") };
    }
  }

  private ident(login: string): Record<string, string> {
    const email = `${login.replace(/\[bot\]$/, "")}@users.noreply.github.com`;
    return { GIT_AUTHOR_NAME: login, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: login, GIT_COMMITTER_EMAIL: email };
  }

  private write(files: Readonly<Record<string, string | null>>): void {
    for (const [path, text] of Object.entries(files)) {
      const at = join(this.work, path);
      if (text === null) rmSync(at, { force: true });
      else {
        mkdirSync(dirname(at), { recursive: true });
        writeFileSync(at, text);
      }
    }
  }

  private commitAndPush(branch: string, message: string, login: string): string {
    this.git(["add", "-A"], this.work);
    this.git(["commit", "-q", "--allow-empty", "-m", message], this.work, this.ident(login));
    this.git(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], this.work);
    return this.git(["rev-parse", "HEAD"], this.work);
  }

  // A person's commit on a branch, made from that branch's tip: what the World's outside actions use.
  commit(branch: string, files: Readonly<Record<string, string | null>>, login = this.opts.owner, message = "a person's commit"): string {
    this.git(["fetch", "-q", "origin", `+refs/heads/*:refs/remotes/origin/*`], this.work);
    this.git(["checkout", "-q", "-B", branch, `origin/${branch}`], this.work);
    this.write(files);
    const sha = this.commitAndPush(branch, message, login);
    this.sync();
    return sha;
  }

  // `commit`, made only when no reading of pull request `pr` is under way: one has asked for the pull request
  // and not yet for its reviews. That is enough because the factory has one reading of a pull request out at a
  // time (`out` in server/observer.ts), and a reading of a pull request on the owner's paths always ends with
  // its reviews. Another pull request's reading may never ask for reviews: wait only for one the owner approved.
  async commitBetweenReadings(pr: number, branch: string, files: Readonly<Record<string, string | null>>, login: string, message: string, ms: number): Promise<string> {
    const pull = `/repos/${this.opts.repo}/pulls/${pr}`;
    const underWay = () => {
      for (let i = this.requests.length - 1; i >= 0; i--) {
        const r = this.requests[i]!;
        if (r.method !== "GET") continue;
        if (r.path === pull) return true;
        if (r.path.startsWith(`${pull}/reviews`)) return false;
      }
      return false;
    };
    const until = Date.now() + ms;
    while (underWay()) {
      if (Date.now() >= until) throw new Error(`#${pr}: a reading still under way after ${ms} ms; no commit made`);
      await new Promise((r) => setTimeout(r, 10));
    }
    // No await from the last look to here: `commit` runs to its end without serving a request.
    return this.commit(branch, files, login, message);
  }

  branchSha(branch: string): string | null {
    const r = this.tryGit(["rev-parse", "--verify", "-q", `refs/heads/${branch}`]);
    return r.ok ? r.out : null;
  }

  private isAncestor(a: string, b: string): boolean {
    return this.tryGit(["merge-base", "--is-ancestor", a, b]).ok;
  }

  // ------------------------------------------------------------------ what GitHub notices

  // Reads the branches, and acts on what moved: a PR's new head moves, leaves or dismisses its
  // approvals as REVIEW_ACROSS says for how the head was made, starts CI, and is announced.
  sync(): void {
    const now = new Map<string, string>();
    for (const line of this.git(["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"]).split("\n")) {
      if (line === "") continue;
      const [b, sha] = line.split(" ") as [string, string];
      now.set(b, sha);
    }
    for (const [b, sha] of now) {
      if (this.refs.get(b) === sha) continue;
      this.ciFor(sha, b);
      if (b === "main") {
        this.emit("push", { ref: "refs/heads/main", after: sha });
        continue;
      }
      for (const p of this.pulls.values()) {
        if (p.head !== b || p.state !== "open") continue;
        const fate = this.reviewFate(p.sha, sha);
        for (const r of this.reviews) {
          if (r.pr !== p.number || r.state !== "APPROVED") continue;
          if (fate === "dismissed") r.state = "DISMISSED";
          else if (fate === "moved" && r.commit_id === p.sha) r.commit_id = sha;
        }
        p.sha = sha;
        this.emit("pull_request", { action: "synchronize", pull_request: this.pullJson(p) });
      }
    }
    this.refs = now;
  }

  // GitHub's merge of main (the diff the same or not), a merge of main pushed with git, or a content push.
  private reviewFate(from: string, to: string): "moved" | "dismissed" | "left" {
    const diff = (sha: string) => this.git(["diff", "--no-renames", this.git(["merge-base", "refs/heads/main", sha]), sha]);
    if (this.webFlow.has(to)) return diff(from) === diff(to) ? this.updateFate : REVIEW_ACROSS.apiUpdateNear;
    const parents = this.git(["rev-list", "--parents", "-n", "1", to]).split(" ").slice(1);
    return parents.length === 2 && parents.includes(from) ? REVIEW_ACROSS.gitMerge : REVIEW_ACROSS.contentPush;
  }

  private ciRule(sha: string, branch: string | null): string {
    const ticket = /^factory\/T(\d+)-\d+$/.exec(branch ?? "")?.[1];
    if (ticket === undefined) return "pass";
    const r = this.tryGit(["show", `${sha}:.e2e/ci/T${ticket}`]);
    return r.ok ? r.out.trim() : "pass";
  }

  private ciFor(sha: string, branch: string | null = null): void {
    if (this.workflows.some((w) => w.head_sha === sha)) {
      // First seen elsewhere (main, or before its PR): a factory branch's rule still applies to runs not yet finished.
      const rule = this.ciRule(sha, branch);
      if (rule !== "pass") for (const r of this.runs) if (r.head_sha === sha && r.status !== "completed" && r.rule === "pass") r.rule = rule;
      return;
    }
    const suite = this.ids++;
    const rule = this.ciRule(sha, branch);
    this.workflows.push({ id: this.ids++, suite, head_sha: sha, attempt: 1 });
    for (const name of this.opts.checks) {
      this.runs.push({ id: this.ids++, name, head_sha: sha, status: "queued", conclusion: null, suite, started: this.now(), attempt: 1, rule });
    }
  }

  // Check runs move on: queued, in progress, completed, as the rule says.
  tick(): void {
    this.sync();
    for (const r of this.runs) {
      if (r.status === "completed") continue;
      const age = this.now() - r.started;
      const rule = r.rule;
      if (rule === "hang") continue;
      // One step per tick: each state GitHub showed the probes (queued, in progress, completed) is seen.
      if (r.status === "queued") {
        if (age >= this.ciMs / 3) r.status = "in_progress";
      } else if (age >= this.ciMs) {
        r.status = "completed";
        r.conclusion = rule === "fail" ? "failure" : r.attempt > 1 ? "success" : rule === "error" ? "timed_out" : rule === "flaky" ? "failure" : "success";
        this.emit("check_run", { action: "completed", check_run: { ...this.runJson(r), pull_requests: this.pullsAt(r.head_sha).map((p) => ({ number: p.number })) } });
      }
    }
  }

  private pullsAt(sha: string): Pull[] {
    return [...this.pulls.values()].filter((p) => p.sha === sha && p.state === "open");
  }

  private emit(event: string, payload: Record<string, unknown>): void {
    this.webhook?.(event, { ...payload, repository: { full_name: this.opts.repo } });
  }

  // ------------------------------------------------------------------ outside actions (the World's)

  // As GitHub records a review naming `commit_id`: on that commit, even if the head has moved since.
  approveAsOwner(pr: number, sha?: string): void {
    const p = this.pulls.get(pr)!;
    this.reviews.push({ id: this.ids++, pr, user: this.opts.owner, state: "APPROVED", commit_id: sha ?? p.sha });
    this.emit("pull_request_review", { action: "submitted", pull_request: this.pullJson(p) });
  }

  // "Update branch" on a PR: main merged into its branch by GitHub, as POST /merges does.
  // Refused, as GitHub answers 422, unless the PR's head is `expected`.
  updateFromMain(pr: number, expected: string): void {
    const p = this.pulls.get(pr)!;
    if (p.sha !== expected) throw new Error(`#${pr}: expected_head_sha ${expected} is not the head ${p.sha} (422)`);
    const r = this.mergeInto(p.head, this.branchSha("main")!);
    if (r.status !== 201 && r.status !== 204) throw new Error(`#${pr} cannot be updated from main: ${r.status}`);
  }

  closePr(pr: number): void {
    const p = this.pulls.get(pr)!;
    p.state = "closed";
    this.emit("pull_request", { action: "closed", pull_request: this.pullJson(p) });
  }

  // A merge on GitHub by a person, around the factory: no rules are checked.
  mergeOutside(pr: number): string {
    return this.squash(this.pulls.get(pr)!, this.opts.owner);
  }

  // Leo's merge as the real world makes it: branch protection binds him too (setup record 1.5), so it is
  // refused, as an API merge would be, unless the PR meets the rules.
  // `sha` is the head the person checked; another head is refused as stale, as the API refuses it.
  mergeAsPerson(pr: number, sha?: string): string {
    const p = this.pulls.get(pr)!;
    const refused = this.mergeRefusal(p, sha ?? p.sha);
    if (refused !== null) throw new Error(`#${pr}: GitHub refuses the person's merge: ${refused.status} ${refused.message}`);
    return this.squash(p, this.opts.owner);
  }

  // For a fixture that must name a run: the latest required runs on `sha` end as `conclusion`, taking `id` if given.
  forceCi(sha: string, conclusion: string, id?: number): void {
    this.ciFor(sha);
    this.opts.checks.forEach((name, i) => {
      const r = this.runs.filter((x) => x.head_sha === sha && x.name === name).sort((a, b) => b.id - a.id)[0]!;
      if (id !== undefined) r.id = id + i;
      r.status = "completed";
      r.conclusion = conclusion;
    });
  }

  pull(n: number): Readonly<Pull> | undefined {
    return this.pulls.get(n);
  }

  openPulls(): Pull[] {
    return [...this.pulls.values()].filter((p) => p.state === "open");
  }

  approvedByOwner(pr: number): boolean {
    const p = this.pulls.get(pr);
    return p !== undefined && this.approvedBy(p).has(normalizeOwner(this.opts.owner));
  }

  // ------------------------------------------------------------------ rules

  private changed(base: string, head: string): string[] {
    const mb = this.git(["merge-base", base, head]);
    return this.git(["diff", "--name-only", "--no-renames", mb, head]).split("\n").filter((f) => f !== "");
  }

  private approvedBy(p: Pull): Set<string> {
    const latest = new Map<string, Review>();
    for (const r of this.reviews) if (r.pr === p.number && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) latest.set(r.user, r);
    return new Set([...latest.values()].filter((r) => r.state === "APPROVED").map((r) => normalizeOwner(r.user)));
  }

  // Whether every check run on `sha` has completed.
  ciDone(sha: string): boolean {
    const runs = this.runs.filter((r) => r.head_sha === sha);
    return runs.length > 0 && runs.every((r) => r.status === "completed");
  }

  private missingCheck(sha: string): string | null {
    for (const name of this.opts.checks) {
      const latest = this.runs.filter((r) => r.head_sha === sha && r.name === name).sort((a, b) => b.id - a.id)[0];
      if (!(latest?.status === "completed" && latest.conclusion === "success")) return name;
    }
    return null;
  }

  // Branch protection on main, in the order GitHub answered the probes.
  private mergeRefusal(p: Pull, sha: string): { status: number; message: string } | null {
    if (p.state !== "open" || p.merged) return { status: 405, message: "Pull Request is not mergeable" };
    if (sha !== p.sha) return RECORDED.stale;
    const main = this.branchSha("main")!;
    if (!this.isAncestor(main, p.sha)) return { status: 405, message: "Head branch is out of date." };
    const missing = this.missingCheck(p.sha);
    if (missing !== null) return { status: 405, message: `Required status check "${missing}" is expected.` };
    const approved = this.approvedBy(p);
    if ([...approved].filter((u) => u !== normalizeOwner(p.author)).length === 0) return RECORDED.approval;
    const rules = parseCodeowners(this.tryGit(["show", `${main}:CODEOWNERS`]).out);
    for (const f of this.changed(main, p.sha)) {
      const owners = ownersForFile(rules, f);
      if (owners.length > 0 && !owners.some((o) => approved.has(normalizeOwner(o)))) {
        return { status: 405, message: `Waiting on code owner review from ${owners.map((o) => o.replace(/^@/, "")).join(", ")}.` };
      }
    }
    return null;
  }

  // A squash of the head onto main: main and the head merged three ways. For a head up to date with
  // main that is the head's own tree, as probe 8 found; for one behind (a merge around the factory),
  // main's newer files are kept, as GitHub keeps them. Through the API a head must contain main
  // (mergeRefusal), so only mergeOutside can reach the conflict throw.
  private squash(p: Pull, by: string): string {
    const main = this.branchSha("main")!;
    const merged = this.tryGit(["merge-tree", "--write-tree", main, p.sha]);
    if (!merged.ok) throw new Error(`#${p.number} conflicts with main: GitHub would refuse the merge`);
    const tree = merged.out.split("\n")[0]!;
    const sha = this.git(["commit-tree", tree, "-p", main, "-m", `${p.title} (#${p.number})`], this.bare, this.ident(by));
    this.git(["update-ref", "refs/heads/main", sha, main]);
    p.merged = true;
    p.state = "closed";
    p.merge_commit_sha = sha;
    this.emit("pull_request", { action: "closed", pull_request: this.pullJson(p) });
    this.sync();
    return sha;
  }

  // POST /merges: main merged into a branch, as GitHub's web-flow commit.
  private mergeInto(branch: string, head: string): { status: number; body?: unknown } {
    const tip = this.branchSha(branch);
    if (tip === null) return { status: 404, body: { message: "Base does not exist" } };
    if (this.isAncestor(head, tip)) return { status: 204 };
    const t = this.tryGit(["merge-tree", "--write-tree", tip, head]);
    if (!t.ok) return { status: 409, body: { message: RECORDED.conflict.message } };
    const tree = t.out.split("\n")[0]!;
    const sha = this.git(["commit-tree", tree, "-p", tip, "-p", head, "-m", `Merge ${head} into ${branch}`], this.bare, {
      GIT_AUTHOR_NAME: "GitHub", GIT_AUTHOR_EMAIL: "noreply@github.com", GIT_COMMITTER_NAME: "GitHub", GIT_COMMITTER_EMAIL: "noreply@github.com",
    });
    this.webFlow.add(sha);
    this.git(["update-ref", `refs/heads/${branch}`, sha, tip]);
    this.sync();
    return { status: 201, body: { sha, commit: { message: `Merge ${head} into ${branch}` } } };
  }

  // ------------------------------------------------------------------ JSON

  private pullJson(p: Pull) {
    return {
      number: p.number, state: p.state, merged: p.merged, merge_commit_sha: p.merge_commit_sha, title: p.title,
      user: { login: p.author }, head: { ref: p.head, sha: p.sha }, base: { ref: "main" },
    };
  }

  private runJson(r: CheckRun) {
    const iso = (t: number) => new Date(t).toISOString();
    return {
      id: r.id, name: r.name, head_sha: r.head_sha, status: r.status, conclusion: r.conclusion, check_suite: { id: r.suite },
      started_at: iso(r.started), completed_at: r.status === "completed" ? iso(r.started + this.ciMs) : null,
    };
  }

  private compare(base: string, head: string, diff: boolean): { status: number; body?: unknown; raw?: string } {
    const b = this.resolve(base);
    const h = this.resolve(head);
    if (b === null || h === null) return { status: 404, body: { message: "Not Found" } };
    const mb = this.git(["merge-base", b, h]);
    if (diff) return { status: 200, raw: this.git(["diff", "--no-renames", mb, h]) + "\n" };
    const files = this.git(["diff", "--name-status", "--no-renames", mb, h]).split("\n").filter((l) => l !== "").map((l) => {
      const [code, filename] = l.split("\t") as [string, string];
      const status = code === "A" ? "added" : code === "D" ? "removed" : "modified";
      const full = this.git(["diff", "--no-renames", mb, h, "--", filename]);
      const at = full.indexOf("\n@@");
      const patch = at === -1 ? undefined : full.slice(at + 1);
      const counts = this.git(["diff", "--numstat", "--no-renames", mb, h, "--", filename]).split("\t");
      return { filename, status, patch, sha: this.tryGit(["rev-parse", `${h}:${filename}`]).out || null, additions: Number(counts[0]) || 0, deletions: Number(counts[1]) || 0 };
    });
    return {
      status: 200,
      body: {
        behind_by: Number(this.git(["rev-list", "--count", `${h}..${b}`])), ahead_by: Number(this.git(["rev-list", "--count", `${b}..${h}`])),
        merge_base_commit: { sha: mb }, files,
      },
    };
  }

  private resolve(ref: string): string | null {
    const r = this.tryGit(["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    return r.ok ? r.out : null;
  }

  // ------------------------------------------------------------------ the API

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    let body: any = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = null;
    }
    const url = new URL(req.url ?? "/", this.url);
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    const who = this.tokens.get(auth) ?? "";
    this.requests.push({ method: req.method ?? "", path: url.pathname + url.search, who });
    this.sync();
    // Every request is answered: a throw in the fake is a 500 naming it, never a client left waiting.
    let r: { status: number; body?: unknown; raw?: string };
    try {
      r = this.route(req.method ?? "GET", url, body, auth, who, req.headers.accept ?? "");
    } catch (e) {
      r = { status: 500, body: { message: `fake-github: ${(e as Error).message}` } };
    }
    if (req.method === "PUT" && url.pathname.endsWith("/merge") && r.status === 200 && this.mergeHold !== null) await this.mergeHold;
    if (res.destroyed) return;
    res.writeHead(r.status, { "content-type": r.raw === undefined ? "application/json" : "text/plain" });
    res.end(r.raw ?? (r.body === undefined ? "" : JSON.stringify(r.body)));
  }

  private route(method: string, url: URL, body: any, auth: string, who: string, accept: string): { status: number; body?: unknown; raw?: string } {
    const path = url.pathname;
    const q = url.searchParams;
    let m: RegExpExecArray | null;
    if (method === "POST" && (m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path))) {
      const login = this.opts.installations[m[1]!];
      if (login === undefined || !auth.includes(".")) return { status: 401, body: { message: "Bad credentials" } };
      const token = `ghs_fake_${login.replace(/\W/g, "")}_${this.ids++}`;
      this.tokens.set(token, login);
      return { status: 201, body: { token, expires_at: new Date(this.now() + 3_600_000).toISOString() } };
    }
    if (who === "") return { status: 401, body: { message: "Bad credentials" } };
    const prefix = `/repos/${this.opts.repo}`;
    if (!path.startsWith(`${prefix}/`)) return { status: 404, body: { message: "Not Found" } };
    const p = path.slice(prefix.length);
    const pullOf = (n: string) => this.pulls.get(Number(n));

    if (method === "GET" && (m = /^\/git\/ref\/heads\/(.+)$/.exec(p))) {
      const sha = this.branchSha(decodeURIComponent(m[1]!));
      return sha === null ? { status: 404, body: { message: "Not Found" } } : { status: 200, body: { object: { sha } } };
    }
    if (method === "GET" && (m = /^\/contents\/(.+)$/.exec(p))) {
      try {
        const raw = execFileSync("git", ["show", `${q.get("ref") ?? "main"}:${decodeURIComponent(m[1]!)}`], { cwd: this.bare, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
        return { status: 200, raw }; // the file's bytes as they are
      } catch {
        return { status: 404, body: { message: "Not Found" } };
      }
    }
    if (method === "GET" && (m = /^\/compare\/(.+)\.\.\.(.+)$/.exec(p))) {
      return this.compare(decodeURIComponent(m[1]!), decodeURIComponent(m[2]!), accept.includes("diff"));
    }
    if (method === "GET" && (m = /^\/commits\/([^/]+)\/check-runs$/.exec(p))) {
      const all = this.runs.filter((r) => r.head_sha === m![1]);
      const shown = q.get("filter") === "all" ? all : all.filter((r) => !all.some((o) => o.name === r.name && o.id > r.id));
      return { status: 200, body: { total_count: shown.length, check_runs: shown.map((r) => this.runJson(r)) } };
    }
    if (method === "GET" && (m = /^\/commits\/([^/]+)\/status$/.exec(p))) {
      const iso = (t: number) => new Date(t).toISOString();
      const statuses = this.statuses.filter((s) => s.sha === m![1]).map((s) => ({ id: s.id, context: s.context, state: s.state, created_at: iso(s.at), updated_at: iso(s.at) }));
      return { status: 200, body: { state: "pending", statuses } };
    }
    if (method === "GET" && (m = /^\/commits\/([^/]+)$/.exec(p))) {
      const sha = this.resolve(m[1]!);
      if (sha === null) return { status: 404, body: { message: "Not Found" } };
      const parents = this.git(["rev-list", "--parents", "-n", "1", sha]).split(" ").slice(1).map((s) => ({ sha: s }));
      const web = this.webFlow.has(sha);
      return { status: 200, body: { sha, parents, committer: { login: web ? "web-flow" : this.git(["log", "-1", "--format=%cn", sha]) }, commit: { verification: { verified: web } } } };
    }
    if (method === "POST" && (m = /^\/statuses\/([^/]+)$/.exec(p))) {
      this.statuses.push({ id: this.ids++, sha: m[1]!, context: String(body?.context ?? "default"), state: String(body?.state), at: this.now() });
      return { status: 201, body: {} };
    }
    if (method === "GET" && (m = /^\/check-runs\/(\d+)$/.exec(p))) {
      const r = this.runs.find((x) => x.id === Number(m![1]));
      return r === undefined ? { status: 404, body: { message: "Not Found" } } : { status: 200, body: this.runJson(r) };
    }
    if (method === "GET" && p === "/actions/runs") {
      const suite = q.get("check_suite_id");
      const sha = q.get("head_sha");
      const list = this.workflows.filter((w) => (suite === null || w.suite === Number(suite)) && (sha === null || w.head_sha === sha));
      return { status: 200, body: { workflow_runs: list.map((w) => this.workflowJson(w)) } };
    }
    if (method === "POST" && (m = /^\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(p))) {
      const w = this.workflows.find((x) => x.id === Number(m![1]));
      if (w === undefined) return { status: 404, body: { message: "Not Found" } };
      w.attempt++;
      const first = this.runs.find((r) => r.suite === w.suite)!;
      for (const name of this.opts.checks) {
        this.runs.push({ id: this.ids++, name, head_sha: w.head_sha, status: "queued", conclusion: null, suite: w.suite, started: this.now(), attempt: w.attempt, rule: first.rule });
      }
      return { status: 201, body: {} };
    }
    if (method === "GET" && /^\/actions\/jobs\/\d+\/logs$/.test(p)) return { status: 200, raw: "fake CI log: the check failed\n" };
    if (method === "GET" && p === "/pulls") {
      const head = q.get("head")?.split(":").pop();
      return { status: 200, body: this.openPulls().filter((x) => head === undefined || x.head === head).map((x) => this.pullJson(x)) };
    }
    if (method === "POST" && p === "/pulls") {
      const sha = this.branchSha(String(body?.head));
      if (sha === null) return { status: 422, body: { message: "Validation Failed" } };
      if (this.openPulls().some((x) => x.head === body.head)) return { status: 422, body: { message: "A pull request already exists" } };
      const pull: Pull = { number: this.nextNumber++, head: body.head, sha, author: who, title: String(body.title ?? ""), state: "open", merged: false, merge_commit_sha: null };
      this.pulls.set(pull.number, pull);
      this.ciFor(sha, pull.head);
      this.emit("pull_request", { action: "opened", pull_request: this.pullJson(pull) });
      return { status: 201, body: this.pullJson(pull) };
    }
    if (method === "GET" && (m = /^\/pulls\/(\d+)$/.exec(p))) {
      const pull = pullOf(m[1]!);
      return pull === undefined ? { status: 404, body: { message: "Not Found" } } : { status: 200, body: this.pullJson(pull) };
    }
    if ((m = /^\/pulls\/(\d+)\/reviews$/.exec(p))) {
      const pull = pullOf(m[1]!);
      if (pull === undefined) return { status: 404, body: { message: "Not Found" } };
      if (method === "GET") return { status: 200, body: this.reviews.filter((r) => r.pr === pull.number).map((r) => ({ id: r.id, user: { login: r.user }, state: r.state, commit_id: r.commit_id })) };
      if (normalizeOwner(who) === normalizeOwner(pull.author)) return { status: RECORDED.self.status, body: { message: RECORDED.self.message } };
      const state = body?.event === "APPROVE" ? "APPROVED" : body?.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED";
      const r: Review = { id: this.ids++, pr: pull.number, user: who, state, commit_id: String(body?.commit_id ?? pull.sha) };
      this.reviews.push(r);
      return { status: 200, body: { id: r.id, state, commit_id: r.commit_id, user: { login: who } } };
    }
    if (method === "PUT" && (m = /^\/pulls\/(\d+)\/merge$/.exec(p))) {
      const pull = pullOf(m[1]!);
      if (pull === undefined) return { status: 404, body: { message: "Not Found" } };
      if (pull.merged) return { status: 200, body: { sha: pull.merge_commit_sha, merged: true, message: RECORDED.merged.message } };
      const refused = this.mergeRefusal(pull, String(body?.sha));
      if (refused !== null) return { status: refused.status, body: { message: refused.message } };
      const sha = this.squash(pull, who);
      return { status: 200, body: { sha, merged: true, message: RECORDED.merged.message } };
    }
    if (method === "POST" && p === "/merges") return this.mergeInto(String(body?.base), String(body?.head));
    if (method === "GET" && p === "/issues") {
      const creator = q.get("creator");
      const state = q.get("state") ?? "open";
      const list = [...this.issues.values()].filter((i) => (state === "all" || i.state === state) && (creator === null || i.user === creator));
      return { status: 200, body: list.map((i) => this.issueJson(i)) };
    }
    if (method === "POST" && p === "/issues") {
      const i: Issue = { number: this.nextNumber++, title: String(body?.title), body: String(body?.body ?? ""), state: "open", user: who, comments: [] };
      this.issues.set(i.number, i);
      return { status: 201, body: this.issueJson(i) };
    }
    if ((m = /^\/issues\/(\d+)$/.exec(p))) {
      const i = this.issues.get(Number(m[1]));
      if (i === undefined) return { status: 404, body: { message: "Not Found" } };
      if (method === "PATCH" && typeof body?.state === "string") i.state = body.state;
      return { status: 200, body: this.issueJson(i) };
    }
    if ((m = /^\/issues\/(\d+)\/comments$/.exec(p))) {
      const n = Number(m[1]);
      const thread = this.issues.get(n) ?? (this.pulls.has(n) ? this.prThread(n) : undefined);
      if (thread === undefined) return { status: 404, body: { message: "Not Found" } };
      if (method === "GET") return { status: 200, body: thread.comments.map((c) => ({ id: c.id, user: { login: c.user }, body: c.body })) };
      thread.comments.push({ id: this.ids++, user: who, body: String(body?.body ?? "") });
      return { status: 201, body: {} };
    }
    return { status: 404, body: { message: "Not Found" } };
  }

  // Issue alerts: issues opened through the API, as the alert issues are. Closed by the owner here.
  closeIssue(n: number): void {
    this.issues.get(n)!.state = "closed";
    this.emit("issues", { action: "closed", issue: { number: n } });
  }

  alertIssues(): Readonly<Issue>[] {
    return [...this.issues.values()].filter((i) => i.title.startsWith("ALERT:"));
  }

  private readonly prThreads = new Map<number, Issue>();
  private prThread(n: number): Issue {
    let t = this.prThreads.get(n);
    if (t === undefined) this.prThreads.set(n, (t = { number: n, title: "", body: "", state: "open", user: "", comments: [] }));
    return t;
  }

  comments(pr: number): readonly { user: string; body: string }[] {
    return this.prThread(pr).comments;
  }

  private issueJson(i: Issue) {
    return { number: i.number, title: i.title, body: i.body, state: i.state, user: { login: i.user, type: "Bot" }, closed_at: i.state === "closed" ? new Date(this.now()).toISOString() : null, labels: [] };
  }

  private workflowJson(w: WorkflowRun) {
    const latest = this.runs.filter((r) => r.suite === w.suite).sort((a, b) => b.id - a.id)[0]!;
    return { id: w.id, check_suite_id: w.suite, head_sha: w.head_sha, run_attempt: w.attempt, status: latest.status === "completed" ? "completed" : latest.status };
  }
}
