import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

function makeScratchRepo(): string {
  const repo = tempDir("test-sh-");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "runner"), { recursive: true });
  mkdirSync(join(repo, "server", "sim"), { recursive: true });

  symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"));
  copyFileSync(join(ROOT, "scripts", "test.sh"), join(repo, "scripts", "test.sh"));
  copyFileSync(join(ROOT, "scripts", "vitest-tmp.sh"), join(repo, "scripts", "vitest-tmp.sh"));
  chmodSync(join(repo, "scripts", "test.sh"), 0o755);
  chmodSync(join(repo, "scripts", "vitest-tmp.sh"), 0o755);

  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({ name: "scratch", private: true, type: "module" }, null, 2) + "\n",
  );
  writeFileSync(
    join(repo, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "es2023",
        lib: ["es2023"],
        module: "nodenext",
        moduleResolution: "nodenext",
        types: ["node"],
        noEmit: true,
        strict: true,
        skipLibCheck: true,
        allowImportingTsExtensions: true,
      },
      include: ["src/**/*.ts", "runner/**/*.ts"],
    }, null, 2) + "\n",
  );
  writeFileSync(
    join(repo, "scripts", "text-budget.sh"),
    `#!/usr/bin/env bash\necho "full:text-budget" >> "\${MARKER_FILE:-/dev/null}"\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(repo, "server", "sim", "check-aggregate.ts"),
    `import { appendFileSync } from "node:fs";\nif (process.env.MARKER_FILE) appendFileSync(process.env.MARKER_FILE, "full:aggregate\\n");\n`,
  );

  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(
    join(repo, "src", "a.test.ts"),
    `import { appendFileSync } from "node:fs";
import { expect, test } from "vitest";
import { a } from "./a.ts";
test("a", () => {
  if (process.env.MARKER_FILE) appendFileSync(process.env.MARKER_FILE, "test:a\\n");
  expect(a).toBe(1);
});
`,
  );
  writeFileSync(join(repo, "src", "b.ts"), "export const b = 2;\n");
  writeFileSync(
    join(repo, "src", "b.test.ts"),
    `import { appendFileSync } from "node:fs";
import { expect, test } from "vitest";
test("b", () => {
  if (process.env.MARKER_FILE) appendFileSync(process.env.MARKER_FILE, "test:b\\n");
  expect(2).toBe(2);
});
`,
  );
  // Whole-system tests: two simulation tests and a scenario import src/a.ts; harness.ts only they import.
  mkdirSync(join(repo, "scripts", "e2e"), { recursive: true });
  writeFileSync(join(repo, "server", "sim", "harness.ts"), "export const s = 1;\n");
  for (const [file, mark, extra] of [
    ["server/sim/one.test.ts", "sim:one", 'import { h } from "../../runner/helper.ts";\n'],
    ["server/sim/two.test.ts", "sim:two", ""],
    ["scripts/e2e/e.test.ts", "e2e:e", ""],
  ] as const) {
    writeFileSync(
      join(repo, file),
      `import { appendFileSync } from "node:fs";
import { expect, test } from "vitest";
import { a } from "../../src/a.ts";
import { s } from "../../server/sim/harness.ts";
${extra}test("${mark}", () => {
  if (process.env.MARKER_FILE) appendFileSync(process.env.MARKER_FILE, "${mark}\\n");
  expect(a + s).toBe(2);
});
`,
    );
  }
  writeFileSync(join(repo, "data.json"), "{}\n");
  writeFileSync(join(repo, "runner", "helper.ts"), "export const h = 1;\n");
  for (const name of [
    "runner.test.ts",
    "runner-account.test.ts",
    "runner-account-probe.test.ts",
    "runner-lease.test.ts",
  ]) {
    writeFileSync(
      join(repo, "runner", name),
      `import { appendFileSync } from "node:fs";
import { expect, test } from "vitest";
${name === "runner.test.ts" ? 'import { h } from "./helper.ts";\n' : ""}test("guard [local]", () => {
  if (process.env.MARKER_FILE) appendFileSync(process.env.MARKER_FILE, \`lima:\${process.env.RUNNER_SANDBOX ?? ""}:${name}\\n\`);
  expect(${name === "runner.test.ts" ? "h > 0" : "true"}).toBe(true);
});
`,
    );
  }

  writeFileSync(join(repo, ".gitignore"), "markers.log\n");
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  return repo;
}

const LEFT_TO_CI = "test.sh: related: whole-system tests under server/sim and scripts/e2e are left to CI";

function runChanged(repo: string, args: string[] = [], extraEnv: Record<string, string> = {}) {
  const marker = join(repo, "markers.log");
  if (existsSync(marker)) rmSync(marker);
  const res = spawnSync("bash", ["scripts/test.sh", "--changed", ...args], {
    cwd: repo,
    encoding: "utf8",
    env: { ...GIT_ENV, MARKER_FILE: marker, ...extraEnv },
  });
  const markers = existsSync(marker)
    ? readFileSync(marker, "utf8").trim().split("\n").filter(Boolean)
    : [];
  return { ...res, markers };
}

describe("scripts/test.sh --changed", () => {
  test("empty changed set exits 0 and runs nothing", () => {
    const repo = makeScratchRepo();
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: changed (0 files): nothing to run");
    expect(r.markers).toEqual([]);
  }, 30_000);

  test("only .ts changes run related mode (affected tests only, no full pass or lima guard)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1; // edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.markers).toEqual(["test:a"]);
  }, 30_000);

  test("a new untracked test file runs in related mode", () => {
    const repo = makeScratchRepo();
    writeFileSync(
      join(repo, "src", "new.test.ts"),
      `import { appendFileSync } from "node:fs";
import { expect, test } from "vitest";
test("new", () => {
  if (process.env.MARKER_FILE) appendFileSync(process.env.MARKER_FILE, "test:new\\n");
  expect(1 + 1).toBe(2);
});
`,
    );
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.markers).toEqual(["test:new"]);
  }, 30_000);

  test("a .json change falls back to full mode", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "data.json"), "{\"x\":1}\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: full (1 files)");
    expect(r.markers).toContain("full:text-budget");
    expect(r.markers).toContain("full:aggregate");
    expect(r.markers).toContain("test:a");
    expect(r.markers).toContain("test:b");
    expect(r.markers).toContain("lima:lima:runner.test.ts");
  }, 30_000);

  test("a deleted .ts file falls back to full mode", () => {
    const repo = makeScratchRepo();
    rmSync(join(repo, "src", "b.ts"));
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: full (1 files)");
    expect(r.markers).toContain("full:text-budget");
    expect(r.markers).toContain("full:aggregate");
  }, 30_000);

  test("a renamed .ts file falls back to full mode", () => {
    const repo = makeScratchRepo();
    git(repo, "mv", "src/b.ts", "src/b2.ts");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: full (1 files)");
    expect(r.markers).toContain("full:text-budget");
    expect(r.markers).toContain("full:aggregate");
  }, 30_000);

  test("a .ts change under runner/ runs related mode plus the RUNNER_SANDBOX=lima guard", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "runner", "helper.ts"), "export const h = 2;\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.markers).not.toContain("full:text-budget");
    expect(r.markers).toContain("lima:lima:runner.test.ts");
    expect(r.markers).toContain("lima:lima:runner-lease.test.ts");
    expect(r.stdout).toContain(LEFT_TO_CI);
    expect(r.markers).not.toContain("sim:one");
  }, 30_000);

  test("a change the whole-system tests import leaves them to CI and says so (#310)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1; // edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.stdout).toContain(LEFT_TO_CI);
    expect(r.markers).toEqual(["test:a"]);
  }, 30_000);

  test("a changed whole-system test file still runs, and only it (#310)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1; // edited\n");
    writeFileSync(join(repo, "server", "sim", "two.test.ts"), readFileSync(join(repo, "server", "sim", "two.test.ts"), "utf8") + "// edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (2 files)");
    expect(r.stdout).toContain(LEFT_TO_CI);
    expect([...r.markers].sort()).toEqual(["sim:two", "test:a"]);
  }, 30_000);

  test("a change only whole-system tests import runs them as before, not the full suite (#310)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "server", "sim", "harness.ts"), "export const s = 1; // edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.stdout).not.toContain(LEFT_TO_CI);
    expect([...r.markers].sort()).toEqual(["e2e:e", "sim:one", "sim:two"]);
  }, 30_000);

  test("an optional base ref compares against that commit and rejects an unknown ref", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1; // committed\n");
    git(repo, "add", "src/a.ts");
    git(repo, "commit", "-q", "-m", "edit a");
    const r = runChanged(repo, ["HEAD~1"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.markers).toEqual(["test:a"]);

    const bad = runChanged(repo, ["nonexistent-ref"]);
    expect(bad.status).not.toBe(0);
  }, 30_000);

  test("a changed .ts file with no importing test falls back to full mode (#282 item 22)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "b.ts"), "export const b: number = 3;\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: full (1 files, no related tests)");
    expect(r.stdout).not.toContain("test.sh: related");
    expect(r.markers).toContain("full:text-budget");
    expect(r.markers).toContain("full:aggregate");
    expect(r.markers).toContain("test:a");
    expect(r.markers).toContain("test:b");
    expect(r.markers).toContain("sim:one");
    expect(r.markers).toContain("e2e:e");

    // tsc --noEmit still catches type errors before falling back to full mode.
    writeFileSync(join(repo, "src", "b.ts"), "export const b: number = \"not a number\";\n");
    const bad = runChanged(repo);
    expect(bad.status).not.toBe(0);
    expect(bad.markers).toEqual([]);
  }, 30_000);

  test("a changed .ts path starting with '-' is not parsed as a vitest option (#282 item 22)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "-dash.ts"), "export const d = 1;\n");
    writeFileSync(
      join(repo, "-dash.test.ts"),
      `import { appendFileSync } from "node:fs";
import { expect, test } from "vitest";
import { d } from "./-dash.ts";
test("dash", () => {
  if (process.env.MARKER_FILE) appendFileSync(process.env.MARKER_FILE, "test:dash\\n");
  expect(d).toBe(1);
});
`,
    );
    git(repo, "add", "--", "-dash.ts", "-dash.test.ts");
    git(repo, "commit", "-q", "-m", "add dash");
    writeFileSync(join(repo, "-dash.ts"), "export const d = 1; // edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.markers).toEqual(["test:dash"]);
  }, 30_000);

  test("a failed git diff or git ls-files listing fails instead of succeeding as a no-op", () => {
    const repo = makeScratchRepo();
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const binDir = tempDir("fake-git-");
    const wrapper = join(binDir, "git");
    writeFileSync(
      wrapper,
      `#!/usr/bin/env bash
if [[ \${1-} == "\${FAIL_GIT_CMD-}" ]]; then
  echo "simulated git \${1-} failure" >&2
  exit 128
fi
exec "${realGit}" "$@"
`,
      { mode: 0o755 },
    );
    const pathWithFake = `${binDir}:${process.env.PATH ?? ""}`;

    for (const cmd of ["diff", "ls-files"]) {
      const r = runChanged(repo, [], { PATH: pathWithFake, FAIL_GIT_CMD: cmd });
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain("nothing to run");
    }
  }, 30_000);
});
