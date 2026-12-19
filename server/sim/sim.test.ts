import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TICKET_ACTIONS } from "./check.ts";
import { parseArgs } from "./cli.ts";
import { Rng } from "./rng.ts";
import { SimGitHub } from "./github.ts";
import { runSeed, runSeeds } from "./world.ts";

type SimSummary = Awaited<ReturnType<typeof runSeeds>>;

const ROOT = new URL("../../", import.meta.url).pathname;

function runChunk(start: number, count: number, timeoutMs: number): Promise<SimSummary> {
  return new Promise((resolve, reject) => {
    const end = start + count - 1;
    const child = spawn(process.execPath, ["server/sim/cli.ts", "--seeds", String(count), "--start", String(start), "--json"], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      reject(new Error(`sim chunk seeds ${start}-${end} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return;
      const stderr = Buffer.concat(err).toString("utf8").trim();
      if (code !== 0) {
        reject(new Error(`sim chunk seeds ${start}-${end} failed (code=${code}, signal=${signal}): ${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(out).toString("utf8")) as SimSummary);
      } catch (e) {
        reject(new Error(`sim chunk seeds ${start}-${end} returned invalid JSON: ${String(e)}`));
      }
    });
  });
}

describe("simulation harness", () => {
  it("rejects invalid CLI arguments including --steps and --start", () => {
    expect(() => parseArgs(["--steps", "typo"])).toThrow(/--steps/);
    expect(() => parseArgs(["--steps", "0"])).toThrow(/--steps/);
    expect(() => parseArgs(["--steps", "-5"])).toThrow(/--steps/);
    expect(() => parseArgs(["--seeds", "typo"])).toThrow(/--seeds/);
    expect(() => parseArgs(["--start", "typo"])).toThrow(/--start/);
    expect(() => parseArgs(["--start", "-1"])).toThrow(/--start/);
    expect(() => parseArgs(["--seed", "-1"])).toThrow(/--seed/);
    expect(parseArgs(["--seeds", "10", "--steps", "50"])).toEqual({ seeds: 10, start: 1, seed: null, steps: 50, json: false });
    expect(parseArgs(["--seeds", "250", "--start", "251", "--json"])).toEqual({ seeds: 250, start: 251, seed: null, steps: undefined, json: true });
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

  // Seeds 1..1,000 in four 250-seed chunks run side by side as child processes (#218).
  // Each chunk has its own 360 s limit so a slow range is still named even when sharing cores with
  // plants.test.ts on CI; the test job's limit is 20 minutes.
  const CHUNK = 250;
  const CHUNK_TIMEOUT_MS = 360_000;
  const fired = new Map<string, number>();
  const compare = { lagged: 0, refused: 0, emptyDiffs: 0, vouched: 0, unverified: 0, truncated: 0, updateKeptUnverified: 0 };
  const reviews = { moved: 0, dismissed: 0, left: 0 };
  let seeds = 0;
  let webhookReads = 0;

  it("passes seeds 1-1000 across four parallel 250-seed chunks", async () => {
    const starts = [1, 251, 501, 751];
    const summaries = await Promise.all(starts.map((start) => runChunk(start, CHUNK, CHUNK_TIMEOUT_MS)));
    for (const summary of summaries) {
      expect(summary.seeds).toBe(CHUNK);
      for (const [a, n] of Object.entries(summary.actions)) fired.set(a, (fired.get(a) ?? 0) + n);
      for (const k of Object.keys(compare) as (keyof typeof compare)[]) compare[k] += summary.compare[k];
      webhookReads += summary.webhookReads;
      for (const k of Object.keys(reviews) as (keyof typeof reviews)[]) reviews[k] += summary.reviews[k];
      seeds += summary.seeds;
    }
    expect(seeds).toBe(1000);
  }, 420_000);

  it(`fires all ${TICKET_ACTIONS.length} Ticket actions across the 1,000 seeds`, () => {
    expect(seeds).toBe(1000);
    for (const a of TICKET_ACTIONS) {
      expect(fired.get(a) ?? 0, `Ticket action ${a} fired 0 times`).toBeGreaterThan(0);
    }
  });

  // #195: the fake's compare lags with no files, the adapter refuses those readings, vouches for a real
  // empty diff by its tree, and reports one it cannot vouch for past the window as unverified. A move
  // that never fires tests nothing.
  it("lags compares, refuses, vouches for and leaves unverified their readings across the 1,000 seeds", () => {
    expect(seeds).toBe(1000);
    for (const [k, n] of Object.entries(compare)) expect(n, `compare ${k} counted 0 times`).toBeGreaterThan(0);
  });

  // #209: a signed delivery asks for a PR's reading, and the next alarm takes it.
  it("reads PRs a webhook asked for across the 1,000 seeds", () => {
    expect(seeds).toBe(1000);
    expect(webhookReads).toBeGreaterThan(0);
  });

  // #207: across GitHub's merge of main the owner's approval moves to the new head (clean-kept), is
  // dismissed (clean-dismissed; GitHub has done both), or is left on the old one when the diff moved.
  it("moves, leaves and dismisses the owner's approval across branch updates in the 1,000 seeds", () => {
    expect(seeds).toBe(1000);
    for (const [k, n] of Object.entries(reviews)) expect(n, `the approval ${k} 0 times`).toBeGreaterThan(0);
  });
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
