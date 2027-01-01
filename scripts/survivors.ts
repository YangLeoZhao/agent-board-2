// Which lines of a change get planted faults, and which of its own tests run against them (T445).
//
//   node scripts/survivors.ts --plan <base>
//
// Run at the root of a checkout whose HEAD is the change: the change is HEAD against the merge base
// of <base> and HEAD. Prints a line `plant <file>:<first>-<last>` for each run of lines it adds to a
// product file, numbered as in HEAD; a line `test <file>` for each of its own tests: each changed
// test HEAD holds, and the test beside each planted file; a line `left <file>: <why>` for each of
// them that `slow_tests` of scripts/test.sh names. Imports only Node's own modules.
//
// plant (T446) plants the faults of a plan with StrykerJS, the package of scripts/survivors, in a
// clone of HEAD, within PLANTED_MAX faults and a deadline, and says what became of each.
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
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

export const PLANTED_MAX = 200;
export const LIMIT_MS = 5 * 60_000;
const POLL_MS = 250;
const GRACE_MS = 5_000;
const SHOWN = 60;
// Not planted: a changed text, pattern or object. A pattern with the `u` flag breaks the file.
const NOT_PLANTED = ["StringLiteral", "Regex", "ObjectLiteral"];
export const TOOL = "scripts/survivors/node_modules/@stryker-mutator";

// What became of a planted fault: a test failed, the tests ran out of time (a fault that hangs, or a busy machine),
// every test passed, no test ran through it, or it was not tried.
export type State = "caught" | "slow" | "left" | "unrun" | "untried";
export interface Fault {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly was: string;
  readonly now: string;
  readonly state: State;
}
export interface Outcome {
  readonly faults: readonly Fault[];
  readonly cut: "limit" | "time" | "ended" | null; // why faults were left untried: the tool was stopped, or ended by itself
  readonly failed: string | null; // why nothing was planted
  readonly seconds: number;
}
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
const CLOCK: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

interface Mutant {
  id: string;
  fileName: string;
  location: { start: { line: number; column: number }; end: { line: number; column: number } };
  replacement?: string;
  status?: string;
}

const STATES: Record<string, State | null> = { Killed: "caught", RuntimeError: "caught", CompileError: "caught", Timeout: "slow", Survived: "left", NoCoverage: "unrun", Ignored: null };
const PLAN_READY = "-onMutationTestingPlanReady.json";
const TESTED = "-onMutantTested.json";
const FAILED_FIRST = "One or more tests failed in the initial test run:";

// A status's state: null for one not listed, Ignored or not known.
const stateOf = (status: string | undefined): State | null => (status !== undefined && Object.hasOwn(STATES, status) ? STATES[status]! : null);
const isTried = (state: State | null): boolean => state === "caught" || state === "slow" || state === "left";
const tried = (results: readonly Mutant[]): Mutant[] => results.filter((m) => isTried(stateOf(m.status)));

// Every run of blanks and line ends made one blank, and cut to SHOWN characters, the last of them `…`.
function shown(text: string): string {
  const one = text.replace(/\s+/g, " ");
  return one.length > SHOWN ? `${one.slice(0, SHOWN - 1)}…` : one;
}

const parsed = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined; // still being written
  }
};

// The tool's events so far, in the order of their names: every planned fault, or null before the plan,
// and each fault tested. seen keeps each tested event already read, by the name of its file.
function eventsOf(dir: string, seen: Map<string, Mutant>): { planned: Mutant[] | null; tested: Mutant[] } {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    names = [];
  }
  let planned: Mutant[] | null = null;
  const tested: Mutant[] = [];
  for (const name of names) {
    if (name.endsWith(PLAN_READY) && planned === null) {
      const event = parsed(join(dir, name)) as { mutantPlans?: { mutant: Mutant }[] } | undefined;
      if (Array.isArray(event?.mutantPlans)) planned = event.mutantPlans.map((m) => m.mutant);
    } else if (name.endsWith(TESTED)) {
      let m = seen.get(name);
      if (m === undefined) {
        const event = parsed(join(dir, name)) as Mutant | undefined;
        if (typeof event?.id !== "string") continue;
        seen.set(name, (m = event));
      }
      tested.push(m);
    }
  }
  return { planned, tested };
}

// The text from a 0-based start to a 0-based end of a file's text.
function textAt(text: string, { start, end }: Mutant["location"]): string {
  const offsets = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) offsets.push(i + 1);
  const at = (p: { line: number; column: number }): number => (offsets[p.line] ?? text.length) + p.column;
  return text.slice(at(start), at(end));
}

// Why no fault was planted, from the tool's output, why it was stopped and its status.
function whyNot(output: string, cut: Outcome["cut"], status: number | null): string {
  const at = output.indexOf(FAILED_FIRST);
  if (at !== -1) {
    const names = output.slice(at + FAILED_FIRST.length).split("\n").filter((l) => /^\t[^\t]/.test(l)).slice(0, 2);
    return `with no fault planted, a test fails in a clone of the change: ${names.map((l) => shown(l.slice(1).trimEnd())).join("; ")}`;
  }
  if (cut === "time") return "the time ended before a fault was planted";
  return `the tool ended with status ${status}`;
}

