// A fake GitHub behind GitHubPort for the simulation harness (issue #17). It models main, PRs,
// heads, CI runs and owner reviews, and keeps its own record of every merge. Two sets of rules:
// "github", design §10.1's (pin, strict up to date, required checks, code-owner review: the
// GitHubPort contract's mode), and "spec", what spec/Ticket.tla's MergeAllowed models (pin and
// strict only), so that the record judges CI, owners and reviews (server/sim/world.ts).
import { createHash } from "node:crypto";
import type { Clock, GitHubPort } from "../../core/ports.ts";
import type {
  ChangedFile, EffectPayloads, EventPayloads, GitHubGrant, Hash, JobKind,
  Observation, ObservedCiState, RunnerId, Sha, TicketId, Ts,
} from "../../core/types.ts";
import { updateMade } from "../github/calls.ts";
import { EMPTY_DIFF_FP, EMPTY_SETTLE_MS, EmptyCompares, listUnverified } from "../github/fingerprint.ts";
import type { Rng } from "./rng.ts";

// A failure the simulation injects: GitHub failing, an outage, a lost answer, a restart. Any
// other error reaching the harness from the server is a bug, and fails the seed.
export class SimFailure extends Error {}

// Swallows an injected failure; rethrows anything else.
export function injected(err: unknown): void {
  if (err instanceof AggregateError) for (const e of err.errors) injected(e);
  else if (!(err instanceof SimFailure)) throw err;
}

// What GitHub does with an approval when a pull request's head moves, with "dismiss stale pull request
// approvals when new commits are pushed" on, as design §10.1 and D5 require, for the three fakes: this one,
// scripts/e2e/fake-github.ts and scripts/github-probes/fake-sandbox.ts. "moved": reported on the new
// head, still approved; "dismissed"; "left": kept, approved, on the old commit. Probe 06
// records each case (its observed `api_update`, `api_update_near`, `git_merge`, `content_push`): a case
// marked unconfirmed is corrected here once its answer is in.
export const REVIEW_ACROSS = {
  // GitHub's own merge of main (POST /merges), the diff unchanged: kept and moved to the new head on Dec 10,
  // in the deployed log of Dec 15, and on Dec 20 (run 50690270856), dismissed on Dec 17 (#207). Not stable:
  // each fake also dismisses it (the simulation's adversary, the rehearsal fake's `updateFate`, the probes'
  // fake's `updateDismisses`).
  apiUpdate: "moved",
  // The same, where main's edit sits next to the change and the diff's fingerprint moves: kept and moved to
  // the new head on Dec 20 (run 50690270856); the simulation's adversary also leaves it on the old head, and
  // the factory binds an approval to its diff (#180).
  apiUpdateNear: "moved",
  // A merge of main made with git and pushed: kept and moved to the new head on Dec 20 (run 50690270856).
  gitMerge: "moved",
  // A commit that changes the diff: dismissed (probe 05 and Dec 20 probe 06).
  contentPush: "dismissed",
} as const satisfies Record<string, "moved" | "dismissed" | "left">;

export const simSha = (tag: string): Sha => createHash("sha1").update(tag).digest("hex");
export const simFp = (tag: string): Hash => createHash("sha256").update(tag).digest("hex");

export interface SimPr {
  pr_number: number;
  ticket_id: TicketId;
  branch: string;
  state: "open" | "closed";
  merged: boolean;
  merge_sha: Sha | null;
  head_sha: Sha;
  base_main_sha: Sha; // the main commit this head was built/updated on
  diff_fp: Hash;
  files: string[];
  owner_lane: boolean;
  // GitHub's record of the code owner's approval: its id, the commit GitHub reports it on, and the diff the owner
  // approved (set only by the owner). A reading reports its id, as the adapter does, on any commit; GitHub counts
  // it for a merge on any commit; the merge record judges it by `fp`.
  owner_review: { state: "approved"; id: number; sha: Sha; fp: Hash } | null;
  ci: { sha: Sha; state: ObservedCiState; runs: number[] };
  conflicts?: boolean; // #303: conflicts with main, so GitHub starts no CI for it and refuses to update it
  truncated?: boolean; // #201: GitHub cuts its compare file list before the owner path
}

export interface MergedTreeRecord {
  pr_number: number;
  ticket_id: TicketId;
  head_sha: Sha;
  merge_sha: Sha;
  tested_on_main: Sha;
  met_main: Sha;
  diff_fp: Hash;
  // CI passed on this exact head at some time, whose base is tested_on_main. Not "its latest run":
  // the factory reruns CI only after a failure, so a pass is never followed by a rerun on the same head.
  ci_passed: boolean;
  owner_lane: boolean;
  owner_approved: boolean; // a code owner's review approves this diff
  by: "factory" | "other";
}

