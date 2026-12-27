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

// Answers as the model checker does for the config's expect: line (no error found when there is
// none), or as $MODE says: expected (as expected), pass (no error for all), other (a violation of
// Other for all), notemporal (as expected, without the line saying temporal properties were
// checked), silent (no output, exit 1), killed (no output, exit 137), codeonly (the right exit
// code, no verdict), wrongcode (the right verdict, exit 1 for pass and 0 for a violation), temporal
// (a temporal violation for all, exit 13), otheraction (a violation of action property Other).
const JAVA = `#!/usr/bin/env bash
cfg=
while [[ $# -gt 1 ]]; do
  [[ $1 == -config ]] && cfg=$2
  shift
done
echo "$cfg $1" >> "$CALLS"
expect=$(sed -n '1s/^\\\\\\* expect: //p' "$cfg")
[[ -n $expect ]] || expect=pass
case $MODE in
  silent) exit 1 ;;
  killed) exit 137 ;;
  pass) expect=pass ;;
  other) expect='violates Other' ;;
esac
[[ $MODE == notemporal ]] || echo 'Checking temporal properties for the complete state space'
case $expect in
  pass) text='Model checking completed. No error has been found.'; code=0; right=0 ;;
  "violates "*) text="Error: Invariant \${expect#violates } is violated."; code=12; right=12 ;;
  "violates-temporal "*) text='Error: Temporal properties were violated.'; code=12; right=13 ;;
  "violates-action "*) text="Error: Action property \${expect#violates-action } is violated."; code=12; right=13 ;;
esac
case $MODE in
  codeonly) text=; code=$right ;;
  wrongcode) [[ $code -eq 0 ]] && code=1 || code=0 ;;
  temporal) text='Error: Temporal properties were violated.'; code=13 ;;
  otheraction) text='Error: Action property Other is violated.'; code=13 ;;
esac
[[ -n $text ]] && echo "$text"
exit $code
`;

type Mode =
  | "expected"
  | "pass"
  | "other"
  | "notemporal"
  | "silent"
  | "killed"
  | "codeonly"
  | "wrongcode"
  | "temporal"
  | "otheraction";

// A scratch copy of the repository's scripts/tlc.sh with every spec/*.cfg, none, or the given ones.
function scratch(configs: boolean | Record<string, string> = true): string {
  const dir = tempDir("tlc-sh-");
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "spec"));
  mkdirSync(join(dir, "bin"));
  copyFileSync(join(ROOT, "scripts", "tlc.sh"), join(dir, "scripts", "tlc.sh"));
  if (typeof configs === "object") {
    for (const [name, text] of Object.entries(configs)) writeFileSync(join(dir, "spec", name), text);
  } else {
    for (const f of configs ? readdirSync(join(ROOT, "spec")).filter((f) => f.endsWith(".cfg")) : []) {
      copyFileSync(join(ROOT, "spec", f), join(dir, "spec", f));
    }
  }
  writeFileSync(join(dir, "bin", "java"), JAVA);
  chmodSync(join(dir, "bin", "java"), 0o755);
  return dir;
}

