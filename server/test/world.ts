// A factory on an in-process database, with fake ports and a virtual clock: the
// Durable Object's logic (server/do.ts) without workerd. Helpers drive a ticket
// along the straight path as core/test/fixture.ts does for `step`, but through
// `submit`, and keep the fake GitHub's PR in step with what was pushed.
import { createHash } from "node:crypto";
import type { AlertPort, Clock, GitHubPort } from "../../core/ports.ts";
import { fp, initial, reading, sha } from "../../core/test/fixture.ts";
import type {
  ChangedFile, EffectPayloads, EffectRow, EventKind, EventPayloads, FaultRow, GitHubGrant, JobKind, Observation, Sha, TicketId, Ts,
} from "../../core/types.ts";
import { Factory } from "../do.ts";
import type { ObjectBucket } from "../export.ts";
import type { Sql } from "../sql.ts";
import { load, type Answer, type Env } from "../store.ts";
import { SCHEMA, memory } from "./harness.ts";

export class VirtualClock implements Clock {
  t: Ts;
  constructor(t: Ts = 1_000_000) {
    this.t = t;
  }
  now(): Ts {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

// A promise the test resolves or rejects by hand.
export function gate<V = void>(): { promise: Promise<V>; open: (v: V) => void; fail: (e: Error) => void } {
  let open!: (v: V) => void;
  let fail!: (e: Error) => void;
  const promise = new Promise<V>((res, rej) => ((open = res), (fail = rej)));
  return { promise, open, fail };
}

type Method = keyof GitHubPort;

export class FakeGitHub implements GitHubPort {
  readonly calls: { method: Method; arg: unknown }[] = [];
  readonly prs = new Map<number, Observation>();
  main: EventPayloads["MainObserved"] = { main_sha: sha("m0"), ci: "pass" };
  readonly failures: Partial<Record<Method, number>> = {}; // calls to reject before the next succeeds
  readonly gates: Partial<Record<Method, Promise<void>>> = {}; // calls wait for this first
  loseMergeResponse = false; // GitHub merges, and the response never arrives
  branch: Omit<EventPayloads["BranchAnswered"], "ticket" | "observation"> | null = null; // the next updateBranch outcome
  mergeWithoutReading = false;

  count(m: Method): number {
    return this.calls.filter((c) => c.method === m).length;
  }

  private async enter(method: Method, arg: unknown): Promise<void> {
    this.calls.push({ method, arg });
    await this.gates[method];
    const n = this.failures[method] ?? 0;
    if (n > 0) {
      this.failures[method] = n - 1;
      throw new Error(`${method} failed`);
    }
  }

  pr(n: number): Observation {
    const o = this.prs.get(n);
    if (o === undefined) throw new Error(`no PR ${n}`);
    return o;
  }

  async observePr(n: number): Promise<Observation> {
    await this.enter("observePr", n);
    return structuredClone(this.pr(n));
  }

  async observeMain(): Promise<EventPayloads["MainObserved"]> {
    await this.enter("observeMain", null);
    return { ...this.main };
  }

  async mergePr(p: EffectPayloads["MergePr"], beforeWrite?: () => void) {
    await this.enter("mergePr", p); // the adapter's reading: a gate holds it
    beforeWrite?.();
    const o = this.pr(p.pr);
    if (o.head_sha !== p.sha || o.behind_by > 0) return { outcome: "refused" as const, merge_sha: null, observation: structuredClone(o) };
    const merged = { ...o, state: "closed" as const, merged: true, merge_sha: sha(`merge-${p.sha}`) };
    this.prs.set(p.pr, merged);
    if (this.loseMergeResponse) throw new Error("response lost");
    if (this.mergeWithoutReading) return { outcome: "error" as const, merge_sha: null, observation: null };
    return { outcome: "merged" as const, merge_sha: merged.merge_sha, observation: null };
  }

  async updateBranch(p: EffectPayloads["UpdateBranch"], beforeWrite?: () => void) {
    await this.enter("updateBranch", p); // the reading: a gate holds it
    beforeWrite?.();
    const o = this.pr(this.byBranch(p.ticket));
    const a = this.branch ?? { outcome: "updated" as const, sha: sha(`update-${p.head_sha}`) };
    if (a.outcome === "updated") this.prs.set(o.pr_number, { ...o, head_sha: a.sha!, behind_by: 0, main_sha: p.main_sha, ci: { sha: a.sha!, state: "pending", runs: [] } });
    return { ...a, observation: structuredClone(this.pr(o.pr_number)) };
  }

  // Each ticket's PR, as its build opened it.
  readonly prOf = new Map<TicketId, number>();

  private byBranch(ticket: TicketId): number {
    return this.prOf.get(ticket)!;
  }

  async rerunCi(p: EffectPayloads["RerunCi"]): Promise<void> {
    await this.enter("rerunCi", p);
  }

  // Review findings posted as comments, by review job. A second post of the same job's findings adds none (core/ports.ts).
  readonly comments = new Map<number, number>();
  loseStatusResponse = false; // GitHub posts, and the response never arrives

  async postStatus(p: EffectPayloads["PostStatus"]): Promise<void> {
    await this.enter("postStatus", p);
    if (p.review_job !== null && !this.comments.has(p.review_job)) this.comments.set(p.review_job, this.comments.size + 1);
    if (this.loseStatusResponse) await new Promise(() => undefined);
  }

  // The lines each head changes against each base, by `<base>..<head>`, as a review's findings are checked against them.
  readonly diffs = new Map<string, ChangedFile[]>();

  async changedLines(base: Sha, head: Sha): Promise<ChangedFile[]> {
    await this.enter("changedLines", `${base}..${head}`);
    const d = this.diffs.get(`${base}..${head}`);
    if (d === undefined) throw new Error(`no diff for ${base}..${head}`);
    return structuredClone(d);
  }

  // Each grant is a new token, which expires at `expires`.
  expires: Ts = 4_000_000;

  async mintToken(kind: JobKind): Promise<GitHubGrant> {
    await this.enter("mintToken", kind);
    return { token: `gh-${kind}-${this.count("mintToken")}`, expires: this.expires };
  }
}

// Main's files, by commit: each a path's text, with no entry for a path where the commit holds no file. A reading names the
// commit and the paths it asks for; a gate holds it, and `failures` readings reject before the next is answered.
export class FakeFiles {
  readonly at = new Map<Sha, Record<string, string>>();
  readonly calls: { sha: Sha; paths: string[] }[] = [];
  gate: Promise<void> | undefined;
  failures = 0;

  async read(commit: Sha, paths: readonly string[]): Promise<(string | null)[]> {
    this.calls.push({ sha: commit, paths: [...paths] });
    await this.gate;
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("files failed");
    }
    const tree = this.at.get(commit) ?? {};
    return paths.map((p) => (Object.hasOwn(tree, p) ? tree[p]! : null));
  }
}

// The alert channel. An issue per open fault, found by its title before another is opened (core/ports.ts).
export class FakeAlerts implements AlertPort {
  readonly sent: { fault: FaultRow; at: Ts }[] = [];
  readonly issues = new Map<string, { number: number; open: boolean }>(); // by title
  failures = 0;
  loseResponse = false; // the issue is written, and the response never arrives
  gate: Promise<void> | undefined; // calls wait for this before they write
  private next = 100;
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  calls = 0;

