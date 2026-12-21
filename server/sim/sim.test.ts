import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseArgs } from "./cli.ts";
import { Rng } from "./rng.ts";
import { SimGitHub } from "./github.ts";
import { registerSimChunk } from "./sim-chunk.ts";
import { runSeed } from "./world.ts";

describe("simulation harness", () => {
  it("rejects invalid CLI arguments including --steps and --start", () => {
    expect(() => parseArgs(["--steps", "typo"])).toThrow(/--steps/);
    expect(() => parseArgs(["--steps", "0"])).toThrow(/--steps/);
    expect(() => parseArgs(["--steps", "-5"])).toThrow(/--steps/);
    expect(() => parseArgs(["--seeds", "typo"])).toThrow(/--seeds/);
    expect(() => parseArgs(["--start", "typo"])).toThrow(/--start/);
    expect(() => parseArgs(["--start", "-1"])).toThrow(/--start/);
    expect(() => parseArgs(["--seed", "-1"])).toThrow(/--seed/);
    expect(parseArgs(["--seeds", "10", "--steps", "50"])).toEqual({ seeds: 10, start: 1, seed: null, steps: 50 });
    expect(parseArgs(["--seeds", "250", "--start", "251"])).toEqual({ seeds: 250, start: 251, seed: null, steps: undefined });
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

  // Seeds 1..1,000 are split across sim.test.ts (1-250), sim-251.test.ts (251-500),
  // sim-501.test.ts (501-750), and sim-751.test.ts (751-1000) so CI shards run them in parallel
  // (#248); check-aggregate.ts verifies the 1,000-seed action/compare/webhook/review totals.
  registerSimChunk(1);
});

// The fake's two sets of rules differ only in what design §10.1 adds to the spec's MergeAllowed:
// required checks and code-owner review. Both refuse a merge that is not pinned to the head.
describe("SimGitHub rules", () => {
  const merge = async (rules: "github" | "spec", ci: "pass" | "fail", ownerLane: boolean, pinned = true) => {
    const gh = new SimGitHub(new Rng(1), { now: () => 1_000_000 }, () => false, { rules });
    gh.chaos = false;
    const p = gh.runnerPush(1, "factory/T1-1", { ownerLane });
    gh.ciComplete(gh.prs.get(p.pr_number)!, ci);
    const sha = pinned ? p.head_sha : "0".repeat(40);
    return (await gh.mergePr({ ticket: 1, pr: p.pr_number, sha, method: "squash" })).outcome;
  };

  it("refuses a red head and an unapproved owner-lane diff under github's rules, not under the spec's", async () => {
    expect(await merge("github", "fail", false)).toBe("refused");
    expect(await merge("github", "pass", true)).toBe("refused");
    expect(await merge("github", "pass", false)).toBe("merged");
    // The spec's rules let both through; in the drain they may also answer an injected `error`.
    expect(await merge("spec", "fail", false)).not.toBe("refused");
    expect(await merge("spec", "pass", true)).not.toBe("refused");
    for (const rules of ["github", "spec"] as const) expect(await merge(rules, "pass", false, false)).toBe("refused");
  });

  // NoHaltBreach judges a write as the server makes the call (seed 3920): one made while halted is a
  // breach; a halt that lands while the call is out, during the fake's own await, is not.
  it("records a write made while halted, and not one the factory halted under after it was made", async () => {
    let halted = false;
    const gh = new SimGitHub(new Rng(1), { now: () => 1_000_000 }, () => halted);
    gh.chaos = false;
    const p = gh.runnerPush(1, "factory/T1-1");
    const rerun = { ticket: 1, sha: p.head_sha, runs: [] };
    const out = gh.rerunCi(rerun);
    halted = true;
    await out;
    expect(gh.haltedWriteCalls).toEqual([]);
    await gh.rerunCi(rerun);
    expect(gh.haltedWriteCalls.map((c) => c.method)).toEqual(["rerunCi"]);
  });
});