function run(dir: string, mode: Mode, keyed?: string, names: string[] = []) {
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
  const r = spawnSync("bash", [join(dir, "scripts", "tlc.sh"), ...names], { cwd: dir, env, encoding: "utf8" });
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
  test.each<[Mode, string]>([
    ["silent", "no output, exit 1"],
    ["killed", "no output, exit 137"],
    ["codeonly", "the right exit code without a verdict"],
    ["wrongcode", "the right verdict with the wrong exit code"],
    ["otheraction", "a violation of an action property no config expects"],
  ])("%s (%s): every config fails", (mode) => {
    const r = run(scratch(), mode);
    expect(r.status).toBe(1);
    expect(r.fail).toEqual(ALL);
    expect(r.ok).toEqual([]);
  });

  test("a temporal violation for every config: only the temporal controls are ok", () => {
    const r = run(scratch(), "temporal");
    expect(r.status).toBe(1);
    const temporal = PINNED.filter((p) => p.expect.startsWith("violates-temporal ")).map((p) => p.name).sort();
    expect(temporal.length).toBeGreaterThan(0);
    expect(r.ok).toEqual(temporal);
    expect(r.fail).toEqual(ALL.filter((n) => !temporal.includes(n)));
  });

  test("a config without its expect: line fails, though the model checker finds no error", () => {
    const dir = scratch();
    const file = join(dir, "spec", "Queue.noslot.cfg");
    const text = readFileSync(file, "utf8");
    const stripped = text.replace(/^\\\* expect: .*\n/, "");
    expect(stripped).not.toBe(text);
    writeFileSync(file, stripped);
    const r = run(dir, "expected");
    expect(r.status).toBe(1);
    expect(r.calls).toContain("spec/Queue.noslot.cfg spec/Queue.tla");
    expect(r.fail).toEqual(["Queue.noslot"]);
    expect(r.ok).toEqual(ALL.filter((n) => n !== "Queue.noslot"));
  });

  // Before T188 the script read the properties line by line, with PROPERTY at the start of a line:
  // it missed B in the first two shapes, so B failing was ok for A, and found none when indented.
  test.each<[string, 0 | 1, string]>([
    ["PROPERTY A, then an indented PROPERTY B", 1, "PROPERTY A\n  PROPERTY B\n"],
    ["PROPERTY A, then B", 1, "PROPERTY A\nB\n"],
    ["PROPERTY A B", 1, "PROPERTY A B\n"],
    ["an indented PROPERTY A, then an indented INVARIANT I", 0, "  PROPERTY A\n\tINVARIANT I\n"],
  ])("a temporal control for property A with %s: exit %i", (_, status, props) => {
    const cfg = `\\* expect: violates-temporal A\nSPECIFICATION Spec\n${props}`;
    const r = run(scratch({ "Queue.temporal.cfg": cfg }), "expected");
    expect(r.calls).toEqual(["spec/Queue.temporal.cfg spec/Queue.tla"]);
    expect(r.status, r.out).toBe(status);
    expect(status === 0 ? r.ok : r.fail).toEqual(["Queue.temporal"]);
  });

  test("a config skipped after the model checker ran is missing from the configs run", () => {
    const dir = scratch();
    const script = join(dir, "scripts", "tlc.sh");
    const text = readFileSync(script, "utf8");
    const skipping = text.replace(/^(\s*)case \$expect in$/m, "$1[[ $$cfg == spec/Queue.noslot.cfg ]] && continue\n$&");
    expect(skipping).not.toBe(text);
    writeFileSync(script, skipping);
    const keyed = join(dir, "keyed");
    writeFileSync(keyed, PINNED.map((p) => p.path).join("\n") + "\n");
    const r = run(dir, "expected", keyed);
    expect(r.status).toBe(1);
    expect(r.out).toContain("the configs run differ from the keyed spec/*.cfg");
  });
});