export interface HaltedWriteCall {
  method: "mergePr" | "updateBranch" | "rerunCi";
  ts: Ts;
  arg: unknown;
}

const DEFAULT_FILES: ChangedFile[] = [{ path: "src/a.ts", lines: [1, 2, 3] }];

export class SimGitHub implements GitHubPort {
  private readonly rng: Rng;
  private readonly clock: Clock;
  private readonly isHalted: () => boolean;
  // The PR the factory recorded for a ticket: a branch update reads that one, as the adapter does (calls.ts
  // requirePrNumber), not the latest PR opened on the ticket's branch (#180: seed 5171, a zombie's second PR).
  private readonly prOf: (ticket: TicketId) => number | null;
  private mainSeq = 0;
  private prSeq = 0;
  private headSeq = 0;
  private runSeq = 0;
  private tokSeq = 0;

  mainSha: Sha = simSha("main-0");
  // Every value `mainSha` has had, in order (setMain), and what it was when each token was made (mintToken):
  // the server makes a lease's token just before it grants the lease.
  readonly mainHistory: Sha[] = [this.mainSha];
  readonly mainAtToken = new Map<string, Sha>();
  mainCi: "pass" | "fail" | "pending" = "pass";
  readonly prs = new Map<number, SimPr>();
  readonly prByTicket = new Map<TicketId, number>();
  readonly diffs = new Map<string, ChangedFile[]>();
  readonly mergedTrees: MergedTreeRecord[] = [];
  readonly passedHeads = new Set<Sha>(); // heads CI passed on
  readonly ownerApproved = new Map<number, Set<Hash>>(); // the diffs the owner approved, by PR
  // Approving reviews the factory accepted, by job, with the diff each reviewed (its lease's head).
  readonly acceptedApprovals: { job: number; diff_fp: Hash }[] = [];
  readonly fpOfHead = new Map<Sha, Hash>();
  // Who built each head, by the runners' accepted builds (runner.ts); a branch update hands it on to its new head (OwnWork).
  readonly builtBy = new Map<Sha, RunnerId>();
  readonly haltedWriteCalls: HaltedWriteCall[] = [];
  readonly postedReviews = new Set<number>();

  // Chaos injection knobs: active during the random phase, turned off during drain.
  chaos = true;
  // Optional hook called after a PR is read (used to inject a halt between a read and a merge or branch update).
  onObservePr: ((pr: number) => Promise<void>) | null = null;
  // Optional hook called during mergePr's own adapter reading, before its write (#224).
  onMergeRead: ((pr: number) => Promise<void>) | null = null;
  outageUntil: Ts = 0;
  failRate = 0.08;
  loseMergeResponseRate = 0.12;
  updateConflictRate = 0.15;
  updateErrorRate = 0.10;
  // GitHub dismissing the owner's approval on a clean update instead of moving it (REVIEW_ACROSS.apiUpdate:
  // it has done both): an adversary choice while chaos lasts, not in the drain. Over seeds 1 to 1,000 the
  // approval moved 40 times, was dismissed 9, left on the old head 25, moved onto a changed diff 13 and kept
  // across a person's push 69; sim.test.ts requires each to fire.
  // Not in the drain too: that would reshuffle every plant's seeds and add no new path.
  updateDismissOwnerRate = 0.5;
  // How often each fate of an owner's approval across a branch update fired, for the run's counts; `movedNear`:
  // moved onto a head whose diff changed, the adversary's move half the time, drain included, where GitHub's
  // answer is unconfirmed (#180): harmless while the factory binds an approval to its diff.
  // `keptPush`: kept across a person's push, as a repository that never dismisses does, on either commit.
  readonly reviewCounts = { moved: 0, dismissed: 0, left: 0, movedNear: 0, keptPush: 0 };
  pushKeepsOwnerRate = 0.3;
  private reviewSeq = 0;
  mergeRefuseRaceRate = 0.50;
  mergeErrorRate = 0.25;
  // #195: on some PRs GitHub's compare answers with no files for a while after each new head, shorter than
  // the adapter's settling window; now and then a build's change is already on main (a real empty diff).
  // Both, and the near edit of a branch update, also come in the drain: each is bounded, so it still settles.
  compareLagRate = 0.4;
  emptyDiffRate = 0.04;
  // #201: an owner-lane push whose compare GitHub cuts (300 files or more) before the owner path.
  truncatedRate = 0.25;
  readonly compareLagMs = EMPTY_SETTLE_MS / 2;
  private readonly compareLag = new Map<Sha, Ts>(); // by head: until when its compare answers with no files
  private readonly lagging = new Set<number>(); // PRs whose compare lags after each new head
  private readonly empties = new EmptyCompares(); // the adapter's (server/github/observe.ts)
  // How often each fired, for the run's counts: a move that never fires tests nothing.
  readonly compareCounts = { lagged: 0, refused: 0, emptyDiffs: 0, vouched: 0, unverified: 0, truncated: 0, updateKeptUnverified: 0 };
  // UpdateKept (#201): branch updates GitHub made that the adapter's decision answered `error`.
  readonly updatesAnsweredError: string[] = [];
  // FreshBase (spec/Lease.tla): builds whose base was older than main when their lease was granted.
  readonly staleBases: string[] = [];
  // ReadsBound: when each `main...head` was first refused. Past the settling window a refusal is a reading for ever.
  private readonly refusedSince = new Map<string, Ts>();
  readonly readsUnbounded: string[] = [];
  // Heads a branch update made, with the head and main it merged: a retry finds the update done (calls.ts updateBranch).
  private readonly updatedFrom = new Map<Sha, { head: Sha; main: Sha }>();

