// GitHub read adapter: complete PR and main observations (issue #18).
// Every call uses AppAuth (fetch + 60s AbortSignal.timeout). A failed required read
// rejects the entire reading so the observer discards it and retries next tick.

import type { EventPayloads, Observation, Sha } from "../../core/types.ts";
import { AppAuth, GitHubApiError } from "./auth.ts";
import {
  evaluateCi,
  FAILED_IN_MAX,
  SOURCE_FILE,
  stillRunning,
  type GitHubCheckRun,
  type GitHubCommitStatus,
  type GitHubWorkflowRun,
} from "./ci.ts";
import {
  CODEOWNERS_PATHS,
  isOwnerLane,
  normalizeOwner,
  ownersForFile,
  parseCodeowners,
  type CodeownersRule,
} from "./codeowners.ts";
import { diffFingerprint, listUnverified, EmptyCompares, type CompareFile, type CompareResponse } from "./fingerprint.ts";

// Reruns a workflow run's failed jobs. Probe 09 recorded 201; any other answer is a failure.
export async function rerunFailedJobs(auth: AppAuth, runPath: string): Promise<void> {
  await auth.call("POST", `${runPath}/rerun-failed-jobs`, undefined, [201]);
}

export interface GitHubObserverConfig {
  readonly owner: string;
  readonly repo: string;
  readonly defaultBranch?: string;
  readonly requiredChecks: readonly string[];
  // The clock an empty compare's settling is timed by (fingerprint.ts EmptyCompares). Defaults to auth's.
  readonly now?: () => number;
}

interface GitHubPr {
  readonly state: string;
  readonly merged?: boolean;
  readonly merge_commit_sha?: string | null;
  readonly base: { readonly ref: string };
  readonly head: { readonly sha: string; readonly ref: string };
}

interface GitHubRef {
  readonly object: { readonly sha: string };
}

interface GitHubCompare extends CompareResponse {
  readonly behind_by: number;
  readonly merge_base_commit?: { readonly sha?: string };
  readonly files?: readonly CompareFile[];
}

interface GitHubReview {
  readonly id: number;
  readonly user: { readonly login: string } | null;
  readonly state: string;
  readonly commit_id: string | null;
}

interface GitHubCheckRunsPage {
  readonly check_runs: readonly GitHubCheckRun[];
}

interface GitHubCombinedStatus {
  readonly statuses: readonly GitHubCommitStatus[];
}

interface GitHubWorkflowRuns {
  readonly workflow_runs: readonly {
    readonly id: number;
    readonly status?: string;
    readonly run_attempt?: number;
  }[];
}

const REVIEW_STATE_EVENTS = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
const CACHE_CAP = 1000;
// How many failure paths one reading may look up on main.
const MAIN_LOOKUPS = 6;

export class GitHubObserver {
  private readonly auth: AppAuth;
  private readonly owner: string;
  private readonly repo: string;
  private readonly defaultBranch: string;
  private readonly requiredChecks: readonly string[];
  private readonly codeownersCache = new Map<Sha, readonly CodeownersRule[]>();
  private readonly failurePathsCache = new Map<string, string[]>();
  // Tracks `(main_sha:suite_id)` pairs for which we already triggered a rerun.
  private readonly mainRerunTriggered = new Set<string>();
  private readonly empties = new EmptyCompares();
  private readonly trees = new Map<Sha, string>();
  private readonly now: () => number;

  constructor(auth: AppAuth, config: GitHubObserverConfig) {
    this.auth = auth;
    this.owner = config.owner;
    this.repo = config.repo;
    this.defaultBranch = config.defaultBranch ?? "main";
    this.requiredChecks = [...config.requiredChecks];
    this.now = config.now ?? (() => auth.clock.now());
  }

