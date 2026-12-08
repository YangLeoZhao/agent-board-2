// The Durable Object: the single writer. Events go in one at a time through
// `apply`; the alarm notices what time has made due (design §3.5, §3.8, §3.11,
// §3.12) and turns it into ordinary events. Timers decide when something is
// noticed, never what happens: a timer offers an event to `apply`, and writes no
// ticket, job or factory row itself.
//
// All time comes from the Clock. The columns written here outside `step` are
// store.ts's UNLOGGED: `factory.tick_at`, the heartbeat's `jobs.expires_at`, and
// `runners.last_seen_at`.
import type { AlertPort, Clock, GitHubPort } from "../core/ports.ts";
import type { EventPayloads, Hash, JobId, JobRow, RunnerId, TicketId, TicketRow, Ts } from "../core/types.ts";
import { WAITING, carryOut, dueEffects, notify, type Ctx } from "./effects.ts";
import { alertDue, faultEvents, type Tables } from "./faults.ts";
import { Observer } from "./observer.ts";
import { durableSql, type DurableStorage, type Sql } from "./sql.ts";
import { apply, init, load, type Answer, type Env, type Incoming } from "./store.ts";

// The alarm runs at least this often.
export const ALARM_MS = 15_000;
// A lease ends at this long past its job's wall-clock limit, whatever the heartbeats say (§3.5).
export const HARD_LIMIT_GRACE_MS = 300_000;

export interface Wiring {
  readonly github: GitHubPort;
  readonly alerts: AlertPort;
  readonly clock: Clock;
  readonly env: Env;
  readonly schema: string; // server/schema.sql
  readonly config_hash: Hash;
}

// The lease's end: 120 seconds of silence, or the hard limit.
export const deadline = (j: JobRow): Ts =>
  Math.min(j.expires_at!, j.leased_at! + j.inputs.limits.wall_s * 1000 + HARD_LIMIT_GRACE_MS);

export class Factory {
  readonly x: Ctx;
  private readonly schema: string;
  private readonly config_hash: Hash;
  private readonly setAlarm: (at: Ts) => Promise<void>;
  private readonly observer: Observer;

  constructor(db: Sql, w: Wiring, setAlarm: (at: Ts) => Promise<void>) {
    this.x = { db, env: w.env, github: w.github, alerts: w.alerts, clock: w.clock };
    this.schema = w.schema;
    this.config_hash = w.config_hash;
    this.setAlarm = setAlarm;
    this.observer = new Observer(this.x);
  }

  private now(): Ts {
    return this.x.clock.now();
  }

  // On every start: a new database gets the schema, and an effect that was running when the server stopped is carried out again.
  async start(): Promise<void> {
    const { db } = this.x;
    if (db.exec("SELECT name FROM sqlite_master WHERE name = 'factory'").length === 0) {
      init(db, this.schema, {
        id: 1, halted: false, halt_reason: null, halt_seq: null, main_sha: null, main_seen_at: null, baseline_sha: null,
        baseline: "unknown", next_token: 1, config_hash: this.config_hash, tick_at: this.now(),
      });
    }
    db.exec("UPDATE effects SET state = 'pending' WHERE state = 'running'");
    await this.schedule();
  }

  // One event from outside: an owner command, a runner's message, a webhook's reading.
  async submit(e: Incoming): Promise<Answer> {
    this.expireLeases(); // a report that arrives after its lease ended, before the alarm, is stale
    const answer = apply(this.x.db, this.x.env, e);
    await this.schedule();
    return answer;
  }

  // A runner's heartbeat on its lease. False when the lease is not live: the runner kills its sandbox.
  heartbeat(job: JobId, token: number): boolean {
    const now = this.now();
    const j = load(this.x.db, this.x.env).jobs[job];
    if (j === undefined || j.state !== "leased" || j.token !== token || now >= deadline(j)) return false;
    this.x.db.exec("UPDATE jobs SET expires_at = ? WHERE id = ?", [now + this.x.env.config.timers.lease_ttl_s * 1000, job]);
    this.seen(j.runner_id!);
    return true;
  }

  // A runner asked for work or heartbeat.
  seen(runner: RunnerId): void {
    this.x.db.exec("UPDATE runners SET last_seen_at = ? WHERE id = ?", [this.now(), runner]);
  }

  // A timer's event. Each is offered only when step's guards for it hold.
  private offer<K extends "LeaseExpired" | "CiTimedOut" | "FaultRaised" | "FaultResolved">(kind: K, payload: EventPayloads[K], ticket: TicketId | null): void {
    apply(this.x.db, this.x.env, { ts: this.now(), actor: "timer", ticket_id: ticket, dedup: null, kind, payload } as Incoming);
  }

  private expireLeases(): void {
    const now = this.now();
    for (const j of Object.values(load(this.x.db, this.x.env).jobs)) {
      if (j.state === "leased" && now >= deadline(j)) this.offer("LeaseExpired", { job: j.id, token: j.token! }, j.ticket_id);
    }
  }

  // CI pending on the same head for ci_timeout_s is an error, once a fresh reading
  // shows it still pending. If the PR cannot be read, the timeout waits for a reading.
  private async ciTimeouts(now: Ts): Promise<void> {
    const timeout = this.x.env.config.timers.ci_timeout_s * 1000;
    const due = (t: TicketRow) => t.ci === "pending" && now - t.ci_since! >= timeout;
    for (const t0 of Object.values(load(this.x.db, this.x.env).tickets).filter(due)) {
      if (!this.observer.mayRead(t0, now) || !(await this.observer.readPr(t0, now))) continue;
      const t = load(this.x.db, this.x.env).tickets[t0.id]!;
      if (due(t)) this.offer("CiTimedOut", { ticket: t.id, head_sha: t.head_sha! }, t.id); // a moved head restarted ci_since
    }
  }

