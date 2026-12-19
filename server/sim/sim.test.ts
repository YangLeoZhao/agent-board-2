import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../core/test/temp.ts";
import { TICKET_ACTIONS } from "./check.ts";
import { parseArgs } from "./cli.ts";
import { Rng } from "./rng.ts";
import { SimGitHub } from "./github.ts";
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

  // Seeds 1..1,000 in four chunks, each under its own timeout: one test for all 1,000 ran
  // 235-285 s of a 300 s limit on CI's runners and timed out on a busy one (#191). A chunk takes
  // about 70 s there; 150 s keeps the four within the test job's 10 minutes and names the slow range.
  const CHUNK = 250;
  const fired = new Map<string, number>();
  const compare = { lagged: 0, refused: 0, emptyDiffs: 0, vouched: 0, unverified: 0 };
  const reviews = { moved: 0, dismissed: 0, left: 0, movedNear: 0, keptPush: 0 };
  let seeds = 0;
  for (let start = 1; start <= 1000; start += CHUNK) {
    it(`passes seeds ${start}-${start + CHUNK - 1}`, async () => {
      const summary = await runSeeds(CHUNK, { startSeed: start });
      expect(summary.seeds).toBe(CHUNK);
      for (const [a, n] of Object.entries(summary.actions)) fired.set(a, (fired.get(a) ?? 0) + n);
      for (const k of Object.keys(compare) as (keyof typeof compare)[]) compare[k] += summary.compare[k];
      for (const k of Object.keys(reviews) as (keyof typeof reviews)[]) reviews[k] += summary.reviews[k];
      seeds += CHUNK;
    }, 150_000);
  }

  it("fires all 37 Ticket actions across the 1,000 seeds", () => {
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

  // #207: across GitHub's merge of main the owner's approval moves to the new head (clean-kept), is
  // dismissed (clean-dismissed; GitHub has done both), or is left on the old one or moved onto the new
  // one when the diff moved; #180: a person's push keeps it, as a repository that never dismisses does.
  it("moves, leaves and dismisses the owner's approval across branch updates and pushes in the 1,000 seeds", () => {
    expect(seeds).toBe(1000);
    for (const [k, n] of Object.entries(reviews)) expect(n, `the approval ${k} 0 times`).toBeGreaterThan(0);
  });
});

