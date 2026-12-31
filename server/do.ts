// The Durable Object: the single writer. Events go in one at a time through
// `apply`; the alarm notices what time has made due (design §3.5, §3.8, §3.11,
// §3.12) and turns it into ordinary events. Timers decide when something is
// noticed, never what happens: a timer offers an event to `apply`, and writes no
// ticket, job or factory row itself.
//
// All time comes from the Clock. The columns written here outside `step` are
// store.ts's UNLOGGED: `factory.tick_at`, the heartbeat's `jobs.expires_at`,
// `runners.last_seen_at`, an outside reviewer's `runners.asked_at`, and the fault read's `effects.fault_id`.
import { CAP, LIMIT_MS, WINDOW_MS } from "../core/door.ts";
import type { AlertPort, Clock, GitHubPort } from "../core/ports.ts";
import type {
  Actor, EffectRow, EventPayloads, FaultId, Seq, FaultRow, Hash, JobId, JobRow, ProposalReason, RunnerId, RunnerRow, TicketId, TicketRow, Ts,
} from "../core/types.ts";
import { stepHeld } from "../core/step.ts";
import { carryOut, dueEffects, notify, type Ctx } from "./effects.ts";
import { PLACE, exportErrorCode, exportSnapshot, historyPrefix, moveOn, place, under, type ObjectBucket } from "./export.ts";
import { failedParks, parkedBuildAttempts, type FailedPark } from "./diagnose.ts";
import { missingOf, type ReadFiles } from "./expects.ts";
import { flakyFiles } from "./flaky.ts";
import { readOrder, waiting } from "./after.ts";
import { alertDue, BUILDS_FAILING_TICKETS, faultEvents, tripEvents, type Tables } from "./faults.ts";
import { Refused, freshStart, plan, stamp, type FreshCtx, type FreshDone, type FreshPlan } from "./fresh.ts";
import { dropCopies, importHistory, importPlan, type ImportCtx, type ImportDone, type ImportPlan, type RecoveryReads } from "./import.ts";
import { logError, logged } from "./log.ts";
import { MIGRATIONS, currentVersion, migrate, type Migration } from "./migrations.ts";
import { Observer, unverifiedSince } from "./observer.ts";
import { wallWait } from "./prod/clock.ts";
import { NOT_PROVEN, RESTORING, pointOf, proven, recoveryPhrase, recoveryStatus, tooNewText, type Past, type RecoveryPoint, type RecoveryStatus } from "./recovery.ts";
import { durableSql, timedSql, type DbCalls, type DurableStorage, type Sql, type TimedSql } from "./sql.ts";
import { LIVE_FIX, UNSETTLED, apply, applyIf, byId, factoryRow, init, loadForEvent, row, type Answer, type Env, type Incoming } from "./store.ts";

const RUNNING = "a fresh start is running: wait for it to end";
const IMPORTING = "an import is running: wait for it to end";
const EXPORTING = "an export is running: run it again in a minute";
const NO_PAST = "the platform keeps no history of this database: there is nothing to go back to";

// The alarm runs at least this often.
export const ALARM_MS = 15_000;
// A lease ends at this long past its job's wall-clock limit, whatever the heartbeats say (§3.5).
export const HARD_LIMIT_GRACE_MS = 300_000;
// A repeat alert that failed is tried again this long after.
export const ALERT_RETRY_MS = 60_000;
// Default cadence for scheduled append-only event exports (1 hour).
export const EXPORT_INTERVAL_MS = 3_600_000;
// How often an export reads back every chunk it names, not only those it wrote (export.ts): also
// at the first export after a start.
export const EXPORT_VERIFY_MS = 86_400_000;
// The object restarts this long after the answer to POST /factory/recovery, so that the answer reaches the owner.
export const RESTART_MS = 1000;

// What a slow call of the owner's read-only query is shown as, in place of its text (#292).
export const OWNER_QUERY = "the owner's read-only query (POST /factory/sql)";
// What the export's whole-table reads are shown as (export.ts `scan`): timed, never a slow-query fault.
export const EXPORT_SCAN = "the export's whole-table reads (COUNT and DISTINCT)";

export interface Wiring {
  readonly github: GitHubPort;
  readonly files?: ReadFiles; // main's files at a commit (server/expects.ts); absent, what a ticket expects is not looked at
  readonly alerts: AlertPort;
  readonly clock: Clock;
  readonly env: Env;
  readonly schema: string; // server/schema.sql
  readonly config_hash: Hash;
  readonly commit?: string | null;
  readonly export?: { readonly bucket: ObjectBucket; readonly interval_ms?: number };
  readonly migrations?: readonly Migration[];
  readonly recovery?: RecoveryReads; // what an import reads from GitHub (server/import.ts)
  readonly secret?: () => Promise<string>; // what proves a point to go back to (server/recovery.ts); absent, none is given
}

// The lease's end: 120 seconds of silence, or the hard limit.
export const deadline = (j: JobRow): Ts =>
  Math.min(j.expires_at!, j.leased_at! + j.inputs.limits.wall_s * 1000 + HARD_LIMIT_GRACE_MS);

export class Factory {
  readonly x: Ctx;
  private readonly schema: string;
  private readonly migrations: readonly Migration[];
  private readonly recovery: RecoveryReads | null;
  readonly config_hash: Hash;
  readonly commit: string | null;
  // Why the database is newer than the code, or null: then the object writes nothing, sets no alarm, and the Worker
  // answers only GET /factory/recovery (server/recovery.ts).
  tooNew: string | null = null;
  private readonly setAlarm: (at: Ts) => Promise<void>;
  private observer: Observer;
  private readonly out = new Set<Promise<void>>(); // work in the background
  private readonly failures: unknown[] = [];
  private readonly alerting = new Map<FaultId, Ts>(); // a repeat alert that is out (Infinity), or failed: when to try again
  private readonly checkingAcks = new Set<FaultId>(); // open fault issues currently being checked for closure
  private ackCheckAt: Ts = -Infinity; // next scheduled sweep of open alert issues
  private readonly exportCfg: { readonly bucket: ObjectBucket; readonly intervalMs: number } | null;
  private exportAt: Ts = -Infinity;
  private exporting = false; // an export, or a fresh start, is running
  private resetting = false; // a fresh start is running
  private importing = false; // an import is running: no event is taken, the alarm does nothing
  // The platform has a bookmark to put the database back to at the next start: no event is taken, the alarm and the
  // effects do nothing, for what they wrote would be forgotten (POST /factory/recovery).
  private restoring = false;
  private readonly past: Past | null;
  private readonly secret: (() => Promise<string>) | null;
  private lastExportOkAt: Ts | null = null;
  private lastExportError: string | null = null;
  private verifiedAt: Ts | null = null; // the last export whose every chunk was read back and matched
  private readonly waiting = new Map<() => void, Ts>(); // what `changed` waits on, and until when
  private readonly calls: TimedSql; // every database call, timed (#292)