  // #303: main moves under each ticket's first PR while it is built, and conflicts with it (SimOptions.conflictAtOpen).
  conflictAtOpen = false;

  // Optional gate for mid-effect restart injection: holds GitHub calls in flight
  // until abortInFlight() is called, so a restarted DO sees effects in state='running'.
  private pauseGate: Promise<void> | null = null;
  private rejectGate: ((err: Error) => void) | null = null;

  pauseInFlight(): void {
    if (this.pauseGate === null) {
      this.pauseGate = new Promise<void>((_resolve, reject) => { this.rejectGate = reject; });
      this.pauseGate.catch(() => {});
    }
  }

  abortInFlight(): void {
    const r = this.rejectGate;
    this.pauseGate = null;
    this.rejectGate = null;
    r?.(new SimFailure("sim github: aborted by mid-effect restart"));
  }

  private async waitGate(key: string): Promise<void> {
    if (this.pauseGate === null) return;
    try {
      await this.pauseGate;
    } catch (err) {
      this.injectedKeys.add(key);
      throw err;
    }
  }

  constructor(rng: Rng, clock: Clock, isHalted: () => boolean,
    opts: { rules?: "github" | "spec"; isMerging?: (ticket: TicketId) => boolean; prOf?: (ticket: TicketId) => number | null } = {}) {
    this.rng = rng;
    this.clock = clock;
    this.isHalted = isHalted;
    this.isMerging = opts.isMerging ?? (() => false);
    this.prOf = opts.prOf ?? (() => null);
    this.rules = opts.rules ?? "github";
    // Under "spec" the world is harsher: unmodelled merge and update errors come in the drain too,
    // once per PR, and someone pushes while a merge call is out.
    this.drainFaults = this.rules === "spec";
    this.mergingPushRate = this.rules === "spec" ? 0.3 : 0;
  }

  readonly rules: "github" | "spec";
  private readonly isMerging: (ticket: TicketId) => boolean;
  mergingPushRate: number; // once per PR, in the drain too
  // A branch update is made, and each call for it fails, also a retry that finds it made: its answer is lost (T399).
  loseUpdates = false;
  private readonly raced = new Set<number>();
  private readonly once = new Set<string>();

  private readonly drainFaults: boolean;

  // During chaos, at `rate` each time; in the drain, if drainFaults, at `rate` but once per PR, so it still settles.
  private oncePerPr(what: string, pr: number, rate: number): boolean {
    const key = `${what}:${pr}`;
    if (!this.chaos && (!this.drainFaults || this.once.has(key))) return false;
    if (!this.rng.bool(rate)) return false;
    this.once.add(key);
    return true;
  }
  sideFailUntil: Ts = 0; // a side permission is missing: status posts fail (design §12)
  private readonly writeFailUntil = new Map<number, Ts>(); // by PR: its merge calls and branch updates fail, reads answer
  writeOutageRate = 0; // the world's (world.ts)

  revokeSidePermission(durationMs: number): void {
    this.sideFailUntil = Math.max(this.sideFailUntil, this.clock.now() + durationMs);
  }

  startOutage(durationMs: number): void {
    this.outageUntil = Math.max(this.outageUntil, this.clock.now() + durationMs);
  }

  // The calls the fake failed on purpose since the last check, by `method:argument` (key()):
  // check.ts holds every failed effect attempt to one of them. And anything it did not expect.
  readonly injectedKeys = new Set<string>();
  readonly writeCalls = new Map<string, number>(); // the merge calls and branch updates made since the last check, by key
  readonly unexpected: string[] = [];

  private unexpectedCall(msg: string): never {
    this.unexpected.push(msg);
    throw new Error(msg);
  }

  private maybeFail(key: string): void {
    if (this.chaos && (this.clock.now() < this.outageUntil || this.rng.bool(this.failRate))) {
      this.injectedKeys.add(key);
      throw new SimFailure(`sim github: ${key} failed`);
    }
  }

