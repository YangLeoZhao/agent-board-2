import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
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

// A repository whose main holds src/a.ts and its test, on a branch `change` for the test to commit to.
function makeScratchRepo(): string {
  const repo = tempDir("old-tests-");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"));
  copyFileSync(join(ROOT, "scripts", "old-tests.ts"), join(repo, "scripts", "old-tests.ts"));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "scratch", private: true, type: "module" }) + "\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(1));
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

function run(repo: string, args: string[] = []) {
  const res = spawnSync("node", ["scripts/old-tests.ts", ...args, "main"], {
    cwd: repo, encoding: "utf8", env: { ...GIT_ENV, GITHUB_ACTIONS: "" },
  });
  expect(git(repo, "status", "--porcelain")).toBe("");
  return { ...res, out: res.stdout + res.stderr };
}

const DECLARE = "old-tests: only the ticket's author can declare";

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

  test("a test.skip added to an existing file, with --report: exit 1", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.test.ts"), TEST_A(1, 'test.skip("off", () => {});\n'));
    commit(repo, "skip");
    const r = run(repo, ["--report"]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("old-tests: src/a.test.ts: turns off 1 more tests");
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
});
