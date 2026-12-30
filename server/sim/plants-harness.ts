import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runSeed } from "./world.ts";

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
export const PLANTS: readonly Plant[] = [
  ["a report accepted without checking the token (step, and the Lease fence behind it)", "core/step.ts",
    [['j.state === "leased" && j.token === e.payload.token && ', 'j.state === "leased" && '], ["fenced: true", "fenced: false"]], /ReportTokenChecked/, 50, 17],
  ["the slot granted while it is held", "core/step.ts",
    [["Q.nextHolder(queue, holder === null ? null : String(holder.id))", "Q.nextHolder(queue, null)"]], /NoInvariantHalt|SlotShape/, 20, 3],
  ["a merge called while halted (both of the executor's halt guards)", "server/effects.ts",
    [["OR (SELECT halted FROM factory WHERE id = 1) = 0", "OR 1"], ["if (halted(x)) throw new Deferred(x.clock.now());", ""]], /NoHaltBreach/, 200, 9],
  ["a review counted for a head that moved", "core/ticket.ts",
    [['if (!s.fresh.includes(r)) return { ...s, ...EndJob("ci") };', ""]], /ReviewMatchesHead|ReviewedMerge/, 900, 450],
  ["a failed effect retried without a limit", "server/effects.ts",
    [["if (answers || attempts <= delays.length) {", "if (true) {"]], /EffectRetryBound/, 470, 22],
  ["a merge call not pinned to the head", "server/effects.ts",
    [["const a = await gh.mergePr(p, stopIfHalted);", "const a = await gh.mergePr({ ...p, sha: o.head_sha }, stopIfHalted);"]], /MainGreen|ReviewedMerge/, 30, 3],
  // Without the gate an owner-lane ticket reaches the merge call without the owner (FrontTested's owner clause, at the
  // call) or with an approval #180 binds to its diff, which the merge record cannot fault: OwnerMerge, one step sooner.
  ["the owner gate removed", "core/ticket.ts",
    [["const OwnerDone = (s: TicketState): boolean => !s.ownerLane || s.ownerOk;", "const OwnerDone = (_s: TicketState): boolean => true;"]], /OwnerMerge|FrontTested: .*owner=true\/false/, 700, 17],
  // One for each check #111 added, that only it catches.
  ["CI state kept across a branch update (only GitHub's record sees CI never passed)", "core/ticket.ts",
    [["upToDate: true, ...NewHead(), pinned: false,", "upToDate: true, pinned: false,"]], /^MainGreen: PR #/, 20, 3],
  ["a review kept across another person's push (only GitHub's record sees the diff unreviewed)", "core/ticket.ts",
    [["ownerOk: false, yes: [], pinned: false, jobFresh: false", "ownerOk: false, pinned: false, jobFresh: false"]], /^ReviewedMerge: PR #/, 20, 1],
  ["a reading applied to another ticket's PR", "core/step.ts",
    [['x.pr === "open" && x.pr_number === pr);', 'x.pr === "open");']], /^(AtRest|OwnerMerge)/, 110, 37],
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
    [['return s.work < s.maxWork ? { work: s.work + 1, ...StartBuild() }', 'return s.work < s.maxWork ? { work: s.work, ...StartBuild() }']], /^BudgetCharged/, 25, 1],
  ["a CI environment retry not charged", "core/ticket.ts",
    [['{ ...s, envs: s.envs + 1, ci: "pending" }', '{ ...s, ci: "pending" }']], /^BudgetCharged: event \d+ CiEnv/, 25, 15],
  ["a merge call or branch update that never gives up", "server/effects.ts",
    [["ev = await call(x, e, answers && attempts > delays.length + 1);", "ev = await call(x, e, false);"],
      ["if (answers && attempts === delays.length + 1 && !(err instanceof Deferred)) ev", "if (false) ev"]], /^AnswerBound/, 25, 1],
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
    /^QueueOrder/, 50, 2],
  ["a stale heartbeat accepted by the server", "server/do.ts",
    [['if (j === undefined || j.state !== "leased" || j.token !== token || j.runner_id !== runner || now >= deadline(j)) return false;',
      'if (j === undefined || j.runner_id !== runner) return false;']],
    /^NoStaleAccept: .*stale heartbeat/, 40, 5],
  ["a halt between MergePr's reading and its merge call (only the post-read halt guard removed)", "server/effects.ts",
    [["if (halted(x)) throw new Deferred(x.clock.now());", "/* planted */"]],
    /^NoHaltBreach/, 60, 1],
  ["a halt during MergePr's adapter reading (only the merge adapter's beforeWrite guard removed)", "server/effects.ts",
    [["const a = await gh.mergePr(p, stopIfHalted);", "const a = await gh.mergePr(p);"]],
    /^NoHaltBreach: mergePr/, 60, 1],
  ["a halt between UpdateBranch's reading and its write (only the update's guard removed)", "server/effects.ts",
    [["if (!halted(x)) return;", "return;"]], /^NoHaltBreach: updateBranch/, 60, 1],
  ["edit-and-re-approve keeping a review from an older approval", "core/ticket.ts",
    [["work: 0, envs: 0, yes: [],", "work: 0, envs: 0, yes: s.yes,"]],
    /ReviewedMerge/, 120, 3],
  // #209: a webhook's ask to read a PR, held in memory by the observer, never taken.
  ["a webhook's ask never read", "server/observer.ts",
    [["    for (const id of ids) if (!this.asked.has(id)) this.asked.set(id, now);", "    void ids, now;"]], /^WebhookRead/, 100, 29],
  // #195: an empty compare's fingerprint taken as the PR's diff, so two lagging readings of different heads match.
  ["an empty compare accepted as a diff (the adapter's settling bypassed)", "server/github/fingerprint.ts",
    [['    if (!c.open || c.files > 0 || c.head_sha === c.main_sha) return "diff";', '    return "diff";']],
    /ReviewedMerge|OwnerMerge/, 50, 1],
  // #180: the binding removed, the stamp before it restored: any approving review GitHub reports on the head counts
  // for the head's diff. The adversary moves an approval onto a head whose diff changed; only the record of what the
  // owner approved sees it.
  ["an owner's approval not bound to the diff it was accepted for", "core/observe.ts",
    [["return r?.state === \"approved\" && a !== null && o.diff_fp !== null && r.id === a.id && o.diff_fp === a.fp;", "return r?.state === \"approved\" && o.diff_fp !== null;"],
      ["const fresh = r.on_head && seen !== null && seen.fp === o.diff_fp && !ids.some((i) => seen.ids.includes(i));", "const fresh = true;"]],
    /^OwnerMerge: owner-lane PR/, 420, 117,
    ["server/sim/github.ts", [["owner_review: pr.owner_lane && pr.owner_review !== null ?", "owner_review: pr.owner_lane && pr.owner_review?.sha === pr.head_sha ?"]]]],
  // #180: the rule before the first-sighting record restored: a review GitHub reports on the head is taken for its diff.
  // The adversary keeps an approval across a person's push and moves it onto the new head, which the factory never saw
  // on the earlier head; only the record of what the owner approved sees it.
  ["the old rule: a review on the head taken without the first-sighting record", "core/observe.ts",
    [["const fresh = r.on_head && seen !== null && seen.fp === o.diff_fp && !ids.some((i) => seen.ids.includes(i));", "const fresh = r.on_head;"]],
    /^OwnerMerge: owner-lane PR/, 1400, 757],
  // #201: a cut compare file list taken as complete, so an owner path past the cut clears the lane.
  ["a truncated compare clearing the owner lane", "server/github/fingerprint.ts",
    [["return !Array.isArray(c.files) || c.truncated === true || c.files.length", "return !Array.isArray(c.files) || c.files.length"]],
    /^OwnerMerge/, 2000, 211],
  // #201: a branch update GitHub made, read after a compare lag past the window, answered as an error.
  ["a successful update answered as an error after a long lag", "server/github/calls.ts",
    [["  return head.githubCreated && head.parents.length === 2", "  return _reading.diff_fp !== null && head.githubCreated && head.parents.length === 2"]],
    /^UpdateKept/, 550, 87],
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
  // #229: a runner's token-leak pause never lifting after the fault is acknowledged.
  ["a token-leak runner pause that never lifts after ack", "core/step.ts",
    [["f.class === \"token-leak\" && f.acked_seq === null && f.resolved_seq === null && f.detail.runner === runner",
      "f.class === \"token-leak\" && f.detail.runner === runner"]],
    /^PauseLifted/, 120, 17,
    ["server/faults.ts", [['    raise: () => [],\n    ended: "ack",', '    raise: () => [],\n    ended: () => false,']]]],
  // #259: the tripwire's pause removed, in a sim where every build fails on the environment (SimOptions.brokenBuilds).
  ["a builds-failing runner pause removed", "core/step.ts",
    [['(f) => f.class === "builds-failing" && f.acked_seq === null', '(f) => f.class === ("none" as string) && f.acked_seq === null']],
    /^PausedLease/, 35, 15,
    ["server/sim/world.ts", [["const brokenBuilds = opts.brokenBuilds ?? false;", "const brokenBuilds = opts.brokenBuilds ?? true;"]]]],
  // #303: main not brought in after a CI error, in a sim where every PR opens conflicting and gets no CI run
  // (SimOptions.conflictAtOpen): the ticket waits out its environment budget and parks.
  ["a CI error on a behind head rerun instead of updated", "core/ticket.ts",
    [["return !s.upToDate || s.halted ? null : {", "return s.halted ? null : {"], [' || (s.ci === "error" && s.envs < s.maxEnv)', ""]],
    /^ConflictAnswered: .*parked \(budget-env\)/, 5, 1,
    ["server/sim/world.ts", [["const conflictAtOpen = opts.conflictAtOpen ?? false;", "const conflictAtOpen = opts.conflictAtOpen ?? true;"]]]],
  ["an update after a CI error not charged when its diff changed", "core/step.ts",
    [['lagging || (may && e.payload.outcome === "updated" && t.ci === "error")', "lagging"]], /^ErrorCharged: .*OtherPush/, 175, 9],
  // #406: the doctor's door, in the seeds with a doctor. Each also removes the store's own guard behind the rule.
  ["a fix approved on an outside checker's pass", "core/door.ts",
    [["return at(s.passes, c).filter((who) => k.req.includes(who) && !s.off.includes(who)).length >= k.passes;", "return at(s.passes, c).length >= k.passes;"]],
    /^DoorPasses/, 120, 2,
    ["server/store.ts", [[' && x.after.runners[r]?.enabled && x.after.runners[r].can.includes("review")', ""]]]],
  ["a fix started while halted", "core/step.ts",
    [["v.factory.halted || v.factory.main_red ||", "v.factory.main_red ||"], ["T.Born(max_work, max_env, c.factory.halted)", "T.Born(max_work, max_env, false)"]],
    /^HaltGates: .* started work by the machine/, 200, 38,
    ["server/store.ts", [[' || door !== "open" || halted;', ' || door !== "open";']]]],
  ["a second fix while one is unfinished", "core/door.ts",
    [["if (k.tickets.some((c) => at(s.parent, c) === p && UNFINISHED.has(at(s.phase, c)))) return \"unfinished-fix\";", "void UNFINISHED;"]],
    /^OneLiveFix/, 110, 18,
    ["server/schema.sql", [["CREATE UNIQUE INDEX live_fix", "CREATE INDEX live_fix"]]]],
  // A build on the lease's main, which can be older than the main the runner fetched (FreshBase).
  ["a build on the lease's main and not the one its runner fetched", "server/sim/runner.ts",
    [["const base = this.fetched.get(`${grant.job}:${grant.token}`)!;", "const base = grant.main_sha;"]], /^FreshBase/, 20, 1],
  // T324: the seats required, which the record's own rule decides as the merge does; only SeatsMerge, by the log and the jobs, sees it.
  ["a merge on one approval of two required", "core/ticket.ts",
    [["const revOk = (s: TicketState): boolean => without(s.need, s.yes).length === 0;", "const revOk = (s: TicketState): boolean => s.yes.length > 0;"],
      ["...(without(s.need, yes).length === 0 ? EndJob(\"queued\")", "...(yes.length > 0 ? EndJob(\"queued\")"]],
    /^SeatsMerge/, 100, 24],
  // T405 (spec/Halt.tla): a halt because main is red ends by itself once main reads green, and no other halt does.
  ["the owner's halt during it left the factory's", "core/step.ts",
    [["if (H.Press(H.haltOf(c.factory)) !== null) c.factory", "if (false) c.factory"]], /^OnlyOwner/, 80, 11],
  ["never ended by the factory", "server/resume.ts",
    [["export function mainRead(x: Ctx): void {\n", "export function mainRead(x: Ctx): void {\n  return;\n"]], /^GreenEnds/, 25, 2],
];

