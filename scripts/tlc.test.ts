import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "../core/test/temp.ts";

// Runs the real scripts/tlc.sh on the real spec/*.cfg with a stand-in for java (T188), so that a
// config skipped, or a control that found nothing believed, turns a test red without Java or TLC.

const ROOT = resolve(new URL("..", import.meta.url).pathname);

type Pinned = { path: string; name: string; expect: string; body: string[] };

// The spec/ lines of scripts/configs.pin: "<path> | expect: <text> | <config without comments>".
const PINNED: Pinned[] = readFileSync(join(ROOT, "scripts", "configs.pin"), "utf8")
  .split("\n")
  .filter((l) => l.startsWith("spec/"))
  .map((l) => {
    const [path = "", ex = "", body = ""] = l.split(" | ");
    return {
      path,
      name: path.slice("spec/".length, -".cfg".length),
      expect: ex.replace(/^expect: /, ""),
      body: body.split(" "),
    };
  });
const ALL = PINNED.map((p) => p.name).sort();
const hasProperties = (p: Pinned) => p.body.includes("PROPERTY") || p.body.includes("PROPERTIES");

// Answers as the model checker does for the config's expect: line, or as $MODE says:
// expected (as expected), pass (no error for all), other (a violation of Other for all),
// notemporal (as expected, without the line saying temporal properties were checked).
const JAVA = `#!/usr/bin/env bash
cfg=
while [[ $# -gt 1 ]]; do
  [[ $1 == -config ]] && cfg=$2
  shift
done
echo "$cfg $1" >> "$CALLS"
expect=$(sed -n '1s/^\\\\\\* expect: //p' "$cfg")
[[ $MODE == notemporal ]] || echo 'Checking temporal properties for the complete state space'
case $MODE in
  pass) expect=pass ;;
  other) expect='violates Other' ;;
esac
case $expect in
  pass) echo 'Model checking completed. No error has been found.'; exit 0 ;;
  "violates "*) echo "Error: Invariant \${expect#violates } is violated." ;;
  "violates-temporal "*) echo 'Error: Temporal properties were violated.' ;;
  "violates-action "*) echo "Error: Action property \${expect#violates-action } is violated." ;;
  *) echo "stand-in: no expect line in $cfg"; exit 3 ;;
esac
exit 12
`;

type Mode = "expected" | "pass" | "other" | "notemporal";

function scratch(configs = true): string {
  const dir = tempDir("tlc-sh-");
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "spec"));
  mkdirSync(join(dir, "bin"));
  copyFileSync(join(ROOT, "scripts", "tlc.sh"), join(dir, "scripts", "tlc.sh"));
  for (const f of configs ? readdirSync(join(ROOT, "spec")).filter((f) => f.endsWith(".cfg")) : []) {
    copyFileSync(join(ROOT, "spec", f), join(dir, "spec", f));
  }
  writeFileSync(join(dir, "bin", "java"), JAVA);
  chmodSync(join(dir, "bin", "java"), 0o755);
  return dir;
}

function run(dir: string, mode: Mode, keyed?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.KEYED_FILES;
  delete env.TLA2TOOLS;
  delete env.GITHUB_ACTIONS;
  delete env.GITHUB_STEP_SUMMARY;
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  env.PATH = `${join(dir, "bin")}:${env.PATH ?? ""}`;
  env.CALLS = calls;
  env.MODE = mode;
  if (keyed !== undefined) env.KEYED_FILES = keyed;
  const r = spawnSync("bash", [join(dir, "scripts", "tlc.sh")], { cwd: dir, env, encoding: "utf8" });
  const out = r.stdout + r.stderr;
  const lines = r.stdout.split("\n");
  const verdicts = (tag: string) =>
    lines.filter((l) => l.startsWith(`${tag} `)).map((l) => /^\S+\s+(\S+): expect /.exec(l)?.[1]).filter((n) => n !== undefined).sort();
  return {
    status: r.status,
    out,
    ok: verdicts("ok"),
    fail: verdicts("FAIL"),
    calls: readFileSync(calls, "utf8").split("\n").filter(Boolean),
  };
}

