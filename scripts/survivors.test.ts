import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "../core/test/temp.ts";
import { changedLines, isProduct, isSlow, isTest, main, plan, planOf, planText, slowPatterns, USAGE } from "./survivors.ts";

const ROOT = resolve(new URL("..", import.meta.url).pathname);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
}

function write(dir: string, file: string, text: string): void {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}

const lines = (from: number, to: number, tag = "l"): string => Array.from({ length: to - from + 1 }, (_, i) => `${tag}${from + i}\n`).join("");

describe("scripts/survivors.ts isProduct and isTest", () => {
  test("a .ts file under core, server, runner or scripts is product", () => {
    for (const p of ["core/step.ts", "server/github/ci.ts", "runner/job.ts", "scripts/old-tests.ts", "server/github/alert-helpers.ts"]) {
      expect(isProduct(p), p).toBe(true);
    }
  });

  test("a name that only begins like a left-out directory, or holds fake elsewhere, is product", () => {
    for (const p of ["server/tests.ts", "server/simple/a.ts", "runner/e2e.ts", "runner/not-fake-a.ts"]) {
      expect(isProduct(p), p).toBe(true);
    }
  });

  test("a test, a conformance file, a helper, a declaration, another kind or place, or an odd path is not", () => {
    for (const p of [
      "server/owner.test.ts", "core/test/step.conformance.ts", "core/test/fixture.ts", "scripts/deploy/test/back.ts", "server/sim/cli.ts",
      "scripts/e2e/world.ts", "runner/fake-agent.ts", "server/page/html.d.ts", "server/page/page.js", "crafting/tools.ts",
      "vitest.config.ts", "server/../core/step.ts", "server//owner.ts", "server/a b.ts",
    ]) {
      expect(isProduct(p), p).toBe(false);
    }
  });

  test("a test is a .test.ts file of a path PATH takes", () => {
    expect(isTest("server/owner.test.ts")).toBe(true);
    expect(isTest("crafting/a.test.ts")).toBe(true);
    expect(isTest("server/owner.ts")).toBe(false);
    expect(isTest("server/a b.test.ts")).toBe(false);
    expect(isTest("server/../owner.test.ts")).toBe(false);
  });
});

