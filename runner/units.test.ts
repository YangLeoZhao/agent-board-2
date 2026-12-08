import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { fillTemplate } from "./agent.ts";
import { changedLines, keepBuild, keepReview, parseReview } from "./job.ts";
import { loadedFromExit } from "./mac.ts";
import { copyTree } from "./sandbox.ts";

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1..2 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@
 line 1
-line 2
+line two
+++plus
 line 3
@@ -10,2 +11,3 @@ function f() {
 ten
+eleven
 twelve
diff --git a/gone.ts b/gone.ts
deleted file mode 100644
--- a/gone.ts
+++ /dev/null
@@ -1 +0,0 @@
-x
diff --git a/new.ts b/new.ts
new file mode 100644
--- /dev/null
+++ b/new.ts
@@ -0,0 +1,2 @@
+a
+b
`;

describe("changedLines", () => {
  test("names every touched file and the new-side lines each file adds", () => {
    expect(changedLines(DIFF)).toEqual(new Map([["src/a.ts", new Set([2, 3, 12])], ["gone.ts", new Set()], ["new.ts", new Set([1, 2])]]));
  });

  test("records both names of a pure rename with empty line sets", () => {
    const rename = "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n";
    expect(changedLines(rename)).toEqual(new Map([["old.ts", new Set()], ["new.ts", new Set()]]));
  });

  test("does not invent bogus paths from a rename header whose midpoint splits on a space", () => {
    const rename = [
      "diff --git a/y b/zz b/wwwwww",
      "similarity index 100%",
      "rename from y",
      "rename to zz b/wwwwww",
      "",
    ].join("\n");
    expect(changedLines(rename)).toEqual(new Map([["y", new Set()], ["zz b/wwwwww", new Set()]]));
  });

  test("records binary, permission-only, and empty file diffs with empty line sets", () => {
    const hunkless = [
      "diff --git a/img/logo.png b/img/logo.png",
      "Binary files a/img/logo.png and b/img/logo.png differ",
      "diff --git a/scripts/run.sh b/scripts/run.sh",
      "old mode 100644",
      "new mode 100755",
      "diff --git a/empty file.txt b/empty file.txt",
      "new file mode 100644",
      "index 0000000..e69de29",
      "",
    ].join("\n");
    expect(changedLines(hunkless)).toEqual(new Map([
      ["img/logo.png", new Set()],
      ["scripts/run.sh", new Set()],
      ["empty file.txt", new Set()],
    ]));
  });

  test("handles names with spaces (trailing tab) and C-quoted names", () => {
    const special = [
      "diff --git a/a file.txt b/a file.txt",
      "--- /dev/null",
      "+++ b/a file.txt\t",
      "@@ -0,0 +1 @@",
      "+hi",
      'diff --git "a/q\\"u\\\\o.ts" "b/q\\"u\\\\o.ts"',
      "--- /dev/null",
      '+++ "b/q\\"u\\\\o.ts"',
      "@@ -0,0 +1 @@",
      "+quoted",
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
      "--- /dev/null",
      '+++ "b/caf\\303\\251.ts"',
      "@@ -0,0 +1 @@",
      "+utf8",
      'diff --git "a/🚀\\"fire.ts" "b/🚀\\"fire.ts"',
      "--- /dev/null",
      '+++ "b/🚀\\"fire.ts"',
      "@@ -0,0 +1 @@",
      "+emoji",
      "",
    ].join("\n");
    expect(changedLines(special)).toEqual(new Map([
      ["a file.txt", new Set([1])],
      ['q"u\\o.ts', new Set([1])],
      ["café.ts", new Set([1])],
      ['🚀"fire.ts', new Set([1])],
    ]));
  });
});

describe("parseReview", () => {
  const lines = changedLines(DIFF);
  const ok = (v: object) => expect(parseReview(JSON.stringify(v), lines)).toEqual(v);
  const bad = (text: string) => expect(parseReview(text, lines)).toBeNull();

  test("accepts findings on changed lines and file-level (line: null) findings on touched files", () => {
    ok({ verdict: "changes", findings: [{ path: "src/a.ts", line: 3, text: "x" }, { path: "new.ts", line: 2, text: "y" }] });
    ok({ verdict: "changes", findings: [{ path: "gone.ts", line: null, text: "do not delete" }, { path: "src/a.ts", line: null, text: "whole file" }] });
    ok({ verdict: "approve", findings: [] });
  });

  test("refuses anything else", () => {
    bad("not json");
    bad("[]");
    bad(JSON.stringify({ verdict: "approve" }));
    bad(JSON.stringify({ verdict: "changes", findings: [{ path: "src/a.ts", line: 1, text: "context line" }] }));
    bad(JSON.stringify({ verdict: "changes", findings: [{ path: "gone.ts", line: 1, text: "deleted" }] }));
    bad(JSON.stringify({ verdict: "changes", findings: [{ path: "untouched.ts", line: null, text: "not in diff" }] }));
    bad(JSON.stringify({ verdict: "changes", findings: [{ path: "src/a.ts", line: "3", text: "x" }] }));
    bad(JSON.stringify({ verdict: "changes", findings: [{ path: "src/a.ts", line: 3, text: "" }] }));
    bad(JSON.stringify({ verdict: "changes", findings: [{ path: "src/a.ts", line: 3, text: "x".repeat(2001) }] }));
    bad(JSON.stringify({ verdict: "changes", findings: [{ path: "src/a.ts", line: 3, text: "x", severity: 1 }] }));
  });
});

describe("what goes into the sandbox", () => {
  test("never any .git, however it is spelled", () => {
    for (const p of [".git", ".git/config", "a/.git/hooks/x", ".GIT/config", ".Git", ".g‌it/config"]) {
      expect(keepBuild(p), p).toBe(false);
      expect(keepReview(p), p).toBe(false);
    }
    expect(keepBuild(".github/workflows/ci.yml")).toBe(true);
  });

  test("what a build prunes at the source, it rejects at every depth", () => {
    // A sandbox may leave pruned names out of copyOut entirely; that is
    // only safe while the filter would have dropped them anyway.
    expect(keepBuild.prune).toEqual([".git"]);
    for (const name of keepBuild.prune ?? []) {
      for (const p of [name, `${name}/x`, `a/${name}`, `a/${name}/b/c`]) expect(keepBuild(p), p).toBe(false);
    }
  });

  test("a build leaves out the settings and MCP files only", () => {
    for (const p of [".claude/settings.json", ".claude/settings.local.json", ".mcp.json", ".Claude/Settings.json", ".MCP.json"]) {
      expect(keepBuild(p), p).toBe(false);
    }
    for (const p of ["CLAUDE.md", ".claude", ".claude/commands/x.md", "sub/.mcp.json"]) expect(keepBuild(p), p).toBe(true);
  });

  test("a review also leaves out every CLAUDE.md and every .claude directory", () => {
    for (const p of [
      "CLAUDE.md", "a/b/claude.md", "CLAUDE.local.md", ".claude", "x/.Claude/agents/a.md",
      "AGENTS.md", "sub/agents.md", "A\u200CGENTS.md", "AGENTS.local.md", "AGENTS.override.md",
      ".cursorrules", ".windsurfrules", ".cursor/rules/style.mdc", "sub/.Cursor/rules/x.md",
      ".github/copilot-instructions.md", ".github/instructions/ts.instructions.md",
    ]) {
      expect(keepReview(p), p).toBe(false);
    }
    for (const p of ["AGENTS.md", "AGENTS.local.md", ".cursorrules", ".windsurfrules", ".cursor/rules/style.mdc", ".github/copilot-instructions.md"]) {
      expect(keepBuild(p), p).toBe(true);
    }
    for (const p of ["README.md", "docs/CLAUDE.md.bak", ".github/workflows/ci.yml"]) expect(keepReview(p), p).toBe(true);
  });
});

describe("fillTemplate", () => {
  const fill = { "{prompt}": "P", "{model}": "M", "{effort}": "high", "{max_turns}": "9" };
  test("fills each placeholder as one whole argument", () => {
    expect(fillTemplate(["c", "--model", "{model}", "--effort", "{effort}", "--max-turns", "{max_turns}", "--", "{prompt}"], fill))
      .toEqual(["c", "--model", "M", "--effort", "high", "--max-turns", "9", "--", "P"]);
  });
  test("refuses any other brace", () => {
    expect(() => fillTemplate(["{token}"], fill)).toThrow(/not a placeholder/);
    expect(() => fillTemplate(["--model={model}"], fill)).toThrow(/not a placeholder/);
  });
});

describe("loadedFromExit", () => {
  test("reads launchctl's exit code", () => {
    expect(loadedFromExit(0)).toBe(true);
    expect(loadedFromExit(113)).toBe(false);
    expect(() => loadedFromExit(5)).toThrow(/exited 5/);
  });
});

describe("copyTree", () => {
  test("copies contents, the execute bit and links, never setuid or other mode bits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "copy-"));
    const src = join(dir, "src");
    mkdirSync(src);
    writeFileSync(join(src, "run"), "#!/bin/sh\n");
    chmodSync(join(src, "run"), 0o4775);
    writeFileSync(join(src, "secret"), "s");
    chmodSync(join(src, "secret"), 0o600);
    symlinkSync("/etc/hostname", join(src, "link"));
    await copyTree(src, join(dir, "dst"), () => true);
    expect(statSync(join(dir, "dst", "run")).mode & 0o7777).toBe(0o755);
    expect(statSync(join(dir, "dst", "secret")).mode & 0o7777).toBe(0o644);
    expect(readFileSync(join(dir, "dst", "run"), "utf8")).toBe("#!/bin/sh\n");
    expect(readlinkSync(join(dir, "dst", "link"))).toBe("/etc/hostname");
  });
});
