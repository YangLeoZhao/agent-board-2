// GitHub write adapter + token minting + diff parser implementing GitHubPort
// (issue #19 / build 12).
//
// Two GitHub Apps (design §3.14):
//   - builderApp: updateBranch (merge main into PR branch) and mintToken (for runner jobs).
//   - reviewerApp: observePr, observeMain, mergePr (approve + merge), rerunCi, postStatus, changedLines.
//
// Every HTTP request goes through AppAuth with AbortSignal.timeout(60_000).

import { parseDiffChangedLines } from "../../core/diff.ts";
import type { GitHubPort } from "../../core/ports.ts";
import { OUTSIDE } from "../../core/ticket.ts";
import type {
  ChangedFile,
  EffectPayloads,
  EventPayloads,
  GitHubGrant,
  JobId,
  JobKind,
  Observation,
  Phase,
  Sha,
  TicketId,
} from "../../core/types.ts";
import type { PostedReview } from "../store.ts";
import { AppAuth, GitHubApiError, type GitHubResponse, type TokenScope } from "./auth.ts";
import { isUnclosed, PASS_CONCLUSIONS } from "./ci.ts";
import { GitHubObserver, rerunFailedJobs } from "./observe.ts";

export { parseDiffChangedLines };

export interface GitHubAdapterConfig {
  readonly owner: string;
  readonly repo: string;
  readonly defaultBranch?: string;
  readonly requiredChecks: readonly string[];
  readonly builderAuth: AppAuth;
  readonly reviewerAuth: AppAuth;
  // Login of the reviewer App bot (e.g. "agent-board-reviewer[bot]"), required for
  // idempotent approval detection and author-verified findings comment deduplication.
  readonly reviewerLogin: string;
  // Resolves the ticket's PR number from the server's store (required for updateBranch and postStatus).
  readonly prNumberForTicket: (ticket: TicketId) => number | null;
  // Resolves a review job's stored findings and seat (required for postStatus findings comments).
  readonly reviewFindings: (job: JobId) => PostedReview | null;
}

type MergeAnswer = Omit<EventPayloads["MergeAnswered"], "ticket">;
type BranchAnswer = Omit<EventPayloads["BranchAnswered"], "ticket">;

interface GitHubReviewRow {
  readonly user?: { readonly login?: string | null } | null;
  readonly state: string;
  readonly commit_id: string | null;
}

interface GitHubIssueComment {
  readonly id: number;
  readonly user?: { readonly login?: string | null } | null;
  readonly body?: string | null;
}

interface GitHubCommitDetail {
  readonly parents?: readonly { readonly sha?: string }[];
  readonly committer?: { readonly login?: string | null } | null;
  readonly commit?: { readonly verification?: { readonly verified?: boolean } | null } | null;
}

interface GitHubCheckRunDetail {
  readonly id?: number;
  readonly name?: string | null;
  readonly head_sha?: string | null;
  readonly status?: string | null;
  readonly conclusion?: string | null;
  readonly completed_at?: string | null;
  readonly check_suite?: { readonly id?: number } | null;
  readonly app?: { readonly slug?: string | null } | null;
}

// A check run's (check suite, name) key: its re-runs share it.
function checkRunKey(cr: GitHubCheckRunDetail): string {
  return typeof cr.check_suite?.id === "number" ? `${cr.check_suite.id}:${cr.name}` : `:${cr.name}`;
}

interface GitHubWorkflowRunRow {
  readonly id: number;
  readonly check_suite_id?: number;
  readonly status?: string | null;
}

