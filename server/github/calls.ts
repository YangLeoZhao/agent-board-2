// GitHub write adapter and complete GitHubPort implementation (issue #19).
// Every HTTP request goes through AppAuth (fetch + 60s AbortSignal.timeout).
// A rejected promise is a transient failure the executor retries (server/effects.ts);
// a GitHub refusal or conflict is a resolved Answer carrying a fresh observation.

import type { GitHubPort } from "../../core/ports.ts";
import type {
  ChangedFile,
  EffectPayloads,
  EventPayloads,
  Finding,
  GitHubGrant,
  JobId,
  JobKind,
  Observation,
  Phase,
  Sha,
  TicketId,
} from "../../core/types.ts";
import { AppAuth, GitHubApiError, type TokenScope } from "./auth.ts";
import { GitHubObserver } from "./observe.ts";

export interface GitHubAdapterConfig {
  readonly owner: string;
  readonly repo: string;
  readonly defaultBranch?: string;
  readonly requiredChecks: readonly string[];
  readonly builderAuth: AppAuth;
  readonly reviewerAuth: AppAuth;
  // Bot login of the reviewer App (e.g. "agent-board-reviewer[bot]").
  // When set, mergePr skips posting a duplicate approval if one already exists at `sha`.
  readonly reviewerLogin?: string;
  // Optional callbacks for resolving a ticket's PR number and review findings from local state.
  // When omitted, updateBranch and postStatus fall back to querying GitHub for the open PR.
  readonly prNumberForTicket?: (ticket: TicketId) => number | null;
  readonly reviewFindings?: (job: JobId) => readonly Finding[] | null;
}

type MergeAnswer = Omit<EventPayloads["MergeAnswered"], "ticket">;
type BranchAnswer = Omit<EventPayloads["BranchAnswered"], "ticket">;

interface GitHubReviewSummary {
  readonly user: { readonly login: string } | null;
  readonly state: string;
  readonly commit_id: string | null;
}

interface GitHubIssueComment {
  readonly id: number;
  readonly body?: string | null;
}

interface GitHubPullSummary {
  readonly number: number;
  readonly head: { readonly sha: string; readonly ref: string };
}

interface GitHubCommitDetail {
  readonly parents?: readonly { readonly sha?: string }[];
  readonly committer?: { readonly login?: string | null } | null;
  readonly commit?: { readonly verification?: { readonly verified?: boolean } | null } | null;
}

interface GitHubCheckRunDetail {
  readonly status?: string | null;
  readonly conclusion?: string | null;
  readonly check_suite?: { readonly id?: number } | null;
}

const PASS_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

interface GitHubWorkflowRunsPage {
  readonly workflow_runs?: readonly {
    readonly id: number;
    readonly check_suite_id?: number;
  }[];
}

const C_ESCAPES: Readonly<Record<string, number>> = {
  a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, "\"": 34, "\\": 92,
};

