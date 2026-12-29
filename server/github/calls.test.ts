import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import type { JobId, Phase, Sha } from "../../core/types.ts";
import { changedLines as runnerChangedLines } from "../../runner/job.ts";
import type { PostedReview } from "../store.ts";
import { AppAuth } from "./auth.ts";
import { COMMENT_MAX, GitHubAdapter, parseDiffChangedLines, reviewJobMarker, tokenScopeForJob } from "./calls.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const MAIN_SHA = "a".repeat(40) as Sha;
const HEAD_SHA = "b".repeat(40) as Sha;
const MERGE_SHA = "c".repeat(40) as Sha;
const UPDATED_SHA = "d".repeat(40) as Sha;

interface RecordedRequest {
  method: string;
  url: string;
  auth: string | undefined;
  accept: string | undefined;
  body: unknown;
}

class MockGitHubHttp {
  readonly requests: RecordedRequest[] = [];
  private server: Server | null = null;
  url = "";

  pr = {
    number: 42,
    state: "open",
    merged: false,
    merge_commit_sha: null as string | null,
    head_sha: HEAD_SHA as string,
    head_ref: "factory/T1-1",
    base_ref: "main",
    behind_by: 0,
  };
  reviews: { id: number; user: { login: string }; state: string; commit_id: string }[] = [];
  refs: string[] = [];
  openPulls: { number: number; head: { ref: string } }[] = [];
  issueComments: { id: number; user: { login: string }; body: string }[] = [];
  statuses: { sha: string; body: { state: string; context: string; description: string } }[] = [];
  approveStatus = 200;
  mergeStatus = 200;
  mergeHeaders: Record<string, string> = {};
  mergeLoseResponseOnce = false;
  branchMergeStatus = 201;
  // When set, a branch merge leaves the reading old: the PR and compare reads keep answering the reading before it.
  staleAfterBranchMerge = false;
  staleReading: { head_sha: string; behind_by: number } | null = null;
  rerunStatus = 201;
  branchMergeHeaders: Record<string, string> = {};
  compareFiles: { filename: string; status: string; patch?: string }[] = [
    { filename: "src/a.ts", status: "modified", patch: "@@ -1 +1 @@\n-x\n+y" },
  ];
  compareDiff = "";
  checkSuiteId = 700;
  jobRerunStatus = 201;
  // Check runs by id, read before the fixed ones below.
  checkRunDetails: Record<number, object> = {};
  commitCheckRuns: {
    id: number; name: string; status: string; conclusion: string | null; check_suite?: { id: number };
    completed_at?: string; app?: { slug: string };
  }[] = [
    { id: 1, name: "ci", status: "completed", conclusion: "success", check_suite: { id: 700 } },
  ];
  workflowRuns: { id: number; check_suite_id: number; status?: string }[] = [
    { id: 900, check_suite_id: 700, status: "completed" },
    { id: 901, check_suite_id: 701, status: "completed" },
  ];
  paginateWorkflowRuns = false;
  paginateComments = false;
  hangNext = false;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    if (this.server !== null) {
      await new Promise<void>((r) => this.server!.close(() => r()));
      this.server = null;
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.hangNext) {
      this.hangNext = false;
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown = null;
    if (raw) {
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    const url = req.url ?? "/";
    this.requests.push({
      method: req.method ?? "GET",
      url,
      auth: req.headers.authorization,
      accept: req.headers.accept,
      body,
    });

    const send = (status: number, data?: unknown, extraHeaders: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
      if (data === undefined) res.end();
      else res.end(typeof data === "string" ? data : JSON.stringify(data));
    };

    if (req.method === "GET" && url.startsWith("/repos/o/r/git/matching-refs/heads/factory/T?")) return send(200, this.refs.map((ref) => ({ ref })));
    if (req.method === "GET" && url.startsWith("/repos/o/r/pulls?state=open")) return send(200, this.openPulls);
    if (req.method === "POST" && url === "/app/installations/101/access_tokens") {
      return send(201, { token: "ghs_builder_token", expires_at: "2030-01-01T01:00:00Z" });
    }
    if (req.method === "POST" && url === "/app/installations/202/access_tokens") {
      return send(201, { token: "ghs_reviewer_token", expires_at: "2030-01-01T01:00:00Z" });
    }

    if (req.method === "GET" && url === `/repos/o/r/pulls/${this.pr.number}`) {
      return send(200, {
        number: this.pr.number,
        state: this.pr.state,
        merged: this.pr.merged,
        merge_commit_sha: this.pr.merge_commit_sha,
        base: { ref: this.pr.base_ref },
        head: { sha: this.staleReading?.head_sha ?? this.pr.head_sha, ref: this.pr.head_ref },
      });
    }
    if (req.method === "GET" && url === "/repos/o/r/git/ref/heads/main") {
      return send(200, { object: { sha: MAIN_SHA } });
    }
    if (req.method === "GET" && url.startsWith("/repos/o/r/compare/")) {
      if (req.headers.accept === "application/vnd.github.v3.diff") {
        return send(200, this.compareDiff, { "content-type": "text/plain" });
      }
      return send(200, { behind_by: this.staleReading?.behind_by ?? this.pr.behind_by, files: this.compareFiles });
    }
    if (req.method === "GET" && url.includes("/contents/")) return send(404, { message: "Not Found" });
    if (req.method === "GET" && url.startsWith(`/repos/o/r/pulls/${this.pr.number}/reviews`)) {
      return send(200, this.reviews);
    }
    if (req.method === "POST" && url === `/repos/o/r/pulls/${this.pr.number}/reviews`) {
      if (this.approveStatus !== 200 && this.approveStatus !== 201) {
        return send(this.approveStatus, { message: "cannot approve" });
      }
      const b = body as { commit_id: string; event: string };
      this.reviews.push({
        id: this.reviews.length + 1,
        user: { login: "agent-board-reviewer[bot]" },
        state: b.event === "APPROVE" ? "APPROVED" : b.event,
        commit_id: b.commit_id,
      });
      return send(200, { id: this.reviews.length });
    }
    if (req.method === "GET" && url.includes("/check-runs") && url.includes("/commits/")) {
      return send(200, { check_runs: this.commitCheckRuns });
    }
    if (req.method === "GET" && url.includes("/commits/") && url.endsWith("/status")) {
      return send(200, { statuses: [{ id: 999, context: "ext-status", state: "failure" }] });
    }
    if (req.method === "GET" && url.startsWith("/repos/o/r/commits/") && !url.includes("/check-runs") && !url.endsWith("/status")) {
      const sha = url.split("/").pop()!;
      if (sha === UPDATED_SHA) {
        return send(200, {
          sha,
          parents: [{ sha: HEAD_SHA }, { sha: MAIN_SHA }],
          committer: { login: "web-flow" },
          commit: { verification: { verified: true } },
        });
      }
      if (sha === "e".repeat(40)) {
        return send(200, {
          sha,
          parents: [{ sha: HEAD_SHA }, { sha: MAIN_SHA }],
          committer: { login: "outside-writer" },
          commit: { verification: { verified: false } },
        });
      }
      if (sha === "1".repeat(40)) {
        // GitHub web-flow merge commit, but wrong second parent (not MAIN_SHA).
        return send(200, {
          sha,
          parents: [{ sha: HEAD_SHA }, { sha: "2".repeat(40) }],
          committer: { login: "web-flow" },
          commit: { verification: { verified: true } },
        });
      }
      return send(200, { sha, parents: [{ sha: HEAD_SHA }] });
    }

    if (req.method === "PUT" && url === `/repos/o/r/pulls/${this.pr.number}/merge`) {
      if (this.mergeLoseResponseOnce) {
        this.mergeLoseResponseOnce = false;
        this.pr.state = "closed";
        this.pr.merged = true;
        this.pr.merge_commit_sha = MERGE_SHA;
        return send(502, { message: "Bad Gateway after merge" });
      }
      if (this.mergeStatus === 200) {
        this.pr.state = "closed";
        this.pr.merged = true;
        this.pr.merge_commit_sha = MERGE_SHA;
        return send(200, { sha: MERGE_SHA, merged: true });
      }
      return send(this.mergeStatus, { message: "refused" }, this.mergeHeaders);
    }

    if (req.method === "POST" && url === "/repos/o/r/merges") {
      const b = body as { base?: string; head?: string };
      if (b?.base !== this.pr.head_ref || b?.head !== MAIN_SHA) {
        return send(400, { message: `unexpected /merges body: ${JSON.stringify(b)}` });
      }
      if (this.staleAfterBranchMerge && this.staleReading === null) {
        this.staleReading = { head_sha: this.pr.head_sha, behind_by: this.pr.behind_by };
      }
      if (this.branchMergeStatus === 201) {
        this.pr.head_sha = UPDATED_SHA;
        this.pr.behind_by = 0;
        return send(201, { sha: UPDATED_SHA });
      }
      if (this.branchMergeStatus === 204) {
        this.pr.behind_by = 0;
        return send(204);
      }
      return send(this.branchMergeStatus, { message: "conflict or error" }, this.branchMergeHeaders);
    }

    if (req.method === "GET" && url.startsWith("/repos/o/r/check-runs/")) {
      const id = Number(url.split("/").pop());
      const detail = this.checkRunDetails[id];
      if (detail !== undefined) return send(200, detail);
      if (id === 999) return send(404, { message: "Not Found (commit status id)" });
      if (id === 998) return send(404, { message: "Not Found (unknown / permission error)" });
      if (id === 12) return send(200, { id, name: "lint", head_sha: HEAD_SHA, status: "completed", conclusion: "success", check_suite: { id: 701 } });
      if (id === 13) return send(200, { id, name: "build", head_sha: HEAD_SHA, status: "in_progress", conclusion: null, check_suite: { id: 702 } });
      if (id === 15) return send(200, { id, name: "unit", head_sha: HEAD_SHA, status: "queued", conclusion: null, check_suite: { id: 704 } });
      if (id === 16) return send(200, { id, name: "other", head_sha: "f".repeat(40), status: "in_progress", conclusion: null, check_suite: { id: 705 } });
      if (id === 14) return send(200, { id, name: "other", head_sha: "f".repeat(40), status: "completed", conclusion: "failure", check_suite: { id: 703 } });
      return send(200, { id, name: "ci", head_sha: HEAD_SHA, status: "completed", conclusion: "failure", check_suite: { id: this.checkSuiteId } });
    }
    if (req.method === "GET" && url.startsWith("/repos/o/r/actions/runs?")) {
      if (this.paginateWorkflowRuns) {
        if (!url.includes("page=2")) {
          return send(200, {
            workflow_runs: [
              { id: 901, check_suite_id: 701, status: "completed" },
              { id: 902, check_suite_id: 702, status: "completed" },
              { id: 903, check_suite_id: 703, status: "completed" },
            ],
          }, {
            link: `<${this.url}/repos/o/r/actions/runs?head_sha=${HEAD_SHA}&page=2>; rel="next"`,
          });
        }
        return send(200, { workflow_runs: [{ id: 900, check_suite_id: this.checkSuiteId, status: "completed" }] });
      }
      return send(200, { workflow_runs: this.workflowRuns });
    }
    if (req.method === "POST" && /^\/repos\/o\/r\/actions\/jobs\/\d+\/rerun$/.test(url)) {
      return send(this.jobRerunStatus, {});
    }
    if (req.method === "POST" && url.endsWith("/rerun-failed-jobs")) {
      return send(this.rerunStatus, {});
    }

    if (req.method === "POST" && url.startsWith("/repos/o/r/statuses/")) {
      this.statuses.push({
        sha: url.split("/").pop()!,
        body: body as { state: string; context: string; description: string },
      });
      return send(201, { state: (body as { state: string }).state });
    }
    if (req.method === "GET" && url.startsWith(`/repos/o/r/issues/${this.pr.number}/comments`)) {
      if (this.paginateComments && this.issueComments.length >= 2) {
        if (!url.includes("page=2")) {
          return send(200, [this.issueComments[0]!], {
            link: `<${this.url}/repos/o/r/issues/${this.pr.number}/comments?page=2>; rel="next"`,
          });
        }
        return send(200, this.issueComments.slice(1));
      }
      return send(200, this.issueComments);
    }
    if (req.method === "POST" && url === `/repos/o/r/issues/${this.pr.number}/comments`) {
      const id = this.issueComments.length + 1;
      this.issueComments.push({
        id,
        user: { login: "agent-board-reviewer[bot]" },
        body: (body as { body: string }).body,
      });
      return send(201, { id });
    }

    return send(404, { message: `unhandled ${req.method} ${url}` });
  }
}

let mock: MockGitHubHttp;
afterEach(async () => {
  await mock?.stop();
});

async function setup(opts?: { timeoutMs?: number; review?: (job: JobId) => PostedReview | null }) {
  mock = new MockGitHubHttp();
  await mock.start();
  const clock = { now: () => Date.parse("2030-01-01T00:00:00Z") };
  const authOpts = { api: mock.url, clock, ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) };
  const builderAuth = new AppAuth({ appId: "1", installationId: "101", privateKeyPem: PEM }, authOpts);
  const reviewerAuth = new AppAuth({ appId: "2", installationId: "202", privateKeyPem: PEM }, authOpts);
  const adapter = new GitHubAdapter({
    owner: "o",
    repo: "r",
    requiredChecks: ["ci"],
    builderAuth,
    reviewerAuth,
    reviewerLogin: "agent-board-reviewer[bot]",
    prNumberForTicket: () => mock.pr.number,
    reviewFindings: opts?.review ?? ((job) => ({ seat: "claude", findings: [{ path: "src/a.ts", line: 10, text: `Finding for job ${job}` }] })),
  });
  return { mock, adapter };
}

