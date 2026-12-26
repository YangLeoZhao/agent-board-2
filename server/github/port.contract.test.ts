// Shared GitHubPort behavioural contract suite (issue #19):
// Runs the exact same assertions against BOTH the real GitHubAdapter (with mocked HTTP)
// and SimGitHub (from issue #17) so the fake stays honest.

import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, test } from "vitest";
import type { GitHubPort } from "../../core/ports.ts";
import type { ChangedFile, JobId, Sha } from "../../core/types.ts";
import { SimGitHub } from "../sim/github.ts";
import { Rng } from "../sim/rng.ts";
import { AppAuth } from "./auth.ts";
import { GitHubAdapter } from "./calls.ts";
import { createGitFakeFixture } from "../../scripts/e2e/port-fixture.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

interface PortFixture {
  readonly port: GitHubPort;
  readonly prNumber: number;
  readonly branch: string;
  readonly headSha: Sha;
  readonly mainSha: Sha;
  readonly expectedChangedLines: readonly ChangedFile[];
  makeBehind(conflict?: boolean): void;
  makeCiFail(): void;
  findingsCommentCount(job: JobId): number;
  cleanup(): Promise<void>;
}

async function createSimFixture(): Promise<PortFixture> {
  const gh = new SimGitHub(new Rng(7), { now: () => 1_700_000_000_000 }, () => false);
  gh.chaos = false;
  gh.compareLagRate = 0; // #195's lagging compare is the simulation's adversary, not part of the contract
  const branch = "factory/T1-1";
  const pushed = gh.runnerPush(1, branch);
  const pr = gh.prs.get(pushed.pr_number)!;
  pr.ci = { sha: pushed.head_sha, state: "pass", runs: [101] };
  return {
    port: gh,
    prNumber: pushed.pr_number,
    branch,
    headSha: pushed.head_sha,
    get mainSha() { return gh.mainSha; },
    expectedChangedLines: [{ path: "src/a.ts", lines: [1, 2, 3] }],
    makeBehind(conflict = false) {
      gh.advanceMain("pass");
      if (conflict) {
        gh.chaos = true;
        gh.failRate = 0;
        gh.updateConflictRate = 1;
        gh.updateErrorRate = 0;
      }
    },
    makeCiFail() {
      pr.ci = { sha: pr.head_sha, state: "fail", runs: [101] };
    },
    findingsCommentCount(job: JobId) {
      return gh.postedReviews.has(job) ? 1 : 0;
    },
    async cleanup() {},
  };
}