  constructor(db: Sql, w: Wiring, setAlarm: (at: Ts) => Promise<void>, past: Past | null = null) {
    this.past = past;
    this.calls = timedSql(db, () => w.clock.now());
    this.x = { db: this.calls, env: w.env, github: w.github, alerts: w.alerts, clock: w.clock, ...(w.files === undefined ? {} : { files: w.files }) };
    this.schema = w.schema;
    this.migrations = w.migrations ?? MIGRATIONS;
    this.recovery = w.recovery ?? null;
    this.secret = w.secret ?? null;
    this.config_hash = w.config_hash;
    this.commit = w.commit ?? null;
    this.setAlarm = setAlarm;
    this.observer = new Observer(this.x);
    this.exportCfg = w.export === undefined ? null : { bucket: w.export.bucket, intervalMs: w.export.interval_ms ?? EXPORT_INTERVAL_MS };
  }

  private now(): Ts {
    return this.x.clock.now();
  }

  private codeMigration(): number {
    return this.migrations.length === 0 ? 0 : this.migrations[this.migrations.length - 1]!.version;
  }

  // On every start: a database newer than the code is left as it is, and only read (`tooNew`); a new database gets
  // the schema and is stamped at the latest migration; an existing database runs any pending migrations and verifies
  // its schema against schema.sql; an effect that was running when the server stopped is carried out again.
  async start(): Promise<void> {
    const { db } = this.x;
    const database = currentVersion(db);
    if (database > this.codeMigration()) {
      this.tooNew = tooNewText(database, this.codeMigration());
      const err = new Error(this.tooNew);
      err.stack = `${err.name}: ${err.message}`; // one line: where it was found adds nothing
      logError("start", err);
      return;
    }
    dropCopies(db); // an import cut short (server/import.ts)
    if (db.exec("SELECT name FROM sqlite_master WHERE name = 'factory'").length === 0) {
      init(db, this.schema, {
        id: 1, halted: false, halt_reason: null, halt_seq: null, main_sha: null, main_seen_at: null, baseline_sha: null,
        baseline: "unknown", next_token: 1, config_hash: this.config_hash, tick_at: this.now(),
        door: "owner", door_streak: 0, seats: ["claude"], main_red: false, proposals_a_day: CAP, // the door ships shut
      }, this.migrations);
    } else {
      migrate(db, this.schema, this.now(), this.migrations);
      db.exec("UPDATE factory SET config_hash = ? WHERE id = 1", [this.config_hash]);
    }
    db.exec("UPDATE effects SET state = 'pending' WHERE state = 'running'");
    await this.schedule();
  }

  // A fresh start of the history (server/fresh.ts). Nothing else exports while it runs, and the
  // object's own memory of the old history (alerts out, readings due) is dropped after it.
  private freshCtx(fail?: FreshCtx["fail"]): FreshCtx {
    const { db, env, alerts } = this.x;
    const out = this.out;
    return {
      db, env, alerts, schema: this.schema, migrations: this.migrations, bucket: this.exportCfg?.bucket ?? null, commit: this.commit,
      busy: () => (out.size === 0 ? [] : [`${out.size} calls to GitHub or the alert channel are out: run it again in a minute`]),
      ...(fail === undefined ? {} : { fail }),
    };
  }

  // GET /factory/recovery (server/recovery.ts): with `seq`, what came after that event; the point of the log's end; and
  // the object's own work that stands against going back.
  async recoveryStatus(seq?: Seq): Promise<RecoveryStatus> {
    return this.status(seq, await this.point());
  }

  // The log's end, the platform's bookmark of it, and their proof; null while the factory runs, when an event came while
  // the platform named the moment, when it keeps no history or cannot be reached, and when there is no secret.
  async point(): Promise<RecoveryPoint | null> {
    if (this.past === null || this.secret === null) return null;
    const secret = await this.secret();
    if (!this.halted()) return null;
    const seq = this.lastSeq();
    let bookmark: string;
    try {
      bookmark = await this.past.now();
    } catch (err) {
      logError("bookmark", err);
      return null;
    }
    return this.lastSeq() === seq ? pointOf(secret, seq, bookmark) : null;
  }

  // By its one column: on a database newer than the code, the factory row may have others.
  private halted(): boolean {
    return this.x.db.exec("SELECT halted FROM factory WHERE id = 1")[0]!.halted === 1;
  }

  private status(seq: Seq | undefined, point: RecoveryPoint | null): RecoveryStatus {
    const s = recoveryStatus(this.x.db, { commit: this.commit, migration: this.codeMigration() }, this.now(), seq, point);
    const busy = this.busy();
    return busy.length === 0 ? s : { ...s, refusals: [...busy, ...s.refusals] };
  }

  // The object's own work that stands against going back.
  private busy(): string[] {
    return this.restoring ? [RESTORING] : this.resetting ? [RUNNING] : this.importing ? [IMPORTING] : this.exporting ? [EXPORTING] : [];
  }

