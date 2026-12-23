import { describe, expect, test } from "vitest";
import { EMPTY_SETTLE_MS, EmptyCompares, diffFingerprint } from "./fingerprint.ts";

describe("server/github/fingerprint inputs", () => {
  test("a patch-less file with blob sha and no line counts has a fingerprint", () => {
    expect(diffFingerprint({ files: [{ status: "modified", filename: "a.bin", patch: null, sha: "abc" }] })).not.toBeNull();
  });

  test("a patch-less file with additions but no changes count is null", () => {
    expect(
      diffFingerprint({ files: [{ status: "modified", filename: "a.ts", patch: null, sha: "abc", additions: 1 }] }),
    ).toBeNull();
  });

  test("a patch-less file with deletions but no changes count is null", () => {
    expect(
      diffFingerprint({ files: [{ status: "modified", filename: "a.ts", patch: null, sha: "abc", deletions: 1 }] }),
    ).toBeNull();
  });

  test("a patch-less file with an empty blob sha is null", () => {
    expect(diffFingerprint({ files: [{ status: "modified", filename: "a.bin", patch: null, sha: "" }] })).toBeNull();
  });

  test("renames differing only in previous_filename differ", () => {
    const rename = (from: string) =>
      diffFingerprint({
        files: [{ status: "renamed", filename: "new.ts", previous_filename: from, patch: null, sha: "abc" }],
      });
    expect(rename("old-a.ts")).not.toBeNull();
    expect(rename("old-a.ts")).not.toBe(rename("old-b.ts"));
  });

  test("EmptyCompares times each (main, head) pair separately", () => {
    const empties = new EmptyCompares();
    const facts = { open: true, main_sha: "m1", head_sha: "h", files: 0, sameTree: false };
    expect(empties.judge(facts, 0)).toBe("wait");
    expect(empties.judge({ ...facts, main_sha: "m2" }, EMPTY_SETTLE_MS)).toBe("wait");
  });
});
