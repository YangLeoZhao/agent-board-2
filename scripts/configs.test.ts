import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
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
});