  // POST /factory/recovery: the database put back to `to`'s bookmark at the next start, which comes RESTART_MS after the
  // answer, and the point that undoes it: its proof is null unless the factory is halted now, which it need not be only
  // on a database newer than the code. It refuses, and leaves the factory as it was, unless `to` is a point this server
  // gave (`point`), the owner typed the phrase for its `seq`, nothing stands against going back, and the platform takes
  // the bookmark. The secret is read first: nothing is awaited between the checks and `restoring`.
  // Before the platform has it, the backups, which the database will no longer hold all of, are left where they are, and
  // `place.json` names a new place for the next ones, `after-rollback/<time>/` (export.ts moveOn): one write, however
  // long the log, so that the next export starts afresh. `backups_to` names the place, or is null with no bucket. A write
  // that fails sends nothing back; it may have been taken and only its answer lost: either way the next alarm exports.
  async goBack(to: RecoveryPoint, confirm: unknown): Promise<{ readonly undo: RecoveryPoint; readonly backups_to: string | null }> {
    const secret = this.secret === null ? null : await this.secret();
    const { seq, bookmark } = to;
    const refusals = [
      ...(secret !== null && proven(secret, to) ? [] : [NOT_PROVEN]),
      ...(confirm === recoveryPhrase(seq) ? [] : [`type the confirmation exactly: ${recoveryPhrase(seq)}`]),
      ...(this.past === null ? [NO_PAST] : []),
      ...this.busy(),
      // A call that is out would write after the platform has the bookmark: its answer would be forgotten.
      ...(this.out.size === 0 ? [] : [`${this.out.size} calls to GitHub or the alert channel are out: run it again in a minute`]),
      ...recoveryStatus(this.x.db, { commit: this.commit, migration: this.codeMigration() }, this.now(), seq).refusals,
    ];
    if (refusals.length > 0 || this.past === null || secret === null) throw new Refused(refusals);
    const end = this.lastSeq();
    const halted = this.halted();
    this.restoring = this.exporting = true;
    const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
    const backups_to = this.exportCfg === null ? null : `${PLACE}${stamp(this.now())}/`;
    try {
      if (this.exportCfg !== null && backups_to !== null) await moveOn(this.exportCfg.bucket, backups_to);
    } catch (err) {
      this.restoring = this.exporting = false;
      this.exportAt = -Infinity; // the place may have been written: the next alarm writes a backup, wherever it is
      if (this.tooNew === null) await this.schedule();
      throw new Refused([
        `the new place of the backups, ${backups_to}, could not be written, so nothing goes back; the backups so far are untouched. ` +
          `It may have been written and only its answer lost: either is right, and the next alarm writes a backup: ${message(err)}`,
      ]);
    }
    let undo: string;
    try {
      undo = await this.past.backAtNextStart(bookmark);
    } catch (err) {
      this.restoring = this.exporting = false;
      this.exportAt = -Infinity; // the backups go to a new place: the next alarm writes one there
      if (this.tooNew === null) await this.schedule(); // an alarm while it waited set none
      const next = backups_to === null ? "" : `; the next backups go to ${backups_to}, and the next alarm writes one there`;
      throw new Refused([`the platform does not take bookmark ${bookmark}: ${message(err)}${next}`]);
    }
    this.past.restart();
    // Not halted, the undo would start the factory: it is given, but cannot be gone back to.
    return { undo: halted ? pointOf(secret, end, undo) : { seq: end, bookmark: undo, proof: null }, backups_to };
  }

  // While a fresh start runs, its plan says so: an owner whose answer was lost waits for it to end.
  async freshPlan(): Promise<FreshPlan> {
    const p = await plan(this.freshCtx());
    return this.resetting ? { ...p, running: true, refusals: [RUNNING, ...p.refusals] } : p;
  }

  async freshStart(actor: Actor, confirm: unknown, fail?: FreshCtx["fail"]): Promise<FreshDone> {
    if (this.resetting) throw new Refused([RUNNING]);
    if (this.exporting) throw new Refused(["an export is running: run it again in a minute"]);
    this.exporting = this.resetting = true;
    try {
      const done = await freshStart(this.freshCtx(fail), actor, confirm, this.now());
      this.forget();
      return done;
    } finally {
      this.exporting = this.resetting = false;
      this.wake();
      await this.schedule();
    }
  }

  // The object's own memory of a history, dropped when the history is replaced.
  private forget(): void {
    this.alerting.clear();
    this.ackCheckAt = -Infinity;
    this.observer = new Observer(this.x);
    this.exportAt = -Infinity;
    this.verifiedAt = null;
    this.lastExportOkAt = null;
    this.lastExportError = null;
  }

  // An import into this factory, empty (server/import.ts). Nothing else exports, no event is
  // taken and the alarm does nothing while it runs.
  private importCtx(fail?: ImportCtx["fail"]): ImportCtx {
    const { db, env } = this.x;
    return { db, env, recovery: this.recovery, schema: this.schema, config_hash: this.config_hash, bucket: this.exportCfg?.bucket ?? null, ...(fail === undefined ? {} : { fail }) };
  }

  async importPlan(prefix: string): Promise<ImportPlan> {
    const p = await importPlan(this.importCtx(), prefix);
    return this.importing ? { ...p, running: true, refusals: [IMPORTING, ...p.refusals] } : p;
  }

  async importHistory(actor: Actor, prefix: unknown, confirm: unknown, fail?: ImportCtx["fail"]): Promise<ImportDone> {
    if (this.importing || this.exporting) throw new Refused([this.importing ? IMPORTING : "an export or a fresh start is running: run it again in a minute"]);
    this.exporting = this.importing = true;
    try {
      const done = await importHistory(this.importCtx(fail), actor, prefix, confirm, this.now());
      this.forget();
      return done;
    } finally {
      this.exporting = this.importing = false;
      this.wake();
      await this.schedule();
    }
  }

  // One event from outside: an owner command, a runner's message, a webhook's reading. Given as a function, it is
  // made from the state it is applied to, after what time has made due here, with nothing in between; null makes none.
  async submit(e: Incoming): Promise<Answer>;
  async submit(make: () => Incoming | null): Promise<Answer | null>;
  async submit(given: Incoming | (() => Incoming | null)): Promise<Answer | null> {
    if (this.restoring) throw new Refused([RESTORING]);
    if (this.importing) throw new Refused([IMPORTING]);
    this.expireLeases(); // a report that arrives after its lease ended, before the alarm, is stale
    this.trip(); // an expiry may have parked a second ticket in a row: pause before this event leases (#259)
    const e = typeof given === "function" ? given() : given;
    const last = e?.kind === "FaultAcked" ? this.lastSeq() : 0; // a replayed request answers with an older event
    const answer = e === null ? null : apply(this.x.db, this.x.env, e);
    if (e !== null && answer !== null) this.acked(e, answer, last);
    this.trip(); // and a report may have, before a woken poll leases
    this.guard(() => this.door()); // a failure here is the next alarm's to throw: the event was taken
    this.wake();
    await this.schedule();
    return answer;
  }