  async notify(fault: FaultRow): Promise<{ issue_number: number }> {
    this.calls += 1;
    await this.gate;
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("alert failed");
    }
    const title = `ALERT: ${fault.class} ${fault.subject}`;
    const open = this.issues.get(title);
    // The fault's own issue, else the open one with its title, else a new one.
    const issue = fault.issue_number !== null ? { number: fault.issue_number } : open !== undefined && open.open ? open : { number: this.next++ };
    this.issues.set(title, { number: issue.number, open: fault.resolved_seq === null });
    this.sent.push({ fault: structuredClone(fault), at: this.clock.now() });
    if (this.loseResponse) await new Promise(() => undefined);
    return { issue_number: issue.number };
  }

  async isClosed(issue_number: number): Promise<boolean> {
    for (const issue of this.issues.values()) {
      if (issue.number === issue_number) return !issue.open;
    }
    return false;
  }
}

export interface Logged {
  readonly seq: number;
  readonly ts: Ts;
  readonly kind: EventKind;
  readonly actor: string;
  readonly ticket_id: TicketId | null;
  readonly dedup: string | null;
  readonly payload: any;
  readonly actions: string[];
  readonly rejected: string | null;
}

export const ENV: Env = { config: initial().config, prompts: initial().prompts };

// Runner i's credential as the owner's client would make it, and the hash the server keeps.
export const credential = (i: number): string => `runner-${i}-test-credential`;
export const credentialHash = (i: number): string => createHash("sha256").update(credential(i)).digest("hex");

