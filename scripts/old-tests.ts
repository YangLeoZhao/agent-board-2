// The old version of every changed test, run against the new code (issue #61): a change that
// breaks something cannot hide it by editing or deleting the test that shows it.
//
//   node scripts/old-tests.ts [--report] <base>
//
// Run at the root of a clean checkout whose HEAD is the change. Every `.test.ts` file changed or
// deleted since the merge base of <base> and HEAD runs in its merge-base version against HEAD's
// code, unless a commit message since the merge base has the line `Changes test: <path>`. Each
// undeclared modified file also runs in its new version, and so does each file git sees as
// renamed (neither path declared) against its old path's old version; it is named if a test that
// ran (passed or failed) in its old version no longer runs, by full name and as often, so a
// renamed test is named too. Each changed file, new ones included, is named too if its text turns
// more tests off than at the merge base. Exit 1 if anything is named, 2 if the run broke; with
// --report, 0 whatever was named. In GitHub Actions each finding is also an annotation, on its
// file when it names one.
//
// The runs happen in temporary worktrees of HEAD, never in the checkout; a run removes what a dead
// earlier run left, unless it runs inside it, and first ends that run's vitest if it is certainly
// still the same process. A directory it cannot remove in 30 seconds is named and kept for the
// next run. What cannot be seen: a test whose body the change wraps in `if (false)` or ends with
// an early `return` still runs and passes, so neither the names of tests run nor the text search
// notices it. A worktree's node_modules holds a link to each of the checkout's packages, in real
// directories for .bin and each @scope: a file a test writes directly in them, or an npm install,
// stays in the worktree, but a write inside an installed package reaches the checkout's (a copy of
// node_modules per run costs too much).
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseAst } from "vitest/node";

type Node = { type: string; [k: string]: unknown };
// A finding about several files names them all, and carries none in its annotation.
type Finding = { file: string | string[]; text: string };
type Pair = { old: string; new: string };
type Result = { name: string; status: string; message?: string; assertionResults?: { fullName?: string; title: string; status: string }[] };
type Run = { how: string; status: number | null; results?: Map<string, Result> };

const USAGE = "usage: node scripts/old-tests.ts [--report] <base>";
const OFF = new Set(["skip", "todo", "skipIf", "runIf", "fails"]);
const API = new Set(["test", "it", "describe", "suite"]);
const TIMEOUT_MS = 10 * 60 * 1000;
const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const;

// A run that could not be done: a one-line message and exit 2, apart from a finding's exit 1.
class Broken extends Error {}
class Stopped extends Error {}

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 30, env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });
const show = (rev: string, path: string): Buffer => execFileSync("git", ["show", `${rev}:${path}`], { maxBuffer: 1 << 30, env: GIT_ENV });

function walk(node: unknown, visit: (n: Node) => void): void {
  if (Array.isArray(node)) node.forEach((n) => walk(n, visit));
  else if (node !== null && typeof node === "object" && typeof (node as Node).type === "string") {
    visit(node as Node);
    for (const v of Object.values(node)) if (v !== null && typeof v === "object") walk(v, visit);
  }
}

// How many times the source turns a test off: `skip`, `todo`, `skipIf`, `runIf` or `fails` on
// `test`, `it`, `describe` or `suite`, also through a chain such as `describe.concurrent.skip`.
export function turnedOff(src: string): number {
  let n = 0;
  walk(parseAst(src, { lang: "ts" }), (node) => {
    if (node.type !== "MemberExpression") return;
    const prop = node.property as Node;
    const name = node.computed ? (prop.type === "Literal" ? prop.value : undefined) : prop.name;
    if (typeof name !== "string" || !OFF.has(name)) return;
    let root = node.object as Node;
    while (root.type === "MemberExpression") root = root.object as Node;
    if (root.type === "Identifier" && API.has(root.name as string)) n++;
  });
  return n;
}

function turnedOffAt(rev: string, path: string): number {
  try {
    return turnedOff(show(rev, path).toString("utf8"));
  } catch (e) {
    const why = String((e as Error).message).split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 2).join(" ");
    throw new Broken(`${path} at ${rev.slice(0, 12)} does not parse: ${why}`);
  }
}

// The paths a commit message since the merge base declares with a line `Changes test: <path>`.
export function declared(messages: string): Set<string> {
  const out = new Set<string>();
  for (const line of messages.split("\n")) if (line.startsWith("Changes test: ")) out.add(line.slice("Changes test: ".length));
  return out;
}