describe("GitHubAdapter.mergePr", () => {
  test("approves as reviewer App and merges naming exact sha and method", async () => {
    const { adapter, mock } = await setup();
    const ans = await adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" });
    expect(ans).toEqual({ outcome: "merged", merge_sha: MERGE_SHA, observation: null });

    const approveReq = mock.requests.find((r) => r.method === "POST" && r.url === "/repos/o/r/pulls/42/reviews");
    expect(approveReq?.auth).toBe("Bearer ghs_reviewer_token");
    expect(approveReq?.body).toEqual({ commit_id: HEAD_SHA, event: "APPROVE" });

    const mergeReq = mock.requests.find((r) => r.method === "PUT" && r.url === "/repos/o/r/pulls/42/merge");
    expect(mergeReq?.auth).toBe("Bearer ghs_reviewer_token");
    expect(mergeReq?.body).toEqual({ sha: HEAD_SHA, merge_method: "squash" });
  });

  test("skips duplicate approval when reviewer App already approved at sha", async () => {
    const { adapter, mock } = await setup();
    mock.reviews.push({ id: 1, user: { login: "agent-board-reviewer[bot]" }, state: "APPROVED", commit_id: HEAD_SHA });
    const ans = await adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" });
    expect(ans.outcome).toBe("merged");
    expect(mock.requests.filter((r) => r.method === "POST" && r.url.endsWith("/reviews"))).toHaveLength(0);
  });

  test("runs the guard after its reading and reviewer token, just before approval and merge: a throw stops both (#224)", async () => {
    const { adapter, mock } = await setup();
    const halted = new Error("halted");
    const guard = () => {
      expect(mock.requests.some((r) => r.method === "GET" && r.url === "/repos/o/r/pulls/42")).toBe(true);
      expect(mock.requests.some((r) => r.method === "GET" && r.url.startsWith("/repos/o/r/pulls/42/reviews"))).toBe(true);
      expect(mock.requests.some((r) => r.url === "/app/installations/202/access_tokens")).toBe(true); // no await left before write
      throw halted;
    };
    await expect(adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" }, guard)).rejects.toBe(halted);
    expect(mock.requests.filter((r) => r.method === "POST" && r.url === "/repos/o/r/pulls/42/reviews")).toHaveLength(0);
    expect(mock.requests.filter((r) => r.method === "PUT" && r.url === "/repos/o/r/pulls/42/merge")).toHaveLength(0);
  });

  test("runs the guard just before PUT /merge when already approved, and between approval and merge (#224)", async () => {
    const halted = new Error("halted");
    // Already approved: guard still stops PUT /merge.
    {
      const { adapter, mock } = await setup();
      mock.reviews.push({ id: 1, user: { login: "agent-board-reviewer[bot]" }, state: "APPROVED", commit_id: HEAD_SHA });
      await expect(adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" }, () => { throw halted; })).rejects.toBe(halted);
      expect(mock.requests.filter((r) => r.method === "PUT" && r.url === "/repos/o/r/pulls/42/merge")).toHaveLength(0);
    }
    // Halt arrives after POST /reviews succeeds, before PUT /merge: PUT /merge is not sent.
    {
      const { adapter, mock } = await setup();
      let calls = 0;
      await expect(adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" }, () => {
        if (++calls === 2) throw halted;
      })).rejects.toBe(halted);
      expect(mock.requests.filter((r) => r.method === "POST" && r.url === "/repos/o/r/pulls/42/reviews")).toHaveLength(1);
      expect(mock.requests.filter((r) => r.method === "PUT" && r.url === "/repos/o/r/pulls/42/merge")).toHaveLength(0);
    }
  });

  test("early refuses without approving or merging when PR is closed or head moved", async () => {
    const { adapter, mock } = await setup();
    mock.pr.head_sha = "f".repeat(40);
    const stale = await adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" });
    expect(stale.outcome).toBe("refused");
    expect(stale.observation?.head_sha).toBe("f".repeat(40));

    mock.pr.head_sha = HEAD_SHA;
    mock.pr.state = "closed";
    const closed = await adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" });
    expect(closed.outcome).toBe("refused");
    expect(closed.observation?.state).toBe("closed");

    expect(mock.requests.filter((r) => r.method === "PUT" && r.url.endsWith("/merge"))).toHaveLength(0);
    expect(mock.requests.filter((r) => r.method === "POST" && r.url.endsWith("/reviews"))).toHaveLength(0);
  });

  test("approve 422 returns refused with fresh observation without calling merge", async () => {
    const { adapter, mock } = await setup();
    mock.approveStatus = 422;
    const ans = await adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" });
    expect(ans.outcome).toBe("refused");
    expect(ans.observation?.pr_number).toBe(42);
    expect(mock.requests.filter((r) => r.method === "PUT" && r.url.endsWith("/merge"))).toHaveLength(0);
  });

  test("retry after lost response answers merged without a second merge call", async () => {
    const { adapter, mock } = await setup();
    mock.mergeLoseResponseOnce = true;
    await expect(adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" })).rejects.toThrow(/502/);
    expect(mock.requests.filter((r) => r.method === "PUT" && r.url.endsWith("/merge"))).toHaveLength(1);

    const ans = await adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" });
    expect(ans).toEqual({ outcome: "merged", merge_sha: MERGE_SHA, observation: null });
    expect(mock.requests.filter((r) => r.method === "PUT" && r.url.endsWith("/merge"))).toHaveLength(1);
  });

  test.each([405, 409, 422])("HTTP %i returns refused with a fresh observation", async (status) => {
    const { adapter, mock } = await setup();
    mock.mergeStatus = status;
    const ans = await adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" });
    expect(ans.outcome).toBe("refused");
    expect(ans.merge_sha).toBe(null);
    expect(ans.observation).not.toBe(null);
    expect(ans.observation!.pr_number).toBe(42);
  });

  test.each([403, 404])("non-rate-limit HTTP %i returns error with fresh observation", async (status) => {
    const { adapter, mock } = await setup();
    mock.mergeStatus = status;
    const ans = await adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" });
    expect(ans.outcome).toBe("error");
    expect(ans.observation).not.toBe(null);
  });

  test("secondary rate-limit 403 (retry-after or x-ratelimit-remaining: 0) and 500 reject for retry", async () => {
    const { adapter, mock } = await setup();
    mock.mergeStatus = 403;
    mock.mergeHeaders = { "retry-after": "60" };
    await expect(adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" })).rejects.toThrow(/403/);

    mock.mergeHeaders = { "x-ratelimit-remaining": "0" };
    await expect(adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" })).rejects.toThrow(/403/);

    mock.mergeStatus = 500;
    mock.mergeHeaders = {};
    await expect(adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" })).rejects.toThrow(/500/);
  });
});

describe("GitHubAdapter.updateBranch", () => {
  test("runs the guard after its reading and the write's token, just before the write: a throw from it sends no write (#216)", async () => {
    const { adapter, mock } = await setup();
    const halted = new Error("halted");
    const guard = () => {
      expect(mock.requests.some((r) => r.method === "GET" && r.url.startsWith("/repos/o/r/pulls/"))).toBe(true);
      expect(mock.requests.some((r) => r.url === "/app/installations/101/access_tokens")).toBe(true); // no await is left before the write
      throw halted;
    };
    await expect(adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA }, guard)).rejects.toBe(halted);
    expect(mock.requests.filter((r) => r.method === "POST" && r.url === "/repos/o/r/merges")).toHaveLength(0);
  });

  test("201 returns updated with new merge commit sha and fresh observation using builder App", async () => {
    const { adapter, mock } = await setup();
    mock.branchMergeStatus = 201;
    const ans = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(ans.outcome).toBe("updated");
    expect(ans.sha).toBe(UPDATED_SHA);
    expect(ans.observation.head_sha).toBe(UPDATED_SHA);
    const req = mock.requests.find((r) => r.method === "POST" && r.url === "/repos/o/r/merges");
    expect(req?.auth).toBe("Bearer ghs_builder_token");
    expect(req?.body).toEqual({ base: "factory/T1-1", head: MAIN_SHA });
  });

  test("204 nothing-to-merge returns updated with observation head_sha", async () => {
    const { adapter, mock } = await setup();
    mock.branchMergeStatus = 204;
    const ans = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(ans.outcome).toBe("updated");
    expect(ans.sha).toBe(HEAD_SHA);
    expect(ans.observation.head_sha).toBe(HEAD_SHA);
  });

  test("204 whose reading is still the old head behind main rejects for retry (T400)", async () => {
    const { adapter, mock } = await setup();
    mock.branchMergeStatus = 204;
    mock.pr.behind_by = 1;
    mock.staleAfterBranchMerge = true;
    await expect(
      adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA }),
    ).rejects.toThrow(/lagging PR head/);
  });

  test("204 whose reading shows another head behind main answers updated with that head (T400)", async () => {
    const { adapter, mock } = await setup();
    mock.branchMergeStatus = 204;
    const other = "f".repeat(40);
    const origObserve = adapter.observePr.bind(adapter);
    let calls = 0;
    adapter.observePr = async (pr) => {
      const o = await origObserve(pr);
      calls++;
      return calls === 2 ? { ...o, head_sha: other, behind_by: 1 } : o;
    };
    const ans = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(ans.outcome).toBe("updated");
    expect(ans.sha).toBe(other);
  });

  test("lagging after 201, then 204 with the reading still old, both retried; the reading of GitHub's merge answers updated (T400)", async () => {
    const { adapter, mock } = await setup();
    const effect = { ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA };
    mock.pr.behind_by = 1;
    mock.staleAfterBranchMerge = true;
    mock.branchMergeStatus = 201;
    await expect(adapter.updateBranch(effect)).rejects.toThrow(/lagging PR head/);
    expect(mock.pr.head_sha).toBe(UPDATED_SHA);

    mock.branchMergeStatus = 204; // the branch has main already
    await expect(adapter.updateBranch(effect)).rejects.toThrow(/lagging PR head/);

    mock.staleReading = null; // the reading catches up
    const ans = await adapter.updateBranch(effect);
    expect(ans.outcome).toBe("updated");
    expect(ans.sha).toBe(UPDATED_SHA);
    expect(ans.observation.head_sha).toBe(UPDATED_SHA);
    expect(mock.requests.filter((r) => r.method === "POST" && r.url === "/repos/o/r/merges")).toHaveLength(2);
  });

  test("retry after lost response answers updated only when HEAD is web-flow merge of (head_sha, main_sha), fingerprinted or not (#201)", async () => {
    const { adapter, mock } = await setup();
    mock.pr.head_sha = UPDATED_SHA;
    mock.pr.behind_by = 0;
    const ok = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(ok.outcome).toBe("updated");
    expect(ok.sha).toBe(UPDATED_SHA);

    // Non-web-flow commit with matching parents -> rejected as error
    mock.pr.head_sha = "e".repeat(40);
    const outside = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(outside.outcome).toBe("error");

    // Web-flow commit with wrong second parent (not MAIN_SHA) -> rejected as error
    mock.pr.head_sha = "1".repeat(40);
    const wrongParent = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(wrongParent.outcome).toBe("error");

    // #201: web-flow commit whose reading has no fingerprint (a truncated file, or a compare lagging past the
    // window) -> still updated: step reads an unfingerprinted diff as a plain reading, and no retry is spent.
    mock.pr.head_sha = UPDATED_SHA;
    mock.compareFiles = [{ filename: "bin.dat", status: "modified" }];
    const nullFp = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(nullFp.outcome).toBe("updated");
    expect(nullFp.sha).toBe(UPDATED_SHA);
    expect(nullFp.observation.diff_fp).toBe(null);

    expect(mock.requests.filter((r) => r.method === "POST" && r.url === "/repos/o/r/merges")).toHaveLength(0);
  });

  test("closed PR or moved head returns error without calling /merges", async () => {
    const { adapter, mock } = await setup();
    mock.pr.state = "closed";
    const closed = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(closed.outcome).toBe("error");
    expect(closed.observation.state).toBe("closed");

    mock.pr.state = "open";
    mock.pr.head_sha = "f".repeat(40);
    const moved = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(moved.outcome).toBe("error");
    expect(mock.requests.filter((r) => r.method === "POST" && r.url === "/repos/o/r/merges")).toHaveLength(0);
  });

  test("201 with lagging PR observation still on pre-update head rejects for retry (#190)", async () => {
    const { adapter, mock } = await setup();
    mock.branchMergeStatus = 201;
    // Simulate GitHub returning 201 with UPDATED_SHA while GET /pulls still returns HEAD_SHA.
    const origObserve = adapter.observePr.bind(adapter);
    let calls = 0;
    adapter.observePr = async (pr) => {
      const o = await origObserve(pr);
      calls++;
      return calls === 2 ? { ...o, head_sha: HEAD_SHA } : o;
    };
    await expect(
      adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA }),
    ).rejects.toThrow(/lagging PR head/);
  });

  test("409 conflict, 404/422 error, rate-limit 403 and 500 reject", async () => {
    const { adapter, mock } = await setup();
    mock.branchMergeStatus = 409;
    expect((await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA })).outcome).toBe("conflict");

    mock.branchMergeStatus = 404;
    expect((await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA })).outcome).toBe("error");

    mock.branchMergeStatus = 422;
    expect((await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA })).outcome).toBe("error");

    mock.branchMergeStatus = 403;
    mock.branchMergeHeaders = { "retry-after": "30" };
    await expect(adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA })).rejects.toThrow(/403/);

    mock.branchMergeStatus = 500;
    mock.branchMergeHeaders = {};
    await expect(adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA })).rejects.toThrow(/500/);
  });
});

