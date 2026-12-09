import { describe, expect, test } from "vitest";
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
});