function unquoteGitPath(raw: string): string | null {
  if (raw.length < 2 || !raw.startsWith("\"") || !raw.endsWith("\"")) return null;
  const bytes: number[] = [];
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = raw[++i];
    if (next === undefined) return null;
    if (next >= "0" && next <= "7") {
      const oct = raw.slice(i, i + 3);
      if (!/^[0-7]{3}$/.test(oct)) return null;
      bytes.push(parseInt(oct, 8));
      i += 2;
    } else if (C_ESCAPES[next] !== undefined) {
      bytes.push(C_ESCAPES[next]!);
    } else {
      return null;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function parseDiffPath(raw: string, prefix: "a/" | "b/" | "" = ""): string | null {
  const trimmed = raw.endsWith("\t") ? raw.slice(0, -1) : raw;
  const path = trimmed.startsWith("\"") ? unquoteGitPath(trimmed) : trimmed;
  if (path === null || !path.startsWith(prefix)) return null;
  return path.slice(prefix.length);
}

// Parses a unified diff (from GitHub's compare endpoint with Accept: v3.diff)
// into ChangedFile[] matching runner/job.ts changedLines semantics.
export function parseDiffChangedLines(diff: string): ChangedFile[] {
  const lines = new Map<string, Set<number>>();
  const touch = (path: string): Set<number> => {
    let s = lines.get(path);
    if (s === undefined) {
      s = new Set();
      lines.set(path, s);
    }
    return s;
  };
  let file: Set<number> | null = null;
  let inHunk = false;
  let n = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = null;
      inHunk = false;
      const rest = line.slice(11);
      const mid = (rest.length - 1) / 2;
      if (Number.isInteger(mid) && rest[mid] === " ") {
        const a = parseDiffPath(rest.slice(0, mid), "a/");
        const b = parseDiffPath(rest.slice(mid + 1), "b/");
        if (a !== null && a === b) touch(a);
      }
    } else if (!inHunk && line.startsWith("rename from ")) {
      const path = parseDiffPath(line.slice(12));
      if (path !== null) touch(path);
    } else if (!inHunk && line.startsWith("rename to ")) {
      const path = parseDiffPath(line.slice(10));
      if (path !== null) touch(path);
    } else if (!inHunk && line.startsWith("+++ ")) {
      const path = parseDiffPath(line.slice(4), "b/");
      file = path === null ? null : touch(path);
    } else if (line.startsWith("@@ ")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      inHunk = m !== null;
      n = m === null ? 0 : Number(m[1]);
    } else if (inHunk && line.startsWith("+")) {
      file?.add(n++);
    } else if (inHunk && line.startsWith(" ")) {
      n++;
    }
  }
  return [...lines.entries()].map(([path, set]) => ({
    path,
    lines: [...set].sort((a, b) => a - b),
  }));
}

function nextLink(headers: Headers): string | null {
  const link = headers.get("link");
  if (!link) return null;
  for (const part of link.split(",")) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (m?.[1]) return m[1];
  }
  return null;
}

export function reviewJobMarker(job: JobId): string {
  return `<!-- factory:review-job:${job} -->`;
}

function formatFindingsComment(job: JobId, findings: readonly Finding[] | null): string {
  const header = `${reviewJobMarker(job)}\n**Factory review (job #${job})**`;
  if (!findings || findings.length === 0) {
    return `${header}\n\nChanges requested.`;
  }
  const bullets = findings.map((f) => {
    const loc = f.line === null ? `\`${f.path}\`` : `\`${f.path}:${f.line}\``;
    return `- ${loc}: ${f.text}`;
  });
  return `${header}\n\n${bullets.join("\n")}`;
}

function commitStatusState(phase: Phase): "pending" | "success" | "failure" | "error" {
  switch (phase) {
    case "merged":
      return "success";
    case "parked":
      return "failure";
    default:
      return "pending";
  }
}

export function tokenScopeForJob(repo: string, kind: JobKind): TokenScope {
  if (kind === "build") {
    return {
      repositories: [repo],
      permissions: { contents: "write", pull_requests: "write", actions: "read" },
    };
  }
  return {
    repositories: [repo],
    permissions: { contents: "read", pull_requests: "read" },
  };
}

export class GitHubAdapter implements GitHubPort {
  private readonly observer: GitHubObserver;
  private readonly builderAuth: AppAuth;
  private readonly reviewerAuth: AppAuth;
  private readonly owner: string;
  private readonly repo: string;
  private readonly reviewerLogin: string | undefined;
  private readonly prNumberForTicket: ((ticket: TicketId) => number | null) | undefined;
  private readonly reviewFindings: ((job: JobId) => readonly Finding[] | null) | undefined;

