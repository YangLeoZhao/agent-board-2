import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "../core/test/temp.ts";
import { configLine, configLines, propertyLines } from "./configs.ts";

const ROOT = resolve(new URL("..", import.meta.url).pathname);

// The script run by node over a working directory that holds one config, spec/X.cfg, with this text.
function runOver(text: string): { status: number | null; stdout: string; stderr: string } {
  const dir = tempDir("configs refused-");
  mkdirSync(join(dir, "spec"));
  mkdirSync(join(dir, "core/test"), { recursive: true });
  writeFileSync(join(dir, "spec/X.cfg"), text);
  const run = spawnSync("node", [join(ROOT, "scripts/configs.ts")], { cwd: dir, encoding: "utf8" });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

describe("scripts/configs.ts", () => {
  test("the configs under spec/ and core/test/ equal scripts/configs.pin", () => {
    const pinned = readFileSync(resolve(ROOT, "scripts/configs.pin"), "utf8").split("\n").filter((l) => l !== "");
    expect(configLines(ROOT), "a model-check config changed; for a meant change run: node scripts/configs.ts > scripts/configs.pin").toEqual(pinned);
  });

  test("a line holds the path, the expect: text and the config without comments, one space apart", () => {
    const text = "\\* expect: violates Safe\n\\* a comment line\nSPECIFICATION Spec\nCONSTANTS\n    Max = 2 \\* small, so it fits\n    None = None\nINVARIANTS\n    Safe\n    Live\n";
    expect(configLine("spec/X.cfg", text)).toBe("spec/X.cfg | expect: violates Safe | SPECIFICATION Spec CONSTANTS Max = 2 None = None INVARIANTS Safe Live");
    expect(configLine("core/test/X.cfg", "\\* no expect here\nSPECIFICATION Spec\n")).toBe("core/test/X.cfg | no expect line | SPECIFICATION Spec");
  });

  test("a bare CR ends a comment, as the model checker reads it, and CR LF reads as LF", () => {
    expect(configLine("spec/X.cfg", "SPECIFICATION Spec\nINVARIANT Safe \\* off\rINVARIANT Other\n"))
      .toBe("spec/X.cfg | no expect line | SPECIFICATION Spec INVARIANT Safe INVARIANT Other");
    const lf = "\\* expect: pass\nSPECIFICATION Spec \\* note\nINVARIANTS\n    Safe\n";
    expect(configLine("spec/X.cfg", lf.replaceAll("\n", "\r\n"))).toBe(configLine("spec/X.cfg", lf));
  });

  test("a config with (* is refused, with the file named, also inside a \\* comment", () => {
    const refused = "spec/X.cfg: a config may not use (* *) comments; use \\*";
    expect(() => configLine("spec/X.cfg", "SPECIFICATION Spec\n(* INVARIANT Safe *)\n")).toThrow(refused);
    expect(() => configLine("spec/X.cfg", "SPECIFICATION Spec \\* see (* here\n")).toThrow(refused);
  });

  test.each([
    ["a form feed before an INVARIANT section", "SPECIFICATION Spec\n\fINVARIANT Safe\n", "U+000C"],
    ["a no-break space", "SPECIFICATION Spec\nINVARIANT\u00a0Safe\n", "U+00A0"],
    ["a Unicode line separator", "SPECIFICATION Spec\u2028INVARIANT Safe\n", "U+2028"],
  ])("a config with %s is refused with exit 1 and the file named", (_, text, code) => {
    expect(() => configLine("spec/X.cfg", text)).toThrow(`spec/X.cfg: a config may hold only tabs, line ends and printable ASCII; found ${code}`);
    const run = runOver(text);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(`spec/X.cfg: a config may hold only tabs, line ends and printable ASCII; found ${code}`);
  });

  test("a config with a vertical tab is refused with exit 1 and the file named", () => {
    const run = runOver("SPECIFICATION Spec\n\vINVARIANT Safe\n");
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("spec/X.cfg: a config may hold only tabs, line ends and printable ASCII; found U+000B");
  });

  test("a config that starts with a byte-order mark is refused", () => {
    const run = runOver("\ufeffSPECIFICATION Spec\nINVARIANT Safe\n");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("spec/X.cfg: a config may hold only tabs, line ends and printable ASCII; found U+FEFF");
  });

  test("a no-break space inside a comment line is refused, as one outside a comment is", () => {
    const refused = "spec/X.cfg: a config may hold only tabs, line ends and printable ASCII; found U+00A0";
    expect(() => configLine("spec/X.cfg", "SPECIFICATION Spec\n\\* a\u00a0note\nINVARIANT Safe\n")).toThrow(refused);
    expect(() => configLine("spec/X.cfg", "SPECIFICATION Spec\nINVARIANT Safe \\* a\u00a0note\n")).toThrow(refused);
  });

  test("a config with tabs between its words is pinned as the same config with spaces", () => {
    const spaces = "SPECIFICATION Spec\nCONSTANTS\n    Max = 2\nINVARIANTS Safe Live\n";
    const first = "\\* expect: pass\n";
    expect(configLine("spec/X.cfg", first + spaces.replaceAll(" ", "\t"))).toBe(configLine("spec/X.cfg", first + spaces));
    expect(runOver("SPECIFICATION\tSpec\nINVARIANT\tSafe\n").stdout).toBe("spec/X.cfg | no expect line | SPECIFICATION Spec INVARIANT Safe\n");
  });

  test("a config with a comment marker inside a quoted string is refused with exit 1 and the file named", () => {
    const refused = "spec/X.cfg: a config may not put a comment marker inside a quoted string";
    const text = 'SPECIFICATION Spec\nCONSTANTS\n    Name = "a \\* b" INVARIANT Safe\n';
    expect(() => configLine("spec/X.cfg", text)).toThrow(refused);
    expect(() => configLine("spec/X.cfg", 'CONSTANTS Name = "a\\" \\* b"\n')).toThrow(refused);
    expect(configLine("spec/X.cfg", 'CONSTANTS Name = "a" \\* a "note"\n')).toBe('spec/X.cfg | no expect line | CONSTANTS Name = "a"');
    const run = runOver(text);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(refused);
  });

  test("PROPERTIES with two names and PROPERTY with one are in the line", () => {
    expect(configLine("spec/X.cfg", "SPECIFICATION Spec\nPROPERTIES\n    Live\n    Rests\n")).toBe("spec/X.cfg | no expect line | SPECIFICATION Spec PROPERTIES Live Rests");
    expect(configLine("spec/X.cfg", "SPECIFICATION Spec\nPROPERTY Live\n")).toBe("spec/X.cfg | no expect line | SPECIFICATION Spec PROPERTY Live");
  });

  test("the lines cover both spec/ and core/test/ and hold PROPERTIES", () => {
    const lines = configLines(ROOT);
    expect(lines.some((l) => l.startsWith("spec/"))).toBe(true);
    expect(lines.some((l) => l.startsWith("core/test/"))).toBe(true);
    expect(lines.some((l) => l.includes(" PROPERTIES "))).toBe(true);
  });

  test("the definitions the configs check equal scripts/properties.pin", () => {
    const pinned = readFileSync(resolve(ROOT, "scripts/properties.pin"), "utf8").split("\n").filter((l) => l !== "");
    expect(propertyLines(ROOT), "a checked definition changed; for a meant change run: node scripts/configs.ts properties > scripts/properties.pin").toEqual(pinned);
  });

  test("the pin has CiLinear, AtFront and the line of each of the four specs", () => {
    const pin = readFileSync(resolve(ROOT, "scripts/properties.pin"), "utf8").split("\n");
    expect(pin.some((l) => l.startsWith("CiLinear =="))).toBe(true);
    expect(pin.some((l) => l.startsWith("AtFront(t) =="))).toBe(true);
    for (const m of ["Door", "Lease", "Queue", "Ticket"]) expect(pin).toContain(`spec/${m}.tla`);
  });

  test("run by node through a symbolic link, in a directory whose name holds a space, it prints scripts/configs.pin", () => {
    const link = join(tempDir("configs pin-"), "repo link");
    symlinkSync(ROOT, link);
    const out = execFileSync("node", [join(link, "scripts/configs.ts")], { cwd: ROOT, encoding: "utf8" });
    expect(out).toBe(readFileSync(resolve(ROOT, "scripts/configs.pin"), "utf8"));
  });
});

// A made-up spec M and its config, in a directory of their own, as propertyLines reads them.
const M_TLA = [
  "---- MODULE M ----",
  "(* a header (* nested *) comment *)",
  "EXTENDS Naturals,  \\* numbers",
  "        FiniteSets",
  "VARIABLES x, y",
  "Low == 0",
  "Range == Low..3   \\* a helper",
  "Unused == 7",
  "Step == /\\ x' = x + 1",
  "        /\\ UNCHANGED y",
  "Moves == Step",
  "Safe ==",
  "    /\\ x \\in Range (* in *) /\\ y = \"(* no comment *)\"",
  "    /\\ y \\in Range",
  "",
  "Live == [][Moves => x' > x]_x",
  "Spec == x = 0 /\\ [][Moves]_x",
  "====",
  "Decoy == 1",
];
const M_CFG = "SPECIFICATION Spec\nINVARIANT Safe\nPROPERTY Live\n";

function mDir(tla: string[], cfg = M_CFG): string {
  const dir = tempDir("configs properties-");
  mkdirSync(join(dir, "spec"));
  mkdirSync(join(dir, "core/test"), { recursive: true });
  writeFileSync(join(dir, "spec/M.tla"), tla.join("\n"));
  writeFileSync(join(dir, "spec/M.cfg"), cfg);
  return dir;
}

function mLines(tla: string[], cfg = M_CFG): string[] {
  return propertyLines(mDir(tla, cfg));
}

// M_TLA with its line that equals `line` replaced by `by`.
function mWith(line: string, ...by: string[]): string[] {
  const at = M_TLA.indexOf(line);
  if (at < 0) throw new Error(`no line ${line} in M_TLA`);
  return [...M_TLA.slice(0, at), ...by, ...M_TLA.slice(at + 1)];
}

describe("propertyLines", () => {
  test("prints the listed definitions and their helpers as the spec has them, comments as spaces, actions and unused ones left out", () => {
    expect(mLines(M_TLA)).toEqual([
      "spec/M.tla",
      "EXTENDS Naturals,",
      "        FiniteSets",
      "Low == 0",
      "Range == Low..3",
      "Safe ==",
      "    /\\ x \\in Range          /\\ y = \"(* no comment *)\"",
      "    /\\ y \\in Range",
      "Live == [][Moves => x' > x]_x",
      "Spec == x = 0 /\\ [][Moves]_x",
    ]);
  });

  test("moving one /\\ to another column changes the output", () => {
    const moved = M_TLA.map((l) => (l === "    /\\ y \\in Range" ? "      /\\ y \\in Range" : l));
    expect(mLines(moved)).not.toEqual(mLines(M_TLA));
    expect(mLines(moved)).toContain("      /\\ y \\in Range");
  });

  test("a decoy definition after ==== changes nothing", () => {
    const decoy = [...M_TLA, "Safe == TRUE", "Low == 1"];
    expect(mLines(decoy)).toEqual(mLines(M_TLA));
  });

  test("a listed name without a definition is refused, with the file and the name", () => {
    expect(() => mLines(M_TLA, M_CFG + "INVARIANT Missing\n")).toThrow("spec/M.tla: no definition of Missing");
  });

  test("two definitions of one name are refused, with the file and the name", () => {
    expect(() => mLines([...M_TLA.slice(0, -2), "Low == 1", ...M_TLA.slice(-2)])).toThrow("spec/M.tla: two definitions of Low");
  });

  test("a changed EXTENDS line changes the output", () => {
    const changed = mWith("        FiniteSets", "        Sequences");
    expect(mLines(changed)).not.toEqual(mLines(M_TLA));
    expect(mLines(changed)).toContain("        Sequences");
  });

  test.each([
    ["a definition continued at column 0", mWith("    /\\ y \\in Range", "/\\ y \\in Range"), "spec/M.tla:14: text at column 0"],
    ["a definition continued at column 0 after a comment line", mWith("    /\\ y \\in Range", "\\* a note", "/\\ y \\in Range"), "spec/M.tla:15: text at column 0"],
    ["a definition continued after a tab", mWith("    /\\ y \\in Range", "\t/\\ y \\in Range"), "spec/M.tla:14: a spec may hold only line feeds and printable ASCII; found U+0009"],
    ["a carriage return in a comment", mWith("Unused == 7", "Unused == 7 \\* a\rnote"), "spec/M.tla:8: a spec may hold only line feeds and printable ASCII; found U+000D"],
    ["an indented header", mWith("---- MODULE M ----", " ---- MODULE M ----"), "spec/M.tla:1: a spec must start with its ---- MODULE line at column 0"],
    ["a header after other text", ["Some text", ...M_TLA], "spec/M.tla:1: a spec must start with its ---- MODULE line at column 0"],
    ["a second module inside the first", mWith("Unused == 7", "---- MODULE N ----", "Inner == 1", "===="), "spec/M.tla:8: a second ---- MODULE line"],
    ["an indented closing line", [...mWith("====", "  ===="), "===="], "spec/M.tla:18: ==== away from column 0"],
    ["text after the header on line 1", mWith("---- MODULE M ----", "---- MODULE M ---- Extra == 1"), "spec/M.tla:1: line 1 must be the ---- MODULE line and nothing else"],
    ["a closing line after the header on line 1", mWith("---- MODULE M ----", "---- MODULE M ---- ===="), "spec/M.tla:1: line 1 must be the ---- MODULE line and nothing else"],
    ["a non-ASCII character", mWith("Unused == 7", "Unused == 7 \\* café"), "spec/M.tla:8: a spec may hold only line feeds and printable ASCII; found U+00E9"],
    ["==== after other text on a line", mWith("    /\\ y \\in Range", "    /\\ y \\in Range ===="), "spec/M.tla:14: ==== away from column 0"],
    ["text at column 0 on the last line before the closing line", mWith("====", "Oops", "===="), "spec/M.tla:18: text at column 0"],
  ])("a spec with %s is refused with exit 1 and the file named", (_, tla, refused) => {
    expect(() => mLines(tla)).toThrow(refused);
    const run = spawnSync("node", [join(ROOT, "scripts/configs.ts"), "properties"], { cwd: mDir(tla), encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(refused);
  });

  test("the real specs print the committed pin byte for byte", () => {
    expect(propertyLines(ROOT).map((l) => `${l}\n`).join("")).toBe(readFileSync(resolve(ROOT, "scripts/properties.pin"), "utf8"));
  });

  test("run with properties it prints the lines; with any other argument it prints a usage line and exits 2", () => {
    const out = execFileSync("node", [join(ROOT, "scripts/configs.ts"), "properties"], { cwd: ROOT, encoding: "utf8" });
    expect(out).toBe(readFileSync(resolve(ROOT, "scripts/properties.pin"), "utf8"));
    const run = spawnSync("node", [join(ROOT, "scripts/configs.ts"), "property"], { cwd: ROOT, encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("usage: node scripts/configs.ts [properties]");
  });
});
