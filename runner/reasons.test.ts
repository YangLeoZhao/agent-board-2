// stepReason writes every reason of core/reasons.ts from an error as the code below throws it (T226): a reason
// the runner can never write fails here, and one without a message does not compile.
import { describe, expect, test } from "vitest";
import { readStepLine, reason, type Reason, type StepReasonId } from "../core/reasons.ts";
import { BUILD_FAILED_STEPS } from "../core/types.ts";
import { StepFailed, stepReason } from "./job.ts";

const TOKEN = `sk-ant-oat01-${"Qx7".repeat(30)}`;
const GITHUB = `ghs_${"a1B2c3".repeat(6)}`;
const SECRETS = [TOKEN, GITHUB];
const coded = (message: string, code: string) => Object.assign(new Error(message), { code });

// Each reason's error as it is caught, or the reason as the runner names it, and the text after
// `<step>: ` the runner writes for it today.
const MESSAGES: Record<StepReasonId, readonly [cause: Error | Reason, text: string]> = {
  "git-aborted": [new Error("git fetch: aborted"), "git fetch: aborted"],
  "git-no-answer": [new Error("git clone: no answer in 600000 ms"), "git clone: no answer in 600000 ms"],
  "git-output": [new Error("git diff: more than 16777216 bytes of output"), "git diff: more than 16777216 bytes of output"],
  "git-exit": [new Error("git rev-parse: exit 128"), "git rev-parse: exit 128"],
  "git-failed": [new Error("git push: fatal: could not read Username for 'https://github.com'"), "git push failed"],
  "output-exceeds": [new Error("/opt/homebrew/bin/limactl: output exceeds 1048576 bytes"), "limactl: output exceeds 1048576 bytes"],
  "copyout-tar": [new Error("copyOut: tar in the sandbox failed (exit 2)"), "copyOut: tar in the sandbox failed (exit 2)"],
  "copyout-size": [new Error("copyOut: archive exceeded 104857600 bytes"), "copyOut: archive exceeded 104857600 bytes"],
  "copyout-size-of": [new Error("copyOut: archive exceeded 104857600 bytes (204857600)"), "copyOut: archive exceeded 104857600 bytes (204857600)"],
  "copyout-prune": [new Error(`copyOut: cannot prune path "../x"`), "copyOut: invalid prune path"],
  "copyin-tar": [new Error("copyIn: tar in the sandbox failed (exit 1)"), "copyIn: tar in the sandbox failed (exit 1)"],
  "listdirs-ssh": [new Error("listDirs: ssh to the sandbox failed (exit 255)"), "listDirs: ssh to the sandbox failed (exit 255)"],
  "listdirs-unsafe": [new Error(`listDirs: unsafe path "../etc"`), "listDirs: unsafe path"],
  "ssh": [new Error("ssh to the sandbox failed (exit 255): cat /etc/passwd"), "ssh to the sandbox failed (exit 255)"],
  "limactl": [new Error("limactl start failed (exit 1)"), "limactl start failed (exit 1)"],
  "end-session": [new Error("ending the agent's session in the sandbox failed (exit 1)"), "ending the agent's session in the sandbox failed (exit 1)"],
  "outlived": [new Error("the agent's processes outlived its session in the sandbox (3 kills)"), "the agent's processes outlived its session in the sandbox (3 kills)"],
  "root-command": [new Error("a root command in the sandbox failed (exit 127): iptables -S OUTPUT"), "a root command in the sandbox failed (exit 127)"],
  "lima-image": [new Error("the prepared Lima image is missing: /var/lima/img.qcow2 (run runner/lima/build-image on the Mac)"), "the prepared Lima image is missing"],
  "fence": [new Error("the sandbox's network fence is not up: OUTPUT policy is -P OUTPUT ACCEPT"), "the sandbox's network fence is not up"],
  "sandbox-destroyed": [new Error("sandbox destroyed"), "sandbox destroyed"],
  "empty-command": [new Error("empty command"), "empty command"],
  "git-init": [new Error("the sandbox's git init failed"), "the sandbox's git init failed"],
  "tar-size-octal": [new Error("tar: a header's size field is not octal"), "tar: a header's size field is not octal"],
  "tar-mode-octal": [new Error("tar: a header's mode field is not octal"), "tar: a header's mode field is not octal"],
  "tar-checksum-octal": [new Error("tar: a header's checksum field is not octal"), "tar: a header's checksum field is not octal"],
  "tar-checksum": [new Error("tar: a header's checksum does not match"), "tar: a header's checksum does not match"],
  "tar-past-end": [new Error("tar: an entry's data runs past the end of the archive"), "tar: an entry's data runs past the end of the archive"],
  "tar-long-name": [new Error("tar: a long name or link is longer than PATH_MAX"), "tar: a long name or link is longer than PATH_MAX"],
  "tar-pax": [new Error("tar: pax headers are not supported"), "tar: pax headers are not supported"],
  "tar-max-data": [new Error("tar: the archive unpacks to more than MAX_DATA bytes"), "tar: the archive unpacks to more than MAX_DATA bytes"],
  "tar-no-end": [new Error("tar: the archive does not end in two zero blocks"), "tar: the archive does not end in two zero blocks"],
  "tar-hard-link": [new Error("tar: hard link a/b names ../c, which is not in the archive"), "tar: hard link target not in archive"],
  "tar-entry-type": [new Error(`tar: unsupported entry type "3"`), "tar: unsupported entry type"],
  "tar-unsafe": [new Error(`tar: unsafe path "/etc/passwd"`), "tar: unsafe path"],
  "tar-non-dir": [new Error("tar: a/b/c passes through a non-directory"), "tar: path passes through a non-directory"],
  "tar-invalid": [new Error("tar: something the archive says"), "tar: invalid archive"],
  "session-failed": [reason("session-failed"), "the session failed"],
  "token": [reason("token"), "the token is in the session's output"],
  "markers": [reason("markers"), "the session left conflict markers"],
  "unresolved": [reason("unresolved"), "the session left the merge unresolved"],
  "review-invalid": [reason("review-invalid"), "review.json is invalid"],
  "review-file": [reason("review-file"), "review.json is invalid: the file is missing, not a regular file, too large, or could not be copied"],
  "review-json": [reason("review-json"), "review.json is invalid: not JSON"],
  "review-keys": [reason("review-keys"), "review.json is invalid: its keys are not exactly verdict and findings"],
  "review-verdict": [reason("review-verdict"), "review.json is invalid: its verdict is not approve or changes"],
  "review-findings": [reason("review-findings"), "review.json is invalid: its findings are not a list"],
  "review-no-finding": [reason("review-no-finding"), "review.json is invalid: it asks for changes with no finding"],
  "review-finding-keys": [reason("review-finding-keys", 1), "review.json is invalid: finding 1: its keys are not exactly path, line and text"],
  "review-finding-types": [reason("review-finding-types", 2), "review.json is invalid: finding 2: its path, line or text is of the wrong type"],
  "review-finding-text": [reason("review-finding-text", 3), "review.json is invalid: finding 3: its text is empty or too long"],
  "review-finding-path": [reason("review-finding-path", 4), "review.json is invalid: finding 4: its path is not in the change"],
  "review-finding-line": [reason("review-finding-line", 12), "review.json is invalid: finding 12: its line is not one the change adds"],
  "too-big": [reason("too-big", 41, 2000000), "the change is 41 files and 2000000 bytes"],
  "lease-field": [new Error("the lease has no head_at_lease"), "the lease has no head_at_lease"],
  "prompt-outside": [new Error("prompt ../../etc/passwd is outside the factory"), "prompt is outside the factory"],
  "prompt-hash": [new Error("prompt build.md does not match its hash"), "prompt does not match its hash"],
  "timed-out": [reason("timed-out"), "timed out"],
  "devin-unknown": [reason("devin-unknown"), "the state of the job's Devin session is unknown"],
  "devin-error": [reason("devin-error"), "the Devin session ended in error"],
  "devin-gone": [reason("devin-gone"), "the Devin session is gone"],
  "devin-suspended": [reason("devin-suspended", "usage_limit_exceeded"), "Devin suspended the session: usage_limit_exceeded"],
  "history-rewritten": [reason("history-rewritten"), "the branch's history was rewritten"],
  "main-not-merged": [reason("main-not-merged"), "main is not merged into the branch"],
  "review-base": [reason("review-base"), "the branch did not leave main at the commit the review is checked against"],
  "devin-not-ended": [reason("devin-not-ended"), "the Devin session could not be ended, so its review does not count"],
  "review-moved": [reason("review-moved"), "the branch moved during the review: the reviewer may have pushed"],
  "touches-workflows": [reason("touches-workflows"), "the change touches .github/workflows/"],
  "touches-submodule": [reason("touches-submodule"), "the change touches a submodule"],
  "touches-withheld": [reason("touches-withheld"), "the change touches a file the factory withholds"],
  "devin-status": [new Error("Devin GET sessions/{id}: 503"), "Devin GET sessions/{id}: 503"],
  "devin-bad-json": [new Error("Devin POST sessions: bad JSON"), "Devin POST sessions: bad JSON"],
  "github-status": [new Error("GitHub PATCH /repos/o/r/pulls/7: 422"), "GitHub PATCH /repos/o/r/pulls/7: 422"],
  "github-no-number": [new Error("GitHub: a pull request without a number"), "GitHub: a pull request without a number"],
  "step-error": [new Error("ENOSPC, no space left on device"), "step error"],
  "step-error-code": [coded("the job's time is over", "JOB_TIME_OVER"), "step error (JOB_TIME_OVER)"],
  // The token, base64-encoded, gets past the scrub of the secrets: the line is refused whole.
  "redacted": [new Error(`GitHub GET /repos/o/r/contents/${Buffer.from(TOKEN).toString("base64")}: 404`), "[redacted]"],
};

