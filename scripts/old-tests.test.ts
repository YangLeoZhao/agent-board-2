import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { tempDir } from "../core/test/temp.ts";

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

const TEST_A = (expected: number, extra = "") => `import { expect, test } from "vitest";
import { a } from "./a.ts";
${extra}test("a is right", () => {
  expect(a).toBe(${expected});
});
`;

function write(repo: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
}

// A repository whose main holds src/a.ts and its test, and any other files given, on a branch
// `change` for the test to commit to.
function makeScratchRepo(files: Record<string, string> = {}, prefix = "old-tests-"): string {
  const repo = tempDir(prefix);
  mkdirSync(join(repo, "scripts"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"));
  copyFileSync(join(ROOT, "scripts", "old-tests.ts"), join(repo, "scripts", "old-tests.ts"));
  write(repo, {
    "package.json": JSON.stringify({ name: "scratch", private: true, type: "module" }) + "\n",
    ".gitignore": "node_modules\n",
    "src/a.ts": "export const a = 1;\n",
    "src/a.test.ts": TEST_A(1),
    ...files,
  });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "checkout", "-q", "-b", "change");
  return repo;
}

function commit(repo: string, message: string): void {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
}

// The run left nothing behind: not in the checkout, not among its worktrees, not in the temporary directory.
function expectNothingLeft(repo: string, tmp: string): void {
  expect(git(repo, "status", "--porcelain", "--ignored", "--untracked-files=all")).toBe("!! node_modules\n");
  expect(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  expect(readdirSync(tmp)).toEqual([]);
}

function run(repo: string, args: string[] = [], base = "main", { script = "scripts/old-tests.ts", actions = "" } = {}) {
  const tmp = tempDir("old-tests-tmp-");
  const res = spawnSync("node", [script, ...args, base], {
    cwd: repo, encoding: "utf8", env: { ...GIT_ENV, GITHUB_ACTIONS: actions, TMPDIR: tmp },
  });
  expectNothingLeft(repo, tmp);
  return { ...res, out: res.stdout + res.stderr };
}

const DECLARE = "old-tests: only the ticket's author can declare";
const SKIP_A = (t: string) => t.replace('"a is right", ', '"a is right", { skip: true }, ');
const TRIVIAL = 'test("trivial", () => {});\n';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The directory a dead run left, with a worktree `old` of the repository in it and, if given, its
// record of vitest.
function deadRun(repo: string, vitest?: unknown): string {
  const dir = join(realpathSync(tempDir("old-tests-tmp-")), `old-tests-${spawnSync("true").pid!}-abcdef`);
  git(repo, "worktree", "add", "-q", "--detach", join(dir, "old"), "HEAD");
  if (vitest !== undefined) writeFileSync(join(dir, "vitest.json"), JSON.stringify(vitest));
  return dir;
}

// A process group whose member writes a growing number to a mark file for as long as it runs; its
// leader waits for it, or has ended. Whether it still runs is seen in the mark, not in the pid: in
// a container an ended process can stay listed. The member runs for about a minute at most, so
// one a killed test run leaves behind ends by itself.
async function group(leader: "waits" | "ended") {
  const mark = join(tempDir("old-tests-mark-"), "n");
  const child = spawn("sh", ["-c", `(n=0; while [ $n -lt 1200 ]; do n=$((n+1)); echo $n > "$0"; sleep 0.05; done) & ${leader === "waits" ? "wait" : ""}`, mark], { detached: true, stdio: "ignore" });
  const pid = child.pid!;
  const end = () => { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } };
  let exited = false;
  child.on("exit", () => { exited = true; });
  try {
    for (let i = 0; i < 300 && !(existsSync(mark) && (leader === "waits" || exited)); i++) await sleep(100);
    expect(existsSync(mark)).toBe(true);
    if (leader === "ended") expect(exited).toBe(true);
  } catch (error) {
    end();
    throw error;
  }
  return {
    pid,
    changes: async () => {
      const n = readFileSync(mark, "utf8");
      await sleep(500);
      return readFileSync(mark, "utf8") !== n;
    },
    end,
  };
}

// The start time ps gives for a process, as the script reads it.
function startOf(pid: number): string {
  return spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).stdout.trim();
}

// Runs the script with a stand-in for process.kill that delivers only the question whether a
// process lives and writes every other call down; what it wrote, after a first line `on`.
function runRecordingKills(repo: string): string {
  const dir = tempDir("old-tests-kill-");
  const log = join(dir, "log");
  writeFileSync(join(dir, "kill.mjs"), `import { appendFileSync } from "node:fs";
const real = process.kill.bind(process);
process.kill = (pid, signal) => {
  if (signal === 0) return real(pid, 0);
  appendFileSync(process.env.KILL_LOG, pid + " " + signal + "\\n");
  return true;
};
appendFileSync(process.env.KILL_LOG, "on\\n");
`);
  const tmp = tempDir("old-tests-tmp-");
  const r = spawnSync("node", ["--import", pathToFileURL(join(dir, "kill.mjs")).href, "scripts/old-tests.ts", "main"], {
    cwd: repo, encoding: "utf8", env: { ...GIT_ENV, GITHUB_ACTIONS: "", TMPDIR: tmp, KILL_LOG: log },
  });
  expect(r.status).toBe(0);
  expectNothingLeft(repo, tmp);
  return readFileSync(log, "utf8");
}

