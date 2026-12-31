import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "../core/test/temp.ts";
import { countProblems, readFloor, readReports } from "./test-count.ts";

const ROOT = resolve(new URL("..", import.meta.url).pathname);
const FLOOR = "scripts/tests.floor";

const report = (name: string, ...statuses: string[]) => ({ name, statuses });
const passed = (n: number) => Array.from({ length: n }, () => "passed");

function writeReport(dir: string, name: string, statuses: string[]): void {
  const testResults = [{ assertionResults: statuses.map((status, i) => ({ title: `t${i}`, status })) }];
  writeFileSync(join(dir, name), JSON.stringify({ testResults }));
}

describe("scripts/test-count.ts", () => {
  test("countProblems: nothing at or above the floor; below it, a missing shard, two shard counts, no report, a bad floor, a stray or a second report of a shard each say so", () => {
    const two = [report("tests-1-of-2.json", ...passed(2), "skipped"), report("tests-2-of-2.json", ...passed(3), "todo")];
    expect(countProblems(two, 5)).toEqual({ ran: 5, problems: [] });
    expect(countProblems(two, 4)).toEqual({ ran: 5, problems: [] });
    expect(countProblems(two, 6)).toEqual({ ran: 5, problems: [`5 tests ran, ${FLOOR} says at least 6`] });
    expect(countProblems([two[0]!], 1)).toEqual({ ran: 2, problems: ["no report of shard 2 of 2"] });
    expect(countProblems([two[0]!, report("tests-2-of-3.json", "passed")], 1).problems)
      .toEqual(["the reports disagree on the number of shards: 2, 3"]);
    expect(countProblems([], 1)).toEqual({ ran: 0, problems: ["no report at all", `0 tests ran, ${FLOOR} says at least 1`] });
    expect(countProblems(two, NaN).problems).toEqual([`${FLOOR} holds NaN, not a whole number above 0`]);
    expect(countProblems(two, 0).problems).toEqual([`${FLOOR} holds 0, not a whole number above 0`]);
    const stray = [report("tests-01-of-2.json", ...passed(4)), report("tests-3-of-2.json", ...passed(4))];
    expect(countProblems([...two, ...stray], 1)).toEqual({
      ran: 5,
      problems: ["tests-01-of-2.json is not the report of a shard", "tests-3-of-2.json is not the report of a shard"],
    });
    expect(countProblems([...two, report("tests-0-of-2.json", "passed"), report("tests-1-of-02.json", "passed")], 1).problems)
      .toEqual(["tests-0-of-2.json is not the report of a shard", "tests-1-of-02.json is not the report of a shard"]);
    expect(countProblems([...two, report("tests-2-of-2.json", ...passed(4))], 1))
      .toEqual({ ran: 5, problems: ["two reports of shard 2 of 2"] });
  });

  test("a shard's run writes a report, and a skipped or todo test in it did not run", () => {
    const repo = tempDir("test-count-");
    mkdirSync(join(repo, "scripts"));
    symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"));
    copyFileSync(join(ROOT, "scripts/vitest-tmp.sh"), join(repo, "scripts/vitest-tmp.sh"));
    copyFileSync(join(ROOT, "scripts/hang-reporter.ts"), join(repo, "scripts/hang-reporter.ts"));
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "scratch", private: true, type: "module" }) + "\n");
    writeFileSync(
      join(repo, "one.test.ts"),
      `import { test } from "vitest";\ntest("passes", () => {});\ntest.skip("skipped", () => {});\ntest.todo("todo");\n`,
    );
    const summaries = join(repo, "summaries");
    const env: NodeJS.ProcessEnv = { ...process.env, SIM_SUMMARY_DIR: summaries, GITHUB_ACTIONS: "true" };
    delete env["GITHUB_STEP_SUMMARY"];
    const r = spawnSync("bash", ["scripts/vitest-tmp.sh", "--shard=1/1"], { cwd: repo, encoding: "utf8", env });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const reports = readReports(summaries);
    expect(reports.map((x) => x.name)).toEqual(["tests-1-of-1.json"]);
    expect([...reports[0]!.statuses].sort()).toEqual(["passed", "skipped", "todo"]);
    expect(countProblems(reports, 1)).toEqual({ ran: 1, problems: [] });
  });

  test("CI's aggregate check fails on the count alone", () => {
    const dir = tempDir("test-count-ci-");
    writeReport(dir, "tests-1-of-1.json", ["passed"]);
    const run = (ci: string) =>
      spawnSync("node", ["server/sim/check-aggregate.ts", dir], { cwd: ROOT, encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: ci } });
    const ci = run("true");
    expect(ci.status).toBe(1);
    expect(ci.stderr).toContain(`tests: 1 tests ran, ${FLOOR} says at least ${readFloor()}\n`);
    expect(ci.stderr + ci.stdout).not.toContain("sim aggregate");
    writeReport(dir, "tests-1-of-1.json", passed(readFloor()));
    const enough = run("true");
    expect(enough.stdout).toContain(`tests: ${readFloor()} ran (floor: ${readFloor()})\n`);
    expect(enough.status, "the simulation's summaries are missing").toBe(1);
    const local = run("false");
    expect(local.stderr + local.stdout).not.toMatch(/floor/);
  });

  test(`${FLOOR} holds a whole number above 0`, () => {
    const raw = readFileSync(join(ROOT, FLOOR), "utf8");
    expect(raw).toMatch(/^[1-9]\d*\n$/);
  });
});