// Everything the script has made and must take away, also on SIGHUP, SIGINT and SIGTERM.
const live: { tmp?: string | undefined; trees: string[]; child?: ChildProcess | undefined; stopped?: keyof typeof SIGNALS } = { trees: [] };

function killChild(): void {
  const pid = live.child?.pid;
  if (pid !== undefined) try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
}

function cleanup(): void {
  killChild();
  for (const t of live.trees.splice(0)) spawnSync("git", ["worktree", "remove", "--force", "--force", t], { env: GIT_ENV, stdio: "ignore" });
  if (live.tmp !== undefined) rmSync(live.tmp, { recursive: true, force: true });
  live.tmp = undefined;
}

// The start time of a process, the same for as long as it runs; empty if there is none.
function started(pid: number): string {
  const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] });
  return ps.status === 0 ? ps.stdout.trim() : "";
}

// Ends the process group of the vitest a dead run recorded in dir, only if the process with that
// id is still the one it started: an id can since have been given to another program.
function killLeft(dir: string): void {
  let left: { pid?: unknown; start?: unknown };
  try {
    left = JSON.parse(readFileSync(join(dir, "vitest.json"), "utf8")) as typeof left;
  } catch {
    return;
  }
  const { pid, start } = left ?? {};
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1 || typeof start !== "string" || start === "") return;
  if (started(pid) !== start) return;
  try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
}

// The worktrees and temporary directory of each dead earlier run, named by its process id; a run
// still alive, a worktree the script did not make, or one the current directory is in, is left
// alone. A worktree entry is dropped only once its directory is gone, so a later run tries again.
function prune(): void {
  for (const line of git("worktree", "list", "--porcelain").split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const path = line.slice("worktree ".length);
    const pid = /^old-tests-(\d+)-\w{6}$/.exec(basename(dirname(path)))?.[1];
    if (pid === undefined) continue;
    try {
      process.kill(Number(pid), 0);
      continue;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") continue;
    }
    const dir = dirname(path);
    if ((process.cwd() + sep).startsWith(dir + sep)) continue;
    killLeft(dir);
    // rm, unlike rmSync, can be stopped.
    const rm = spawnSync("rm", ["-rf", "--", dir], { stdio: "ignore", timeout: 30_000 });
    if (rm.status !== 0) {
      console.error(`old-tests: could not remove ${dir}, left by an earlier run`);
      continue;
    }
    spawnSync("git", ["worktree", "remove", "--force", "--force", path], { env: GIT_ENV, stdio: "ignore" });
  }
}

// A temporary worktree of HEAD whose node_modules links to each of the checkout's packages, and to
// each entry of its .bin and @scope directories, so that an npm install in the worktree cannot
// change the checkout's; its real path.
function worktree(name: string): string {
  const dir = join(live.tmp!, name);
  git("-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", "--detach", dir, "HEAD");
  live.trees.push(dir);
  const modules = resolve("node_modules");
  mkdirSync(join(dir, "node_modules"));
  for (const entry of readdirSync(modules)) {
    const to = join(dir, "node_modules", entry);
    if (entry === ".bin" || entry.startsWith("@")) {
      mkdirSync(to);
      for (const e of readdirSync(join(modules, entry))) symlinkSync(join(modules, entry, e), join(to, e));
    } else if (!entry.startsWith(".")) symlinkSync(join(modules, entry), to);
  }
  return realpathSync(dir);
}

// Writes data at the relative path inside root, never through a symbolic link and never outside
// root; returns why it cannot, or undefined once written.
function place(root: string, path: string, data: Buffer): string | undefined {
  let dir = root;
  for (const part of path.split("/").slice(0, -1)) {
    dir = join(dir, part);
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st === undefined) mkdirSync(dir);
    else if (st.isSymbolicLink()) return `${relative(root, dir)} is now a symbolic link`;
    else if (!st.isDirectory()) return `${relative(root, dir)} is now not a directory`;
  }
  const inside = relative(root, realpathSync(dir));
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return `${path} resolves outside the temporary worktree`;
  const target = join(root, path);
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (st !== undefined && !st.isFile()) return `${path} is now ${st.isDirectory() ? "a directory" : st.isSymbolicLink() ? "a symbolic link" : "not a file"}`;
  if (st !== undefined) rmSync(target);
  writeFileSync(target, data, { flag: "wx" });
  return undefined;
}

