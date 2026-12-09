// A fake GitHub behind GitHubPort, for the simulation (server/sim/world.ts). It
// holds main, PRs, commits, CI runs and the owner's reviews, and keeps its own
// record of every merge: which tree landed, on which main, and what that tree
// had passed. The checks (server/sim/check.ts) judge the factory by this record,
// not by the factory's belief.
//
// Like the spec's GitHub (spec/Ticket.tla, MergeAllowed), a merge is refused
// unless it names the PR's head and the head is up to date with main. Nothing
// else is enforced here: required checks, reviews and code owners are the
// factory's to get right, and the record shows whether it did.
//
// Every call goes through `Net`: the world decides when it reaches GitHub, and
// whether it fails before, or its answer is lost after.
import type { GitHubPort } from "../../core/ports.ts";
import { fp, sha } from "../../core/test/fixture.ts";
import type { Rng } from "../../core/test/events.ts";
import type { ChangedFile, EffectPayloads, EventPayloads, GitHubGrant, JobKind, Observation, ObservedCiState, Sha, Ts } from "../../core/types.ts";

export interface Net {
  // `run` is GitHub's side of the call; it happens when the call arrives, if it does.
  call<V>(name: keyof GitHubPort, run: () => V): Promise<V>;
  after(ms: number, label: string, fn: () => void): void;
  now(): Ts;
  readonly rng: Rng;
  quiet(): boolean; // the end of a run: CI always answers, and main is fixed
}

export class CallFailed extends Error {}

interface Commit {
  readonly base: Sha; // the main commit it is built on
  readonly diff: string; // the PR's own diff (its fingerprint)
  readonly broken: boolean; // the change's own tests fail
  readonly ownerLane: boolean; // it touches the owner's paths
}

interface Attempt {
  readonly runs: number[];
  state: ObservedCiState;
}

export interface Pr {
  readonly number: number;
  readonly branch: string;
  open: boolean;
  merged: boolean;
  merge_sha: Sha | null;
  head: Sha;
  ownerReview: { sha: Sha; fp: string } | null;
}

// A merge GitHub carried out, and what was true of its tree when it landed.
export interface Merge {
  readonly pr: number;
  readonly by: "factory" | "other";
  readonly head: Sha;
  readonly diff: string;
  readonly main: Sha; // main as the merge met it
  readonly testedOn: readonly Sha[]; // the mains this exact tree passed CI on
  readonly ownerLane: boolean;
  readonly ownerApproved: boolean; // a code owner approved this diff
  readonly halted: boolean; // the factory was halted when the call started
}

export class SimGitHub implements GitHubPort {
  readonly commits = new Map<Sha, Commit>();
  readonly mains: Sha[] = []; // main's history, oldest first
  readonly red = new Map<Sha, boolean>(); // main commit -> its tests fail
  readonly mainCi = new Map<Sha, ObservedCiState>();
  readonly prs = new Map<number, Pr>();
  readonly ci = new Map<Sha, Attempt[]>();
  readonly passedOn = new Map<Sha, Set<Sha>>(); // head -> the mains it passed CI on
  readonly merges: Merge[] = [];
  readonly calls = new Map<string, number>();
  readonly breaches: string[] = []; // merge calls or branch updates started while halted
  dismissOnUpdate: boolean; // the repository setting: a branch update dismisses the owner's approval
  private n = 0;
  private readonly net: Net;
  private readonly halted: () => boolean;

  constructor(net: Net, halted: () => boolean) {
    this.net = net;
    this.halted = halted;
    this.dismissOnUpdate = net.rng.chance(0.5);
    this.advanceMain(false);
    this.mainCi.set(this.main, "pass");
  }

  private id(label: string): Sha {
    return sha(`${label}-${++this.n}`);
  }

  get main(): Sha {
    return this.mains[this.mains.length - 1]!;
  }

  behind(c: Sha): number {
    return this.mains.length - 1 - this.mains.indexOf(this.commits.get(c)!.base);
  }

  // ------------------------------------------------------------ main

  // Another change lands on main. Its tests may break main, or fix it.
  advanceMain(breaks: boolean): Sha {
    const m = this.id("main");
    const wasRed = this.mains.length > 0 && this.red.get(this.main)!;
    this.mains.push(m);
    this.red.set(m, breaks || (wasRed && !this.net.quiet() && this.net.rng.chance(0.3)));
    this.mainCi.set(m, "pending");
    this.net.after(this.net.rng.int(300_000) + 30_000, "main CI ends", () => this.mainCi.set(m, this.red.get(m) ? "fail" : "pass"));
    return m;
  }