function isRateLimit403(res: GitHubResponse<unknown>): boolean {
  return (
    res.status === 403 &&
    (res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0")
  );
}

export function reviewJobMarker(job: JobId): string {
  return `<!-- factory:review-job:${job} -->`;
}

// A fenced block that nothing inside can close: its fence is longer than any run of backticks in it.
function fenced(body: string): string {
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((r) => r.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${body}\n${fence}`;
}

// The factory's own reviewer writes Markdown, and its findings are posted as they are. An outside seat's are posted
// as that seat's, each with its location in a fenced block, where nothing in them renders: no mention, no comment, no link.
function formatFindingsComment(job: JobId, review: PostedReview | null): string {
  const outside = review !== null && OUTSIDE.includes(review.seat);
  const title = outside ? `Review by the outside seat ${review.seat} (job #${job})` : `Factory review (job #${job})`;
  const header = `${reviewJobMarker(job)}\n**${title}**`;
  const findings = review?.findings ?? [];
  if (findings.length === 0) {
    return `${header}\n\nChanges requested.`;
  }
  if (outside) {
    return fitted(header, findings.map((f) => fenced(`${f.line === null ? f.path : `${f.path}:${f.line}`}\n${f.text}`)), "\n\n");
  }
  const bullets = findings.map((f) => {
    const loc = f.line === null ? `\`${f.path}\`` : `\`${f.path}:${f.line}\``;
    return `- ${loc}: ${f.text}`;
  });
  return fitted(header, bullets, "\n");
}

export const COMMENT_MAX = 60_000; // GitHub refuses a comment over 65,536 characters

// Whole parts only: a cut one could leave a fence open.
function fitted(header: string, parts: readonly string[], gap: string): string {
  let body = `${header}\n\n`;
  let shown = 0;
  for (const p of parts) {
    if (body.length + p.length + gap.length > COMMENT_MAX) break;
    body += (shown++ === 0 ? "" : gap) + p;
  }
  const left = parts.length - shown;
  return left === 0 ? body : `${body}${shown === 0 ? "" : "\n\n"}${left} of ${parts.length} findings are not shown: this comment would be too long.`;
}

function commitStatusState(phase: Phase): "pending" | "success" | "failure" | "error" {
  switch (phase) {
    case "merged":
      return "success";
    case "hold":
    case "parked":
      return "failure";
    default:
      return "pending";
  }
}

// Least-privilege installation token scopes for runner jobs, scoped to one repository.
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

// A head that is GitHub's own merge of the update's head and main: the update was made and its answer
// lost. It is `updated` even when the reading has no fingerprint, as after a compare lag longer than
// EMPTY_SETTLE_MS (#201): step takes an unfingerprinted diff as a plain reading (OtherPush), never as
// the same diff, so a lag costs a review but spends no environment retry on an update that worked.
export function updateMade(
  effect: { readonly head_sha: Sha; readonly main_sha: Sha },
  _reading: Observation,
  head: { readonly githubCreated: boolean; readonly parents: readonly Sha[] },
): boolean {
  return head.githubCreated && head.parents.length === 2 && head.parents.includes(effect.head_sha) && head.parents.includes(effect.main_sha);
}

export class GitHubAdapter implements GitHubPort {
  private readonly observer: GitHubObserver;
  private readonly builderAuth: AppAuth;
  private readonly reviewerAuth: AppAuth;
  private readonly owner: string;
  private readonly repo: string;
  private readonly reviewerLogin: string;
  private readonly prNumberForTicket: (ticket: TicketId) => number | null;
  private readonly reviewFindings: (job: JobId) => PostedReview | null;

  constructor(config: GitHubAdapterConfig) {
    this.builderAuth = config.builderAuth;
    this.reviewerAuth = config.reviewerAuth;
    this.owner = config.owner;
    this.repo = config.repo;
    this.reviewerLogin = config.reviewerLogin.toLowerCase();
    this.prNumberForTicket = config.prNumberForTicket;
    this.reviewFindings = config.reviewFindings;
    this.observer = new GitHubObserver(config.reviewerAuth, {
      owner: config.owner,
      repo: config.repo,
      ...(config.defaultBranch !== undefined ? { defaultBranch: config.defaultBranch } : {}),
      requiredChecks: config.requiredChecks,
    });
  }

  private repoPath(suffix: string): string {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${suffix}`;
  }

  private requirePrNumber(ticket: TicketId, context: string): number {
    const pr = this.prNumberForTicket(ticket);
    if (pr === null) throw new Error(`${context}: no PR number recorded for T${ticket}`);
    return pr;
  }

  // For an import (server/import.ts RecoveryReads): every factory/T… branch, and every open pull request from one.
  async factoryRefs(): Promise<{ branch: string; pr: number | null }[]> {
    const refs = await this.reviewerAuth.paginate<{ ref: string }>(this.repoPath("/git/matching-refs/heads/factory/T?per_page=100"));
    const pulls = await this.reviewerAuth.paginate<{ number: number; head: { ref: string } }>(this.repoPath("/pulls?state=open&per_page=100"));
    return [
      ...refs.map((r) => ({ branch: r.ref.replace(/^refs\/heads\//, ""), pr: null })),
      ...pulls.filter((p) => p.head.ref.startsWith("factory/T")).map((p) => ({ branch: p.head.ref, pr: p.number })),
    ];
  }

  observePr(prNumber: number): Promise<Observation> {
    return this.observer.observePr(prNumber);
  }

  observeMain(): Promise<EventPayloads["MainObserved"]> {
    return this.observer.observeMain();
  }

  // Five-step merge flow:
  //   1. Read PR first; if already merged at `sha`, answer `merged` (no second merge call on retry).
  //   2. Approve at exact `sha` as reviewer App (skipping if reviewer App already approved `sha`).
  //   3. PUT /pulls/{pr}/merge naming exact `sha` and `method`.
  //   4. Classify: 200 -> merged; 405/409/422 -> refused; rate-limit 403/429/5xx -> reject for retry;
  //      other 403/404 -> error.
  //   5. Attach a fresh Observation to every non-merged answer.
  async mergePr(effect: EffectPayloads["MergePr"], beforeWrite?: () => void): Promise<MergeAnswer> {
    const before = await this.observePr(effect.pr);
    if (before.merged && before.head_sha === effect.sha && before.merge_sha !== null) {
      return { outcome: "merged", merge_sha: before.merge_sha, observation: null };
    }
    if (before.state !== "open" || before.merged || before.head_sha !== effect.sha) {
      return { outcome: "refused", merge_sha: null, observation: before };
    }

    const approved = await this.ensureApproval(effect.pr, effect.sha, beforeWrite);
    if (approved === "refused") {
      const observation = await this.observePr(effect.pr);
      return { outcome: "refused", merge_sha: null, observation };
    }

    const mergePath = this.repoPath(`/pulls/${effect.pr}/merge`);
    const res = await this.reviewerAuth.request<{ sha?: unknown; merged?: unknown }>("PUT", mergePath, {
      sha: effect.sha,
      merge_method: effect.method,
    }, { beforeSend: beforeWrite });

    if (res.status === 200) {
      const mergeSha = typeof res.body?.sha === "string" && res.body.sha !== "" ? res.body.sha : null;
      if (mergeSha === null) {
        const after = await this.observePr(effect.pr);
        if (after.merged && after.merge_sha !== null) {
          return { outcome: "merged", merge_sha: after.merge_sha, observation: null };
        }
        throw new GitHubApiError("PUT", mergePath, 200, "missing merge sha");
      }
      return { outcome: "merged", merge_sha: mergeSha, observation: null };
    }

    if (isRateLimit403(res)) {
      throw new GitHubApiError("PUT", mergePath, res.status, "rate limited");
    }
    if (res.status === 405 || res.status === 409 || res.status === 422) {
      const observation = await this.observePr(effect.pr);
      return { outcome: "refused", merge_sha: null, observation };
    }
    if (res.status === 403 || res.status === 404) {
      const observation = await this.observePr(effect.pr);
      return { outcome: "error", merge_sha: null, observation };
    }
    // 429, 5xx, or unexpected status: reject so executor retries.
    throw new GitHubApiError("PUT", mergePath, res.status);
  }

  private async ensureApproval(prNumber: number, sha: Sha, beforeWrite?: () => void): Promise<"ok" | "refused"> {
    const reviews = await this.reviewerAuth.paginate<GitHubReviewRow>(
      this.repoPath(`/pulls/${prNumber}/reviews?per_page=100`),
    );
    const alreadyApproved = reviews.some(
      (r) =>
        r.state === "APPROVED" &&
        r.commit_id === sha &&
        r.user?.login?.toLowerCase() === this.reviewerLogin,
    );
    if (alreadyApproved) return "ok";
    const reviewPath = this.repoPath(`/pulls/${prNumber}/reviews`);
    const res = await this.reviewerAuth.request("POST", reviewPath, {
      commit_id: sha,
      event: "APPROVE",
    }, { beforeSend: beforeWrite });
    if (res.status === 200 || res.status === 201) return "ok";
    if (res.status === 422) return "refused";
    throw new GitHubApiError("POST", reviewPath, res.status);
  }

  // Merges main into the PR branch as the builder App, then observes the PR.
  // Pre-reads the PR so we never merge main onto a head that moved since the effect was queued,
  // while still answering `updated` on a lost-response retry whose merge commit is already at HEAD.
  // 201 -> updated (new merge commit); 204 -> updated ("nothing to merge", safe on retry);
  // 409 -> conflict; 404/422 -> error; rate-limit 403/429/5xx/network -> reject for retry.
  async updateBranch(effect: EffectPayloads["UpdateBranch"], beforeWrite?: () => void): Promise<BranchAnswer> {
    const prNum = this.requirePrNumber(effect.ticket, "updateBranch");
    const before = await this.observePr(prNum);
    if (before.state !== "open" || before.merged) {
      return { outcome: "error", sha: null, observation: before };
    }
    if (before.head_sha !== effect.head_sha) {
      // Distinguish a lost-response retry (HEAD is already the GitHub web-flow merge of
      // effect.head_sha and effect.main_sha) from an outside push.
      const commit = await this.reviewerAuth.call<GitHubCommitDetail>(
        "GET",
        this.repoPath(`/commits/${encodeURIComponent(before.head_sha)}`),
      );
      const parents = (commit.parents ?? []).map((p) => p.sha).filter((s): s is string => typeof s === "string");
      const githubCreated =
        commit.commit?.verification?.verified === true &&
        commit.committer?.login === "web-flow";
      if (updateMade(effect, before, { githubCreated, parents })) {
        return { outcome: "updated", sha: before.head_sha, observation: before };
      }
      return { outcome: "error", sha: null, observation: before };
    }

    const mergePath = this.repoPath("/merges");
    const res = await this.builderAuth.request<{ sha?: unknown }>("POST", mergePath, {
      base: effect.branch,
      head: effect.main_sha,
    }, { beforeSend: beforeWrite });

    if (isRateLimit403(res)) {
      throw new GitHubApiError("POST", mergePath, res.status, "rate limited");
    }
    if (res.status !== 201 && res.status !== 204 && res.status !== 409 && res.status !== 404 && res.status !== 422) {
      throw new GitHubApiError("POST", mergePath, res.status);
    }

    const observation = await this.observePr(prNum);

    if (res.status === 201) {
      const sha = typeof res.body?.sha === "string" && res.body.sha !== "" ? res.body.sha : observation.head_sha;
      if (sha !== observation.head_sha && observation.head_sha === effect.head_sha) {
        throw new GitHubApiError("GET", this.repoPath(`/pulls/${prNum}`), 200, "lagging PR head after branch update");
      }
      return { outcome: "updated", sha, observation };
    }
    if (res.status === 204) {
      // Nothing to merge, yet the reading is still the old head behind main: the reading is old (T400).
      if (observation.head_sha === effect.head_sha && observation.behind_by > 0) {
        throw new GitHubApiError("GET", this.repoPath(`/pulls/${prNum}`), 200, "lagging PR head after branch update");
      }
      return { outcome: "updated", sha: observation.head_sha, observation };
    }
    if (res.status === 409) {
      return { outcome: "conflict", sha: null, observation };
    }
    return { outcome: "error", sha: null, observation };
  }

  // Reruns failed required GitHub Actions workflow jobs on `sha` using the reviewer App
  // (Actions write permission). Skips commit status IDs (404 on /check-runs), check runs
  // belonging to another commit and passing conclusions; runs already queued or
  // in progress on `effect.sha` (either the newer check run of the same name from
  // a rerun, or a non-completed workflow run for its suite) count as rerun (#138, #170).
  async rerunCi(effect: EffectPayloads["RerunCi"]): Promise<void> {
    if (effect.runs.length === 0) return;
    const failedRuns: { name: string | null; suiteId: number }[] = [];
    // Ended, but GitHub never closed them (ci.ts isUnclosed): `rerun-failed-jobs` would skip them, so each job is
    // re-run by its id, which is its check run's (#383).
    const unclosed: GitHubCheckRunDetail[] = [];
    const now = this.reviewerAuth.clock.now();
    let running = 0;
    let statusIds: Set<number> | null = null;
    for (const runId of new Set(effect.runs)) {
      const path = this.repoPath(`/check-runs/${runId}`);
      const res = await this.reviewerAuth.request<GitHubCheckRunDetail>("GET", path);
      if (res.status === 404) {
        // Commit statuses share `ci.runs` with check runs; only skip a 404 when
        // the ID is actually a commit status on `effect.sha`.
        if (statusIds === null) {
          const stPath = this.repoPath(`/commits/${encodeURIComponent(effect.sha)}/status`);
          const stBody = await this.reviewerAuth.call<{ statuses?: readonly { id?: unknown }[] }>("GET", stPath);
          statusIds = new Set(
            (stBody?.statuses ?? []).map((s) => s.id).filter((id): id is number => typeof id === "number"),
          );
        }
        if (statusIds.has(runId)) continue;
        throw new GitHubApiError("GET", path, 404);
      }
      if (res.status !== 200) throw new GitHubApiError("GET", path, res.status);
      const detail = res.body;
      if (detail?.head_sha !== effect.sha) continue;
      if (typeof detail.id === "number" && typeof detail.name === "string" && isUnclosed(detail, now)) {
        unclosed.push(detail);
        continue;
      }
      if (detail.status === "queued" || detail.status === "in_progress") {
        running++;
        continue;
      }
      if (
        detail.status === "completed" &&
        detail.conclusion !== null &&
        detail.conclusion !== undefined &&
        !PASS_CONCLUSIONS.has(detail.conclusion) &&
        typeof detail.check_suite?.id === "number"
      ) {
        const name = typeof detail.name === "string" && detail.name.length > 0 ? detail.name : null;
        failedRuns.push({ name, suiteId: detail.check_suite.id });
      }
    }
    if (failedRuns.length === 0 && unclosed.length === 0) {
      if (running > 0) return;
      throw new Error(`rerunCi: no qualifying failed check run for ${effect.sha}`);
    }

    // Probe 09 showed GitHub creates a NEW check-run id in the SAME check_suite on rerun
    // while the old named id stays completed/failure. Check the latest check run per
    // (check_suite_id, name) on `effect.sha` so a same-name check in another workflow
    // cannot suppress retrying the failed suite.
    const latestByKey = new Map<string, GitHubCheckRunDetail>();
    if (unclosed.length > 0 || failedRuns.some((r) => r.name !== null)) {
      const shaCheckRuns = await this.reviewerAuth.paginate<GitHubCheckRunDetail>(
        this.repoPath(`/commits/${encodeURIComponent(effect.sha)}/check-runs?per_page=100`),
        (b) => ((b as { check_runs?: readonly GitHubCheckRunDetail[] })?.check_runs ?? []),
      );
      for (const cr of shaCheckRuns) {
        if (typeof cr.name !== "string" || typeof cr.id !== "number") continue;
        const suiteKey = checkRunKey(cr);
        const prev = latestByKey.get(suiteKey);
        if (prev === undefined || cr.id > (prev.id ?? -1)) latestByKey.set(suiteKey, cr);
      }
    }

    // A newer run of the same check is the re-run already: it is re-run only if it is unclosed too. The latest run,
    // read after the detail, may be the same run, closed since: then it is not re-run.
    for (const d of unclosed) {
      const latest = latestByKey.get(checkRunKey(d)) ?? d;
      if (isUnclosed(latest, now)) {
        await this.reviewerAuth.call("POST", this.repoPath(`/actions/jobs/${latest.id}/rerun`), undefined, [201]);
      }
      running++;
    }
    if (failedRuns.length === 0) return;

    const suiteIds = new Set<number>();
    for (const r of failedRuns) {
      const latest =
        r.name !== null
          ? (latestByKey.get(`${r.suiteId}:${r.name}`) ?? latestByKey.get(`:${r.name}`))
          : undefined;
      if (latest !== undefined && (latest.status === "queued" || latest.status === "in_progress")) {
        running++;
        continue;
      }
      suiteIds.add(r.suiteId);
    }
    if (suiteIds.size === 0) {
      if (running > 0) return;
      throw new Error(`rerunCi: no qualifying failed check run for ${effect.sha}`);
    }

    const workflowRuns = await this.reviewerAuth.paginate<GitHubWorkflowRunRow>(
      this.repoPath(`/actions/runs?head_sha=${encodeURIComponent(effect.sha)}&per_page=100`),
      (b) => ((b as { workflow_runs?: readonly GitHubWorkflowRunRow[] })?.workflow_runs ?? []),
    );
    const wfBySuite = new Map<number, GitHubWorkflowRunRow>();
    for (const wf of workflowRuns) {
      if (typeof wf.check_suite_id !== "number") continue;
      const prev = wfBySuite.get(wf.check_suite_id);
      if (prev === undefined || wf.id > prev.id) wfBySuite.set(wf.check_suite_id, wf);
    }

    let reran = 0;
    for (const suiteId of suiteIds) {
      const wf = wfBySuite.get(suiteId);
      if (wf === undefined) continue;
      // Probe 09 showed rerun keeps the same workflow run id & check_suite_id with
      // status != "completed", and POSTing while running returns 403.
      if (wf.status !== undefined && wf.status !== null && wf.status !== "completed") {
        running++;
        continue;
      }
      await rerunFailedJobs(this.reviewerAuth, this.repoPath(`/actions/runs/${wf.id}`));
      reran++;
    }
    if (reran === 0 && running === 0) {
      throw new Error(`rerunCi: no matching workflow run found for ${effect.sha}`);
    }
  }

  // Sets the `factory` commit status on `sha`, and if `review_job` is present, posts
  // one ordinary issue comment (never a review thread) idempotently keyed by `review_job`
  // and authored by the reviewer App.
  async postStatus(effect: EffectPayloads["PostStatus"]): Promise<void> {
    await this.reviewerAuth.call(
      "POST",
      this.repoPath(`/statuses/${encodeURIComponent(effect.sha)}`),
      {
        state: commitStatusState(effect.phase),
        context: "factory",
        description: `T${effect.ticket}: ${effect.phase}`,
      },
      [201],
    );

    if (effect.review_job === null) return;

    const prNum = this.requirePrNumber(effect.ticket, "postStatus");
    const marker = reviewJobMarker(effect.review_job);
    const comments = await this.reviewerAuth.paginate<GitHubIssueComment>(
      this.repoPath(`/issues/${prNum}/comments?per_page=100`),
    );
    if (
      comments.some(
        (c) =>
          c.user?.login?.toLowerCase() === this.reviewerLogin &&
          typeof c.body === "string" &&
          c.body.startsWith(marker),
      )
    ) {
      return;
    }

    const review = this.reviewFindings(effect.review_job);
    await this.reviewerAuth.call(
      "POST",
      this.repoPath(`/issues/${prNum}/comments`),
      { body: formatFindingsComment(effect.review_job, review) },
      [201],
    );
  }

  async changedLines(base: Sha, head: Sha): Promise<ChangedFile[]> {
    const path = this.repoPath(`/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);
    const res = await this.reviewerAuth.request<string>("GET", path, undefined, {
      accept: "application/vnd.github.v3.diff",
    });
    if (res.status !== 200) throw new GitHubApiError("GET", path, res.status);
    return parseDiffChangedLines(typeof res.body === "string" ? res.body : "");
  }

  mintToken(kind: JobKind): Promise<GitHubGrant> {
    return this.builderAuth.mint(tokenScopeForJob(this.repo, kind));
  }
}
