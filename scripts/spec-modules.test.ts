import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "../core/test/temp.ts";
import { modulesToCheck, modulesToConform, used } from "./spec-modules.ts";

const ROOT = resolve(new URL("..", import.meta.url).pathname);

/** A module's text: its header, these lines and its closing line. */
function tla(name: string, ...lines: string[]): string {
  return [`---- MODULE ${name} ----`, ...lines, "===="].join("\n") + "\n";
}

/** A directory whose spec/ holds these files, each with its text. */
function specDir(files: Record<string, string>): string {
  const dir = tempDir("spec-modules-");
  mkdirSync(join(dir, "spec"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, "spec", name), text);
  return dir;
}

const CFG = "\\* expect: pass\nSPECIFICATION Spec\n";

// Base has a config and a user, User; Mid has none and is used by Top; Lone uses nothing.
function smallSpecs(): string {
  return specDir({
    "Base.tla": tla("Base", "EXTENDS Naturals"),
    "Base.cfg": CFG,
    "Base.small.cfg": CFG,
    "User.tla": tla("User", "EXTENDS Naturals,", "  \\* the module it checks", "  Base"),
    "User.cfg": CFG,
    "Mid.tla": tla("Mid", "B == INSTANCE Base"),
    "Top.tla": tla("Top", "EXTENDS Mid"),
    "Top.cfg": CFG,
    "Lone.tla": tla("Lone", "EXTENDS Naturals"),
    "Lone.cfg": CFG,
  });
}

function runCommand(dir: string, input: string, args: string[] = []) {
  return spawnSync("node", [join(ROOT, "scripts/spec-modules.ts"), ...args], { cwd: dir, input, encoding: "utf8" });
}

describe("scripts/spec-modules.ts used", () => {
  test("reads the names after EXTENDS, a list over lines with a comment between, and after INSTANCE", () => {
    expect(used(tla("M", "EXTENDS Naturals, FiniteSets"))).toEqual(["FiniteSets", "Naturals"]);
    expect(used(tla("M", "EXTENDS Naturals,", "  (* a comment *) \\* and another", "  Base"))).toEqual(["Base", "Naturals"]);
    expect(used(tla("M", "EXTENDS Naturals", "Inner == INSTANCE Base WITH x <- y", "I2 == INSTANCE", "  Other"))).toEqual(["Base", "Naturals", "Other"]);
  });

  test("a name in a comment or a string is not a module it uses", () => {
    expect(used(tla("M", "\\* EXTENDS Hidden", "(* INSTANCE Hidden (* nested *) EXTENDS Hidden *)", "S == \"EXTENDS Hidden\"", "T == \"INSTANCE Hidden\""))).toEqual([]);
    expect(used(tla("M", "EXTENDS Naturals \\* , Hidden"))).toEqual(["Naturals"]);
  });

  test("an EXTENDS or an INSTANCE with no name after it cannot be read", () => {
    expect(used(tla("M", "EXTENDS"))).toBeNull();
    expect(used(tla("M", "EXTENDS \\* Base"))).toBeNull();
    expect(used(tla("M", "EXTENDS Naturals,"))).toBeNull();
    expect(used(tla("M", "I == INSTANCE"))).toBeNull();
    expect(used(tla("M", "I == INSTANCE \"Base\""))).toBeNull();
  });
});