export class World {
  readonly clock = new VirtualClock();
  readonly github = new FakeGitHub();
  readonly files = new FakeFiles();
  readonly alerts = new FakeAlerts(this.clock);
  readonly alarms: Ts[] = [];
  // What an import reads from GitHub (server/import.ts RecoveryReads).
  readonly found = { refs: [] as { branch: string; pr: number | null }[], alerts: [] as { number: number; title: string }[] };
  readonly db: Sql;
  readonly commit: string | null;
  factory: Factory;

  constructor(db: Sql = memory(), commit: string | null = null) {
    this.db = db;
    this.commit = commit;
    this.factory = this.restart();
  }

  // A new Factory on the same database: what a restart of the Durable Object gives; with `bucket`, its export bound.
  restart(db: Sql = this.db, bucket?: ObjectBucket): Factory {
    this.factory = new Factory(db, {
      github: this.github, files: (at, paths) => this.files.read(at, paths), alerts: this.alerts, clock: this.clock, env: ENV, schema: SCHEMA, config_hash: "c".repeat(64), commit: this.commit,
      recovery: { factoryRefs: async () => this.found.refs, openAlerts: async () => this.found.alerts },
      ...(bucket === undefined ? {} : { export: { bucket } }),
    }, async (at) => void this.alarms.push(at));
    return this.factory;
  }

  async start(runners = 1): Promise<this> {
    await this.factory.start();
    for (let i = 1; i <= runners; i++) await this.send("RunnerRegistered", { name: `r${i}`, token_hash: credentialHash(i) });
    return this;
  }

  get state() {
    return load(this.db, ENV);
  }

  ticket(id: TicketId) {
    return this.state.tickets[id]!;
  }

  effects(): EffectRow[] {
    return this.db.exec("SELECT * FROM effects ORDER BY id").map((r) => ({ ...r, payload: JSON.parse(r.payload as string) }) as EffectRow);
  }

  effect(kind: EffectRow["kind"]): EffectRow[] {
    return this.effects().filter((e) => e.kind === kind);
  }

  events(kind?: EventKind): Logged[] {
    return this.db.exec("SELECT seq, ts, kind, actor, ticket_id, dedup, payload, actions, rejected FROM events ORDER BY seq")
      .map((r) => ({ ...r, payload: JSON.parse(r.payload as string), actions: JSON.parse(r.actions as string) }) as Logged)
      .filter((r) => kind === undefined || r.kind === kind);
  }

  async send<K extends EventKind>(kind: K, payload: EventPayloads[K], actor = "owner:leo"): Promise<Answer> {
    this.clock.advance(1000);
    return this.factory.submit({ ts: this.clock.now(), actor, ticket_id: null, dedup: null, kind, payload } as never);
  }

  // GitHub's PR as the ticket row knows it.
  sync(id: TicketId, over: Partial<Observation> = {}): Observation {
    const t = this.ticket(id);
    const o = { ...reading(this.state, t), main_sha: this.github.main.main_sha, ...over };
    this.github.prs.set(t.pr_number!, o);
    return o;
  }

  // One alarm, and the work it started, to the end.
  async alarm(): Promise<void> {
    await this.factory.alarm();
    await this.factory.settled();
  }

  async create(): Promise<TicketId> {
    await this.send("TicketCreated", { title: `t${this.state.next.ticket}`, body: "b" });
    return this.state.next.ticket - 1;
  }

  async approve(id: TicketId): Promise<Answer> {
    return this.send("Approved", { ticket: id, spec_hash: this.ticket(id).spec_hash });
  }

