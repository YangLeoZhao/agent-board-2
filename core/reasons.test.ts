// core/reasons.ts: every reason, on every step, is written and read back as itself, and nothing else reads.
import { describe, expect, test } from "vitest";
import { BUILD_FAILED_STEPS } from "./types.ts";
import { readStepLine, reason, SENTENCES, STEP_REASONS, stepLine, type Reason, type StepReasonId } from "./reasons.ts";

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