// Planted bugs (issue 09, and #111): each is applied to a copy of core/ and server/, never to the tree
// under test, and must be caught by its own invariant. Seeds run from 1 until the first failure, up to a
// budget of about 7 / (the share of 1,000 seeds that catch it). The seeds are fixed, so an unchanged tree
// never flakes; a change that reshuffles the random sequence misses one of these with odds near 1 in 1,000
// per plant. Then that seed alone must fail at the same step, the same way. `caught` is matched against
// "<invariant>: <detail>": the record's MainGreen and ReviewedMerge name a PR, merge_rec's a ticket.
const ROOT = new URL("../../", import.meta.url).pathname;
// `first` is the seed that caught it when its budget was set: it is tried before the budget is scanned.
type Edits = readonly (readonly [from: string, to: string])[];
type Plant = readonly [name: string, file: string, edits: Edits, caught: RegExp, budget: number, first: number, also?: readonly [file: string, edits: Edits]];
const PLANTS: readonly Plant[] = [
  ["a report accepted without checking the token (step, and the Lease fence behind it)", "core/step.ts",
    [['j.state === "leased" && j.token === e.payload.token && ', 'j.state === "leased" && '], ["fenced: true", "fenced: false"]], /ReportTokenChecked/, 50, 17],
  ["the slot granted while it is held", "core/step.ts",
    [["Q.nextHolder(queue, holder === null ? null : String(holder.id))", "Q.nextHolder(queue, null)"]], /NoInvariantHalt|SlotShape/, 20, 3],
  ["a merge called while halted (both of the executor's halt guards)", "server/effects.ts",
    [["OR (SELECT halted FROM factory WHERE id = 1) = 0", "OR 1"], ["if (halted(x)) throw new Deferred(x.clock.now());", ""]], /NoHaltBreach/, 200, 9],
  ["a review counted for a head that moved", "core/ticket.ts",
    [['(s.jobFresh ? { ...EndJob("queued")', '(true ? { ...EndJob("queued")']], /ReviewMatchesHead|ReviewedMerge/, 200, 78],
  ["a failed effect retried without a limit", "server/effects.ts",
    [["if (answers || attempts <= delays.length) {", "if (true) {"]], /EffectRetryBound/, 470, 22],
  ["a merge call not pinned to the head", "server/effects.ts",
    [["const a = await gh.mergePr(p);", "const a = await gh.mergePr({ ...p, sha: o.head_sha });"]], /MainGreen|ReviewedMerge/, 30, 2],
  // Without the gate an owner-lane ticket reaches the merge call without the owner (FrontTested's owner clause, at the
  // call) or with an approval #180 binds to its diff, which the merge record cannot fault: OwnerMerge, one step sooner.
  ["the owner gate removed", "core/ticket.ts",
    [["const OwnerDone = (s: TicketState): boolean => !s.ownerLane || s.ownerOk;", "const OwnerDone = (_s: TicketState): boolean => true;"]], /OwnerMerge|FrontTested: .*owner=true\/false/, 700, 40],
  // One for each check #111 added, that only it catches.
  ["CI state kept across a branch update (only GitHub's record sees CI never passed)", "core/ticket.ts",
    [["upToDate: true, ...NewHead(), pinned: false,", "upToDate: true, pinned: false,"]], /^MainGreen: PR #/, 20, 3],
  ["a review kept across another person's push (only GitHub's record sees the diff unreviewed)", "core/ticket.ts",
    [["ownerOk: false, revOk: false, pinned: false, jobFresh: false", "ownerOk: false, pinned: false, jobFresh: false"]], /^ReviewedMerge: PR #/, 20, 1],
  ["a reading applied to another ticket's PR", "core/step.ts",
    [['x.pr === "open" && x.pr_number === pr);', 'x.pr === "open");']], /^AtRest/, 20, 3],
  ["status posts never started (the drain's bound)", "server/do.ts",
    [['return e.kind !== "Notify" || this.alerting.get(e.payload.fault) !== Infinity;',
      'return e.kind !== "PostStatus" && (e.kind !== "Notify" || this.alerting.get(e.payload.fault) !== Infinity);']], /^AtRest: not settled/, 5, 1],
  ["an exception applying a refused merge's answer (the server's own catch)", "server/effects.ts",
    [['  const actor = ev.kind === "EffectFailed" ? "server" : "github";',
      '  if (ev.kind === "MergeAnswered" && ev.payload.outcome === "refused") throw new TypeError("planted");\n  const actor = ev.kind === "EffectFailed" ? "server" : "github";']],
    /^EffectErrors/, 20, 1],
  ["lease tokens that repeat (a dead lease's report accepted, seen by the runner)", "core/lease.ts",
    [["next: s.next + 1", "next: s.next"]], /^NoStaleAccept/, 60, 5],
  ["the report handler throwing a TypeError (a server error is not an injected failure)", "server/runner-api.ts",
    [['const main = job?.kind === "review"', 'if (job?.kind === "review" && req.token % 3 === 0) throw new TypeError("planted"); const main = job?.kind === "review"']],
    /^ServerError: TypeError/, 20, 1],
  // #120: budgets, faults and alerts, halt.
  ["a rework not charged", "core/ticket.ts",
    [['return s.work < s.maxWork ? { work: s.work + 1, ...StartJob("build") }', 'return s.work < s.maxWork ? { work: s.work, ...StartJob("build") }']], /^BudgetCharged/, 25, 1],
  ["a CI environment retry not charged", "core/ticket.ts",
    [['{ ...s, envs: s.envs + 1, ci: "pending" }', '{ ...s, ci: "pending" }']], /^BudgetCharged: event \d+ CiEnv/, 25, 8],
  ["a merge call or branch update that never gives up", "server/effects.ts",
    [["ev = await call(x, e, answers && attempts > delays.length + 1);", "ev = await call(x, e, false);"],
      ["if (answers && attempts === delays.length + 1 && !(err instanceof Deferred)) ev", "if (false) ev"]], /^AnswerBound/, 25, 6],
  ["no fault ever raised", "server/faults.ts",
    [['      out.push({ kind: "FaultRaised", payload: { class: cls, subject: k.subject, detail: k.detail } });\n', ""]], /^Faulted/, 110, 6],
  ["every alert dropped, and counted as sent", "server/effects.ts",
    [["const { issue_number } = await x.alerts.notify(f);", "const issue_number = null;"]], /^AlertSent/, 5, 1],
  ["a fault never alerted (the raise's alert and its repeats)", "server/effects.ts",
    [["      await notify(x, e.payload.fault);\n      return null;", "      return null;"]], /^Alerted/, 15, 1,
    ["server/do.ts", [["() => this.repeatAlerts(now),", "() => undefined,"]]]],
  ["the slot granted while halted", "core/step.ts",
    [["    if (c.factory.halted) return;\n    const all", "    const all"]], /^HaltGates: .* granted the slot/, 125, 17,
    ["core/ticket.ts", [["OwnerDone(s) && !s.halted)) return null;", "OwnerDone(s))) return null;"]]]],
  ["a lease granted while halted", "core/step.ts",
    [["need(r!.enabled && !r!.limited && !c.factory.halted);", "need(r!.enabled && !r!.limited);"]], /^HaltGates: .* granted a lease/, 10, 2],
  // #120 remaining: rebuild at each restart, queue order, stale heartbeats, halt between read & call, edit-and-re-approve, one answer per effect.
  ["a heartbeat writing a logged column (caught at restart rebuild)", "server/do.ts",
    [['this.x.db.exec("UPDATE jobs SET expires_at = ? WHERE id = ?", [now + this.x.env.config.timers.lease_ttl_s * 1000, job]);',
      'this.x.db.exec("UPDATE jobs SET expires_at = ?, leased_at = COALESCE(leased_at, 0) + 1 WHERE id = ?", [now + this.x.env.config.timers.lease_ttl_s * 1000, job]);']],
    /^RebuildIdentical: table jobs differs/, 40, 7],
  ["a LIFO merge queue (nextHolder picks newest instead of oldest)", "core/queue.ts",
    [["return holder === null ? (queue[0] ?? null) : null;", "return holder === null ? (queue[queue.length - 1] ?? null) : null;"]],
    /^QueueOrder/, 50, 7],
  ["a stale heartbeat accepted by the server", "server/do.ts",
    [['if (j === undefined || j.state !== "leased" || j.token !== token || j.runner_id !== runner || now >= deadline(j)) return false;',
      'if (j === undefined || j.runner_id !== runner) return false;']],
    /^NoStaleAccept: .*stale heartbeat/, 40, 5],
  ["a halt between MergePr's reading and its merge call (only the post-read halt guard removed)", "server/effects.ts",
    [["if (halted(x)) throw new Deferred(x.clock.now());", "/* planted */"]],
    /^NoHaltBreach/, 60, 1],
  ["edit-and-re-approve keeping a review from an older approval", "core/ticket.ts",
    [["work: 0, envs: 0, revOk: false,", "work: 0, envs: 0, revOk: s.revOk,"]],
    /ReviewedMerge/, 120, 3],
  // #195: an empty compare's fingerprint taken as the PR's diff, so two lagging readings of different heads match.
  ["an empty compare accepted as a diff (the adapter's settling bypassed)", "server/github/fingerprint.ts",
    [['    if (!c.open || c.files > 0 || c.head_sha === c.main_sha) return "diff";', '    return "diff";']],
    /ReviewedMerge|OwnerMerge/, 50, 1],
  // #180: the binding removed, the stamp before it restored: any approving review GitHub reports on the head counts
  // for the head's diff. The adversary moves an approval onto a head whose diff changed; only the record of what the
  // owner approved sees it.
  ["an owner's approval not bound to the diff it was accepted for", "core/observe.ts",
    [["return r?.state === \"approved\" && a !== null && o.diff_fp !== null && r.id === a.id && o.diff_fp === a.fp;", "return r?.state === \"approved\" && o.diff_fp !== null;"],
      ["const fresh = r.on_head && seen !== null && seen.fp === o.diff_fp && !r.id.split(\",\").some((i) => seen.ids.includes(i));", "const fresh = true;"]],
    /^OwnerMerge: owner-lane PR/, 250, 3,
    ["server/sim/github.ts", [["owner_review: pr.owner_lane && pr.owner_review !== null ?", "owner_review: pr.owner_lane && pr.owner_review?.sha === pr.head_sha ?"]]]],
  // #180: the rule before the first-sighting record restored: a review GitHub reports on the head is taken for its diff.
  // The adversary keeps an approval across a person's push and moves it onto the new head, which the factory never saw
  // on the earlier head; only the record of what the owner approved sees it.
  ["the old rule: a review on the head taken without the first-sighting record", "core/observe.ts",
    [["const fresh = r.on_head && seen !== null && seen.fp === o.diff_fp && !r.id.split(\",\").some((i) => seen.ids.includes(i));", "const fresh = r.on_head;"]],
    /^OwnerMerge: owner-lane PR/, 250, 3],
  // #201: a cut compare file list taken as complete, so an owner path past the cut clears the lane.
  ["a truncated compare clearing the owner lane", "server/github/fingerprint.ts",
    [["return !Array.isArray(c.files) || c.truncated === true || c.files.length", "return !Array.isArray(c.files) || c.files.length"]],
    /^OwnerMerge/, 2000, 296],
  // #201: a branch update GitHub made, read after a compare lag past the window, answered as an error.
  ["a successful update answered as an error after a long lag", "server/github/calls.ts",
    [["  return head.githubCreated && head.parents.length === 2", "  return _reading.diff_fp !== null && head.githubCreated && head.parents.length === 2"]],
    /^UpdateKept/, 550, 17],
  ["an effect answer applied without its dedup key", "server/effects.ts",
    [["dedup: dedupOf(e.id)", "dedup: null"]],
    /^EffectAnswerDedup/, 10, 1],
  // #192: the export and its restore.
  ["an export leaving out a column (an effect that ran restored as pending)", "server/export.ts",
    [["const body = rows.map((r) => `${JSON.stringify(r)}\\n`).join(\"\");", "const body = rows.map((r) => `${JSON.stringify(table === \"effects\" ? { ...r, state: undefined } : r)}\\n`).join(\"\");"]],
    /^SnapshotRestore: the restore (differs|refused: a row of effects has the columns)/, 5, 1],
  ["an export chunk stored by its place, so written over in place (the export's read-back refuses it)", "server/export.ts",
    [["const chunkKey = (c: { readonly sha256: string }): string => `${CHUNKS}${c.sha256}.ndjson`;",
      "const chunkKey = (c: { readonly sha256: string }): string => `${CHUNKS}${(c as ChunkRef).table}-${(c as ChunkRef).first}.ndjson`;"]],
    /^Snapshot(Restore|Export)/, 5, 1],
];

function sim(dir: string, ...args: string[]): string {
  return spawnSync(process.execPath, ["server/sim/cli.ts", ...args], { cwd: dir, encoding: "utf8" }).stderr;
}

const FAILURE = /sim seed=(\d+) step=(-?\d+) violated (\w+): ([^\n]*)/;
const caughtBy = (stderr: string, caught: RegExp) => {
  const m = FAILURE.exec(stderr);
  return m !== null && caught.test(`${m[3]}: ${m[4]}`) ? m : null;
};

// A copy of core/ and server/ with each file's edits applied.
function planted(changes: readonly (readonly [file: string, edits: Edits])[]): string {
  const dir = tempDir("sim-plant-");
  for (const f of ["core", "server", "package.json", "factory.config.json"]) cpSync(join(ROOT, f), join(dir, f), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
  for (const [file, edits] of changes) {
    let text = readFileSync(join(dir, file), "utf8");
    for (const [from, to] of edits) {
      expect(text.split(from).length - 1, `${file} no longer holds exactly one: ${from}`).toBe(1);
      text = text.replace(from, to);
    }
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

describe("planted bugs", () => {
  for (const [name, file, edits, caught, budget, first, also] of PLANTS) {
    it(`catches ${name} within ${budget} seeds, and the seed reproduces it`, () => {
      const dir = planted(also === undefined ? [[file, edits]] : [[file, edits], also]);
      // Its known first catch, else seeds 1 to the budget; then that seed again, alone.
      let found = sim(dir, "--seed", String(first));
      let m = caughtBy(found, caught);
      if (m === null) {
        found = sim(dir, "--seeds", String(budget));
        m = caughtBy(found, caught);
      }
      expect(m, found).not.toBeNull();
      expect(sim(dir, "--seed", m![1]!)).toContain(m![0]);
    }, 300_000);
  }

  // Only the run's action counts see an action that stops firing: here the owner's Stop, always refused.
  // Over the seeds that fire Stop on this tree, the planted copy runs clean and reports it missing.
  it("catches an action that never fires (the owner's Stop refused) by its zero count alone", async () => {
    let n = 1;
    while ((await runSeed(n)).actions.Stop === 0 && n < 50) n++;
    expect(n, "Stop fires in none of the first 50 seeds").toBeLessThan(50);
    const dir = planted([["core/step.ts", [['need(c.ticketAction(c.ticket(e.payload.ticket).id, "Stop"));', "need(false);"]]]]);
    const out = sim(dir, "--seeds", String(n));
    expect(out).not.toMatch(FAILURE);
    expect(out).toMatch(/missing Ticket actions \(\d+\): (.*, )?Stop(,|$)/m);
  }, 300_000);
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