describe("scripts/spec-modules.ts modulesToCheck", () => {
  test("a changed module is checked with its users, also through a module without a config", () => {
    const dir = smallSpecs();
    expect(modulesToCheck(["spec/Base.tla"], dir)).toEqual(["Base", "Top", "User"]);
    expect(modulesToCheck(["spec/User.tla"], dir)).toEqual(["User"]);
    expect(modulesToCheck(["spec/Mid.tla"], dir)).toEqual(["Top"]);
    expect(modulesToCheck(["spec/Lone.tla"], dir)).toEqual(["Lone"]);
  });

  test("each kind of path is a file of its module", () => {
    const dir = smallSpecs();
    for (const p of ["spec/Lone.tla", "spec/Lone.cfg", "spec/Lone.small.cfg", "spec/Lone.a.b.cfg"]) {
      expect(modulesToCheck([p], dir), p).toEqual(["Lone"]);
    }
    expect(modulesToCheck(["spec/Lone.cfg", "spec/User.tla", "src/a.ts"], dir)).toEqual(["Lone", "User"]);
  });

  test("with no path under spec/ it checks nothing", () => {
    expect(modulesToCheck([], smallSpecs())).toEqual([]);
    expect(modulesToCheck(["src/a.ts", "specs/X.tla"], smallSpecs())).toEqual([]);
  });

  test("of a deleted module, its users are checked, and it while a config of it is left", () => {
    const left = specDir({ "Base.cfg": CFG, "User.tla": tla("User", "EXTENDS Base"), "User.cfg": CFG });
    expect(modulesToCheck(["spec/Base.tla"], left)).toEqual(["Base", "User"]);
    const gone = specDir({ "User.tla": tla("User", "EXTENDS Base"), "User.cfg": CFG });
    expect(modulesToCheck(["spec/Base.tla", "spec/Base.cfg"], gone)).toEqual(["User"]);
    expect(modulesToCheck(["spec/Old.tla", "spec/Old.cfg"], gone)).toEqual([]);
  });

  test("a new module is checked by its own config, or by a user's", () => {
    const dir = smallSpecs();
    writeFileSync(join(dir, "spec", "New.tla"), tla("New"));
    writeFileSync(join(dir, "spec", "New.cfg"), CFG);
    expect(modulesToCheck(["spec/New.tla", "spec/New.cfg"], dir)).toEqual(["New"]);
  });

  test("a module that no config checks, neither its own nor a user's, is refused", () => {
    const dir = smallSpecs();
    writeFileSync(join(dir, "spec", "New.tla"), tla("New"));
    expect(() => modulesToCheck(["spec/New.tla"], dir)).toThrow(/^spec\/New\.tla: no config checks it: give it a spec\/New\.cfg$/);
    // Its last config deleted.
    const dropped = specDir({ "Lone.tla": tla("Lone") });
    expect(() => modulesToCheck(["spec/Lone.cfg"], dropped)).toThrow("spec/Lone.tla: no config checks it: give it a spec/Lone.cfg");
    // A user without a config of its own, used by none, checks nothing either.
    const chain = specDir({ "Base.tla": tla("Base"), "Mid.tla": tla("Mid", "EXTENDS Base") });
    expect(() => modulesToCheck(["spec/Base.tla"], chain)).toThrow("spec/Base.tla: no config checks it");
  });

  test("it cannot tell, and checks every config, for any other file under spec/", () => {
    const dir = smallSpecs();
    for (const p of ["spec/README.md", "spec/Lone.tla.bak", "spec/Lone.x.tla", "spec/sub/Lone.tla", "spec/Lone_TTrace_1.bin", "spec/Lo-ne.tla", "spec/Lone..cfg"]) {
      expect(modulesToCheck([p], dir), p).toBe("all");
      expect(modulesToCheck(["spec/Lone.tla", p], dir), p).toBe("all");
    }
  });

  test("it cannot tell, and checks every config, for a spec with EXTENDS or INSTANCE and no name after it", () => {
    for (const text of [tla("Odd", "EXTENDS"), tla("Odd", "I == INSTANCE")]) {
      const dir = smallSpecs();
      writeFileSync(join(dir, "spec", "Odd.tla"), text);
      expect(modulesToCheck(["spec/Lone.tla"], dir)).toBe("all");
    }
  });

  test("each of the repository's own specs asks for its own module", () => {
    const specs = readdirSync(join(ROOT, "spec")).filter((f) => f.endsWith(".tla"));
    expect(specs.length).toBeGreaterThan(0);
    for (const f of specs) {
      const module = f.slice(0, -".tla".length);
      expect(modulesToCheck([`spec/${f}`], ROOT), f).toContain(module);
      expect(used(readFileSync(join(ROOT, "spec", f), "utf8")), f).not.toBeNull();
    }
  });
});

