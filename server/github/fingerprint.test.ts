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
    // Omitted patch on a file with line changes and no blob sha
    expect(
      diffFingerprint({
        files: [
          { status: "modified", filename: "src/a.ts", patch: "@@ -1 +1 @@\n-old\n+new" },
          { status: "modified", filename: "big.json", additions: 5000, deletions: 0, changes: 5000 },
        ],
      }),
    ).toBeNull();
    // Omitted patch with no blob sha
    expect(
      diffFingerprint({
        files: [{ status: "added", filename: "sub", sha: null, additions: 0, deletions: 0, changes: 0 }],
      }),
    ).toBeNull();
  });

  // T446's comparison: five files, complete, with GitHub leaving out the lock file's patch.
  const LOCK = "scripts/survivors/package-lock.json";
  const t446 = (lock: Partial<CompareFile> = {}, others: Partial<Record<string, Partial<CompareFile>>> = {}): CompareFile[] => [
    {
      status: "modified",
      filename: "scripts/survivors.test.ts",
      sha: "1a2b3c",
      additions: 2,
      deletions: 1,
      changes: 3,
      patch: "@@ -10,3 +10,4 @@\n a\n-old\n+new\n+more",
      ...others["scripts/survivors.test.ts"],
    },
    {
      status: "modified",
      filename: "scripts/survivors.ts",
      sha: "4d5e6f",
      additions: 1,
      deletions: 1,
      changes: 2,
      patch: "@@ -1,2 +1,2 @@\n-import a\n+import b\n c",
      ...others["scripts/survivors.ts"],
    },
    {
      status: "added",
      filename: "scripts/survivors/.npmrc",
      sha: "7a8b9c",
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: "@@ -0,0 +1 @@\n+engine-strict=true",
      ...others["scripts/survivors/.npmrc"],
    },
    {
      status: "added",
      filename: "scripts/survivors/package.json",
      sha: "0d1e2f",
      additions: 3,
      deletions: 0,
      changes: 3,
      patch: "@@ -0,0 +1,3 @@\n+{\n+  \"private\": true\n+}",
      ...others["scripts/survivors/package.json"],
    },
    { status: "added", filename: LOCK, sha: "b10b5ha", additions: 2808, deletions: 0, changes: 2808, ...lock },
  ];

  test("a text file whose patch GitHub leaves out contributes its blob sha", () => {
    const fp = diffFingerprint({ files: t446() });
    expect(fp).not.toBeNull();
    const variants = [
      diffFingerprint({ files: t446({ sha: "0th3r5ha" }) }),
      diffFingerprint({
        files: t446({}, { "scripts/survivors.ts": { patch: "@@ -1,2 +1,2 @@\n-import a\n+import c\n c" } }),
      }),
      diffFingerprint({ files: t446({ filename: "scripts/survivors/npm-shrinkwrap.json" }) }),
      diffFingerprint({ files: t446({ status: "modified" }) }),
    ];
    for (const v of variants) {
      expect(v).not.toBeNull();
      expect(v).not.toBe(fp);
    }
    expect(new Set(variants).size).toBe(variants.length);
    expect(diffFingerprint({ files: [...t446()].reverse() })).toBe(fp);
    expect(
      diffFingerprint({
        files: t446({}, { "scripts/survivors.test.ts": { patch: "@@ -42,3 +57,4 @@\n a\n-old\n+new\n+more" } }),
      }),
    ).toBe(fp);
  });

  test("a file without a patch has one fingerprint for one blob sha, whatever its line counts", () => {
    const fp = diffFingerprint({ files: t446() });
    expect(fp).not.toBeNull();
    const noCounts = t446().map((f) => {
      if (f.filename !== LOCK) return f;
      const { additions: _a, deletions: _d, changes: _c, ...rest } = f;
      return rest;
    });
    expect(noCounts.find((f) => f.filename === LOCK)).not.toHaveProperty("changes");
    expect(diffFingerprint({ files: t446({ additions: 0, deletions: 0, changes: 0 }) })).toBe(fp);
    expect(diffFingerprint({ files: noCounts })).toBe(fp);
    expect(diffFingerprint({ files: t446({ additions: 2000, deletions: 808, changes: 2808 }) })).toBe(fp);
    expect(diffFingerprint({ files: t446({ additions: 9_000_000, deletions: 0, changes: 9_000_000 }) })).toBe(fp);
    expect(diffFingerprint({ files: t446({ patch: null }) })).toBe(fp);
  });

  test("a removed file without a patch contributes the blob sha GitHub names, and is no added file", () => {
    const removed = (f: Partial<CompareFile> = {}) =>
      diffFingerprint({
        files: [{ status: "removed", filename: "data/big.csv", sha: "dead01", additions: 0, deletions: 3189, changes: 3189, ...f }],
      });
    const fp = removed();
    expect(fp).not.toBeNull();
    const other = removed({ sha: "dead02" });
    expect(other).not.toBeNull();
    expect(other).not.toBe(fp);
    const added = removed({ status: "added" });
    expect(added).not.toBeNull();
    expect(added).not.toBe(fp);
    expect(removed({ sha: null })).toBeNull();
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
