// The GitHub adapter, as deployed (server/github/calls.ts over AppAuth), against the
// git-backed fake: a fixture for server/github/port.contract.test.ts, so that the fake
// the e2e runs use meets the same contract as the adapter's mocked HTTP and the simulation.
import { generateKeyPairSync } from "node:crypto";
import { expect } from "vitest";
import type { GitHubPort } from "../../core/ports.ts";
import type { ChangedFile, JobId, Sha } from "../../core/types.ts";
import { AppAuth } from "../../server/github/auth.ts";
import { GitHubAdapter } from "../../server/github/calls.ts";
import { FakeGitHub } from "./fake-github.ts";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const REVIEWER = "agent-board-reviewer[bot]";

export async function createGitFakeFixture(): Promise<{
  port: GitHubPort; prNumber: number; branch: string; headSha: Sha; mainSha: Sha; expectedChangedLines: readonly ChangedFile[];
  makeBehind(conflict?: boolean): void; makeCiFail(): void; findingsCommentCount(job: JobId): number; cleanup(): Promise<void>;
}> {
  const gh = await new FakeGitHub({ repo: "o/r", owner: "o", installations: { "101": "agent-board-builder[bot]", "202": REVIEWER }, ciMs: 30 }).start();
  const branch = "factory/T1-1";
  gh.git(["update-ref", `refs/heads/${branch}`, gh.branchSha("main")!]);
  const headSha = gh.commit(branch, { "src/a.ts": "one\ntwo\nthree\n" }, "agent-board-builder[bot]");
  const auth = (installationId: string) => new AppAuth({ appId: installationId, installationId, privateKeyPem: PEM }, { api: gh.url, clock: { now: () => Date.now() } });
  const builderAuth = auth("101");
  const opened = await builderAuth.call<{ number: number }>("POST", "/repos/o/r/pulls", { title: "T1", head: branch, base: "main" }, [201]);
  await expect.poll(() => [gh.branchSha("main")!, headSha].every((s) => gh.git(["rev-parse", s]) && ciDone(gh, s)), { timeout: 5000 }).toBe(true);
  const port = new GitHubAdapter({
    owner: "o", repo: "r", requiredChecks: ["ci"], builderAuth, reviewerAuth: auth("202"), reviewerLogin: REVIEWER,
    prNumberForTicket: () => opened.number,
    reviewFindings: (job) => ({ seat: "claude", findings: [{ path: "src/a.ts", line: 2, text: `finding ${job}` }] }),
  });
  return {
    port, prNumber: opened.number, branch, headSha,
    get mainSha() { return gh.branchSha("main")! as Sha; },
    expectedChangedLines: [{ path: "src/a.ts", lines: [1, 2, 3] }],
    makeBehind(conflict = false) {
      gh.commit("main", conflict ? { "src/a.ts": "uno\n" } : { "docs/b.md": "b\n" });
      gh.forceCi(gh.branchSha("main")!, "success");
    },
    makeCiFail() {
      gh.forceCi(headSha, "failure", 101);
      gh.ciMs = 60_000; // the re-run the contract asks for stays pending while it looks
    },
    findingsCommentCount(job: JobId) {
      return gh.comments(opened.number).filter((c) => c.body.includes(`<!-- factory:review-job:${job} -->`)).length;
    },
    cleanup: () => gh.close(),
  };
}

function ciDone(gh: FakeGitHub, sha: string): boolean {
  gh.tick();
  return gh.ciDone(sha);
}
