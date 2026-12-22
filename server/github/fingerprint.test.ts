import { describe, expect, test } from "vitest";
import {
  COMPARE_FILE_LIMIT,
  EMPTY_SETTLE_MS,
  EmptyCompares,
  diffFingerprint,
  type CompareFacts,
  type CompareFile,
} from "./fingerprint.ts";

describe("server/github/fingerprint", () => {
  test("equal before and after a clean merge of main that shifts hunk line numbers and file order", () => {
    const before = diffFingerprint({
      files: [
        {
          status: "modified",
          filename: "src/b.ts",
          patch: "@@ -10,4 +10,4 @@\n a\n-old\n+new\n b",
        },
        {
          status: "added",
          filename: "src/a.ts",
          patch: "@@ -0,0 +1,2 @@\n+hello\n+world",
        },
      ],
    });
    const afterCleanMerge = diffFingerprint({
      files: [
        {
          status: "added",
          filename: "src/a.ts",
          patch: "@@ -0,0 +1,2 @@\n+hello\n+world",
        },
        {
          status: "modified",
          filename: "src/b.ts",
          patch: "@@ -42,4 +45,4 @@\n a\n-old\n+new\n b",
        },
      ],
    });
    expect(before).not.toBeNull();
    expect(before).toBe(afterCleanMerge);
  });

  test("differs after a one-line content change", () => {
    const a = diffFingerprint({
      files: [{ status: "modified", filename: "src/a.ts", patch: "@@ -1,3 +1,3 @@\n x\n-old\n+new1\n y" }],
    });
    const b = diffFingerprint({
      files: [{ status: "modified", filename: "src/a.ts", patch: "@@ -1,3 +1,3 @@\n x\n-old\n+new2\n y" }],
    });
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a).not.toBe(b);
  });

  test("differs after a rename", () => {
    const orig = diffFingerprint({
      files: [{ status: "modified", filename: "src/a.ts", patch: "@@ -1 +1 @@\n-old\n+new" }],
    });
    const renamed = diffFingerprint({
      files: [
        {
          status: "renamed",
          filename: "src/b.ts",
          previous_filename: "src/a.ts",
          patch: "@@ -1 +1 @@\n-old\n+new",
        },
      ],
    });
    expect(orig).not.toBe(renamed);
  });

  test("binary files contribute their blob sha", () => {
    const a = diffFingerprint({
      files: [{ status: "added", filename: "img/logo.png", sha: "blob-1", additions: 0, deletions: 0, changes: 0 }],
    });
    const b = diffFingerprint({
      files: [{ status: "added", filename: "img/logo.png", sha: "blob-2", additions: 0, deletions: 0, changes: 0 }],
    });
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a).not.toBe(b);
  });

  test("returns null on truncated comparisons", () => {
    // Explicit truncated flag
    expect(diffFingerprint({ truncated: true, files: [] })).toBeNull();
    // Missing files array
    expect(diffFingerprint({})).toBeNull();
    // At or above GitHub's 300-file compare cap
    const many: CompareFile[] = Array.from({ length: COMPARE_FILE_LIMIT }, (_, i) => ({
      status: "added",
      filename: `f${i}.txt`,
      patch: "@@ -0,0 +1 @@\n+x",
    }));
    expect(diffFingerprint({ files: many })).toBeNull();
    // Omitted patch on a non-binary file with line changes (patch truncated by GitHub)
    expect(
      diffFingerprint({
        files: [{ status: "modified", filename: "big.json", sha: "abc", additions: 5000, deletions: 0, changes: 5000 }],
      }),
    ).toBeNull();
    // Omitted patch with no blob sha
    expect(
      diffFingerprint({
        files: [{ status: "added", filename: "sub", sha: null, additions: 0, deletions: 0, changes: 0 }],
      }),
    ).toBeNull();
  });

  test("EmptyCompares forgets its oldest comparison past 1000", () => {
    const empties = new EmptyCompares();
    const empty = (head_sha: string): CompareFacts => ({
      open: true,
      main_sha: "main",
      head_sha,
      files: 0,
      sameTree: false,
    });
    expect(empties.judge(empty("a"), 0)).toBe("wait");
    for (let i = 0; i < 1000; i++) expect(empties.judge(empty(`other-${i}`), 0)).toBe("wait");
    // The last one first: judging A again inserts it anew and evicts the oldest kept.
    expect(empties.judge(empty("other-999"), EMPTY_SETTLE_MS)).toBe("unverified");
    expect(empties.judge(empty("a"), EMPTY_SETTLE_MS)).toBe("wait");
  });
});
