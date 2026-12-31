import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, test } from "vitest";
import { tempDir } from "../core/test/temp.ts";

const ROOT = resolve(new URL("..", import.meta.url).pathname);

// scripts/vitest-tmp.sh in a scratch project of this repository's configuration, with one test file and
// a limit of 3 s. A test there that must not be hurried, on a busy machine, has 300_000 of its own.
// In CI vitest prints in colour, so the colour codes are taken out of what it prints.
function run(tests: string, ci: boolean, grace = 60_000) {
  const repo = tempDir("hang-reporter-");
  mkdirSync(join(repo, "scripts"));
  symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"));
  for (const f of ["package.json", "vitest.config.ts", "vitest.setup.ts", "scripts/vitest-tmp.sh", "scripts/hang-reporter.ts"]) {
    copyFileSync(join(ROOT, f), join(repo, f));
  }
  writeFileSync(join(repo, "a.test.ts"), tests);
  const env: NodeJS.ProcessEnv = { ...process.env, HANG_GRACE_MS: String(grace) };
  delete env["GITHUB_STEP_SUMMARY"];
  delete env["SIM_SUMMARY_DIR"];
  if (ci) env["GITHUB_ACTIONS"] = "true";
  else delete env["GITHUB_ACTIONS"];
  const r = spawnSync("bash", ["scripts/vitest-tmp.sh", "--testTimeout=3000"], { cwd: repo, encoding: "utf8", env });
  return { status: r.status, out: stripVTControlCharacters(r.stdout + r.stderr) };
}

const TWO_HANG = `import { expect, test } from "vitest";
test("wrong", () => { expect("the wrong one").toBe("right"); }, 300_000);
test("hangs first", () => new Promise(() => {}));
test("hangs second", () => new Promise(() => {}));
test("one more", () => {}, 300_000);
`;
const NAMED = "::error::hung: a.test.ts > hangs first, 3 s; the run ends here, and the tests after it are not run";
const LEFT = "is left behind";

describe("scripts/hang-reporter.ts", () => {
  test("in CI the first test over its limit ends the run, with exit 1 and its name", () => {
    const r = run(TWO_HANG, true);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(NAMED);
    expect(r.out).toContain(`expected 'the wrong one' to be 'right'`);
    expect(r.out).toMatch(/Tests {2}2 failed \| 2 skipped \(4\)/);
    expect(r.out).not.toContain(LEFT);
  });

  test("a run that a hanging test's clean-up holds is left behind after the grace, with exit 1", () => {
    const r = run(`import { onTestFinished, test } from "vitest";
test("hangs first", () => {
  onTestFinished(() => new Promise((done) => setTimeout(done, 60_000)));
  return new Promise(() => {});
});
`, true, 2_000);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(NAMED);
    expect(r.out).toContain(LEFT);
    expect(r.out).not.toContain("Test Files");
  });

  test("a slow clean-up and a test.fails that hangs end nothing", () => {
    const r = run(`import { onTestFinished, test } from "vitest";
test.fails("hangs, as it should", () => new Promise(() => {}));
test("cleans up slowly", () => {
  onTestFinished(() => new Promise((done) => setTimeout(done, 4_000)));
});
`, true);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("over its limit");
    expect(r.out).not.toContain("hung:");
  });

  test("outside CI the tests after a hanging one are run", () => {
    const r = run(TWO_HANG, false);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/Tests {2}3 failed \| 1 passed \(4\)/);
    expect(r.out).not.toContain("hung:");
  });
});