  // Now and then a write starts two minutes in which the PR's merge calls and branch updates fail and
  // reads answer: such an effect must give up with a reading after its retries (design §12, ANSWER_BACKOFF_S).
  private writeFails(key: string, pr: number): void {
    const now = this.clock.now();
    if (this.writeOutageRate > 0 && now >= (this.writeFailUntil.get(pr) ?? 0) && this.oncePerPr("write-outage", pr, this.writeOutageRate)) {
      this.writeFailUntil.set(pr, now + 120_000);
    }
    if (now < (this.writeFailUntil.get(pr) ?? 0)) {
      this.injectedKeys.add(key);
      throw new SimFailure(`sim github: ${key} failed, reads answer`);
    }
  }

  // Judged as the server makes the call, before this fake's own await: what the factory does while
  // the call is out is not the call's (seed 3920: a reading halted it during the gate's await).
  private checkNotHalted(method: HaltedWriteCall["method"], arg: unknown): void {
    if (this.isHalted()) {
      this.haltedWriteCalls.push({ method, ts: this.clock.now(), arg });
    }
  }

  observationOf(pr: SimPr): Observation {
    return {
      pr_number: pr.pr_number,
      state: pr.state,
      merged: pr.merged,
      merge_sha: pr.merge_sha,
      base_ref: "main",
      head_ref: pr.branch,
      head_sha: pr.head_sha,
      main_sha: this.mainSha,
      behind_by: pr.base_main_sha === this.mainSha ? 0 : 1,
      diff_fp: pr.diff_fp,
      files: [...pr.files],
      owner_lane: pr.owner_lane,
      owner_review: pr.owner_lane && pr.owner_review !== null ? { state: "approved", id: String(pr.owner_review.id), present: String(pr.owner_review.id), on_head: pr.owner_review.sha === pr.head_sha } : null,
      ci: { sha: pr.ci.sha, state: pr.ci.state, runs: [...pr.ci.runs] },
    };
  }

  // A reading as the adapter makes it: while a head's compare lags it has no files, and the adapter's
  // EmptyCompares judges an empty one. A real empty diff vouches for itself by its tree; a lag that
  // outlasts the window ends unverified.
  reading(pr: SimPr): Observation {
    const o = this.observationOf(pr);
    const now = this.clock.now();
    const lagging = now < (this.compareLag.get(pr.head_sha) ?? -Infinity);
    const files = lagging ? 0 : pr.files.length;
    const sameTree = pr.files.length === 0; // a real empty diff: the head's tree is its merge base's
    const verdict = this.empties.judge({ open: pr.state === "open", main_sha: this.mainSha, head_sha: pr.head_sha, files, sameTree }, now);
    const key = `${this.mainSha}...${pr.head_sha}`;
    if (verdict === "wait") {
      this.compareCounts.refused++;
      const since = this.refusedSince.get(key) ?? now;
      this.refusedSince.set(key, since);
      if (now - since >= EMPTY_SETTLE_MS) this.readsUnbounded.push(`PR #${pr.pr_number} at ${key} refused ${now - since} ms after its first refusal`);
      this.injectedKeys.add(`observePr:${pr.pr_number}`);
      throw new SimFailure(`sim github: compare of PR ${pr.pr_number} not caught up`);
    }
    if (verdict === "unverified") {
      this.compareCounts.unverified++;
      return { ...o, diff_fp: null, files: [], owner_lane: true, owner_review: null };
    }
    if (verdict === "empty") this.compareCounts.vouched++;
    if (pr.truncated === true && !lagging) {
      // The cut list shows only the files before the owner path; the adapter's rule decides the lane.
      const seen = pr.files.filter((f) => f.startsWith("src/"));
      this.compareCounts.truncated++;
      return { ...o, diff_fp: null, files: seen, owner_lane: listUnverified({ truncated: true, files: [] }), owner_review: null };
    }
    return lagging ? { ...o, diff_fp: EMPTY_DIFF_FP, files: [], owner_lane: false, owner_review: null } : o;
  }

  // A new head's compare lags behind it on a lagging PR: GitHub that lags once tends to lag again, which
  // is what lets two lagging readings of different heads meet (core/step.test.ts, #195).
  // `long`: the share of lags that outlast the window. A branch update's is higher, so an update read only after
  // the window (UpdateKept, #201) comes at least as often as before #180's owner moves reshuffled the runs.
  private maybeLag(pr: SimPr, head: Sha, long = 0.25): void {
    if (this.lagging.has(pr.pr_number)) {
      // Most lags end inside the adapter's window; one in four outlasts it by far (sweeps are a minute
      // apart), so its readings end unverified.
      this.compareLag.set(head, this.clock.now() + (this.rng.bool(long) ? 20 * EMPTY_SETTLE_MS : this.compareLagMs));
      this.compareCounts.lagged++;
    }
  }

