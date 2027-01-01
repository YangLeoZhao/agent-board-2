import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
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
  copyFileSync(join(ROOT, "scripts", "hang-reporter.ts"), join(repo, "scripts", "hang-reporter.ts"));
  chmodSync(join(repo, "scripts", "test.sh"), 0o755);
  chmodSync(join(repo, "scripts", "vitest-tmp.sh"), 0o755);
  copyFileSync(join(ROOT, "scripts", "configs.ts"), join(repo, "scripts", "configs.ts"));
  copyFileSync(join(ROOT, "scripts", "spec-modules.ts"), join(repo, "scripts", "spec-modules.ts"));
  copyFileSync(join(ROOT, "scripts", "limit.ts"), join(repo, "scripts", "limit.ts"));
  // Stand-ins for the model checker and its download: each says what it was asked for, the model checker its
  // TLC_LIMITS on stderr. TLC_FAIL fails the check.
  writeFileSync(
    join(repo, "scripts", "tlc.sh"),
    `#!/usr/bin/env bash\nprintf 'stand-in tlc.sh: [%s]\\n' "$*"\nprintf 'stand-in tlc.sh: TLC_LIMITS [%s]\\n' "\${TLC_LIMITS-}" >&2\nif [[ -n \${TLC_FAIL-} ]]; then echo "FAIL \${1-all}: expect 'pass', exit 12"; exit 1; fi\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(repo, "scripts", "fetch-tlc.sh"), `#!/usr/bin/env bash\necho "stand-in fetch-tlc.sh"\n`, { mode: 0o755 });
  // A stand-in for the graphs, which says what it was asked for; GRAPH_FAIL fails it. It writes .tlc/graph/<Module>.conf.dot,
  // first `part`, in the end `whole`; for the module GRAPH_SLOW names also <Module>_liveness.dot, and it writes its id and
  // a child's to GRAPH_IDS and waits two minutes for the child. The conformance tests' config.
  writeFileSync(
    join(repo, "scripts", "tlc-graphs.sh"),
    [
      "#!/usr/bin/env bash",
      `printf 'stand-in tlc-graphs.sh: [%s]\\n' "$*"`,
      'if [[ -n ${GRAPH_FAIL-} ]]; then echo "graph of ${1-all}: TLC failed"; exit 1; fi',
      "mkdir -p .tlc/graph",
      'echo part > ".tlc/graph/$1.conf.dot"',
      'if [[ -n ${GRAPH_SLOW-} && $1 == "$GRAPH_SLOW" ]]; then',
      '  echo part > ".tlc/graph/$1_liveness.dot"',
      "  sleep 120 >/dev/null 2>&1 &",
      "  c=$!",
      '  echo $c > "$GRAPH_IDS/child.tmp" && mv "$GRAPH_IDS/child.tmp" "$GRAPH_IDS/child"',
      '  echo $$ > "$GRAPH_IDS/pid.tmp" && mv "$GRAPH_IDS/pid.tmp" "$GRAPH_IDS/pid"',
      "  wait $c",
      "fi",
      'echo whole > ".tlc/graph/$1.conf.dot"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  copyFileSync(join(ROOT, "vitest.conformance.config.ts"), join(repo, "vitest.conformance.config.ts"));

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

  writeFileSync(join(repo, ".gitignore"), "markers.log\n.tlc/\n");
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

/** The patterns of scripts/test.sh's slow tests, in its table's order. */
const SLOW_PATTERNS = [
  "server/sim/**",
  "scripts/e2e/**",
  "scripts/deploy/**",
  "runner/devin.test.ts",
  "runner/devin-time.test.ts",
  "runner/job-time.test.ts",
  "runner/runner.test.ts",
  "scripts/old-tests.test.ts",
  "scripts/test.test.ts",
];
const NOT_RUN_HERE = "test.sh: slow tests not run here, CI runs them: server/sim/**, scripts/e2e/**, scripts/deploy/**, runner/devin.test.ts, runner/devin-time.test.ts, runner/job-time.test.ts, runner/runner.test.ts, scripts/old-tests.test.ts, scripts/test.test.ts";

/** The line that names the slow tests left to CI, without the patterns given. */
function notRunHere(...own: string[]): string {
  return `test.sh: slow tests not run here, CI runs them: ${SLOW_PATTERNS.filter((p) => !own.includes(p)).join(", ")}`;
}

/** A directory for the ids a slow stand-in writes, whose processes are killed when the test ends. */
function idsDir(): string {
  const dir = tempDir("test-sh-ids-");
  onTestFinished(() => {
    for (const pid of readIds(dir)) if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  });
  return dir;
}

/** The ids a slow stand-in wrote, its own and its child's; 0 for one it did not write. */
function readIds(dir: string): number[] {
  return ["pid", "child"].map((f) => (existsSync(join(dir, f)) ? Number(readFileSync(join(dir, f), "utf8")) : 0));
}

/** Waits up to 30 seconds for each process to be gone: no state, or a zombie's. */
async function expectGone(pids: number[]): Promise<void> {
  for (const pid of pids) {
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => {
      const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
      if (stat !== "" && !stat.startsWith("Z")) throw new Error(`${pid} is still running: ${stat}`);
    }, { timeout: 30_000, interval: 100 });
  }
}

/** scripts/test.sh in the scratch repository, with model-check, conformance and test limits no check reaches unless
 * `extraEnv` says otherwise; a variable given as undefined is unset. */
function runTestSh(repo: string, args: string[], extraEnv: Record<string, string | undefined> = {}) {
  const marker = join(repo, "markers.log");
  if (existsSync(marker)) rmSync(marker);
  const env: NodeJS.ProcessEnv = { ...GIT_ENV, MARKER_FILE: marker, LIMIT_CONFIG: "100000", LIMIT_MODEL_CHECK: "100000", LIMIT_GRAPHS: "100000", LIMIT_CONFORMANCE: "100000", LIMIT_TESTS: "100000", ...extraEnv };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  const res = spawnSync("bash", ["scripts/test.sh", ...args], {
    cwd: repo,
    encoding: "utf8",
    env,
  });
  const markers = existsSync(marker)
    ? readFileSync(marker, "utf8").trim().split("\n").filter(Boolean)
    : [];
  return { ...res, markers };
}

function runChanged(repo: string, args: string[] = [], extraEnv: Record<string, string | undefined> = {}) {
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
  });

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
  });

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
  });

  test("the reduced fallback still runs the unit tests under server/ and scripts/", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "data.json"), "{\"x\":1}\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.markers).toContain("test:server");
    expect(r.markers).toContain("test:scripts");
  });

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
  });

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
  });

  test("a fallback with a file under server/sim or scripts/e2e runs that directory's tests, not the other's (#407)", () => {
    const cases: [string, string, (repo: string) => void][] = [
      ["a new .json file under server/sim", "server/sim/**", (repo) => writeFileSync(join(repo, "server", "sim", "new.json"), "{}\n")],
      ["a new .sh file under scripts/e2e", "scripts/e2e/**", (repo) => writeFileSync(join(repo, "scripts", "e2e", "new.sh"), "#!/usr/bin/env bash\n")],
      ["a simulation test moved out with git mv", "server/sim/**", (repo) => {
        mkdirSync(join(repo, "src", "deep"), { recursive: true });
        git(repo, "mv", "server/sim/two.test.ts", "src/deep/two.test.ts");
      }],
    ];
    for (const [name, own, change] of cases) {
      const repo = makeScratchRepo();
      change(repo);
      const r = runChanged(repo);
      expect(r.status, name).toBe(0);
      expect(r.stdout, name).toContain(`test.sh: reduced (1 files)\n`);
      expect(r.stdout, name).toContain(`${notRunHere(own)}\n`);
      const sim = own === "server/sim/**";
      const ran = sim ? ["full:aggregate", "sim:one", "sim:two", "test:a"] : ["e2e:e", "test:a"];
      const notRan = sim ? ["e2e:e"] : ["full:aggregate", "sim:one", "sim:two"];
      for (const mark of ran) {
        expect(r.markers, `${name}: ${mark}`).toContain(mark);
      }
      for (const mark of notRan) {
        expect(r.markers, `${name}: ${mark}`).not.toContain(mark);
      }
    }
  });

  test("a .ts change under runner/ runs related mode plus the RUNNER_SANDBOX=lima guard", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "runner", "helper.ts"), "export const h = 2;\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.markers).not.toContain("full:text-budget");
    expect(r.markers).toContain("lima:lima:runner.test.ts");
    expect(r.markers).toContain("lima:lima:runner-lease.test.ts");
    expect(r.stdout).toContain(notRunHere("runner/runner.test.ts"));
    expect(r.markers).not.toContain("sim:one");
  });

  test("a change with no file under server/sim or scripts/e2e runs no test there and says so (#310)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1; // edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.stdout).toContain(NOT_RUN_HERE);
    expect(r.markers).toEqual(["test:a"]);
  });

  test("a change outside together with an end-to-end file runs related with the end-to-end tests (#310)", () => {
    const repo = makeScratchRepo();
    for (const file of [join(repo, "src", "b.test.ts"), join(repo, "scripts", "e2e", "e.test.ts")]) {
      writeFileSync(file, readFileSync(file, "utf8") + "// edited\n");
    }
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (2 files)");
    expect(r.stdout).toContain(notRunHere("scripts/e2e/**"));
    expect([...r.markers].sort()).toEqual(["e2e:e", "test:b"]);
  });

  test("a changed simulation helper runs the simulation tests (#310)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "server", "sim", "harness.ts"), "export const s = 1; // edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.stdout).toContain(notRunHere("server/sim/**"));
    expect([...r.markers].sort()).toEqual(["sim:one", "sim:two", "test:h"]);
  });

  test("a change outside together with a simulation file runs related with the simulation tests (#310)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1; // edited\n");
    writeFileSync(join(repo, "server", "sim", "two.test.ts"), readFileSync(join(repo, "server", "sim", "two.test.ts"), "utf8") + "// edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (2 files)");
    expect(r.stdout).toContain(notRunHere("server/sim/**"));
    expect([...r.markers].sort()).toEqual(["sim:one", "sim:two", "test:a"]);
  });

  test("a change only whole-system tests import runs them, not the full suite (#310)", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "only-sim.ts"), "export const o = 1; // edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.stdout).not.toContain("not run here");
    expect(r.markers).toEqual(["sim:one"]);
  });

  test("a failing related test fails the run and shows vitest's output", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
    const r = runChanged(repo);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.stdout).toContain("AssertionError");
    expect(r.markers).toEqual(["test:a"]);
  });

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
  });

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
  });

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
  });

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
  });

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
  });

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
  });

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
  });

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
  });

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
  });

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
  });

  test("a prompt falls back, though a test names it", () => {
    expectFallback(["prompts/build.md"]);
  });

  test("wrangler.toml and the rest of the factory's and CI's configuration fall back, though a test names each", () => {
    expectFallback(["wrangler.toml", "wrangler.health.toml", "factory.config.json", "factory.deploy.json", ".github/CODEOWNERS", ".github/workflows/ci.yml"]);
  });

  test("the lock file, the TypeScript, vitest and vite configs and the test scripts fall back, though a test names each", () => {
    expectFallback(["package-lock.json", "tsconfig.json", "vitest.config.ts", "vitest.setup.ts", "vitest.e2e.config.mts", "vite.config.ts", "scripts/test.sh", "scripts/vitest-tmp.sh"]);
  });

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
  });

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
  });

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
  });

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
  });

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
  });

  test("a failed git grep fails the run", () => {
    const repo = makeScratchRepo();
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const binDir = tempDir("fake-git-");
    writeFileSync(join(binDir, "git"), `#!/usr/bin/env bash\n[[ $1 != grep ]] || exit 2\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
    writeFileSync(join(repo, "data.json"), "{\"x\":1}\n");
    const r = runChanged(repo, [], { PATH: `${binDir}:${process.env.PATH ?? ""}` });
    expect(r.status).toBe(2);
    expect(r.markers).toEqual([]);
  });
});

describe("scripts/test.sh --changed slow tests", () => {
  /**
   * A line of the slow tests: its pattern, its prefixes, the marks its tests leave in slowRepo, and its stand-in,
   * the test that alone imports src/only-<n>.ts and leaves the first mark.
   */
  const SLOW: { pattern: string; prefixes: string[]; marks: [string, ...string[]]; file: string }[] = [
    { pattern: "server/sim/**", prefixes: ["server/sim/"], marks: ["sim:one", "sim:two"], file: "server/sim/one.test.ts" },
    { pattern: "scripts/e2e/**", prefixes: ["scripts/e2e/"], marks: ["e2e:e"], file: "scripts/e2e/e.test.ts" },
    { pattern: "scripts/deploy/**", prefixes: ["scripts/deploy/"], marks: ["slow:deploy"], file: "scripts/deploy/d.test.ts" },
    { pattern: "runner/devin.test.ts", prefixes: ["runner/devin", "runner/test/fake-devin"], marks: ["slow:devin"], file: "runner/devin.test.ts" },
    { pattern: "runner/devin-time.test.ts", prefixes: ["runner/devin", "runner/test/fake-devin"], marks: ["slow:devin-time"], file: "runner/devin-time.test.ts" },
    { pattern: "runner/job-time.test.ts", prefixes: ["runner/job"], marks: ["slow:job-time"], file: "runner/job-time.test.ts" },
    { pattern: "runner/runner.test.ts", prefixes: ["runner/"], marks: ["lima::runner.test.ts"], file: "runner/runner.test.ts" },
    { pattern: "scripts/old-tests.test.ts", prefixes: ["scripts/old-tests"], marks: ["slow:old-tests"], file: "scripts/old-tests.test.ts" },
    { pattern: "scripts/test.test.ts", prefixes: ["scripts/test."], marks: ["slow:test"], file: "scripts/test.test.ts" },
  ];
  const PREFIXES = [...new Set(SLOW.flatMap((l) => l.prefixes))];
  /** The tests that import src/a.ts and are not slow. */
  const RELATED = ["test:a", "test:devin-main", "test:test-count", "lima::runner-lease.test.ts"];
  /** Every test that is not slow. */
  const NOT_SLOW = [
    "test:a", "test:b", "test:h", "test:server", "test:scripts", "test:devin-main", "test:test-count",
    "lima::runner-account.test.ts", "lima::runner-account-probe.test.ts", "lima::runner-lease.test.ts",
  ];

  /** The lines a path that starts with the prefix makes the change's own. */
  const ownLines = (prefix: string) =>
    SLOW.filter((l) => l.prefixes.includes(prefix) || (prefix.startsWith("runner/") && l.pattern === "runner/runner.test.ts"));
  /** The marks left, sorted, but the guard's and those of the full check. */
  const ran = (r: { markers: string[] }) => r.markers.filter((m) => !m.startsWith("lima:lima:") && !m.startsWith("full:")).sort();
  const sorted = (marks: string[]) => [...marks].sort();
  const use = (file: string, target: string, name: string, as: string) =>
    `import { ${name} as ${as} } from "${relative(dirname(file), target)}";\nexport const ${as}Used = ${as};\n`;

  /** The scratch repository with a stand-in for each slow line and two tests that are not slow, all importing src/a.ts. */
  function slowRepo(): string {
    const repo = makeScratchRepo();
    SLOW.forEach((line, i) => {
      writeFileSync(join(repo, "src", `only-${i + 1}.ts`), "export const o = 1;\n");
      const only = use(line.file, `src/only-${i + 1}.ts`, "o", "only");
      if (existsSync(join(repo, line.file))) appendFileSync(join(repo, line.file), only);
      else addTest(repo, line.file, line.marks[0], only + use(line.file, "src/a.ts", "a", "aa"));
    });
    for (const [file, mark] of [["runner/devin-main.test.ts", "test:devin-main"], ["scripts/test-count.test.ts", "test:test-count"]] as const) {
      addTest(repo, file, mark, use(file, "src/a.ts", "a", "aa"));
    }
    for (const file of ["runner/runner.test.ts", "runner/runner-lease.test.ts"]) {
      appendFileSync(join(repo, file), use(file, "src/a.ts", "a", "aa"));
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "slow tests");
    return repo;
  }

  function writeTs(repo: string, file: string): void {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), "export const x = 1;\n");
  }

  test("a change to what a slow test imports runs only the tests that are not slow, and names the nine", () => {
    const repo = slowRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1; // edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`test.sh: related (1 files)\n${NOT_RUN_HERE}\n`);
    expect(ran(r)).toEqual(sorted(RELATED));

    // A path that is a prefix with its last character replaced is not under it; runner/ takes those under it.
    const near = PREFIXES.filter((p) => p !== "runner/").map((p) => `${p.slice(0, -1)}x.ts`);
    expect(near).toContain("server/simx.ts");
    expect(near).toContain("scripts/testx.ts");
    for (const file of near) writeTs(repo, file);
    const nearly = runChanged(repo);
    expect(nearly.status).toBe(0);
    expect(nearly.stdout).toContain(`test.sh: related (9 files)\n${notRunHere("runner/runner.test.ts")}\n`);
    expect(ran(nearly)).toEqual(sorted([...RELATED, "lima::runner.test.ts"]));
  });

  test("a path under a prefix runs the tests of its lines, and names the rest", () => {
    const repo = slowRepo();
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1; // edited\n");
    for (const prefix of PREFIXES) {
      const file = `${prefix}x.ts`;
      writeTs(repo, file);
      const own = ownLines(prefix);
      const r = runChanged(repo);
      expect(r.status, file).toBe(0);
      expect(r.stdout, file).toContain(`test.sh: related (2 files)\n${notRunHere(...own.map((l) => l.pattern))}\n`);
      expect(ran(r), file).toEqual(sorted([...RELATED, ...own.flatMap((l) => l.marks)]));
      rmSync(join(repo, file));
    }
  });

  test("the fallback runs the tests that are not slow, and those of the lines whose prefix a rename's old path has", () => {
    const repo = slowRepo();
    writeFileSync(join(repo, "data.json"), "{\"x\":1}\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`test.sh: reduced (1 files)\n`);
    expect(r.stdout).toContain(`${NOT_RUN_HERE}\n`);
    expect(ran(r)).toEqual(sorted(NOT_SLOW));
    expect(r.markers).not.toContain("full:aggregate");
    git(repo, "checkout", "-q", "--", "data.json");

    for (const prefix of PREFIXES) writeTs(repo, `${prefix}old.ts`);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "old files");
    for (const prefix of PREFIXES) {
      const file = `${prefix}old.ts`;
      git(repo, "mv", file, "src/moved.ts");
      const own = ownLines(prefix);
      const moved = runChanged(repo);
      expect(moved.status, file).toBe(0);
      expect(moved.stdout, file).toContain(`test.sh: reduced (1 files)\n`);
      expect(moved.stdout, file).toContain(`${notRunHere(...own.map((l) => l.pattern))}\n`);
      expect(ran(moved), file).toEqual(sorted([...NOT_SLOW, ...own.flatMap((l) => l.marks)]));
      expect(moved.markers.includes("full:aggregate"), file).toBe(prefix === "server/sim/");
      git(repo, "reset", "-q", "--hard");
    }
  });

  test("a change to scripts/test.sh falls back with its own test and no other slow one", () => {
    const repo = slowRepo();
    appendFileSync(join(repo, "scripts", "test.sh"), "# edited\n");
    const r = runChanged(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: reduced (1 files)\ntest.sh: scripts/test.sh: can change every test, falling back\n");
    expect(r.stdout).toContain(`${notRunHere("scripts/test.test.ts")}\n`);
    expect(ran(r)).toEqual(sorted([...NOT_SLOW, "slow:test"]));
    expect(r.markers).not.toContain("full:aggregate");
  });

  test("a change only a slow test imports runs that test, and names none", () => {
    const repo = slowRepo();
    SLOW.forEach((line, i) => {
      const file = `src/only-${i + 1}.ts`;
      writeFileSync(join(repo, file), "export const o = 1; // edited\n");
      const r = runChanged(repo);
      expect(r.status, file).toBe(0);
      expect(r.stdout, file).toContain("test.sh: related (1 files)\n");
      expect(r.stdout, file).not.toContain("not run here");
      expect(ran(r), file).toEqual([line.marks[0]]);
      git(repo, "checkout", "-q", "--", file);
    });
  });

  test("with no argument every test and the aggregate check run, and none is named", () => {
    const repo = slowRepo();
    const r = runAll(repo);
    expect(r.status).toBe(0);
    expect(ran(r)).toEqual(sorted([...NOT_SLOW, ...SLOW.flatMap((l) => l.marks)]));
    expect(r.markers).toContain("full:aggregate");
    expect(r.stdout).not.toContain("not run here");
  });
});

describe("scripts/test.sh --changed model check", () => {
  const CFG = "\\* expect: pass\nSPECIFICATION Spec\n";
  const tla = (name: string, ...lines: string[]) => [`---- MODULE ${name} ----`, ...lines, "===="].join("\n") + "\n";
  const ONLY_BASE = "test.sh: model check of Base, User, changed or using what changed; CI checks every config\n";

  /**
   * The scratch repository with spec/Base, spec/User, which extends Base, and spec/Lone, each with a config.
   * With stop, a committed type error ends the fallback after the text budget, before any test.
   */
  function specRepo(stop = true): string {
    const repo = makeScratchRepo();
    mkdirSync(join(repo, "spec"));
    for (const [file, text] of [
      ["Base.tla", tla("Base", "EXTENDS Naturals")],
      ["Base.cfg", CFG],
      ["User.tla", tla("User", "EXTENDS Naturals,", "  \\* the module it checks", "  Base")],
      ["User.cfg", CFG],
      ["Lone.tla", tla("Lone")],
      ["Lone.cfg", CFG],
      ["Lone.small.cfg", CFG],
    ] as const) writeFileSync(join(repo, "spec", file), text);
    if (stop) writeFileSync(join(repo, "src", "b.ts"), "export const b: number = \"not a number\";\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "specs");
    return repo;
  }

  function edit(repo: string, file: string): void {
    writeFileSync(join(repo, file), readFileSync(join(repo, file), "utf8") + "\\* edited\n");
  }

  function runSpecs(repo: string, args: string[] = [], env: Record<string, string | undefined> = {}) {
    return runChanged(repo, args, { TLA2TOOLS: "/jar/tla2tools.jar", TLC_FAIL: "", ...env });
  }

  /** The model check's line and the stand-in's, then the fallback after them; no test ran. */
  function expectChecked(r: ReturnType<typeof runSpecs>, line: string, asked: string, name: string): void {
    const checked = `${line}stand-in tlc.sh: [${asked}]\n`;
    expect(r.stdout, name).toContain(checked);
    expect(r.stdout.indexOf(checked), name).toBeLessThan(r.stdout.indexOf("test.sh: reduced ("));
    expect(r.markers, name).toEqual(["full:text-budget"]);
    expect(r.stdout, name).not.toContain("stand-in fetch-tlc.sh");
  }

  test("a changed spec is model-checked with its users, before the tests, and so is a config", () => {
    const repo = specRepo();
    edit(repo, "spec/Base.tla");
    expectChecked(runSpecs(repo), ONLY_BASE, "Base User", "Base.tla");
    git(repo, "checkout", "-q", "--", "spec");
    edit(repo, "spec/Lone.small.cfg");
    expectChecked(runSpecs(repo), "test.sh: model check of Lone, changed or using what changed; CI checks every config\n", "Lone", "Lone.small.cfg");
  });

  test("a model check runs the tests after it when it passes", () => {
    const repo = specRepo(false);
    edit(repo, "spec/User.tla");
    const r = runSpecs(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("test.sh: model check of User, changed or using what changed; CI checks every config\nstand-in tlc.sh: [User]\n");
    expect(r.markers).toContain("test:a");
  });

  test("a committed change to a spec is model-checked against a base", () => {
    const repo = specRepo();
    edit(repo, "spec/User.tla");
    git(repo, "commit", "-q", "-am", "edit User");
    expectChecked(runSpecs(repo, ["HEAD~1"]), "test.sh: model check of User, changed or using what changed; CI checks every config\n", "User", "HEAD~1");
    expect(runSpecs(repo).stdout).not.toContain("model check");
  });

  test("with no change under spec/ no model check runs", () => {
    const repo = specRepo(false);
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1; // edited\n");
    const r = runSpecs(repo, [], { TLA2TOOLS: "" });
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("model check");
    expect(r.stdout).not.toContain("stand-in");
    expect(r.markers).toEqual(["test:a"]);
  });

  test("a new, a deleted and a renamed module are model-checked, and who uses the old name", () => {
    const repo = specRepo();
    writeFileSync(join(repo, "spec", "New.tla"), tla("New"));
    writeFileSync(join(repo, "spec", "New.cfg"), CFG);
    expectChecked(runSpecs(repo), "test.sh: model check of New, changed or using what changed; CI checks every config\n", "New", "new");
    rmSync(join(repo, "spec", "New.tla"));
    rmSync(join(repo, "spec", "New.cfg"));

    rmSync(join(repo, "spec", "Base.tla"));
    expectChecked(runSpecs(repo), ONLY_BASE, "Base User", "deleted, a config left");
    rmSync(join(repo, "spec", "Base.cfg"));
    expectChecked(runSpecs(repo), "test.sh: model check of User, changed or using what changed; CI checks every config\n", "User", "deleted");
    git(repo, "checkout", "-q", "--", "spec");

    git(repo, "mv", "spec/Base.tla", "spec/Basis.tla");
    git(repo, "mv", "spec/Base.cfg", "spec/Basis.cfg");
    expectChecked(runSpecs(repo), "test.sh: model check of Basis, User, changed or using what changed; CI checks every config\n", "Basis User", "renamed");
  });

  test("another file under spec/, or a spec it cannot read, model-checks every config", () => {
    const repo = specRepo();
    const every = "test.sh: model check of every config, as it cannot tell what changed; CI checks every config\n";
    writeFileSync(join(repo, "spec", "notes.txt"), "one\n");
    expectChecked(runSpecs(repo), every, "", "another file");
    rmSync(join(repo, "spec", "notes.txt"));
    writeFileSync(join(repo, "spec", "Lone.tla"), tla("Lone", "EXTENDS"));
    expectChecked(runSpecs(repo), every, "", "no name after EXTENDS");
  });

  test("a failing model check fails the command with its output, and no test runs", () => {
    const repo = specRepo(false);
    edit(repo, "spec/Base.tla");
    const r = runSpecs(repo, [], { TLC_FAIL: "1" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`${ONLY_BASE}stand-in tlc.sh: [Base User]\nFAIL Base: expect 'pass', exit 12\n`);
    expect(r.stdout).not.toContain("test.sh: reduced");
    expect(r.markers).toEqual([]);
  });

  test("a module that no config checks fails the command, and nothing runs", () => {
    const repo = specRepo(false);
    writeFileSync(join(repo, "spec", "New.tla"), tla("New"));
    const r = runSpecs(repo);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("spec/New.tla: no config checks it: give it a spec/New.cfg\n");
    expect(r.stdout).not.toContain("stand-in");
    expect(r.stdout).not.toContain("test.sh: reduced");
    expect(r.markers).toEqual([]);
  });

  test("the model checker is fetched first only when there is none", () => {
    const repo = specRepo();
    edit(repo, "spec/Base.tla");
    const fetched = runSpecs(repo, [], { TLA2TOOLS: "" });
    expect(fetched.stdout).toContain(`${ONLY_BASE}stand-in fetch-tlc.sh\nstand-in tlc.sh: [Base User]\n`);
    expectChecked(runSpecs(repo), ONLY_BASE, "Base User", "TLA2TOOLS");

    git(repo, "stash", "-q");
    mkdirSync(join(repo, ".tools"));
    writeFileSync(join(repo, ".tools", "tla2tools.jar"), "jar\n");
    git(repo, "add", "-f", ".tools/tla2tools.jar");
    git(repo, "commit", "-q", "-m", "a jar");
    git(repo, "stash", "pop", "-q");
    expectChecked(runSpecs(repo, [], { TLA2TOOLS: "" }), ONLY_BASE, "Base User", ".tools/tla2tools.jar");
  });

  // T434: a build's model check stops a config that has not ended in time and leaves it to CI.
  test("the model check gets its limits from LIMIT_CONFIG and LIMIT_MODEL_CHECK, or scripts/test.sh's own", () => {
    const repo = specRepo();
    edit(repo, "spec/Base.tla");
    const own = runSpecs(repo, [], { LIMIT_CONFIG: undefined, LIMIT_MODEL_CHECK: undefined });
    expect(own.stderr).toContain("stand-in tlc.sh: TLC_LIMITS [45 240]\n");
    const given = runSpecs(repo, [], { LIMIT_CONFIG: "7", LIMIT_MODEL_CHECK: "11" });
    expect(given.stderr).toContain("stand-in tlc.sh: TLC_LIMITS [7 11]\n");
  });

  test("a config not ended within LIMIT_CONFIG is stopped and left to CI, and the tests run after it", async () => {
    const repo = specRepo(false);
    copyFileSync(join(ROOT, "scripts", "tlc.sh"), join(repo, "scripts", "tlc.sh"));
    copyFileSync(join(ROOT, "scripts", "limit.ts"), join(repo, "scripts", "limit.ts"));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "the model check and its limit");
    // A stand-in java: for spec/Base.cfg it writes its id and a child's and waits two minutes, else finds no error.
    const ids = tempDir("test-sh-java-");
    mkdirSync(join(ids, "bin"));
    writeFileSync(
      join(ids, "bin", "java"),
      [
        "#!/usr/bin/env bash",
        "cfg=",
        'while [[ $# -gt 1 ]]; do [[ $1 == -config ]] && cfg=$2; shift; done',
        "if [[ $cfg == spec/Base.cfg ]]; then",
        "  sleep 120 >/dev/null 2>&1 &",
        "  c=$!",
        `  echo $c > '${ids}/child.tmp' && mv '${ids}/child.tmp' '${ids}/child'`,
        `  echo $$ > '${ids}/pid.tmp' && mv '${ids}/pid.tmp' '${ids}/pid'`,
        "  wait $c",
        "fi",
        "echo 'Model checking completed. No error has been found.'",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    edit(repo, "spec/Base.tla");
    const r = runSpecs(repo, [], { LIMIT_CONFIG: "1", PATH: `${join(ids, "bin")}:${process.env.PATH ?? ""}` });
    const pids = ["pid", "child"].map((f) => (existsSync(join(ids, f)) ? Number(readFileSync(join(ids, f), "utf8")) : 0));
    onTestFinished(() => {
      for (const pid of pids) if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^ok {3}User: /m);
    expect(r.stdout).not.toMatch(/^(ok|FAIL) +Base: /m);
    const line = "tlc.sh: left to CI, not ended within 1 s each and 100000 s in all: Base\n";
    expect(r.stdout).toContain(line);
    expect(r.stdout.indexOf(line)).toBeLessThan(r.stdout.indexOf("test.sh: reduced ("));
    expect(r.markers).toContain("test:a");
    for (const pid of pids) {
      expect(pid).toBeGreaterThan(0);
      await vi.waitFor(() => {
        const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
        if (stat !== "" && !stat.startsWith("Z")) throw new Error(`${pid} is still running: ${stat}`);
      }, { timeout: 30_000, interval: 100 });
    }
  });
});

describe("scripts/test.sh --changed conformance", () => {
  const CFG = "\\* expect: pass\nSPECIFICATION Spec\n";
  const tla = (name: string, ...lines: string[]) => [`---- MODULE ${name} ----`, ...lines, "===="].join("\n") + "\n";
  const line = (modules: string) => `test.sh: conformance of ${modules}; CI checks every module\nstand-in tlc-graphs.sh: [${modules.split(", ")[0]}]\n`;

  /**
   * The scratch repository with spec/Base, spec/User, which extends Base, and spec/Lone, each with a config;
   * core/base.ts and core/user.ts, each with a conformance test that leaves conform:<module>; Lone has none.
   * With stop, a committed type error ends the tests after the conformance, and a fallback after the text budget.
   */
  function conformRepo(stop = true): string {
    const repo = makeScratchRepo();
    mkdirSync(join(repo, "spec"));
    mkdirSync(join(repo, "core", "test"), { recursive: true });
    for (const [file, text] of [
      ["spec/Base.tla", tla("Base", "EXTENDS Naturals")],
      ["spec/Base.cfg", CFG],
      ["spec/User.tla", tla("User", "EXTENDS Base")],
      ["spec/User.cfg", CFG],
      ["spec/Lone.tla", tla("Lone")],
      ["spec/Lone.cfg", CFG],
      ["core/test/Base.conf.cfg", CFG],
      ["core/test/conform.ts", "export const conform = 1;\n"],
      ["core/fn.ts", "export const fn = 1;\n"],
    ] as const) writeFileSync(join(repo, file), text);
    for (const m of ["base", "user"]) {
      writeFileSync(join(repo, "core", `${m}.ts`), `export const ${m} = 1;\n`);
      writeFileSync(
        join(repo, "core", "test", `${m}.conformance.ts`),
        `import { appendFileSync } from "node:fs";
import { expect, test } from "vitest";
import { ${m} } from "../${m}.ts";
import { conform } from "./conform.ts";
test("conform:${m}", () => {
  if (process.env.MARKER_FILE) appendFileSync(process.env.MARKER_FILE, "conform:${m}\\n");
  expect(${m} + conform).toBe(2);
});
`,
      );
    }
    if (stop) writeFileSync(join(repo, "src", "b.ts"), "export const b: number = \"not a number\";\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "conformance");
    return repo;
  }

  function edit(repo: string, file: string, comment = "//"): void {
    writeFileSync(join(repo, file), readFileSync(join(repo, file), "utf8") + `${comment} edited\n`);
  }

  function runConform(repo: string, env: Record<string, string | undefined> = {}) {
    return runChanged(repo, [], { TLA2TOOLS: "/jar/tla2tools.jar", TLC_FAIL: "", GRAPH_FAIL: "", ...env });
  }

  test("a module's code makes its graphs and runs its conformance, before the tests", () => {
    const repo = conformRepo(false);
    edit(repo, "core/base.ts");
    const r = runConform(repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(line("Base"));
    expect(r.stdout.indexOf(line("Base"))).toBeLessThan(r.stdout.indexOf("test.sh: reduced ("));
    expect(r.stdout).not.toContain("model check");
    expect(r.markers[0]).toBe("conform:base");
    expect(r.markers).not.toContain("conform:user");
    expect(r.markers).toContain("test:a");
  });

  test("its conformance test and its config under core/test ask for it too", () => {
    const repo = conformRepo();
    for (const [file, comment] of [["core/test/base.conformance.ts", "//"], ["core/test/Base.conf.cfg", "\\*"]] as const) {
      edit(repo, file, comment);
      const r = runConform(repo);
      expect(r.stdout, file).toContain(line("Base"));
      expect(r.markers[0], file).toBe("conform:base");
      expect(r.markers, file).not.toContain("conform:user");
      git(repo, "checkout", "-q", "--", file);
    }
  });

  test("a changed spec asks for its module and who uses it, after the model check", () => {
    const repo = conformRepo();
    edit(repo, "spec/Base.tla", "\\*");
    const r = runConform(repo);
    const checked = "test.sh: model check of Base, User, changed or using what changed; CI checks every config\nstand-in tlc.sh: [Base User]\n";
    expect(r.stdout).toContain(`${checked}${line("Base, User")}`);
    expect(r.stdout.indexOf(line("Base, User"))).toBeLessThan(r.stdout.indexOf("test.sh: reduced ("));
    expect([...r.markers.slice(0, 2)].sort()).toEqual(["conform:base", "conform:user"]);
    expect(r.markers.slice(2)).toEqual(["full:text-budget"]);
  });

  test("neither a module's code nor its spec, nor how the graphs are made, runs no conformance", () => {
    const repo = conformRepo(false);
    const cases: [string, string][] = [["src/a.ts", "//"], ["core/fn.ts", "//"], ["spec/Lone.tla", "\\*"], ["scripts/tlc-graphs.sh", "#"]];
    for (const [file, comment] of cases) {
      edit(repo, file, comment);
      const r = runConform(repo, { GRAPH_FAIL: "1" });
      expect(r.stdout, file).not.toContain("conformance of");
      expect(r.stdout, file).not.toContain("stand-in tlc-graphs.sh");
      expect(r.markers.filter((m) => m.startsWith("conform:")), file).toEqual([]);
      git(repo, "checkout", "-q", "--", file);
    }
  });

  test("a shared file asks for every module", () => {
    const repo = conformRepo();
    for (const file of ["core/test/conform.ts", "vitest.conformance.config.ts"]) {
      edit(repo, file);
      const r = runConform(repo);
      expect(r.stdout, file).toContain(line("Base, User"));
      expect([...r.markers.slice(0, 2)].sort(), file).toEqual(["conform:base", "conform:user"]);
      git(repo, "checkout", "-q", "--", file);
    }
  });

  test("a renamed module's code asks for it by its old name", () => {
    const repo = conformRepo();
    git(repo, "mv", "core/user.ts", "core/other.ts");
    const r = runConform(repo);
    expect(r.stdout).toContain(line("User"));
    expect(r.status).not.toBe(0);
  });

  test("a failing conformance test fails the command, and no other test runs", () => {
    const repo = conformRepo(false);
    writeFileSync(join(repo, "core", "base.ts"), "export const base = 2;\n");
    const r = runConform(repo);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain(line("Base"));
    expect(r.stdout).not.toContain("test.sh: reduced");
    expect(r.stdout).not.toContain("test.sh: related");
    expect(r.markers).toEqual(["conform:base"]);
  });

  test("a graph that cannot be made fails the command, and no test runs", () => {
    const repo = conformRepo(false);
    edit(repo, "core/base.ts");
    const r = runConform(repo, { GRAPH_FAIL: "1" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`${line("Base")}graph of Base: TLC failed\n`);
    expect(r.stdout).not.toContain("test.sh: reduced");
    expect(r.markers).toEqual([]);
  });

  test("a conformance test with no spec of its module fails the command, before any graph or test", () => {
    const repo = conformRepo(false);
    addTest(repo, "core/test/gone.conformance.ts", "conform:gone", "");
    edit(repo, "core/base.ts");
    const r = runConform(repo);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("core/test/gone.conformance.ts: no spec/*.tla of its module");
    expect(r.stdout).not.toContain("conformance of");
    expect(r.stdout).not.toContain("stand-in tlc-graphs.sh");
    expect(r.markers).toEqual([]);
  });

  test("with no model checker it fetches one after the conformance line and before the graphs", () => {
    const repo = conformRepo(false);
    edit(repo, "core/base.ts");
    const fetched = runConform(repo, { TLA2TOOLS: "" });
    expect(fetched.stdout).toContain("test.sh: conformance of Base; CI checks every module\nstand-in fetch-tlc.sh\nstand-in tlc-graphs.sh: [Base]\n");
    const given = runConform(repo);
    expect(given.stdout).toContain(line("Base"));
    expect(given.stdout).not.toContain("stand-in fetch-tlc.sh");
  });

  // T435: a build's conformance goes module by module, within LIMIT_GRAPHS each and LIMIT_CONFORMANCE in all.
  const LEFT = "test.sh: left to CI, not ended within";

  test("each module's graphs are made, then its test runs, before the next module's graphs", () => {
    const repo = conformRepo();
    edit(repo, "core/test/conform.ts");
    const r = runConform(repo);
    const base = r.stdout.indexOf("stand-in tlc-graphs.sh: [Base]\n");
    const baseRun = r.stdout.indexOf(" RUN ", base);
    const user = r.stdout.indexOf("stand-in tlc-graphs.sh: [User]\n");
    const userRun = r.stdout.indexOf(" RUN ", user);
    expect(base, r.stdout).toBeGreaterThanOrEqual(0);
    expect(baseRun).toBeGreaterThan(base);
    expect(user).toBeGreaterThan(baseRun);
    expect(userRun).toBeGreaterThan(user);
    expect(r.markers.slice(0, 2)).toEqual(["conform:base", "conform:user"]);
    expect(r.stdout).not.toContain("left to CI");
  });

  test("a module's graphs not made within LIMIT_GRAPHS are stopped, deleted and left to CI, and the next module runs", async () => {
    const repo = conformRepo(false);
    const ids = idsDir();
    edit(repo, "core/test/conform.ts");
    // 1 second, or twice as many while Base's stand-in was stopped before its ids, or User's before its end.
    let seconds = 1;
    let r = runConform(repo, { GRAPH_SLOW: "Base", GRAPH_IDS: ids, LIMIT_GRAPHS: "1" });
    while (seconds < 32 && (readIds(ids).includes(0) || r.stdout.includes("conformance of Base, User\n"))) {
      seconds *= 2;
      r = runConform(repo, { GRAPH_SLOW: "Base", GRAPH_IDS: ids, LIMIT_GRAPHS: String(seconds) });
    }
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const left = `${LEFT} ${seconds} s of graphs each and 100000 s in all: conformance of Base\n`;
    expect(r.stdout).toContain(left);
    expect(r.stdout.indexOf(left)).toBeLessThan(r.stdout.indexOf("test.sh: reduced ("));
    expect(r.markers).toContain("conform:user");
    expect(r.markers).toContain("test:a");
    expect(r.markers).not.toContain("conform:base");
    expect(readdirSync(join(repo, ".tlc", "graph"))).toEqual(["User.conf.dot"]);
    expect(readFileSync(join(repo, ".tlc", "graph", "User.conf.dot"), "utf8")).toBe("whole\n");
    await expectGone(readIds(ids));
  });

  test("a module with no time left of LIMIT_CONFORMANCE is left to CI, with no graphs made", async () => {
    const repo = conformRepo(false);
    const ids = idsDir();
    edit(repo, "core/test/conform.ts");
    // 2 seconds, or twice as many while Base's stand-in was stopped before its ids.
    let seconds = 2;
    let r = runConform(repo, { GRAPH_SLOW: "Base", GRAPH_IDS: ids, LIMIT_CONFORMANCE: "2" });
    while (seconds < 32 && readIds(ids).includes(0)) {
      seconds *= 2;
      r = runConform(repo, { GRAPH_SLOW: "Base", GRAPH_IDS: ids, LIMIT_CONFORMANCE: String(seconds) });
    }
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`${LEFT} 100000 s of graphs each and ${seconds} s in all: conformance of Base, User\n`);
    expect(r.stdout).not.toContain("stand-in tlc-graphs.sh: [User]");
    expect(r.markers.filter((m) => m.startsWith("conform:"))).toEqual([]);
    expect(r.markers).toContain("test:a");
    await expectGone(readIds(ids));
  });

  test("a conformance test not ended within LIMIT_CONFORMANCE is stopped and left to CI", async () => {
    const repo = conformRepo(false);
    const ids = idsDir();
    writeFileSync(
      join(repo, "core", "test", "base.conformance.ts"),
      `import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { test } from "vitest";
test("conform:base", async () => {
  const ids = process.env.GRAPH_IDS ?? "";
  const child = spawn("sleep", ["120"], { stdio: "ignore" });
  writeFileSync(ids + "/child.tmp", String(child.pid));
  renameSync(ids + "/child.tmp", ids + "/child");
  writeFileSync(ids + "/pid.tmp", String(process.pid));
  renameSync(ids + "/pid.tmp", ids + "/pid");
  await new Promise((resolve) => setTimeout(resolve, 120_000));
}, 300_000);
`,
    );
    git(repo, "commit", "-q", "-am", "a slow conformance test");
    edit(repo, "core/base.ts");
    // 2 seconds, or twice as many while vitest was stopped before the test began: so a slow machine starts it too.
    for (let seconds = 2; seconds <= 32 && readIds(ids).includes(0); seconds *= 2) {
      const r = runConform(repo, { GRAPH_IDS: ids, LIMIT_CONFORMANCE: String(seconds) });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(`${LEFT} 100000 s of graphs each and ${seconds} s in all: conformance of Base\n`);
      expect(r.markers).toContain("test:a");
    }
    await expectGone(readIds(ids));
  });

  test("the graphs get the lesser of LIMIT_GRAPHS and what is left of LIMIT_CONFORMANCE, the test what is left", () => {
    const repo = conformRepo(false);
    const log = join(tempDir("test-sh-limit-"), "limit.log");
    // A stand-in for scripts/limit.ts: it notes its seconds and the command, then runs the command with no limit.
    // After the graphs' call it waits over a second, so what is left for the test is less than the whole.
    writeFileSync(
      join(repo, "scripts", "limit.ts"),
      `import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
const [seconds, command, ...args] = process.argv.slice(2);
appendFileSync(process.env.LIMIT_LOG ?? "", seconds + " " + command + "\\n");
if (command === "scripts/tlc-graphs.sh") spawnSync("sleep", ["1.1"]);
process.exit(spawnSync(command ?? "", args, { stdio: "inherit" }).status ?? 1);
`,
    );
    git(repo, "commit", "-q", "-am", "a stand-in for the limit");
    edit(repo, "core/base.ts");
    const own = readFileSync(join(ROOT, "scripts", "test.sh"), "utf8");
    const ownLimit = (name: string) => Number(new RegExp(`^limit_\\w+=\\$\\{${name}:-(\\d+)\\}$`, "m").exec(own)?.[1]);
    const limits = (env: Record<string, string | undefined>) => {
      rmSync(log, { force: true });
      const r = runConform(repo, { LIMIT_LOG: log, ...env });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      // The tests' runs have their own limit (T436).
      const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => l.split(" ")).filter((c) => c[1] !== "scripts/vitest-tmp.sh");
      expect(calls.map((c) => c[1])).toEqual(["scripts/tlc-graphs.sh", "node_modules/.bin/vitest"]);
      return calls.map((c) => Number(c[0]));
    };
    const [graphs, test] = limits({ LIMIT_GRAPHS: undefined, LIMIT_CONFORMANCE: undefined });
    expect(ownLimit("LIMIT_GRAPHS")).toBe(45);
    expect(graphs).toBe(ownLimit("LIMIT_GRAPHS"));
    expect(test).toBeGreaterThan(0);
    expect(test).toBeLessThan(ownLimit("LIMIT_CONFORMANCE"));
    expect(limits({ LIMIT_GRAPHS: "500", LIMIT_CONFORMANCE: "200" })[0]).toBeLessThanOrEqual(200);
    expect(limits({ LIMIT_GRAPHS: "7" })[0]).toBe(7);
  });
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
    expect(r.stdout).not.toContain("not run here");
    expect(r.stdout).not.toContain("reduced");
  });

  test("a committed type error fails the fallback and the full check before any test runs", () => {
    const repo = makeScratchRepo();
    writeFileSync(join(repo, "src", "b.ts"), "export const b: number = \"not a number\";\n");
    git(repo, "commit", "-q", "-am", "type error");
    writeFileSync(join(repo, "data.json"), "{\"x\":1}\n");
    for (const [name, r] of [["--changed", runChanged(repo)], ["no argument", runAll(repo)]] as const) {
      expect(r.status, name).not.toBe(0);
      expect(r.markers, name).toEqual(["full:text-budget"]);
    }
  });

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
  });
});

describe("scripts/test.sh --changed tests' limits", () => {
  // T436: the runs of scripts/vitest-tmp.sh in a build have LIMIT_TESTS in all; what is not ended in it is left to CI.
  const own = () => readFileSync(join(ROOT, "scripts", "test.sh"), "utf8");
  const ownLimit = (name: string) => Number(new RegExp(`^limit_\\w+=\\$\\{${name}:-(\\d+)\\}$`, "m").exec(own())?.[1]);
  /** The pattern scripts/test.sh finds a failed test file with, as a line of vitest's output. */
  const failedFile = () => new RegExp(/grep -qE '([^']+)'/.exec(own())?.[1] ?? "no pattern", "gm");
  const STOPPED = "test.sh: the tests have not ended within";
  const left = (seconds: number) => `test.sh: left to CI, not ended within ${seconds} s: the tests\n`;
  const lima = (r: { markers: string[] }) => r.markers.filter((m) => m.startsWith("lima:lima:"));

  /** Commits src/slow.test.ts, which imports runner/helper.ts, writes its id and a child's to TEST_IDS and waits two minutes. */
  function addSlow(repo: string): void {
    writeFileSync(
      join(repo, "src", "slow.test.ts"),
      `import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { test } from "vitest";
import { h } from "../runner/helper.ts";
test("slow", async () => {
  const ids = process.env.TEST_IDS ?? "";
  const child = spawn("sleep", ["120"], { stdio: "ignore" });
  writeFileSync(ids + "/child.tmp", String(child.pid));
  renameSync(ids + "/child.tmp", ids + "/child");
  writeFileSync(ids + "/pid.tmp", String(process.pid));
  renameSync(ids + "/pid.tmp", ids + "/pid");
  await new Promise((resolve) => setTimeout(resolve, 120_000 * h));
}, 300_000);
`,
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "a slow test");
  }

  /** Commits src/b.test.ts failing. */
  function failB(repo: string): void {
    const file = join(repo, "src", "b.test.ts");
    // Larger than the slow test: with one processor vitest runs the larger file first, and the failing file must be listed.
    writeFileSync(file, readFileSync(file, "utf8").replace("expect(2).toBe(2);", "expect(2).toBe(3);") + "//" + "x".repeat(2000) + "\n");
    git(repo, "commit", "-q", "-am", "failing test");
  }

  /** `--changed` with LIMIT_TESTS of 2 seconds, or twice as many while vitest was stopped before the slow test began. */
  function runStopped(repo: string, ids: string, env: Record<string, string> = {}, seconds = 2) {
    let r = runChanged(repo, [], { TEST_IDS: ids, LIMIT_TESTS: String(seconds), ...env });
    while (seconds < 32 && readIds(ids).includes(0)) {
      seconds *= 2;
      r = runChanged(repo, [], { TEST_IDS: ids, LIMIT_TESTS: String(seconds), ...env });
    }
    return { r, seconds };
  }

  test("the tests' limit, with the model check's and the conformance's, a type check and the lima guard, fits in 24 minutes", () => {
    const [config, modelCheck, graphs, conformance, tests] =
      ["LIMIT_CONFIG", "LIMIT_MODEL_CHECK", "LIMIT_GRAPHS", "LIMIT_CONFORMANCE", "LIMIT_TESTS"].map(ownLimit);
    for (const n of [config, modelCheck, graphs, conformance, tests]) expect(n).toBeGreaterThan(0);
    expect(config).toBeLessThanOrEqual(modelCheck!);
    expect(graphs).toBeLessThanOrEqual(conformance!);
    expect(tests).toBeGreaterThanOrEqual(840);
    expect(modelCheck! + conformance! + tests! + 70 + 100).toBeLessThan(24 * 60);
  });

  test("each run of the tests gets what is left of LIMIT_TESTS, or scripts/test.sh's own", () => {
    const repo = makeScratchRepo();
    const log = join(tempDir("test-sh-limit-"), "limit.log");
    // A stand-in for scripts/limit.ts: it notes its seconds and the command, then runs the command with no limit.
    writeFileSync(
      join(repo, "scripts", "limit.ts"),
      `import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
const [seconds, command, ...args] = process.argv.slice(2);
appendFileSync(process.env.LIMIT_LOG ?? "", [seconds, command, args[0] ?? ""].join(" ") + "\\n");
process.exit(spawnSync(command ?? "", args, { stdio: "inherit" }).status ?? 1);
`,
    );
    // A stand-in for scripts/vitest-tmp.sh, whose related run takes 2 seconds and finds no test.
    writeFileSync(
      join(repo, "scripts", "vitest-tmp.sh"),
      `#!/usr/bin/env bash\nif [[ $1 == related ]]; then sleep 2; echo "No affected test files found"; fi\n`,
      { mode: 0o755 },
    );
    git(repo, "commit", "-q", "-am", "stand-ins for the limit and the tests");
    writeFileSync(join(repo, "src", "b.ts"), "export const b = 2; // edited\n");
    const limits = (env: Record<string, string | undefined>) => {
      rmSync(log, { force: true });
      const r = runChanged(repo, [], { LIMIT_LOG: log, ...env });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain("test.sh: reduced (1 files, no related tests)");
      const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => l.split(" "));
      expect(calls.map((c) => c.slice(1))).toEqual([
        ["scripts/vitest-tmp.sh", "related"],
        ["scripts/vitest-tmp.sh", "related"],
        ["scripts/vitest-tmp.sh", "--exclude"],
      ]);
      return calls.map((c) => Number(c[0]));
    };
    const [first, second, third] = limits({ LIMIT_TESTS: "1000" });
    expect(first).toBe(1000);
    expect(second).toBeLessThanOrEqual(998);
    expect(third).toBeLessThanOrEqual(996);
    expect(third).toBeGreaterThan(0);
    expect(ownLimit("LIMIT_TESTS")).toBe(840);
    expect(limits({ LIMIT_TESTS: undefined })[0]).toBe(ownLimit("LIMIT_TESTS"));
  });

  test("related tests not ended within LIMIT_TESTS are stopped and left to CI, and the lima guard runs", async () => {
    const repo = makeScratchRepo();
    addSlow(repo);
    const ids = idsDir();
    const tmp = tempDir("test-sh-tmp-");
    writeFileSync(join(repo, "runner", "helper.ts"), "export const h = 1; // edited\n");
    const { r, seconds } = runStopped(repo, ids, { TMPDIR: tmp });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("test.sh: related (1 files)");
    expect(r.stdout).toContain(left(seconds));
    expect(r.stdout).not.toContain(STOPPED);
    expect(lima(r)).toContain("lima:lima:runner.test.ts");
    expect(readdirSync(tmp)).toEqual([]);
    await expectGone(readIds(ids));
  });

  test("a fallback's tests not ended within LIMIT_TESTS are stopped and left to CI, with no aggregate check", async () => {
    const repo = makeScratchRepo();
    addSlow(repo);
    const ids = idsDir();
    writeFileSync(join(repo, "server", "sim", "data.json"), "{}\n");
    const { r, seconds } = runStopped(repo, ids);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("test.sh: reduced (1 files)");
    expect(r.stdout).toContain(left(seconds));
    expect(r.markers).not.toContain("full:aggregate");
    expect(lima(r)).toContain("lima:lima:runner.test.ts");
    await expectGone(readIds(ids));
  });

  test("the pattern of a failed test file finds a failing file, one that cannot be read and those whose hooks fail, and no other", () => {
    const repo = makeScratchRepo();
    failB(repo);
    writeFileSync(join(repo, "server", "broken.test.ts"), 'import { x } from "./not-there.ts";\nexport const y = x;\n');
    git(repo, "add", "-A");
    for (const hook of ["beforeAll", "afterAll"]) {
      writeFileSync(
        join(repo, "server", `${hook}.test.ts`),
        `import { ${hook}, test } from "vitest";\n${hook}(() => { throw new Error("hook"); });\ntest("t", () => {});\n`,
      );
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "a test that cannot be read, and two whose hooks fail");
    writeFileSync(join(repo, "data.json"), "{\"x\":1}\n");
    // FORCE_COLOR as CI's CI variable: vitest colours its output then, unless scripts/test.sh says not to.
    for (const agent of [undefined, "1"]) {
      const r = runChanged(repo, [], { FORCE_COLOR: "1", AI_AGENT: agent, CLAUDECODE: undefined, CLAUDE_CODE: undefined });
      expect(r.status, r.stdout + r.stderr).not.toBe(0);
      expect(r.stdout).toContain("test.sh: reduced (1 files)");
      const files = [...r.stdout.matchAll(failedFile())].map((m) => m[0].split(" ")[2]).sort();
      expect(files, r.stdout).toEqual(["server/afterAll.test.ts", "server/beforeAll.test.ts", "server/broken.test.ts", "src/b.test.ts"]);
    }
  });

  for (const [name, changed, mode] of [["a fallback's", "data.json", "reduced"], ["related", "runner/helper.ts", "related"]] as const) {
    test(`${name} tests stopped at LIMIT_TESTS after a test file had failed fail the command, with no lima guard`, async () => {
      const repo = makeScratchRepo();
      failB(repo);
      addSlow(repo);
      // No cache of earlier runs, which the scratch repositories share through node_modules: vitest then orders
      // the files by their size alone, so with one processor the failing file runs first on any machine.
      writeFileSync(join(repo, "vitest.config.mjs"), "export default { test: { cache: false } };\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "no cache of earlier runs");
      const ids = idsDir();
      writeFileSync(join(repo, changed), changed === "data.json" ? "{\"x\":1}\n" : "export const h = 1; // edited\n");
      // Uncommitted, so that `related` runs it.
      const failing = join(repo, "src", "b.test.ts");
      if (mode === "related") writeFileSync(failing, readFileSync(failing, "utf8") + "// edited\n");
      const { r, seconds } = runStopped(repo, ids, { FORCE_COLOR: "1" }, 15);
      expect(r.stdout).toContain(`test.sh: ${mode} (`);
      // What vitest printed for the failing file, not scripts/test.sh's pattern: with that pattern broken, the case fails.
      const listed = "\n ❯ src/b.test.ts (1 test | 1 failed)";
      if (r.stdout.includes(listed)) {
        expect(r.status, r.stdout + r.stderr).toBe(1);
        expect(r.stdout).toContain(`${STOPPED} ${seconds} s, and a test file had failed by then\n`);
        expect(r.stdout).not.toContain("left to CI");
        expect(lima(r)).toEqual([]);
      } else {
        // A machine too slow for the failing file to end within the limit: vitest listed it in no way.
        expect(r.stdout).not.toContain("src/b.test.ts (");
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(r.stdout).toContain(left(seconds));
      }
      await expectGone(readIds(ids));
    });
  }

  test("with no argument the tests have no limit", () => {
    const repo = makeScratchRepo();
    addTest(repo, "src/load.test.ts", "test:load", "await new Promise((resolve) => setTimeout(resolve, 3_000));");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "a test file that takes 3 seconds to load");
    const r = runTestSh(repo, [], { LIMIT_TESTS: "1" });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.markers).toContain("test:load");
    expect(r.stdout).not.toContain("left to CI");
  });
});
