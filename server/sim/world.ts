// The simulation: the whole server in one process against a fake GitHub
// (server/sim/github.ts), fake runners (server/sim/runner.ts), and a virtual
// clock. A seeded scheduler picks what happens next: owner commands, runner
// steps, GitHub's answers and other people's pushes, closes and merges, the
// alarm, and server restarts, between any two steps. Nothing reads the real
// clock, starts a real timer or touches the network, so a seed is a complete
// reproduction (design §13.3).
//
// A run has two parts. For CHAOS_MS everything may go wrong. Then the world turns
// quiet as the spec's fairness asks (spec/Ticket.tla, Spec): jobs, CI and GitHub
// answer, other people stop, main is fixed, and the owner only resumes a halted
// factory. Every ticket must then come to rest.
import { createHash } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { prng, type Rng } from "../../core/test/events.ts";
import * as T from "../../core/ticket.ts";
import type { FactoryRow, TicketRow, Ts } from "../../core/types.ts";
import { Factory } from "../do.ts";
import { owner, type OwnerAuth } from "../owner.ts";
import { RunnerApi } from "../runner-api.ts";
import { nodeSql, type Sql } from "../sql.ts";
import { factoryRow } from "../store.ts";
import { SCHEMA } from "../test/harness.ts";
import { ENV, FakeAlerts, VirtualClock, credential, credentialHash } from "../test/world.ts";
import { Checker, rebuilt, unsettled, type Truth } from "./check.ts";
import { CallFailed, SimGitHub, type Net } from "./github.ts";
import { SimRunner } from "./runner.ts";

const MIN = 60_000;
export const CHAOS_MS = 2 * 60 * MIN;
export const QUIET_MS = 48 * 60 * MIN;
export const MAX_STEPS = 60_000;
const RUNNERS = 2;
const TICKETS = 4;

// The 36 actions of spec/Ticket.tla: core/ticket.ts exports one function for each, and Init.
export const TICKET_ACTIONS: readonly string[] = Object.keys(T).filter((k) => k !== "Init" && typeof (T as Record<string, unknown>)[k] === "function");

// Web Crypto's digest finishes on a thread pool, in its own time: the order of two
// requests' digests would depend on it. Here it answers at once, with the same bytes.
const subtle = globalThis.crypto.subtle as unknown as { digest: (alg: unknown, data: ArrayBufferView | ArrayBuffer) => Promise<ArrayBuffer> };
subtle.digest = async (_alg, data) => {
  const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
  const d = createHash("sha256").update(bytes).digest();
  return d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer;
};

const OWNER_TOKEN = "sim-owner-token";
const AUTH: OwnerAuth = {
  access: { issuer: "https://sim.invalid", audience: "sim", email: "owner@sim.invalid", keys: async () => [] },
  token_hash: createHash("sha256").update(OWNER_TOKEN).digest("hex"),
};

export interface Outcome {
  readonly seed: number;
  readonly steps: number;
  readonly failure: { readonly step: number; readonly at: Ts; readonly messages: readonly string[]; readonly trail: readonly string[] } | null;
  readonly actions: ReadonlyMap<string, number>;
  readonly restarts: { readonly all: number; readonly pending: number; readonly running: number };
}

interface Scheduled {
  readonly at: Ts;
  readonly n: number;
  readonly label: string;
  readonly fn: () => void;
}

// An in-memory database that compiles each statement once: the server's queries are few, and run thousands of times.
function memory(): Sql {
  const db = new DatabaseSync(":memory:");
  const prepare = db.prepare.bind(db);
  const cache = new Map<string, StatementSync>();
  db.prepare = (q: string) => cache.get(q) ?? cache.set(q, prepare(q)).get(q)!;
  return nodeSql(db);
}