// Runs vitest on the files in the worktree; the results by path relative to it.
function vitest(root: string, files: string[], out: string): Promise<Run> {
  return new Promise((done) => {
    const args = ["run", "--no-cache", "--no-fsModuleCache", "--reporter=default", "--reporter=json", `--outputFile.json=${out}`, ...files.map((f) => `./${f}`)];
    // Its own temporary directory, inside the script's, goes with it even when vitest is killed.
    const tmp = mkdtempSync(join(live.tmp!, "tmp-"));
    const env = { ...process.env, TMPDIR: tmp };
    const child = spawn(join(root, "node_modules", ".bin", "vitest"), args, { cwd: root, env, stdio: ["ignore", "inherit", "inherit"], detached: true });
    live.child = child;
    // What a later run needs to end this vitest if the script is killed, and only this one.
    if (child.pid !== undefined) writeFileSync(join(live.tmp!, "vitest.json"), JSON.stringify({ pid: child.pid, start: started(child.pid) }));
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => { timedOut = true; killChild(); }, TIMEOUT_MS);
    const finish = (how: string, status: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      live.child = undefined;
      let report: { testResults?: Result[] };
      try {
        report = JSON.parse(readFileSync(out, "utf8")) as typeof report;
      } catch {
        return done({ how, status });
      }
      done({ how, status, results: new Map((report.testResults ?? []).map((r) => [relative(root, resolve(root, r.name)), r])) });
    };
    child.on("error", (e) => finish(e.message, null));
    child.on("close", (code, signal) => finish(timedOut ? `ran past ${TIMEOUT_MS / 60_000} minutes` : signal !== null ? `was stopped by ${signal}` : `exited ${code}`, code));
  });
}

function stopIfAsked(): void {
  if (live.stopped !== undefined) throw new Stopped(live.stopped);
}

const ran = (r: Result | undefined): Result["assertionResults"] & {} =>
  (r?.assertionResults ?? []).filter((t) => t.status === "passed" || t.status === "failed");
const testName = (t: { fullName?: string; title: string }): string => t.fullName ?? t.title;

// Runs the merge-base version of the old files and HEAD's version of the modified and renamed
// ones, each new path compared with its old path.
async function runTests(mergeBase: string, old: string[], modified: Pair[]): Promise<Finding[]> {
  const found: Finding[] = [];
  live.tmp = realpathSync(mkdtempSync(join(tmpdir(), `old-tests-${process.pid}-`)));
  const oldTree = worktree("old");
  const toRun: string[] = [];
  for (const f of old) {
    const why = place(oldTree, f, show(mergeBase, f));
    if (why === undefined) toRun.push(f);
    else found.push({ file: f, text: `its old version could not be put in place: ${why}` });
  }
  let before: Run | undefined;
  if (toRun.length > 0) {
    before = await vitest(oldTree, toRun, join(live.tmp, "old.json"));
    stopIfAsked();
    if (before.results === undefined) found.push({ file: toRun, text: `vitest ${before.how} and left no report of the old versions` });
    else {
      const named = found.length;
      for (const f of toRun) {
        const r = before.results.get(f);
        if (r === undefined) { found.push({ file: f, text: "its old version did not run" }); continue; }
        if (r.status !== "failed") continue;
        const failed = (r.assertionResults ?? []).filter((t) => t.status === "failed").map(testName);
        found.push({
          file: f,
          text: failed.length > 0 ? `its old version fails: ${failed.join("; ")}` : `its old version did not load: ${(r.message ?? "").split("\n")[0]}`,
        });
      }
      if (before.status !== 0 && found.length === named) found.push({ file: toRun, text: `vitest ${before.how} on the old versions and named no failed file` });
    }
  }

  const compare = modified.filter((p) => before?.results?.has(p.old) === true);
  if (compare.length > 0) {
    const after = await vitest(worktree("new"), compare.map((p) => p.new), join(live.tmp, "new.json"));
    stopIfAsked();
    if (after.results === undefined) found.push({ file: compare.map((p) => p.new), text: `vitest ${after.how} and left no report of the new versions` });
    else for (const p of compare) {
      const was = ran(before!.results!.get(p.old));
      const now = ran(after.results.get(p.new));
      // Each name that runs now takes away one run of it in the old version.
      const gone = was.map(testName);
      for (const n of now.map(testName)) {
        const i = gone.indexOf(n);
        if (i >= 0) gone.splice(i, 1);
      }
      if (gone.length === 0) continue;
      found.push({
        file: p.new,
        text: now.length < was.length
          ? `fewer of its tests ran: ${was.length} in its old version, ${now.length} now (no longer run: ${gone.join("; ")})`
          : `tests of its old version no longer run: ${gone.join("; ")}`,
      });
    }
  }
  return found;
}