  // Resolves after the next event from outside or the next alarm, which comes at `until`
  // at the latest: a lease request waits on it for work (server/runner-api.ts). The
  // alarm is the only timer. An alarm wakes every wait, for the events its readings and
  // effects applied.
  async changed(until: Ts): Promise<void> {
    let wake!: () => void;
    const woken = new Promise<void>((resolve) => this.waiting.set((wake = resolve), until));
    try {
      await this.schedule();
      await woken;
    } finally {
      this.waiting.delete(wake); // a wait whose alarm could not be set must not hold the next alarm at its end
    }
  }

  private wake(): void {
    for (const resolve of this.waiting.keys()) resolve();
    this.waiting.clear();
  }

  // A runner's heartbeat on its lease. False when the lease is not live, or is another
  // runner's: the runner kills its sandbox.
  heartbeat(job: JobId, token: number, runner: RunnerId): boolean {
    const now = this.now();
    const j = row<JobRow>(this.x.db, "jobs", job);
    if (j === undefined || j.state !== "leased" || j.token !== token || j.runner_id !== runner || now >= deadline(j)) return false;
    this.x.db.exec("UPDATE jobs SET expires_at = ? WHERE id = ?", [now + this.x.env.config.timers.lease_ttl_s * 1000, job]);
    this.seen(j.runner_id!);
    return true;
  }

  // A runner asked for work or heartbeat.
  seen(runner: RunnerId, version?: string | null): void {
    if (version !== undefined) {
      this.x.db.exec("UPDATE runners SET last_seen_at = ?, version = ? WHERE id = ?", [this.now(), version, runner]);
    } else {
      this.x.db.exec("UPDATE runners SET last_seen_at = ? WHERE id = ?", [this.now(), runner]);
    }
  }

  // An outside reviewer asked for its list (server/outside.ts). Not `last_seen_at`: it takes no jobs.
  asked(runner: RunnerId): void {
    this.x.db.exec("UPDATE runners SET asked_at = ? WHERE id = ?", [this.now(), runner]);
  }

  // An acknowledged slow-query fault starts a new window of database calls (#292): a call before it is the
  // fault's, a slow call after it raises a new one. Only an event applied now, after `last`: a replay of an
  // earlier acknowledgement (its dedup key again) is answered with that event, and changes nothing.
  private acked(e: Incoming, answer: Answer, last: Seq): void {
    if (e.kind !== "FaultAcked" || answer.rejected !== null || answer.seq <= last) return;
    const fault = (e.payload as EventPayloads["FaultAcked"]).fault;
    if (this.x.db.exec("SELECT 1 FROM faults WHERE id = ? AND class = 'slow-query'", [fault]).length > 0) this.calls.take();
  }

  private lastSeq(): Seq {
    return this.x.db.exec("SELECT COALESCE(MAX(seq), 0) AS n FROM events")[0]!.n as Seq;
  }

  // A timer's event. Each is offered only when step's guards for it hold.
  private offer<K extends "LeaseExpired" | "CiTimedOut" | "FaultRaised" | "FaultResolved">(kind: K, payload: EventPayloads[K], ticket: TicketId | null): void {
    apply(this.x.db, this.x.env, { ts: this.now(), actor: "timer", ticket_id: ticket, dedup: null, kind, payload } as Incoming);
  }

  // ------------------------------------------------------------ work in the background

  // Starts work that calls GitHub or the alert channel. It runs on its own: a call that
  // never settles holds up only its own effect, reading or alert, never the alarm. When
  // it settles, any effect that became due is started, and the alarm is set again for
  // what it left (a backoff, a new effect). A failure is kept, and thrown by the next
  // alarm once its own work is done.
  private spawn(work: () => Promise<unknown>): void {
    if (this.restoring) return; // what it wrote would be forgotten (POST /factory/recovery)
    const p: Promise<void> = work()
      .then(() => undefined, (err: unknown) => void this.failures.push(err))
      .then(() => this.after(p));
    this.out.add(p);
  }

  // Runs `work` beside the requests, as other work in the background, then wakes every wait: a lease request that
  // passed over a job while `work` read for it looks at the line again (server/runner-api.ts).
  aside(work: () => Promise<void>): void {
    this.spawn(() => work().finally(() => this.wake()));
  }

  private async after(p: Promise<void>): Promise<void> {
    this.out.delete(p);
    this.guard(() => this.door());
    this.guard(() => this.kick());
    await this.schedule().catch((err: unknown) => void this.failures.push(err));
  }

  private guard(f: () => void): void {
    try {
      f();
    } catch (err) {
      this.failures.push(err);
    }
  }

  private raise(): void {
    const failed = this.failures.splice(0);
    if (failed.length > 0) throw new AggregateError(failed, "factory: work failed");
  }

  // Starts every due effect. Each is claimed (`running`) before its first await, so none is started twice.
  private kick(): void {
    if (this.restoring) return;
    for (const e of dueEffects(this.x.db, this.now()).filter((x) => this.startable(x))) {
      this.spawn(() => carryOut(this.x, e));
    }
  }

  // A Notify waits while a repeat alert for its fault is out.
  private startable(e: EffectRow): boolean {
    return e.kind !== "Notify" || this.alerting.get(e.payload.fault) !== Infinity;
  }

  // The faults whose Notify is waiting or running, read through the `live_notify` partial index.
  private notifying(): Set<FaultId> {
    const out = new Set<FaultId>();
    for (const r of this.x.db.exec("SELECT json_extract(payload, '$.fault') AS id FROM effects WHERE kind = 'Notify' AND state IN ('pending', 'running')")) {
      out.add(r.id as FaultId);
    }
    return out;
  }

