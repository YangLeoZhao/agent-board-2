// CI state aggregation over GitHub check runs and commit statuses for
// `required_checks`.
//
// Priority across required checks (each evaluated at its latest run/status):
//   1. any missing or not completed -> "pending"
//   2. otherwise, any concluded "failure" -> "fail"
//   3. otherwise, any concluded timed_out | cancelled | startup_failure | stale |
//      action_required (or commit status "error", or unknown conclusion) -> "error"
//   4. otherwise (success | neutral | skipped) -> "pass"
//
// A required GitHub Actions check run that ended but that GitHub never closed (isUnclosed) is pending; when every
// other required check is completed, its id is in `unclosed`, for the factory to re-run it (#383).

import type { ObservedCiState, Sha } from "../../core/types.ts";

export interface GitHubCheckRun {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly started_at?: string | null;
  readonly completed_at?: string | null;
  readonly check_suite?: { readonly id: number } | null;
  readonly app?: { readonly slug?: string | null } | null;
}

export interface GitHubCommitStatus {
  readonly id: number;
  readonly context: string;
  readonly state: "pending" | "success" | "failure" | "error" | string;
  readonly created_at?: string | null;
  readonly updated_at?: string | null;
}

export interface CiEvaluation {
  readonly sha: Sha;
  readonly state: ObservedCiState;
  readonly runs: number[];
  readonly failed: string[];
  readonly failedRuns: number[];
  // Latest check-suite IDs for failing check runs, used by observeMain to rerun once.
  readonly failingSuites: number[];
  // Unclosed required check runs, only when every other required check is completed; absent when there is none.
  readonly unclosed?: number[];
  // Check suites of the cancelled required check runs, only when the reading is `error` for them alone.
  readonly cancelled?: number[];
}

export interface GitHubWorkflowRun {
  readonly id: number;
  readonly workflow_id?: number | null;
  readonly check_suite_id?: number | null;
  readonly status?: string | null;
}

// A cancelled check run is no result while its workflow still runs on the head (T446). What is missing proves nothing.
export function stillRunning(suites: readonly number[], runs: readonly GitHubWorkflowRun[]): boolean {
  return suites.length > 0 && suites.every((suite) => {
    const workflow = runs.find((r) => r.check_suite_id === suite)?.workflow_id;
    return typeof workflow === "number" &&
      runs.some((r) => r.workflow_id === workflow && typeof r.status === "string" && r.status !== "completed");
  });
}

export const PASS_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

// One word and a matrix number, so that no sentence passes for a name.
export const CHECK_NAME = /^[A-Za-z0-9-]{1,40}(?: \(\d{1,3}\))?$/;
export const FAILED_MAX = 6;

// One word, no `..`, and no empty or `.` segment: a file has one spelling.
export const SOURCE_FILE = /^(?!.*(?:\.\.|\/\.?\/))[A-Za-z0-9_][A-Za-z0-9_./-]{0,116}\.ts$/;
export const FAILED_IN_MAX = 3;

// How long after its `completed_at` a check run GitHub still holds open counts as unclosed.
export const UNCLOSED_MS = 5 * 60_000;

// A GitHub Actions check run that is over, a `conclusion` and a `completed_at` UNCLOSED_MS old or more, while
// GitHub's record of it is not `completed`. A check with no conclusion is still running, however long.
export function isUnclosed(
  run: {
    readonly status?: string | null;
    readonly conclusion?: string | null;
    readonly completed_at?: string | null;
    readonly app?: { readonly slug?: string | null } | null;
  },
  now: number,
): boolean {
  if (run.status === "completed" || run.conclusion === null || run.conclusion === undefined) return false;
  if (run.app?.slug !== "github-actions") return false;
  const at = run.completed_at ? Date.parse(run.completed_at) : NaN;
  return Number.isFinite(at) && now - at >= UNCLOSED_MS;
}

interface Entry {
  readonly id: number;
  readonly state: ObservedCiState;
  readonly ts: number;
  readonly suiteId: number | null;
  readonly unclosed: boolean;
  readonly cancelled: boolean;
}

function parseTs(a?: string | null, b?: string | null): number {
  const s = a ?? b;
  if (!s) return 0;
  const n = Date.parse(s);
  return Number.isFinite(n) ? n : 0;
}

