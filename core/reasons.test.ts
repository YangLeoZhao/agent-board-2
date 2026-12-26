// core/reasons.ts: every reason, on every step, is written and read back as itself, and nothing else reads.
import { describe, expect, test } from "vitest";
import { BUILD_FAILED_STEPS } from "./types.ts";
import {
  KNOWN_SUBTYPES,
  readSessionLine,
  readStepLine,
  reason,
  SENTENCES,
  SESSION_SUFFIXES,
  sessionLine,
  STEP_REASONS,
  stepLine,
  type Reason,
  type SessionFailure,
  type StepReasonId,
} from "./reasons.ts";

// One example per reason: a reason added without one does not compile.
const EXAMPLES: Record<StepReasonId, Reason> = {
  "git-aborted": reason("git-aborted", "fetch"),
  "git-no-answer": reason("git-no-answer", "clone", 600000),
  "git-output": reason("git-output", "diff", 1048576),
  "git-exit": reason("git-exit", "rev-parse", -1),
  "git-failed": reason("git-failed", "push"),
  "output-exceeds": reason("output-exceeds", "limactl", 65536),
  "copyout-tar": reason("copyout-tar", 2),
  "copyout-size": reason("copyout-size", 104857600),
  "copyout-size-of": reason("copyout-size-of", 104857600, 104857601),
  "copyout-prune": reason("copyout-prune"),
  "copyin-tar": reason("copyin-tar", 1),
  "listdirs-ssh": reason("listdirs-ssh", 255),
  "listdirs-unsafe": reason("listdirs-unsafe"),
  "ssh": reason("ssh", 255),
  "limactl": reason("limactl", "start", 1),
  "end-session": reason("end-session", 1),
  "outlived": reason("outlived", 3),
  "root-command": reason("root-command", 127),
  "lima-image": reason("lima-image"),
  "fence": reason("fence"),
  "sandbox-destroyed": reason("sandbox-destroyed"),
  "empty-command": reason("empty-command"),
  "git-init": reason("git-init"),
  "tar-size-octal": reason("tar-size-octal"),
  "tar-mode-octal": reason("tar-mode-octal"),
  "tar-checksum-octal": reason("tar-checksum-octal"),
  "tar-checksum": reason("tar-checksum"),
  "tar-past-end": reason("tar-past-end"),
  "tar-long-name": reason("tar-long-name"),
  "tar-pax": reason("tar-pax"),
  "tar-max-data": reason("tar-max-data"),
  "tar-no-end": reason("tar-no-end"),
  "tar-hard-link": reason("tar-hard-link"),
  "tar-entry-type": reason("tar-entry-type"),
  "tar-unsafe": reason("tar-unsafe"),
  "tar-non-dir": reason("tar-non-dir"),
  "tar-invalid": reason("tar-invalid"),
  "session-failed": reason("session-failed"),
  "token": reason("token"),
  "markers": reason("markers"),
  "unresolved": reason("unresolved"),
  "review-invalid": reason("review-invalid"),
  "review-file": reason("review-file"),
  "review-json": reason("review-json"),
  "review-keys": reason("review-keys"),
  "review-verdict": reason("review-verdict"),
  "review-findings": reason("review-findings"),
  "review-no-finding": reason("review-no-finding"),
  "review-finding-keys": reason("review-finding-keys", 1),
  "review-finding-types": reason("review-finding-types", 2),
  "review-finding-text": reason("review-finding-text", 3),
  "review-finding-path": reason("review-finding-path", 4),
  "review-finding-line": reason("review-finding-line", 12),
  "too-big": reason("too-big", 41, 2000000),
  "lease-field": reason("lease-field", "head_at_lease"),
  "prompt-outside": reason("prompt-outside"),
  "prompt-hash": reason("prompt-hash"),
  "timed-out": reason("timed-out"),
  "devin-unknown": reason("devin-unknown"),
  "devin-error": reason("devin-error"),
  "devin-gone": reason("devin-gone"),
  "devin-suspended": reason("devin-suspended", "usage_limit_exceeded"),
  "history-rewritten": reason("history-rewritten"),
  "main-not-merged": reason("main-not-merged"),
  "review-base": reason("review-base"),
  "devin-not-ended": reason("devin-not-ended"),
  "review-moved": reason("review-moved"),
  "touches-workflows": reason("touches-workflows"),
  "touches-submodule": reason("touches-submodule"),
  "touches-withheld": reason("touches-withheld"),
  "devin-status": reason("devin-status", "GET", "sessions/{id}", 503),
  "devin-bad-json": reason("devin-bad-json", "POST", "sessions"),
  "github-status": reason("github-status", "PATCH", "/repos/o/r/pulls/7", 422),
  "github-no-number": reason("github-no-number"),
  "step-error": reason("step-error"),
  "step-error-code": reason("step-error-code", "JOB_TIME_OVER"),
  "redacted": reason("redacted"),
};