describe("scripts/tlc.sh with a stand-in java", { timeout: 120_000 }, () => {
  test("the pin lists the spec/*.cfg there are", () => {
    const onDisk = readdirSync(join(ROOT, "spec")).filter((f) => f.endsWith(".cfg")).map((f) => f.slice(0, -".cfg".length)).sort();
    expect(ALL).toEqual(onDisk);
    expect(ALL.length).toBeGreaterThan(0);
  });

  test("every answer as expected: each pinned config is checked once against its module, and is ok", () => {
    const r = run(scratch(), "expected");
    expect(r.status, r.out).toBe(0);
    const want = PINNED.map((p) => `${p.path} spec/${p.name.split(".")[0]}.tla`).sort();
    expect([...r.calls].sort()).toEqual(want);
    expect(r.ok).toEqual(ALL);
    expect(r.fail).toEqual([]);
  });

  test("no error found for every config: each negative control fails", () => {
    const r = run(scratch(), "pass");
    expect(r.status).toBe(1);
    const controls = PINNED.filter((p) => p.expect !== "pass").map((p) => p.name).sort();
    expect(controls.length).toBeGreaterThan(0);
    expect(r.fail).toEqual(controls);
    expect(r.ok).toEqual(PINNED.filter((p) => p.expect === "pass").map((p) => p.name).sort());
  });

  test("a violation of an invariant no config expects: every config fails", () => {
    const r = run(scratch(), "other");
    expect(r.status).toBe(1);
    expect(r.fail).toEqual(ALL);
    expect(r.ok).toEqual([]);
  });

  test("no complete check of temporal properties: each config with properties fails, but a broken action", () => {
    const r = run(scratch(), "notemporal");
    expect(r.status).toBe(1);
    const want = PINNED.filter((p) => hasProperties(p) && !p.expect.startsWith("violates-action ")).map((p) => p.name).sort();
    expect(want.length).toBeGreaterThan(0);
    expect(r.fail).toEqual(want);
  });

  // Before T188 the script looked for the keyword with grep -E '^PROPERT(Y|IES)\b', at the start
  // of the line only: a config with an indented PROPERTY or PROPERTIES was ok without the model
  // checker saying it had checked them on the complete state space.
  test("an indented PROPERTY or PROPERTIES keyword still needs the complete check of temporal properties", () => {
    const dir = scratch();
    let i = 0;
    for (const p of PINNED.filter(hasProperties)) {
      const file = join(dir, p.path);
      const text = readFileSync(file, "utf8");
      const indented = text.replace(/^(PROPERT(?:Y|IES)\b)/m, (k) => (i++ % 2 === 0 ? "  " : "\t") + k);
      expect(indented, p.path).not.toBe(text);
      writeFileSync(file, indented);
    }
    expect(i).toBeGreaterThan(1);
    const r = run(dir, "notemporal");
    expect(r.status).toBe(1);
    const want = PINNED.filter((p) => hasProperties(p) && !p.expect.startsWith("violates-action ")).map((p) => p.name).sort();
    expect(r.fail).toEqual(want);
  });

  test("under KEYED_FILES the configs run must be exactly the keyed spec/*.cfg", () => {
    const dir = scratch();
    const keyed = join(dir, "keyed");
    const listed = PINNED.map((p) => p.path);
    writeFileSync(keyed, ["package.json", "scripts/tlc.sh", ...listed, "spec/Queue.tla"].join("\n") + "\n");
    const same = run(dir, "expected", keyed);
    expect(same.status, same.out).toBe(0);
    expect(same.out).not.toContain("the configs run differ from the keyed spec/*.cfg");

    writeFileSync(keyed, [...listed, "spec/Queue.gone.cfg"].join("\n") + "\n");
    const more = run(dir, "expected", keyed);
    expect(more.status).toBe(1);
    expect(more.out).toContain("the configs run differ from the keyed spec/*.cfg");
  });

  test("no config in spec/: fails", () => {
    const r = run(scratch(false), "expected");
    expect(r.status).toBe(1);
    expect(r.out).toContain("no spec/*.cfg ran");
    expect(r.calls).toEqual([]);
  });
});