  // When a ticket's CI times out: ci_timeout_s from the later of its CI starting and the last
  // rerun sent for its head (its `started_at`). A head behind main on which no CI run was seen has only ci_start_s:
  // GitHub starts none for a PR that conflicts with main, and an update from main answers it (#303).
  // Never while a rerun for its head waits to be sent (a halt holds it back).
  private ciDeadline(t: TicketRow): Ts {
    const reruns = this.x.db.exec("SELECT state, started_at FROM effects WHERE kind = 'RerunCi' AND ticket_id = ? AND json_extract(payload, '$.sha') = ?", [t.id, t.head_sha]);
    if (reruns.some((r) => r.state === "pending" || r.state === "running")) return Infinity;
    const { ci_timeout_s, ci_start_s } = this.x.env.config.timers;
    const wait = t.up_to_date || this.observer.ciStarted(t) ? ci_timeout_s : Math.min(ci_start_s, ci_timeout_s);
    return Math.max(t.ci_since!, ...reruns.map((r) => r.started_at as Ts)) + wait * 1000;
  }

  // Resolves when no work is out, then throws what failed. The object waits for it after each alarm (`waitUntil`).
  async settled(): Promise<void> {
    while (this.out.size > 0) await Promise.all([...this.out]);
    this.raise();
  }

  // ------------------------------------------------------------ the alarm

  private expireLeases(): void {
    const now = this.now();
    for (const j of Object.values(byId<JobRow>(this.x.db, "jobs", "state = 'leased'"))) {
      if (now < deadline(j)) continue;
      this.offer("LeaseExpired", { job: j.id, token: j.token! }, j.ticket_id);
      this.trip(); // each expiry that parks is weighed for its own runner before the next is offered (#337)
    }
  }

  // CI pending on the same head past its deadline (ciDeadline) is an error, once a fresh reading shows
  // it still pending. If the PR cannot be read, the timeout waits for its next reading.
  private ciTimeouts(now: Ts): void {
    const due = (t: TicketRow) => t.ci === "pending" && now >= this.ciDeadline(t);
    for (const t0 of Object.values(byId<TicketRow>(this.x.db, "tickets", `${UNSETTLED} AND pr = 'open' AND ci = 'pending'`)).filter(due)) {
      if (!this.observer.mayRead(t0, now)) continue;
      this.spawn(async () => {
        if (!(await this.observer.readPr(t0, now))) return;
        const t = row<TicketRow>(this.x.db, "tickets", t0.id)!;
        if (due(t)) this.offer("CiTimedOut", { ticket: t.id, head_sha: t.head_sha! }, t.id); // a moved head restarted ci_since
      });
    }
  }

  // Returns export status when scheduled export is configured, or null otherwise.
  // last_ok_at: the last export published; verified_at: the last one known restorable, every chunk read back.
  exportStatus(): { readonly last_ok_at: Ts | null; readonly last_error: string | null; readonly verified_at: Ts | null } | null {
    if (this.exportCfg === null) return null;
    return { last_ok_at: this.lastExportOkAt, last_error: this.lastExportError, verified_at: this.verifiedAt };
  }

  // The costliest database calls since the last fault sweep (#292), for `GET /factory`.
  dbCalls(): DbCalls {
    return this.calls.peek();
  }

  // The database for the owner's read-only query (POST /factory/sql): timed, its text never shown (#292).
  ownerQueryDb(): Sql {
    return this.calls.labelled(OWNER_QUERY);
  }

  // A webhook asked for a ticket's reading, or moved main's: the alarm comes for it now.
  async observeSoon(): Promise<void> {
    await this.schedule();
  }

  // Whether a job of the ticket may go to `runner` only after a reading of its PR (Observer.owesReading).
  owesReading(id: TicketId, runner: RunnerId): boolean {
    return this.observer.owesReading(id, runner);
  }

  // Reads the ticket's PR now, if it may be read out of turn: a failure leaves it to its next sweep.
  async readPr(id: TicketId): Promise<void> {
    const t = row<TicketRow>(this.x.db, "tickets", id);
    const now = this.now();
    if (t === undefined || t.observe_due === null || t.effect_id !== null || !this.observer.mayRead(t, now)) return;
    await this.observer.readPr(t, now);
  }

  // A webhook named these tickets: their PRs are read at the next alarm (observer.ts).
  readNow(ids: readonly TicketId[]): void {
    this.observer.readNow(ids, this.now());
  }

  // A webhook saw main move: main is read at the next alarm, if a ticket is busy (observer.ts).
  mainMoved(): void {
    this.observer.mainMoved();
  }

  // Trigger an immediate check of open alert issues (e.g. from an alerts.repo `issues` webhook).
  checkAlertsNow(): void {
    this.ackCheckAt = -Infinity;
    this.checkAlertAcks(this.now());
  }

  // Sweep open, unacknowledged faults that have an alert issue; a closed issue becomes FaultAcked.
  private checkAlertAcks(now: Ts): void {
    if (this.ackCheckAt > now) return;
    const open = Object.values(
      byId<FaultRow>(this.x.db, "faults", "resolved_seq IS NULL AND acked_seq IS NULL AND issue_number IS NOT NULL"),
    );
    if (open.length === 0) return;
    this.ackCheckAt = now + this.x.env.config.timers.sweep_active_s * 1000;
    for (const f of open) {
      if (this.checkingAcks.has(f.id)) continue;
      this.checkingAcks.add(f.id);
      this.spawn(async () => {
        try {
          // A failed issue read is retried on the next sweep; a failure to record the acknowledgement is not swallowed.
          const closed = await this.x.alerts.isClosed(f.issue_number!).catch(() => false);
          if (closed) {
            const e: Incoming = { ts: this.now(), actor: "github", ticket_id: null, dedup: null, kind: "FaultAcked", payload: { fault: f.id } };
            const last = this.lastSeq();
            this.acked(e, apply(this.x.db, this.x.env, e), last);
          }
        } finally {
          this.checkingAcks.delete(f.id);
        }
      });
    }
  }