// A request that got no answer: the server restarted, or threw.
class Dropped extends Error {}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export class World implements Net, Truth {
  readonly seed: number;
  readonly rng: Rng;
  readonly clock = new VirtualClock(1_000_000);
  readonly db: Sql = memory();
  readonly github: SimGitHub;
  readonly alerts = new FakeAlerts(this.clock);
  readonly approvals: { job: number; diff: string }[] = [];
  readonly interrupted = new Map<number, number>(); // effect -> its attempts a restart cut short
  readonly runners: SimRunner[] = [];
  factory!: Factory;
  private api!: RunnerApi;
  private gen = 0; // the server's life: bumped by each restart
  private queue: Scheduled[] = [];
  private n = 0;
  private alarmAt: Ts | null = null;
  private outageUntil: Ts = 0;
  private readonly approvedText = new Map<number, boolean>();
  private readonly inflight = new Set<(err: Error) => void>(); // requests to the server awaiting an answer
  private readonly problems: string[] = [];
  private readonly trail: string[] = [];
  private keys = 0;
  private started: FactoryRow | null = null;
  private restarts = { all: 0, pending: 0, running: 0 };

  constructor(seed: number) {
    this.seed = seed;
    this.rng = prng(seed);
    this.github = new SimGitHub(this, () => factoryRow(this.db).halted);
  }

  now(): Ts {
    return this.clock.now();
  }

  quiet(): boolean {
    return this.now() >= this.clock0 + CHAOS_MS;
  }

  private readonly clock0 = this.clock.now();

  after(ms: number, label: string, fn: () => void): void {
    this.queue.push({ at: this.now() + Math.max(0, ms), n: this.n++, label, fn });
  }

  // A problem the world found outside the checks: an error the server threw, a refused request it should not have.
  broken(msg: string): void {
    this.problems.push(msg);
  }

  current(ticket: number): boolean {
    return this.approvedText.get(ticket) ?? false;
  }

  approved(job: number, diff: string): void {
    this.approvals.push({ job, diff });
  }

  // ------------------------------------------------------------ the network

  call<V>(name: string, run: () => V): Promise<V> {
    const gen = this.gen;
    const g = this.rng;
    const down = this.now() < this.outageUntil;
    const fate = this.quiet() ? "ok" : down ? "before" : g.weighted([[90, "ok"], [4, "before"], [3, "lost"], [3, "hang"]] as [number, string][]);
    // A call that hangs settles at its deadline, failed: it reached GitHub or it did not.
    const [delay, end] = fate === "hang" ? [60_000, g.chance(0.5) ? "before" : "lost"] : [g.int(3000), fate];
    return new Promise<V>((resolve, reject) => {
      this.after(delay, `GitHub answers ${name}`, () => {
        const live = gen === this.gen; // a call from before a restart reaches GitHub, and its answer no one
        if (end === "before") return live ? reject(new CallFailed(`${name} failed`)) : undefined;
        let v: V;
        try {
          v = run();
        } catch (err) {
          return live ? reject(err) : undefined;
        }
        if (end === "lost") return live ? reject(new CallFailed(`${name}: the answer was lost`)) : undefined;
        if (live) resolve(v);
      });
    });
  }

