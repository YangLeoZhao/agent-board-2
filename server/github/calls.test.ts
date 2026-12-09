import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import type { Sha } from "../../core/types.ts";
import { AppAuth } from "./auth.ts";
import { GitHubAdapter, parseDiffChangedLines, reviewJobMarker, tokenScopeForJob } from "./calls.ts";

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
  issueComments: { id: number; body: string }[] = [];
  statuses: { sha: string; body: unknown }[] = [];
  mergeStatus = 200;
  mergeLoseResponseOnce = false;
  branchMergeStatus = 201;
  compareDiff = "";
  checkSuiteId = 700;
  workflowRunId: number | null = 900;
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
      return; // intentionally never responds (tests timeout)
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

    const send = (status: number, data?: unknown, contentType = "application/json") => {
      res.writeHead(status, { "content-type": contentType });
      if (data === undefined) res.end();
      else res.end(typeof data === "string" ? data : JSON.stringify(data));
    };

    // Installation tokens
    if (req.method === "POST" && url === "/app/installations/101/access_tokens") {
      return send(201, { token: "ghs_builder_token", expires_at: "2030-01-01T01:00:00Z" });
    }
    if (req.method === "POST" && url === "/app/installations/202/access_tokens") {
      return send(201, { token: "ghs_reviewer_token", expires_at: "2030-01-01T01:00:00Z" });
    }

    // Read PR & observation endpoints
    if (req.method === "GET" && url === `/repos/o/r/pulls/${this.pr.number}`) {
      return send(200, {
        number: this.pr.number,
        state: this.pr.state,
        merged: this.pr.merged,
        merge_commit_sha: this.pr.merge_commit_sha,
        base: { ref: this.pr.base_ref },
        head: { sha: this.pr.head_sha, ref: this.pr.head_ref },
      });
    }
    if (req.method === "GET" && url.startsWith("/repos/o/r/pulls?")) {
      return send(200, [{ number: this.pr.number, head: { sha: this.pr.head_sha, ref: this.pr.head_ref } }]);
    }
    if (req.method === "GET" && url === "/repos/o/r/git/ref/heads/main") {
      return send(200, { object: { sha: MAIN_SHA } });
    }
    if (req.method === "GET" && url.startsWith("/repos/o/r/compare/")) {
      if (req.headers.accept === "application/vnd.github.v3.diff") {
        return send(200, this.compareDiff, "text/plain");
      }
      return send(200, {
        behind_by: this.pr.behind_by,
        files: [{ filename: "src/a.ts", status: "modified", patch: "@@ -1 +1 @@\n-x\n+y" }],
      });
    }
    if (req.method === "GET" && url.includes("/contents/")) {
      return send(404, { message: "Not Found" });
    }
    if (req.method === "GET" && url.startsWith(`/repos/o/r/pulls/${this.pr.number}/reviews`)) {
      return send(200, this.reviews);
    }
    if (req.method === "POST" && url === `/repos/o/r/pulls/${this.pr.number}/reviews`) {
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
      return send(200, { check_runs: [{ id: 1, name: "ci", status: "completed", conclusion: "success" }] });
    }
    if (req.method === "GET" && url.includes("/commits/") && url.endsWith("/status")) {
      return send(200, { statuses: [] });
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
        // Outside evil merge commit with same parents but NOT created by GitHub's POST /merges (not web-flow verified).
        return send(200, {
          sha,
          parents: [{ sha: HEAD_SHA }, { sha: MAIN_SHA }],
          committer: { login: "outside-writer" },
          commit: { verification: { verified: false } },
        });
      }
      return send(200, { sha, parents: [{ sha: HEAD_SHA }] });
    }

    // Merge PR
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
      return send(this.mergeStatus, { message: "refused" });
    }

    // Update branch (merge-a-branch)
    if (req.method === "POST" && url === "/repos/o/r/merges") {
      if (this.branchMergeStatus === 201) {
        this.pr.head_sha = UPDATED_SHA;
        this.pr.behind_by = 0;
        return send(201, { sha: UPDATED_SHA });
      }
      if (this.branchMergeStatus === 204) {
        this.pr.behind_by = 0;
        return send(204);
      }
      return send(this.branchMergeStatus, { message: "conflict or error" });
    }

    // Rerun CI
    if (req.method === "GET" && url.startsWith("/repos/o/r/check-runs/")) {
      const id = Number(url.split("/").pop());
      if (id === 999) return send(404, { message: "Not Found (commit status id)" });
      if (id === 12) return send(200, { id, status: "completed", conclusion: "success", check_suite: { id: 701 } });
      return send(200, { id, status: "completed", conclusion: "failure", check_suite: { id: this.checkSuiteId } });
    }
    if (req.method === "GET" && url.startsWith("/repos/o/r/actions/runs?")) {
      return send(200, {
        workflow_runs: this.workflowRunId !== null
          ? [
              { id: this.workflowRunId, check_suite_id: this.checkSuiteId },
              { id: 901, check_suite_id: 701 },
            ]
          : [],
      });
    }
    if (req.method === "POST" && (url.endsWith("/rerun-failed-jobs") || url.endsWith("/rerequest"))) {
      return send(201, {});
    }

    // Commit statuses & issue comments
    if (req.method === "POST" && url.startsWith("/repos/o/r/statuses/")) {
      this.statuses.push({ sha: url.split("/").pop()!, body });
      return send(201, { state: (body as { state: string }).state });
    }
    if (req.method === "GET" && url.startsWith(`/repos/o/r/issues/${this.pr.number}/comments`)) {
      return send(200, this.issueComments);
    }
    if (req.method === "POST" && url === `/repos/o/r/issues/${this.pr.number}/comments`) {
      const id = this.issueComments.length + 1;
      this.issueComments.push({ id, body: (body as { body: string }).body });
      return send(201, { id });
    }

    return send(404, { message: `unhandled ${req.method} ${url}` });
  }
}