  // Repeat alerts that are due, each on its own. One that fails is tried again ALERT_RETRY_MS later.
  private repeatAlerts(now: Ts): void {
    for (const [id, at] of this.alerts()) {
      if (at > now) continue;
      this.alerting.set(id, Infinity);
      this.spawn(async () => {
        try {
          await notify(this.x, id);
          this.alerting.delete(id);
        } catch {
          this.alerting.set(id, this.now() + ALERT_RETRY_MS);
        }
      });
    }
  }

  // The scheduled export (export.ts), under the place of the backups and the history's prefix: the first alarm after a start, then hourly.
  private scheduledExport(now: Ts): void {
    if (this.exportCfg === null || this.exporting || now < this.exportAt) return;
    if (this.x.db.exec("SELECT 1 FROM events LIMIT 1").length === 0) {
      this.exportAt = now + ALARM_MS; // nothing to back up yet: an empty factory's export could only write a seq-0 manifest
      return;
    }
    const cfg = this.exportCfg;
    this.exporting = true;
    this.exportAt = now + cfg.intervalMs;
    this.spawn(async () => {
      try {
        const all = this.verifiedAt === null || now - this.verifiedAt >= EXPORT_VERIFY_MS;
        // The place first (export.ts place): one that cannot be read stops the export, never falls back to the root.
        const at = await place(cfg.bucket);
        const done = await exportSnapshot(this.x.db, under(cfg.bucket, at + historyPrefix(this.x.db)), this.now(), undefined, all, this.commit, this.calls.exempt(EXPORT_SCAN));
        if (done.verified) this.verifiedAt = this.now();
        this.lastExportOkAt = this.now();
        this.lastExportError = null;
        for (const r of this.x.db.exec(
          "SELECT id FROM faults WHERE class = 'export-failed' AND subject = 'factory' AND resolved_seq IS NULL",
        )) {
          await this.submit({
            ts: this.now(),
            actor: "timer",
            ticket_id: null,
            dedup: null,
            kind: "FaultResolved",
            payload: { fault: r.id as FaultId },
          });
        }
      } catch (err) {
        logError("export", err);
        const code = exportErrorCode(err);
        this.lastExportError = code;
        this.exportAt = this.now() + ALERT_RETRY_MS;
        if (
          this.x.db.exec(
            "SELECT 1 FROM faults WHERE class = 'export-failed' AND subject = 'factory' AND resolved_seq IS NULL LIMIT 1",
          ).length === 0
        ) {
          await this.submit({
            ts: this.now(),
            actor: "timer",
            ticket_id: null,
            dedup: null,
            kind: "FaultRaised",
            payload: { class: "export-failed", subject: "factory", detail: { error: code } },
          });
        }
      } finally {
        this.exporting = false;
      }
    });
  }

  // The alarm's own work runs whatever calls are out, and in this order: leases, the CI
  // timeouts' readings, the due readings, alerts and effects, then faults, tick_at and the
  // next alarm. Each step runs even if one before it threw; the first failure is thrown last.
  async alarm(): Promise<void> {
    if (this.tooNew !== null || this.restoring) return; // nothing runs, and no alarm is set again
    if (this.importing) return this.schedule();
    const now = this.now();
    const steps = [
      () => this.expireLeases(),
      () => this.ciTimeouts(now),
      () => this.observer.start(now, (w) => this.spawn(w)),
      () => this.checkAlertAcks(now),
      () => this.repeatAlerts(now),
      () => this.kick(),
      () => {
        // A sweep that throws gives back the calls it took, so the next still raises for a slow one.
        const took: { calls?: DbCalls } = {};
        try {
          for (const e of faultEvents(this.tables(took), this.now(), this.x.env.config.timers)) this.offer(e.kind, e.payload as never, null);
        } catch (err) {
          if (took.calls !== undefined) this.calls.giveBack(took.calls);
          throw err;
        }
      },
      () => this.door(), // after the sweep, which may have ended the fault a step waited for
      () => this.kick(), // the raised faults' first alerts
      () => this.scheduledExport(now),
    ];
    for (const step of steps) this.guard(step);
    this.wake();
    this.x.db.exec("UPDATE factory SET tick_at = ? WHERE id = 1", [this.now()]);
    await this.schedule();
    this.raise();
  }

  private eventTs(seq: number): Ts {
    return this.x.db.exec("SELECT ts FROM events WHERE seq = ?", [seq])[0]!.ts as Ts;
  }

  // Each open fault's next repeat alert, unless one is out, or failed and waits to be tried again.
  private alerts(): [FaultId, Ts][] {
    const repeat = this.x.env.config.alerts.repeat_s;
    const notifying = this.notifying(); // its Notify effect goes first
    return Object.values(byId<FaultRow>(this.x.db, "faults", "resolved_seq IS NULL")).flatMap((f) => {
      const at = alertDue(f, this.eventTs(f.raised_seq), repeat);
      const retry = this.alerting.get(f.id) ?? -Infinity;
      return at === null || retry === Infinity || notifying.has(f.id) ? [] : [[f.id, Math.max(at, retry)] as [FaultId, Ts]];
    });
  }

  // The tripwire's parks (#259), and the latest of them when they are enough to raise it: its runner's
  // builds-failing faults raised since are what the `since` rule needs (faults.ts).
  private parks(): { parks: FailedPark[]; last: FailedPark | null } {
    const parks = failedParks(this.x.db, BUILDS_FAILING_TICKETS);
    const last = parks.length === BUILDS_FAILING_TICKETS && parks[0]!.runner !== null ? parks[0]! : null;
    return { parks, last };
  }

  private trip(): void {
    const { parks, last } = this.parks();
    if (last === null) return;
    const faults = Object.values(byId<FaultRow>(this.x.db, "faults",
      "id IN (SELECT id FROM faults WHERE class = 'builds-failing' AND subject = ? AND (resolved_seq IS NULL OR raised_seq > ?))", [`R${last.runner}`, last.seq]));
    for (const e of tripEvents(parks, faults)) this.offer(e.kind, e.payload as never, null);
  }