  // A request to the Worker. A restart drops it unanswered, as a lost connection. An
  // error the server throws is a 500 to the runner; one that is not GitHub failing is a problem.
  post(runner: number, path: string, body: unknown): Promise<Response> {
    const req = new Request(`https://factory.sim${path}`, {
      method: "POST", headers: { authorization: `Bearer ${credential(runner)}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return this.request(() => this.api.handle(req), `r${runner} ${path}`);
  }

  private request(send: () => Promise<Response>, what: string): Promise<Response> {
    const gen = this.gen;
    return new Promise<Response>((resolve, reject) => {
      const drop = (err: Error) => reject(err);
      this.inflight.add(drop);
      send().then(
        (res) => {
          this.inflight.delete(drop);
          if (gen === this.gen) resolve(res);
        },
        (err: unknown) => {
          this.inflight.delete(drop);
          if (!(err instanceof CallFailed)) this.broken(`${what} threw: ${(err as Error)?.stack ?? String(err)}`);
          if (gen === this.gen) reject(new Dropped(`${what}: no answer`));
        },
      );
    });
  }

  // ------------------------------------------------------------ the server

  private boot(): void {
    const gen = ++this.gen;
    this.alarmAt = null;
    this.factory = new Factory(this.db, {
      github: this.github, alerts: this.alerts, clock: this.clock, env: ENV, schema: SCHEMA, config_hash: "c".repeat(64),
    }, async (at) => {
      if (gen === this.gen) this.alarmAt = at;
    });
    this.api = new RunnerApi(this.factory);
    this.factory.start().catch((err: unknown) => this.broken(`start threw: ${String(err)}`));
  }

  // The Durable Object is evicted and starts again on the same storage. Calls in flight
  // still reach GitHub; their answers, and the answers to requests in flight, are lost.
  private restart(): void {
    const states = this.db.exec("SELECT state FROM effects WHERE state IN ('pending', 'running')").map((r) => r.state);
    for (const r of this.db.exec("SELECT id FROM effects WHERE state = 'running'")) this.interrupted.set(r.id as number, (this.interrupted.get(r.id as number) ?? 0) + 1);
    this.restarts = {
      all: this.restarts.all + 1,
      pending: this.restarts.pending + Number(states.includes("pending")),
      running: this.restarts.running + Number(states.includes("running")),
    };
    for (const drop of [...this.inflight]) drop(new Dropped("connection lost"));
    this.inflight.clear();
    this.boot();
  }

  private alarm(): void {
    this.alarmAt = null;
    this.factory.alarm().catch((err: unknown) => {
      const errors = err instanceof AggregateError ? err.errors : [err];
      for (const e of errors) this.broken(`alarm: ${(e as Error)?.stack ?? String(e)}`);
    });
  }

  // ------------------------------------------------------------ the owner

  private async command(method: string, path: string, body: unknown = {}, again = false): Promise<{ status: number; json: any }> {
    const key = `k${++this.keys}`;
    const send = () => this.request(() => owner(this.factory, AUTH, new Request(`https://factory.sim${path}`, {
      method, headers: { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": key, "content-type": "application/json" },
      ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
    })), `owner ${method} ${path}`);
    const res = await send();
    const out = { status: res.status, json: await res.json() };
    if (again) {
      const res2 = await send();
      const second = { status: res2.status, json: await res2.json() };
      if (JSON.stringify(second) !== JSON.stringify(out)) this.broken(`owner ${path}: the same Idempotency-Key was answered ${JSON.stringify(out)} then ${JSON.stringify(second)}`);
    }
    if (out.status >= 500 || out.status === 400 || out.status === 401) this.broken(`owner ${method} ${path}: ${out.status} ${JSON.stringify(out.json)}`);
    return out;
  }

