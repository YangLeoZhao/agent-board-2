import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { tempDir } from "../core/test/temp.ts";
import { changedLines, type Clock, isProduct, isSlow, isTest, LIMIT_MS, main, plan, planOf, planText, plant, PLANTED_MAX, slowPatterns, TOOL, USAGE } from "./survivors.ts";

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

// A stand-in for the tool, at core/bin/stryker.js of a directory of its own. It notes what it was given and
// where it runs, writes the events of scenario.json as the tool names them, then `ready`, and ends with the
// scenario's status or stays. At SIGTERM it writes `term`, and ends unless it is deaf.
const STAND_IN = `
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const { join } = require("node:path");
const here = join(__dirname, "..", "..");
const scenario = JSON.parse(fs.readFileSync(join(here, "scenario.json"), "utf8"));
process.on("SIGTERM", () => {
  fs.writeFileSync(join(here, "term"), "");
  if (!scenario.deaf) process.exit(143);
});
const settings = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const child = scenario.child ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }).pid : null;
fs.writeFileSync(join(here, "notes.json"), JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  settings,
  pid: process.pid,
  child,
  head: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  modules: fs.readlinkSync("node_modules"),
  env: { GITHUB_ACTIONS: process.env.GITHUB_ACTIONS ?? null, GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY ?? null, TMPDIR: process.env.TMPDIR ?? null },
}));
const dir = settings.eventReporter.baseDir;
fs.mkdirSync(dir, { recursive: true });
scenario.events.forEach(([name, text], i) => {
  fs.writeFileSync(join(dir, String(i).padStart(5, "0") + "-" + name + ".json"), text.replaceAll("<tree>/", process.cwd() + "/"));
});
process.stdout.write(scenario.output);
fs.writeFileSync(join(here, "ready"), "");
if (scenario.stays) setInterval(() => {}, 1000);
else process.exit(scenario.status);
`;

interface Scenario {
  events: [name: string, text: string][];
  output?: string;
  status?: number;
  stays?: boolean;
  deaf?: boolean;
  limit?: boolean; // the limit of 200, not the clock, is to stop it
  child?: boolean;
}
interface Notes {
  argv: string[];
  cwd: string;
  settings: unknown;
  pid: number;
  child: number | null;
  head: string;
  modules: string;
  env: Record<string, string | null>;
}
type Location = { start: { line: number; column: number }; end: { line: number; column: number } };
type Mutant = { id: string; fileName: string; location: Location; replacement: string; status?: string };

const AUX = "export const twice = (n: number): number => n * 2;\n";
const CALC = "export function calc(a: number, b: number): number {\n  if (a > b && b > 0) return a - b;\n  return a + b * 2;\n}\n";
const LONG = `export const long = "${"x".repeat(109)}";\nexport const pair = [\n    1,   2];\n`;
const MANY = lines(1, 260, "export const v");

// The place of the first `needle` in text, lines and columns from 0, the end after it.
function place(text: string, needle: string): Location {
  const at = text.indexOf(needle);
  if (at === -1) throw new Error(`no ${needle}`);
  const pos = (i: number) => {
    const before = text.slice(0, i).split("\n");
    return { line: before.length - 1, column: before.at(-1)!.length };
  };
  return { start: pos(at), end: pos(at + needle.length) };
}

const mutant = (id: string, file: string, location: Location, replacement: string, status?: string): Mutant => ({
  id, fileName: `<tree>/${file}`, location, replacement, ...(status === undefined ? {} : { status }),
});
const planReady = (mutants: Mutant[]): [string, string] => ["onMutationTestingPlanReady", JSON.stringify({ mutantPlans: mutants.map((m) => ({ plan: "Run", mutant: m })) })];
const tested = (m: Mutant, status: string): [string, string] => ["onMutantTested", JSON.stringify({ ...m, status })];
const DRY_RUN: [string, string] = ["onDryRunCompleted", "{}"];

// A repository whose branch `change` adds lines 2-3 of core/calc.ts and the files core/aux.ts, core/long.ts and core/many.ts.
function changeRepository(): string {
  const repo = tempDir("survivors-");
  write(repo, "scripts/test.sh", TABLE);
  write(repo, "core/calc.ts", "export function calc(a: number, b: number): number {\n  return 0;\n}\n");
  write(repo, "core/calc.test.ts", "test\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "checkout", "-q", "-b", "change");
  write(repo, "core/calc.ts", CALC);
  write(repo, "core/aux.ts", AUX);
  write(repo, "core/long.ts", LONG);
  write(repo, "core/many.ts", MANY);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "change");
  return repo;
}