describe("scripts/spec-modules.ts as a command", () => {
  test("reads paths each ended by a NUL and prints one module to a line, or all", () => {
    const dir = smallSpecs();
    const r = runCommand(dir, "spec/Base.cfg\0spec/Lone.tla\0");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("Base\nLone\nTop\nUser\n");
    expect(runCommand(dir, "").stdout).toBe("");
    expect(runCommand(dir, "spec/a b\nc.txt\0").stdout).toBe("all\n");
  });

  test("an error is one line on stderr and exit code 1", () => {
    const dir = smallSpecs();
    writeFileSync(join(dir, "spec", "New.tla"), tla("New"));
    const refused = runCommand(dir, "spec/New.tla\0");
    expect(refused.status).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toBe("spec/New.tla: no config checks it: give it a spec/New.cfg\n");
    for (const [input, args] of [["spec/New.tla", []], ["", ["spec/New.tla"]]] as const) {
      const r = runCommand(dir, input, [...args]);
      expect(r.status).toBe(1);
      expect(r.stderr.trimEnd().split("\n")).toHaveLength(1);
    }
  });
});

describe("scripts/spec-modules.ts modulesToConform", () => {
  // smallSpecs, with a conformance test of Base, of User and of Lone; Top has none.
  function conformDir(): string {
    const dir = smallSpecs();
    mkdirSync(join(dir, "core", "test"), { recursive: true });
    for (const m of ["base", "user", "lone"]) writeFileSync(join(dir, "core", "test", `${m}.conformance.ts`), "\n");
    return dir;
  }
  const EVERY = ["Base", "Lone", "User"];

  test("a module's code, its conformance test and its configs under core/test ask for it", () => {
    const dir = conformDir();
    for (const p of ["core/base.ts", "core/test/base.conformance.ts", "core/test/Base.cfg", "core/test/Base.conf.cfg", "core/test/Base.a.b.cfg"]) {
      expect(modulesToConform([p], dir), p).toEqual(["Base"]);
    }
    expect(modulesToConform(["core/lone.ts", "core/test/User.conf.cfg", "src/a.ts"], dir)).toEqual(["Lone", "User"]);
  });

  test("a spec asks for its module and who uses it, when they have a conformance test", () => {
    const dir = conformDir();
    expect(modulesToConform(["spec/Base.tla"], dir)).toEqual(["Base", "User"]);
    expect(modulesToConform(["spec/Base.small.cfg"], dir)).toEqual(["Base", "User"]);
    expect(modulesToConform(["spec/User.cfg"], dir)).toEqual(["User"]);
    expect(modulesToConform(["spec/Mid.tla"], dir)).toEqual([]);
    expect(modulesToConform(["spec/Top.tla"], dir)).toEqual([]);
  });

  test("code that is no module's asks for nothing, and nor does how the graphs are made", () => {
    const dir = conformDir();
    for (const p of [
      "core/fn.ts", "core/top.ts", "core/base.test.ts", "core/sub/base.ts", "core/test/fixture.ts", "core/test/base.ts",
      "core/test/top.conformance.ts", "core/test/Top.conf.cfg", "core/test/Base.conf.cfg.bak", "src/base.ts", "core/Base.md",
      "scripts/tlc-graph.sh", "scripts/tlc-graphs.sh",
    ]) {
      expect(modulesToConform([p], dir), p).toEqual([]);
    }
    expect(modulesToConform([], dir)).toEqual([]);
  });

  test("what every conformance test uses, or a file under spec/ it cannot place, asks for every module", () => {
    const dir = conformDir();
    for (const p of ["core/test/conform.ts", "core/test/graph.ts", "core/test/tla.ts", "vitest.conformance.config.ts", "spec/README.md"]) {
      expect(modulesToConform([p], dir), p).toEqual(EVERY);
      expect(modulesToConform(["core/base.ts", p], dir), p).toEqual(EVERY);
    }
  });

  test("with no conformance test it asks for nothing, and a test whose module has no spec is an error", () => {
    expect(modulesToConform(["core/base.ts", "core/test/conform.ts"], smallSpecs())).toEqual([]);
    const dir = conformDir();
    writeFileSync(join(dir, "core", "test", "gone.conformance.ts"), "\n");
    expect(() => modulesToConform(["core/gone.ts"], dir)).toThrow("core/test/gone.conformance.ts: no spec/*.tla of its module");
  });

  test("on the repository's own, each conformance test's module has its code found and a graph in scripts/tlc-graphs.sh", () => {
    const tests = readdirSync(join(ROOT, "core", "test")).filter((f) => f.endsWith(".conformance.ts"));
    expect(tests.length).toBeGreaterThan(0);
    const graphs = readFileSync(join(ROOT, "scripts", "tlc-graphs.sh"), "utf8");
    const every = modulesToConform(["core/test/conform.ts"], ROOT);
    expect(every).toHaveLength(tests.length);
    for (const f of tests) {
      const module = f.slice(0, -".conformance.ts".length);
      expect(existsSync(join(ROOT, "core", `${module}.ts`)), f).toBe(true);
      const [name] = modulesToConform([`core/${module}.ts`], ROOT);
      expect(name?.toLowerCase(), f).toBe(module);
      expect(modulesToConform([`core/test/${f}`, `spec/${name}.tla`], ROOT), f).toContain(name);
      expect(graphs, f).toMatch(new RegExp(`^graph scripts/tlc-graph\\.sh ${name} \\S+\\.cfg$`, "m"));
    }
  });

  test("as a command, conformance prints one module to a line", () => {
    const dir = conformDir();
    const r = runCommand(dir, "spec/Base.tla\0core/lone.ts\0", ["conformance"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("Base\nLone\nUser\n");
    expect(runCommand(dir, "src/a.ts\0", ["conformance"]).stdout).toBe("");
    expect(runCommand(dir, "core/base.ts\0", ["conformance", "more"]).status).toBe(1);
  });
});

describe("scripts/tlc-graphs.sh", () => {
  const lines = readFileSync(join(ROOT, "scripts", "tlc-graphs.sh"), "utf8").split("\n").filter((l) => l.startsWith("graph "));
  const made = (...modules: string[]) =>
    lines.filter((l) => modules.length === 0 || modules.includes(l.split(" ")[2]!)).map((l) => l.split(" ").slice(2).join(" "));

  // A copy of it beside a stand-in for scripts/tlc-graph.sh, which notes what it is asked for and fails on GRAPH_FAIL.
  function runGraphs(args: string[], env: Record<string, string> = {}) {
    const dir = tempDir("tlc-graphs-");
    mkdirSync(join(dir, "scripts"));
    copyFileSync(join(ROOT, "scripts", "tlc-graphs.sh"), join(dir, "scripts", "tlc-graphs.sh"));
    writeFileSync(
      join(dir, "scripts", "tlc-graph.sh"),
      `#!/usr/bin/env bash\necho "$*" >> made.log\n[[ $2 != "\${GRAPH_FAIL-}" ]]\n`,
      { mode: 0o755 },
    );
    const r = spawnSync("bash", ["scripts/tlc-graphs.sh", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } });
    const log = join(dir, "made.log");
    return { ...r, made: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [] };
  }

  test("makes every graph with no names, and only those of the modules named", () => {
    expect(lines.length).toBeGreaterThan(1);
    const every = runGraphs([]);
    expect(every.status).toBe(0);
    expect(every.made).toEqual(made());
    const halt = runGraphs(["Halt"]);
    expect(halt.status).toBe(0);
    expect(halt.made).toEqual(["Halt core/test/Halt.conf.cfg"]);
    const two = runGraphs(["Lease", "Halt"]);
    expect(two.status).toBe(0);
    expect(two.made).toEqual(made("Lease", "Halt"));
    expect(two.made.length).toBeGreaterThan(2);
  });

  test("a name with no graph makes none and ends with exit code 2", () => {
    for (const args of [["Nope"], ["Halt", "Nope"], ["halt"]]) {
      const r = runGraphs(args);
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stderr, args.join(" ")).toContain(`tlc-graphs.sh: no graph of '${args.at(-1)}'`);
      expect(r.made, args.join(" ")).toEqual([]);
    }
  });

  test("a graph that fails fails it, and it makes no more", () => {
    const failing = made("Lease")[1]!;
    const r = runGraphs([], { GRAPH_FAIL: failing.split(" ")[1]! });
    expect(r.status).not.toBe(0);
    expect(r.made).toEqual(made().slice(0, made().indexOf(failing) + 1));
    expect(runGraphs(["Halt"], { GRAPH_FAIL: "core/test/Halt.conf.cfg" }).status).not.toBe(0);
  });
});