  constructor(config: GitHubAdapterConfig) {
    this.builderAuth = config.builderAuth;
    this.reviewerAuth = config.reviewerAuth;
    this.owner = config.owner;
    this.repo = config.repo;
    this.reviewerLogin = config.reviewerLogin?.toLowerCase();
    this.prNumberForTicket = config.prNumberForTicket;
    this.reviewFindings = config.reviewFindings;
    this.observer = new GitHubObserver(config.reviewerAuth, {
      owner: config.owner,
      repo: config.repo,
      ...(config.defaultBranch !== undefined ? { defaultBranch: config.defaultBranch } : {}),
      requiredChecks: config.requiredChecks,
      rerunAuth: config.reviewerAuth,
    });
  }

  private repoPath(suffix: string): string {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${suffix}`;
  }

  private async paginate<T>(auth: AppAuth, path: string): Promise<T[]> {
    const items: T[] = [];
    let url: string | null = path;
    while (url !== null) {
      const res = await auth.request<unknown>("GET", url);
      if (res.status !== 200) throw new GitHubApiError("GET", url, res.status);
      if (Array.isArray(res.body)) items.push(...(res.body as T[]));
      url = nextLink(res.headers);
    }
    return items;
  }

  observePr(pr_number: number): Promise<Observation> {
    return this.observer.observePr(pr_number);
  }

  observeMain(): Promise<EventPayloads["MainObserved"]> {
    return this.observer.observeMain();
  }

  // Five steps:
  // 1. Read PR; if already merged at `sha`, answer `merged` immediately (no second merge call).
  // 2. As reviewer App, approve at `sha` if our approval at that commit does not already exist.
  // 3. Call merge naming `sha` and `method` as reviewer App.
  // 4. Classify: 200 -> merged; 405/409/422 -> refused; 403/404 -> error; 5xx/429/network -> reject.
  // 5. Attach a fresh observation to every non-merged answer.
  async mergePr(effect: EffectPayloads["MergePr"]): Promise<MergeAnswer> {
    const pre = await this.observePr(effect.pr);
    if (pre.merged && pre.head_sha === effect.sha && pre.merge_sha !== null) {
      return { outcome: "merged", merge_sha: pre.merge_sha, observation: null };
    }
    if (pre.state !== "open" || pre.head_sha !== effect.sha) {
      return { outcome: "refused", merge_sha: null, observation: pre };
    }

    await this.ensureApproval(effect.pr, effect.sha);

    const mergePath = this.repoPath(`/pulls/${effect.pr}/merge`);
    const res = await this.reviewerAuth.request<{ sha?: unknown; merged?: unknown }>("PUT", mergePath, {
      sha: effect.sha,
      merge_method: effect.method,
    });

    if (res.status === 200) {
      const mergeSha = typeof res.body?.sha === "string" && res.body.sha !== "" ? res.body.sha : null;
      if (mergeSha === null) throw new GitHubApiError("PUT", mergePath, 200, "missing merge sha");
      return { outcome: "merged", merge_sha: mergeSha, observation: null };
    }
    if (res.status === 405 || res.status === 409 || res.status === 422) {
      const fresh = await this.observePr(effect.pr);
      return { outcome: "refused", merge_sha: null, observation: fresh };
    }
    if (res.status === 403 || res.status === 404) {
      const fresh = await this.observePr(effect.pr);
      return { outcome: "error", merge_sha: null, observation: fresh };
    }
    throw new GitHubApiError("PUT", mergePath, res.status);
  }

  private async ensureApproval(pr: number, sha: Sha): Promise<void> {
    if (this.reviewerLogin !== undefined) {
      const reviews = await this.paginate<GitHubReviewSummary>(
        this.reviewerAuth,
        this.repoPath(`/pulls/${pr}/reviews?per_page=100`),
      );
      let approved = false;
      for (const r of reviews) {
        if (r.user?.login?.toLowerCase() !== this.reviewerLogin) continue;
        if (r.state === "APPROVED" && r.commit_id === sha) approved = true;
        else if (r.state === "DISMISSED" || r.state === "CHANGES_REQUESTED") approved = false;
      }
      if (approved) return;
    }
    const reviewPath = this.repoPath(`/pulls/${pr}/reviews`);
    const res = await this.reviewerAuth.request("POST", reviewPath, {
      commit_id: sha,
      event: "APPROVE",
    });
    if (res.status === 200 || res.status === 201 || res.status === 422) return;
    throw new GitHubApiError("POST", reviewPath, res.status);
  }

  // Merges main into the PR branch as the builder App, then observes the PR.
  // Pre-reads the PR so we never merge main onto a head that moved since the effect was queued,
  // while still answering `updated` on a lost-response retry whose merge commit is already at HEAD.
  // 201 -> updated (new merge commit); 204 -> updated ("nothing to merge", safe on retry);
  // 409 -> conflict; 404/422 -> error; 5xx/429/network -> reject for retry.
  async updateBranch(effect: EffectPayloads["UpdateBranch"]): Promise<BranchAnswer> {
    const prNum = await this.resolvePrNumber(effect.ticket, effect.branch, effect.head_sha);
    const before = await this.observePr(prNum);
    if (before.state !== "open" || before.merged) {
      return { outcome: "error", sha: null, observation: before };
    }
    if (before.head_sha !== effect.head_sha) {
      // Distinguish a lost-response retry (HEAD is already the merge of effect.head_sha and effect.main_sha)
      // from an outside push that replaced the pinned head.
      const commit = await this.reviewerAuth.call<GitHubCommitDetail>(
        "GET",
        this.repoPath(`/commits/${encodeURIComponent(before.head_sha)}`),
      );
      const parents = (commit.parents ?? []).map((p) => p.sha).filter((s): s is string => typeof s === "string");
      const githubCreated =
        commit.commit?.verification?.verified === true &&
        commit.committer?.login === "web-flow";
      if (
        before.diff_fp !== null &&
        githubCreated &&
        parents.length === 2 &&
        parents.includes(effect.head_sha) &&
        parents.includes(effect.main_sha)
      ) {
        return { outcome: "updated", sha: before.head_sha, observation: before };
      }
      return { outcome: "error", sha: null, observation: before };
    }

    const mergePath = this.repoPath("/merges");
    const res = await this.builderAuth.request<{ sha?: unknown }>("POST", mergePath, {
      base: effect.branch,
      head: effect.main_sha,
    });

    if (res.status !== 201 && res.status !== 204 && res.status !== 409 && res.status !== 404 && res.status !== 422) {
      throw new GitHubApiError("POST", mergePath, res.status);
    }

    const observation = await this.observePr(prNum);

    if (res.status === 201) {
      const sha = typeof res.body?.sha === "string" && res.body.sha !== "" ? res.body.sha : observation.head_sha;
      return { outcome: "updated", sha, observation };
    }
    if (res.status === 204) {
      return { outcome: "updated", sha: observation.head_sha, observation };
    }
    if (res.status === 409) {
      return { outcome: "conflict", sha: null, observation };
    }
    return { outcome: "error", sha: null, observation };
  }

  private async resolvePrNumber(ticket: TicketId, branch: string | null, sha: Sha): Promise<number> {
    const fromCb = this.prNumberForTicket?.(ticket);
    if (fromCb !== null && fromCb !== undefined) return fromCb;
    const query = branch !== null
      ? `state=all&head=${encodeURIComponent(`${this.owner}:${branch}`)}&per_page=10`
      : `state=open&per_page=100`;
    const pulls = await this.reviewerAuth.call<GitHubPullSummary[]>("GET", this.repoPath(`/pulls?${query}`));
    const match = branch !== null ? pulls[0] : pulls.find((p) => p.head.sha === sha);
    if (match === undefined) {
      throw new GitHubApiError("GET", this.repoPath(`/pulls?${query}`), 404, `no PR found for T${ticket}`);
    }
    return match.number;
  }

  // Reruns failed required checks on `sha` using the reviewer App (Actions write permission).
  async rerunCi(effect: EffectPayloads["RerunCi"]): Promise<void> {
    const suiteIds = new Set<number>();
    for (const runId of effect.runs) {
      const path = this.repoPath(`/check-runs/${runId}`);
      const res = await this.reviewerAuth.request<GitHubCheckRunDetail>("GET", path);
      // Commit statuses share `ci.runs` with check runs; GitHub returns 404 for status IDs.
      if (res.status === 404) continue;
      if (res.status !== 200) throw new GitHubApiError("GET", path, res.status);
      const detail = res.body;
      if (
        detail?.status === "completed" &&
        detail.conclusion !== null &&
        detail.conclusion !== undefined &&
        !PASS_CONCLUSIONS.has(detail.conclusion) &&
        typeof detail.check_suite?.id === "number"
      ) {
        suiteIds.add(detail.check_suite.id);
      }
    }
    if (suiteIds.size === 0) return;

    const wfPage = await this.reviewerAuth.call<GitHubWorkflowRunsPage>(
      "GET",
      this.repoPath(`/actions/runs?head_sha=${encodeURIComponent(effect.sha)}&per_page=100`),
    );
    const wfBySuite = new Map<number, number>();
    for (const wf of wfPage.workflow_runs ?? []) {
      if (typeof wf.check_suite_id === "number") wfBySuite.set(wf.check_suite_id, wf.id);
    }

    for (const suiteId of suiteIds) {
      const wfId = wfBySuite.get(suiteId);
      if (wfId !== undefined) {
        await this.reviewerAuth.call("POST", this.repoPath(`/actions/runs/${wfId}/rerun-failed-jobs`), undefined, [201, 202, 204]);
      } else {
        await this.reviewerAuth.call("POST", this.repoPath(`/check-suites/${suiteId}/rerequest`), undefined, [201, 202, 204]);
      }
    }
  }

  // Sets the `factory` commit status on `sha` and, when `review_job !== null`, posts
  // one ordinary issue comment (never a review thread) idempotently keyed by review_job.
  async postStatus(effect: EffectPayloads["PostStatus"]): Promise<void> {
    await this.reviewerAuth.call(
      "POST",
      this.repoPath(`/statuses/${encodeURIComponent(effect.sha)}`),
      {
        state: commitStatusState(effect.phase),
        context: "factory",
        description: `Factory: ${effect.phase}`,
      },
      [201],
    );

    if (effect.review_job === null) return;

    const prNum = await this.resolvePrNumber(effect.ticket, null, effect.sha);
    const marker = reviewJobMarker(effect.review_job);
    const existing = await this.paginate<GitHubIssueComment>(
      this.reviewerAuth,
      this.repoPath(`/issues/${prNum}/comments?per_page=100`),
    );
    if (existing.some((c) => typeof c.body === "string" && c.body.includes(marker))) {
      return;
    }

    const findings = this.reviewFindings?.(effect.review_job) ?? null;
    await this.reviewerAuth.call(
      "POST",
      this.repoPath(`/issues/${prNum}/comments`),
      { body: formatFindingsComment(effect.review_job, findings) },
      [201],
    );
  }

  // Files `head` changes against its merge base with `base` (three-dot compare),
  // with the new-side lines each file adds.
  async changedLines(base: Sha, head: Sha): Promise<ChangedFile[]> {
    const path = this.repoPath(`/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);
    const diff = await this.reviewerAuth.call<string>("GET", path, undefined, [200], {
      accept: "application/vnd.github.v3.diff",
    });
    return parseDiffChangedLines(typeof diff === "string" ? diff : "");
  }

  // Least-privilege installation token scoped to this single repository.
  mintToken(kind: JobKind): Promise<GitHubGrant> {
    return this.builderAuth.mint(tokenScopeForJob(this.repo, kind));
  }
}