function classifyCheckRun(c: GitHubCheckRun): ObservedCiState {
  if (c.status !== "completed") return "pending";
  if (c.conclusion === "failure") return "fail";
  if (c.conclusion !== null && PASS_CONCLUSIONS.has(c.conclusion)) return "pass";
  return "error";
}

function classifyStatus(s: GitHubCommitStatus): ObservedCiState {
  switch (s.state) {
    case "pending":
      return "pending";
    case "failure":
      return "fail";
    case "success":
      return "pass";
    case "error":
    default:
      return "error";
  }
}

export function evaluateCi(
  sha: Sha,
  requiredChecks: readonly string[],
  checkRuns: readonly GitHubCheckRun[],
  statuses: readonly GitHubCommitStatus[] = [],
  now = 0,
): CiEvaluation {
  const latestRun = new Map<string, Entry & { timedOut: boolean }>();
  for (const c of checkRuns) {
    const prev = latestRun.get(c.name);
    if (prev === undefined || c.id > prev.id) {
      latestRun.set(c.name, {
        id: c.id,
        state: classifyCheckRun(c),
        ts: parseTs(c.completed_at, c.started_at),
        suiteId: c.check_suite?.id ?? null,
        unclosed: isUnclosed(c, now),
        cancelled: c.status === "completed" && c.conclusion === "cancelled",
        timedOut: c.status === "completed" && c.conclusion === "timed_out",
      });
    }
  }

  const latestStatus = new Map<string, Entry>();
  for (const s of statuses) {
    const prev = latestStatus.get(s.context);
    if (prev === undefined || s.id > prev.id) {
      latestStatus.set(s.context, {
        id: s.id,
        state: classifyStatus(s),
        ts: parseTs(s.updated_at, s.created_at),
        suiteId: null,
        unclosed: false,
        cancelled: false,
      });
    }
  }

  let hasPending = false;
  let waiting = false; // a required check pending that is not unclosed
  const unclosed: number[] = [];
  let hasFail = false;
  let hasError = false;
  let otherError = false;
  const cancelled = new Set<number>();
  const runs: number[] = [];
  const failedRuns: number[] = [];
  const suites = new Set<number>();
  const failedNames = new Set<string>();

  for (const name of requiredChecks) {
    const r = latestRun.get(name);
    const st = latestStatus.get(name);
    let chosen: Entry | undefined;
    if (r !== undefined && st !== undefined) {
      chosen = st.ts > r.ts ? st : r;
    } else {
      chosen = r ?? st;
    }
    if (chosen === undefined) {
      hasPending = true;
      waiting = true;
      continue;
    }
    runs.push(chosen.id);
    if (chosen.state === "pending") {
      hasPending = true;
      if (chosen.unclosed) unclosed.push(chosen.id);
      else waiting = true;
    }
    else if (chosen.state === "fail") {
      hasFail = true;
      if (chosen === r) failedRuns.push(chosen.id);
      if (chosen.suiteId !== null) suites.add(chosen.suiteId);
      if (CHECK_NAME.test(name)) failedNames.add(name);
    } else if (chosen.state === "error") {
      hasError = true;
      if (chosen.cancelled && chosen.suiteId !== null) cancelled.add(chosen.suiteId);
      else otherError = true;
    }
  }

  runs.sort((a, b) => a - b);
  failedRuns.sort((a, b) => a - b);
  const state: ObservedCiState = hasPending
    ? "pending"
    : hasFail
      ? "fail"
      : hasError
        ? "error"
        : "pass";

  const failingSuites = [...suites].sort((a, b) => a - b);
  if (state === "fail") {
    for (const name of [...latestRun.keys()].sort()) {
      const run = latestRun.get(name)!;
      if (run.suiteId !== null && suites.has(run.suiteId) && (run.state === "fail" || run.timedOut) && CHECK_NAME.test(name)) failedNames.add(name);
    }
  }
  const failed = state === "fail" ? [...failedNames].slice(0, FAILED_MAX) : [];
  if (state === "error" && !otherError && cancelled.size > 0) {
    return { sha, state, runs, failingSuites, failed, failedRuns, cancelled: [...cancelled].sort((a, b) => a - b) };
  }
  if (waiting || unclosed.length === 0) return { sha, state, runs, failingSuites, failed, failedRuns };
  return { sha, state, runs, failingSuites, failed, failedRuns, unclosed: unclosed.sort((a, b) => a - b) };
}