  openPrs(): SimPr[] {
    return [...this.prs.values()].filter((p) => p.state === "open");
  }

  // ------------------------------------------------------------------ GitHubPort

  async observePr(pr_number: number): Promise<Observation> {
    this.maybeFail(`observePr:${pr_number}`);
    const pr = this.prs.get(pr_number);
    if (pr === undefined) this.unexpectedCall(`sim github: no PR ${pr_number}`);
    if (pr.state === "open" && !this.raced.has(pr.pr_number) && this.isMerging(pr.ticket_id) && this.rng.bool(this.mergingPushRate)) {
      this.raced.add(pr.pr_number);
      this.otherPush(pr);
      // Sometimes the pushed commit's CI has already passed when the factory reads it.
      if (this.rng.bool(0.5)) this.ciComplete(pr, "pass");
    }
    const obs = this.reading(pr);
    if (this.onObservePr !== null) await this.onObservePr(pr_number);
    return obs;
  }

  async observeMain(): Promise<EventPayloads["MainObserved"]> {
    this.maybeFail("observeMain");
    return { main_sha: this.mainSha, ci: this.mainCi };
  }

  async mergePr(effect: EffectPayloads["MergePr"], beforeWrite?: () => void): Promise<Omit<EventPayloads["MergeAnswered"], "ticket">> {
    const key = `mergePr:${JSON.stringify(effect)}`;
    // The adapter reads the PR and reviews before it approves or merges (calls.ts mergePr): a halt may land there (#224).
    if (this.onMergeRead !== null) await this.onMergeRead(effect.pr);
    beforeWrite?.();
    this.checkNotHalted("mergePr", effect);
    await this.waitGate(key);
    this.writeCalls.set(key, (this.writeCalls.get(key) ?? 0) + 1);
    this.maybeFail(key);
    this.writeFails(key, effect.pr);
    const pr = this.prs.get(effect.pr);
    if (pr === undefined) this.unexpectedCall(`sim github: no PR ${effect.pr}`);
    if (pr.merged && pr.head_sha === effect.sha && pr.merge_sha !== null) {
      return { outcome: "merged", merge_sha: pr.merge_sha, observation: null };
    }

    // Both rules: an open PR, the pinned head, strictly up to date. "github" also: the required checks
    // passed on the head, and a code owner approved this diff if it is on the owner's paths.
    const upToDate = pr.base_main_sha === this.mainSha;
    const github = this.rules === "github";
    const checksOk = !github || (pr.ci.sha === pr.head_sha && pr.ci.state === "pass");
    // GitHub counts the code owner's approval it has not dismissed, on any commit; it knows nothing of fingerprints.
    const ownerOk = !github || !pr.owner_lane || pr.owner_review !== null;
    if (pr.state !== "open" || pr.merged || pr.head_sha !== effect.sha || !upToDate || !checksOk || !ownerOk) {
      return { outcome: "refused", merge_sha: null, observation: this.reading(pr) };
    }
    if (this.chaos && this.rng.bool(this.mergeRefuseRaceRate)) {
      // Concurrent push to main right as mergePr arrived: GitHub refuses because PR is behind main.
      this.advanceMain("pass");
      return { outcome: "refused", merge_sha: null, observation: this.reading(pr) };
    }
    if (this.oncePerPr("merge-error", pr.pr_number, this.chaos ? this.mergeErrorRate : 0.2)) {
      return { outcome: "error", merge_sha: null, observation: this.reading(pr) };
    }

    const metMain = this.mainSha;
    const mergeSha = simSha(`merge-${++this.mainSeq}-${pr.pr_number}-${pr.head_sha}`);
    pr.state = "closed";
    pr.merged = true;
    pr.merge_sha = mergeSha;
    this.setMain(mergeSha);
    this.mainCi = "pass";
    this.mergedTrees.push({
      pr_number: pr.pr_number,
      ticket_id: pr.ticket_id,
      head_sha: pr.head_sha,
      merge_sha: mergeSha,
      tested_on_main: pr.base_main_sha,
      met_main: metMain,
      diff_fp: pr.diff_fp,
      ci_passed: this.passedHeads.has(pr.head_sha),
      owner_lane: pr.owner_lane,
      owner_approved: pr.owner_review?.fp === pr.diff_fp,
      by: "factory",
    });

    if (this.chaos && this.rng.bool(this.loseMergeResponseRate)) {
      this.injectedKeys.add(key);
      throw new SimFailure("sim github: lost mergePr response");
    }
    return { outcome: "merged", merge_sha: mergeSha, observation: null };
  }