  private async ownerActs(): Promise<void> {
    const g = this.rng;
    const tickets = (await this.command("GET", "/tickets")).json.tickets as TicketRow[];
    const f = (await this.command("GET", "/factory")).json.factory as FactoryRow;
    const quiet = this.quiet();
    if (f.halted) {
      // The owner resumes once main is green again, or at random while it is not.
      const mainOk = !this.github.red.get(this.github.main);
      if (f.halt_reason !== "invariant" && (mainOk ? g.chance(quiet ? 1 : 0.7) : !quiet && g.chance(0.15))) await this.command("POST", "/factory/resume");
      if (quiet) return;
    }
    if (quiet) return;
    const rest = tickets.filter((t) => ["idle", "hold", "parked"].includes(t.phase) && !t.archived);
    const live = tickets.filter((t) => t.phase !== "merged");
    const pick = <V>(xs: V[]): V | undefined => (xs.length === 0 ? undefined : g.pick(xs));
    const again = g.chance(0.05);
    const choice = g.weighted<string>([
      [live.length < TICKETS ? 4 : 0, "create"], [rest.length > 0 ? 8 : 0, "approve"], [1, "edit"], [1, "stop"],
      [f.halted ? 0 : 0.4, "halt"], [0.6, "ack"], [0.4, "archive"], [0.3, "stale"],
    ]);
    switch (choice) {
      case "create": {
        await this.command("POST", "/tickets", { title: `ticket ${this.keys}`, body: "do the thing" }, again);
        break;
      }
      case "approve":
      case "stale": {
        const t = choice === "approve" ? pick(rest) : pick(tickets);
        if (t === undefined) break;
        const hash = choice === "approve" ? t.spec_hash : "0".repeat(64);
        const r = await this.command("POST", `/tickets/${t.id}/approve`, { spec_hash: hash }, again);
        if (r.status === 200) this.approvedText.set(t.id, true);
        break;
      }
      case "edit": {
        const t = pick(live);
        if (t === undefined) break;
        const r = await this.command("PUT", `/tickets/${t.id}`, { version: t.version, title: t.title, body: `${t.body}!` }, again);
        if (r.status === 200) this.approvedText.set(t.id, false);
        break;
      }
      case "stop": {
        const t = pick(live.filter((x) => x.approved));
        if (t === undefined) break;
        const r = await this.command("POST", `/tickets/${t.id}/stop`, {}, again);
        if (r.status === 200) this.approvedText.set(t.id, false);
        break;
      }
      case "halt":
        await this.command("POST", "/factory/halt", { note: null }, again);
        break;
      case "ack": {
        const faults = (await this.command("GET", "/faults")).json.faults as { id: number; acked_seq: number | null }[];
        const open = pick(faults.filter((x) => x.acked_seq === null));
        if (open !== undefined) await this.command("POST", `/faults/${open.id}/ack`, {}, again);
        break;
      }
      case "archive": {
        const t = pick(tickets.filter((x) => (x.phase === "merged" || x.phase === "parked") && !x.archived));
        if (t !== undefined) await this.command("POST", `/tickets/${t.id}/archive`, {}, again);
        break;
      }
    }
  }

  // ------------------------------------------------------------ other people

  private othersAct(): void {
    const g = this.rng;
    const gh = this.github;
    const open = [...gh.prs.values()].filter((p) => p.open);
    const lane = open.filter((p) => gh.commits.get(p.head)!.ownerLane);
    const reviewed = lane.filter((p) => p.ownerReview !== null);
    const choice = g.weighted<string>([
      [open.length > 0 ? 2 : 0, "push"], [open.length > 0 ? 0.6 : 0, "close"], [open.length > 0 ? 0.3 : 0, "merge"], [3, "main"],
      [lane.length > 0 ? 6 : 0, "owner-approves"], [reviewed.length > 0 ? 3 : 0, "owner-revokes"], [0.6, "outage"],
    ]);
    const pr = () => g.pick(open);
    switch (choice) {
      case "push": return gh.otherPush(pr());
      case "close": return gh.close(pr());
      case "merge": return gh.mergeOutside(pr());
      case "main": {
        gh.advanceMain(g.chance(0.2));
        return;
      }
      case "owner-approves": return gh.ownerApproves(g.pick(lane));
      case "owner-revokes": return gh.ownerRevokes(g.pick(reviewed));
      case "outage": {
        this.outageUntil = this.now() + g.int(20 * MIN) + 5 * MIN;
        this.alerts.failures = 1_000_000;
        this.after(this.outageUntil - this.now(), "GitHub is back", () => (this.alerts.failures = 0));
        return;
      }
    }
  }

  // The owner reviews owner-lane PRs and main is fixed, quiet or not.
  private upkeep(): void {
    const gh = this.github;
    if (gh.red.get(gh.main) && this.rng.chance(this.quiet() ? 1 : 0.3)) gh.advanceMain(false);
    if (this.quiet()) {
      for (const p of gh.prs.values()) if (p.open && gh.commits.get(p.head)!.ownerLane && p.ownerReview === null) gh.ownerApproves(p);
    }
  }

  // ------------------------------------------------------------ the run