// Plants the faults of the plan p in a clone of root's HEAD, until PLANTED_MAX are tried or the clock
// reaches deadline, and says what became of each. tool holds the packages of scripts/survivors.
export async function plant(root: string, p: Plan, deadline: number, clock: Clock = CLOCK, tool = join(root, TOOL)): Promise<Outcome> {
  const bin = join(tool, "core/bin/stryker.js");
  if (!existsSync(bin)) return { faults: [], cut: null, failed: "the tool is not installed: run `npm ci` in scripts/survivors", seconds: 0 };
  const start = clock.now();
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "survivors-")));
  try {
    const tree = join(tmp, "tree");
    const events = join(tmp, "events");
    git(root, "clone", "-q", "--no-tags", root, tree);
    symlinkSync(join(root, "node_modules"), join(tree, "node_modules"));
    const settings = {
      testRunner: "vitest",
      plugins: [join(tool, "vitest-runner/dist/src/index.js")],
      mutate: p.plant.map(({ file, lines: [first, last] }) => `${file}:${first}-${last}`),
      testFiles: p.tests,
      // The pool the tests run in by themselves, and no `// @ts-nocheck` written into the copy's files: a test that
      // sets the time zone, or reads a source file, passes there as it does here.
      vitest: { related: false, pool: "forks" },
      disableTypeChecks: false,
      inPlace: true,
      mutator: { excludedMutations: NOT_PLANTED },
      ignoreStatic: true,
      // A fault's tests may take three times as long as without it, and ten seconds more, before they count as out of time.
      timeoutFactor: 3,
      timeoutMS: 10_000,
      reporters: ["event-recorder"],
      eventReporter: { baseDir: events },
      tempDirName: join(tmp, "kept"),
      allowConsoleColors: false,
    };
    writeFileSync(join(tmp, "stryker.json"), JSON.stringify(settings, null, 2));
    const log = openSync(join(tmp, "tool.log"), "w");

    const { GITHUB_ACTIONS: _a, GITHUB_STEP_SUMMARY: _s, ...env } = process.env;
    const child = spawn(process.execPath, [bin, "run", join(tmp, "stryker.json")], { cwd: tree, env, detached: true, stdio: ["ignore", log, log] });
    closeSync(log);
    let status: number | null | undefined;
    child.on("exit", (code) => (status = code));
    child.on("error", () => (status ??= null));
    const seen = new Map<string, Mutant>();
    let cut: Outcome["cut"] = null;
    while (status === undefined) {
      if (tried(eventsOf(events, seen).tested).length >= PLANTED_MAX) cut = "limit";
      else if (clock.now() >= deadline) cut = "time";
      if (cut !== null) break;
      await clock.sleep(POLL_MS);
    }
    // Its own process group: the tool's workers and the tests' processes end with it.
    const signal = (s: NodeJS.Signals) => {
      if (child.pid !== undefined) try { process.kill(-child.pid, s); } catch { /* gone */ }
    };
    if (status === undefined) {
      signal("SIGTERM");
      const until = clock.now() + GRACE_MS;
      while (status === undefined && clock.now() < until) await clock.sleep(POLL_MS);
    }
    signal("SIGKILL");
    while (status === undefined) await clock.sleep(POLL_MS);
    const seconds = Math.round((clock.now() - start) / 1000);

    const { planned, tested } = eventsOf(events, seen);
    if (planned === null) return { faults: [], cut: null, failed: whyNot(readFileSync(join(tmp, "tool.log"), "utf8"), cut, status), seconds };
    // The first PLANTED_MAX results tried count; a later one is untried.
    const states = new Map<string, State | null>();
    let count = 0;
    for (const r of [...planned.filter((m) => m.status !== undefined), ...tested]) {
      const state = stateOf(r.status);
      if (isTried(state) && count++ >= PLANTED_MAX) continue;
      states.set(r.id, state);
    }
    const texts = new Map<string, string>();
    const faults: Fault[] = [];
    for (const m of planned) {
      const state = states.has(m.id) ? states.get(m.id)! : "untried";
      if (state === null) continue;
      const file = isAbsolute(m.fileName) ? relative(tree, m.fileName) : m.fileName;
      let text = texts.get(file);
      if (text === undefined) texts.set(file, (text = git(root, "show", `HEAD:${file}`)));
      const { line, column } = m.location.start;
      faults.push({ file, line: line + 1, column: column + 1, was: shown(textAt(text, m.location)), now: shown(m.replacement ?? ""), state });
    }
    faults.sort((a, b) => (a.file !== b.file ? (a.file < b.file ? -1 : 1) : a.line - b.line || a.column - b.column));
    if (!faults.some((f) => f.state === "untried")) cut = null;
    else cut ??= count >= PLANTED_MAX ? "limit" : "ended";
    return { faults, cut, failed: null, seconds };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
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