const MAX_PROCS = Math.max(1, availableParallelism());
let activeProcs = 0;
const waiters: (() => void)[] = [];
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (activeProcs >= MAX_PROCS) await new Promise<void>((r) => waiters.push(r));
  activeProcs++;
  try {
    return await fn();
  } finally {
    activeProcs--;
    waiters.shift()?.();
  }
}

function sim(dir: string, ...args: string[]): Promise<string> {
  return withSlot(() => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ["server/sim/cli.ts", ...args], { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
    const chunks: Buffer[] = [];
    child.stderr!.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", reject);
    child.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
  }));
}

const FAILURE = /sim seed=(\d+) step=(-?\d+) violated (\w+): ([^\n]*)/;
const caughtBy = (stderr: string, caught: RegExp) => {
  const m = FAILURE.exec(stderr);
  return m !== null && caught.test(`${m[3]}: ${m[4]}`) ? m : null;
};

// A copy of core/ and server/ with each file's edits applied, cleaned up on exit.
async function withPlanted<T>(changes: readonly (readonly [file: string, edits: Edits])[], fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "sim-plant-"));
  try {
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
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}


export const PLANTS_GROUPS = 5;

export function registerPlantsGroup(group: 0 | 1 | 2 | 3 | 4): void {
  describe.concurrent("planted bugs", () => {
    for (let i = 0; i < PLANTS.length; i++) {
      if (i % PLANTS_GROUPS !== group) continue;
      const [name, file, edits, caught, budget, first, also] = PLANTS[i]!;
      it(`catches ${name} within ${budget} seeds, and the seed reproduces it`, async () => {
        await withPlanted(also === undefined ? [[file, edits]] : [[file, edits], also], async (dir) => {
          // Its known first catch, else seeds 1 to the budget; then that seed again, alone.
          let found = await sim(dir, "--seed", String(first));
          let m = caughtBy(found, caught);
          if (m === null) {
            found = await sim(dir, "--seeds", String(budget));
            m = caughtBy(found, caught);
          }
          expect(m, found).not.toBeNull();
          expect(await sim(dir, "--seed", m![1]!)).toContain(m![0]);
        });
      }, 300_000);
    }
  });
}

export { FAILURE, sim, withPlanted };
