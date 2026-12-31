// Which lines of a change get planted faults, and which of its own tests run against them (T445).
//
//   node scripts/survivors.ts --plan <base>
//
// Run at the root of a checkout whose HEAD is the change: the change is HEAD against the merge base
// of <base> and HEAD. Prints a line `plant <file>:<first>-<last>` for each run of lines it adds to a
// product file, numbered as in HEAD; a line `test <file>` for each of its own tests: each changed
// test HEAD holds, and the test beside each planted file; a line `left <file>: <why>` for each of
// them that `slow_tests` of scripts/test.sh names. Imports only Node's own modules.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const USAGE = "usage: node scripts/survivors.ts --plan <base>";

const PATH = /^(?!.*(?:\.\.|\/\.?\/))[A-Za-z0-9_][A-Za-z0-9_./-]*\.ts$/;
const PRODUCT_DIRS = ["core/", "server/", "runner/", "scripts/"];
const NOT_PRODUCT = /(?:^|\/)(?:test|sim|e2e)\/|(?:^|\/)fake-[^/]*$|\.(?:test|conformance|d)\.ts$/;
const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const SLOW_TABLE = /^slow_tests=\(\n((?:  '[^'\n]+'\n)+)\)$/m;
// A path of a slow pattern: a file, or the directory before `/**`.
const PATTERN_PATH = /^(?!.*(?:\.\.|\/\.?\/|\/$))[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
const SLOW_WHY = "a slow test, left to CI's own run";

export type Run = [first: number, last: number];
export type Plan = { plant: { file: string; lines: Run }[]; tests: string[]; left: { file: string; why: string }[] };

export function isProduct(path: string): boolean {
  return PATH.test(path) && PRODUCT_DIRS.some((d) => path.startsWith(d)) && !NOT_PRODUCT.test(path);
}

export function isTest(path: string): boolean {
  return PATH.test(path) && path.endsWith(".test.ts");
}

// Each file a diff of --unified=0 names with `+++ b/<path>`, if PATH takes it, with the runs of
// lines it adds, numbered as in the new file.
export function changedLines(diff: string): Map<string, Run[]> {
  const changed = new Map<string, Run[]>();
  let runs: Run[] | null = null;
  let inHunk = 0;
  let next = 0;
  for (const line of diff.split("\n")) {
    if (inHunk > 0) {
      if (line.startsWith("\\")) continue;
      inHunk--;
      if (line.startsWith("+")) {
        const last = runs?.at(-1);
        if (last !== undefined && last[1] === next - 1) last[1] = next;
        else runs?.push([next, next]);
        next++;
      }
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk !== null) {
      inHunk = Number(hunk[1] ?? 1) + Number(hunk[3] ?? 1);
      next = Number(hunk[2]);
    } else if (line.startsWith("diff ")) {
      runs = null;
    } else if (line.startsWith("+++ ")) {
      const path = line.startsWith("+++ b/") ? line.slice("+++ b/".length) : "";
      runs = PATH.test(path) ? (changed.get(path) ?? []) : null;
      if (runs !== null) changed.set(path, runs);
    }
  }
  return changed;
}

// The patterns of the table slow_tests of scripts/test.sh: the first word of each entry.
export function slowPatterns(testSh: string): string[] {
  const table = SLOW_TABLE.exec(testSh);
  if (table === null) throw new Error("scripts/test.sh has no table slow_tests");
  return table[1]!.split("\n").filter((l) => l !== "").map((l) => l.slice(3, -1).split(" ")[0]!);
}

// The directory a pattern `dir/**` names every file below, or null for a pattern that names one file.
function dirOf(pattern: string): string | null {
  const dir = pattern.endsWith("/**") ? pattern.slice(0, -"/**".length) : null;
  if (!PATTERN_PATH.test(dir ?? pattern)) throw new Error(`scripts/test.sh: slow_tests has a pattern of no known form: ${pattern}`);
  return dir;
}

// Whether a pattern names the file; a pattern that is neither a path nor `dir/**` is an error.
export function isSlow(patterns: readonly string[], file: string): boolean {
  const dirs = patterns.map((p) => [p, dirOf(p)] as const);
  return dirs.some(([p, dir]) => (dir === null ? file === p : file.startsWith(`${dir}/`)));
}

const byFile = (a: { file: string }, b: { file: string }): number => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);

// The plan of a change: the runs to plant, the tests to run, and the tests left to CI with why.
export function planOf(changed: ReadonlyMap<string, readonly Run[]>, slow: readonly string[], exists: (file: string) => boolean): Plan {
  slow.forEach(dirOf);
  const plant: Plan["plant"] = [];
  const chosen = new Set<string>();
  for (const [file, runs] of changed) {
    if (isTest(file) && exists(file)) chosen.add(file);
    if (!isProduct(file) || runs.length === 0) continue;
    for (const [first, last] of runs) plant.push({ file, lines: [first, last] });
    const beside = `${file.slice(0, -".ts".length)}.test.ts`;
    if (exists(beside)) chosen.add(beside);
  }
  const tests: string[] = [];
  const left: Plan["left"] = [];
  for (const file of chosen) {
    if (isSlow(slow, file)) left.push({ file, why: SLOW_WHY });
    else tests.push(file);
  }
  return { plant: plant.sort(byFile), tests: tests.sort(), left: left.sort(byFile) };
}

const git = (root: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] });

// The plan of the checkout at root: HEAD against where it left base.
export function plan(root: string, base: string): Plan {
  const from = git(root, "merge-base", base, "HEAD").trim();
  const diff = git(root, "-c", "core.quotePath=false", "diff", "--unified=0", "--inter-hunk-context=0", "--no-textconv", "-M", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", from, "HEAD", "--");
  const slow = slowPatterns(readFileSync(join(root, "scripts/test.sh"), "utf8"));
  return planOf(changedLines(diff), slow, (file) => existsSync(join(root, file)));
}

export function planText(p: Plan): string {
  return [
    ...p.plant.map(({ file, lines: [first, last] }) => `plant ${file}:${first}-${last}\n`),
    ...p.tests.map((file) => `test ${file}\n`),
    ...p.left.map(({ file, why }) => `left ${file}: ${why}\n`),
  ].join("");
}

export async function main(argv: readonly string[], root: string, out: (text: string) => void): Promise<number> {
  const [flag, base] = argv;
  if (argv.length !== 2 || flag !== "--plan" || base === undefined || base.startsWith("-")) {
    out(`${USAGE}\n`);
    return 2;
  }
  out(planText(plan(root, base)));
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), process.cwd(), (text) => process.stdout.write(text));
}
