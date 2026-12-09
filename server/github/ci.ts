// CI state aggregation over GitHub check runs and commit statuses for
// `required_checks`.
//
// Priority across required checks (each evaluated at its latest run/status):
//   1. any missing or not completed -> "pending"
//   2. otherwise, any concluded "failure" -> "fail"
//   3. otherwise, any concluded timed_out | cancelled | startup_failure | stale |
//      action_required (or commit status "error", or unknown conclusion) -> "error"
//   4. otherwise (success | neutral | skipped) -> "pass"

import type { ObservedCiState, Sha } from "../../core/types.ts";

export interface GitHubCheckRun {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly started_at?: string | null;
  readonly completed_at?: string | null;
  readonly check_suite?: { readonly id: number } | null;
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
  // Latest check-suite IDs for failing check runs, used by observeMain to rerun once.
  readonly failingSuites: number[];
}

const PASS_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);
const ERROR_CONCLUSIONS = new Set([
  "timed_out",
  "cancelled",
  "startup_failure",
  "stale",
  "action_required",
]);

interface Entry {
  readonly id: number;
  readonly state: ObservedCiState;
  readonly ts: number;
  readonly suiteId: number | null;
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
  if (c.conclusion !== null && ERROR_CONCLUSIONS.has(c.conclusion)) return "error";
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
): CiEvaluation {
  const latestRun = new Map<string, Entry>();
  for (const c of checkRuns) {
    const prev = latestRun.get(c.name);
    if (prev === undefined || c.id > prev.id) {
      latestRun.set(c.name, {
        id: c.id,
        state: classifyCheckRun(c),
        ts: parseTs(c.completed_at, c.started_at),
        suiteId: c.check_suite?.id ?? null,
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
      });
    }
  }

  let hasPending = false;
  let hasFail = false;
  let hasError = false;
  const runs: number[] = [];
  const suites = new Set<number>();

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
      continue;
    }
    runs.push(chosen.id);
    if (chosen.state === "pending") hasPending = true;
    else if (chosen.state === "fail") {
      hasFail = true;
      if (chosen.suiteId !== null) suites.add(chosen.suiteId);
    } else if (chosen.state === "error") hasError = true;
  }

  runs.sort((a, b) => a - b);
  const state: ObservedCiState = hasPending
    ? "pending"
    : hasFail
      ? "fail"
      : hasError
        ? "error"
        : "pass";

  return { sha, state, runs, failingSuites: [...suites].sort((a, b) => a - b) };
}