  // Who pushed each ticket's head: a review is leased by another runner (#279).
  readonly builders = new Map<TicketId, number>();

  // A runner that may review the ticket and did not build it, registered if there is none.
  async reviewer(id: TicketId): Promise<number> {
    const found = () => Object.values(this.state.runners).find((r) => r.enabled && r.can.includes("review") && r.id !== this.builders.get(id));
    if (found() === undefined) await this.send("RunnerRegistered", { name: "reviewer", token_hash: credentialHash(99) });
    return found()!.id;
  }

  // A review leased with no runner given goes to the reviewer; a build, to runner 1.
  async lease(id: TicketId, runner?: number): Promise<number> {
    const t = this.ticket(id);
    runner ??= this.state.jobs[t.job_id!]?.kind === "review" ? await this.reviewer(id) : 1;
    const token = this.state.factory.next_token;
    await this.send("LeaseGranted", { job: t.job_id!, runner, token, head_at_lease: t.head_sha, main_sha: this.state.factory.main_sha }, `runner:${runner}`);
    return token;
  }

  async push(id: TicketId, head: Sha = sha(`head-${id}`), over: Partial<Observation> = {}): Promise<void> {
    const t = this.ticket(id);
    const j = this.state.jobs[t.job_id!]!;
    const pr = over.pr_number ?? t.pr_number ?? 50 + id; // 50 + the ticket's id, as the fixture numbers them, unless given
    this.github.prOf.set(id, pr);
    const o: Observation = {
      ...reading(this.state, t), pr_number: pr, head_sha: head, behind_by: 0, diff_fp: fp(head), owner_lane: false,
      owner_review: null, main_sha: this.github.main.main_sha, ci: { sha: head, state: "pending", runs: [] }, ...over,
    };
    this.github.prs.set(pr, o);
    this.builders.set(id, j.runner_id!);
    await this.send("JobReported", {
      job: j.id, token: j.token!, runner: j.runner_id!, result: { pushed: head, pr_number: pr, failed_step: null, note: null, usage: null, leak: false }, observation: o, diff: null,
    }, `runner:${j.runner_id}`);
  }

  // Builds that fail until the work budget is spent: the ticket parks.
  async exhaust(id: TicketId, runner = 1): Promise<void> {
    while (this.ticket(id).phase === "build") {
      await this.lease(id, runner);
      const j = this.state.jobs[this.ticket(id).job_id!]!;
      await this.send("JobReported", {
        job: j.id, token: j.token!, runner, observation: null, diff: null,
        result: { pushed: null, pr_number: null, failed_step: "model", note: null, usage: null, leak: false },
      }, `runner:${runner}`);
    }
  }

  async ciPass(id: TicketId): Promise<void> {
    const t = this.ticket(id);
    await this.send("PrObserved", this.sync(id, { ci: { sha: t.head_sha!, state: "pass", runs: [id * 100] } }), "github");
  }

  async review(id: TicketId, verdict: "approve" | "changes" = "approve"): Promise<void> {
    const j = this.state.jobs[this.ticket(id).job_id!]!;
    await this.send("JobReported", {
      job: j.id, token: j.token!, runner: j.runner_id!, observation: null, diff: [{ path: "a.ts", lines: [1] }],
      result: { sha: j.head_at_lease!, verdict, findings: [{ path: "a.ts", line: 1, text: "x" }], failed_step: null, note: null, usage: null, leak: false },
    }, `runner:${j.runner_id}`);
  }

  // Approve, build, CI, review: the ticket waits in `merge` for the reading after its slot grant.
  async toMerge(id: TicketId): Promise<void> {
    await this.approve(id);
    await this.lease(id);
    await this.push(id);
    await this.ciPass(id);
    await this.lease(id);
    await this.review(id);
    this.sync(id);
  }

  // ...then the PR is read and the merge is requested: the MergePr is pending.
  async toMerging(id: TicketId): Promise<EffectRow> {
    await this.toMerge(id);
    await this.send("PrObserved", this.github.pr(50 + id), "github");
    return this.effect("MergePr").at(-1)!;
  }
}