describe("scripts/survivors.ts changedLines", () => {
  test("reads each file's added runs, counting off each hunk's lines", () => {
    const diff = [
      "diff --git a/server/a.ts b/server/a.ts",
      "index 1111111..2222222 100644",
      "--- a/server/a.ts",
      "+++ b/server/a.ts",
      "@@ -2 +2 @@ x",
      "-old 2",
      "+new 2",
      "@@ -6,2 +5,0 @@",
      "-old 6",
      "-old 7",
      "@@ -10,0 +9,3 @@",
      "+new 9",
      "+new 10",
      "+new 11",
      "diff --git a/server/b.ts b/server/b.ts",
      "--- a/server/b.ts",
      "+++ b/server/b.ts",
      "@@ -1,2 +1,2 @@",
      "--- a/server/b.ts",
      "--- a/server/c.ts",
      "+@@ -1 +1,9 @@ ...",
      "+++ b/server/not-a-file.ts",
      "@@ -9 +9 @@",
      "-old",
      "\\ No newline at end of file",
      "+++ b/server/nor-this.ts",
      "\\ No newline at end of file",
      "diff --git a/server/gone.ts b/server/gone.ts",
      "deleted file mode 100644",
      "--- a/server/gone.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-a",
      "-b",
      "diff --git a/server/less.test.ts b/server/less.test.ts",
      "--- a/server/less.test.ts",
      "+++ b/server/less.test.ts",
      "@@ -3 +2,0 @@",
      "-a",
      "diff --git a/core/new.ts b/core/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/core/new.ts",
      "@@ -0,0 +1,2 @@",
      "+a",
      "+b",
      "diff --git a/core/old.ts b/core/moved.ts",
      "similarity index 100%",
      "rename from core/old.ts",
      "rename to core/moved.ts",
      "diff --git a/server/a b.ts b/server/a b.ts",
      "--- a/server/a b.ts\t",
      "+++ b/server/a b.ts\t",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/server/logo.ts b/server/logo.ts",
      "Binary files a/server/logo.ts and b/server/logo.ts differ",
      "diff --git a/server/notes.md b/server/notes.md",
      "--- a/server/notes.md",
      "+++ b/server/notes.md",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n");
    expect([...changedLines(diff)]).toEqual([
      ["server/a.ts", [[2, 2], [9, 11]]],
      ["server/b.ts", [[1, 2], [9, 9]]],
      ["server/less.test.ts", []],
      ["core/new.ts", [[1, 2]]],
    ]);
  });

  test("an empty diff gives nothing", () => {
    expect(changedLines("").size).toBe(0);
  });
});

const TABLE = ["#!/usr/bin/env bash", "slow_tests=(", "  'server/sim/** server/sim/'", "  'runner/slow.test.ts runner/slow runner/test/fake-slow'", ")", "rest=1", ""].join("\n");

describe("scripts/survivors.ts slowPatterns and isSlow", () => {
  test("a table gives the first word of each entry; a text without it throws", () => {
    expect(slowPatterns(TABLE)).toEqual(["server/sim/**", "runner/slow.test.ts"]);
    expect(() => slowPatterns("slow_tests=(\n)\n")).toThrow("scripts/test.sh has no table slow_tests");
    expect(() => slowPatterns("echo hi\n")).toThrow("scripts/test.sh has no table slow_tests");
  });

  test("the real scripts/test.sh: what is slow and what is not", () => {
    const patterns = slowPatterns(readFileSync(join(ROOT, "scripts/test.sh"), "utf8"));
    for (const f of ["server/sim/sim.test.ts", "scripts/deploy/rollback.test.ts", "runner/devin.test.ts"]) expect(isSlow(patterns, f), f).toBe(true);
    for (const f of ["server/owner.test.ts", "server/simple.test.ts", "runner/runner-lease.test.ts"]) expect(isSlow(patterns, f), f).toBe(false);
  });

  test("a pattern of another form is an error that names it", () => {
    for (const p of ["runner/*.test.ts", "runner/**/x/**"]) {
      expect(() => isSlow(["server/sim/**", p], "server/owner.test.ts"), p).toThrow(p);
    }
  });
});

describe("scripts/survivors.ts planOf and planText", () => {
  const SLOW = ["server/sim/**", "runner/slow.test.ts"];

  test("plants the runs of product files; runs the changed tests and those beside; leaves the slow ones", () => {
    const changed = new Map<string, [number, number][]>([
      ["server/owner.ts", [[3, 4], [10, 10]]],
      ["core/step.ts", [[1, 1]]],
      ["core/step.test.ts", [[5, 6]]],
      ["server/alone.ts", [[2, 2]]],
      ["server/less.ts", []],
      ["server/less.test.ts", []],
      ["server/shrunk.ts", []],
      ["runner/slow.ts", [[7, 7]]],
      ["server/sim/world.test.ts", []],
      ["server/sim/world.ts", [[1, 1]]],
      ["server/gone.test.ts", [[1, 1]]],
    ]);
    const files = new Set(["server/owner.test.ts", "core/step.test.ts", "server/less.test.ts", "server/shrunk.test.ts", "runner/slow.test.ts", "server/sim/world.test.ts"]);
    const p = planOf(changed, SLOW, (f) => files.has(f));
    expect(p).toEqual({
      plant: [
        { file: "core/step.ts", lines: [1, 1] },
        { file: "runner/slow.ts", lines: [7, 7] },
        { file: "server/alone.ts", lines: [2, 2] },
        { file: "server/owner.ts", lines: [3, 4] },
        { file: "server/owner.ts", lines: [10, 10] },
      ],
      tests: ["core/step.test.ts", "server/less.test.ts", "server/owner.test.ts"],
      left: [
        { file: "runner/slow.test.ts", why: "a slow test, left to CI's own run" },
        { file: "server/sim/world.test.ts", why: "a slow test, left to CI's own run" },
      ],
    });
    expect(planText(p)).toBe([
      "plant core/step.ts:1-1",
      "plant runner/slow.ts:7-7",
      "plant server/alone.ts:2-2",
      "plant server/owner.ts:3-4",
      "plant server/owner.ts:10-10",
      "test core/step.test.ts",
      "test server/less.test.ts",
      "test server/owner.test.ts",
      "left runner/slow.test.ts: a slow test, left to CI's own run",
      "left server/sim/world.test.ts: a slow test, left to CI's own run",
      "",
    ].join("\n"));
  });

  test("an empty plan prints nothing", () => {
    const p = planOf(new Map(), SLOW, () => true);
    expect(p).toEqual({ plant: [], tests: [], left: [] });
    expect(planText(p)).toBe("");
  });
});

// A repository whose branch `change` changes line 2 of core/step.ts and adds two lines at its end,
// moves server/old.ts unchanged, adds a slow test and a .md file; main then removes a line of runner/job.ts.
function repository(): string {
  const repo = tempDir("survivors-");
  write(repo, "scripts/test.sh", TABLE);
  write(repo, "core/step.ts", lines(1, 5));
  write(repo, "core/step.test.ts", "test\n");
  write(repo, "server/old.ts", lines(1, 30, "server line "));
  write(repo, "runner/job.ts", lines(1, 5));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "diff.renames", "false");
  git(repo, "config", "diff.interHunkContext", "3");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "checkout", "-q", "-b", "change");
  write(repo, "core/step.ts", "l1\nnew 2\nl3\nl4\nl5\nl6\nl7\n");
  git(repo, "mv", "server/old.ts", "server/moved.ts");
  write(repo, "server/sim/world.test.ts", "test\n");
  write(repo, "notes.md", "notes\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "change");
  git(repo, "checkout", "-q", "main");
  write(repo, "runner/job.ts", "l1\nl2\nl4\nl5\n");
  git(repo, "commit", "-q", "-am", "main");
  git(repo, "checkout", "-q", "change");
  return repo;
}

