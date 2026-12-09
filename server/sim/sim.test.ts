import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TICKET_ACTIONS } from "./check.ts";
import { parseArgs } from "./cli.ts";
import { Rng } from "./rng.ts";
import { runSeed, runSeeds } from "./world.ts";

describe("simulation harness", () => {
  it("rejects invalid CLI arguments including --steps", () => {
    expect(() => parseArgs(["--steps", "typo"])).toThrow(/--steps/);
    expect(() => parseArgs(["--steps", "0"])).toThrow(/--steps/);
    expect(() => parseArgs(["--steps", "-5"])).toThrow(/--steps/);
    expect(() => parseArgs(["--seeds", "typo"])).toThrow(/--seeds/);
    expect(() => parseArgs(["--seed", "-1"])).toThrow(/--seed/);
    expect(parseArgs(["--seeds", "10", "--steps", "50"])).toEqual({ seeds: 10, seed: null, steps: 50 });
  });

  it("reproduces a seed identically across runs", async () => {
    const a = await runSeed(42);
    const b = await runSeed(42);
    expect(b).toEqual(a);
  });

  it("deterministic Rng uses no Math.random() or Date.now() in server/sim/", () => {
    const r1 = new Rng(12345);
    const r2 = new Rng(12345);
    for (let i = 0; i < 20; i++) expect(r1.next()).toBe(r2.next());

    const dir = new URL(".", import.meta.url);
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      const src = readFileSync(new URL(file, dir), "utf8");
      expect(src, `${file} must not call Math.random()`).not.toMatch(/\bMath\.random\s*\(/);
      expect(src, `${file} must not call Date.now()`).not.toMatch(/\bDate\.now\s*\(/);
    }
  });

  it("passes 1,000 seeds and fires all 36 Ticket actions", async () => {
    const summary = await runSeeds(1000);
    expect(summary.seeds).toBe(1000);
    expect(summary.missingActions).toEqual([]);
    for (const a of TICKET_ACTIONS) {
      expect(summary.actions[a], `Ticket action ${a} fired 0 times`).toBeGreaterThan(0);
    }
  }, 300_000);
});