describe("GitHubAdapter.rerunCi, postStatus, mintToken, changedLines, timeout", () => {
  test("rerunCi skips verified commit-status 404s, passing/in-progress/other-sha runs, paginates workflow runs, and deduplicates suites", async () => {
    const { adapter, mock } = await setup();
    mock.paginateWorkflowRuns = true;
    // 999=verified commit status (404 on /check-runs, present in /commits/{sha}/status)
    // 12=passing (wf 901), 13=in_progress (wf 902), 14=other head_sha (wf 903)
    // 10 & 11=failed on HEAD_SHA (suite 700, wf 900 on page 2)
    await adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [999, 12, 13, 14, 10, 11] });
    const reruns = mock.requests.filter((r) => r.method === "POST" && r.url.endsWith("/rerun-failed-jobs"));
    expect(reruns).toHaveLength(1);
    expect(reruns[0]!.url).toBe("/repos/o/r/actions/runs/900/rerun-failed-jobs");
    expect(reruns[0]!.auth).toBe("Bearer ghs_reviewer_token");
  });

  test("rerunCi counts only the answer the probes recorded, 201 (#216)", async () => {
    const { adapter, mock } = await setup();
    for (const status of [202, 204]) {
      mock.rerunStatus = status;
      await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [10] })).rejects.toThrow(String(status));
    }
  });

  test("rerunCi rejects unknown 404 check-run IDs and rejects when no qualifying workflow run is rerun (#115)", async () => {
    const { adapter, mock } = await setup();
    // 998 returns 404 on /check-runs and is NOT in /commits/{sha}/status -> must reject with 404.
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [998] })).rejects.toThrow(/404/);

    // Only non-qualifying runs (other sha, other-sha in-progress, passing, or commit-status-only) -> must reject.
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [14] })).rejects.toThrow(/no qualifying/);
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [16] })).rejects.toThrow(/no qualifying/);
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [12] })).rejects.toThrow(/no qualifying/);
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [999] })).rejects.toThrow(/no qualifying/);

    // Named runs already in progress or queued on effect.sha count as rerun (no POST, no error) (#138).
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [13] })).resolves.toBeUndefined();
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [15] })).resolves.toBeUndefined();
    expect(mock.requests.filter((r) => r.method === "POST" && r.url.endsWith("/rerun-failed-jobs"))).toHaveLength(0);

    // Mix of in-progress (13) and failed (10) reruns ONLY the failed suite (900).
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [13, 10] })).resolves.toBeUndefined();
    const mixedReruns = mock.requests.filter((r) => r.method === "POST" && r.url.endsWith("/rerun-failed-jobs"));
    expect(mixedReruns).toHaveLength(1);
    expect(mixedReruns[0]!.url).toBe("/repos/o/r/actions/runs/900/rerun-failed-jobs");

    // Qualifying check run whose check_suite_id has no matching workflow run -> must reject.
    mock.workflowRuns = [];
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [10] })).rejects.toThrow(/no matching workflow run/);

    // Empty runs list is a no-op.
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [] })).resolves.toBeUndefined();
  });

  test("rerunCi follows probe 09: newer same-name queued/in-progress check run or non-completed workflow run succeeds with no POST (#170)", async () => {
    const { adapter, mock } = await setup();

    // Case 1 (probe 09 shape): named run 10 stays completed/failure, while a newer check run
    // with the same name ("ci") and same check_suite (700) on HEAD_SHA is queued (workflow run
    // still listed as completed so this specifically exercises the newer-check-run branch).
    mock.commitCheckRuns = [
      { id: 10, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: 700 } },
      { id: 20, name: "ci", status: "queued", conclusion: null, check_suite: { id: 700 } },
    ];
    mock.workflowRuns = [{ id: 900, check_suite_id: 700, status: "completed" }];
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [10] })).resolves.toBeUndefined();
    expect(mock.requests.filter((r) => r.method === "POST" && r.url.endsWith("/rerun-failed-jobs"))).toHaveLength(0);

    // Same with newer check run in_progress in the same check_suite.
    mock.commitCheckRuns = [
      { id: 10, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: 700 } },
      { id: 21, name: "ci", status: "in_progress", conclusion: null, check_suite: { id: 700 } },
    ];
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [10] })).resolves.toBeUndefined();
    expect(mock.requests.filter((r) => r.method === "POST" && r.url.endsWith("/rerun-failed-jobs"))).toHaveLength(0);

    // Case 2 (workflow run still in_progress): named run 10 is completed/failure and latest
    // same-name check run is also completed/failure, but the workflow run on HEAD_SHA is
    // in_progress (probe 09: same id & check_suite_id, status: "in_progress", POST would 403).
    mock.commitCheckRuns = [
      { id: 10, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: 700 } },
    ];
    mock.workflowRuns = [{ id: 900, check_suite_id: 700, status: "in_progress" }];
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [10] })).resolves.toBeUndefined();
    expect(mock.requests.filter((r) => r.method === "POST" && r.url.endsWith("/rerun-failed-jobs"))).toHaveLength(0);

    // Case 3 (unrelated workflow): a queued check run with the same name ("ci") in a DIFFERENT
    // check_suite (799) must NOT suppress rerunning failed suite 700.
    mock.commitCheckRuns = [
      { id: 10, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: 700 } },
      { id: 30, name: "ci", status: "queued", conclusion: null, check_suite: { id: 799 } },
    ];
    mock.workflowRuns = [{ id: 900, check_suite_id: 700, status: "completed" }];
    await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [10] })).resolves.toBeUndefined();
    const reruns = mock.requests.filter((r) => r.method === "POST" && r.url.endsWith("/rerun-failed-jobs"));
    expect(reruns).toHaveLength(1);
    expect(reruns[0]!.url).toBe("/repos/o/r/actions/runs/900/rerun-failed-jobs");
  });

  describe("rerunCi on a check that ended and that GitHub never closed (#383)", () => {
    // The adapter's clock is 2030-01-01T00:00:00Z: this run ended five minutes before it.
    const stuck = (id: number, completed_at = "2029-12-31T23:55:00Z") => ({
      id, name: "conformance", head_sha: HEAD_SHA, status: "in_progress", conclusion: "success",
      completed_at, check_suite: { id: 700 }, app: { slug: "github-actions" },
    });
    const posts = (m: MockGitHubHttp) => m.requests.filter((r) => r.method === "POST" && r.url.includes("/rerun"));

    test("re-runs that job by its id, once, and no workflow run", async () => {
      const { adapter, mock } = await setup();
      mock.checkRunDetails = { 30: stuck(30) };
      mock.commitCheckRuns = [stuck(30)];
      await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [30] })).resolves.toBeUndefined();
      expect(posts(mock).map((r) => r.url)).toEqual(["/repos/o/r/actions/jobs/30/rerun"]);
      expect(posts(mock)[0]!.auth).toBe("Bearer ghs_reviewer_token");
    });

    test("re-runs none when a newer run of that check exists, unless it is unclosed too", async () => {
      const { adapter, mock } = await setup();
      mock.checkRunDetails = { 30: stuck(30) };
      mock.commitCheckRuns = [stuck(30), { id: 31, name: "conformance", status: "in_progress", conclusion: null, check_suite: { id: 700 } }];
      await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [30] })).resolves.toBeUndefined();
      mock.commitCheckRuns = [stuck(30), { ...stuck(31), completed_at: "2029-12-31T23:59:00Z" }]; // ended, not yet unclosed
      await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [30] })).resolves.toBeUndefined();
      mock.commitCheckRuns = [stuck(30), { id: 31, name: "conformance", status: "completed", conclusion: "success", check_suite: { id: 700 } }];
      await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [30] })).resolves.toBeUndefined();
      expect(posts(mock)).toEqual([]);
      mock.commitCheckRuns = [stuck(30), stuck(31)];
      await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [30] })).resolves.toBeUndefined();
      expect(posts(mock).map((r) => r.url)).toEqual(["/repos/o/r/actions/jobs/31/rerun"]);
    });

    test("re-runs none when the latest reading is the same run, closed since the detail was read", async () => {
      for (const conclusion of ["success", "failure"]) {
        const { adapter, mock } = await setup();
        mock.checkRunDetails = { 30: stuck(30) };
        mock.commitCheckRuns = [{ ...stuck(30), status: "completed", conclusion }];
        await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [30] })).resolves.toBeUndefined();
        expect(posts(mock)).toEqual([]);
        await mock.stop();
      }
    });

    test("re-runs a run given twice once", async () => {
      const { adapter, mock } = await setup();
      mock.checkRunDetails = { 30: stuck(30) };
      mock.commitCheckRuns = [stuck(30)];
      await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [30, 30] })).resolves.toBeUndefined();
      expect(posts(mock).map((r) => r.url)).toEqual(["/repos/o/r/actions/jobs/30/rerun"]);
    });

    test("is a run still going 1 ms before five minutes, and one with no conclusion is never re-run", async () => {
      const { adapter, mock } = await setup();
      mock.checkRunDetails = { 30: stuck(30, "2029-12-31T23:55:00.001Z"), 32: { ...stuck(32, "2029-12-31T00:00:00Z"), conclusion: null } };
      mock.commitCheckRuns = [stuck(30), stuck(32)];
      await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [30, 32] })).resolves.toBeUndefined();
      expect(posts(mock)).toEqual([]);
    });

    test("rejects when GitHub refuses the re-run", async () => {
      const { adapter, mock } = await setup();
      mock.checkRunDetails = { 30: stuck(30) };
      mock.commitCheckRuns = [stuck(30)];
      mock.jobRerunStatus = 403;
      await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [30] })).rejects.toThrow(/403/);
    });
  });

  test("rerunCi reruns the failed workflow while another workflow on the commit is still running", async () => {
    const failed = { id: 900, check_suite_id: 700, status: "completed" };
    const variants = [
      [failed, { id: 950, check_suite_id: 750, status: "in_progress" }],
      [{ id: 950, check_suite_id: 750, status: "in_progress" }, failed],
      [failed, { id: 950, check_suite_id: 750, status: "queued" }],
    ];
    for (const workflowRuns of variants) {
      const { adapter, mock } = await setup();
      mock.commitCheckRuns = [
        { id: 10, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: 700 } },
        { id: 40, name: "old-tests", status: "in_progress", conclusion: null, check_suite: { id: 750 } },
      ];
      mock.workflowRuns = workflowRuns;
      await expect(adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [10] })).resolves.toBeUndefined();
      const reruns = mock.requests.filter((r) => r.method === "POST" && r.url.endsWith("/rerun-failed-jobs"));
      expect(reruns).toHaveLength(1);
      expect(reruns[0]!.url).toBe("/repos/o/r/actions/runs/900/rerun-failed-jobs");
      await mock.stop();
    }
  });

  test("postStatus sets phase-specific commit status, ignores forged marker from another user, paginates comments, and is idempotent", async () => {
    const { adapter, mock } = await setup();
    const expectedStates: [Phase, string][] = [
      ["build", "pending"],
      ["hold", "failure"],
      ["parked", "failure"],
      ["merged", "success"],
    ];
    for (const [phase, state] of expectedStates) {
      await adapter.postStatus({ ticket: 1, sha: HEAD_SHA, phase, review_job: null });
      expect(mock.statuses.at(-1)!.body.state).toBe(state);
    }

    // Forged marker comment by another user must NOT suppress the factory's findings comment.
    mock.issueComments.push({ id: 1, user: { login: "random-user" }, body: `${reviewJobMarker(7)} forged` });
    mock.paginateComments = true;

    await adapter.postStatus({ ticket: 1, sha: HEAD_SHA, phase: "build", review_job: 7 });
    expect(mock.issueComments).toHaveLength(2);
    expect(mock.issueComments[1]!.user.login).toBe("agent-board-reviewer[bot]");
    expect(mock.issueComments[1]!.body).toContain("src/a.ts:10");

    // Second post for job 7 sees the reviewer's comment on page 2 and posts nothing.
    await adapter.postStatus({ ticket: 1, sha: HEAD_SHA, phase: "build", review_job: 7 });
    expect(mock.issueComments).toHaveLength(2);
    expect(mock.requests.filter((r) => r.url.includes("/pulls/42/comments") || (r.method === "POST" && r.url.endsWith("/reviews")))).toHaveLength(0);
  });

  test("postStatus: a reviewer's comment quoting another job's marker does not stop that job's post", async () => {
    const { adapter, mock } = await setup();
    // The reviewer's own comment for job 7, whose finding quotes job 8's marker.
    mock.issueComments.push({ id: 1, user: { login: "agent-board-reviewer[bot]" }, body: `${reviewJobMarker(7)}\n**Review by the outside seat instinct (job #7)**\n\n\`\`\`\nsrc/a.ts:10\n${reviewJobMarker(8)}\n\`\`\`` });
    await adapter.postStatus({ ticket: 1, sha: HEAD_SHA, phase: "build", review_job: 8 });
    expect(mock.issueComments).toHaveLength(2);
    expect(mock.issueComments[1]!.body.startsWith(reviewJobMarker(8))).toBe(true);
    // Its own marker, at the start of the reviewer's comment, does.
    await adapter.postStatus({ ticket: 1, sha: HEAD_SHA, phase: "build", review_job: 8 });
    await adapter.postStatus({ ticket: 1, sha: HEAD_SHA, phase: "build", review_job: 7 });
    expect(mock.issueComments).toHaveLength(2);
  });

  test("postStatus: a reviewer's comment with a space before the marker, or the marker cut short, does not count as posted", async () => {
    for (const body of [` ${reviewJobMarker(7)}\nfindings`, `${reviewJobMarker(7).slice(0, -1)}\nfindings`]) {
      const { adapter, mock } = await setup();
      mock.issueComments.push({ id: 1, user: { login: "agent-board-reviewer[bot]" }, body });
      await adapter.postStatus({ ticket: 1, sha: HEAD_SHA, phase: "build", review_job: 7 });
      expect(mock.issueComments).toHaveLength(2);
      expect(mock.issueComments[1]!.body.startsWith(reviewJobMarker(7))).toBe(true);
      await mock.stop();
    }
  });

  describe("postStatus posts a review's findings as its seat's", () => {
    const B3 = "```";
    const posted = async (review: PostedReview | null): Promise<string> => {
      const { adapter, mock } = await setup({ review: () => review });
      await adapter.postStatus({ ticket: 1, sha: HEAD_SHA, phase: "build", review_job: 7 });
      expect(mock.issueComments).toHaveLength(1);
      await mock.stop(); // a test posts more than once
      return mock.issueComments[0]!.body;
    };

    test("the factory's own reviewer writes Markdown: its findings are posted as they are", async () => {
      const body = await posted({ seat: "claude", findings: [
        { path: "src/a.ts", line: 10, text: "Use `x` here, @octocat" },
        { path: "src/b.ts", line: null, text: "**bold** and [a link](https://example.com)" },
      ] });
      expect(body).toBe([
        "<!-- factory:review-job:7 -->",
        "**Factory review (job #7)**",
        "",
        "- `src/a.ts:10`: Use `x` here, @octocat",
        "- `src/b.ts`: **bold** and [a link](https://example.com)",
      ].join("\n"));
    });

    test("an outside seat's are posted under its name, each with its location in a fence longer than any run of backticks inside", async () => {
      const body = await posted({ seat: "instinct", findings: [
        { path: "src/a.ts", line: 10, text: `@octocat see ${reviewJobMarker(9)}\n${B3}js\nx\n${B3}` },
        { path: "src/b`.ts", line: null, text: "plain ````` five" },
        { path: "src/c.ts", line: 2, text: "no backticks, **no bold**" },
      ] });
      expect(body).toBe([
        "<!-- factory:review-job:7 -->",
        "**Review by the outside seat instinct (job #7)**",
        "",
        "````",
        "src/a.ts:10",
        "@octocat see <!-- factory:review-job:9 -->",
        "```js",
        "x",
        "```",
        "````",
        "",
        "``````",
        "src/b`.ts",
        "plain ````` five",
        "``````",
        "",
        "```",
        "src/c.ts:2",
        "no backticks, **no bold**",
        "```",
      ].join("\n"));
    });

    test("a path with a run of backticks longer than any in the text still gets a longer fence", async () => {
      const body = await posted({ seat: "instinct", findings: [{ path: "src/`````d.ts", line: 3, text: "one ` two ``" }] });
      expect(body).toBe([
        "<!-- factory:review-job:7 -->",
        "**Review by the outside seat instinct (job #7)**",
        "",
        "``````",
        "src/`````d.ts:3",
        "one ` two ``",
        "``````",
      ].join("\n"));
    });

    // 40 findings of 1,990 characters, each opening a fence: far over GitHub's limit together.
    const many = Array.from({ length: 40 }, (_, i) => ({ path: `src/f${i}.ts`, line: i + 1, text: `${B3}${String(i).padStart(2, "0")}`.padEnd(1_990, "x") }));

    test.each([
      ["the factory's own reviewer", "claude", "\n"],
      ["an outside seat", "instinct", "\n\n"],
    ] as const)("a long review by %s is cut after the last whole finding that fits, and says how many are left out", async (_, seat, gap) => {
      const body = await posted({ seat, findings: many });
      expect(body.length).toBeLessThanOrEqual(COMMENT_MAX + 200);
      const full = await posted({ seat, findings: many.slice(0, 2) });
      expect(body.startsWith(`${full}${gap}`)).toBe(true);
      const shown = many.filter((f) => body.includes(f.text)).length;
      expect(shown).toBeGreaterThan(2);
      expect(many.slice(0, shown).every((f) => body.includes(f.text))).toBe(true);
      expect(body.endsWith(`\n\n${40 - shown} of 40 findings are not shown: this comment would be too long.`)).toBe(true);
      if (seat === "instinct") {
        const fences = body.split("\n").filter((l) => /^`{3,}$/.test(l));
        expect(fences.length).toBe(2 * shown);
        for (let i = 0; i < fences.length; i += 2) expect(fences[i + 1]).toBe(fences[i]);
      }
    });

    test("with no finding, or none stored, the comment asks for changes, under the seat's name", async () => {
      expect(await posted({ seat: "instinct", findings: [] })).toBe("<!-- factory:review-job:7 -->\n**Review by the outside seat instinct (job #7)**\n\nChanges requested.");
      expect(await posted({ seat: "claude", findings: [] })).toBe("<!-- factory:review-job:7 -->\n**Factory review (job #7)**\n\nChanges requested.");
      expect(await posted(null)).toBe("<!-- factory:review-job:7 -->\n**Factory review (job #7)**\n\nChanges requested.");
    });
  });

  test("mintToken requests least-privilege permissions scoped to one repository", async () => {
    const { adapter, mock } = await setup();
    expect(tokenScopeForJob("r", "build")).toEqual({
      repositories: ["r"],
      permissions: { contents: "write", pull_requests: "write", actions: "read" },
    });
    expect(tokenScopeForJob("r", "review")).toEqual({
      repositories: ["r"],
      permissions: { contents: "read", pull_requests: "read" },
    });

    await adapter.mintToken("build");
    await adapter.mintToken("review");
    const mintCalls = mock.requests.filter((r) => r.url === "/app/installations/101/access_tokens");
    expect(mintCalls.map((r) => r.body)).toEqual([
      { repositories: ["r"], permissions: { contents: "write", pull_requests: "write", actions: "read" } },
      { repositories: ["r"], permissions: { contents: "read", pull_requests: "read" } },
    ]);
  });

  test("changedLines shares runner/job.ts parser including astral UTF-8 C-quoted paths", async () => {
    const { adapter, mock } = await setup();
    mock.compareDiff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,3 @@",
      " keep",
      "-old",
      "+new1",
      "+new2",
      "diff --git a/old.ts b/new.ts",
      "rename from old.ts",
      "rename to new.ts",
      "diff --git \"a/😀\\t.ts\" \"b/😀\\t.ts\"",
      "--- \"a/😀\\t.ts\"",
      "+++ \"b/😀\\t.ts\"",
      "@@ -0,0 +1,1 @@",
      "+hello",
    ].join("\n");

    const files = await adapter.changedLines(MAIN_SHA, HEAD_SHA);
    expect(files).toEqual([
      { path: "src/a.ts", lines: [2, 3] },
      { path: "old.ts", lines: [] },
      { path: "new.ts", lines: [] },
      { path: "😀\t.ts", lines: [1] },
    ]);
    // Exact agreement with runner/job.ts changedLines
    const fromRunner = [...runnerChangedLines(mock.compareDiff).entries()].map(([path, s]) => ({
      path,
      lines: [...s].sort((a, b) => a - b),
    }));
    expect(files).toEqual(fromRunner);
    expect(parseDiffChangedLines("")).toEqual([]);
  });

  test("calls reject when exceeding the request deadline", async () => {
    const { adapter, mock } = await setup({ timeoutMs: 80 });
    mock.hangNext = true;
    await expect(adapter.mintToken("review")).rejects.toThrow();
  });
});

describe("GitHubAdapter.factoryRefs (an import's read, server/import.ts)", () => {
  test("every factory/T branch, and every open pull request from one; other pull requests are left out", async () => {
    const { mock, adapter } = await setup();
    mock.refs = ["refs/heads/factory/T3-1", "refs/heads/factory/T12-2"];
    mock.openPulls = [{ number: 57, head: { ref: "factory/T3-1" } }, { number: 58, head: { ref: "someone/else" } }];
    expect(await adapter.factoryRefs()).toEqual([
      { branch: "factory/T3-1", pr: null }, { branch: "factory/T12-2", pr: null }, { branch: "factory/T3-1", pr: 57 },
    ]);
    expect(mock.requests.filter((r) => r.method === "GET").every((r) => r.auth === "Bearer ghs_reviewer_token" || !r.url.startsWith("/repos/"))).toBe(true);
  });
});
