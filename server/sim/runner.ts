// Fake runners for the simulation. Each speaks the real protocol: POSTs to
// /runner/lease, /runner/heartbeat and /runner/report with its credential,
// answered by server/runner-api.ts. It does its git work on the fake GitHub
// itself, as runner/ does. A runner may crash, stall past its lease, come back
// as a zombie that pushes and reports late, report twice, and run out of model
// usage for a while.
import type { Rng } from "../../core/test/events.ts";
import type { BuildResult, HeartbeatReply, JobId, LeaseGrant, ReportReply, ReviewResult, Sha, Ts } from "../../core/types.ts";
import type { SimGitHub } from "./github.ts";

export interface RunnerWorld {
  post(runner: number, path: string, body: unknown): Promise<Response>;
  after(ms: number, label: string, fn: () => void): void;
  now(): Ts;
  readonly rng: Rng;
  readonly github: SimGitHub;
  quiet(): boolean;
  // An approving review the factory accepted, of this diff.
  approved(job: JobId, diff: string): void;
  broken(msg: string): void; // an answer a correct server would not give
}

type Fate = "normal" | "crash" | "zombie" | "stall" | "overrun";

const MIN = 60_000;

export class SimRunner {
  readonly id: number;
  private readonly w: RunnerWorld;
  private job: LeaseGrant | null = null;
  private life = 0; // bumped when the runner dies or drops its job: callbacks of an older life do nothing
  private limitedUntil: Ts = 0;
  private stalledUntil: Ts = 0;

  constructor(id: number, w: RunnerWorld) {
    this.id = id;
    this.w = w;
  }

  start(): void {
    this.ask(this.life);
  }

  private later(ms: number, label: string, life: number, fn: () => void): void {
    this.w.after(ms, `r${this.id} ${label}`, () => {
      if (life === this.life) fn();
    });
  }

  // The answer, null for a 204, or Lost when there is none.
  private async call<R>(path: string, body: unknown): Promise<R | null> {
    let res: Response;
    try {
      res = await this.w.post(this.id, path, body);
    } catch {
      throw new Lost();
    }
    if (res.status === 204) return null;
    if (res.status !== 200) {
      this.w.broken(`r${this.id} ${path}: ${res.status} ${await res.text()}`);
      throw new Lost();
    }
    return (await res.json()) as R;
  }

  // ------------------------------------------------------------ asking for work

  private ask(life: number): void {
    const limited = this.w.now() < this.limitedUntil;
    this.call<LeaseGrant>("/runner/lease", { limited }).then(
      (grant) => {
        if (life !== this.life) return;
        if (grant === null) return this.later(limited ? 5 * MIN : 1000, "asks again", life, () => this.ask(life));
        this.work(grant);
      },
      () => {
        if (life === this.life) this.later(30_000, "asks after an error", life, () => this.ask(life));
      },
    );
  }

  // ------------------------------------------------------------ a job

  private work(grant: LeaseGrant): void {
    const g = this.w.rng;
    const life = ++this.life;
    this.job = grant;
    const quiet = this.w.quiet();
    const fate: Fate = quiet ? "normal" : g.weighted<Fate>([[84, "normal"], [3, "crash"], [6, "zombie"], [5, "stall"], [2, "overrun"]]);
    const wall = grant.inputs.limits.wall_s * 1000;
    const takes = fate === "overrun" ? wall + 10 * MIN : g.int(grant.kind === "build" ? 8 * MIN : 4 * MIN) + 30_000;
    this.beat(life);
    if (fate === "stall") this.stalledUntil = this.w.now() + g.int(takes) + 150_000 + g.int(8 * MIN);
    if (fate === "crash" || fate === "zombie") {
      const at = g.int(takes);
      this.later(at, "crashes", life, () => {
        const next = ++this.life;
        this.job = null;
        this.later(g.int(5 * MIN) + 20_000, "restarts", next, () => this.ask(next));
        // A zombie: the old process lives on beside the new one, and finishes its job under the old token.
        if (fate === "zombie") this.w.after(g.int(12 * MIN) + 2 * MIN, `r${this.id} returns as a zombie`, () => this.finish(grant, -1, true));
      });
    }
    this.later(takes, "finishes its job", life, () => this.finish(grant, life, false));
  }