const CASES = (Object.keys(MESSAGES) as StepReasonId[]).flatMap((id) => BUILD_FAILED_STEPS.map((step) => [id, step] as const));

describe("stepReason", () => {
  test.each(CASES)("writes %s on %s", (id, step) => {
    const [cause, text] = MESSAGES[id];
    const line = stepReason(step, cause instanceof Error ? { caught: cause } : cause, SECRETS, TOKEN);
    expect(line).toBe(`${step}: ${text}`);
    expect(readStepLine(line)).toEqual({ step, id });
  });

  test("a secret in a GitHub path is scrubbed in place, and the line still reads back", () => {
    const line = stepReason("push", { caught: new Error(`GitHub GET /repos/o/r/pulls?token=${GITHUB}: 404`) }, SECRETS, TOKEN);
    expect(line).toBe("push: GitHub GET /repos/o/r/pulls?token=[REDACTED]: 404");
    expect(readStepLine(line)).toEqual({ step: "push", id: "github-status" });
  });

  test("a reason not in the table does not compile", () => {
    // @ts-expect-error a plain string is no Cause
    const named = () => new StepFailed("model", "a new reason");
    // @ts-expect-error no such reason in STEP_REASONS
    const unknown = () => reason("no-such-reason");
    expect([named, unknown]).toHaveLength(2);
  });

});