  private repoPath(suffix: string): string {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${suffix}`;
  }

  private async readMainSha(): Promise<Sha> {
    const path = this.repoPath(`/git/ref/heads/${encodeURIComponent(this.defaultBranch)}`);
    const ref = await this.auth.call<GitHubRef>("GET", path);
    if (typeof ref?.object?.sha !== "string" || ref.object.sha === "") {
      throw new GitHubApiError("GET", path, 200, "missing ref sha");
    }
    return ref.object.sha;
  }

  private async readCodeowners(mainSha: Sha): Promise<readonly CodeownersRule[]> {
    const cached = this.codeownersCache.get(mainSha);
    if (cached !== undefined) return cached;

    for (const file of CODEOWNERS_PATHS) {
      const path = this.repoPath(`/contents/${file}?ref=${encodeURIComponent(mainSha)}`);
      const res = await this.auth.request<string>("GET", path, undefined, {
        accept: "application/vnd.github.raw+json",
      });
      if (res.status === 200) {
        const text = typeof res.body === "string" ? res.body : "";
        return this.cacheCodeowners(mainSha, parseCodeowners(text));
      }
      if (res.status === 404) continue;
      throw new GitHubApiError("GET", path, res.status);
    }

    return this.cacheCodeowners(mainSha, []);
  }

  private cacheCodeowners(mainSha: Sha, rules: readonly CodeownersRule[]): readonly CodeownersRule[] {
    if (this.codeownersCache.size >= CACHE_CAP) {
      this.codeownersCache.delete(this.codeownersCache.keys().next().value!);
    }
    this.codeownersCache.set(mainSha, rules);
    return rules;
  }

  // A real empty diff, by trees (immutable, so they cannot lag): the head's is the tree of the merge base
  // the compare names for exactly main_sha...head_sha. Main's tree alone proves nothing: equal trees reached
  // from an older merge base leave the PR's own diff non-empty. A merge base that is the head vouches for nothing.
  // Nor does a lookup that fails (#201): the window runs, so one that keeps failing ends unverified, not refused for ever.
  private async vouchedEmpty(head: Sha, base: string | undefined): Promise<boolean> {
    if (typeof base !== "string" || base === "" || base === head) return false;
    try {
      return (await this.treeOf(head)) === (await this.treeOf(base));
    } catch {
      return false;
    }
  }

  // A commit's tree: immutable, so read once.
  private async treeOf(sha: Sha): Promise<string> {
    const cached = this.trees.get(sha);
    if (cached !== undefined) return cached;
    const path = this.repoPath(`/git/commits/${encodeURIComponent(sha)}`);
    const commit = await this.auth.call<{ tree?: { sha?: string } }>("GET", path);
    const tree = commit?.tree?.sha;
    if (typeof tree !== "string" || tree === "") throw new GitHubApiError("GET", path, 200, "missing tree");
    if (this.trees.size >= CACHE_CAP) this.trees.delete(this.trees.keys().next().value!);
    this.trees.set(sha, tree);
    return tree;
  }

  private async readCheckRuns(ref: Sha, filter: "latest" | "all"): Promise<GitHubCheckRun[]> {
    const path = this.repoPath(
      `/commits/${encodeURIComponent(ref)}/check-runs?filter=${filter}&per_page=100`,
    );
    return this.auth.paginate<GitHubCheckRun>(path, (body) => {
      const page = body as GitHubCheckRunsPage | null;
      if (!Array.isArray(page?.check_runs)) {
        throw new GitHubApiError("GET", path, 200, "missing check_runs");
      }
      return page.check_runs;
    });
  }

  private async readWorkflowRuns(ref: Sha): Promise<GitHubWorkflowRun[]> {
    const path = this.repoPath(`/actions/runs?head_sha=${encodeURIComponent(ref)}&per_page=100`);
    return this.auth.paginate<GitHubWorkflowRun>(path, (body) => {
      const page = body as { readonly workflow_runs?: unknown } | null;
      if (!Array.isArray(page?.workflow_runs)) {
        throw new GitHubApiError("GET", path, 200, "missing workflow_runs");
      }
      return page.workflow_runs as GitHubWorkflowRun[];
    });
  }

  private async readStatuses(ref: Sha): Promise<GitHubCommitStatus[]> {
    const path = this.repoPath(`/commits/${encodeURIComponent(ref)}/status`);
    const body = await this.auth.call<GitHubCombinedStatus>("GET", path);
    if (!Array.isArray(body?.statuses)) {
      throw new GitHubApiError("GET", path, 200, "missing statuses");
    }
    return [...body.statuses];
  }

  private async readReviews(prNumber: number): Promise<GitHubReview[]> {
    const path = this.repoPath(`/pulls/${prNumber}/reviews?per_page=100`);
    return this.auth.paginate<GitHubReview>(path, (body) => {
      if (!Array.isArray(body)) {
        throw new GitHubApiError("GET", path, 200, "missing reviews array");
      }
      return body as GitHubReview[];
    });
  }

  private async failurePaths(runs: readonly number[]): Promise<string[]> {
    if (runs.length === 0) return [];
    const key = runs.join(",");
    const cached = this.failurePathsCache.get(key);
    if (cached !== undefined) return cached;

    const paths = new Set<string>();
    for (const id of runs) {
      const path = this.repoPath(`/check-runs/${id}/annotations?per_page=50`);
      const body = await this.auth.call<unknown>("GET", path);
      if (!Array.isArray(body)) throw new GitHubApiError("GET", path, 200, "missing annotations array");
      for (const annotation of body) {
        if (annotation?.annotation_level === "failure" && typeof annotation.path === "string" && SOURCE_FILE.test(annotation.path)) {
          paths.add(annotation.path);
        }
      }
    }
    const sorted = [...paths].sort();
    if (this.failurePathsCache.size >= CACHE_CAP) this.failurePathsCache.delete(this.failurePathsCache.keys().next().value!);
    this.failurePathsCache.set(key, sorted);
    return sorted;
  }

  private async failedIn(runs: readonly number[], files: readonly string[], main_sha: Sha): Promise<string[]> {
    const kept: string[] = [];
    let lookups = 0;
    try {
      for (const file of await this.failurePaths(runs)) {
        if (!files.includes(file)) {
          if (++lookups > MAIN_LOOKUPS) continue;
          const path = this.repoPath(`/contents/${file}?ref=${encodeURIComponent(main_sha)}`);
          const res = await this.auth.request("GET", path);
          if (res.status === 404) continue;
          if (res.status !== 200) throw new GitHubApiError("GET", path, res.status);
        }
        kept.push(file);
        if (kept.length === FAILED_IN_MAX) break;
      }
    } catch {
      return [];
    }
    return kept;
  }

  async observePr(pr_number: number): Promise<Observation> {
    const prPath = this.repoPath(`/pulls/${pr_number}`);
    const [pr, main_sha] = await Promise.all([
      this.auth.call<GitHubPr>("GET", prPath),
      this.readMainSha(),
    ]);

    if (typeof pr?.head?.sha !== "string" || typeof pr?.head?.ref !== "string" || typeof pr?.base?.ref !== "string") {
      throw new GitHubApiError("GET", prPath, 200, "malformed pull request");
    }
    const head_sha = pr.head.sha;
    const head_ref = pr.head.ref;
    const base_ref = pr.base.ref;
    const state = pr.state === "open" ? "open" : "closed";
    const merged = Boolean(pr.merged);
    const merge_sha = merged && typeof pr.merge_commit_sha === "string" ? pr.merge_commit_sha : null;

    const comparePath = this.repoPath(
      `/compare/${encodeURIComponent(main_sha)}...${encodeURIComponent(head_sha)}`,
    );

    const [compare, checkRuns, statuses, codeowners] = await Promise.all([
      this.auth.call<GitHubCompare>("GET", comparePath),
      this.readCheckRuns(head_sha, "latest"),
      this.readStatuses(head_sha),
      this.readCodeowners(main_sha),
    ]);

    if (typeof compare?.behind_by !== "number") {
      throw new GitHubApiError("GET", comparePath, 200, "missing behind_by");
    }
    // An empty compare is a diff only when vouched for (fingerprint.ts EmptyCompares, #195).
    const counted = Array.isArray(compare.files) ? compare.files.length : 1;
    const ambiguous = state === "open" && counted === 0 && head_sha !== main_sha;
    const sameTree = ambiguous && (await this.vouchedEmpty(head_sha, compare.merge_base_commit?.sha));
    const verdict = this.empties.judge({ open: state === "open", main_sha, head_sha, files: counted, sameTree }, this.now());
    if (verdict === "wait") throw new GitHubApiError("GET", comparePath, 200, "compare not caught up: no files");
    // Unverified: nothing proves the diff. No fingerprint, so no review or owner approval matches it, and
    // the owner lane held, so the owner gate stays shut until a reading can say what the PR changes.
    // So is an answer whose file list is missing or cut (fingerprint.ts listUnverified).
    const unverified = verdict === "unverified" || listUnverified(compare);
    const diff_fp = unverified ? null : diffFingerprint(compare);
    // Include `previous_filename` on renames so moving a file out of an owner path still counts.
    const files = [
      ...new Set(
        (compare.files ?? []).flatMap((f) =>
          f.previous_filename ? [f.filename, f.previous_filename] : [f.filename],
        ),
      ),
    ].sort();
    const owner_lane = unverified || isOwnerLane(codeowners, files);
    const ciEval = evaluateCi(head_sha, this.requiredChecks, checkRuns, statuses, this.now());
    const ciState =
      ciEval.cancelled !== undefined && stillRunning(ciEval.cancelled, await this.readWorkflowRuns(head_sha)) ? "pending" : ciEval.state;
    // Reviews matter only on the owner lane, with a diff to bind an approval to (#212 S4).
    const reviews = owner_lane && diff_fp !== null ? await this.readReviews(pr_number) : [];
    const owners = ownerReviews(codeowners, files, reviews);
    const owner_review: Observation["owner_review"] =
      owners.present.length === 0 ? null : {
        state: owners.covered ? "approved" : "partial",
        id: owners.ids.sort((a, b) => a - b).join(","),
        present: owners.present.sort((a, b) => a - b).join(","),
        on_head: owners.counted.every((r) => r.commit_id === head_sha), // the head this reading's compare is of
      };

    const failed_in = ciEval.state === "fail" ? await this.failedIn(ciEval.failedRuns, files, main_sha) : [];
    return {
      pr_number,
      state,
      merged,
      merge_sha,
      base_ref,
      head_ref,
      head_sha,
      main_sha,
      behind_by: compare.behind_by,
      diff_fp,
      files,
      owner_lane,
      owner_review,
      ci: {
        sha: ciEval.sha,
        state: ciState,
        runs: ciEval.runs,
        ...(ciEval.failed.length > 0 ? { failed: ciEval.failed } : {}),
        ...(failed_in.length > 0 ? { failed_in } : {}),
        ...(ciEval.unclosed !== undefined ? { unclosed: ciEval.unclosed } : {}),
      },
    };
  }

  // Main's required checks. Reports "fail" only after a failed check run on `main_sha`
  // has been rerun once and failed again. On the first failure for a check suite,
  // triggers `rerun-failed-jobs` and reports "pending".
  async observeMain(): Promise<EventPayloads["MainObserved"]> {
    const main_sha = await this.readMainSha();
    const [checkRuns, statuses] = await Promise.all([
      this.readCheckRuns(main_sha, "all"),
      this.readStatuses(main_sha),
    ]);

    const ciEval = evaluateCi(main_sha, this.requiredChecks, checkRuns, statuses);
    if (ciEval.state !== "fail") {
      return { main_sha, ci: ciEval.state };
    }

    // Count how many completed failed runs each failing required check has on this SHA.
    const failedCounts = new Map<string, number>();
    for (const c of checkRuns) {
      if (c.status === "completed" && c.conclusion === "failure") {
        failedCounts.set(c.name, (failedCounts.get(c.name) ?? 0) + 1);
      }
    }

    // Determine which failing check suites have not yet been rerun on this SHA.
    // A suite is confirmed failed if any required check in it has >= 2 failed runs,
    // or if its workflow run's `run_attempt >= 2` (covers a different job failing on retry).
    let pendingRerun = false;
    for (const suiteId of ciEval.failingSuites) {
      const checksInSuite = checkRuns.filter(
        (c) =>
          c.check_suite?.id === suiteId &&
          this.requiredChecks.includes(c.name) &&
          c.status === "completed" &&
          c.conclusion === "failure",
      );
      const alreadyFailedTwice = checksInSuite.some((c) => (failedCounts.get(c.name) ?? 0) >= 2);
      if (alreadyFailedTwice) continue;

      const run = await this.readWorkflowRun(suiteId);
      if ((run.run_attempt ?? 1) >= 2) {
        if (run.status === "completed") continue;
        pendingRerun = true;
        continue;
      }

      pendingRerun = true;
      const key = `${main_sha}:${suiteId}`;
      if (this.mainRerunTriggered.has(key)) continue;
      await rerunFailedJobs(this.auth, this.repoPath(`/actions/runs/${run.id}`));
      if (this.mainRerunTriggered.size >= CACHE_CAP) {
        this.mainRerunTriggered.delete(this.mainRerunTriggered.values().next().value!);
      }
      this.mainRerunTriggered.add(key);
    }

    return { main_sha, ci: pendingRerun ? "pending" : "fail" };
  }

  private async readWorkflowRun(
    suiteId: number,
  ): Promise<{ readonly id: number; readonly status?: string; readonly run_attempt?: number }> {
    const runsPath = this.repoPath(`/actions/runs?check_suite_id=${suiteId}`);
    const body = await this.auth.call<GitHubWorkflowRuns>("GET", runsPath);
    const run = body?.workflow_runs?.[0];
    if (!run || typeof run.id !== "number") {
      throw new GitHubApiError("GET", runsPath, 200, `no workflow run for check suite ${suiteId}`);
    }
    return run;
  }
}

// The ids of the code owners' latest approving reviews, one per owned file, the newest of its owners' approvals, on
// whatever commit GitHub reports it, and whether they cover every owned file. Which diff they approve is the
// ticket's record, not the commit (core/observe.ts, #180); another owner's older approval of the same path is not
// needed. Every approving review of an owner of a changed file is reported too (`present`): the ticket must see
// each approval already showing on a diff, counted or not.
function ownerReviews(
  codeowners: readonly CodeownersRule[],
  files: readonly string[],
  reviews: readonly GitHubReview[],
): { ids: number[]; counted: GitHubReview[]; covered: boolean; present: number[] } {
  if (reviews.length === 0) return { ids: [], counted: [], covered: false, present: [] };

  // Latest state-changing review per reviewer (GitHub returns chronological order; break ties by id).
  const latestByUser = new Map<string, GitHubReview>();
  for (const r of reviews) {
    if (!r.user?.login || !REVIEW_STATE_EVENTS.has(r.state)) continue;
    const login = normalizeOwner(r.user.login);
    const prev = latestByUser.get(login);
    if (prev === undefined || r.id > prev.id) latestByUser.set(login, r);
  }

  const counted = new Map<number, GitHubReview>();
  const present = new Set<number>();
  let covered = true;
  for (const file of files) {
    const owners = ownersForFile(codeowners, file).map(normalizeOwner);
    if (owners.length === 0) continue;
    const approving = owners.map((o) => latestByUser.get(o)).filter((r): r is GitHubReview => r?.state === "APPROVED");
    for (const r of approving) present.add(r.id);
    if (approving.length === 0) covered = false;
    else {
      const newest = approving.reduce((a, b) => (b.id > a.id ? b : a));
      counted.set(newest.id, newest);
    }
  }
  return { ids: [...counted.keys()], counted: [...counted.values()], covered, present: [...present] };
}