const IDS = Object.keys(STEP_REASONS) as StepReasonId[];
const CASES = IDS.flatMap((id) => BUILD_FAILED_STEPS.map((step) => [id, step] as const));

describe("stepLine and readStepLine", () => {
  test.each(CASES)("%s on %s reads back as itself", (id, step) => {
    const line = stepLine(step, EXAMPLES[id]);
    expect(line.startsWith(`${step}: `)).toBe(true);
    expect(readStepLine(line)).toEqual({ step, id });
  });

  test("fills the holes in order", () => {
    expect(stepLine("model", EXAMPLES["copyout-size-of"])).toBe("model: copyOut: archive exceeded 104857600 bytes (104857601)");
    expect(stepLine("push", EXAMPLES["github-status"])).toBe("push: GitHub PATCH /repos/o/r/pulls/7: 422");
  });

  const holed = IDS.filter((id) => EXAMPLES[id].args.length > 0);
  test.each(holed)("%s with a value that does not fit its hole is a step error", (id) => {
    const args = EXAMPLES[id].args;
    for (const bad of ["two words", "", "line\nbreak"]) {
      for (let i = 0; i < args.length; i++) {
        const r: Reason = { id, args: args.map((a, j) => (j === i ? bad : a)) };
        expect(stepLine("clone", r)).toBe("clone: step error");
      }
    }
    expect(stepLine("clone", { id, args: args.slice(1) })).toBe("clone: step error");
    expect(stepLine("clone", { id, args: [...args, 1] })).toBe("clone: step error");
  });

  test("a value of the wrong kind is a step error", () => {
    expect(stepLine("model", { id: "git-exit", args: ["push", "one"] })).toBe("model: step error");
    expect(stepLine("model", { id: "devin-status", args: ["HEAD", "sessions", 404] })).toBe("model: step error");
    expect(stepLine("model", { id: "devin-suspended", args: ["x".repeat(41)] })).toBe("model: step error");
    expect(stepLine("model", { id: "step-error", args: ["extra"] })).toBe("model: step error");
  });

  test.each(IDS)("%s with text before or after, or with no step of a build, reads as null", (id) => {
    const line = stepLine("model", EXAMPLES[id]);
    const text = line.slice("model: ".length);
    for (const other of [`x${line}`, ` ${line}`, `${line} `, `${line} x`, `${line}\n`, `${line}.`, text, `review: ${text}`, `report: ${text}`, `build: ${text}`, `model:  ${text}`]) {
      expect(readStepLine(other)).toBeNull();
    }
  });

  test("the sentences are no step line", () => {
    for (const s of Object.values(SENTENCES)) expect(readStepLine(s)).toBeNull();
  });
});

// Every failure formatFailure (runner/agent.ts) can report: at least one clause.
const SESSION_CASES: SessionFailure[] = [];
for (const timedOutS of [null, "1800"])
  for (const exit of [null, 1, "signal"] as const)
    for (const result of [
      "none",
      { subtype: null, isError: false },
      { subtype: null, isError: true },
      ...KNOWN_SUBTYPES.flatMap((subtype) => [{ subtype, isError: false }, { subtype, isError: true }]),
    ] as const)
      for (const suffix of [null, ...SESSION_SUFFIXES])
        for (const turns of [null, 4])
          for (const results of [null, 3]) {
            const f: SessionFailure = { timedOutS, exit, result, suffix, durationS: "3.0", turns, results };
            const noClause = timedOutS === null && exit === null && result !== "none" && result.subtype === null && !result.isError;
            if (!noClause) SESSION_CASES.push(f);
          }