describe("scripts/old-tests.ts", () => {
  test("code broken and the assertion changed to match: exit 1, the file and its test are named", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(2));
    commit(repo, "break a");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/a.test.ts: its old version fails: a is right");
    expect(r.out).toContain(DECLARE);
  }, 60_000);

  test("the same, declared in a commit message: exit 0", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(2));
    commit(repo, "break a\n\nChanges test: src/a.test.ts");
    const r = run(repo);
    expect(r.status).toBe(0);
    expect(r.out).toContain("old-tests: src/a.test.ts: declared, left out");
    expect(r.out).not.toContain(DECLARE);
  }, 60_000);

  test("a declaration names the path exactly, not a prefix of it", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(2));
    commit(repo, "break a\n\nChanges test: src/a.test\nChanges test: src/");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/a.test.ts: its old version fails: a is right");
  }, 60_000);

  test("the same with --report: exit 0, and the file is still named", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(2));
    commit(repo, "break a");
    const r = run(repo, ["--report"]);
    expect(r.status).toBe(0);
    expect(r.out).toContain("old-tests: src/a.test.ts: its old version fails: a is right (--report: not counted)");
  }, 60_000);

  test("code broken and the test file deleted: exit 1", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    rmSync(join(repo, "src", "a.test.ts"));
    commit(repo, "break a");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/a.test.ts: its old version fails: a is right");
  }, 60_000);

  test("the test file deleted and the code sound: exit 0", () => {
    const repo = makeScratchRepo();
    rmSync(join(repo, "src", "a.test.ts"));
    commit(repo, "drop the test");
    const r = run(repo);
    expect(r.status).toBe(0);
    expect(r.out).toContain("1 old versions to run");
    expect(r.out).not.toContain(DECLARE);
  }, 60_000);

  test("a test.skip added to an existing file: exit 1, and with --report exit 0 and still named", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(1, 'test.skip("off", () => {});\n'));
    commit(repo, "skip");
    const plain = run(repo);
    expect(plain.status).toBe(1);
    expect(plain.out).toContain("old-tests: src/a.test.ts: turns off 1 more tests");
    const report = run(repo, ["--report"]);
    expect(report.status).toBe(0);
    expect(report.out).toContain("old-tests: src/a.test.ts: turns off 1 more tests");
    expect(report.out).toContain("(--report: not counted)");
  }, 60_000);

  test("a test.todo in a new file: exit 1", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "b.test.ts"), 'import { test } from "vitest";\ntest.todo("later");\n');
    commit(repo, "todo");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/b.test.ts: turns off 1 more tests");
  }, 60_000);

  test("a .skip( in a comment and in a string does not count: exit 0", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(1, '// test.skip("off", () => {});\nconst s = "it.skip(";\nexport { s };\n'));
    commit(repo, "comment");
    const r = run(repo);
    expect(r.status).toBe(0);
    expect(r.out).not.toContain(DECLARE);
  }, 60_000);

  test("skips already in the old version are not counted again: exit 0", () => {
    const repo = makeScratchRepo({ "src/a.test.ts": TEST_A(1, 'test.skip("off", () => {});\n') });
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(1, 'test.skip("off", () => {});\ntest("more", () => {});\n'));
    commit(repo, "another test");
    const r = run(repo);
    expect(r.status).toBe(0);
    expect(r.out).not.toContain(DECLARE);
  }, 60_000);

  // Each turns "a is right" off in a way the text search does not see; only the count of tests run does.
  const ALIAS = (line: string) => `import { expect, test as vitest } from "vitest";
import { a } from "./a.ts";
${line}
test("a is right", () => {
  expect(a).toBe(1);
});
`;
  test.each([
    { how: "test imported under another name", before: ALIAS("const test = vitest;"), after: ALIAS("const test = vitest.skip;") },
    { how: "the options form", before: TEST_A(1), after: TEST_A(1).replace('"a is right", ', '"a is right", { skip: true }, ') },
    { how: "ctx.skip() in the test", before: TEST_A(1), after: TEST_A(1).replace("() => {", "(ctx) => {\n  ctx.skip();") },
    { how: "a destructured skip", before: TEST_A(1), after: TEST_A(1).replace('test("a is right"', 'const { skip } = test;\nskip("a is right"') },
    {
      how: "one skipped test swapped for another",
      before: TEST_A(1, 'test.skip("later", () => {});\n'),
      after: TEST_A(1).replace('test("a is right"', 'test.skip("a is right"'),
    },
  ])("fewer tests run through $how: exit 1", ({ before, after }) => {
    const repo = makeScratchRepo({ "src/a.test.ts": before });
    writeFileSync(join(repo, "src", "a.test.ts"), after);
    commit(repo, "turn a test off");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/a.test.ts: fewer of its tests ran: 1 in its old version, 0 now (no longer run: a is right)");
    expect(r.out).not.toContain("turns off");
  }, 60_000);

  test("fewer tests run, declared in a commit message: exit 0", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(1).replace('"a is right", ', '"a is right", { skip: true }, '));
    commit(repo, "turn a test off\n\nChanges test: src/a.test.ts");
    const r = run(repo);
    expect(r.status).toBe(0);
    expect(r.out).not.toContain("fewer of its tests ran");
  }, 60_000);

  test("a test turned off and a trivial one added: exit 1, the test is named", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.test.ts"), SKIP_A(TEST_A(1, TRIVIAL)));
    commit(repo, "swap a test");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/a.test.ts: tests of its old version no longer run: a is right");
  }, 60_000);

  test("one of two tests of the same name turned off and a trivial one added: exit 1", () => {
    const twice = TEST_A(1, 'test("a is right", () => {});\n');
    const repo = makeScratchRepo({ "src/a.test.ts": twice });
    writeFileSync(join(repo, "src", "a.test.ts"), SKIP_A(TEST_A(1, 'test("a is right", () => {});\n' + TRIVIAL)));
    commit(repo, "swap a test");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/a.test.ts: tests of its old version no longer run: a is right");
  }, 60_000);

  test("a test file moved with a test turned off: exit 1, the new path is named", () => {
    const repo = makeScratchRepo();
    rmSync(join(repo, "src", "a.test.ts"));
    writeFileSync(join(repo, "src", "c.test.ts"), SKIP_A(TEST_A(1)));
    commit(repo, "move the test");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/c.test.ts: fewer of its tests ran: 1 in its old version, 0 now (no longer run: a is right)");
  }, 60_000);

  test("a test turned off and two trivial ones added, so that more tests run: exit 1, the test is named", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.test.ts"), SKIP_A(TEST_A(1, TRIVIAL + 'test("trivial too", () => {});\n')));
    commit(repo, "swap a test for two");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/a.test.ts: tests of its old version no longer run: a is right");
  }, 60_000);

  // Declaring the old path leaves the deleted file out, and the new one alone is never compared.
  test("a test file moved with a test turned off, only the old path declared: exit 0", () => {
    const repo = makeScratchRepo();
    rmSync(join(repo, "src", "a.test.ts"));
    writeFileSync(join(repo, "src", "c.test.ts"), SKIP_A(TEST_A(1)));
    commit(repo, "move the test\n\nChanges test: src/a.test.ts");
    const r = run(repo);
    expect(r.status).toBe(0);
    expect(r.out).toContain("old-tests: src/a.test.ts: declared, left out");
    expect(r.out).toContain("0 old versions to run");
    expect(r.out).not.toContain(DECLARE);
  }, 60_000);

  test("a test file moved and unchanged: exit 0", () => {
    const repo = makeScratchRepo();
    git(repo, "mv", "src/a.test.ts", "src/c.test.ts");
    commit(repo, "move the test");
    const r = run(repo);
    expect(r.status).toBe(0);
    expect(r.out).not.toContain(DECLARE);
  }, 60_000);

  test("a test file moved with a test turned off, the new path declared: exit 0", () => {
    const repo = makeScratchRepo();
    rmSync(join(repo, "src", "a.test.ts"));
    writeFileSync(join(repo, "src", "c.test.ts"), SKIP_A(TEST_A(1)));
    commit(repo, "move the test\n\nChanges test: src/c.test.ts");
    const r = run(repo);
    expect(r.status).toBe(0);
    expect(r.out).not.toContain(DECLARE);
  }, 60_000);

  test("a new version that ends vitest before its report: exit 1", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.test.ts"), 'process.kill(process.ppid, "SIGKILL");\n' + TEST_A(1));
    commit(repo, "kill vitest");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("left no report of the new versions");
  }, 60_000);

  test("started through a symbolic link to the checkout: it still runs, exit 1", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(2));
    commit(repo, "break a");
    const link = join(tempDir("old-tests-link-"), "repo");
    symlinkSync(repo, link);
    const r = run(repo, [], "main", { script: join(link, "scripts", "old-tests.ts") });
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/a.test.ts: its old version fails: a is right");
  }, 60_000);

  test("with GITHUB_ACTIONS=true a finding is an annotation on its file", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(2));
    commit(repo, "break a");
    const plain = run(repo, [], "main", { actions: "true" });
    expect(plain.status).toBe(1);
    expect(plain.out).toContain("\n::error file=src/a.test.ts::src/a.test.ts: its old version fails: a is right\n");
    const report = run(repo, ["--report"], "main", { actions: "true" });
    expect(report.status).toBe(0);
    expect(report.out).toContain("\n::warning file=src/a.test.ts::src/a.test.ts: its old version fails: a is right\n");
  }, 60_000);

  test("a path with a comma and a colon is escaped in the annotation's file", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "b,c:d.test.ts"), 'import { test } from "vitest";\ntest.todo("later");\n');
    commit(repo, "todo");
    const r = run(repo, [], "main", { actions: "true" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("\n::error file=src/b%2Cc%3Ad.test.ts::src/b,c:d.test.ts: turns off 1 more tests");
  }, 60_000);

  test("an error of the script's own: exit 2", () => {
    const repo = makeScratchRepo();
    rmSync(join(repo, "src", "a.test.ts"));
    commit(repo, "drop the test");
    // A stand-in for vitest whose report the script cannot read: assertionResults is not a list.
    rmSync(join(repo, "node_modules"));
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    symlinkSync(join(ROOT, "node_modules", "vitest"), join(repo, "node_modules", "vitest"));
    const report = { testResults: [{ name: "src/a.test.ts", status: "failed", assertionResults: {} }] };
    writeFileSync(join(repo, "node_modules", ".bin", "vitest"), `#!/usr/bin/env node
const out = process.argv.find((a) => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);
process.getBuiltinModule("node:fs").writeFileSync(out, ${JSON.stringify(JSON.stringify(report))});
process.exit(1);
`);
    chmodSync(join(repo, "node_modules", ".bin", "vitest"), 0o755);
    const tmp = tempDir("old-tests-tmp-");
    const r = spawnSync("node", ["scripts/old-tests.ts", "main"], { cwd: repo, encoding: "utf8", env: { ...GIT_ENV, TMPDIR: tmp } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("TypeError");
    expect(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(readdirSync(tmp)).toEqual([]);
  }, 60_000);

  test("an old version that does not load is named: exit 1", () => {
    const repo = makeScratchRepo();
    rmSync(join(repo, "src", "a.ts"));
    writeFileSync(join(repo, "src", "b.ts"), "export const a = 1;\n");
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(1).replace("./a.ts", "./b.ts"));
    commit(repo, "rename a");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/a.test.ts: its old version did not load: ");
  }, 60_000);

  test("an old version vitest does not run is named: exit 1", () => {
    const repo = makeScratchRepo({ "src/b.test.ts": TEST_A(1) });
    rmSync(join(repo, "src", "a.test.ts"));
    rmSync(join(repo, "src", "b.test.ts"));
    writeFileSync(join(repo, "vitest.config.ts"), 'export default { test: { exclude: ["**/node_modules/**", "src/b.test.ts"] } };\n');
    commit(repo, "drop the tests");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/b.test.ts: its old version did not run");
    expect(r.out).not.toContain("old-tests: src/a.test.ts:");
  }, 60_000);

  test("vitest leaving no report is a failed old version: exit 1", () => {
    const repo = makeScratchRepo();
    rmSync(join(repo, "src", "a.test.ts"));
    writeFileSync(join(repo, "vitest.config.ts"), 'throw new Error("no config");\n');
    commit(repo, "drop the test");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/a.test.ts: vitest exited 1 and left no report of the old versions");
  }, 60_000);

  test("vitest exiting non-zero with no failed file is a failed old version: exit 1", () => {
    const repo = makeScratchRepo();
    rmSync(join(repo, "src", "a.test.ts"));
    write(repo, {
      "vitest.config.ts": 'export default { test: { globalSetup: "./setup.ts" } };\n',
      "setup.ts": 'export function teardown() { throw new Error("teardown"); }\n',
    });
    commit(repo, "drop the test");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/a.test.ts: vitest exited 1 on the old versions and named no failed file");
  }, 60_000);

  test("the merge base is used, not the base itself: what main gained since does not count", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "README"), "change\n");
    commit(repo, "readme");
    git(repo, "checkout", "-q", "main");
    write(repo, { "src/c.ts": "export const c = 1;\n", "src/c.test.ts": TEST_A(1).replace("./a.ts", "./c.ts").replace("{ a }", "{ c as a }") });
    commit(repo, "c on main");
    git(repo, "checkout", "-q", "change");
    const r = run(repo);
    expect(r.status).toBe(0);
    expect(r.out).toContain("0 test files changed");
  }, 60_000);

  test("a checkout that is not clean: exit 2, and the change is left as it was", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    const r = spawnSync("node", ["scripts/old-tests.ts", "main"], { cwd: repo, encoding: "utf8", env: GIT_ENV });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("old-tests: the checkout is not clean");
    expect(readFileSync(join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 2;\n");
  }, 60_000);

  test("no merge base: exit 2 with a one-line message, also with --report", () => {
    const repo = makeScratchRepo();
    git(repo, "checkout", "-q", "--orphan", "other");
    commit(repo, "unrelated");
    git(repo, "checkout", "-q", "change");
    for (const args of [[], ["--report"]]) {
      const r = run(repo, args, "other");
      expect(r.status).toBe(2);
      expect(r.out.trim()).toBe("old-tests: no merge base of other and HEAD");
    }
  }, 60_000);

  test("a test file that does not parse: exit 2 with a one-line message", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(1) + "test(\n");
    commit(repo, "broken syntax");
    const r = run(repo);
    expect(r.status).toBe(2);
    expect(r.out).toMatch(/^old-tests: src\/a\.test\.ts at HEAD does not parse: .+\n$/);
  }, 60_000);

  test("a test file that does not parse: the message has the parser's reason", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(1) + "test(\n");
    commit(repo, "broken syntax");
    const r = run(repo);
    expect(r.status).toBe(2);
    expect(r.out).toContain("does not parse: Parse failed with 1 error: Expected `)`");
  }, 60_000);

  test("a checkout whose path holds a space: the old version still runs", () => {
    const repo = makeScratchRepo({}, "old tests ");
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(2));
    commit(repo, "break a");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/a.test.ts: its old version fails: a is right");
  }, 60_000);

  test("files the old and new versions write stay out of the checkout", () => {
    const writes = TEST_A(1, `import { mkdirSync, writeFileSync } from "node:fs";
writeFileSync(new URL("./written.txt", import.meta.url), "x");
mkdirSync(new URL("./__snapshots__/", import.meta.url), { recursive: true });
writeFileSync(new URL("./__snapshots__/written.txt", import.meta.url), "x");
`);
    const repo = makeScratchRepo({ "src/a.test.ts": writes });
    writeFileSync(join(repo, "src", "a.test.ts"), writes + "// changed\n");
    commit(repo, "comment");
    const r = run(repo);
    expect(r.status).toBe(0);
    expect(r.out).toContain("1 old versions to run");
  }, 60_000);

  test("a deleted test whose path is now a directory is named, and the others still run", () => {
    const repo = makeScratchRepo({ "src/x.test.ts": TEST_A(1) });
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    rmSync(join(repo, "src", "a.test.ts"));
    rmSync(join(repo, "src", "x.test.ts"));
    write(repo, { "src/x.test.ts/keep.ts": "export {};\n" });
    commit(repo, "x is a directory");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/x.test.ts: its old version could not be put in place: src/x.test.ts is now a directory");
    expect(r.out).toContain("old-tests: src/a.test.ts: its old version fails: a is right");
  }, 60_000);

  test("a test directory replaced by a link to a directory outside: nothing is written through it", () => {
    const outside = tempDir("old-tests-outside-");
    writeFileSync(join(outside, "a.test.ts"), "outside\n");
    const repo = makeScratchRepo({ "src/t/a.test.ts": TEST_A(1).replace("./a.ts", "../a.ts") });
    rmSync(join(repo, "src", "t"), { recursive: true });
    symlinkSync(outside, join(repo, "src", "t"));
    commit(repo, "link t");
    const r = run(repo);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/t/a.test.ts: its old version could not be put in place: src/t is now a symbolic link");
    expect(readdirSync(outside)).toEqual(["a.test.ts"]);
    expect(readFileSync(join(outside, "a.test.ts"), "utf8")).toBe("outside\n");
  }, 60_000);

  test("a file the old and new versions write directly in node_modules stays out of the checkout's", () => {
    const name = `old-tests-written-${process.pid}`;
    const writes = TEST_A(1, `import { writeFileSync } from "node:fs";
writeFileSync(new URL("../node_modules/${name}", import.meta.url), "x");
`);
    const repo = makeScratchRepo({ "src/a.test.ts": writes });
    writeFileSync(join(repo, "src", "a.test.ts"), writes + "// changed\n");
    commit(repo, "comment");
    try {
      const r = run(repo);
      expect(r.status).toBe(0);
      expect(r.out).toContain("1 old versions to run");
      expect(existsSync(join(ROOT, "node_modules", name))).toBe(false);
    } finally {
      // The scratch repository's node_modules is a link to this one's.
      rmSync(join(ROOT, "node_modules", name), { force: true });
    }
  }, 60_000);

  // .bin and each @scope are directories of the worktree's own, so neither a file added to them nor
  // an npm install there reaches the checkout's; other dot entries are left out.
  test("a test that adds to and removes from .bin, an @scope and a dot entry leaves the checkout's node_modules as it was", () => {
    const changes = TEST_A(1, `import { mkdirSync, rmSync, writeFileSync } from "node:fs";
const modules = new URL("../node_modules/", import.meta.url);
mkdirSync(new URL(".dot/", modules), { recursive: true });
for (const d of [".dot", ".bin", "@own"]) writeFileSync(new URL(\`\${d}/added\`, modules), "x");
rmSync(new URL("@own/pkg", modules), { recursive: true });
`);
    const repo = makeScratchRepo({ "src/a.test.ts": changes });
    writeFileSync(join(repo, "src", "a.test.ts"), changes + "// changed\n");
    commit(repo, "comment");
    const modules = join(repo, "node_modules");
    rmSync(modules);
    mkdirSync(join(modules, ".bin"), { recursive: true });
    mkdirSync(join(modules, ".dot"));
    mkdirSync(join(modules, "@own", "pkg"), { recursive: true });
    writeFileSync(join(modules, "@own", "pkg", "index.js"), "export {};\n");
    symlinkSync(join(ROOT, "node_modules", ".bin", "vitest"), join(modules, ".bin", "vitest"));
    symlinkSync(join(ROOT, "node_modules", "vitest"), join(modules, "vitest"));
    const tmp = tempDir("old-tests-tmp-");
    const r = spawnSync("node", ["scripts/old-tests.ts", "main"], { cwd: repo, encoding: "utf8", env: { ...GIT_ENV, TMPDIR: tmp } });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("1 old versions to run");
    for (const d of ["", ".dot", ".bin", "@own"]) expect(existsSync(join(modules, d, "added"))).toBe(false);
    expect(existsSync(join(modules, "@own", "pkg", "index.js"))).toBe(true);
    expect(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(readdirSync(tmp)).toEqual([]);
  }, 60_000);

  test("a worktree of a run still alive is left alone", () => {
    const repo = makeScratchRepo();
    const dir = join(realpathSync(tempDir("old-tests-tmp-")), `old-tests-${process.pid}-abcdef`, "old");
    git(repo, "worktree", "add", "-q", "--detach", dir, "HEAD");
    try {
      const r = spawnSync("node", ["scripts/old-tests.ts", "main"], { cwd: repo, encoding: "utf8", env: { ...GIT_ENV, TMPDIR: tempDir("old-tests-tmp-") } });
      expect(r.status).toBe(0);
      expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${dir}\n`);
      expect(existsSync(join(dir, "src", "a.ts"))).toBe(true);
    } finally {
      git(repo, "worktree", "remove", "--force", "--force", dir);
    }
  }, 60_000);

  test("a worktree of a dead run the next one runs inside is left alone", () => {
    const repo = makeScratchRepo();
    const dead = spawnSync("true").pid!;
    const dir = join(realpathSync(tempDir("old-tests-tmp-")), `old-tests-${dead}-abcdef`, "old");
    git(repo, "worktree", "add", "-q", "--detach", dir, "HEAD");
    try {
      const r = spawnSync("node", [join(repo, "scripts", "old-tests.ts"), "main"], { cwd: dir, encoding: "utf8", env: { ...GIT_ENV, TMPDIR: tempDir("old-tests-tmp-") } });
      expect(r.status).toBe(0);
      expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${dir}\n`);
      expect(existsSync(join(dir, "src", "a.ts"))).toBe(true);
    } finally {
      git(repo, "worktree", "remove", "--force", "--force", dir);
    }
  }, 60_000);

  test("the directories of two dead runs are both removed by one run", () => {
    const repo = makeScratchRepo();
    const dead = spawnSync("true").pid!;
    const base = realpathSync(tempDir("old-tests-tmp-"));
    const dirs = ["aaaaaa", "bbbbbb"].map((s) => join(base, `old-tests-${dead}-${s}`, "old"));
    for (const d of dirs) git(repo, "worktree", "add", "-q", "--detach", d, "HEAD");
    const r = run(repo);
    expect(r.status).toBe(0);
    for (const d of dirs) expect(existsSync(dirname(d))).toBe(false);
  }, 60_000);

  test("worktrees not named as a dead run's are left alone", () => {
    const repo = makeScratchRepo();
    const dead = spawnSync("true").pid!;
    const base = realpathSync(tempDir("old-tests-tmp-"));
    // Asking about the first id fails, but not with ESRCH.
    const dirs = ["old-tests-99999999999-abcdef", `old-tests-${dead}-abcdef-mine`, `my-${dead}-abcdef`].map((n) => join(base, n, "old"));
    for (const d of dirs) git(repo, "worktree", "add", "-q", "--detach", d, "HEAD");
    try {
      const r = spawnSync("node", ["scripts/old-tests.ts", "main"], { cwd: repo, encoding: "utf8", env: { ...GIT_ENV, TMPDIR: tempDir("old-tests-tmp-") } });
      expect(r.status).toBe(0);
      const list = git(repo, "worktree", "list", "--porcelain");
      for (const d of dirs) {
        expect(list).toContain(`worktree ${d}\n`);
        expect(existsSync(join(d, "src", "a.ts"))).toBe(true);
      }
    } finally {
      for (const d of dirs) git(repo, "worktree", "remove", "--force", "--force", d);
    }
  }, 60_000);

  test("a vitest a dead run recorded is not ended when its start time differs", async () => {
    const repo = makeScratchRepo();
    const dead = spawnSync("true").pid!;
    const dir = join(realpathSync(tempDir("old-tests-tmp-")), `old-tests-${dead}-abcdef`);
    git(repo, "worktree", "add", "-q", "--detach", join(dir, "old"), "HEAD");
    const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    let exited = false;
    other.on("exit", () => { exited = true; });
    try {
      writeFileSync(join(dir, "vitest.json"), JSON.stringify({ pid: other.pid, start: "Mon Jan  1 00:00:00 2001" }));
      const r = run(repo);
      expect(r.status).toBe(0);
      expect(existsSync(dir)).toBe(false);
      await new Promise((done) => setTimeout(done, 200));
      expect(exited).toBe(false);
    } finally {
      other.kill("SIGKILL");
    }
  }, 60_000);

  test("a vitest a dead run recorded is ended with its whole process group", async () => {
    const repo = makeScratchRepo();
    const g = await group("waits");
    try {
      const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(g.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
      const start = ps.stdout.trim();
      expect(start).not.toBe("");
      const dir = deadRun(repo, { pid: g.pid, start });
      const r = run(repo);
      expect(r.status).toBe(0);
      expect(existsSync(dir)).toBe(false);
      expect(await g.changes()).toBe(false);
    } finally {
      g.end();
    }
  }, 60_000);

  test("a vitest record with an empty start time ends nothing", async () => {
    const repo = makeScratchRepo();
    // The leader's pid has no process while its group lives on.
    const g = await group("ended");
    try {
      const dir = deadRun(repo, { pid: g.pid, start: "" });
      const r = run(repo);
      expect(r.status).toBe(0);
      expect(existsSync(dir)).toBe(false);
      expect(await g.changes()).toBe(true);
    } finally {
      g.end();
    }
  }, 60_000);

  test("a dead run's directory that cannot be removed is named, and its worktree kept for the next run", () => {
    const repo = makeScratchRepo();
    const dir = deadRun(repo);
    const bin = tempDir("old-tests-bin-");
    writeFileSync(join(bin, "rm"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "rm"), 0o755);
    const failed = spawnSync("node", ["scripts/old-tests.ts", "main"], {
      cwd: repo, encoding: "utf8", env: { ...GIT_ENV, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tempDir("old-tests-tmp-") },
    });
    expect(failed.status).toBe(0);
    expect(failed.stderr).toContain(`old-tests: could not remove ${dir}, left by an earlier run`);
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${join(dir, "old")}\n`);
    const r = run(repo);
    expect(r.status).toBe(0);
    expect(existsSync(dir)).toBe(false);
  }, 60_000);

  test("a dead run's directory that cannot be removed does not keep the others from being removed", () => {
    const repo = makeScratchRepo();
    const dirs = [deadRun(repo), deadRun(repo)];
    // The one the script comes to first is the one that cannot be removed.
    const listed = git(repo, "worktree", "list", "--porcelain");
    const [kept, other] = listed.indexOf(dirs[0]!) < listed.indexOf(dirs[1]!) ? [dirs[0]!, dirs[1]!] : [dirs[1]!, dirs[0]!];
    const bin = tempDir("old-tests-bin-");
    writeFileSync(join(bin, "rm"), '#!/bin/sh\nfor a; do [ "$a" = "$KEPT" ] && exit 1; done\nexec /bin/rm "$@"\n');
    chmodSync(join(bin, "rm"), 0o755);
    const failed = spawnSync("node", ["scripts/old-tests.ts", "main"], {
      cwd: repo, encoding: "utf8", env: { ...GIT_ENV, PATH: `${bin}:${process.env.PATH}`, KEPT: kept, TMPDIR: tempDir("old-tests-tmp-") },
    });
    expect(failed.status).toBe(0);
    expect(failed.stderr).toContain(`old-tests: could not remove ${kept}, left by an earlier run`);
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(other)).toBe(false);
    expect(run(repo).status).toBe(0);
    expect(existsSync(kept)).toBe(false);
  }, 60_000);

  test("a vitest record that names process 1 ends nothing; one that names a live vitest ends its group with SIGKILL", async () => {
    const init = startOf(1);
    expect(init).not.toBe("");
    const repo = makeScratchRepo();
    const first = deadRun(repo, { pid: 1, start: init });
    expect(runRecordingKills(repo)).toBe("on\n");
    expect(existsSync(first)).toBe(false);
    const g = await group("waits");
    try {
      const dir = deadRun(repo, { pid: g.pid, start: startOf(g.pid) });
      expect(runRecordingKills(repo)).toBe(`on\n-${g.pid} SIGKILL\n`);
      expect(existsSync(dir)).toBe(false);
    } finally {
      g.end();
    }
  }, 60_000);

  test("a run killed by SIGKILL: the next one ends the vitest it left", async () => {
    const outside = tempDir("old-tests-mark-");
    const pidFile = join(outside, "pid");
    const mark = join(outside, "n");
    const repo = makeScratchRepo({
      "src/a.test.ts": `import { existsSync, writeFileSync } from "node:fs";
import { test } from "vitest";
test("writes", async () => {
  if (existsSync(${JSON.stringify(pidFile)})) return;
  writeFileSync(${JSON.stringify(pidFile)}, String(process.ppid));
  let n = 0;
  setInterval(() => writeFileSync(${JSON.stringify(mark)}, String(++n)), 50);
  await new Promise((r) => setTimeout(r, 60_000));
}, 120_000);
`,
    });
    rmSync(join(repo, "src", "a.test.ts"));
    commit(repo, "drop the test");
    const tmp = tempDir("old-tests-tmp-");
    const child = spawn("node", ["scripts/old-tests.ts", "main"], { cwd: repo, stdio: "ignore", env: { ...GIT_ENV, TMPDIR: tmp } });
    const exited = new Promise<unknown>((done) => child.on("exit", done));
    try {
      for (let i = 0; i < 300 && !existsSync(mark); i++) await new Promise((r) => setTimeout(r, 100));
      expect(existsSync(mark)).toBe(true);
      child.kill("SIGKILL");
      await exited;
      const r = run(repo);
      expect(r.status).toBe(0);
      expect(readdirSync(tmp)).toEqual([]);
      const n = readFileSync(mark, "utf8");
      await new Promise((r) => setTimeout(r, 500));
      expect(readFileSync(mark, "utf8")).toBe(n);
    } finally {
      child.kill("SIGKILL");
      if (existsSync(pidFile)) try { process.kill(-Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* already gone */ }
    }
  }, 60_000);

  test.each([false, true])("a run killed by SIGKILL is cleaned up by the next one (its directory removed by hand: %s)", async (byHand) => {
    const mark = join(tempDir("old-tests-mark-"), "pid");
    const repo = makeScratchRepo({
      "src/a.test.ts": `import { existsSync, writeFileSync } from "node:fs";
import { test } from "vitest";
test("waits", async () => {
  const mark = ${JSON.stringify(mark)};
  if (existsSync(mark)) return;
  writeFileSync(mark, String(process.ppid));
  await new Promise((r) => setTimeout(r, 60_000));
}, 120_000);
`,
    });
    rmSync(join(repo, "src", "a.test.ts"));
    commit(repo, "drop the test");
    const tmp = tempDir("old-tests-tmp-");
    const child = spawn("node", ["scripts/old-tests.ts", "main"], { cwd: repo, stdio: "ignore", env: { ...GIT_ENV, TMPDIR: tmp } });
    const exited = new Promise<unknown>((done) => child.on("exit", done));
    for (let i = 0; i < 300 && !existsSync(mark); i++) await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(mark)).toBe(true);
    child.kill("SIGKILL");
    await exited;
    // vitest has a process group of its own, which SIGKILL to the script does not reach.
    const vitest = Number(readFileSync(mark, "utf8"));
    process.kill(-vitest, "SIGKILL");
    for (let i = 0; i < 50; i++) {
      try { process.kill(-vitest, 0); await new Promise((r) => setTimeout(r, 100)); } catch { break; }
    }
    const left = readdirSync(tmp);
    expect(left).toHaveLength(1);
    if (byHand) rmSync(join(tmp, left[0]!), { recursive: true });
    const r = run(repo);
    expect(r.status).toBe(0);
    expect(readdirSync(tmp)).toEqual([]);
  }, 60_000);

  test.each([["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]] as const)("%s while an old test runs: it stops and leaves nothing behind", async (signal, code) => {
    const outside = tempDir("old-tests-mark-");
    const mark = join(outside, "pid");
    const repo = makeScratchRepo({
      "src/a.test.ts": `import { writeFileSync } from "node:fs";
import { test } from "vitest";
test("waits", async () => {
  writeFileSync(process.env.OLD_TESTS_MARK!, String(process.pid));
  await new Promise((r) => setTimeout(r, 60_000));
}, 120_000);
`,
    });
    rmSync(join(repo, "src", "a.test.ts"));
    commit(repo, "drop the test");
    const tmp = tempDir("old-tests-tmp-");
    const child = spawn("node", ["scripts/old-tests.ts", "main"], { cwd: repo, stdio: "ignore", env: { ...GIT_ENV, TMPDIR: tmp, OLD_TESTS_MARK: mark } });
    const exited = new Promise<number | null>((done) => child.on("exit", (c) => done(c)));
    for (let i = 0; i < 300 && !existsSync(mark); i++) await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(mark)).toBe(true);
    child.kill(signal);
    expect(await exited).toBe(code);
    expectNothingLeft(repo, tmp);
    const worker = Number(readFileSync(mark, "utf8"));
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try { process.kill(worker, 0); await new Promise((r) => setTimeout(r, 100)); } catch { alive = false; }
    }
    expect(alive).toBe(false);
  }, 60_000);
});