  // Carries out the due effects, and any that become due while others are still out:
  // an effect whose call is slow holds up no other.
  private async effects(work: Promise<unknown>): Promise<void> {
    const out = new Set<Promise<void>>();
    const start = (): void => {
      for (const e of dueEffects(this.x.db, this.now())) {
        const p: Promise<void> = carryOut(this.x, e).finally(() => (out.delete(p), start()));
        p.catch(() => undefined); // its failure is raised where it is awaited, below
        out.add(p);
      }
    };
    start();
    await work.then(start);
    while (out.size > 0) await Promise.race(out);
  }

  async alarm(): Promise<void> {
    const { db, env } = this.x;
    const now = this.now();
    this.expireLeases();
    await this.ciTimeouts(now);
    await this.effects(Promise.all([
      this.observer.observe(now),
      ...this.dueAlerts(now).map((id) => notify(this.x, id).catch(() => undefined)), // tried again at the next alarm
    ]));
    for (const e of faultEvents(this.tables(), this.now(), env.config.timers)) this.offer(e.kind, e.payload as never, null);
    db.exec("UPDATE factory SET tick_at = ? WHERE id = 1", [this.now()]);
    await this.schedule();
  }

  private eventTs(seq: number): Ts {
    return this.x.db.exec("SELECT ts FROM events WHERE seq = ?", [seq])[0]!.ts as Ts;
  }

  // Each open fault's next repeat alert.
  private alerts(): [number, Ts][] {
    const repeat = this.x.env.config.alerts.repeat_s;
    return Object.values(load(this.x.db, this.x.env).faults).flatMap((f) => {
      const at = alertDue(f, this.eventTs(f.raised_seq), repeat);
      return at === null ? [] : [[f.id, at] as [number, Ts]];
    });
  }

  private dueAlerts(now: Ts): number[] {
    return this.alerts().filter(([, at]) => at <= now).map(([id]) => id);
  }

  private tables(): Tables {
    const { db, env } = this.x;
    const s = load(db, env);
    const last = db.exec("SELECT ticket_id, MAX(seq) AS seq, ts FROM events WHERE rejected IS NULL AND ticket_id IS NOT NULL GROUP BY ticket_id");
    const inv = db.exec("SELECT payload FROM events WHERE kind = 'InvariantViolated' ORDER BY seq DESC LIMIT 1")[0];
    return {
      factory: s.factory,
      tickets: Object.values(s.tickets),
      jobs: Object.values(s.jobs),
      runners: Object.values(s.runners),
      faults: Object.values(s.faults),
      effects: db.exec("SELECT * FROM effects WHERE state = 'failed' ORDER BY id").map((r) => ({ ...r, payload: JSON.parse(r.payload as string) }) as never),
      ts: (seq) => this.eventTs(seq),
      lastEvent: new Map(last.map((r) => [r.ticket_id as TicketId, { seq: r.seq as number, ts: r.ts as Ts }])),
      invariant: inv === undefined ? null : JSON.parse(inv.payload as string),
    };
  }

  // The next alarm: the earliest due effect, lease end, PR reading, main reading,
  // CI timeout or repeat alert, and at the latest ALARM_MS from now.
  nextAlarm(): Ts {
    const { db, env } = this.x;
    const now = this.now();
    const s = load(db, env);
    const tickets = Object.values(s.tickets);
    const times = [
      now + ALARM_MS,
      ...db.exec(`SELECT MIN(due) AS due FROM effects WHERE ${WAITING}`).map((r) => (r.due as Ts | null) ?? Infinity),
      ...Object.values(s.jobs).filter((j) => j.state === "leased").map((j) => deadline(j)),
      ...tickets.map((t) => this.observer.dueAt(t) ?? Infinity),
      this.observer.mainDueAt(tickets) ?? Infinity,
      // A timeout already past waits for a reading of its PR, which has its own time.
      ...tickets.filter((t) => t.ci === "pending").map((t) => t.ci_since! + env.config.timers.ci_timeout_s * 1000).filter((at) => at > now),
      // An alert already past was tried at this alarm, and failed: it waits for the next.
      ...this.alerts().map(([, at]) => at).filter((at) => at > now),
    ];
    return Math.max(now, Math.min(...times));
  }

  private async schedule(): Promise<void> {
    await this.setAlarm(this.nextAlarm());
  }
}

// The part of a Durable Object's `ctx` this uses.
export interface DurableState {
  readonly storage: DurableStorage & { setAlarm(at: number): Promise<void> };
  blockConcurrencyWhile<R>(fn: () => Promise<R>): Promise<R>;
}

// The Durable Object class, given how to reach GitHub, the alert channel and the
// clock from the Worker's bindings. The Worker that routes to it (issue 08) exports
// `factoryObject(wire)` under the class name in wrangler.toml.
export function factoryObject<E>(wire: (env: E) => Wiring) {
  return class FactoryObject {
    readonly factory: Factory;

    constructor(ctx: DurableState, env: E) {
      this.factory = new Factory(durableSql(ctx.storage), wire(env), (at) => ctx.storage.setAlarm(at));
      void ctx.blockConcurrencyWhile(() => this.factory.start());
    }

    alarm(): Promise<void> {
      return this.factory.alarm();
    }
  };
}