  private findPrFor(ticket: TicketId, headSha: Sha): SimPr | undefined {
    for (const p of this.prs.values()) {
      if (p.ticket_id === ticket && p.head_sha === headSha) return p;
    }
    const prNum = this.prByTicket.get(ticket);
    return prNum === undefined ? undefined : this.prs.get(prNum);
  }

  async updateBranch(effect: EffectPayloads["UpdateBranch"], beforeWrite?: () => void): Promise<Omit<EventPayloads["BranchAnswered"], "ticket">> {
    const key = `updateBranch:${JSON.stringify(effect)}`;
    // The adapter reads the PR before it writes (calls.ts updateBranch): a halt may land in that reading.
    if (this.onObservePr !== null) await this.onObservePr(this.findPrFor(effect.ticket, effect.head_sha)?.pr_number ?? 0);
    beforeWrite?.();
    this.checkNotHalted("updateBranch", effect);
    await this.waitGate(key);
    this.writeCalls.set(key, (this.writeCalls.get(key) ?? 0) + 1);
    this.maybeFail(key);
    const recorded = this.prOf(effect.ticket);
    const pr = recorded !== null ? this.prs.get(recorded) : this.findPrFor(effect.ticket, effect.head_sha);
    if (pr === undefined) this.unexpectedCall(`sim github: no PR for ticket ${effect.ticket}`);
    this.writeFails(key, pr.pr_number);
    const done = this.updatedFrom.get(pr.head_sha);
    if (pr.state === "open" && !pr.merged && done?.head === effect.head_sha && done.main === effect.main_sha) {
      // A retry finds the update made: the adapter's own decision (calls.ts updateMade), on a reading that a
      // compare lag past the window leaves unverified.
      this.loseUpdate(key);
      const reading = this.reading(pr);
      if (updateMade(effect, reading, { githubCreated: true, parents: [done.head, done.main] })) {
        if (reading.diff_fp === null) this.compareCounts.updateKeptUnverified++;
        return { outcome: "updated", sha: pr.head_sha, observation: reading };
      }
      this.updatesAnsweredError.push(`PR #${pr.pr_number}: the update to ${pr.head_sha} was made, and answered error`);
      return { outcome: "error", sha: null, observation: reading };
    }
    if (pr.state !== "open" || pr.merged || pr.head_sha !== effect.head_sha) {
      return { outcome: "error", sha: null, observation: this.reading(pr) };
    }
    if (pr.conflicts === true) return { outcome: "conflict", sha: null, observation: this.reading(pr) };
    if (this.chaos && this.rng.bool(this.updateConflictRate)) {
      return { outcome: "conflict", sha: null, observation: this.reading(pr) };
    }
    if (this.oncePerPr("update-error", pr.pr_number, this.chaos ? this.updateErrorRate : 0.2)) {
      return { outcome: "error", sha: null, observation: this.reading(pr) };
    }
    if (pr.base_main_sha === this.mainSha) {
      return { outcome: "updated", sha: pr.head_sha, observation: this.reading(pr) };
    }

    const newHead = simSha(`upd-${++this.headSeq}-T${pr.ticket_id}`);
    this.updatedFrom.set(newHead, { head: pr.head_sha, main: this.mainSha });
    const builder = this.builtBy.get(pr.head_sha);
    if (builder !== undefined) this.builtBy.set(newHead, builder);
    pr.head_sha = newHead;
    // Main's edit near the change shows in the patch's context: the update is clean, but its diff moves (probe 10).
    const near = pr.files.length > 0 && this.rng.bool(0.5);
    if (near) pr.diff_fp = simFp(`near-${this.headSeq}-T${pr.ticket_id}`);
    this.fpOfHead.set(newHead, pr.diff_fp);
    this.maybeLag(pr, newHead, 0.75);
    pr.base_main_sha = this.mainSha;
    pr.ci = { sha: newHead, state: "pending", runs: [++this.runSeq] };
    // The owner's approval across GitHub's merge of main (REVIEW_ACROSS), or an adversary dismissing it.
    if (pr.owner_review !== null) {
      const fate = this.chaos && this.rng.bool(this.updateDismissOwnerRate) ? "dismissed"
        : near ? (this.rng.bool(0.5) ? REVIEW_ACROSS.apiUpdateNear : "left") : REVIEW_ACROSS.apiUpdate;
      this.reviewCounts[near && fate === "moved" ? "movedNear" : fate]++;
      if (fate === "dismissed") pr.owner_review = null;
      else if (fate === "moved") pr.owner_review = { ...pr.owner_review, sha: newHead };
    }
    this.diffs.set(`${this.mainSha}..${newHead}`, DEFAULT_FILES);
    this.loseUpdate(key);
    return { outcome: "updated", sha: newHead, observation: this.reading(pr) };
  }

