// Fake runners that speak the real RunnerApi HTTP protocol (issue #17).
// Models normal build/review work, crashes, stalls, zombies (late push and stale
// report), duplicate reports, and temporary model usage limits.
import {
  LEAK_NOTE, RUNNER_PROTOCOL, type BuildResult, type Hash, type HeartbeatReply, type LeaseGrant, type ReportReply, type ReportRequest,
  type ReviewResult, type RunnerId, type Sha, type TicketId, type Ts,
} from "../../core/types.ts";
import type { RunnerApi } from "../runner-api.ts";
import { injected, type SimGitHub } from "./github.ts";
import type { Rng } from "./rng.ts";
import type { Told } from "./stories.ts";

export interface ZombieGrant {
  grant: LeaseGrant;
  stalledAt: Ts; // 0 when the server already reported live=false
  pushed: boolean;
  reported: boolean;
}

export class SimRunner {
  readonly id: RunnerId;
  readonly name: string;
  readonly credential: string;
  private readonly rng: Rng;
  private readonly github: SimGitHub;
  private readonly configHash: Hash;

  limited = false;
  active: LeaseGrant | null = null;
  readonly zombies: ZombieGrant[] = [];
  lastReport: ReportRequest | null = null;
  private readonly granted = new Map<string, LeaseGrant>(); // every lease this runner was given, by job:token
  private readonly fetched = new Map<string, Sha>(); // the main each lease's clone fetched, by job:token
  private readonly dead = new Set<string>(); // job:token of leases this runner knows have ended
  private readonly ended = new Set<string>(); // job:token of leases already ended on the server (reported or live=false)
  readonly violations: string[] = []; // NoStaleAccept breaches seen from here; world.ts fails the step
  // Set by world during drain so runners finish cleanly without crashing/stalling.
  chaos = true;
  // Set once per seed when drain exercises edit-and-re-approve on an open PR so only that ticket runs BuildNoChange.
  noChangeTicket: TicketId | null = null;

  broken = false; // SimOptions.brokenBuilds (#259)
  doomed: TicketId | null = null; // a ticket whose builds fail until a fix for it has merged (#406)

  constructor(id: RunnerId, name: string, credential: string, rng: Rng, github: SimGitHub, configHash: Hash) {
    this.id = id;
    this.name = name;
    this.credential = credential;
    this.rng = rng;
    this.github = github;
    this.configHash = configHash;
  }