  private every(label: string, lo: number, hi: number, fn: () => void, onlyChaos: boolean): void {
    this.after(lo + this.rng.int(hi - lo), label, () => {
      if (!(onlyChaos && this.quiet())) fn();
      this.every(label, lo, hi, fn, onlyChaos);
    });
  }

  private next(): Scheduled | null {
    const alarm = this.alarmAt;
    let best = -1;
    for (let i = 0; i < this.queue.length; i++) {
      const e = this.queue[i]!;
      const b = this.queue[best];
      if (b === undefined || e.at < b.at || (e.at === b.at && e.n < b.n)) best = i;
    }
    const e = this.queue[best];
    if (alarm !== null && (e === undefined || alarm <= e.at)) return { at: alarm, n: -1, label: "alarm", fn: () => this.alarm() };
    if (e === undefined) return null;
    this.queue.splice(best, 1);
    return e;
  }

  async run(): Promise<Outcome> {
    this.boot();
    await tick();
    this.started = factoryRow(this.db);
    const check = new Checker(this.db, ENV);
    for (let i = 1; i <= RUNNERS; i++) await this.command("POST", "/runners", { name: `r${i}`, token_hash: credentialHash(i) });
    for (let i = 1; i <= RUNNERS; i++) {
      const r = new SimRunner(i, this);
      this.runners.push(r);
      r.start();
    }
    this.every("the owner acts", 20_000, 5 * MIN, () => void this.ownerActs().catch((err) => err instanceof Dropped || this.broken(`owner: ${String(err)}`)), false);
    this.every("other people act", MIN, 15 * MIN, () => this.othersAct(), true);
    this.every("upkeep", 5 * MIN, 20 * MIN, () => this.upkeep(), false);
    this.every("the server restarts", 5 * MIN, 40 * MIN, () => this.restart(), true);
    const end = this.clock0 + CHAOS_MS + QUIET_MS;
    let steps = 0;
    let fail: Outcome["failure"] = null;
    const stop = (messages: string[]) => (fail = { step: steps, at: this.now() - this.clock0, messages, trail: this.trail.slice(-40) });
    while (fail === null) {
      const e = this.next();
      if (e === null) break;
      if (e.at > this.now()) this.clock.advance(e.at - this.now());
      steps++;
      this.trail.push(`${steps} +${Math.round((this.now() - this.clock0) / 1000)}s ${e.label}`);
      if (this.trail.length > 200) this.trail.splice(0, 100);
      e.fn();
      await tick();
      // A crash right after this step: after a commit and before its effects, or in the middle of one.
      if (!this.quiet() && this.rng.chance(0.01)) {
        this.trail.push(`${steps} restart after the step`);
        this.restart();
        await tick();
      }
      const found = [...this.problems.splice(0), ...check.step(this)];
      if (found.length > 0) stop(found);
      else if (steps >= MAX_STEPS) stop([`no end after ${MAX_STEPS} steps`]);
      else if (this.quiet() && unsettled(this.db).length === 0) break;
      else if (this.now() >= end) stop([`not settled ${QUIET_MS / MIN} minutes after the world turned quiet: ${JSON.stringify(unsettled(this.db))}`]);
    }
    if (fail === null) {
      const found = [...unsettled(this.db).map((t) => `T${t.id} is ${t.phase}: not at rest, and the factory is not halted`), ...rebuilt(this.db, ENV, this.started!)];
      if (found.length > 0) stop(found);
    }
    return { seed: this.seed, steps, failure: fail, actions: this.actions(), restarts: this.restarts };
  }

  // How often each Ticket action fired in this run.
  private actions(): Map<string, number> {
    const counts = new Map<string, number>(TICKET_ACTIONS.map((a) => [a, 0]));
    for (const r of this.db.exec("SELECT actions FROM events WHERE rejected IS NULL")) {
      for (const a of JSON.parse(r.actions as string) as string[]) if (counts.has(a)) counts.set(a, counts.get(a)! + 1);
    }
    return counts;
  }
}

export const simulate = (seed: number): Promise<Outcome> => new World(seed).run();
