// Classifies upstream dependency outcomes for the aggregate `test` job in .github/workflows/ci.yml
// (#248) so genuine test failures conclude `test` as `failure` (CiState "fail") with failed shard
// logs printed to stdout, while interruptions/timeouts conclude `test` as `cancelled` (CiState
// "error", preserving the ticket's rework budget).
//
// Zero npm dependencies: runs directly under `node scripts/ci-aggregate.ts` without `npm ci`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export interface UpstreamJob {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export interface NeedsResults {
  readonly checks: string;
  readonly shards: string;
  readonly lima: string;
  readonly crafting: string;
}

export type AggregateOutcome =
  | { readonly kind: "pass"; readonly source: "jobs-api" | "needs" }
  | { readonly kind: "fail"; readonly source: "jobs-api" | "fail-artifact"; readonly failedJobs: readonly string[]; readonly reason: string }
  | { readonly kind: "error"; readonly source: "jobs-api" | "lookup-error"; readonly reason: string };

const NON_DEPENDENCY_JOBS = new Set(["test", "model-check", "conformance"]);

export function isDependencyJob(name: string): boolean {
  return !NON_DEPENDENCY_JOBS.has(name);
}

export function listFailureLogs(failDir: string): string[] {
  if (!existsSync(failDir)) return [];
  const logs: string[] = [];
  for (const entry of readdirSync(failDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const p = join(failDir, entry.name, "ci-job.log");
    if (existsSync(p)) logs.push(p);
  }
  return logs.sort();
}

export function classifyUpstream(input: {
  readonly jobs: readonly UpstreamJob[] | null;
  readonly lookupError?: string | undefined;
  readonly needs: NeedsResults;
  readonly failLogCount: number;
}): AggregateOutcome {
  if (input.jobs !== null) {
    const deps = input.jobs.filter((j) => isDependencyJob(j.name));
    if (deps.length === 0) {
      return {
        kind: "error",
        source: "lookup-error",
        reason: "Jobs API returned 0 upstream dependency jobs",
      };
    }
    const failed = deps.filter((j) => j.conclusion === "failure").map((j) => j.name);
    if (failed.length > 0) {
      return {
        kind: "fail",
        source: "jobs-api",
        failedJobs: failed,
        reason: `upstream job(s) failed: ${failed.join(", ")}`,
      };
    }
    const nonSuccess = deps.filter((j) => j.conclusion !== "success");
    if (nonSuccess.length > 0) {
      const summary = nonSuccess.map((j) => `${j.name}=${j.conclusion ?? j.status}`).join(", ");
      return {
        kind: "error",
        source: "jobs-api",
        reason: `no upstream job failed; interrupted/timed out: ${summary}`,
      };
    }
    return { kind: "pass", source: "jobs-api" };
  }

  // Jobs API lookup failed: do not conflate with a successful empty lookup.
  // If a failed-job log artifact was uploaded, a dependency genuinely exited non-zero.
  if (input.failLogCount > 0) {
    return {
      kind: "fail",
      source: "fail-artifact",
      failedJobs: [],
      reason: `Jobs API lookup failed (${input.lookupError ?? "unknown"}), but ${input.failLogCount} ci-fail-* log artifact(s) present`,
    };
  }
  return {
    kind: "error",
    source: "lookup-error",
    reason: `Jobs API lookup failed (${input.lookupError ?? "unknown"}) with no ci-fail-* artifacts (needs: checks=${input.needs.checks} shards=${input.needs.shards} lima=${input.needs.lima} crafting=${input.needs.crafting})`,
  };
}

export async function fetchRunJobs(params: {
  readonly repo: string;
  readonly runId: string;
  readonly token: string;
  readonly apiBase?: string;
}): Promise<{ readonly ok: true; readonly jobs: UpstreamJob[] } | { readonly ok: false; readonly error: string }> {
  const base = params.apiBase ?? "https://api.github.com";
  const jobs: UpstreamJob[] = [];
  for (let page = 1; page <= 10; page++) {
    const url = `${base}/repos/${params.repo}/actions/runs/${params.runId}/jobs?per_page=100&page=${page}`;
    let res: Response;
    try {
      res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${params.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
    } catch (e) {
      return { ok: false, error: `network error on page ${page}: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status} on page ${page}` };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch (e) {
      return { ok: false, error: `invalid JSON on page ${page}: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (typeof body !== "object" || body === null || !Array.isArray((body as { jobs?: unknown }).jobs)) {
      return { ok: false, error: `unexpected payload shape on page ${page}` };
    }
    const batch = (body as { jobs: UpstreamJob[] }).jobs;
    jobs.push(...batch);
    if (batch.length < 100) break;
  }
  return { ok: true, jobs };
}

function printFailureLogs(logs: readonly string[]): void {
  for (const p of logs) {
    const parts = p.split("/");
    const label = parts[parts.length - 2] ?? p;
    console.log(`=== ${label} ===`);
    const lines = readFileSync(p, "utf8").split("\n");
    console.log(lines.slice(-200).join("\n"));
  }
}

async function main(): Promise<void> {
  const failDir = process.env.CI_FAIL_DIR ?? "/tmp/ci-fail";
  const needs: NeedsResults = {
    checks: process.env.CHECKS ?? "",
    shards: process.env.SHARDS ?? "",
    lima: process.env.LIMA ?? "",
    crafting: process.env.CRAFTING ?? "",
  };
  console.log(`needs: checks=${needs.checks} test-shard=${needs.shards} test-lima=${needs.lima} test-crafting=${needs.crafting}`);

  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const runId = process.env.GITHUB_RUN_ID ?? "";
  const token = process.env.GH_TOKEN ?? "";
  const logs = listFailureLogs(failDir);

  let jobs: UpstreamJob[] | null = null;
  let lookupError: string | undefined;
  if (!repo || !runId || !token) {
    lookupError = "missing GITHUB_REPOSITORY, GITHUB_RUN_ID, or GH_TOKEN";
  } else {
    const fetched = await fetchRunJobs({ repo, runId, token });
    if (fetched.ok) jobs = fetched.jobs;
    else lookupError = fetched.error;
  }

  const outcome = classifyUpstream({ jobs, lookupError, needs, failLogCount: logs.length });
  console.log(
    `classification: kind=${outcome.kind} source=${outcome.source}${outcome.kind === "pass" ? "" : ` reason=${outcome.reason}`}`,
  );

  if (outcome.kind === "pass") return;
  if (outcome.kind === "fail") {
    printFailureLogs(logs);
    process.exitCode = 1;
    return;
  }
  // outcome.kind === "error": sleep past this job's timeout-minutes: 1 so GitHub concludes
  // `test` as `cancelled`, which server/github/ci.ts maps to CiState "error" (not "fail").
  await new Promise((r) => setTimeout(r, 120_000));
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