  private req(path: string, body: unknown): Request {
    return new Request(`http://sim${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.credential}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  // A POST to the runner API. An injected failure is a 500 to the runner: null. Any other
  // error, or an answer other than `ok`, is a server bug and fails the seed.
  private async post(api: RunnerApi, path: string, body: unknown, ok: readonly number[] = [200]): Promise<Response | null> {
    let res: Response;
    try {
      res = await api.handle(this.req(path, body));
    } catch (err) {
      injected(err);
      return null;
    }
    if (!ok.includes(res.status)) throw new Error(`sim runner ${this.name}: ${path} answered ${res.status} ${await res.text()}`);
    return res;
  }

  // Ask for a lease (or report limited/recovered). Call only when `limited` is true
  // or a queued job exists so long-poll does not block the single-threaded loop.
  async pollLease(api: RunnerApi): Promise<LeaseGrant | null> {
    if (this.active !== null) return null;
    const res = await this.post(api, "/runner/lease", { limited: this.limited, config_hash: this.configHash, protocol: RUNNER_PROTOCOL }, [200, 204]);
    if (res === null || res.status === 204) return null;
    const grant = (await res.json()) as LeaseGrant;
    this.granted.set(`${grant.job}:${grant.token}`, grant);
    // Taken at the grant, as the runner's clone does: main may still move during the build.
    this.fetched.set(`${grant.job}:${grant.token}`, this.github.mainSha);
    this.active = grant;
    return grant;
  }

  async heartbeat(api: RunnerApi): Promise<boolean> {
    if (this.active === null) return false;
    const res = await this.post(api, "/runner/heartbeat", { job: this.active.job, token: this.active.token });
    if (res === null) return false;
    const body = (await res.json()) as HeartbeatReply;
    if (!body.live) {
      this.dead.add(`${this.active.job}:${this.active.token}`);
      this.ended.add(`${this.active.job}:${this.active.token}`);
      if (this.chaos && this.rng.bool(0.35)) {
        this.zombies.push({ grant: this.active, stalledAt: 0, pushed: false, reported: false });
      }
      this.active = null;
      return false;
    }
    return true;
  }

  // Crash: drop the active lease without reporting so it expires on the server.
  crash(): boolean {
    if (this.active === null) return false;
    this.dead.add(`${this.active.job}:${this.active.token}`);
    this.active = null;
    return true;
  }

  // Stall: stop heartbeating and remember the grant as a zombie to return later.
  stall(now: Ts): boolean {
    if (this.active === null) return false;
    // Its zombie reports only once the lease's 120 seconds of silence are over (zombieAct): it is dead by then.
    this.dead.add(`${this.active.job}:${this.active.token}`);
    this.zombies.push({ grant: this.active, stalledAt: now, pushed: false, reported: false });
    this.active = null;
    return true;
  }

  // Complete the active job and POST /runner/report. A review reports what it is `told`, if it is (stories.ts); an
  // accepted build with a push is the fake's record of who built that head (OwnWork).
  async finish(api: RunnerApi, opts: { forceSuccess?: boolean; told?: Told } = {}): Promise<ReportReply | null> {
    if (this.active === null) return null;
    const grant = this.active;
    const result = grant.kind === "build"
      ? this.runBuild(grant, opts.forceSuccess ?? !this.chaos)
      : this.runReview(grant, opts.forceSuccess ?? !this.chaos, opts.told);
    const body: ReportRequest = { job: grant.job, token: grant.token, result };
    this.lastReport = body;
    this.active = null;
    const reply = await this.report(api, body);
    // A report refused as invalid leaves the lease live on the server, until its TTL (core/step.ts JobReported).
    if (reply !== null && (reply.accepted || reply.reason !== "invalid")) this.ended.add(`${grant.job}:${grant.token}`);
    if (reply?.accepted === true && "pushed" in result && result.pushed !== null) this.github.builtBy.set(result.pushed, this.id);
    return reply;
  }

  // A report, and if it was an honest approving review the factory accepted, the record of the diff it approved.
  private async report(api: RunnerApi, body: ReportRequest, honest = true): Promise<ReportReply | null> {
    const res = await this.post(api, "/runner/report", body);
    if (res === null) return null;
    const reply = (await res.json()) as ReportReply;
    // NoStaleAccept, by the runner's own knowledge: a lease it was told is gone, or left silent past its end.
    if (reply.accepted && this.dead.has(`${body.job}:${body.token}`)) {
      this.violations.push(`runner ${this.name}: a report on J${body.job} under the dead lease token ${body.token} was accepted`);
    }
    const r = body.result;
    const grant = this.granted.get(`${body.job}:${body.token}`);
    if (honest && reply.accepted && "verdict" in r && r.verdict === "approve" && grant !== undefined && r.sha === grant.head_at_lease) {
      const fp = this.github.fpOfHead.get(r.sha);
      if (fp !== undefined) this.github.acceptedApprovals.push({ job: body.job, diff_fp: fp });
    }
    return reply;
  }

  // S2: send a heartbeat for a lease already ended on the server (reported or live=false).
  async staleHeartbeat(api: RunnerApi): Promise<boolean> {
    if (this.ended.size === 0) return false;
    const key = this.rng.pick([...this.ended]);
    const [jobStr, tokenStr] = key.split(":");
    const job = Number(jobStr);
    const token = Number(tokenStr);
    const res = await this.post(api, "/runner/heartbeat", { job, token });
    if (res === null) return false;
    const body = (await res.json()) as HeartbeatReply;
    if (body.live) {
      this.violations.push(`runner ${this.name}: stale heartbeat accepted for job ${job} token ${token}`);
    }
    return true;
  }

  // Send a report for the active job with a stale/wrong token (tests server token verification).
  async sendBadTokenReport(api: RunnerApi): Promise<boolean> {
    if (this.active === null) return false;
    const grant = this.active;
    const result: BuildResult | ReviewResult = grant.kind === "build"
      ? { pushed: null, pr_number: null, failed_step: null, note: "bad token", usage: null, leak: false }
      : { sha: grant.head_at_lease ?? ("0".repeat(40) as Sha), verdict: "approve", findings: [], failed_step: null, note: "bad token", usage: null, leak: false };
    return (await this.report(api, { job: grant.job, token: grant.token + 999, result }, false)) !== null;
  }

  // Resend the last report to test duplicate / stale-token handling.
  async resendLastReport(api: RunnerApi): Promise<ReportReply | null> {
    if (this.lastReport === null) return null;
    return this.report(api, this.lastReport);
  }

  // A stalled/zombie runner wakes up late: either pushes to GitHub or, once its
  // lease TTL has elapsed, sends a stale report so rejection is exercised.
  async zombieAct(api: RunnerApi, now: Ts, leaseTtlMs: number): Promise<boolean> {
    if (this.zombies.length === 0) return false;
    const idx = this.rng.int(this.zombies.length);
    const z = this.zombies[idx]!;
    if (!z.pushed && z.grant.kind === "build" && this.rng.bool(0.5)) {
      z.pushed = true;
      const existingPr = z.grant.inputs.pr_number;
      const ownerLane = this.rng.bool(0.25);
      this.github.runnerPush(z.grant.inputs.ticket.id, z.grant.inputs.branch, {
        baseMainSha: this.baseOf(z.grant),
        ownerLane,
        existingPr,
      });
      return true;
    }
    if (!z.reported) {
      if (z.stalledAt !== 0 && now - z.stalledAt < leaseTtlMs) return false;
      // S2: stale heartbeat from a zombie whose lease is already dead or past its TTL.
      const hbRes = await this.post(api, "/runner/heartbeat", { job: z.grant.job, token: z.grant.token });
      if (hbRes !== null) {
        const hb = (await hbRes.json()) as HeartbeatReply;
        if (hb.live) {
          this.violations.push(`runner ${this.name}: stale heartbeat accepted for job ${z.grant.job} token ${z.grant.token}`);
        }
      }
      z.reported = true;
      this.zombies.splice(idx, 1);
      const result: BuildResult | ReviewResult = z.grant.kind === "build"
        ? { pushed: z.grant.head_at_lease, pr_number: z.grant.inputs.pr_number, failed_step: null, note: "zombie", usage: null, leak: false }
        : { sha: z.grant.head_at_lease ?? ("0".repeat(40) as Sha), verdict: "approve", findings: [], failed_step: null, note: "zombie", usage: null, leak: false };
      await this.report(api, { job: z.grant.job, token: z.grant.token, result });
      return true;
    }
    this.zombies.splice(idx, 1);
    return false;
  }

  // The main a build starts from (a first build) or merges (a conflict build): the one its clone fetched, as
  // runner/job.ts does. FreshBase: never older than main when the lease's token was made. Any other rebuild
  // starts from the ticket's own head, by design, and is not checked.
  private baseOf(grant: LeaseGrant): Sha {
    if (grant.inputs.pr_number !== null && grant.inputs.context.cause !== "conflict") return grant.main_sha;
    const base = this.fetched.get(`${grant.job}:${grant.token}`)!;
    const atGrant = this.github.mainAtToken.get(grant.github.token);
    const history = this.github.mainHistory;
    if (atGrant !== undefined && history.indexOf(base) < history.indexOf(atGrant)) {
      this.github.staleBases.push(`J${grant.job} (token ${grant.token}) built on ${base}, older than main ${atGrant} at its grant`);
    }
    return base;
  }

  private runBuild(grant: LeaseGrant, forceSuccess: boolean): BuildResult {
    const base = this.baseOf(grant);
    if (this.noChangeTicket === grant.inputs.ticket.id && grant.inputs.pr_number !== null) {
      this.noChangeTicket = null;
      return { pushed: null, pr_number: null, failed_step: null, note: "no change", usage: null, leak: false };
    }
    // A broken factory (#259): every build in the chaos fails on the environment.
    if (grant.inputs.ticket.id === this.doomed) {
      return { pushed: null, pr_number: null, failed_step: "model", note: "sim doomed build", usage: null, leak: false };
    }
    if (this.broken && !forceSuccess) {
      return { pushed: null, pr_number: null, failed_step: "clone", note: "clone: git fetch failed", usage: null, leak: false };
    }
    if (!forceSuccess) {
      const r = this.rng.next();
      if (r < 0.10) {
        return { pushed: null, pr_number: null, failed_step: null, note: "no change", usage: null, leak: false };
      }
      if (r < 0.12) {
        // The runner found the model token in the session's output (#116): the server raises token-leak.
        return { pushed: null, pr_number: grant.inputs.pr_number, failed_step: "model", note: LEAK_NOTE, usage: null, leak: true };
      }
      if (r < 0.22) {
        return { pushed: null, pr_number: null, failed_step: "model", note: "sim model fail", usage: null, leak: false };
      }
      if (r < 0.34) {
        const step = this.rng.pick(["clone", "push", "account"] as const);
        return { pushed: null, pr_number: null, failed_step: step, note: `sim ${step} env fail`, usage: null, leak: false };
      }
      if (r < 0.36) {
        return { pushed: null, pr_number: null, failed_step: "workflow", note: "sim workflow push refused", usage: null, leak: false };
      }
    }
    const ownerLane = !forceSuccess && this.rng.bool(0.25);
    const { pr_number, head_sha } = this.github.runnerPush(grant.inputs.ticket.id, grant.inputs.branch, {
      baseMainSha: base,
      ownerLane,
      existingPr: grant.inputs.pr_number,
    });
    return {
      pushed: head_sha,
      pr_number,
      failed_step: null,
      note: null,
      usage: { input: 100, output: 50, cache_read: 0, cache_write: 0, turns: 1 },
      leak: false,
    };
  }

  private runReview(grant: LeaseGrant, forceSuccess: boolean, told?: Told): ReviewResult {
    const sha = grant.head_at_lease!;
    if (told === "leak") return { sha, verdict: null, findings: [], failed_step: "model", note: LEAK_NOTE, usage: null, leak: true };
    if (told === "changes") {
      return { sha, verdict: "changes", findings: [{ path: "src/a.ts", line: 2, text: "sim review finding" }], failed_step: null, note: null, usage: { input: 80, output: 40, cache_read: 0, cache_write: 0, turns: 1 }, leak: false };
    }
    if (!forceSuccess && told === undefined) {
      const r = this.rng.next();
      if (r < 0.02) {
        return { sha, verdict: null, findings: [], failed_step: "model", note: LEAK_NOTE, usage: null, leak: true };
      }
      if (r < 0.14) {
        const step = this.rng.pick(["clone", "model", "account"] as const);
        return { sha, verdict: null, findings: [], failed_step: step, note: `sim review ${step}`, usage: null, leak: false };
      }
      if (r < 0.24) {
        // Stale-head review report: runner reports a verdict for a different SHA than head_at_lease.
        const wrongSha = `${sha.slice(0, 39)}${sha.endsWith("0") ? "1" : "0"}` as Sha;
        return {
          sha: wrongSha,
          verdict: "approve",
          findings: [],
          failed_step: null,
          note: "stale head",
          usage: { input: 80, output: 20, cache_read: 0, cache_write: 0, turns: 1 },
          leak: false,
        };
      }
      if (r < 0.48) {
        return {
          sha,
          verdict: "changes",
          findings: [{ path: "src/a.ts", line: 2, text: "sim review finding" }],
          failed_step: null,
          note: null,
          usage: { input: 80, output: 40, cache_read: 0, cache_write: 0, turns: 1 },
          leak: false,
        };
      }
    }
    return {
      sha,
      verdict: "approve",
      findings: [],
      failed_step: null,
      note: null,
      usage: { input: 80, output: 20, cache_read: 0, cache_write: 0, turns: 1 },
      leak: false,
    };
  }
}
