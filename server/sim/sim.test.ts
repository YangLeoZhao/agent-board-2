import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DOOR_ACTIONS, HALT_ACTIONS, OUTSIDE_ACTIONS, TICKET_ACTIONS } from "./check.ts";
import { checkAggregate, parseExpectedChunkSeeds } from "./check-aggregate.ts";
import { parseArgs } from "./cli.ts";
import { Rng } from "./rng.ts";
import { SimGitHub } from "./github.ts";
import { registerSimChunk } from "./sim-chunk.ts";
import { RARE, STORIES } from "./stories.ts";
import type { Sql } from "../sql.ts";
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
    expect(parseArgs(["--seeds", "10", "--steps", "50"])).toEqual({ seeds: 10, start: 1, seed: null, steps: 50, outside: undefined });
    expect(parseArgs(["--seeds", "250", "--start", "251"])).toEqual({ seeds: 250, start: 251, seed: null, steps: undefined, outside: undefined });
    expect(parseArgs(["--seed", "4", "--outside"])).toEqual({ seeds: 1000, start: 1, seed: 4, steps: undefined, outside: true });
  });

  // Two whole runs of one seed: about 5 s on CI, several times that in a build's VM. The limit is
  // not a rule of the simulation; the comparison is.
  it("reproduces a seed identically across runs", async () => {
    const a = await runSeed(42);
    const b = await runSeed(42);
    expect(b).toEqual(a);
  });

  // A ticket merged on two approvals: the seat `claude`'s and the reviewer's, of its head, under its current approval.
  const twoApprovals = (db: Sql): number => db.exec(`SELECT 1 FROM tickets t WHERE t.phase = 'merged' AND (SELECT count(DISTINCT j.seat) FROM jobs j
    WHERE j.ticket_id = t.id AND j.kind = 'review' AND j.approval_no = t.approval_no AND j.outcome = 'approve' AND j.listed_head = t.head_sha) = 2`).length;

  // T322: about a second a seed. Seeds from 1 until every count of the reviewer's has fired, at least 8 and at most 40.
  it("holds with a reviewer outside: every kind of answer is met, and a change merges on two approvals", async () => {
    const OUTSIDE = ["approve", "changes", "gone", "refused", "again"].map((k) => `Outside.${k}`);
    const counts: Record<string, number> = Object.fromEntries(OUTSIDE.map((k) => [k, 0]));
    let merged = 0;
    for (let seed = 1; seed <= 40 && (seed <= 8 || OUTSIDE.some((k) => counts[k] === 0)); seed++) {
      const r = await runSeed(seed, { outside: true, onEnd: async (db) => { merged += twoApprovals(db); } });
      for (const k of OUTSIDE) counts[k]! += (r.actions as Record<string, number>)[k] ?? 0;
    }
    expect(OUTSIDE.filter((k) => counts[k] === 0)).toEqual([]);
    expect(merged).toBeGreaterThan(0);
    // T340: a plain run has the reviewer in one seed of eight, and only there.
    const outsideKeys = async (seed: number): Promise<string[]> => Object.keys((await runSeed(seed)).actions).filter((k) => k.startsWith("Outside."));
    expect(await outsideKeys(1)).toEqual([]);
    expect(await outsideKeys(2)).toEqual([]);
    expect(await outsideKeys(8)).not.toEqual([]);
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

describe("checkAggregate", () => {
  const dirs: string[] = [];
  const makeDir = (): string => {
    const d = mkdtempSync(join(tmpdir(), "sim-agg-"));
    dirs.push(d);
    return d;
  };
  const COUNTED = [...TICKET_ACTIONS, ...DOOR_ACTIONS, ...OUTSIDE_ACTIONS, ...HALT_ACTIONS];
  // The first chunk has what the stories fired beside its seeds' actions (sim-chunk.ts addStories); the others have not.
  const validChunk = (start = 1) => {
    const actions: Record<string, number> = {};
    for (const a of COUNTED) actions[a] = 1;
    const told: Record<string, number> = { ...actions };
    for (const name of Object.keys(STORIES)) told[`Story.${name}`] = 1;
    return {
      ...(start === 1 ? { told } : {}),
      seeds: 250,
      webhookReads: 1,
      actions,
      compare: {
        lagged: 1,
        refused: 1,
        emptyDiffs: 1,
        vouched: 1,
        unverified: 1,
        truncated: 1,
        updateKeptUnverified: 1,
      },
      reviews: { moved: 1, dismissed: 1, left: 1, movedNear: 1, keptPush: 1 },
    };
  };
  const writeAll = (dir: string, override?: (start: number, chunk: Record<string, unknown>) => void) => {
    for (const start of [1, 251, 501, 751]) {
      const chunk = validChunk(start) as Record<string, unknown>;
      override?.(start, chunk);
      writeFileSync(join(dir, `sim-${start}.json`), JSON.stringify(chunk));
    }
  };

  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("passes when all four 250-seed chunks have valid positive totals", () => {
    const dir = makeDir();
    writeAll(dir);
    const res = checkAggregate(dir, 250);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res).toMatchObject({ seeds: 1000, unseen: [] });
  });

  it("supports PR seed count (63/chunk = 252) and rejects invalid SIM_CHUNK_SEEDS", () => {
    const dir = makeDir();
    writeAll(dir, (_start, chunk) => {
      chunk.seeds = 63;
    });
    const res = checkAggregate(dir, 63);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.seeds).toBe(252);
    expect(checkAggregate(dir, 250).ok).toBe(false);
    expect(() => parseExpectedChunkSeeds("0")).toThrow(/SIM_CHUNK_SEEDS/);
    expect(() => parseExpectedChunkSeeds("251")).toThrow(/SIM_CHUNK_SEEDS/);
    expect(() => parseExpectedChunkSeeds("abc")).toThrow(/SIM_CHUNK_SEEDS/);
  });

  it("rejects chunks where an answer of the reviewer outside never fired: in the seeds, or a rare one in the stories", () => {
    const dir = makeDir();
    writeAll(dir, (start, chunk) => {
      (chunk.actions as Record<string, number>)["Outside.approve"] = 0;
      if (start !== 1) return;
      const told = chunk.told as Record<string, number>;
      told["Outside.changes"] = 0;
      delete told["Outside.refused"];
    });
    const res = checkAggregate(dir, 250);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.failures).toContain("Outside.approve fired 0 times in the seeds");
      expect(res.failures).toContain("Outside.changes fired 0 times in the stories");
      expect(res.failures).toContain("Outside.refused fired 0 times in the stories");
    }
  });

  // T424: the floor of a rare action rests on the stories alone, every other on the seeds alone.
  for (const a of COUNTED) {
    const rare = (RARE as readonly string[]).includes(a);
    const name = (TICKET_ACTIONS as readonly string[]).includes(a) ? `Ticket action ${a}` : a;
    it(`holds ${a} to the ${rare ? "stories" : "seeds"} alone`, () => {
      const write = (seeds: number, stories: number): string => {
        const dir = makeDir();
        writeAll(dir, (start, chunk) => {
          (chunk.actions as Record<string, number>)[a] = start === 1 ? seeds : 0;
          if (start === 1) (chunk.told as Record<string, number>)[a] = stories;
        });
        return dir;
      };
      const onlyStories = checkAggregate(write(0, 5), 250);
      const onlySeeds = checkAggregate(write(5, 0), 250);
      if (rare) {
        expect(onlyStories).toMatchObject({ ok: true, unseen: [a] });
        expect(onlySeeds).toEqual({ ok: false, failures: [`${name} fired 0 times in the stories`] });
      } else {
        expect(onlyStories).toEqual({ ok: false, failures: [`${name} fired 0 times in the seeds`] });
        expect(onlySeeds).toMatchObject({ ok: true, unseen: [] });
      }
    });
  }

  it("rejects a first chunk that does not say what the stories fired", () => {
    const dir = makeDir();
    writeAll(dir, (start, chunk) => {
      if (start === 1) delete chunk.told;
    });
    const res = checkAggregate(dir, 250);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.failures).toContain("sim-1.json.told must be an object");
  });

  // T399: the first chunk tells the stories (sim-chunk.ts addStories), and the floors of the rare cases rest on them.
  it("rejects a first chunk that did not tell a story, and asks no other chunk for one", () => {
    const dir = makeDir();
    writeAll(dir, (start, chunk) => {
      if (start === 1) delete (chunk.told as Record<string, number>)["Story.lost-update"];
    });
    const res = checkAggregate(dir, 250);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.failures).toEqual(["sim-1.json did not tell the story lost-update"]);
  });

  it("rejects missing shard summary files", () => {
    const dir = makeDir();
    for (const start of [1, 251, 501]) {
      writeFileSync(join(dir, `sim-${start}.json`), JSON.stringify(validChunk()));
    }
    const res = checkAggregate(dir, 250);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.failures.some((f) => f.includes("sim-751.json"))).toBe(true);
  });

  it("rejects missing, null, string, or negative counters instead of letting NaN pass", () => {
    const dir = makeDir();
    writeAll(dir, (start, chunk) => {
      if (start === 251) {
        delete (chunk.compare as Record<string, unknown>).lagged;
        (chunk.reviews as Record<string, unknown>).moved = null;
        chunk.webhookReads = "10";
        (chunk.actions as Record<string, unknown>)[TICKET_ACTIONS[0]!] = -1;
      }
    });
    const res = checkAggregate(dir, 250);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.failures.some((f) => f.includes("sim-251.json.compare.lagged"))).toBe(true);
      expect(res.failures.some((f) => f.includes("sim-251.json.reviews.moved"))).toBe(true);
      expect(res.failures.some((f) => f.includes("sim-251.json.webhookReads"))).toBe(true);
      expect(res.failures.some((f) => f.includes(`sim-251.json.actions.${TICKET_ACTIONS[0]}`))).toBe(true);
    }
  });

  it("rejects a zero aggregate counter and exits non-zero from the CLI", () => {
    const dir = makeDir();
    writeAll(dir, (_start, chunk) => {
      (chunk.compare as Record<string, unknown>).truncated = 0;
    });
    const res = checkAggregate(dir, 250);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.failures.some((f) => f.includes("compare truncated counted 0 times"))).toBe(true);

    let failed = false;
    try {
      execFileSync(process.execPath, ["server/sim/check-aggregate.ts", dir], {
        stdio: "pipe",
        env: { ...process.env, SIM_CHUNK_SEEDS: "250" },
      });
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });
});