  private loseUpdate(key: string): void {
    if (!this.loseUpdates) return;
    this.injectedKeys.add(key);
    throw new SimFailure(`sim github: ${key} made, its answer lost`);
  }

  async rerunCi(effect: EffectPayloads["RerunCi"]): Promise<void> {
    const key = `rerunCi:${JSON.stringify(effect)}`;
    this.checkNotHalted("rerunCi", effect);
    await this.waitGate(key);
    this.maybeFail(key);
    const pr = this.findPrFor(effect.ticket, effect.sha);
    if (pr !== undefined && pr.state === "open" && pr.head_sha === effect.sha && pr.conflicts !== true) {
      pr.ci = { sha: pr.head_sha, state: "pending", runs: [++this.runSeq] };
    }
  }

  async postStatus(effect: EffectPayloads["PostStatus"]): Promise<void> {
    const key = `postStatus:${JSON.stringify(effect)}`;
    await this.waitGate(key);
    this.maybeFail(key);
    if (this.chaos && this.clock.now() < this.sideFailUntil) {
      this.injectedKeys.add(key);
      throw new SimFailure("sim github: postStatus forbidden");
    }
    if (effect.review_job !== null) this.postedReviews.add(effect.review_job);
  }

  async changedLines(base: Sha, head: Sha): Promise<ChangedFile[]> {
    this.maybeFail("changedLines");
    return structuredClone(this.diffs.get(`${base}..${head}`) ?? DEFAULT_FILES);
  }

  async mintToken(kind: JobKind): Promise<GitHubGrant> {
    this.maybeFail("mintToken");
    const token = `sim-gh-${kind}-${++this.tokSeq}`;
    this.mainAtToken.set(token, this.mainSha);
    return { token, expires: this.clock.now() + 3_600_000 };
  }

  private setMain(sha: Sha): void {
    this.mainSha = sha;
    this.mainHistory.push(sha);
  }

  // ------------------------------------------------------------------ world mutations

  runnerPush(
    ticketId: TicketId,
    branch: string,
    opts: { baseMainSha?: Sha; ownerLane?: boolean; existingPr?: number | null } = {},
  ): { pr_number: number; head_sha: Sha } {
    const baseMain = opts.baseMainSha ?? this.mainSha;
    const headSha = simSha(`push-${++this.headSeq}-T${ticketId}`);
    const empty = this.chaos && this.rng.bool(this.emptyDiffRate);
    if (empty) this.compareCounts.emptyDiffs++;
    const diffFp = empty ? EMPTY_DIFF_FP : simFp(`fp-${this.headSeq}-T${ticketId}`);
    this.fpOfHead.set(headSha, diffFp);
    const ownerLane = !empty && (opts.ownerLane ?? false);
    const files = empty ? [] : ownerLane ? ["core/ticket.ts", "src/a.ts"] : ["src/a.ts"];
    const truncated = ownerLane && this.chaos && this.rng.bool(this.truncatedRate);
    const conflicts = this.conflictAtOpen && !this.prByTicket.has(ticketId);
    if (conflicts) this.advanceMain("pass");
    const existing = opts.existingPr !== undefined && opts.existingPr !== null ? this.prs.get(opts.existingPr) : undefined;

    // The real runner (runner/job.ts) pushes the branch and reports the PR it was given, open or not; it opens
    // one only when given none. A closed PR does not follow its branch (#201: seed 9608 at b7c03a0 opened one).
    if (existing !== undefined && existing.state !== "open") return { pr_number: existing.pr_number, head_sha: headSha };
    let pr: SimPr;
    if (existing !== undefined && existing.state === "open") {
      pr = existing;
      pr.head_sha = headSha;
      pr.base_main_sha = baseMain;
      pr.diff_fp = diffFp;
      pr.files = files;
      pr.owner_lane = ownerLane;
      pr.truncated = truncated;
      pr.conflicts = false; // the build resolved it
      pr.owner_review = null; // REVIEW_ACROSS.contentPush
      pr.ci = { sha: headSha, state: "pending", runs: [++this.runSeq] };
    } else {
      const prNum = ++this.prSeq;
      pr = {
        pr_number: prNum,
        ticket_id: ticketId,
        branch,
        state: "open",
        merged: false,
        merge_sha: null,
        head_sha: headSha,
        base_main_sha: baseMain,
        diff_fp: diffFp,
        files,
        owner_lane: ownerLane,
        owner_review: null,
        ci: { sha: headSha, state: "pending", runs: conflicts ? [] : [++this.runSeq] },
        conflicts,
        truncated,
      };
      this.prs.set(prNum, pr);
      this.prByTicket.set(ticketId, prNum);
      if (this.rng.bool(this.compareLagRate)) this.lagging.add(prNum);
    }
    this.maybeLag(pr, headSha);
    this.diffs.set(`${baseMain}..${headSha}`, DEFAULT_FILES);
    this.diffs.set(`${this.mainSha}..${headSha}`, DEFAULT_FILES);
    return { pr_number: pr.pr_number, head_sha: headSha };
  }