  private beat(life: number): void {
    const job = this.job!;
    this.later(job.heartbeat_s * 1000, "heartbeats", life, () => {
      if (this.w.now() < this.stalledUntil) return this.beat(life);
      this.call<HeartbeatReply>("/runner/heartbeat", { job: job.job, token: job.token }).then(
        (r) => {
          if (life !== this.life) return;
          if (r !== null && !r.live) return this.drop(); // the lease is gone: kill the sandbox
          this.beat(life);
        },
        () => {
          if (life === this.life) this.beat(life);
        },
      );
    });
  }

  private drop(): void {
    const next = ++this.life;
    this.job = null;
    this.later(1000, "asks after a dropped job", next, () => this.ask(next));
  }

  // The session ended: do the job's git work, then report.
  private finish(grant: LeaseGrant, life: number, zombie: boolean): void {
    if (!zombie && this.w.now() < this.stalledUntil) {
      return this.later(this.stalledUntil - this.w.now(), "finishes after a stall", life, () => this.finish(grant, life, false));
    }
    const result = grant.kind === "build" ? this.build(grant) : this.review(grant);
    if (result.failed_step === "account") this.limitedUntil = this.w.now() + this.w.rng.int(20 * MIN) + 5 * MIN;
    this.report(grant, result, life, 0, zombie);
  }

  private build(grant: LeaseGrant): BuildResult {
    const g = this.w.rng;
    const gh = this.w.github;
    const usage = null;
    const fail = (failed_step: BuildResult["failed_step"]): BuildResult => ({ pushed: null, pr_number: null, failed_step, note: null, usage });
    const r = g.next();
    if (r < 0.04) return fail("clone");
    if (r < 0.1) return fail("model");
    if (r < 0.13 && !this.w.quiet()) return fail("account");
    if (r < 0.2 && grant.head_at_lease !== null) return { pushed: null, pr_number: null, failed_step: null, note: "no change", usage };
    // A commit on the head the lease started from, or on main as the lease named it for a first push.
    const head = grant.head_at_lease;
    const base: Sha = head === null ? grant.main_sha : gh.commits.get(head)?.base ?? grant.main_sha;
    const d = gh.newDiff(`T${grant.inputs.ticket.id}`);
    const c = gh.commit(base, d.diff, d.broken, d.ownerLane, "build");
    const pushed = gh.push(grant.inputs.branch, head, c);
    if (!pushed.ok) return fail("push");
    return { pushed: c, pr_number: pushed.pr, failed_step: null, note: null, usage };
  }

  private review(grant: LeaseGrant): ReviewResult {
    const g = this.w.rng;
    const base = { sha: grant.head_at_lease ?? "", note: null, usage: null };
    const r = g.next();
    if (r < 0.05) return { ...base, verdict: null, findings: [], failed_step: "model" };
    if (r < 0.07) return { ...base, verdict: null, findings: [], failed_step: "clone" };
    if (r < 0.09 && !this.w.quiet()) return { ...base, verdict: null, findings: [], failed_step: "account" };
    if (r < 0.12) return { ...base, verdict: "changes", findings: [{ path: "a.ts", line: 99, text: "outside the diff" }], failed_step: null };
    if (r < 0.32) return { ...base, verdict: "changes", findings: [{ path: "a.ts", line: 2, text: "fix" }], failed_step: null };
    const findings = g.chance(0.3) ? [{ path: "a.ts", line: 1, text: "nit" }] : [];
    return { ...base, verdict: "approve", findings, failed_step: null };
  }

  private report(grant: LeaseGrant, result: BuildResult | ReviewResult, life: number, tries: number, zombie: boolean): void {
    const body = { job: grant.job, token: grant.token, result };
    this.call<ReportReply>("/runner/report", body).then(
      (reply) => {
        if (reply !== null && reply.accepted && "verdict" in result && result.verdict === "approve") {
          const c = this.w.github.commits.get(grant.head_at_lease ?? "");
          if (c !== undefined) this.w.approved(grant.job, c.diff);
        }
        if (zombie || life !== this.life) return;
        // Sometimes the same report goes again: it must get the first answer.
        if (!zombie && tries === 0 && this.w.rng.chance(0.08)) return this.report(grant, result, life, 1, zombie);
        this.drop();
      },
      () => {
        if (!zombie && life !== this.life) return;
        if (zombie && tries < 3) this.w.after(10_000, `r${this.id} zombie reports again`, () => this.report(grant, result, life, tries + 1, zombie));
        else if (zombie) return;
        else if (tries < 6) this.later(10_000, "reports again after an error", life, () => this.report(grant, result, life, tries + 1, zombie));
        else this.drop();
      },
    );
  }
}

// The request did not get an answer: the server restarted, or the call failed.
class Lost extends Error {}