const EXPECTED = [
  "plant core/step.ts:2-2",
  "plant core/step.ts:6-7",
  "test core/step.test.ts",
  "left server/sim/world.test.ts: a slow test, left to CI's own run",
  "",
].join("\n");

describe("scripts/survivors.ts plan and main in a repository", () => {
  test("the change against where it left main, by plan, by main and as a program", async () => {
    const repo = repository();
    expect(planText(plan(repo, "main"))).toBe(EXPECTED);
    let out = "";
    expect(await main(["--plan", "main"], repo, (t) => (out += t))).toBe(0);
    expect(out).toBe(EXPECTED);
    const r = spawnSync(process.execPath, [join(ROOT, "scripts/survivors.ts"), "--plan", "main"], { cwd: repo, encoding: "utf8", env: GIT_ENV });
    expect({ status: r.status, stdout: r.stdout, stderr: r.stderr }).toEqual({ status: 0, stdout: EXPECTED, stderr: "" });
  });

  test("after main merges the change, the merge against its first parent", () => {
    const repo = repository();
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--no-ff", "-m", "merge", "change");
    expect(planText(plan(repo, "HEAD^1"))).toBe(EXPECTED);
  });

  test("any other call prints the usage and exits 2", async () => {
    for (const argv of [[], ["--plan"], ["--plan", "main", "main"], ["--bogus", "main"], ["--plan", "--bogus"]]) {
      let out = "";
      expect(await main(argv, ROOT, (t) => (out += t)), argv.join(" ")).toBe(2);
      expect(out, argv.join(" ")).toBe(`${USAGE}\n`);
    }
  });
});
