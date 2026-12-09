import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../core/test/temp.ts";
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

// Planted bugs (issue 09, and #111): each is applied to a copy of core/ and server/, never to the tree
// under test, and must be caught by its own invariant. Seeds run from 1 until the first failure, up to a
// budget of about 7 / (the share of 1,000 seeds that catch it), so a bug that is still caught is missed
// with odds near 1 in 1,000. Then that seed alone must fail at the same step, the same way.
const ROOT = new URL("../../", import.meta.url).pathname;
type Plant = readonly [name: string, file: string, edits: readonly (readonly [from: string, to: string])[], caught: RegExp, budget: number];
const PLANTS: readonly Plant[] = [
  ["a report accepted without checking the token (step, and the Lease fence behind it)", "core/step.ts",
    [['j.state === "leased" && j.token === e.payload.token && ', 'j.state === "leased" && '], ["fenced: true", "fenced: false"]], /ReportTokenChecked/, 50],
  ["the slot granted while it is held", "core/step.ts",
    [["Q.nextHolder(queue, holder === null ? null : String(holder.id))", "Q.nextHolder(queue, null)"]], /NoInvariantHalt|SlotShape/, 20],
  ["a merge called while halted (both of the executor's halt guards)", "server/effects.ts",
    [["OR (SELECT halted FROM factory WHERE id = 1) = 0", "OR 1"], ["if (halted(x)) throw new Deferred(x.clock.now());", ""]], /NoHaltBreach/, 200],
  ["a review counted for a head that moved", "core/ticket.ts",
    [['(s.jobFresh ? { ...EndJob("queued")', '(true ? { ...EndJob("queued")']], /ReviewMatchesHead|ReviewedMerge/, 150],
  ["a failed effect retried without a limit", "server/effects.ts",
    [["if (answers || attempts <= delays.length) {", "if (true) {"]], /EffectRetryBound/, 350],
  ["a merge call not pinned to the head", "server/effects.ts",
    [["const a = await gh.mergePr(p);", "const a = await gh.mergePr({ ...p, sha: o.head_sha });"]], /MainGreen|ReviewedMerge/, 20],
  ["the owner gate removed", "core/ticket.ts",
    [["const OwnerDone = (s: TicketState): boolean => !s.ownerLane || s.ownerOk;", "const OwnerDone = (_s: TicketState): boolean => true;"]], /OwnerMerge/, 120],
];

function sim(dir: string, ...args: string[]): string {
  const r = spawnSync(process.execPath, ["server/sim/cli.ts", ...args], { cwd: dir, encoding: "utf8" });
  expect(r.status, r.stdout + r.stderr).not.toBe(0);
  return r.stderr;
}

describe("planted bugs", () => {
  for (const [name, file, edits, caught, budget] of PLANTS) {
    it(`catches ${name} within ${budget} seeds, and the seed reproduces it`, () => {
      const dir = tempDir("sim-plant-");
      for (const f of ["core", "server", "package.json", "factory.config.json"]) cpSync(join(ROOT, f), join(dir, f), { recursive: true });
      symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
      let text = readFileSync(join(dir, file), "utf8");
      for (const [from, to] of edits) {
        expect(text.split(from).length - 1, `${file} no longer holds exactly one: ${from}`).toBe(1);
        text = text.replace(from, to);
      }
      writeFileSync(join(dir, file), text);
      const found = sim(dir, "--seeds", String(budget));
      const m = /sim seed=(\d+) step=(-?\d+) violated (\w+)/.exec(found);
      expect(m, found).not.toBeNull();
      expect(m![3]).toMatch(caught);
      expect(sim(dir, "--seed", m![1]!)).toContain(m![0]);
    }, 120_000);
  }
});
