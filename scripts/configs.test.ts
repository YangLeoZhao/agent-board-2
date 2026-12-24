import { execFileSync } from "node:child_process";
import { readFileSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "../core/test/temp.ts";
import { configLine, configLines } from "./configs.ts";

const ROOT = resolve(new URL("..", import.meta.url).pathname);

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

  test("run by node through a symbolic link, in a directory whose name holds a space, it prints scripts/configs.pin", () => {
    const link = join(tempDir("configs pin-"), "repo link");
    symlinkSync(ROOT, link);
    const out = execFileSync("node", [join(link, "scripts/configs.ts")], { cwd: ROOT, encoding: "utf8" });
    expect(out).toBe(readFileSync(resolve(ROOT, "scripts/configs.pin"), "utf8"));
  });
});