// T356: names choose the configs run, so that a build checks the spec it changed in seconds.
describe("scripts/tlc.sh with names", { timeout: 120_000 }, () => {
  const named = (names: string[]) => PINNED.filter((p) => names.some((n) => p.name === n || p.name.startsWith(`${n}.`)));
  const calls = (ps: Pinned[]) => ps.map((p) => `${p.path} spec/${p.name.split(".")[0]}.tla`).sort();
  const PASS = "\\* expect: pass\nSPECIFICATION Spec\n";

  test("a module: its config and each of its dotted configs, once, and nothing else", () => {
    const want = named(["Queue"]);
    expect(want.map((p) => p.name)).toContain("Queue");
    expect(want.length).toBeGreaterThan(1);
    const r = run(scratch(), "expected", undefined, ["Queue"]);
    expect(r.status, r.out).toBe(0);
    expect([...r.calls].sort()).toEqual(calls(want));
    expect(r.ok).toEqual(want.map((p) => p.name).sort());
    expect(r.fail).toEqual([]);
  });

  test("a module and one config, named twice: each config runs once", () => {
    const want = named(["Lease", "Queue.noslot"]);
    const r = run(scratch(), "expected", undefined, ["Queue.noslot", "Lease", "Queue.noslot"]);
    expect(r.status, r.out).toBe(0);
    expect([...r.calls].sort()).toEqual(calls(want));
    expect(r.ok).toEqual(want.map((p) => p.name).sort());
  });

  test("a config whose name is the start of another's runs alone", () => {
    const others = ALL.filter((n) => n !== "Door.disable" && n.startsWith("Door.disable"));
    expect(others.length).toBeGreaterThan(0);
    const r = run(scratch(), "expected", undefined, ["Door.disable"]);
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toEqual(["spec/Door.disable.cfg spec/Door.tla"]);
    expect(r.ok).toEqual(["Door.disable"]);
  });

  test("a config name runs that config and those whose names go on after a dot", () => {
    const dir = scratch({ "Queue.cfg": PASS, "Queue.a.cfg": PASS, "Queue.a.b.cfg": PASS, "Queue.ab.cfg": PASS });
    const r = run(dir, "expected", undefined, ["Queue.a"]);
    expect(r.status, r.out).toBe(0);
    expect([...r.calls].sort()).toEqual(["spec/Queue.a.b.cfg spec/Queue.tla", "spec/Queue.a.cfg spec/Queue.tla"]);
    expect(r.ok).toEqual(["Queue.a", "Queue.a.b"]);
  });

  test("a failing config among those named fails the run; each is judged as without names", () => {
    const want = named(["Queue"]);
    const controls = want.filter((p) => p.expect !== "pass").map((p) => p.name).sort();
    expect(controls.length).toBeGreaterThan(0);
    const r = run(scratch(), "pass", undefined, ["Queue"]);
    expect(r.status).toBe(1);
    expect([...r.calls].sort()).toEqual(calls(want));
    expect(r.fail).toEqual(controls);
    expect(r.ok).toEqual(want.filter((p) => p.expect === "pass").map((p) => p.name).sort());
  });

  test.each<[string, string[]]>([
    ["a name with no config", ["Nope"]],
    ["the start of a config's name", ["Queue.no"]],
    ["a known name and an unknown one", ["Queue", "Nope"]],
    ["a name ending in a dot", ["Queue."]],
    ["an empty name", [""]],
    ["a pattern", ["Queue*"]],
    ["a path", ["spec/Queue"]],
    ["a space", ["Queue nofront"]],
    ["a known name with a character not allowed", ["Queue", "Queue.x+y"]],
  ])("%s: refused with exit 2, nothing run", (_, names) => {
    const dir = scratch();
    writeFileSync(join(dir, "spec", "Queue.x+y.cfg"), PASS);
    const r = run(dir, "expected", undefined, names);
    expect(r.status, r.out).toBe(2);
    expect(r.calls).toEqual([]);
    expect(r.ok).toEqual([]);
    expect(r.fail).toEqual([]);
  });

  test("a name in a keyed run: refused with exit 2, nothing run, even when it names every keyed config", () => {
    const dir = scratch({ "Queue.cfg": PASS, "Queue.a.cfg": PASS });
    const keyed = join(dir, "keyed");
    writeFileSync(keyed, "spec/Queue.cfg\nspec/Queue.a.cfg\n");
    const without = run(dir, "expected", keyed);
    expect(without.status, without.out).toBe(0);
    const r = run(dir, "expected", keyed, ["Queue"]);
    expect(r.status, r.out).toBe(2);
    expect(r.calls).toEqual([]);
    expect(r.ok).toEqual([]);
  });
});
