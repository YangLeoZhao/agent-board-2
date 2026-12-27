// Issue #169: conformance runs in a tree of only its keyed inputs (scripts/keyed-run.sh), so a
// read of a file outside the key fails because the file is not there. Each plant below reads
// server/ (outside the key) of a scratch repository that holds the conformance key: run in place
// it passes, which shows the read works; run through keyed-run.sh it must fail.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const ROOT = resolve(new URL("..", import.meta.url).pathname);
const STRICT = (process.env.KEYED_STRICT ?? process.env.GITHUB_ACTIONS ?? "false") === "true";
const SQL = "CREATE TABLE plant(x)";
// Without the caller's TLA2TOOLS: the sandbox sets it (runner/sandbox-lima.ts), and keyed-run.sh
// copies the jar it names into the model checker's trees, which must otherwise hold exactly the
// key's files. The case on TLA2TOOLS sets it itself.
const { TLA2TOOLS: _jar, ...CALLER } = process.env;
const ENV = { ...CALLER, KEYED_PLANT: SQL, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
let dir = "";
let repo = "";

// name -> [module-level code, expression that must yield the schema text]
const PLANTS: Record<string, [string, string]> = {
  "quoted openSync": ['import { "openSync" as o, readFileSync } from "node:fs";', 'readFileSync(o("server/schema.sql", "r"))'],
  "quote in a comment": ['import { existsSync /* don\'t */, openSync, readFileSync } from "node:fs";', 'readFileSync(openSync("server/schema.sql", "r"))'],
  "quoted readFileSync": ['import { "readFileSync" as rf } from "node:fs";', 'rf("server/schema.sql")'],
  "quoted DatabaseSync": ['import { "DatabaseSync" as D } from "node:sqlite";', 'new D("server/plant.db", { readOnly: true }).prepare("select sql from sqlite_master").get().sql'],
  "quoted relative import": ['import { "schema" as s } from "../../server/mod.ts";', "s"],
  "vi.importActual": ["", '(await vi.importActual("../../server/mod.ts")).schema'],
  "vi.importMock": ["", '(await vi.importMock("../../server/mod.ts")).schema'],
  "process.getBuiltinModule": ["", 'process.getBuiltinModule("node:fs").readFileSync("server/schema.sql")'],
  "process.binding": ["", 'process.binding("fs").readFileUtf8("server/schema.sql", 0)'],
  "import /* c */ ()": ["", '(await import /* c */ ("../../server/mod.ts")).schema'],
  "existsSync": ['import { existsSync } from "node:fs";', `existsSync("server/schema.sql") ? "${SQL}" : "absent"`],
  "assignment": ['import { readFileSync } from "node:fs"; const r = readFileSync;', 'r("server/schema.sql")'],
  "callback": ['import { readFileSync } from "node:fs";', '["server/schema.sql"].map((p) => readFileSync(p))[0]'],
  ".call": ['import { readFileSync } from "node:fs";', 'readFileSync.call(null, "server/schema.sql")'],
  "shadowed root": ['import { readFileSync } from "node:fs"; const root = new URL("../../", import.meta.url);', 'readFileSync(new URL("server/schema.sql", root))'],
  "climbing ../..": ['import { readFileSync } from "node:fs";', 'readFileSync(new URL("../../../repo/server/schema.sql", import.meta.url))'],
  "process.cwd()": ['import { readFileSync } from "node:fs";', 'readFileSync(process.cwd() + "/server/schema.sql")'],
  "git show": ['import { execFileSync } from "node:child_process";', 'execFileSync("git", ["show", "HEAD:server/schema.sql"])'],
  "environment": ["", 'process.env.KEYED_PLANT ?? ""'],
};
// Reachable without strict mode: the checkout by its absolute path, and the network.
const ABSOLUTE = "absolute path to the checkout";

type Result = { status: string; message: string };

function plantFile(code: string, expr: string): string {
  return `import { expect, test, vi } from "vitest";\n${code}\ntest("plant", async () => {\n  expect(String(${expr})).toContain(${JSON.stringify(SQL)});\n});\n`;
}

function vitestArgs(out: string): string[] {
  return ["run", "-c", "vitest.conformance.config.ts", "--reporter=json", `--outputFile.json=${out}`, "zz-"];
}

function results(json: string): Map<string, Result> {
  const r = JSON.parse(json) as { testResults: { name: string; status: string; message: string; assertionResults: { status: string; failureMessages: string[] }[] }[] };
  const out = new Map<string, Result>();
  for (const f of r.testResults) {
    const a = f.assertionResults[0];
    const msg = a?.failureMessages[0] ?? f.message ?? "";
    out.set(f.name.replace(/^.*zz-(\d+)\.conformance\.ts$/, "$1"), { status: a?.status ?? f.status, message: msg.split("\n")[0]!.replace(/\/tmp\/keyed-(?:conformance|graph|model-check)\.[^/]+/g, "<tree>").slice(0, 160) });
  }
  return out;
}

// Runs the plants through keyed-run.sh; the command prints the JSON report after a marker,
// since the tree is removed when the run ends.
function inTree(): { stdout: string; results: Map<string, Result> } {
  const cmd = 'node_modules/.bin/vitest "$@" >/dev/null 2>&1; echo @@json@@; cat "$TMPDIR/r.json"';
  const run = spawnSync("bash", [join(repo, "scripts/keyed-run.sh"), "--head", "conformance", "bash", "-c", cmd, "_", ...vitestArgs("./.tmp/r.json")], { cwd: repo, encoding: "utf8", env: ENV });
  const [stdout, json] = run.stdout.split("@@json@@\n");
  if (json === undefined) throw new Error(`keyed-run produced no report:\n${run.stdout}\n${run.stderr}`);
  return { stdout: stdout!, results: results(json) };
}

const names = [...Object.keys(PLANTS), ABSOLUTE, ...(STRICT ? ["network"] : []), "control: keyed spec/"];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "keyed-run-"));
  repo = join(dir, "repo");
  const files = execFileSync("bash", ["scripts/ci-key.sh", "conformance", "--files", "worktree"], { cwd: ROOT, encoding: "utf8" }).trim().split("\n");
  for (const f of files) {
    mkdirSync(dirname(join(repo, f)), { recursive: true });
    cpSync(join(ROOT, f), join(repo, f));
  }
  mkdirSync(join(repo, "server"));
  writeFileSync(join(repo, "server/schema.sql"), `${SQL};\n`);
  writeFileSync(join(repo, "server/mod.ts"), `export const schema = ${JSON.stringify(SQL)};\n`);
  const db = new DatabaseSync(join(repo, "server/plant.db"));
  db.exec(SQL);
  db.close();
  const all: Record<string, [string, string]> = {
    ...PLANTS,
    [ABSOLUTE]: ['import { readFileSync } from "node:fs";', `readFileSync(${JSON.stringify(join(repo, "server/schema.sql"))})`],
    network: ["", `(await fetch("https://example.com/")).ok ? ${JSON.stringify(SQL)} : "offline"`],
    "control: keyed spec/": ['import { readFileSync } from "node:fs";', `readFileSync("spec/Lease.cfg", "utf8").length > 0 ? ${JSON.stringify(SQL)} : ""`],
  };
  names.forEach((n, i) => writeFileSync(join(repo, `core/test/zz-${i}.conformance.ts`), plantFile(...all[n]!)));
  writeFileSync(join(repo, "spec/zz-résumé.tla"), "a keyed name git would quote\n");
  // git archive would drop or rewrite these (#169 review); the tree is written from blobs instead.
  writeFileSync(join(repo, "spec/zz-subst.tla"), "$Format:%H$\n");
  writeFileSync(join(repo, ".gitattributes"), "spec/Lease.cfg export-ignore\nspec/zz-subst.tla export-subst ident\ncore/test/zz-0.conformance.ts export-ignore\n* eol=crlf\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  // The running vitest writes its caches here (temp file, then rename) while we copy, and cpSync
  // fails on a listed file that is gone (T233); the scratch repository's vitest makes its own.
  const caches = [join(ROOT, "node_modules/.vitest-cache"), join(ROOT, "node_modules/.vite")];
  cpSync(join(ROOT, "node_modules"), join(repo, "node_modules"), { recursive: true, verbatimSymlinks: true, filter: (src) => !caches.includes(src) });
  for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "plants"]]) execFileSync("git", args, { cwd: repo, env: ENV });
}, 120_000);

afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

describe("scripts/keyed-run.sh conformance", () => {
  test("each plant reads server/ in place and fails in the keyed tree; a keyed read passes in both", () => {
    const out = join(dir, "inplace.json");
    spawnSync(join(repo, "node_modules/.bin/vitest"), vitestArgs(out), { cwd: repo, env: ENV });
    const inPlace = results(readFileSync(out, "utf8"));
    const { stdout, results: tree } = inTree();
    expect(stdout).toMatch(/keyed-run: conformance tree of \d+ files \(equal to the key.s\) from HEAD/);
    const rows = names.map((n, i) => ({ plant: n, inPlace: inPlace.get(String(i))!, tree: tree.get(String(i))! }));
    console.log(rows.map((r) => `| ${r.plant} | ${r.inPlace.status} | ${r.tree.status} | ${r.tree.message.replace(/\|/g, "\\|")} |`).join("\n"));
    for (const r of rows) {
      if (r.plant !== "network") expect(r.inPlace.status, `${r.plant} in place: ${r.inPlace.message}`).toBe("passed");
      const reachable = r.plant.startsWith("control") || (r.plant === ABSOLUTE && !STRICT);
      expect(r.tree.status, `${r.plant} in the tree: ${r.tree.message}`).toBe(reachable ? "passed" : "failed");
    }
  }, 180_000);

  test("the tree holds exactly the files the key hashes, and nothing of the checkout's .git", () => {
    for (const mode of ["model-check", "graph", "conformance"]) {
      const keyed = execFileSync("bash", ["scripts/ci-key.sh", mode, "--inputs"], { cwd: repo, encoding: "utf8" }).trim().split("\n").slice(1).map((l) => l.split("\t")[1]).sort();
      const listed = execFileSync("bash", ["scripts/keyed-run.sh", "--head", mode, "find", ".", "(", "-path", "./node_modules", "-o", "-path", "./.home", ")", "-prune", "-o", "-type", "f", "-print"], { cwd: repo, encoding: "utf8", env: ENV })
        .trim().split("\n").filter((l) => l.startsWith("./")).map((l) => l.slice(2)).sort();
      expect(listed, mode).toEqual(keyed);
    }
    // Content is HEAD's blob, not what export-subst, ident or eol would make of it.
    const subst = execFileSync("bash", ["scripts/keyed-run.sh", "--head", "model-check", "cat", "spec/zz-subst.tla"], { cwd: repo, encoding: "utf8", env: ENV });
    expect(subst.split("\n").slice(1).join("\n")).toBe("$Format:%H$\n");
    // Without --head (a developer's run), uncommitted and untracked keyed files are in the tree.
    writeFileSync(join(repo, "spec/zz-local.tla"), "local edit\n");
    const local = execFileSync("bash", ["scripts/keyed-run.sh", "model-check", "cat", "spec/zz-local.tla"], { cwd: repo, encoding: "utf8", env: ENV });
    rmSync(join(repo, "spec/zz-local.tla"));
    expect(local).toMatch(/from the working tree, 1 of them differing from HEAD/);
    expect(local).toContain("local edit");
    // An unstaged deletion of the last listed keyed file is skipped, not an error.
    const last = execFileSync("bash", ["scripts/ci-key.sh", "model-check", "--files", "worktree"], { cwd: repo, encoding: "utf8" }).trim().split("\n").at(-1)!;
    rmSync(join(repo, last));
    const deleted = spawnSync("bash", ["scripts/keyed-run.sh", "model-check", "test", "!", "-e", last], { cwd: repo, encoding: "utf8", env: ENV });
    execFileSync("git", ["checkout", "--", last], { cwd: repo });
    expect(deleted.status, deleted.stderr).toBe(0);
  }, 120_000);

  test("the jar TLA2TOOLS names is copied into the model checker's trees alone, and refused unless it is the lock's", () => {
    const jar = join(dir, "tla2tools.jar");
    writeFileSync(jar, "a stand-in jar\n");
    const sha = createHash("sha256").update(readFileSync(jar)).digest("hex");
    writeFileSync(join(repo, "scripts/tla2tools.lock"), `https://example.com/tla2tools.jar ${sha}\n`);
    // Without --head, so that the edited lock is read. The run moves .tools back to the checkout.
    const run = (mode: string) => {
      const r = spawnSync("bash", ["scripts/keyed-run.sh", mode, "sh", "-c", "echo @@ran@@; ls .tools 2>/dev/null; true"], { cwd: repo, encoding: "utf8", env: { ...ENV, TLA2TOOLS: jar } });
      rmSync(join(repo, ".tools"), { recursive: true, force: true });
      return r;
    };
    try {
      for (const mode of ["model-check", "graph", "conformance"]) {
        const r = run(mode);
        expect(r.status, `${mode}: ${r.stderr}`).toBe(0);
        expect(r.stdout.split("@@ran@@\n")[1], mode).toBe(mode === "conformance" ? "" : "tla2tools.jar\n");
      }
      writeFileSync(jar, "another content\n");
      for (const mode of ["model-check", "graph"]) {
        const r = run(mode);
        expect(r.status, mode).not.toBe(0);
        expect(r.stderr, mode).toMatch(/checksum did NOT match/);
        expect(r.stdout, mode).not.toContain("@@ran@@");
      }
    } finally {
      execFileSync("git", ["checkout", "--", "scripts/tla2tools.lock"], { cwd: repo });
    }
  }, 120_000);

  test("every keyed symlink is refused, a chained pair and one pointing inside included, from HEAD and from the working tree", () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: ENV });
    const run = (...head: string[]) => spawnSync("bash", ["scripts/keyed-run.sh", ...head, "model-check", "true"], { cwd: repo, encoding: "utf8", env: ENV });
    // Each link of the pair stays inside the tree read alone; together core/x resolves to /.
    const cases: [string, string][][] = [
      [["spec/zz-link", "/etc/hostname"]],
      [["spec/zz-link", "../../server/schema.sql"]],
      [["spec/zz-link", "Lease.cfg"]],
      [["spec/a/b/l", "../../.."], ["core/x", "../spec/a/b/l/../.."]],
    ];
    for (const links of cases) {
      for (const [at, to] of links) {
        mkdirSync(dirname(join(repo, at)), { recursive: true });
        symlinkSync(to, join(repo, at));
      }
      const worktree = run();
      git("add", ...links.map(([at]) => at));
      git("commit", "-q", "-m", "links");
      const head = run("--head");
      git("rm", "-q", ...links.map(([at]) => at));
      git("commit", "-q", "-m", "unlink");
      const what = links.map(([at, to]) => `${at} -> ${to}`).join(", ");
      expect(worktree.status, what).not.toBe(0);
      expect(worktree.stderr, what).toMatch(/is a symlink; a keyed tree holds none/);
      expect(head.status, what).not.toBe(0);
      expect(head.stderr, what).toMatch(/has mode 120000 \(120000 is a symlink\); a keyed tree holds only files/);
    }
    expect(run("--head").status).toBe(0);
  }, 120_000);

  test.runIf(STRICT)("strict: no process of the run survives it, and its /tmp is private", () => {
    const marker = `/tmp/keyed-run-test-${process.pid}`;
    const r = spawnSync("bash", ["scripts/keyed-run.sh", "--head", "model-check", "sh", "-c", `echo leak > ${marker}; setsid sleep 300 </dev/null >/dev/null 2>&1 & echo started`], { cwd: repo, encoding: "utf8", env: ENV });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("started");
    expect(spawnSync("pgrep", ["-u", "keyed-run"]).status).toBe(1);
    expect(existsSync(marker)).toBe(false);
  }, 60_000);

  test.runIf(STRICT)("strict: a run refused before taking the lock leaves another run's processes alone", async () => {
    const first = spawn("bash", ["scripts/keyed-run.sh", "--head", "model-check", "sleep", "6"], { cwd: repo, env: ENV, stdio: "ignore" });
    const done = new Promise<number | null>((ok) => first.on("exit", (code) => ok(code)));
    await new Promise((ok) => setTimeout(ok, 2500));
    symlinkSync("/etc/hostname", join(repo, "spec/zz-link"));
    const refused = spawnSync("bash", ["scripts/keyed-run.sh", "model-check", "true"], { cwd: repo, encoding: "utf8", env: ENV });
    rmSync(join(repo, "spec/zz-link"));
    expect(refused.status).not.toBe(0);
    expect(await done).toBe(0);
  }, 60_000);

  test.runIf(STRICT)("strict: two runs at once in one checkout both get the carried node_modules", async () => {
    const cmd = ["scripts/keyed-run.sh", "--head", "conformance", "sh", "-c", "test -d node_modules/vitest && sleep 2"];
    const start = () => {
      const p = spawn("bash", cmd, { cwd: repo, env: ENV, stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      return new Promise<string>((ok) => p.on("exit", (code) => ok(`${code} ${err}`)));
    };
    const [a, b] = await Promise.all([start(), start()]);
    expect(a.startsWith("0 "), a).toBe(true);
    expect(b.startsWith("0 "), b).toBe(true);
    expect(existsSync(join(repo, "node_modules/vitest"))).toBe(true);
  }, 120_000);
});