async function check(report: boolean, base: string): Promise<number> {
  if (git("status", "--porcelain") !== "") throw new Broken("the checkout is not clean; commit or stash first");
  prune();
  const mb = spawnSync("git", ["merge-base", base, "HEAD"], { encoding: "utf8", env: GIT_ENV });
  if (mb.status !== 0) throw new Broken(`no merge base of ${base} and HEAD${mb.stderr.trim() !== "" ? `: ${mb.stderr.trim().split("\n")[0]}` : ""}`);
  const mergeBase = mb.stdout.trim();

  const fields = git("diff", "--name-status", "--no-renames", "-z", mergeBase, "HEAD", "--").split("\0").filter(Boolean);
  const changes: { status: string; path: string }[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) changes.push({ status: fields[i]!, path: fields[i + 1]! });
  const tests = changes.filter((c) => c.path.endsWith(".test.ts"));
  const isDeclared = declared(git("log", "--format=%B", `${mergeBase}..HEAD`));
  const undeclared = tests.filter((c) => !isDeclared.has(c.path));
  for (const c of tests) if (isDeclared.has(c.path)) console.log(`old-tests: ${c.path}: declared, left out`);

  const found: Finding[] = [];
  for (const c of undeclared) {
    if (c.status === "D") continue;
    const now = turnedOffAt("HEAD", c.path);
    const before = c.status === "A" ? 0 : turnedOffAt(mergeBase, c.path);
    if (now > before) found.push({ file: c.path, text: `turns off ${now - before} more tests (skip, todo, skipIf, runIf or fails): ${before} before, ${now} now` });
  }

  const old = undeclared.filter((c) => c.status !== "A").map((c) => c.path);
  const modified: Pair[] = undeclared.filter((c) => c.status === "M").map((c) => ({ old: c.path, new: c.path }));
  const paths = new Set(undeclared.map((c) => c.path));
  const renames = git("diff", "--name-status", "-M", "--diff-filter=R", "-z", mergeBase, "HEAD", "--").split("\0").filter(Boolean);
  for (let i = 0; i + 2 < renames.length; i += 3) {
    if (paths.has(renames[i + 1]!) && paths.has(renames[i + 2]!)) modified.push({ old: renames[i + 1]!, new: renames[i + 2]! });
  }
  console.log(`old-tests: ${tests.length} test files changed since ${mergeBase.slice(0, 12)}, ${old.length} old versions to run`);
  if (old.length > 0) found.push(...await runTests(mergeBase, old, modified));

  const actions = process.env.GITHUB_ACTIONS === "true";
  const data = (s: string) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  const property = (s: string) => data(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
  for (const f of found) {
    const files = [f.file].flat();
    const name = files.join(", ");
    console.log(`old-tests: ${name}: ${f.text}${report ? " (--report: not counted)" : ""}`);
    const on = files.length === 1 ? ` file=${property(files[0]!)}` : "";
    if (actions) console.log(`::${report ? "warning" : "error"}${on}::${data(`${name}: ${f.text}`)}`);
  }
  if (found.length > 0) {
    console.log("old-tests: only the ticket's author can declare a change to what a test checks, with a line `Changes test: <path>` in a commit message.");
    console.log("old-tests: otherwise restore the test as it was and fix the code.");
  }
  return found.length > 0 && !report ? 1 : 0;
}

export async function main(argv: readonly string[]): Promise<number> {
  const report = argv[0] === "--report";
  const rest = report ? argv.slice(1) : argv;
  if (rest.length !== 1 || rest[0]!.startsWith("-")) return (console.error(USAGE), 2);
  const handlers = Object.keys(SIGNALS).map((s) => {
    const h = () => { live.stopped ??= s as keyof typeof SIGNALS; killChild(); };
    process.on(s, h);
    return () => process.off(s, h);
  });
  try {
    const code = await check(report, rest[0]!);
    stopIfAsked();
    return code;
  } catch (e) {
    if (e instanceof Stopped) return (console.error(`old-tests: stopped by ${e.message}`), 128 + SIGNALS[e.message as keyof typeof SIGNALS]);
    if (e instanceof Broken) return (console.error(`old-tests: ${e.message}`), 2);
    console.error(e);
    return 2;
  } finally {
    cleanup();
    handlers.forEach((off) => off());
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
