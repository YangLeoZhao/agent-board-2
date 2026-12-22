import { describe, expect, test } from "vitest";
import { classifyUpstream, type UpstreamJob } from "../../scripts/ci-aggregate.ts";
import { evaluateCi, type GitHubCheckRun, type GitHubCommitStatus } from "./ci.ts";

const run = (
  id: number,
  name: string,
  status: string,
  conclusion: string | null,
  suiteId = 1000,
): GitHubCheckRun => ({ id, name, status, conclusion, check_suite: { id: suiteId } });

const status = (id: number, context: string, state: string): GitHubCommitStatus => ({
  id,
  context,
  state,
});

describe("server/github/ci", () => {
  test("missing required check reads as pending", () => {
    expect(evaluateCi("sha1", ["ci", "lint"], [run(1, "ci", "completed", "success")])).toEqual({
      sha: "sha1",
      state: "pending",
      runs: [1],
      failingSuites: [],
    });
  });

  test("uncompleted check reads as pending even if another required check failed", () => {
    const res = evaluateCi("sha1", ["ci", "lint"], [
      run(1, "ci", "completed", "failure", 10),
      run(2, "lint", "in_progress", null, 11),
    ]);
    expect(res.state).toBe("pending");
    expect(res.runs).toEqual([1, 2]);
  });

  test("failure takes precedence over error conclusions (mix of failure and timeout)", () => {
    const res = evaluateCi("sha1", ["ci", "lint"], [
      run(10, "ci", "completed", "failure", 50),
      run(11, "lint", "completed", "timed_out", 51),
    ]);
    expect(res.state).toBe("fail");
    expect(res.runs).toEqual([10, 11]);
    expect(res.failingSuites).toEqual([50]);
  });

  test.each(["timed_out", "cancelled", "startup_failure", "stale", "action_required"])(
    "concluded %s with no failure reads as error",
    (conclusion) => {
      const res = evaluateCi("sha1", ["ci", "lint"], [
        run(1, "ci", "completed", "success"),
        run(2, "lint", "completed", conclusion),
      ]);
      expect(res.state).toBe("error");
    },
  );

  test.each(["success", "neutral", "skipped"])("concluded %s reads as pass", (conclusion) => {
    const res = evaluateCi("sha1", ["ci"], [run(1, "ci", "completed", conclusion)]);
    expect(res.state).toBe("pass");
    expect(res.runs).toEqual([1]);
  });

  test("takes the latest check run by id when multiple runs share a name", () => {
    const res = evaluateCi("sha1", ["ci"], [
      run(100, "ci", "completed", "failure", 50),
      run(200, "ci", "completed", "success", 50),
    ]);
    expect(res.state).toBe("pass");
    expect(res.runs).toEqual([200]);
    expect(res.failingSuites).toEqual([]);
  });

  test("ignores non-required checks", () => {
    const res = evaluateCi("sha1", ["ci"], [
      run(1, "ci", "completed", "success"),
      run(2, "optional", "completed", "failure"),
    ]);
    expect(res.state).toBe("pass");
    expect(res.runs).toEqual([1]);
  });

  test("supports commit statuses (pending, failure, error, success)", () => {
    expect(evaluateCi("s", ["ci"], [], [status(1, "ci", "pending")]).state).toBe("pending");
    expect(evaluateCi("s", ["ci"], [], [status(1, "ci", "failure")]).state).toBe("fail");
    expect(evaluateCi("s", ["ci"], [], [status(1, "ci", "error")]).state).toBe("error");
    expect(evaluateCi("s", ["ci"], [], [status(1, "ci", "success")]).state).toBe("pass");
  });

  test("takes the commit status with the higher id when statuses share a context", () => {
    const res = evaluateCi("s", ["ci"], [], [
      { ...status(2, "ci", "success"), updated_at: "2026-01-01T00:02:00Z" },
      { ...status(1, "ci", "failure"), updated_at: "2026-01-01T00:01:00Z" },
    ]);
    expect(res.state).toBe("pass");
    expect(res.runs).toEqual([2]);
  });

  test("takes a status newer than the check run of the same name", () => {
    const res = evaluateCi(
      "s",
      ["ci"],
      [{ ...run(10, "ci", "completed", "failure", 50), completed_at: "2026-01-01T00:01:00Z" }],
      [{ ...status(20, "ci", "success"), updated_at: "2026-01-01T00:02:00Z" }],
    );
    expect(res.state).toBe("pass");
    expect(res.runs).toEqual([20]);
    expect(res.failingSuites).toEqual([]);
  });

  test("takes a check run newer than the status of the same name", () => {
    const res = evaluateCi(
      "s",
      ["ci"],
      [{ ...run(10, "ci", "completed", "failure", 50), completed_at: "2026-01-01T00:02:00Z" }],
      [{ ...status(20, "ci", "success"), updated_at: "2026-01-01T00:01:00Z" }],
    );
    expect(res.state).toBe("fail");
    expect(res.runs).toEqual([10]);
    expect(res.failingSuites).toEqual([50]);
  });
});