  // ------------------------------------------------------------ commits and CI

  commit(base: Sha, diff: string, broken: boolean, ownerLane: boolean, label: string): Sha {
    const c = this.id(label);
    this.commits.set(c, { base, diff, broken, ownerLane });
    this.startCi(c);
    return c;
  }

  newDiff(label: string): { diff: string; broken: boolean; ownerLane: boolean } {
    const g = this.net.rng;
    return { diff: fp(`${label}-${++this.n}`), broken: g.chance(0.25), ownerLane: g.chance(0.2) };
  }

  private nextRun = 1;

  // A run on a head: it passes or fails as the tree does, unless it flakes, errors, or never answers.
  startCi(head: Sha): void {
    const attempts = this.ci.get(head) ?? [];
    const a: Attempt = { runs: [this.nextRun++], state: "pending" };
    attempts.push(a);
    this.ci.set(head, attempts);
    const g = this.net.rng;
    if (!this.net.quiet() && g.chance(0.03)) return; // never answers: the CI timeout ends it
    this.net.after(g.int(360_000) + 30_000, "PR CI ends", () => {
      const c = this.commits.get(head)!;
      const fails = c.broken || this.red.get(c.base)!;
      const r = g.next();
      a.state = r < 0.04 ? "error" : r < 0.14 ? "fail" : fails ? "fail" : "pass";
      if (a.state === "pass") {
        const on = this.passedOn.get(head) ?? new Set();
        this.passedOn.set(head, on.add(c.base));
      }
    });
  }

  observation(p: Pr): Observation {
    const c = this.commits.get(p.head)!;
    const latest = this.ci.get(p.head)?.at(-1);
    return {
      pr_number: p.number, state: p.open ? "open" : "closed", merged: p.merged, merge_sha: p.merge_sha, base_ref: "main",
      head_ref: p.branch, head_sha: p.head, main_sha: this.main, behind_by: this.behind(p.head), diff_fp: c.diff, files: [],
      owner_lane: c.ownerLane, owner_review: p.ownerReview === null ? null : { state: "approved", ...p.ownerReview },
      ci: { sha: p.head, state: latest?.state ?? "pending", runs: [...(latest?.runs ?? [])] },
    };
  }

  // ------------------------------------------------------------ the runner's git (not GitHubPort)

  byBranch(branch: string): Pr | undefined {
    return [...this.prs.values()].find((p) => p.branch === branch && p.open);
  }

  // A push with compare-and-swap on the branch's head. A first push opens the PR.
  push(branch: string, expected: Sha | null, head: Sha): { ok: boolean; pr: number | null } {
    const p = this.byBranch(branch);
    const branchTaken = [...this.prs.values()].some((x) => x.branch === branch);
    if (expected === null) {
      if (branchTaken) return { ok: false, pr: null };
      const number = 100 + this.prs.size;
      this.prs.set(number, { number, branch, open: true, merged: false, merge_sha: null, head, ownerReview: null });
      return { ok: true, pr: number };
    }
    if (p === undefined || p.head !== expected) return { ok: false, pr: null };
    this.setHead(p, head);
    return { ok: true, pr: p.number };
  }

  // GitHub dismisses approvals when new commits are pushed (design §10.1).
  private setHead(p: Pr, head: Sha): void {
    p.head = head;
    p.ownerReview = null;
  }

  // ------------------------------------------------------------ other people

  otherPush(p: Pr): void {
    const d = this.newDiff("other");
    const base = this.net.rng.chance(0.5) ? this.main : this.commits.get(p.head)!.base;
    this.setHead(p, this.commit(base, d.diff, d.broken, d.ownerLane, "other"));
  }

  close(p: Pr): void {
    p.open = false;
  }

  // Someone merges the PR on GitHub, around the factory.
  mergeOutside(p: Pr): void {
    this.land(p, "other");
  }

  ownerApproves(p: Pr): void {
    p.ownerReview = { sha: p.head, fp: this.commits.get(p.head)!.diff };
  }

  ownerRevokes(p: Pr): void {
    p.ownerReview = null;
  }