  // The doctor's door (#406): each proposal that may be owed a step is offered it, and `step` says if it is due. It
  // runs after every event, whatever applied it, and in every alarm, so that no fault that ends, no door that
  // opens and no time that passes goes unseen: a fault that comes and goes could starve a rarer look for ever.
  private door(): void {
    if (this.importing || this.restoring) return;
    const { db, env } = this.x;
    for (const e of this.steps()) this.guard(() => applyIf(db, env, e, (x) => x.rejected === null)); // one that fails keeps no other waiting
  }

  // A FixStep for each proposal being checked, and each merged fix whose step is not done.
  private steps(): (Incoming & { readonly kind: "FixStep" })[] {
    return this.x.db.exec(`SELECT id FROM proposals WHERE ${LIVE_FIX} AND (state = 'open' OR EXISTS (SELECT 1 FROM tickets WHERE tickets.id = proposals.ticket AND phase = 'merged'))`)
      .map((r) => ({ ts: this.now(), actor: "timer", ticket_id: null, dedup: null, kind: "FixStep", payload: { proposal: r.id as number } }));
  }

  // What the fault conditions read: the rows that can raise or end a fault, not the history.
  // Each table is reached through a partial index of those rows (schema.sql), or by key:
  // `x IN (SELECT id ...)` is what leads SQLite to the index.
  private tables(took: { calls?: DbCalls } = {}): Tables {
    const { db } = this.x;
    // The calls since the previous sweep; the sweep's own reads count towards the next. A sweep that resolves an
    // acknowledged slow-query fault leaves them to the next, which raises after the old fault's issue is closed.
    const resolving = db.exec("SELECT 1 FROM faults WHERE class = 'slow-query' AND resolved_seq IS NULL AND acked_seq IS NOT NULL").length > 0;
    const calls = resolving ? undefined : (took.calls = this.calls.take());
    const openTicket = "SELECT CAST(substr(subject, 2) AS INTEGER) FROM faults WHERE resolved_seq IS NULL AND subject GLOB 'T[0-9]*'";
    const outside = `SELECT 'T' || id FROM tickets WHERE ${UNSETTLED} AND park_reason = 'merged-outside'`;
    // A failed effect not yet marked is marked with the effect-failed fault raised for it since,
    // if there is one (the subjects of faults.ts); the rest wait for theirs.
    const failed = db.exec(`SELECT *, (SELECT id FROM faults WHERE class = 'effect-failed'
        AND subject = CASE effects.kind WHEN 'Notify' THEN 'effect:Notify' ELSE 'effect:' || effects.id END
        AND raised_seq > COALESCE(effects.result_seq, effects.created_seq) LIMIT 1) AS raised
      FROM effects WHERE state = 'failed' AND fault_id IS NULL ORDER BY id`);
    for (const r of failed) if (r.raised !== null) db.exec("UPDATE effects SET fault_id = ? WHERE id = ?", [r.raised!, r.id!]);
    const { parks, last } = this.parks();
    const tripped = last === null ? "" : " OR id IN (SELECT id FROM faults WHERE class = 'builds-failing' AND subject = ? AND raised_seq > ?)";
    const trip = last === null ? [] : [`R${last.runner}`, last.seq];
    // A build that waits for tickets wants no runner (server/after.ts): its job is left out.
    const order = readOrder(db);
    const after = new Set(waiting(order));
    return {
      factory: factoryRow(db),
      tickets: Object.values(byId<TicketRow>(db, "tickets", `id IN (SELECT id FROM tickets WHERE ${UNSETTLED}) OR id IN (${openTicket})`)),
      jobs: Object.values(byId<JobRow>(db, "jobs", "state = 'queued'")).filter((j) => !(j.kind === "build" && after.has(j.ticket_id))),
      order,
      // The first lease since the last approval, or since a FixStep that started the ticket again.
      begun: (ticket) => (db.exec(
        `SELECT ts FROM events WHERE ticket_id = ? AND kind = 'LeaseGranted' AND rejected IS NULL AND seq > MAX(
          COALESCE((SELECT approved_seq FROM tickets WHERE id = ?), 0),
          COALESCE((SELECT MAX(seq) FROM events WHERE ticket_id = ? AND kind = 'FixStep' AND rejected IS NULL AND instr(actions, '"MachineRetry"') > 0), 0))
        ORDER BY seq LIMIT 1`,
        [ticket, ticket, ticket],
      )[0]?.ts ?? null) as Ts | null,
      holders: [...new Set(Object.values(byId<JobRow>(db, "jobs", "id IN (SELECT id FROM jobs WHERE state = 'leased')")).map((j) => j.runner_id!))],
      runners: Object.values(byId<RunnerRow>(db, "runners")),
      faults: Object.values(byId<FaultRow>(db, "faults", `id IN (SELECT id FROM faults WHERE resolved_seq IS NULL) OR (class = 'merged-outside' AND subject IN (${outside}))${tripped}`, trip)),
      effects: failed.filter((r) => r.raised === null).map(({ raised: _, ...r }) => ({ ...r, payload: JSON.parse(r.payload as string) }) as EffectRow),
      ts: (seq) => this.eventTs(seq),
      lastEvent: (ticket) => {
        const r = db.exec("SELECT seq, ts FROM events WHERE ticket_id = ? AND rejected IS NULL ORDER BY seq DESC LIMIT 1", [ticket])[0]!;
        return { seq: r.seq as number, ts: r.ts as Ts };
      },
      // One of these runners unpaused counts as a resume: the hours of a pause are the owner's wait, not `stuck` (T283).
      // Another runner's unpause does not (T298); with no runner given, only a resume counts.
      resumed: (after, runners) => (db.exec(
        `SELECT ts FROM events WHERE seq > ? AND (kind = 'Resumed' OR (kind = 'PauseSet' AND json_extract(payload, '$.paused') = 0 AND json_extract(payload, '$.runner') IN (${runners.map(() => "?").join(", ")}))) AND rejected IS NULL ORDER BY seq DESC LIMIT 1`,
        [after, ...runners],
      )[0]?.ts ?? null) as Ts | null,
      invariant: () => {
        const r = db.exec("SELECT payload FROM events WHERE kind = 'InvariantViolated' ORDER BY seq DESC LIMIT 1")[0]!;
        return JSON.parse(r.payload as string);
      },
      dropped: (ticket, park) => (db.exec("SELECT reason FROM proposals WHERE parent = ? AND park_seq = ? AND state = 'dropped'", [ticket, park])[0]?.reason ?? null) as ProposalReason | null,
      parentOf: (ticket) => (db.exec("SELECT parent FROM proposals WHERE ticket = ?", [ticket])[0]?.parent ?? null) as TicketId | null,
      held: this.steps().flatMap((e) => {
        const id = e.payload.proposal;
        const s = loadForEvent(db, this.x.env, e);
        return stepHeld(s, id, e.ts) ? [s.proposals[id]!] : [];
      }),
      unverifiedSince: (ticket, since) => unverifiedSince(db, ticket, since),
      missing: (t) => missingOf(db, t),
      flaky: flakyFiles(db, this.now()),
      failedAttempts: (ticket) => parkedBuildAttempts(db, ticket),
      failedParks: parks,
      ...(calls === undefined ? {} : { calls }),
      accountNote: (runner) => {
        const rec = db.exec(
          "SELECT seq FROM events WHERE kind = 'RunnerRecovered' AND rejected IS NULL AND json_extract(payload, '$.runner') = ? ORDER BY seq DESC LIMIT 1",
          [runner],
        )[0];
        const since = typeof rec?.seq === "number" ? rec.seq : 0;
        const r = db.exec(
          "SELECT json_extract(payload, '$.result.note') AS note FROM events WHERE kind = 'JobReported' AND rejected IS NULL AND json_extract(payload, '$.runner') = ? AND json_extract(payload, '$.result.failed_step') = 'account' AND seq > ? ORDER BY seq DESC LIMIT 1",
          [runner, since],
        )[0];
        return typeof r?.note === "string" ? r.note : null;
      },
    };
  }