describe("scripts/ci-aggregate upstream classification", () => {
  const factoryStateFor = (kind: "pass" | "fail" | "error") => {
    const conclusion = kind === "pass" ? "success" : kind === "fail" ? "failure" : "cancelled";
    return evaluateCi("a".repeat(40), ["model-check", "conformance", "test"], [
      run(1, "model-check", "completed", "success"),
      run(2, "conformance", "completed", "success"),
      run(3, "test", "completed", conclusion),
    ]).state;
  };

  test("classifies a failed shard as fail and maps through evaluateCi to factory CiState fail", () => {
    const jobs: UpstreamJob[] = [
      { name: "checks", status: "completed", conclusion: "success" },
      { name: "test-lima", status: "completed", conclusion: "success" },
      { name: "test-shard (1)", status: "completed", conclusion: "success" },
      { name: "test-shard (2)", status: "completed", conclusion: "failure" },
      { name: "test", status: "in_progress", conclusion: null },
    ];
    const out = classifyUpstream({
      jobs,
      needs: { checks: "success", shards: "failure", lima: "success" },
      failLogCount: 1,
    });
    expect(out.kind).toBe("fail");
    expect(out.source).toBe("jobs-api");
    expect(factoryStateFor(out.kind)).toBe("fail");
  });

  test("lets per-job Jobs API results override needs=failure when non-success shards were cancelled/timed out", () => {
    const jobs: UpstreamJob[] = [
      { name: "checks", status: "completed", conclusion: "success" },
      { name: "test-lima", status: "completed", conclusion: "success" },
      { name: "test-shard (1)", status: "completed", conclusion: "success" },
      { name: "test-shard (2)", status: "completed", conclusion: "cancelled" },
      { name: "test", status: "in_progress", conclusion: null },
    ];
    const out = classifyUpstream({
      jobs,
      needs: { checks: "success", shards: "failure", lima: "success" },
      failLogCount: 0,
    });
    expect(out.kind).toBe("error");
    expect(out.source).toBe("jobs-api");
    expect(factoryStateFor(out.kind)).toBe("error");
  });

  test("handles Jobs API lookup failure explicitly: fail if ci-fail-* artifacts exist, error otherwise", () => {
    const withArtifact = classifyUpstream({
      jobs: null,
      lookupError: "HTTP 500 on page 1",
      needs: { checks: "success", shards: "failure", lima: "success" },
      failLogCount: 1,
    });
    expect(withArtifact.kind).toBe("fail");
    expect(withArtifact.source).toBe("fail-artifact");
    expect(factoryStateFor(withArtifact.kind)).toBe("fail");

    const withoutArtifact = classifyUpstream({
      jobs: null,
      lookupError: "HTTP 500 on page 1",
      needs: { checks: "success", shards: "failure", lima: "success" },
      failLogCount: 0,
    });
    expect(withoutArtifact.kind).toBe("error");
    expect(withoutArtifact.source).toBe("lookup-error");
    expect(factoryStateFor(withoutArtifact.kind)).toBe("error");
  });

  test("rejects an empty upstream job list as lookup-error instead of passing", () => {
    const out = classifyUpstream({
      jobs: [{ name: "test", status: "in_progress", conclusion: null }],
      needs: { checks: "success", shards: "cancelled", lima: "success" },
      failLogCount: 0,
    });
    expect(out.kind).toBe("error");
    expect(out.source).toBe("lookup-error");
  });

  test("returns pass when every upstream dependency job succeeded", () => {
    const jobs: UpstreamJob[] = [
      { name: "checks", status: "completed", conclusion: "success" },
      { name: "test-lima", status: "completed", conclusion: "success" },
      { name: "test-shard (1)", status: "completed", conclusion: "success" },
    ];
    const out = classifyUpstream({
      jobs,
      needs: { checks: "success", shards: "success", lima: "success" },
      failLogCount: 0,
    });
    expect(out.kind).toBe("pass");
    expect(factoryStateFor(out.kind)).toBe("pass");
  });
});
