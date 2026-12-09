import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";

const ROOT = resolve(new URL("../..", import.meta.url).pathname);
const SCRIPT = resolve(ROOT, "scripts/ci-key.sh");

function runKey(mode: string, flag?: string): string {
  const args = flag ? [mode, flag] : [mode];
  return execFileSync("bash", [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" }).trim();
}

describe("scripts/ci-key.sh", () => {
  test.each(["model-check", "conformance", "graph"])("%s outputs a 64-hex SHA-256", (mode) => {
    expect(runKey(mode)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("model-check inputs cover spec/, TLC tooling, ci-key.sh, and ci.yml, not core/ or server/", () => {
    const inputs = runKey("model-check", "--inputs");
    expect(inputs).toContain("spec/Ticket.tla");
    expect(inputs).toContain("scripts/tlc.sh");
    expect(inputs).toContain("scripts/tla2tools.lock");
    expect(inputs).toContain(".github/workflows/ci.yml");
    expect(inputs).not.toContain("core/");
    expect(inputs).not.toContain("server/");
  });

  test("conformance inputs cover spec/, core/, configs, and workflow, not server/ or runner/", () => {
    const inputs = runKey("conformance", "--inputs");
    expect(inputs).toContain("spec/Ticket.tla");
    expect(inputs).toContain("core/ticket.ts");
    expect(inputs).toContain("package-lock.json");
    expect(inputs).toContain("vitest.conformance.config.ts");
    expect(inputs).toContain("scripts/tlc-graphs.sh");
    expect(inputs).not.toContain("server/");
    expect(inputs).not.toContain("runner/");
  });

  test("graph inputs cover spec/ and all core/test/*.cfg files, not core/*.ts", () => {
    const inputs = runKey("graph", "--inputs");
    expect(inputs).toContain("spec/Ticket.tla");
    expect(inputs).toContain("core/test/Ticket.conf.cfg");
    expect(inputs).toContain("core/test/Queue.3t-noslot-strict.conf.cfg");
    expect(inputs).toContain("scripts/tlc-graphs.sh");
    expect(inputs).not.toContain("core/ticket.ts");
    expect(inputs).not.toContain("server/");
  });
});