// Plants with the stand-in in a scenario, on a clock of the test's own: sleep() moves it on by a minute only
// while the stand-in stays, once it is ready, and while it is under the deadline or the stand-in was told to end.
// Where the limit is to stop it, the clock waits until the stand-in has noted that it was told, however late; it
// moves under the deadline by itself only after 1000 looks, so that a plant that never tells it fails and does not hang.
async function planted(scenario: Scenario | null, change?: (repo: string) => void) {
  const repo = changeRepository();
  change?.(repo);
  const tool = tempDir("survivors-tool-");
  if (scenario !== null) {
    write(tool, "core/bin/stryker.js", STAND_IN);
    write(tool, "scenario.json", JSON.stringify({ output: "", status: 0, ...scenario }));
  }
  const tmp = realpathSync(tempDir("survivors-tmp-"));
  vi.stubEnv("TMPDIR", tmp);
  vi.stubEnv("GITHUB_ACTIONS", "true");
  vi.stubEnv("GITHUB_STEP_SUMMARY", join(repo, "summary.md"));
  let now = 1_000_000;
  let looks = 0;
  const deadline = now + LIMIT_MS;
  const clock: Clock = {
    now: () => now,
    sleep: async () => {
      await new Promise((r) => setTimeout(r, 10));
      if (scenario?.stays !== true || !existsSync(join(tool, "ready"))) return;
      const early = now < deadline && (scenario.limit !== true || ++looks > 1000);
      if (early || existsSync(join(tool, "term"))) now += 60_000;
    },
  };
  const outcome = await plant(repo, plan(repo, "main"), deadline, clock, tool);
  const notesFile = join(tool, "notes.json");
  const notes = existsSync(notesFile) ? (JSON.parse(readFileSync(notesFile, "utf8")) as Notes) : null;
  return { outcome, notes, repo, tool, tmp, termed: existsSync(join(tool, "term")), left: readdirSync(tmp) };
}

// Whether a process is alive: one that has ended and waits to be collected is not.
function alive(pid: number): boolean {
  const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  return stat !== "" && !stat.startsWith("Z");
}

