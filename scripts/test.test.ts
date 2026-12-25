import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
  // Whole-system tests import src/a.ts and the helper server/sim/harness.ts, which a unit test
  // imports too; src/only-sim.ts only one.test.ts imports.
  mkdirSync(join(repo, "scripts", "e2e"), { recursive: true });
  writeFileSync(join(repo, "server", "sim", "harness.ts"), "export const s = 1;\n");
  writeFileSync(join(repo, "src", "only-sim.ts"), "export const o = 1;\n");
  writeFileSync(
    join(repo, "src", "h.test.ts"),
    `import { appendFileSync } from "node:fs";
import { expect, test } from "vitest";
import { s } from "../server/sim/harness.ts";
test("h", () => {
  if (process.env.MARKER_FILE) appendFileSync(process.env.MARKER_FILE, "test:h\\n");
  expect(s).toBe(1);
});
`,
  );
  for (const [file, mark, extra] of [
    ["server/sim/one.test.ts", "sim:one", 'import { h } from "../../runner/helper.ts";\nimport { o } from "../../src/only-sim.ts";\nexport const used = [h, o];\n'],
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
  // Unit tests under server/ and scripts/ outside the simulation and end-to-end directories.
  for (const [file, mark] of [["server/unit.test.ts", "test:server"], ["scripts/unit.test.ts", "test:scripts"]] as const) {
    writeFileSync(
      join(repo, file),
      `import { appendFileSync } from "node:fs";
import { expect, test } from "vitest";
test("${mark}", () => {
  if (process.env.MARKER_FILE) appendFileSync(process.env.MARKER_FILE, "${mark}\\n");
  expect(1).toBe(1);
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

/** A test file that leaves `mark` when it runs; `text` is what else it says. */
function addTest(repo: string, file: string, mark: string, text: string): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(
    join(repo, file),
    `import { appendFileSync } from "node:fs";
import { expect, test } from "vitest";
${text}
test("${mark}", () => {
  if (process.env.MARKER_FILE) appendFileSync(process.env.MARKER_FILE, "${mark}\\n");
  expect(1).toBe(1);
});
`,
  );
}

/** Commits `files`, in directories made for them, with everything else in the repository. */
function commitAll(repo: string, ...files: string[]): void {
  for (const file of files) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), "one\n");
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "more files");
}

const NOT_RUN_HERE = "test.sh: tests under server/sim and scripts/e2e are not run here; CI runs them";

function runTestSh(repo: string, args: string[], extraEnv: Record<string, string> = {}) {
  const marker = join(repo, "markers.log");
  if (existsSync(marker)) rmSync(marker);
  const res = spawnSync("bash", ["scripts/test.sh", ...args], {
    cwd: repo,
    encoding: "utf8",
    env: { ...GIT_ENV, MARKER_FILE: marker, ...extraEnv },
  });
  const markers = existsSync(marker)
    ? readFileSync(marker, "utf8").trim().split("\n").filter(Boolean)
    : [];
  return { ...res, markers };
}

function runChanged(repo: string, args: string[] = [], extraEnv: Record<string, string> = {}) {
  return runTestSh(repo, ["--changed", ...args], extraEnv);
}

/** `scripts/test.sh` with no argument: the full check, as CI runs it. */
function runAll(repo: string) {
  return runTestSh(repo, []);
}

describe("scripts/test.sh --changed", () => {
  test("empty changed set exits 0 and runs nothing", () => {
    const repo = makeScratchRepo();
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: changed (0 files): nothing to run");
    expect(r.markers).toEqual([]);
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

  test("a .json change that a test names runs in related mode; package.json falls back to full mode", () => {
    const repo = makeScratchRepo();
    addTest(repo, "src/data.test.ts", "test:data", 'export const file = "../data.json";');
    addTest(repo, "src/package.test.ts", "test:package", 'export const file = "package.json";');
    commitAll(repo);
    writeFileSync(join(repo, "data.json"), "{\"x\":1}\n");
    const named = runChanged(repo);
    expect(named.status).toBe(0);
    expect(named.stdout).toContain("test.sh: related (1 files)\ntest.sh: data.json: 1 files name it\n");
    expect(named.markers).toEqual(["test:data"]);
    git(repo, "checkout", "-q", "data.json");

    writeFileSync(join(repo, "package.json"), readFileSync(join(repo, "package.json"), "utf8") + "\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: reduced (1 files)\ntest.sh: package.json: can change every test, falling back\n");
    expect(r.stdout).toContain(NOT_RUN_HERE);
    expect(r.markers).toContain("full:text-budget");
    expect(r.markers).not.toContain("full:aggregate");
    expect(r.markers).toContain("test:a");
    expect(r.markers).toContain("test:b");
    expect(r.markers).toContain("lima:lima:runner.test.ts");
    expect(r.markers.filter((m) => m.startsWith("sim:") || m.startsWith("e2e:"))).toEqual([]);
  }, 30_000);

  test("the reduced fallback still runs the unit tests under server/ and scripts/", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "data.json"), "{\"x\":1}\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.markers).toContain("test:server");
    expect(r.markers).toContain("test:scripts");
  }, 30_000);

  test("a deleted .ts file falls back to full mode", () => {
    const repo = makeScratchRepo();
    rmSync(join(repo, "src", "b.ts"));
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: reduced (1 files)");
    expect(r.stdout).toContain(NOT_RUN_HERE);
    expect(r.markers).toContain("full:text-budget");
    expect(r.markers).not.toContain("full:aggregate");
    expect(r.markers.filter((m) => m.startsWith("sim:") || m.startsWith("e2e:"))).toEqual([]);
  }, 30_000);

  test("a renamed .ts file falls back to full mode", () => {
    const repo = makeScratchRepo();
    git(repo, "mv", "src/b.ts", "src/b2.ts");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: reduced (1 files)");
    expect(r.stdout).toContain(NOT_RUN_HERE);
    expect(r.markers).toContain("full:text-budget");
    expect(r.markers).not.toContain("full:aggregate");
    expect(r.markers.filter((m) => m.startsWith("sim:") || m.startsWith("e2e:"))).toEqual([]);
  }, 30_000);

  test("a fallback with a file under server/sim or scripts/e2e runs everything (#407)", () => {
    const cases: [string, (repo: string) => void][] = [
      ["a new .json file under server/sim", (repo) => writeFileSync(join(repo, "server", "sim", "new.json"), "{}\n")],
      ["a new .sh file under scripts/e2e", (repo) => writeFileSync(join(repo, "scripts", "e2e", "new.sh"), "#!/usr/bin/env bash\n")],
      ["a simulation test moved out with git mv", (repo) => {
        mkdirSync(join(repo, "src", "deep"), { recursive: true });
        git(repo, "mv", "server/sim/two.test.ts", "src/deep/two.test.ts");
      }],
    ];
    for (const [name, change] of cases) {
      const repo = makeScratchRepo();
      change(repo);
      const r = runChanged(repo);
      expect(r.status, name).toBe(0);
      expect(r.stdout, name).toContain("test.sh: full (1 files)");
      expect(r.stdout, name).not.toContain(NOT_RUN_HERE);
      for (const mark of ["full:aggregate", "sim:one", "sim:two", "e2e:e", "test:a"]) {
        expect(r.markers, `${name}: ${mark}`).toContain(mark);
      }
    }
  }, 90_000);

  test("a .ts change under runner/ runs related mode plus the RUNNER_SANDBOX=lima guard", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "runner", "helper.ts"), "export const h = 2;\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.markers).not.toContain("full:text-budget");
    expect(r.markers).toContain("lima:lima:runner.test.ts");
    expect(r.markers).toContain("lima:lima:runner-lease.test.ts");
    expect(r.stdout).toContain(NOT_RUN_HERE);
    expect(r.markers).not.toContain("sim:one");
  }, 30_000);

  test("a change with no file under server/sim or scripts/e2e runs no test there and says so (#310)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1; // edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.stdout).toContain(NOT_RUN_HERE);
    expect(r.markers).toEqual(["test:a"]);
  }, 30_000);

  test("a change outside together with an end-to-end file runs related as on main (#310)", () => {
    const repo = makeScratchRepo();
    for (const file of [join(repo, "src", "b.test.ts"), join(repo, "scripts", "e2e", "e.test.ts")]) {
      writeFileSync(file, readFileSync(file, "utf8") + "// edited\n");
    }
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (2 files)");
    expect(r.stdout).not.toContain(NOT_RUN_HERE);
    expect([...r.markers].sort()).toEqual(["e2e:e", "test:b"]);
  }, 30_000);

  test("a changed simulation helper runs the simulation tests (#310)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "server", "sim", "harness.ts"), "export const s = 1; // edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.stdout).not.toContain(NOT_RUN_HERE);
    expect([...r.markers].sort()).toEqual(["e2e:e", "sim:one", "sim:two", "test:h"]);
  }, 30_000);

  test("a change outside together with a simulation file runs related as on main (#310)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1; // edited\n");
    writeFileSync(join(repo, "server", "sim", "two.test.ts"), readFileSync(join(repo, "server", "sim", "two.test.ts"), "utf8") + "// edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (2 files)");
    expect(r.stdout).not.toContain(NOT_RUN_HERE);
    expect([...r.markers].sort()).toEqual(["e2e:e", "sim:one", "sim:two", "test:a"]);
  }, 30_000);

  test("a change only whole-system tests import runs them, not the full suite (#310)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "only-sim.ts"), "export const o = 1; // edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.stdout).not.toContain(NOT_RUN_HERE);
    expect(r.markers).toEqual(["sim:one"]);
  }, 30_000);

  test("a failing related test fails the run and shows vitest's output", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    const r = runChanged(repo);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.stdout).toContain("AssertionError");
    expect(r.markers).toEqual(["test:a"]);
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
    expect(r.stdout).toContain("test.sh: reduced (1 files, no related tests)");
    expect(r.stdout).not.toContain("test.sh: related");
    expect(r.stdout).toContain(NOT_RUN_HERE);
    expect(r.markers).toContain("full:text-budget");
    expect(r.markers).not.toContain("full:aggregate");
    expect(r.markers).toContain("test:a");
    expect(r.markers).toContain("test:b");
    expect(r.markers.filter((m) => m.startsWith("sim:") || m.startsWith("e2e:"))).toEqual([]);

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

  test("a changed file that is not .ts runs the test that names it, and no other", () => {
    const repo = makeScratchRepo();
    addTest(repo, "src/tool.test.ts", "test:tool", 'export const file = ["..", "ops", "tool.sh"];');
    commitAll(repo, "ops/tool.sh");
    writeFileSync(join(repo, "ops", "tool.sh"), "two\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`test.sh: related (1 files)\ntest.sh: ops/tool.sh: 1 files name it\n${NOT_RUN_HERE}\n`);
    expect(r.markers).toEqual(["test:tool"]);

    // Together with a changed .ts file and a new test, each once.
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1; // edited\n");
    addTest(repo, "src/new.test.ts", "test:new", "// tool.sh");
    const both = runChanged(repo);
    expect(both.status).toBe(0);
    expect(both.stdout).toContain("test.sh: related (3 files)\ntest.sh: ops/tool.sh: 2 files name it\n");
    expect([...both.markers].sort()).toEqual(["test:a", "test:new", "test:tool"]);
  }, 30_000);

  test("with color.ui always, the test that names a changed file still runs beside a related .ts change", () => {
    const repo = makeScratchRepo();
    git(repo, "config", "color.ui", "always");
    addTest(repo, "src/tool.test.ts", "test:tool", 'export const file = ["..", "ops", "tool.sh"];');
    commitAll(repo, "ops/tool.sh");
    writeFileSync(join(repo, "ops", "tool.sh"), "two\n");
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1; // edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: ops/tool.sh: 1 files name it\n");
    expect([...r.markers].sort()).toEqual(["test:a", "test:tool"]);
  }, 30_000);

  test("a changed file that only a helper names runs the test that imports the helper", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "read-tool.ts"), 'export const file = "ops/tool.sh";\n');
    addTest(repo, "src/tool.test.ts", "test:tool", 'import { file } from "./read-tool.ts";\nexport const used = file;');
    commitAll(repo, "ops/tool.sh");
    writeFileSync(join(repo, "ops", "tool.sh"), "two\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: ops/tool.sh: 1 files name it\n");
    expect(r.markers).toEqual(["test:tool"]);
  }, 30_000);

  test("a changed file that nothing names runs its own directory's tests, not those below it", () => {
    const repo = makeScratchRepo();
    addTest(repo, "ops/beside.test.ts", "test:beside", "");
    addTest(repo, "ops/deep/below.test.ts", "test:below", "");
    commitAll(repo, "ops/tool.sh");
    writeFileSync(join(repo, "ops", "tool.sh"), "two\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)\ntest.sh: ops/tool.sh: 0 files name it\n");
    expect(r.markers).toEqual(["test:beside"]);
  }, 30_000);

  test("a changed file that nothing names, with no test beside it, falls back and says so", () => {
    const repo = makeScratchRepo();
    commitAll(repo, "ops/tool.sh");
    writeFileSync(join(repo, "ops", "tool.sh"), "two\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: reduced (1 files)\ntest.sh: ops/tool.sh: nothing names it, falling back\n");
    for (const mark of ["full:text-budget", "test:a", "test:b", "lima:lima:runner.test.ts"]) {
      expect(r.markers, mark).toContain(mark);
    }
  }, 30_000);

  /**
   * Each file is named by a test, so only the list of paths that always fall back can choose the fallback.
   * A file the scratch repository needs to run gets a line appended instead of being written over.
   */
  function expectFallback(files: string[]): void {
    const repo = makeScratchRepo();
    addTest(repo, "src/named.test.ts", "test:named", files.map((f) => `// ${f}`).join("\n"));
    const kept = new Set(files.filter((f) => existsSync(join(repo, f))));
    commitAll(repo, ...files.filter((f) => !kept.has(f)));
    // A type error stops the fallback before its tests: the lines printed are what is checked here.
    writeFileSync(join(repo, "src", "b.ts"), "export const b: number = \"not a number\";\n");
    git(repo, "commit", "-q", "-am", "type error");
    for (const file of files) {
      if (kept.has(file)) {
        writeFileSync(join(repo, file), readFileSync(join(repo, file), "utf8") + "\n");
      } else {
        writeFileSync(join(repo, file), "two\n");
      }
      const r = runChanged(repo);
      expect(r.stdout, file).toContain(`test.sh: reduced (1 files)\ntest.sh: ${file}: can change every test, falling back\n`);
      expect(r.markers, file).toEqual(["full:text-budget"]);
      git(repo, "checkout", "-q", "--", file);
    }
  }

  test("a spec, a model-check config and a pin fall back, though a test names each", () => {
    expectFallback(["spec/Queue.cfg", "core/test/Queue.conf.cfg", "scripts/configs.pin", "scripts/properties.pin", "scripts/mutants.count", "scripts/tests.floor"]);
  }, 30_000);

  test("a prompt falls back, though a test names it", () => {
    expectFallback(["prompts/build.md"]);
  }, 30_000);

  test("wrangler.toml and the rest of the factory's and CI's configuration fall back, though a test names each", () => {
    expectFallback(["wrangler.toml", "wrangler.health.toml", "factory.config.json", "factory.deploy.json", ".github/CODEOWNERS", ".github/workflows/ci.yml"]);
  }, 30_000);

  test("the lock file, the TypeScript, vitest and vite configs and the test scripts fall back, though a test names each", () => {
    expectFallback(["package-lock.json", "tsconfig.json", "vitest.config.ts", "vitest.e2e.config.mts", "vite.config.ts", "scripts/test.sh", "scripts/vitest-tmp.sh"]);
  }, 60_000);

  test("a path with a leading '-', a space or a quote is searched for as text", () => {
    const repo = makeScratchRepo();
    const odd = `ops/it's a "tool".sh`;
    const brackets = "ops/x[ab].sh";
    addTest(repo, "src/dash.test.ts", "test:dash", "// reads -tool.sh");
    addTest(repo, "src/odd.test.ts", "test:odd", `// reads ${odd}`);
    addTest(repo, "src/brackets.test.ts", "test:brackets", `// reads ${brackets}`);
    commitAll(repo, "-tool.sh", odd, brackets);
    for (const [file, mark] of [["-tool.sh", "test:dash"], [odd, "test:odd"], [brackets, "test:brackets"]] as const) {
      writeFileSync(join(repo, file), "two\n");
      const r = runChanged(repo);
      expect(r.status, file).toBe(0);
      expect(r.stdout).toContain(`test.sh: related (1 files)\ntest.sh: ${file}: 1 files name it\n`);
      expect(r.markers).toEqual([mark]);
      git(repo, "checkout", "-q", "--", file);
    }
  }, 30_000);

  test("a base name of three characters is not searched for, its path is", () => {
    const repo = makeScratchRepo();
    addTest(repo, "src/path.test.ts", "test:path", "// reads ops/t.x");
    addTest(repo, "src/word.test.ts", "test:word", "// says t.x");
    commitAll(repo, "ops/t.x");
    writeFileSync(join(repo, "ops", "t.x"), "two\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: ops/t.x: 1 files name it\n");
    expect(r.markers).toEqual(["test:path"]);
  }, 30_000);

  test("a changed .md file runs the text budget, then the tests that name it", () => {
    const repo = makeScratchRepo();
    addTest(repo, "src/named.test.ts", "test:named", "// reads NAMED.md");
    commitAll(repo, "NAMED.md", "PLAIN.md");
    writeFileSync(join(repo, "PLAIN.md"), "two\n");
    const plain = runChanged(repo);
    expect(plain.status).toBe(0);
    expect(plain.stdout).toContain("test.sh: related (1 files)\ntest.sh: PLAIN.md: 0 files name it\n");
    expect(plain.markers).toEqual(["full:text-budget"]);

    writeFileSync(join(repo, "NAMED.md"), "two\n");
    const named = runChanged(repo);
    expect(named.status).toBe(0);
    expect(named.markers).toEqual(["full:text-budget", "test:named"]);

    writeFileSync(join(repo, "scripts", "text-budget.sh"), "#!/usr/bin/env bash\nexit 1\n");
    git(repo, "commit", "-q", "-m", "a budget that is passed", "scripts/text-budget.sh");
    const over = runChanged(repo);
    expect(over.status).not.toBe(0);
    expect(over.markers).toEqual([]);
  }, 30_000);

  test("a change under runner/ with no related test still runs the RUNNER_SANDBOX=lima guard", () => {
    const repo = makeScratchRepo();
    commitAll(repo, "runner/notes.md");
    writeFileSync(join(repo, "runner", "notes.md"), "two\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)\n");
    expect(r.markers).toContain("full:text-budget");
    expect(r.markers).toContain("lima:lima:runner.test.ts");
    expect(r.markers).toContain("lima:lima:runner-lease.test.ts");
    expect(r.markers.filter((m) => m.startsWith("test:"))).toEqual([]);
  }, 30_000);

  test("a changed symbolic link falls back, tracked or new, though a test names it", () => {
    const repo = makeScratchRepo();
    addTest(repo, "src/link.test.ts", "test:link", "// reads ops/link.sh and ops/new-link.sh");
    mkdirSync(join(repo, "ops"), { recursive: true });
    symlinkSync("tool.sh", join(repo, "ops", "link.sh"));
    commitAll(repo, "ops/tool.sh", "ops/other.sh");
    rmSync(join(repo, "ops", "link.sh"));
    symlinkSync("other.sh", join(repo, "ops", "link.sh"));
    const tracked = runChanged(repo);
    expect(tracked.status).toBe(0);
    expect(tracked.stdout).toContain("test.sh: reduced (1 files)\n");
    expect(tracked.markers).toContain("test:a");
    git(repo, "checkout", "-q", "--", "ops/link.sh");

    symlinkSync("tool.sh", join(repo, "ops", "new-link.sh"));
    const untracked = runChanged(repo);
    expect(untracked.status).toBe(0);
    expect(untracked.stdout).toContain("test.sh: reduced (1 files)\n");
    expect(untracked.markers).toContain("test:a");
  }, 60_000);

  test("a failed git grep fails the run", () => {
    const repo = makeScratchRepo();
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const binDir = tempDir("fake-git-");
    writeFileSync(join(binDir, "git"), `#!/usr/bin/env bash\n[[ $1 != grep ]] || exit 2\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
    writeFileSync(join(repo, "data.json"), "{\"x\":1}\n");
    const r = runChanged(repo, [], { PATH: `${binDir}:${process.env.PATH ?? ""}` });
    expect(r.status).toBe(2);
    expect(r.markers).toEqual([]);
  }, 30_000);
});

describe("scripts/test.sh full check", () => {
  test("with no argument runs every test, the simulation's aggregate check, and the lima guard", () => {
    const repo = makeScratchRepo();
    const r = runAll(repo);
    expect(r.status).toBe(0);
    for (const mark of [
      "full:text-budget",
      "full:aggregate",
      "sim:one",
      "sim:two",
      "e2e:e",
      "test:a",
      "test:server",
      "test:scripts",
      "lima:lima:runner.test.ts",
    ]) {
      expect(r.markers, mark).toContain(mark);
    }
    expect(r.stdout).not.toContain(NOT_RUN_HERE);
    expect(r.stdout).not.toContain("reduced");
  }, 60_000);

  test("a committed type error fails the fallback and the full check before any test runs", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "b.ts"), "export const b: number = \"not a number\";\n");
    git(repo, "commit", "-q", "-am", "type error");
    writeFileSync(join(repo, "data.json"), "{\"x\":1}\n");
    for (const [name, r] of [["--changed", runChanged(repo)], ["no argument", runAll(repo)]] as const) {
      expect(r.status, name).not.toBe(0);
      expect(r.markers, name).toEqual(["full:text-budget"]);
    }
  }, 60_000);

  test("a committed failing test fails the fallback and the full check, and stops them there", () => {
    const repo = makeScratchRepo();
    const file = join(repo, "src", "b.test.ts");
    writeFileSync(file, readFileSync(file, "utf8").replace("expect(2).toBe(2);", "expect(2).toBe(3);"));
    git(repo, "commit", "-q", "-am", "failing test");
    writeFileSync(join(repo, "data.json"), "{\"x\":1}\n");
    for (const [name, r] of [["--changed", runChanged(repo)], ["no argument", runAll(repo)]] as const) {
      expect(r.status, name).not.toBe(0);
      expect(r.markers, name).toContain("test:b");
      expect(r.markers.filter((m) => m.startsWith("lima:lima:")), name).toEqual([]);
    }
  }, 60_000);
});