  ciComplete(pr: SimPr, outcome: "pass" | "fail" | "error"): boolean {
    if (pr.state !== "open" || pr.ci.state !== "pending" || pr.conflicts === true) return false;
    pr.ci = { sha: pr.head_sha, state: outcome, runs: pr.ci.runs };
    if (outcome === "pass") this.passedHeads.add(pr.head_sha);
    return true;
  }

  advanceMain(ci: "pass" | "fail" | "pending" = "pass"): Sha {
    this.setMain(simSha(`main-${++this.mainSeq}`));
    this.mainCi = ci;
    return this.mainSha;
  }

  setMainCi(ci: "pass" | "fail" | "pending"): void {
    this.mainCi = ci;
  }

  ownerApprove(pr: SimPr): boolean {
    if (pr.state !== "open" || !pr.owner_lane) return false;
    pr.owner_review = { state: "approved", id: ++this.reviewSeq, sha: pr.head_sha, fp: pr.diff_fp };
    this.ownerApproved.set(pr.pr_number, (this.ownerApproved.get(pr.pr_number) ?? new Set()).add(pr.diff_fp));
    return true;
  }

  ownerRevoke(pr: SimPr): boolean {
    if (pr.state !== "open" || pr.owner_review === null) return false;
    pr.owner_review = null;
    return true;
  }

  // Flip whether a PR touches owner-lane files without changing its head (e.g. a CODEOWNERS edit on main).
  toggleOwnerLane(pr: SimPr): boolean {
    if (pr.state !== "open" || pr.files.length === 0) return false;
    pr.owner_lane = !pr.owner_lane;
    if (!pr.owner_lane) pr.owner_review = null;
    return true;
  }

  otherPush(pr: SimPr, opts: { ownerLane?: boolean; upToDate?: boolean } = {}): boolean {
    if (pr.state !== "open") return false;
    const headSha = simSha(`other-${++this.headSeq}-P${pr.pr_number}`);
    const baseMain = opts.upToDate === false ? simSha(`stale-${this.headSeq}`) : this.mainSha;
    pr.head_sha = headSha;
    pr.base_main_sha = baseMain;
    pr.conflicts = false;
    pr.diff_fp = simFp(`other-fp-${this.headSeq}`);
    this.fpOfHead.set(headSha, pr.diff_fp);
    this.maybeLag(pr, headSha);
    if (pr.files.length === 0) pr.files = ["src/a.ts"];
    if (opts.ownerLane !== undefined) {
      pr.owner_lane = opts.ownerLane;
      pr.files = opts.ownerLane ? ["core/ticket.ts", "src/a.ts"] : ["src/a.ts"];
    }
    // REVIEW_ACROSS.contentPush, or the adversary's: kept, as a repository that never dismisses does, on the old
    // commit or reported on the new one. Either way it is a review of another diff (#180).
    const kept = pr.owner_review !== null && this.chaos && this.rng.bool(this.pushKeepsOwnerRate);
    if (kept) this.reviewCounts.keptPush++;
    pr.owner_review = kept ? { ...pr.owner_review!, sha: this.rng.bool(0.5) ? headSha : pr.owner_review!.sha } : null;
    pr.ci = { sha: headSha, state: "pending", runs: [++this.runSeq] };
    this.diffs.set(`${this.mainSha}..${headSha}`, DEFAULT_FILES);
    return true;
  }

  otherClose(pr: SimPr): boolean {
    if (pr.state !== "open") return false;
    pr.state = "closed";
    pr.merged = false;
    return true;
  }

  otherMerge(pr: SimPr): boolean {
    if (pr.state !== "open") return false;
    const metMain = this.mainSha;
    const mergeSha = simSha(`other-merge-${++this.mainSeq}-P${pr.pr_number}`);
    pr.state = "closed";
    pr.merged = true;
    pr.merge_sha = mergeSha;
    this.setMain(mergeSha);
    this.mergedTrees.push({
      pr_number: pr.pr_number,
      ticket_id: pr.ticket_id,
      head_sha: pr.head_sha,
      merge_sha: mergeSha,
      tested_on_main: pr.base_main_sha,
      met_main: metMain,
      diff_fp: pr.diff_fp,
      ci_passed: this.passedHeads.has(pr.head_sha),
      owner_lane: pr.owner_lane,
      owner_approved: pr.owner_review?.fp === pr.diff_fp,
      by: "other",
    });
    return true;
  }
}