  // The next alarm: the earliest due effect, lease end, PR or main reading, CI timeout, end of a
  // proposal's window or limit, or repeat alert, and at the latest ALARM_MS from now.
  nextAlarm(): Ts {
    const { db, env } = this.x;
    const now = this.now();
    const times = [
      now + ALARM_MS,
      ...dueEffects(db, Infinity).filter((e) => this.startable(e)).map((e) => e.due),
      ...Object.values(byId<JobRow>(db, "jobs", "state = 'leased'")).map((j) => deadline(j)),
      ...Object.values(byId<TicketRow>(db, "tickets", "pr = 'open' AND observe_due IS NOT NULL")).map((t) => this.observer.dueAt(t) ?? Infinity),
      this.observer.mainDueAt() ?? Infinity,
      // A timeout already past waits for a reading of its PR, which has its own time.
      ...Object.values(byId<TicketRow>(db, "tickets", `${UNSETTLED} AND pr = 'open' AND ci = 'pending'`)).map((t) => this.ciDeadline(t)).filter((at) => at > now),
      ...db.exec(`SELECT proposed_at AS at FROM proposals WHERE ${LIVE_FIX} AND state = 'open'`).flatMap((r) => [(r.at as Ts) + WINDOW_MS, (r.at as Ts) + LIMIT_MS]).filter((at) => at > now),
      ...this.alerts().map(([, at]) => at),
      ...this.waiting.values(),
      ...(this.exportCfg !== null && !this.exporting ? [this.exportAt] : []),
    ];
    return Math.max(now, Math.min(...times));
  }

  private async schedule(): Promise<void> {
    await this.setAlarm(this.nextAlarm());
  }
}

// The part of a Durable Object's `ctx` this uses. The history's methods are the platform's, by their names: absent, it keeps none.
export interface DurableState {
  readonly storage: DurableStorage & {
    setAlarm(at: number): Promise<void>;
    getCurrentBookmark?(): Promise<string>;
    onNextSessionRestoreBookmark?(bookmark: string): Promise<string>;
  };
  blockConcurrencyWhile<R>(fn: () => Promise<R>): Promise<R>;
  waitUntil(work: Promise<unknown>): void;
  abort?(reason?: string): void;
}

// The platform's history of the object's database (server/recovery.ts), or null. The restart is the object's abort,
// RESTART_MS later, while the object stays up for it; the platform starts it again at the next request.
export function pastOf(ctx: DurableState): Past | null {
  const { storage } = ctx;
  if (storage.getCurrentBookmark === undefined || storage.onNextSessionRestoreBookmark === undefined || ctx.abort === undefined) return null;
  return {
    now: () => storage.getCurrentBookmark!(),
    backAtNextStart: (bookmark) => storage.onNextSessionRestoreBookmark!(bookmark),
    restart: () => ctx.waitUntil(wallWait(RESTART_MS)
      .then(() => ctx.abort!("the database is put back at this start (POST /factory/recovery)"))
      .catch((err: unknown) => logError("restart", err))),
  };
}

// The Durable Object class, given how to reach GitHub, the alert channel and the
// clock from the Worker's bindings and the object's database. The Worker that routes
// to it (issue 08) exports `factoryObject(wire)` under the class name in wrangler.toml.
export function factoryObject<E>(wire: (env: E, db: Sql) => Wiring) {
  return class FactoryObject {
    readonly factory: Factory;

    constructor(ctx: DurableState, env: E) {
      this.ctx = ctx;
      const db = durableSql(ctx.storage);
      // The wiring's own reads (the GitHub adapter's callbacks) go through the Factory's timed database too (#292).
      const timed: Sql = {
        exec: (q, p) => this.factory.x.db.exec(q, p),
        iterate: (q, p) => this.factory.x.db.iterate(q, p),
        transaction: (fn) => this.factory.x.db.transaction(fn),
      };
      this.factory = new Factory(db, wire(env, timed), (at) => ctx.storage.setAlarm(at), pastOf(ctx));
      void ctx.blockConcurrencyWhile(() => logged("start", () => this.factory.start()));
    }

    readonly ctx: DurableState;

    async alarm(): Promise<void> {
      // The work the alarm started runs on after it: the object stays up for it.
      // `raise` empties the failures as it throws: each is printed by one of these two.
      this.ctx.waitUntil(logged("background", () => this.factory.settled()));
      await logged("alarm", () => this.factory.alarm());
    }
  };
}