let mock: MockGitHubHttp;
afterEach(async () => {
  await mock?.stop();
});

async function setup(opts?: { timeoutMs?: number }) {
  mock = new MockGitHubHttp();
  await mock.start();
  const clock = { now: () => Date.parse("2030-01-01T00:00:00Z") };
  const authOpts = { api: mock.url, clock, ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) };
  const builderAuth = new AppAuth(
    { appId: "1", installationId: "101", privateKeyPem: PEM },
    authOpts,
  );
  const reviewerAuth = new AppAuth(
    { appId: "2", installationId: "202", privateKeyPem: PEM },
    authOpts,
  );
  const adapter = new GitHubAdapter({
    owner: "o",
    repo: "r",
    requiredChecks: ["ci"],
    builderAuth,
    reviewerAuth,
    reviewerLogin: "agent-board-reviewer[bot]",
    prNumberForTicket: () => mock.pr.number,
    reviewFindings: (job) => [{ path: "src/a.ts", line: 10, text: `Finding for job ${job}` }],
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

  test("retry after lost response answers merged without a second merge call", async () => {
    const { adapter, mock } = await setup();
    mock.mergeLoseResponseOnce = true;
    await expect(adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" })).rejects.toThrow(/502/);
    expect(mock.requests.filter((r) => r.method === "PUT" && r.url.endsWith("/merge"))).toHaveLength(1);

    // Retry: pre-read sees PR already merged at HEAD_SHA -> answers merged, no second PUT /merge.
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

  test("HTTP 403 returns error with a fresh observation; HTTP 500 rejects for retry", async () => {
    const { adapter, mock } = await setup();
    mock.mergeStatus = 403;
    const errAns = await adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" });
    expect(errAns.outcome).toBe("error");
    expect(errAns.observation).not.toBe(null);

    mock.mergeStatus = 500;
    await expect(adapter.mergePr({ ticket: 1, pr: 42, sha: HEAD_SHA, method: "squash" })).rejects.toThrow(/500/);
  });
});

describe("GitHubAdapter.updateBranch", () => {
  test("201 returns updated with new merge commit sha and fresh observation using builder App", async () => {
    const { adapter, mock } = await setup();
    mock.branchMergeStatus = 201;
    const ans = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(ans.outcome).toBe("updated");
    expect(ans.sha).toBe(UPDATED_SHA);
    expect(ans.observation.head_sha).toBe(UPDATED_SHA);
    const req = mock.requests.find((r) => r.method === "POST" && r.url === "/repos/o/r/merges");
    expect(req?.auth).toBe("Bearer ghs_builder_token");
  });

  test("204 nothing-to-merge returns updated with observation head_sha (safe on retry)", async () => {
    const { adapter, mock } = await setup();
    mock.branchMergeStatus = 204;
    const ans = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(ans.outcome).toBe("updated");
    expect(ans.sha).toBe(HEAD_SHA);
    expect(ans.observation.head_sha).toBe(HEAD_SHA);
  });

  test("retry after lost response answers updated when HEAD is already the merge of head_sha and main_sha", async () => {
    const { adapter, mock } = await setup();
    // Simulate a previous POST /merges that succeeded (HEAD moved to UPDATED_SHA with parents [HEAD_SHA, MAIN_SHA])
    // but whose HTTP reply was lost before the server saw it.
    mock.pr.head_sha = UPDATED_SHA;
    mock.pr.behind_by = 0;
    const ans = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(ans.outcome).toBe("updated");
    expect(ans.sha).toBe(UPDATED_SHA);
    expect(ans.observation.head_sha).toBe(UPDATED_SHA);
    expect(mock.requests.filter((r) => r.method === "POST" && r.url === "/repos/o/r/merges")).toHaveLength(0);
  });

  test("rejects outside merge commit with matching parents when not verified by GitHub web-flow", async () => {
    const { adapter, mock } = await setup();
    mock.pr.head_sha = "e".repeat(40);
    mock.pr.behind_by = 0;
    const ans = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(ans.outcome).toBe("error");
    expect(ans.sha).toBe(null);
    expect(mock.requests.filter((r) => r.method === "POST" && r.url === "/repos/o/r/merges")).toHaveLength(0);
  });

  test("refuses without calling /merges when PR head moved from pinned head_sha", async () => {
    const { adapter, mock } = await setup();
    mock.pr.head_sha = "f".repeat(40);
    const ans = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(ans.outcome).toBe("error");
    expect(ans.sha).toBe(null);
    expect(ans.observation.head_sha).toBe("f".repeat(40));
    expect(mock.requests.filter((r) => r.method === "POST" && r.url === "/repos/o/r/merges")).toHaveLength(0);
  });

  test("409 returns conflict; 404 returns error; 500 rejects", async () => {
    const { adapter, mock } = await setup();
    mock.branchMergeStatus = 409;
    const conflict = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(conflict.outcome).toBe("conflict");
    expect(conflict.sha).toBe(null);
    expect(conflict.observation.pr_number).toBe(42);

    mock.branchMergeStatus = 404;
    const err = await adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA });
    expect(err.outcome).toBe("error");
    expect(err.sha).toBe(null);

    mock.branchMergeStatus = 500;
    await expect(
      adapter.updateBranch({ ticket: 1, branch: "factory/T1-1", head_sha: HEAD_SHA, main_sha: MAIN_SHA }),
    ).rejects.toThrow(/500/);
  });
});

describe("GitHubAdapter.rerunCi, postStatus, mintToken, changedLines, timeout", () => {
  test("rerunCi uses reviewer App, skips commit statuses and passing checks, and deduplicates suites", async () => {
    const { adapter, mock } = await setup();
    // 999 is a commit status (404 on /check-runs), 12 is a passing check run (suite 701), 10 & 11 failed (suite 700).
    await adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [999, 12, 10, 11] });
    const reruns = mock.requests.filter((r) => r.method === "POST" && r.url.endsWith("/rerun-failed-jobs"));
    expect(reruns).toHaveLength(1);
    expect(reruns[0]!.url).toBe("/repos/o/r/actions/runs/900/rerun-failed-jobs");
    expect(reruns[0]!.auth).toBe("Bearer ghs_reviewer_token");

    // Fallback to check-suites rerequest when no Actions workflow run matches.
    mock.workflowRunId = null;
    await adapter.rerunCi({ ticket: 1, sha: HEAD_SHA, runs: [10] });
    expect(mock.requests.some((r) => r.method === "POST" && r.url === "/repos/o/r/check-suites/700/rerequest")).toBe(true);
  });

  test("postStatus posts one ordinary issue comment (never a review thread) and is idempotent per review_job", async () => {
    const { adapter, mock } = await setup();
    await adapter.postStatus({ ticket: 1, sha: HEAD_SHA, phase: "build", review_job: 7 });
    await adapter.postStatus({ ticket: 1, sha: HEAD_SHA, phase: "build", review_job: 7 });

    expect(mock.issueComments).toHaveLength(1);
    expect(mock.issueComments[0]!.body).toContain(reviewJobMarker(7));
    expect(mock.issueComments[0]!.body).toContain("src/a.ts:10");
    // Never opened a review thread or PR review.
    expect(mock.requests.filter((r) => r.url.includes("/pulls/42/comments") || (r.method === "POST" && r.url.endsWith("/reviews")))).toHaveLength(0);
    expect(mock.statuses.length).toBe(2);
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

    const buildGrant = await adapter.mintToken("build");
    expect(buildGrant.token).toBe("ghs_builder_token");
    const reviewGrant = await adapter.mintToken("review");
    expect(reviewGrant.token).toBe("ghs_builder_token");

    const mintCalls = mock.requests.filter((r) => r.url === "/app/installations/101/access_tokens");
    expect(mintCalls.map((r) => r.body)).toEqual([
      { repositories: ["r"], permissions: { contents: "write", pull_requests: "write", actions: "read" } },
      { repositories: ["r"], permissions: { contents: "read", pull_requests: "read" } },
    ]);
  });

  test("changedLines parses unified three-dot compare diff including added, renamed, and quoted paths", async () => {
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
      "diff --git \"a/dir/a b.ts\" \"b/dir/a b.ts\"",
      "--- \"a/dir/a b.ts\"",
      "+++ \"b/dir/a b.ts\"",
      "@@ -0,0 +1,1 @@",
      "+hello",
    ].join("\n");

    const files = await adapter.changedLines(MAIN_SHA, HEAD_SHA);
    expect(files).toEqual([
      { path: "src/a.ts", lines: [2, 3] },
      { path: "old.ts", lines: [] },
      { path: "new.ts", lines: [] },
      { path: "dir/a b.ts", lines: [1] },
    ]);
    expect(parseDiffChangedLines("")).toEqual([]);
  });

  test("calls reject when exceeding the request deadline", async () => {
    const { adapter, mock } = await setup({ timeoutMs: 80 });
    mock.hangNext = true;
    await expect(adapter.mintToken("review")).rejects.toThrow();
  });
});