async function createAdapterFixture(): Promise<PortFixture> {
  let mainSha = "a".repeat(40) as Sha;
  let headSha = "1".repeat(40) as Sha;
  const mergeSha = "9".repeat(40) as Sha;
  const updatedSha = "2".repeat(40) as Sha;
  const branch = "factory/T1-1";
  const prNumber = 51;
  let prState: "open" | "closed" = "open";
  let prMerged = false;
  let prMergeSha: Sha | null = null;
  let behindBy = 0;
  let ciStatus: "completed" | "in_progress" = "completed";
  let ciConclusion: string | null = "success";
  let forceConflict = false;
  const comments: { id: number; user: { login: string }; body: string }[] = [];

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : null;
    const url = req.url ?? "/";
    const send = (status: number, data?: unknown, ct = "application/json") => {
      res.writeHead(status, { "content-type": ct });
      res.end(data === undefined ? undefined : typeof data === "string" ? data : JSON.stringify(data));
    };

    if (req.method === "POST" && url.endsWith("/access_tokens")) {
      return send(201, { token: "ghs_tok", expires_at: "2030-01-01T01:00:00Z" });
    }
    if (req.method === "GET" && url === `/repos/o/r/pulls/${prNumber}`) {
      return send(200, {
        number: prNumber, state: prState, merged: prMerged, merge_commit_sha: prMergeSha,
        base: { ref: "main" }, head: { sha: headSha, ref: branch },
      });
    }
    if (req.method === "GET" && url === "/repos/o/r/git/ref/heads/main") {
      return send(200, { object: { sha: mainSha } });
    }
    if (req.method === "GET" && url.startsWith("/repos/o/r/compare/")) {
      if (req.headers.accept === "application/vnd.github.v3.diff") {
        return send(200, "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n a\n+b\n", "text/plain");
      }
      return send(200, { behind_by: behindBy, files: [{ filename: "src/a.ts", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }] });
    }
    if (req.method === "GET" && url.includes("/contents/")) return send(404, {});
    if (req.method === "GET" && url.startsWith(`/repos/o/r/pulls/${prNumber}/reviews`)) return send(200, []);
    if (req.method === "POST" && url === `/repos/o/r/pulls/${prNumber}/reviews`) {
      if (body?.commit_id !== headSha || body?.event !== "APPROVE") return send(422, { message: "bad review" });
      return send(200, { id: 1 });
    }
    if (req.method === "GET" && url.includes("/commits/") && url.includes("/check-runs")) {
      return send(200, { check_runs: [{ id: 101, name: "ci", status: ciStatus, conclusion: ciConclusion }] });
    }
    if (req.method === "GET" && url.includes("/commits/") && url.endsWith("/status")) return send(200, { statuses: [] });
    if (req.method === "PUT" && url === `/repos/o/r/pulls/${prNumber}/merge`) {
      if (body?.sha !== headSha || body?.merge_method !== "squash") return send(409, { message: "wrong sha/method" });
      if (behindBy > 0 || ciStatus !== "completed" || ciConclusion !== "success") return send(405, { message: "refused" });
      prState = "closed";
      prMerged = true;
      prMergeSha = mergeSha;
      mainSha = mergeSha;
      return send(200, { sha: mergeSha, merged: true });
    }
    if (req.method === "POST" && url === "/repos/o/r/merges") {
      if (body?.base !== branch || body?.head !== mainSha) return send(400, { message: "wrong base/head" });
      if (forceConflict) return send(409, { message: "conflict" });
      if (behindBy === 0) return send(204);
      headSha = updatedSha;
      behindBy = 0;
      ciStatus = "in_progress";
      ciConclusion = null;
      return send(201, { sha: updatedSha });
    }
    if (req.method === "GET" && url.startsWith("/repos/o/r/check-runs/")) {
      return send(200, { id: 101, name: "ci", head_sha: headSha, status: ciStatus, conclusion: ciConclusion, check_suite: { id: 5 } });
    }
    if (req.method === "GET" && url.startsWith("/repos/o/r/actions/runs?")) {
      return send(200, { workflow_runs: [{ id: 9, check_suite_id: 5, status: ciStatus }] });
    }
    if (req.method === "POST" && url.endsWith("/rerun-failed-jobs")) {
      ciStatus = "in_progress";
      ciConclusion = null;
      return send(201, {});
    }
    if (req.method === "POST" && url.startsWith("/repos/o/r/statuses/")) return send(201, {});
    if (req.method === "GET" && url.startsWith(`/repos/o/r/issues/${prNumber}/comments`)) return send(200, comments);
    if (req.method === "POST" && url === `/repos/o/r/issues/${prNumber}/comments`) {
      comments.push({ id: comments.length + 1, user: { login: "agent-board-reviewer[bot]" }, body: body.body });
      return send(201, { id: comments.length });
    }
    return send(404, {});
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const clock = { now: () => Date.parse("2030-01-01T00:00:00Z") };
  const builderAuth = new AppAuth({ appId: "1", installationId: "101", privateKeyPem: PEM }, { api, clock });
  const reviewerAuth = new AppAuth({ appId: "2", installationId: "202", privateKeyPem: PEM }, { api, clock });
  const port = new GitHubAdapter({
    owner: "o",
    repo: "r",
    requiredChecks: ["ci"],
    builderAuth,
    reviewerAuth,
    reviewerLogin: "agent-board-reviewer[bot]",
    prNumberForTicket: () => prNumber,
    reviewFindings: (job) => ({ seat: "claude", findings: [{ path: "src/a.ts", line: 2, text: `finding ${job}` }] }),
  });

  return {
    port, prNumber, branch, headSha,
    get mainSha() { return mainSha; },
    expectedChangedLines: [{ path: "src/a.ts", lines: [2] }],
    makeBehind(conflict = false) {
      mainSha = "b".repeat(40) as Sha;
      behindBy = 1;
      forceConflict = conflict;
    },
    makeCiFail() {
      ciStatus = "completed";
      ciConclusion = "failure";
    },
    findingsCommentCount(job: JobId) {
      return comments.filter((c) => c.body.includes(`<!-- factory:review-job:${job} -->`)).length;
    },
    async cleanup() {
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe.each([
  ["GitHubAdapter (mocked HTTP)", createAdapterFixture],
  ["SimGitHub (issue #17 fake)", createSimFixture],
  ["GitHubAdapter against the git-backed fake (scripts/e2e)", createGitFakeFixture],
])("GitHubPort behavioural contract: %s", (_name, make) => {
  test("observePr and observeMain return consistent readings", async () => {
    const f = await make();
    try {
      const m = await f.port.observeMain();
      expect(m.main_sha).toBe(f.mainSha);
      expect(m.ci).toBe("pass");

      const o = await f.port.observePr(f.prNumber);
      expect(o.pr_number).toBe(f.prNumber);
      expect(o.state).toBe("open");
      expect(o.merged).toBe(false);
      expect(o.head_sha).toBe(f.headSha);
      expect(o.ci.state).toBe("pass");
    } finally {
      await f.cleanup();
    }
  });

  test("mergePr succeeds when green and up to date, and is idempotent on retry", async () => {
    const f = await make();
    try {
      const a1 = await f.port.mergePr({ ticket: 1, pr: f.prNumber, sha: f.headSha, method: "squash" });
      expect(a1.outcome).toBe("merged");
      expect(a1.merge_sha).toBeTruthy();
      expect(a1.observation).toBe(null);

      const a2 = await f.port.mergePr({ ticket: 1, pr: f.prNumber, sha: f.headSha, method: "squash" });
      expect(a2).toEqual(a1);
    } finally {
      await f.cleanup();
    }
  });

  test("mergePr refuses with a fresh observation when CI fails or PR is behind main", async () => {
    const f1 = await make();
    try {
      f1.makeCiFail();
      const ans = await f1.port.mergePr({ ticket: 1, pr: f1.prNumber, sha: f1.headSha, method: "squash" });
      expect(ans.outcome).toBe("refused");
      expect(ans.merge_sha).toBe(null);
      expect(ans.observation!.ci.state).toBe("fail");
    } finally {
      await f1.cleanup();
    }

    const f2 = await make();
    try {
      f2.makeBehind(false);
      const ans = await f2.port.mergePr({ ticket: 1, pr: f2.prNumber, sha: f2.headSha, method: "squash" });
      expect(ans.outcome).toBe("refused");
      expect(ans.merge_sha).toBe(null);
      expect(ans.observation!.behind_by).toBeGreaterThan(0);
    } finally {
      await f2.cleanup();
    }
  });

  test("updateBranch handles clean update, nothing-to-merge, and conflict", async () => {
    const f1 = await make();
    try {
      f1.makeBehind(false);
      const ans = await f1.port.updateBranch({ ticket: 1, branch: f1.branch, head_sha: f1.headSha, main_sha: f1.mainSha });
      expect(ans.outcome).toBe("updated");
      expect(ans.sha).toBeTruthy();
      expect(ans.sha).not.toBe(f1.headSha);
      expect(ans.observation.behind_by).toBe(0);
    } finally {
      await f1.cleanup();
    }

    // Nothing to merge (already up to date) -> updated with head unchanged
    const f2 = await make();
    try {
      const ans = await f2.port.updateBranch({ ticket: 1, branch: f2.branch, head_sha: f2.headSha, main_sha: f2.mainSha });
      expect(ans.outcome).toBe("updated");
      expect(ans.sha).toBe(f2.headSha);
      expect(ans.observation.behind_by).toBe(0);
    } finally {
      await f2.cleanup();
    }

    const f3 = await make();
    try {
      f3.makeBehind(true);
      const ans = await f3.port.updateBranch({ ticket: 1, branch: f3.branch, head_sha: f3.headSha, main_sha: f3.mainSha });
      expect(ans.outcome).toBe("conflict");
      expect(ans.sha).toBe(null);
      expect(ans.observation.pr_number).toBe(f3.prNumber);
    } finally {
      await f3.cleanup();
    }
  });

  test("rerunCi transitions failed CI to pending, postStatus posts once per review job, changedLines matches exact diff, and mintToken returns valid grants", async () => {
    const f = await make();
    try {
      f.makeCiFail();
      expect((await f.port.observePr(f.prNumber)).ci.state).toBe("fail");
      await f.port.rerunCi({ ticket: 1, sha: f.headSha, runs: [101] });
      expect((await f.port.observePr(f.prNumber)).ci.state).toBe("pending");

      await f.port.postStatus({ ticket: 1, sha: f.headSha, phase: "build", review_job: 5 });
      await f.port.postStatus({ ticket: 1, sha: f.headSha, phase: "build", review_job: 5 });
      expect(f.findingsCommentCount(5)).toBe(1);

      const files = await f.port.changedLines(f.mainSha, f.headSha);
      expect(files).toEqual(f.expectedChangedLines);

      const buildTok = await f.port.mintToken("build");
      const reviewTok = await f.port.mintToken("review");
      expect(buildTok.token.length).toBeGreaterThan(0);
      expect(reviewTok.token.length).toBeGreaterThan(0);
      expect(buildTok.expires).toBeGreaterThan(0);
    } finally {
      await f.cleanup();
    }
  });
});
