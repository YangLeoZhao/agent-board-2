// The old version of every changed test, run against the new code (issue #61): a change that
// breaks something cannot hide it by editing or deleting the test that shows it.
//
//   node scripts/old-tests.ts [--report] <base>
//
// Run at the root of a clean checkout whose HEAD is the change. Every `.test.ts` file changed or
// deleted since the merge base of <base> and HEAD runs in its merge-base version against HEAD's
// code, unless a commit message since the merge base has the line `Changes test: <path>`. Each
// undeclared test file, new ones included, with more tests turned off than at the merge base is
// named too. Exit 1 if anything is named; with --report a failed old version does not count.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseAst } from "vitest/node";

type Node = { type: string; [k: string]: unknown };
type Finding = { file: string; text: string; lenient: boolean };

const USAGE = "usage: node scripts/old-tests.ts [--report] <base>";
const OFF = new Set(["skip", "todo", "skipIf", "runIf", "fails"]);
const API = new Set(["test", "it", "describe", "suite"]);
const TIMEOUT_MS = 10 * 60 * 1000;

const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 30 });
const show = (rev: string, path: string): Buffer => execFileSync("git", ["show", `${rev}:${path}`], { maxBuffer: 1 << 30 });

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

// The paths a commit message since the merge base declares with a line `Changes test: <path>`.
export function declared(messages: string): Set<string> {
  const out = new Set<string>();
  for (const line of messages.split("\n")) if (line.startsWith("Changes test: ")) out.add(line.slice("Changes test: ".length));
  return out;
}

type Report = { testResults?: { name: string; status: string; message?: string; assertionResults?: { fullName?: string; title: string; status: string }[] }[] };

// Runs the merge-base version of each file against the tree as it is, then puts the tree back.
function runOld(mergeBase: string, files: string[]): Finding[] {
  const tmp = mkdtempSync(join(tmpdir(), "old-tests-"));
  const placed: string[] = [];
  const madeDirs: string[] = [];
  try {
    for (const f of files) {
      const made = mkdirSync(dirname(f), { recursive: true });
      if (made !== undefined) madeDirs.push(made);
      placed.push(f);
      writeFileSync(f, show(mergeBase, f));
    }
    const out = join(tmp, "report.json");
    const res = spawnSync("node_modules/.bin/vitest", ["run", "--reporter=default", "--reporter=json", `--outputFile.json=${out}`, ...files.map((f) => `./${f}`)], {
      stdio: ["ignore", "inherit", "inherit"],
      timeout: TIMEOUT_MS,
    });
    const how = res.error !== undefined ? res.error.message : res.signal !== null ? `was stopped by ${res.signal}` : `exited ${res.status}`;
    if (!existsSync(out)) return [{ file: files.join(", "), text: `vitest ${how} and left no report`, lenient: true }];
    const report = JSON.parse(readFileSync(out, "utf8")) as Report;
    const byFile = new Map((report.testResults ?? []).map((r) => [relative(process.cwd(), resolve(r.name)), r]));
    const found: Finding[] = [];
    for (const f of files) {
      const r = byFile.get(f);
      if (r === undefined) { found.push({ file: f, text: "its old version did not run", lenient: true }); continue; }
      if (r.status !== "failed") continue;
      const failed = (r.assertionResults ?? []).filter((t) => t.status === "failed").map((t) => t.fullName ?? t.title);
      found.push({
        file: f,
        text: failed.length > 0
          ? `its old version fails: ${failed.join("; ")}`
          : `its old version did not load: ${(r.message ?? "").split("\n")[0]}`,
        lenient: true,
      });
    }
    if (res.status !== 0 && found.length === 0) found.push({ file: files.join(", "), text: `vitest ${how} and named no failed file`, lenient: true });
    return found;
  } finally {
    for (const f of placed) rmSync(f, { force: true });
    for (const d of madeDirs) rmSync(d, { recursive: true, force: true });
    git("checkout", "-q", "HEAD", "--", ".");
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function main(argv: readonly string[]): number {
  const report = argv[0] === "--report";
  const rest = report ? argv.slice(1) : argv;
  if (rest.length !== 1 || rest[0]!.startsWith("-")) return (console.error(USAGE), 2);
  if (git("status", "--porcelain") !== "") return (console.error("old-tests: the checkout is not clean; commit or stash first"), 2);
  const mergeBase = git("merge-base", rest[0]!, "HEAD").trim();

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
    const now = turnedOff(show("HEAD", c.path).toString("utf8"));
    const before = c.status === "A" ? 0 : turnedOff(show(mergeBase, c.path).toString("utf8"));
    if (now > before) found.push({ file: c.path, text: `turns off ${now - before} more tests (skip, todo, skipIf, runIf or fails): ${before} before, ${now} now`, lenient: false });
  }

  const old = undeclared.filter((c) => c.status !== "A").map((c) => c.path);
  console.log(`old-tests: ${tests.length} test files changed since ${mergeBase.slice(0, 12)}, ${old.length} old versions to run`);
  if (old.length > 0) found.push(...runOld(mergeBase, old));

  const actions = process.env.GITHUB_ACTIONS === "true";
  for (const f of found) {
    const counts = !(report && f.lenient);
    console.log(`old-tests: ${f.file}: ${f.text}${counts ? "" : " (--report: not counted)"}`);
    if (actions) console.log(`::${counts ? "error" : "warning"}::${f.file}: ${f.text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`);
  }
  if (found.length > 0) {
    console.log("old-tests: only the ticket's author can declare a change to what a test checks, with a line `Changes test: <path>` in a commit message.");
    console.log("old-tests: otherwise restore the test as it was and fix the code.");
  }
  return found.some((f) => !(report && f.lenient)) ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)));