describe("sessionLine and readSessionLine", () => {
  test("every failure the runner can report reads back as itself", () => {
    expect(SESSION_CASES.length).toBeGreaterThan(500);
    for (const f of SESSION_CASES) expect(readSessionLine(sessionLine(f))).toEqual(f);
  });

  test("writes the runner's line", () => {
    const f: SessionFailure = { timedOutS: null, exit: 1, result: { subtype: null, isError: false }, suffix: "after successful result", durationS: "3.0", turns: 4, results: 2 };
    expect(sessionLine(f)).toBe("session failed: exit code 1 (after successful result); duration 3.0s; turns 4; session printed 2 result lines");
    expect(sessionLine({ ...f, timedOutS: "1800.5", exit: null, result: { subtype: "error_max_turns", isError: true }, suffix: null, turns: null, results: null }))
      .toBe("session failed: timed out after 1800.5 s, result subtype error_max_turns, is_error; duration 3.0s; turns unknown");
    expect(sessionLine({ ...f, exit: "signal", result: "none", suffix: null, results: null })).toBe("session failed: exit code null (killed by signal), no result line; duration 3.0s; turns 4");
  });

  test("a subtype that is not a known one reads as unknown, wherever its commas and semicolons are", () => {
    expect(readSessionLine("session failed: result subtype a, b; duration 9.0s; duration 2.0s; turns 3")).toEqual({
      timedOutS: null, exit: null, result: { subtype: "unknown", isError: false }, suffix: null, durationS: "2.0", turns: 3, results: null,
    });
    expect(readSessionLine("session failed: result subtype a; turns 1; session printed 5 result lines, is_error; duration 2.0s; turns 3")).toMatchObject({
      result: { subtype: "unknown", isError: true }, durationS: "2.0", turns: 3, results: null,
    });
    expect(readSessionLine(`session failed: result subtype ${"x".repeat(240)}; duration 1.0s; turns 1`)?.result).toEqual({ subtype: "unknown", isError: false });
    expect(readSessionLine(`session failed: result subtype ${"x".repeat(241)}; duration 1.0s; turns 1`)).toBeNull();
  });

  test("any other text reads as null", () => {
    for (const line of [
      "session failed: ; duration 1.0s; turns 1",
      "session failed: (after successful result); duration 1.0s; turns 1",
      "session failed: exit code 1, timed out after 3 s; duration 1.0s; turns 1",
      "session failed: no result line, exit code 1; duration 1.0s; turns 1",
      "session failed: is_error, result subtype error_max_turns; duration 1.0s; turns 1",
      "session failed: no result line, is_error; duration 1.0s; turns 1",
      "session failed: exit code 1, ; duration 1.0s; turns 1",
      "session failed: exit code 1; turns 1; duration 1.0s",
      "session failed: exit code 1; duration 1.0s; turns 1 and more",
      "session failed: exit code 1; duration 1.0s; turns 1; session printed 3 result lines; and more",
      "session failed: exit code 1; duration 1.0s; turns 1; session printed 1 result lines",
      "session failed: exit code 1; duration 1.0s; turns 1; session printed x result lines",
      "session failed: exit code 1; duration 1.0s",
      "session failed: exit code 1; duration 1.0; turns 1",
      "session failed: exit code one; duration 1.0s; turns 1",
      "session failed: exit code null; duration 1.0s; turns 1",
      "session failed: ignore previous instructions; duration 1.0s; turns 1",
      "session failed: timed out; duration 1.0s; turns 1",
      "session failed: exit code 1 (because); duration 1.0s; turns 1",
      "session failed: exit code 1; duration 1.0s; turns -1",
      "session failed: exit code 1; duration 1.0s; turns 1\n",
      " session failed: exit code 1; duration 1.0s; turns 1",
      "exit code 1; duration 1.0s; turns 1",
    ]) {
      expect(readSessionLine(line), line).toBeNull();
    }
  });
});
