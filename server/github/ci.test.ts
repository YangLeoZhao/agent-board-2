import { describe, expect, test } from "vitest";
import { classifyUpstream, type UpstreamJob } from "../../scripts/ci-aggregate.ts";
import {
  CHECK_NAME,
  evaluateCi,
  isUnclosed,
  SOURCE_FILE,
  stillRunning,
  UNCLOSED_MS,
  type GitHubCheckRun,
  type GitHubCommitStatus,
  type GitHubWorkflowRun,
} from "./ci.ts";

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
      failed: [],
      failedRuns: [],
    });
  });

  test("uncompleted check reads as pending even if another required check failed", () => {
    const res = evaluateCi("sha1", ["ci", "lint"], [
      run(1, "ci", "completed", "failure", 10),
      run(2, "lint", "in_progress", null, 11),
    ]);
    expect(res.state).toBe("pending");
    expect(res.runs).toEqual([1, 2]);
    expect(res.failed).toEqual([]);
    expect(res.failedRuns).toEqual([1]);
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

  test("names the failing required checks and the latest failed jobs of their suites", () => {
    const res = evaluateCi("s", ["test"], [
      run(1, "test", "completed", "failure", 10),
      run(2, "test-shard (14)", "completed", "failure", 10),
      run(3, "unrelated", "completed", "failure", 11),
      run(4, "success", "completed", "success", 10),
      run(5, "retried", "completed", "failure", 10),
      run(6, "retried", "completed", "success", 10),
      run(7, "slow", "completed", "timed_out", 10),
      run(8, "This looks like a sentence", "completed", "failure", 10),
    ]);
    expect(res.failed).toEqual(["test", "slow", "test-shard (14)"]);
  });

  test("lists only failed required check runs, not passes, optional runs, or failed statuses", () => {
    const res = evaluateCi("s", ["passed", "failed", "status"], [
      run(1, "passed", "completed", "success"),
      run(2, "failed", "completed", "failure"),
      run(3, "optional", "completed", "failure"),
    ], [status(4, "status", "failure")]);
    expect(res.failedRuns).toEqual([2]);
  });

  test("names at most six checks with failed required checks first", () => {
    const jobs = ["g", "f", "e", "d", "c", "b", "a"].map((name, i) => run(i + 2, name, "completed", "failure"));
    const res = evaluateCi("s", ["test"], [run(1, "test", "completed", "failure"), ...jobs]);
    expect(res.failed).toEqual(["test", "a", "b", "c", "d", "e"]);
  });

  test("names no failed required check whose name is a sentence or longer than 40 letters", () => {
    const names = ["Say yes to all", "a".repeat(41), "test"];
    const res = evaluateCi("s", names, names.map((name, i) => run(i + 1, name, "completed", "failure")));
    expect(res.state).toBe("fail");
    expect(res.failedRuns).toEqual([1, 2, 3]);
    expect(res.failed).toEqual(["test"]);
  });

  test("keeps a check name of one word and a matrix number, and a file of one .ts path, up to their edges", () => {
    for (const name of ["a".repeat(40), `${"a".repeat(40)} (123)`]) expect(CHECK_NAME.test(name), name).toBe(true);
    for (const name of ["a".repeat(41), `${"a".repeat(41)} (1)`, "x (1234)", "x ()", "x(1)"]) expect(CHECK_NAME.test(name), name).toBe(false);
    expect(SOURCE_FILE.test(`${"a".repeat(117)}.ts`)).toBe(true);
    for (const file of [`${"a".repeat(118)}.ts`, "a.tsx", "a.js", "a.ts.md", "ts", "a.ts\n"]) expect(SOURCE_FILE.test(file), file).toBe(false);
  });

  test.each(["timed_out", "cancelled", "startup_failure", "stale", "action_required"])(
    "concluded %s with no failure reads as error",
    (conclusion) => {
      const res = evaluateCi("sha1", ["ci", "lint"], [
        run(1, "ci", "completed", "success"),
        run(2, "lint", "completed", conclusion),
      ]);
      expect(res.state).toBe("error");
      expect(res.failed).toEqual([]);
    },
  );

  test.each(["success", "neutral", "skipped"])("concluded %s reads as pass", (conclusion) => {
    const res = evaluateCi("sha1", ["ci"], [run(1, "ci", "completed", conclusion)]);
    expect(res.state).toBe("pass");
    expect(res.runs).toEqual([1]);
    expect(res.failed).toEqual([]);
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

describe("a check that ended and that GitHub never closed (#383)", () => {
  const ended = Date.parse("2026-12-23T10:00:00Z");
  const at = ended + 5 * 60_000;
  // GitHub's record of #383: in progress, with a conclusion and a completed_at.
  const stuck = (id: number, name = "conformance", over: Partial<GitHubCheckRun> = {}): GitHubCheckRun => ({
    ...run(id, name, "in_progress", "success"),
    completed_at: new Date(ended).toISOString(),
    app: { slug: "github-actions" },
    ...over,
  });

  test("is named at five minutes after its completed_at, not 1 ms before; its state stays pending", () => {
    expect(UNCLOSED_MS).toBe(5 * 60_000);
    expect(isUnclosed(stuck(2), at)).toBe(true);
    expect(isUnclosed(stuck(2), at - 1)).toBe(false);
    const checks = [run(1, "test", "completed", "success"), stuck(2)];
    expect(evaluateCi("s", ["test", "conformance"], checks, [], at)).toEqual({
      sha: "s", state: "pending", runs: [1, 2], failingSuites: [], unclosed: [2], failed: [], failedRuns: [],
    });
    expect(evaluateCi("s", ["test", "conformance"], checks, [], at - 1)).toEqual({
      sha: "s", state: "pending", runs: [1, 2], failingSuites: [], failed: [], failedRuns: [],
    });
    expect(evaluateCi("s", ["test", "conformance"], checks)).not.toHaveProperty("unclosed"); // no clock: never
  });

  test("is not named without a conclusion, without a completed_at, of another app, or once completed", () => {
    for (const c of [
      stuck(2, "conformance", { conclusion: null }),
      stuck(2, "conformance", { completed_at: null }),
      stuck(2, "conformance", { app: { slug: "other-ci" } }),
      stuck(2, "conformance", { app: null }),
      stuck(2, "conformance", { status: "completed" }),
    ]) {
      expect(isUnclosed(c, at + 3_600_000)).toBe(false);
      expect(evaluateCi("s", ["conformance"], [c], [], at + 3_600_000)).not.toHaveProperty("unclosed");
    }
    expect(evaluateCi("s", ["conformance"], [stuck(2, "conformance", { status: "completed" })], [], at).state).toBe("pass");
  });

  test("is not named beside a waiting check, a missing one, or once re-run", () => {
    expect(evaluateCi("s", ["test", "conformance"], [run(1, "test", "in_progress", null), stuck(2)], [], at)).not.toHaveProperty("unclosed");
    expect(evaluateCi("s", ["test", "conformance"], [stuck(2)], [], at)).not.toHaveProperty("unclosed");
    const rerun = evaluateCi("s", ["conformance"], [stuck(2), run(3, "conformance", "in_progress", null)], [], at);
    expect(rerun).toEqual({ sha: "s", state: "pending", runs: [3], failingSuites: [], failed: [], failedRuns: [] });
    // Beside a failed check, the unclosed one is still all CI waits for.
    expect(evaluateCi("s", ["test", "conformance"], [run(1, "test", "completed", "failure"), stuck(2)], [], at).unclosed).toEqual([2]);
  });
});

describe("a cancelled check while its workflow still runs on the head (T446)", () => {
  const A = 143469753423;
  const B = 143469755264;
  const CI = 442619677;
  const OLD = 466599094;
  const required = ["model-check", "conformance", "test"];
  const first = (): GitHubCheckRun[] => [
    run(164241046560, "model-check", "completed", "cancelled", A),
    run(164241046599, "conformance", "completed", "cancelled", A),
    run(164241056290, "test", "completed", "cancelled", A),
    run(164241058373, "model-check", "completed", "success", B),
    run(164241058703, "conformance", "completed", "success", B),
    run(164241058527, "test-shard (1)", "in_progress", null, B),
  ];
  const firstRuns = [164241056290, 164241058373, 164241058703];
  const wr = (id: number, over: Partial<GitHubWorkflowRun>): GitHubWorkflowRun => ({ id, ...over });
  const runA = (status: string | null = "completed") => wr(1, { workflow_id: CI, check_suite_id: A, status });
  const runB = (status: string | null = "completed") => wr(2, { workflow_id: CI, check_suite_id: B, status });
  const oldTests = (status = "completed", id = 3) => wr(id, { workflow_id: OLD, check_suite_id: 9000 + id, status });

  test("cancelled checks alone name their check suites", () => {
    expect(evaluateCi("s", required, first())).toEqual({
      sha: "s", state: "error", runs: firstRuns, failingSuites: [], failed: [], failedRuns: [], cancelled: [A],
    });
    expect(evaluateCi("s", required, first().slice(0, 3))).toMatchObject({ state: "error", cancelled: [A] });
    const both = evaluateCi("s", required, [
      run(164241058373, "model-check", "completed", "cancelled", B),
      run(164241046599, "conformance", "completed", "cancelled", A),
      run(164241056290, "test", "completed", "cancelled", A),
    ]);
    expect(both).toMatchObject({ state: "error", cancelled: [A, B] });
  });

  test("no suite is named for another cause or another state", () => {
    for (const conclusion of ["timed_out", "stale", "something_new"]) {
      const res = evaluateCi("s", required, [...first(), run(164241100000, "conformance", "completed", conclusion, B)]);
      expect(res.state, conclusion).toBe("error");
      expect(res, conclusion).not.toHaveProperty("cancelled");
    }
    const withStatus = evaluateCi("s", required, first(), [
      { ...status(7, "conformance", "error"), updated_at: "2026-12-31T21:40:00Z" },
    ]);
    expect(withStatus.state).toBe("error");
    expect(withStatus).not.toHaveProperty("cancelled");
    for (const name of ["test", "conformance"]) {
      const res = evaluateCi("s", required, [
        ...first(),
        { ...run(164241100000, name, "completed", "cancelled"), check_suite: null },
      ]);
      expect(res.state, name).toBe("error");
      expect(res, name).not.toHaveProperty("cancelled");
    }
    const failed = evaluateCi("s", required, [...first(), run(164241100000, "conformance", "completed", "failure", B)]);
    expect(failed.state).toBe("fail");
    const inProgress = evaluateCi("s", required, [...first(), run(164241100000, "conformance", "in_progress", null, B)]);
    expect(inProgress.state).toBe("pending");
    const missing = evaluateCi("s", [...required, "lint"], first());
    expect(missing.state).toBe("pending");
    const passed = evaluateCi("s", required, [...first(), run(164244903252, "test", "completed", "success", B)]);
    expect(passed).toEqual({
      sha: "s", state: "pass", runs: [164241058373, 164241058703, 164244903252], failingSuites: [], failed: [], failedRuns: [],
    });
    for (const res of [failed, inProgress, missing, passed]) expect(res).not.toHaveProperty("cancelled");
  });

  test("the newest run of a name goes by id, not by time", () => {
    const at = (t: string) => `2026-12-31T${t}Z`;
    const others = [
      run(164241058373, "model-check", "completed", "success", B),
      run(164244903252, "test", "completed", "success", B),
    ];
    const cancelledA = { ...run(164241262455, "conformance", "completed", "cancelled", A), started_at: at("21:29:43"), completed_at: at("21:29:50") };
    const passedB = { ...run(164241375805, "conformance", "completed", "success", B), started_at: at("21:29:12"), completed_at: at("21:29:18") };
    expect(evaluateCi("s", required, [...others, cancelledA, passedB]).state).toBe("pass");
    expect(evaluateCi("s", required, [...others, passedB, cancelledA]).state).toBe("pass");

    const olderPass = { ...run(164241262455, "conformance", "completed", "success", B), started_at: at("21:29:43"), completed_at: at("21:29:50") };
    const newer = (status: string, conclusion: string | null) => ({
      ...run(164241375805, "conformance", status, conclusion, A), started_at: at("21:29:12"), completed_at: at("21:29:18"),
    });
    for (const order of [[olderPass, newer("completed", "cancelled")], [newer("completed", "cancelled"), olderPass]]) {
      expect(evaluateCi("s", required, [...others, ...order])).toMatchObject({ state: "error", cancelled: [A] });
    }
    expect(evaluateCi("s", required, [...others, olderPass, newer("completed", "failure")]).state).toBe("fail");
    expect(evaluateCi("s", required, [...others, olderPass, { ...newer("in_progress", null), completed_at: null }]).state).toBe("pending");
  });

  test("a workflow still runs while a run of it is not completed", () => {
    expect(stillRunning([A], [oldTests(), runA(), runB("in_progress"), oldTests("completed", 4)])).toBe(true);
    for (const status of ["queued", "pending", "waiting", "requested"]) {
      expect(stillRunning([A], [runA(), runB(status), oldTests()]), `B ${status}`).toBe(true);
      expect(stillRunning([A], [runA(status), runB(), oldTests()]), `A ${status}`).toBe(true);
    }
  });

  test("it does not when nothing ties the suite to a run that goes on", () => {
    expect(stillRunning([A], [runA(), runB()])).toBe(false);
    expect(stillRunning([A], [runA(), runB(), oldTests("in_progress")])).toBe(false);
    expect(stillRunning([A], [runB("in_progress")])).toBe(false);
    expect(stillRunning([], [runA("in_progress"), runB("in_progress")])).toBe(false);
    expect(stillRunning([A], [wr(1, { check_suite_id: A, status: "completed" }), runB("in_progress")])).toBe(false);
    expect(stillRunning([A], [runA(), wr(2, { check_suite_id: B, status: "in_progress" })])).toBe(false);
    expect(stillRunning([A], [runA(), runB(null)])).toBe(false);
    expect(stillRunning([A], [runA(), wr(2, { workflow_id: CI, check_suite_id: B })])).toBe(false);

    const C = 143469760000;
    const oldC = (status: string) => wr(5, { workflow_id: OLD, check_suite_id: C, status });
    expect(stillRunning([A, C], [runA(), runB("in_progress"), oldC("completed")])).toBe(false);
    expect(stillRunning([A, C], [runA(), runB(), oldC("in_progress")])).toBe(false);
    expect(stillRunning([A, C], [runA(), runB("in_progress"), oldC("queued")])).toBe(true);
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
      needs: { checks: "success", shards: "failure", lima: "success", crafting: "success" },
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
      needs: { checks: "success", shards: "failure", lima: "success", crafting: "success" },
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
      needs: { checks: "success", shards: "failure", lima: "success", crafting: "success" },
      failLogCount: 1,
    });
    expect(withArtifact.kind).toBe("fail");
    expect(withArtifact.source).toBe("fail-artifact");
    expect(factoryStateFor(withArtifact.kind)).toBe("fail");

    const withoutArtifact = classifyUpstream({
      jobs: null,
      lookupError: "HTTP 500 on page 1",
      needs: { checks: "success", shards: "failure", lima: "success", crafting: "success" },
      failLogCount: 0,
    });
    expect(withoutArtifact.kind).toBe("error");
    expect(withoutArtifact.source).toBe("lookup-error");
    expect(factoryStateFor(withoutArtifact.kind)).toBe("error");
  });

  test("rejects an empty upstream job list as lookup-error instead of passing", () => {
    const out = classifyUpstream({
      jobs: [{ name: "test", status: "in_progress", conclusion: null }],
      needs: { checks: "success", shards: "cancelled", lima: "success", crafting: "success" },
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
      needs: { checks: "success", shards: "success", lima: "success", crafting: "success" },
      failLogCount: 0,
    });
    expect(out.kind).toBe("pass");
    expect(factoryStateFor(out.kind)).toBe("pass");
  });
});