describe("scripts/survivors.ts plant", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("every status, each fault word for word and in order, in a clone of HEAD with the settings whole", async () => {
    const m = [
      mutant("1", "core/calc.ts", place(CALC, "a > b"), "a >= b"),
      mutant("2", "core/calc.ts", place(CALC, "&&"), "||"),
      mutant("3", "core/calc.ts", place(CALC, "b > 0"), "b >= 0"),
      mutant("4", "core/calc.ts", place(CALC, "a - b"), "a + b"),
      mutant("5", "core/calc.ts", place(CALC, "a + b * 2"), "a + b / 2"),
      mutant("6", "core/calc.ts", place(CALC, "b * 2"), "b / 2"),
      mutant("7", "core/aux.ts", place(AUX, "n * 2"), "n / 2", "NoCoverage"),
      mutant("8", "core/calc.ts", place(CALC, "{"), "{}"),
      mutant("9", "core/aux.ts", place(AUX, "(n: number)"), "()"),
    ];
    const statuses = ["Killed", "RuntimeError", "CompileError", "Timeout", "Survived", "NoCoverage", null, "Ignored", "Pending"];
    const events = [DRY_RUN, planReady([...m].reverse()), ...m.flatMap((x, i) => (statuses[i] === null ? [] : [tested(x, statuses[i]!)]))];
    const { outcome, notes, repo, tool, tmp, left } = await planted({ events });
    expect(outcome).toEqual({
      faults: [
        { file: "core/aux.ts", line: 1, column: 45, was: "n * 2", now: "n / 2", state: "unrun" },
        { file: "core/calc.ts", line: 2, column: 7, was: "a > b", now: "a >= b", state: "caught" },
        { file: "core/calc.ts", line: 2, column: 13, was: "&&", now: "||", state: "caught" },
        { file: "core/calc.ts", line: 2, column: 16, was: "b > 0", now: "b >= 0", state: "caught" },
        { file: "core/calc.ts", line: 2, column: 30, was: "a - b", now: "a + b", state: "slow" },
        { file: "core/calc.ts", line: 3, column: 10, was: "a + b * 2", now: "a + b / 2", state: "left" },
        { file: "core/calc.ts", line: 3, column: 14, was: "b * 2", now: "b / 2", state: "unrun" },
      ],
      cut: null,
      failed: null,
      seconds: 0,
    });
    expect(notes).not.toBeNull();
    const dir = dirname(notes!.cwd);
    expect(dirname(dir)).toBe(tmp);
    expect(dir).toMatch(/\/survivors-[^/]+$/);
    expect(notes!.argv).toEqual(["run", join(dir, "stryker.json")]);
    expect(notes!.cwd).toBe(join(dir, "tree"));
    expect(notes!.head).toBe(git(repo, "rev-parse", "HEAD").trim());
    expect(notes!.modules).toBe(join(repo, "node_modules"));
    expect(notes!.env).toEqual({ GITHUB_ACTIONS: null, GITHUB_STEP_SUMMARY: null, TMPDIR: tmp });
    expect(notes!.settings).toEqual({
      testRunner: "vitest",
      plugins: [join(tool, "vitest-runner/dist/src/index.js")],
      mutate: ["core/aux.ts:1-1", "core/calc.ts:2-3", "core/long.ts:1-3", "core/many.ts:1-260"],
      testFiles: ["core/calc.test.ts"],
      vitest: { related: false, pool: "forks" },
      disableTypeChecks: false,
      inPlace: true,
      mutator: { excludedMutations: ["StringLiteral", "Regex", "ObjectLiteral"] },
      ignoreStatic: true,
      timeoutFactor: 3,
      timeoutMS: 10_000,
      reporters: ["event-recorder"],
      eventReporter: { baseDir: join(dir, "events") },
      tempDirName: join(dir, "kept"),
      allowConsoleColors: false,
    });
    expect(left).toEqual([]);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  test("a place of 111 characters gives 59 and …; blanks and line ends are one blank; the text is HEAD's", async () => {
    const m = [
      mutant("1", "core/long.ts", place(LONG, `"${"x".repeat(109)}"`), "y"),
      mutant("2", "core/long.ts", place(LONG, "[\n    1,   2]"), "[\n  ]"),
    ];
    const { outcome } = await planted({ events: [planReady(m), tested(m[0]!, "Survived"), tested(m[1]!, "Killed")] }, (repo) => {
      write(repo, "core/long.ts", "export const long = 1;\nexport const pair = 2;\nexport const other = 3;\n");
    });
    expect(outcome.faults).toEqual([
      { file: "core/long.ts", line: 1, column: 21, was: `"${"x".repeat(58)}…`, now: "y", state: "left" },
      { file: "core/long.ts", line: 2, column: 21, was: "[ 1, 2]", now: "[ ]", state: "caught" },
    ]);
    expect(outcome.faults[0]!.was).toHaveLength(60);
  });

  const STOPPED = [
    mutant("1", "core/calc.ts", place(CALC, "a > b"), "a >= b"),
    mutant("2", "core/calc.ts", place(CALC, "b > 0"), "b >= 0"),
    mutant("3", "core/calc.ts", place(CALC, "a - b"), "a + b"),
    mutant("4", "core/calc.ts", place(CALC, "{"), "{}", "Ignored"),
  ];
  const STOPPED_EVENTS: [string, string][] = [
    DRY_RUN,
    planReady(STOPPED),
    tested(STOPPED[0]!, "Killed"),
    tested(STOPPED[1]!, "Survived"),
    ["onMutantTested", JSON.stringify({ ...STOPPED[2], status: "Killed" }).slice(0, 30)],
  ];

  for (const deaf of [false, true]) {
    test(`a stand-in that stays${deaf ? ", deaf to SIGTERM," : ""} is stopped at the deadline, with its child`, async () => {
      const { outcome, notes, termed, left } = await planted({ events: STOPPED_EVENTS, stays: true, child: true, deaf });
      expect(outcome.faults.map((f) => [f.line, f.column, f.state])).toEqual([[2, 7, "caught"], [2, 16, "left"], [2, 30, "untried"]]);
      expect(outcome.cut).toBe("time");
      expect(outcome.failed).toBeNull();
      expect(outcome.seconds).toBeGreaterThanOrEqual(300);
      expect(termed).toBe(true);
      expect(notes!.child).toEqual(expect.any(Number));
      await vi.waitFor(() => {
        expect(alive(notes!.pid)).toBe(false);
        expect(alive(notes!.child!)).toBe(false);
      });
      expect(left).toEqual([]);
    });
  }

  const MANY_MUTANTS = Array.from({ length: 260 }, (_, i) =>
    mutant(String(i + 1), "core/many.ts", place(MANY, `export const v${i + 1}\n`), `v${i + 1}x`, i < 10 ? "NoCoverage" : undefined),
  );
  const MANY_EVENTS: [string, string][] = [
    DRY_RUN,
    planReady([...MANY_MUTANTS].reverse()),
    ...MANY_MUTANTS.slice(10, 250).map((m, i) => tested(m, i % 2 === 0 ? "Killed" : "Survived")),
  ];

  for (const stays of [true, false]) {
    test(`past ${PLANTED_MAX} faults tried the rest are untried, the tool ${stays ? "staying and told to end" : "ending by itself"}`, async () => {
      const { outcome, termed, left } = await planted({ events: MANY_EVENTS, stays, limit: true });
      const count = (s: string) => outcome.faults.filter((f) => f.state === s).length;
      expect([count("unrun"), count("caught"), count("left"), count("untried")]).toEqual([10, 100, 100, 50]);
      expect(outcome.faults.findIndex((f) => f.state === "untried")).toBe(210);
      expect(outcome.faults[210]).toMatchObject({ file: "core/many.ts", line: 211, column: 1, was: "export const v211 ", now: "v211x" });
      expect(outcome.cut).toBe("limit");
      expect(outcome.failed).toBeNull();
      expect(outcome.seconds).toBeLessThan(300);
      expect(termed).toBe(stays);
      expect(left).toEqual([]);
    });
  }

  test("a tool that ends by itself with one result of two leaves the other untried", async () => {
    const m = STOPPED.slice(0, 2);
    const { outcome } = await planted({ events: [planReady(m), tested(m[0]!, "Killed")], status: 0 });
    expect(outcome).toEqual({
      faults: [
        { file: "core/calc.ts", line: 2, column: 7, was: "a > b", now: "a >= b", state: "caught" },
        { file: "core/calc.ts", line: 2, column: 16, was: "b > 0", now: "b >= 0", state: "untried" },
      ],
      cut: "ended",
      failed: null,
      seconds: 0,
    });
  });

  test("with no plan: a test that fails the first run, a status, the deadline, and a tool that is not there", async () => {
    const output = [
      "12:00:00 (1) INFO DryRunExecutor Starting initial test run.",
      "12:00:01 (1) ERROR DryRunExecutor One or more tests failed in the initial test run:",
      "\tcore/calc.test.ts > calc adds",
      "\t\tAssertionError: expected 3 to be 4",
      "\tcore/calc.test.ts > calc   subtracts, with a name long enough that it is cut short at sixty",
      "\t\tAssertionError: expected 1 to be 2",
      "\tcore/aux.test.ts > twice",
      "12:00:01 (1) ERROR Stryker There were failed tests in the initial test run.",
      "",
    ].join("\n");
    expect((await planted({ events: [DRY_RUN], output, status: 1 })).outcome).toEqual({
      faults: [],
      cut: null,
      failed: "with no fault planted, a test fails in a clone of the change: core/calc.test.ts > calc adds; core/calc.test.ts > calc subtracts, with a name long enough…",
      seconds: 0,
    });
    expect((await planted({ events: [], output: "something else\n", status: 3 })).outcome).toEqual({ faults: [], cut: null, failed: "the tool ended with status 3", seconds: 0 });
    const stayed = await planted({ events: [DRY_RUN, ["onMutationTestingPlanReady", "{\"mutantPl"]], stays: true });
    expect(stayed.outcome).toMatchObject({ faults: [], cut: null, failed: "the time ended before a fault was planted" });
    expect(stayed.outcome.seconds).toBeGreaterThanOrEqual(300);
    expect(stayed.left).toEqual([]);
    const missing = await planted(null);
    expect(missing.outcome).toEqual({ faults: [], cut: null, failed: "the tool is not installed: run `npm ci` in scripts/survivors", seconds: 0 });
    expect(missing.notes).toBeNull();
    expect(missing.left).toEqual([]);
  });

  test("the tool's own package, scripts/survivors: two packages of one version, legacy peers, a lock from the registry", () => {
    const dir = join(ROOT, "scripts/survivors");
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string; private: boolean; devDependencies: Record<string, string> };
    expect(pkg.name).toBe("survivors-tool");
    expect(pkg.private).toBe(true);
    expect(Object.keys(pkg.devDependencies).sort()).toEqual(["@stryker-mutator/core", "@stryker-mutator/vitest-runner"]);
    const versions = new Set(Object.values(pkg.devDependencies));
    expect(versions.size).toBe(1);
    expect([...versions][0]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(readFileSync(join(dir, ".npmrc"), "utf8")).toBe("legacy-peer-deps=true\n");
    const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8")) as {
      packages: Record<string, { devDependencies?: Record<string, string>; resolved?: string; integrity?: string }>;
    };
    expect(lock.packages[""]!.devDependencies).toEqual(pkg.devDependencies);
    const installed = Object.entries(lock.packages).filter(([path]) => path !== "");
    expect(installed.length).toBeGreaterThan(50);
    for (const [path, entry] of installed) {
      expect(entry.resolved, path).toMatch(/^https:\/\/registry\.npmjs\.org\//);
      expect(entry.integrity, path).toMatch(/^sha512-/);
      expect(["vitest", "vite", "typescript"], path).not.toContain(path.split("node_modules/").at(-1));
    }
    expect(readFileSync(join(ROOT, ".gitignore"), "utf8").split("\n")).toContain("node_modules/");
    expect(TOOL).toBe("scripts/survivors/node_modules/@stryker-mutator");
  });
});