  private land(p: Pr, by: Merge["by"], halted = false): Sha {
    const c = this.commits.get(p.head)!;
    this.merges.push({
      pr: p.number, by, head: p.head, diff: c.diff, main: this.main, testedOn: [...(this.passedOn.get(p.head) ?? [])],
      ownerLane: c.ownerLane, ownerApproved: p.ownerReview !== null && p.ownerReview.fp === c.diff, halted,
    });
    const m = this.advanceMain(c.broken);
    p.open = false;
    p.merged = true;
    p.merge_sha = m;
    return m;
  }

  // ------------------------------------------------------------ GitHubPort

  private count(name: string): void {
    this.calls.set(name, (this.calls.get(name) ?? 0) + 1);
  }

  private pr(n: number): Pr {
    const p = this.prs.get(n);
    if (p === undefined) throw new CallFailed(`no PR ${n}`);
    return p;
  }

  observePr(n: number): Promise<Observation> {
    this.count("observePr");
    return this.net.call("observePr", () => this.observation(this.pr(n)));
  }

  observeMain(): Promise<EventPayloads["MainObserved"]> {
    this.count("observeMain");
    return this.net.call("observeMain", () => ({ main_sha: this.main, ci: this.mainCi.get(this.main)! }));
  }

  mergePr(e: EffectPayloads["MergePr"]): ReturnType<GitHubPort["mergePr"]> {
    this.count("mergePr");
    const halted = this.halted();
    if (halted) this.breaches.push(`mergePr T${e.ticket} PR ${e.pr} started while halted`);
    return this.net.call("mergePr", () => {
      const p = this.pr(e.pr);
      // Other people race the call: main moves, or GitHub refuses for a reason the factory does not model.
      const g = this.net.rng;
      if (!this.net.quiet() && g.chance(0.08)) this.advanceMain(false);
      if (!this.net.quiet() && g.chance(0.05)) return { outcome: "error" as const, merge_sha: null, observation: this.observation(p) };
      if (!p.open || p.head !== e.sha || this.behind(p.head) > 0) return { outcome: "refused" as const, merge_sha: null, observation: this.observation(p) };
      return { outcome: "merged" as const, merge_sha: this.land(p, "factory", halted), observation: null };
    });
  }

  updateBranch(e: EffectPayloads["UpdateBranch"]): ReturnType<GitHubPort["updateBranch"]> {
    this.count("updateBranch");
    if (this.halted()) this.breaches.push(`updateBranch T${e.ticket} started while halted`);
    return this.net.call("updateBranch", () => {
      const p = this.byBranch(e.branch);
      if (p === undefined) throw new CallFailed(`no open PR on ${e.branch}`);
      // GitHub's expected_head_sha: a head that moved is refused.
      if (p.head !== e.head_sha) return { outcome: "error" as const, sha: null, observation: this.observation(p) };
      if (this.net.rng.chance(0.08)) return { outcome: "conflict" as const, sha: null, observation: this.observation(p) };
      const c = this.commits.get(p.head)!;
      const review = p.ownerReview;
      this.setHead(p, this.commit(this.main, c.diff, c.broken, c.ownerLane, "update"));
      if (!this.dismissOnUpdate) p.ownerReview = review;
      return { outcome: "updated" as const, sha: p.head, observation: this.observation(p) };
    });
  }

  rerunCi(e: EffectPayloads["RerunCi"]): Promise<void> {
    this.count("rerunCi");
    return this.net.call("rerunCi", () => {
      if (this.ci.has(e.sha)) this.startCi(e.sha);
    });
  }

  postStatus(_: EffectPayloads["PostStatus"]): Promise<void> {
    this.count("postStatus");
    return this.net.call("postStatus", () => undefined);
  }

  changedLines(_base: Sha, head: Sha): Promise<ChangedFile[]> {
    this.count("changedLines");
    return this.net.call("changedLines", () => {
      if (!this.commits.has(head)) throw new CallFailed(`no commit ${head}`);
      return [{ path: "a.ts", lines: [1, 2, 3] }];
    });
  }

  mintToken(kind: JobKind): Promise<GitHubGrant> {
    this.count("mintToken");
    return this.net.call("mintToken", () => ({ token: `gh-${kind}-${++this.n}`, expires: this.net.now() + 3_600_000 }));
  }
}
