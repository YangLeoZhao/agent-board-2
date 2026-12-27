// One event, one transaction: load the state, call `step`, check the runtime
// invariants (design §13.4), then write the changed rows, the effects and the
// event. Nothing here decides anything about a ticket.
//
// A transition that breaks an invariant or a constraint is rolled back. A
// second transaction then records the event as rejected and feeds
// InvariantViolated through `step`, which halts the factory.
import { DAY_MS, PASSES, WINDOW_MS } from "../core/door.ts";
import { ready } from "../core/order.ts";
import { MAX_AFTER, orderOf, step, type NewEffect, type State, type StepEvent, type StepResult } from "../core/step.ts";
import type { Seat } from "../core/ticket.ts";
import type {
  Actor, Config, Event, EventKind, EventPayloads, EventRejection, FactoryRow, FaultRow, Finding, JobId, JobRow, ProposalRow, ReviewResult, RunnerRow, Seq,
  TicketId, TicketRow, Ts,
} from "../core/types.ts";
import { QUESTIONS } from "../core/types.ts";
import { MIGRATIONS, type Migration } from "./migrations.ts";
import { ConstraintError, type Sql, type SqlRow, type SqlValue } from "./sql.ts";

export interface Env {
  readonly config: Config;
  readonly prompts: State["prompts"];
}

// An event as it arrives: the store numbers it. `ticket_id` is the caller's
// when it knows the ticket (EffectFailed needs it); otherwise the store files
// the event under the first ticket `step` acted on.
export type Incoming = { readonly ts: Ts; readonly actor: Actor; readonly ticket_id: TicketId | null; readonly dedup: string | null } & Event;

export interface Answer {
  readonly seq: Seq;
  readonly actions: readonly string[];
  readonly rejected: EventRejection | null;
}

// ---------------------------------------------------------------- rows

export type Table = "factory" | "tickets" | "jobs" | "runners" | "events" | "effects" | "faults" | "proposals";

// The columns stored as 0/1 and as JSON text. The rest are stored as they are.
const BOOL: Record<Table, readonly string[]> = {
  factory: ["halted", "main_red"],
  tickets: ["archived", "job_fresh", "slot", "approved", "up_to_date", "owner_lane", "owner_ok", "ci_retried", "ci_red", "pinned", "hard"],
  jobs: [],
  runners: ["enabled", "limited"],
  events: [],
  effects: [],
  faults: [],
  proposals: [],
};
const JSON_COLS: Record<Table, readonly string[]> = {
  factory: ["seats"],
  tickets: ["ci_seen", "merge_rec", "owner_reviews", "rev_open", "rev_fresh", "rev_yes", "after"],
  jobs: ["inputs", "result", "usage", "outside"],
  runners: ["can"],
  events: ["payload", "actions", "ticket_after"],
  effects: ["payload"],
  faults: ["detail"],
  proposals: ["answers"],
};
function sets(cols: Record<Table, readonly string[]>): Record<Table, ReadonlySet<string>> {
  const out = {} as Record<Table, ReadonlySet<string>>;
  for (const t of Object.keys(cols) as Table[]) out[t] = new Set(cols[t]);
  return out;
}
const BOOL_SET = sets(BOOL);
const JSON_SET = sets(JSON_COLS);

function encode(table: Table, row: object): [string[], SqlValue[]] {
  const cols = Object.keys(row);
  const vals = Object.values(row).map((v: unknown, i): SqlValue => {
    const c = cols[i]!;
    if (BOOL_SET[table].has(c)) return v ? 1 : 0;
    if (JSON_SET[table].has(c)) return v === null ? null : JSON.stringify(v);
    return v as SqlValue;
  });
  return [cols, vals];
}

function decode<R>(table: Table, row: SqlRow): R {
  const out: Record<string, unknown> = {};
  for (const [c, v] of Object.entries(row)) {
    out[c] = BOOL_SET[table].has(c) ? v === 1 : JSON_SET[table].has(c) ? JSON.parse(v as string) : v;
  }
  return out as R;
}

function insert(db: Sql, table: Table, row: object): void {
  const [cols, vals] = encode(table, row);
  db.exec(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, vals);
}

function upsert(db: Sql, table: Table, row: { id: number }): void {
  const [cols, vals] = encode(table, row);
  const set = cols.map((c) => `${c} = excluded.${c}`).join(", ");
  db.exec(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ON CONFLICT (id) DO UPDATE SET ${set}`, vals);
}

// The partial index `unsettled` (server/schema.sql), word for word.
// Archived tickets too: archiving hides a ticket, it ends no wait.
export const UNSETTLED =
  "phase NOT IN ('idle', 'merged') AND (phase != 'parked' OR archived = 0 OR park_reason = 'merged-outside')";

// The partial index `working` (server/schema.sql), word for word.
export const WORKING = "phase NOT IN ('idle', 'hold', 'parked', 'merged')";

// The partial index `live_fix` (server/schema.sql), word for word: proposals being checked, or fixes unfinished.
export const LIVE_FIX = "state IN ('open', 'approved')";

export function byId<R extends { id: number }>(db: Sql, table: Table, where = "", params: readonly SqlValue[] = []): Record<number, R> {
  const rows = db.exec(`SELECT * FROM ${table}${where === "" ? "" : ` WHERE ${where}`}`, params).map((r) => decode<R>(table, r));
  return Object.fromEntries(rows.map((r) => [r.id, r]));
}

// The next id of each kind of row, in one statement. A history started afresh resumes each count where
// its first event says (HistoryStarted): the old history's ids stay unique in the world.
function nextIds(db: Sql): State["next"] {
  const next = (table: Table) => `(SELECT COALESCE(MAX(id), 0) + 1 FROM ${table})`;
  const at = (table: Table, kind: string) =>
    `MAX(${next(table)}, COALESCE((SELECT json_extract(payload, '$.next.${kind}') FROM first), 1)) AS ${kind}`;
  const r = db.exec(`WITH first AS (SELECT payload FROM events WHERE seq = 1 AND kind = 'HistoryStarted' AND rejected IS NULL)
    SELECT ${at("tickets", "ticket")}, ${at("jobs", "job")}, ${at("effects", "effect")}, ${at("faults", "fault")}, ${at("proposals", "proposal")}, ${next("runners")} AS runner`)[0]!;
  return { ticket: r.ticket as number, job: r.job as number, effect: r.effect as number, fault: r.fault as number, runner: r.runner as number, proposal: r.proposal as number };
}
const nextSeq = (db: Sql): Seq => db.exec("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM events")[0]!.n as number;

// One row by id, decoded. The factory's is id 1.
export function row<R>(db: Sql, table: Table, id: number): R | undefined {
  const r = db.exec(`SELECT * FROM ${table} WHERE id = ?`, [id])[0];
  return r === undefined ? undefined : decode<R>(table, r);
}
export const factoryRow = (db: Sql): FactoryRow => row<FactoryRow>(db, "factory", 1)!;

// A review's findings as the pull request is shown them, with the seat that wrote them: an outside seat's are posted
// as its own (server/github/calls.ts). Null for a build, an unknown job, or a review not yet answered.
export interface PostedReview {
  readonly seat: Seat;
  readonly findings: readonly Finding[];
}
export function reviewOf(db: Sql, job: JobId): PostedReview | null {
  const j = row<JobRow>(db, "jobs", job);
  return j?.kind === "review" && j.seat !== null && j.result !== null ? { seat: j.seat, findings: (j.result as ReviewResult).findings } : null;
}

// The whole state `step` reads.
export function load(db: Sql, env: Env): State {
  return {
    config: env.config,
    prompts: env.prompts,
    factory: decode<FactoryRow>("factory", db.exec("SELECT * FROM factory WHERE id = 1")[0]!),
    tickets: byId(db, "tickets"),
    jobs: byId(db, "jobs"),
    runners: byId(db, "runners"),
    faults: byId(db, "faults"),
    proposals: byId(db, "proposals"),
    next: nextIds(db),
  };
}

// The working set `step` and `INVARIANTS` need for one event, from indexed parts only, so that
// its cost does not grow with history (#217): the active tickets (found through `unsettled`: a
// ticket at rest, held or parked, is read only when named), the tickets the event names
// (by id, by its open PR, by its job), their live jobs and the event's, the pushed builds the stale
// post-push guard reads (`isLaggingPushRead`: found through the ticket's own events, where every
// lease of a job is filed), the open faults and the one it names; and what the door reads (#406): the live
// proposals, those of the last 24 hours and the ones the event or a loaded ticket names, then for each every
// proposal of its parent, that parent, and the fixes, at rest or not. A list of ids is bound as one
// JSON parameter: a Durable Object binds at most 100. UNION ALL, as UNION would
// sort by id and so read `jobs` whole.
export function loadForEvent(db: Sql, env: Env, e: Incoming): State {
  const p = e.payload as Record<string, unknown>;
  const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
  const named = [e.ticket_id, num(p.ticket), num(p.parent)].filter((id) => id !== null);
  const job = num(p.job);
  const tickets = byId<TicketRow>(db, "tickets", `id IN (SELECT id FROM tickets WHERE ${WORKING}
    UNION ALL SELECT value FROM json_each(?) UNION ALL SELECT id FROM tickets WHERE pr = 'open' AND pr_number = ?
    UNION ALL SELECT ticket_id FROM jobs WHERE id = ?)`, [JSON.stringify(named), num(p.pr_number), job]);
  const loaded = JSON.stringify(Object.keys(tickets).map(Number));
  const next = nextIds(db);
  // None was ever made: nothing to read, and an event costs what it did before the door.
  const proposals = next.proposal === 1 ? {} : byId<ProposalRow>(db, "proposals", `parent IN (SELECT parent FROM proposals WHERE ${LIVE_FIX}
    UNION ALL SELECT parent FROM proposals WHERE proposed_at > ? UNION ALL SELECT parent FROM proposals WHERE id = ?
    UNION ALL SELECT parent FROM proposals WHERE ticket IN (SELECT value FROM json_each(?))
    UNION ALL SELECT value FROM json_each(?))`, [e.ts - DAY_MS, num(p.proposal), loaded, loaded]);
  const kin = Object.values(proposals).flatMap((x) => (x.ticket === null ? [x.parent] : [x.parent, x.ticket])).filter((id) => tickets[id] === undefined);
  if (kin.length > 0) Object.assign(tickets, byId<TicketRow>(db, "tickets", "id IN (SELECT value FROM json_each(?))", [JSON.stringify(kin)]));
  const ts = Object.values(tickets);
  const referenced = [...ts.map((t) => t.job_id), job].filter((id) => id !== null);
  const lagging = ts.filter((t) => t.pr === "open" && t.observed_at === null).map((t) => t.id);
  const jobs = byId<JobRow>(db, "jobs", `id IN (SELECT id FROM jobs WHERE state IN ('queued', 'leased')
    UNION ALL SELECT value FROM json_each(?)
    UNION ALL SELECT jobs.id FROM events JOIN jobs ON jobs.id = events.job_id
      WHERE events.ticket_id IN (SELECT value FROM json_each(?)) AND jobs.kind = 'build' AND jobs.outcome = 'pushed')`,
  [JSON.stringify(referenced), JSON.stringify(lagging)]);
  // Names suffice for validation and readiness; their old jobs and proposals are not needed.
  const leasing = e.kind === "LeaseGranted" ? jobs[e.payload.job] : undefined;
  const after = leasing?.kind === "build" ? tickets[leasing.ticket_id]?.after
    : e.kind === "TicketCreated" || e.kind === "TicketEdited" ? e.payload.after : undefined;
  if (Array.isArray(after) && after.length <= MAX_AFTER) {
    const missing = after.filter((id) => Number.isInteger(id) && tickets[id] === undefined);
    if (missing.length > 0) Object.assign(tickets, byId<TicketRow>(db, "tickets", "id IN (SELECT value FROM json_each(?))", [JSON.stringify(missing)]));
  }
  const faults = byId<FaultRow>(db, "faults", "id IN (SELECT id FROM faults WHERE resolved_seq IS NULL UNION ALL SELECT ?)", [num(p.fault)]);
  return {
    config: env.config,
    prompts: env.prompts,
    factory: decode<FactoryRow>("factory", db.exec("SELECT * FROM factory WHERE id = 1")[0]!),
    tickets,
    jobs,
    runners: byId(db, "runners"),
    faults,
    proposals,
    next,
  };
}

// A new database: the schema, the factory row it starts from, and schema_migrations
// stamped to the latest migration in the same transaction.
export function init(
  db: Sql,
  schema: string,
  factory: FactoryRow,
  migrations: readonly Migration[] = MIGRATIONS,
): void {
  db.transaction(() => create(db, schema, factory, migrations));
}

function create(db: Sql, schema: string, factory: FactoryRow, migrations: readonly Migration[]): void {
  for (const statement of schema.split(/;\n/)) if (statement.trim() !== "") db.exec(statement);
  upsert(db, "factory", factory);
  if (db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").length > 0) {
    for (const m of migrations) {
      db.exec("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)", [m.version, factory.tick_at]);
    }
  }
}

// ---------------------------------------------------------------- invariants

// The rows one transition changed, with the states around it.
export interface Transition {
  readonly before: State;
  readonly after: State;
  readonly tickets: readonly TicketRow[];
  readonly jobs: readonly JobRow[];
  readonly effects: readonly NewEffect[];
  readonly ts: Ts; // the event's
}

// An invariant names the ticket it finds broken, or null if it holds.
export type Invariant = readonly [name: string, breach: (x: Transition) => TicketId | null];

const BUSY: ReadonlySet<string> = new Set(["build", "ci", "review", "owner", "queued", "merge", "merging"]);
const live = (j: JobRow): boolean => j.state === "queued" || j.state === "leased";
const find = <V>(xs: readonly V[], bad: (v: V) => boolean, ticket: (v: V) => TicketId): TicketId | null => {
  const v = xs.find(bad);
  return v === undefined ? null : ticket(v);
};
// The changed tickets, and the tickets of the changed jobs, as they are after.
const touched = (x: Transition): TicketRow[] => {
  const ids = new Set([...x.tickets.map((t) => t.id), ...x.jobs.map((j) => j.ticket_id)]);
  return [...ids].map((id) => x.after.tickets[id]!);
};
const merged = (field: "tested" | "reviewed" | "owner" | "approved") => (x: Transition) =>
  find(x.tickets, (t) => t.merge_rec !== null && !t.merge_rec[field], (t) => t.id);

export const INVARIANTS: readonly Invariant[] = [
  // In build a ticket's one live job is its job_id, a build. In review it has one for each seat of `rev_open`, some and
  // only seats required, and job_id is the oldest. In any other phase it has none.
  ["OneJob", (x) => {
    const liveOf = new Map<TicketId, JobRow[]>();
    for (const j of Object.values(x.after.jobs)) if (live(j)) liveOf.set(j.ticket_id, [...(liveOf.get(j.ticket_id) ?? []), j]);
    return find(touched(x), (t) => {
      const js = (liveOf.get(t.id) ?? []).sort((a, b) => a.id - b.id);
      const seats = js.map((j) => j.seat);
      if (t.phase !== "review" && t.rev_open.length > 0) return true;
      if (t.phase === "build") return js.length !== 1 || js[0]!.id !== t.job_id || js[0]!.kind !== "build";
      if (t.phase !== "review") return js.length !== 0 || t.job_id !== null;
      return js.length === 0 || js[0]!.id !== t.job_id || js.some((j) => j.kind !== "review") ||
        seats.length !== t.rev_open.length || t.rev_open.some((r) => !seats.includes(r) || !x.after.factory.seats.includes(r));
    }, (t) => t.id);
  }],
  ["Ordered", (x) => find(x.jobs, (j) => j.kind === "build" && j.state === "leased" && x.before.jobs[j.id]?.state !== "leased" &&
    !ready(orderOf(x.after.tickets, x.after.factory.main_sha), j.ticket_id), (j) => j.ticket_id)],
  ["WorkNeedsApproval", (x) => find(x.tickets, (t) => BUSY.has(t.phase) && !(t.approved && t.approved_hash === t.spec_hash), (t) => t.id)],
  ["SlotShape", (x) => {
    const holders = Object.values(x.after.tickets).filter((t) => t.slot).length;
    return find(x.tickets, (t) =>
      ((t.phase === "merge" || t.phase === "merging") && !t.slot) ||
      (t.slot && t.phase !== "merge" && t.phase !== "ci" && t.phase !== "merging") ||
      (t.slot && holders > 1) ||
      (t.phase === "queued") !== (t.queued_seq !== null), (t) => t.id); // Queue's SlotShape: the queue is the waiting tickets
  }],
  // Queue's FrontTested: the ticket at the front, deciding, passed CI on its head.
  ["FrontTested", (x) => find(x.tickets, (t) => t.phase === "merge" && t.ci !== "pass", (t) => t.id)],
  ["MergeRecorded", (x) => find(x.tickets, (t) => (t.phase === "merged") !== (t.merge_rec !== null), (t) => t.id)],
  ["MainGreen", merged("tested")],
  ["ReviewedMerge", merged("reviewed")],
  ["OwnerMerge", merged("owner")],
  ["ApprovedMerge", merged("approved")],
  ["NoHaltBreach", (x) => (x.after.factory.halted ? find(x.effects, (e) => e.kind === "MergePr", (e) => e.ticket_id!) : null)],
  ["LeaseShape", (x) => find(x.jobs, (j) => (j.state === "leased") !== (j.token !== null) || (j.token !== null) !== (j.runner_id !== null), (j) => j.ticket_id)],
  ["OneLiveHolder", (x) => find(x.jobs, (j) =>
    j.state === "leased" && Object.values(x.after.jobs).some((k) => k.id !== j.id && k.state === "leased" && k.runner_id === j.runner_id),
  (j) => j.ticket_id)],
  ["MergedStays", (x) => find(x.tickets, (t) => x.before.tickets[t.id]?.phase === "merged" && t.phase !== "merged", (t) => t.id)],
  // The owner's rule for the door (#406), read from the rows alone: a ticket is born at work only from a proposal of
  // the same words, for a ticket of the owner's, with two passes from different runners enabled and able to review, neither
  // the proposer, no veto, and its window closed; the door open and the factory running.
  ["DoorApproval", (x) => find(x.tickets, (t) => {
    if (x.before.tickets[t.id] !== undefined || t.phase === "idle") return false;
    const ps = Object.values(x.after.proposals);
    const p = ps.find((q) => q.ticket === t.id);
    if (p === undefined || p.title !== t.title || p.body !== t.body || ps.some((q) => q.ticket === p.parent)) return true;
    const passes = new Set(p.answers.map((a) => a.runner).filter((r) => r !== p.proposer && x.after.runners[r]?.enabled && x.after.runners[r].can.includes("review")));
    const { door, halted } = x.before.factory;
    return passes.size < PASSES || p.answers.some((a) => QUESTIONS.some((q) => a[q] !== true)) || x.ts - p.proposed_at < WINDOW_MS || door !== "open" || halted;
  }, (t) => t.id)],
  // A parked ticket goes back to work without a new approval of its owner's only once for each, for a merged fix,
  // and on the words that approval was for.
  ["MachineRetryOnce", (x) => find(x.tickets, (t) => {
    const was = x.before.tickets[t.id];
    if (was?.phase !== "parked" || t.phase === "parked" || t.approval_no !== was.approval_no) return false;
    const fixes = Object.values(x.after.proposals).filter((p) => p.parent === t.id && p.state === "retried" && p.parent_approval === t.approval_no);
    return was.archived || was.approved_hash !== was.spec_hash || fixes.length !== 1 || x.after.tickets[fixes[0]!.ticket!]?.phase !== "merged";
  }, (t) => t.id)],
];

class Violation extends Error {
  readonly invariant: string;
  readonly ticket: TicketId | null;
  constructor(invariant: string, ticket: TicketId | null) {
    super(`${invariant} broken at T${ticket}`);
    this.invariant = invariant;
    this.ticket = ticket;
  }
}

// ---------------------------------------------------------------- one event

// The ticket an event is filed under: the caller's, else the first one an action touched, else the row it made.
function subject(e: Incoming, r: StepResult): TicketId | null {
  if (e.ticket_id !== null) return e.ticket_id;
  for (const a of r.trace) {
    if (a.spec === "Lease") return r.state.jobs[a.job]!.ticket_id; // a Door action names its ticket, as a Ticket action does
    if (a.ticket !== null) return a.ticket;
  }
  return r.rows.tickets[0]?.id ?? null;
}

// `ticket_after` is the ticket as the event left it: changed, or as it stood when `step`
// refused the event, so that why it was refused can be named again later (ownerRefusal).
// `config_hash` is the factory row's, as `commit` loaded it, or read here.
function record(db: Sql, e: Incoming, seq: Seq, ticket: TicketId | null, r: StepResult | null, configHash?: string): Answer {
  const lease = r?.trace.find((a) => a.spec === "Lease");
  const answer: Answer = { seq, actions: r === null ? [] : r.actions, rejected: r === null ? "invariant" : r.rejected };
  const stood = r !== null && r.rejected !== null && ticket !== null ? row<TicketRow>(db, "tickets", ticket) : undefined;
  insert(db, "events", {
    seq, ts: e.ts, kind: e.kind, actor: e.actor, ticket_id: ticket, job_id: lease?.spec === "Lease" ? lease.job : null,
    dedup: e.dedup, payload: e.payload, actions: answer.actions, rejected: answer.rejected,
    ticket_after: stood ?? r?.rows.tickets.find((t) => t.id === ticket) ?? null,
    config_hash: configHash ?? (db.exec("SELECT config_hash FROM factory WHERE id = 1")[0]!.config_hash as string),
  });
  return answer;
}

// What `step` makes of an event, and the state it read, decides whether it is written (applyIf).
export type Keep = (r: StepResult, before: State) => boolean;
class Unkept extends Error {}

// Step, check and write, or throw Violation. The caller's transaction rolls it back.
function commit(db: Sql, env: Env, e: Incoming, seq: Seq, keep?: Keep, beforeMergeMarker = false): Answer {
  const before = loadForEvent(db, env, e);
  const r = step(before, { ...e, seq } as StepEvent);
  if (keep !== undefined && !keep(r, before)) throw new Unkept();
  const ticket = subject(e, r);
  const x: Transition = { before, after: r.state, tickets: r.rows.tickets, jobs: r.rows.jobs, effects: r.effects, ts: e.ts };
  for (const [name, breach] of INVARIANTS) {
    const t = breach(x);
    if (t !== null) throw new Violation(name, t);
  }
  try {
    // A fix is born with its job, and each names the other: the keys are checked at the commit.
    if (r.rows.proposals.some((p) => p.ticket !== null)) db.exec("PRAGMA defer_foreign_keys = ON");
    if (r.rows.factory !== null) upsert(db, "factory", r.rows.factory);
    for (const row of r.rows.runners) upsert(db, "runners", row);
    for (const row of r.rows.faults) upsert(db, "faults", row);
    for (const row of r.rows.jobs) upsert(db, "jobs", row);
    for (const f of r.effects) {
      insert(db, "effects", { ...f, state: "pending", attempts: 0, due: e.ts, error: null, created_seq: seq, result_seq: null });
    }
    const tickets = beforeMergeMarker ? r.rows.tickets.map((t) => ({ ...t, merged_over: null })) : r.rows.tickets;
    // `one_slot` is checked at each statement: a ticket giving up the slot is written before one taking it.
    for (const row of [...tickets].sort((a, b) => Number(a.slot) - Number(b.slot))) upsert(db, "tickets", row);
    for (const row of r.rows.proposals) upsert(db, "proposals", row); // after the tickets it names
    return record(db, e, seq, ticket, beforeMergeMarker ? { ...r, rows: { ...r.rows, tickets } } : r, before.factory.config_hash);
  } catch (err) {
    if (err instanceof ConstraintError) throw new Violation("constraint", ticket);
    throw err;
  }
}

const answerOf = (row: SqlRow): Answer => ({
  seq: row.seq as number, actions: JSON.parse(row.actions as string), rejected: row.rejected as EventRejection | null,
});

// What `step` would do with an event now, writing nothing. The timers and the
// observer apply an event only if this shows it would be taken, or change something.
export function preview(db: Sql, env: Env, e: Incoming): StepResult {
  return step(loadForEvent(db, env, e), { ...e, seq: nextSeq(db) } as StepEvent); // what `commit` will load
}

// Apply one event, with one load: only if `keep` holds, else nothing is written and the answer is
// null (server/observer.ts). A repeated `dedup` key writes nothing and gets the first answer.
export function applyIf(db: Sql, env: Env, e: Incoming, keep: Keep): Answer | null {
  try {
    return apply(db, env, e, keep);
  } catch (err) {
    if (err instanceof Unkept) return null;
    throw err;
  }
}

export function apply(db: Sql, env: Env, e: Incoming, keep?: Keep): Answer {
  try {
    return db.transaction(() => {
      const first = e.dedup === null ? undefined : db.exec("SELECT seq, actions, rejected FROM events WHERE dedup = ?", [e.dedup])[0];
      return first === undefined ? commit(db, env, e, nextSeq(db), keep) : answerOf(first);
    });
  } catch (err) {
    if (!(err instanceof Violation)) throw err;
    const violated = (seq: Seq): Incoming => ({
      ts: e.ts, actor: "server", ticket_id: err.ticket, dedup: null, kind: "InvariantViolated",
      payload: { invariant: err.invariant, ticket: err.ticket, event: seq },
    });
    try {
      return db.transaction(() => {
        const seq = nextSeq(db);
        const answer = record(db, e, seq, e.ticket_id, null);
        commit(db, env, violated(seq), seq + 1);
        return answer;
      });
    } catch {
      // InvariantViolated could not be applied either: the factory still halts.
      return db.transaction(() => {
        const seq = nextSeq(db);
        const answer = record(db, e, seq, e.ticket_id, null);
        refuse(db, violated(seq), seq + 1);
        return answer;
      });
    }
  }
}

// Whether the event at `seq` is this command: its kind, and its payload as stored (by JSON.stringify, each caller's
// keys in a fixed order). Not its actor or time: the same command from the browser and the command line is one.
export function madeFrom(db: Sql, seq: Seq, e: Pick<Incoming, "kind" | "payload">): boolean {
  const first = db.exec("SELECT kind, payload FROM events WHERE seq = ?", [seq])[0];
  return first !== undefined && first.kind === e.kind && first.payload === JSON.stringify(e.payload);
}

// One event inside the caller's transaction (the import's last, server/import.ts): `step`, the
// invariants and the write, or a throw that rolls the whole transaction back.
export const applyInside = (db: Sql, env: Env, e: Incoming): Answer => commit(db, env, e, nextSeq(db));

// Record an event as rejected for an invariant. An InvariantViolated that could
// not be applied halts the factory by a direct write.
function refuse(db: Sql, e: Incoming, seq: Seq): void {
  record(db, e, seq, e.ticket_id, null);
  if (e.kind === "InvariantViolated") {
    db.exec("UPDATE factory SET halted = 1, halt_reason = 'invariant', halt_seq = COALESCE(halt_seq, ?) WHERE id = 1", [seq]);
  }
}

// The columns written outside `step` (server/do.ts, server/effects.ts). They are
// not logged: no decision of `step` reads them, so the log does not need them.
// `rebuild` copies them from the source database, so an effect that ran is never
// brought back as `pending`.
export const UNLOGGED: Readonly<Partial<Record<Table, readonly string[]>>> = {
  factory: ["tick_at", "config_hash"],
  jobs: ["expires_at"],
  runners: ["last_seen_at", "version", "asked_at"],
  effects: ["state", "attempts", "due", "error", "result_seq", "started_at", "fault_id"],
  faults: ["notified_at", "notify_count", "issue_number"],
};

export interface LoggedEventRow {
  readonly seq: Seq;
  readonly ts: Ts;
  readonly kind: EventKind;
  readonly actor: Actor;
  readonly ticket_id: TicketId | null;
  readonly dedup: string | null;
  readonly payload: string;
  readonly actions: string;
  readonly rejected: EventRejection | null;
  readonly config_hash: string;
}

export type UnloggedSnapshot = Readonly<Partial<Record<Table, readonly SqlRow[]>>>;

// Replay a sequence of logged event rows into `into`, verifying every event
// reproduces the logged answer. Before `builtFrom` (migration 18), no head had a builder (T280).
// Before `mergedFrom` (migration 20), no ticket kept the main it merged over (T341).
// Without a migration time for it, the merge marker replays unchanged.
export function replayLoggedEvents(into: Sql, env: Env, rows: readonly LoggedEventRow[], builtFrom: Ts = 0, mergedFrom?: Ts): void {
  for (const row of rows) {
    const e = {
      ts: row.ts, actor: row.actor, ticket_id: row.ticket_id, dedup: row.dedup,
      kind: row.kind, payload: JSON.parse(row.payload),
    } as Incoming;
    const seq = row.seq;
    const cfgHash = row.config_hash;
    if (row.rejected === "invariant") {
      into.transaction(() => {
        into.exec("UPDATE factory SET config_hash = ? WHERE id = 1", [cfgHash]);
        refuse(into, e, seq);
      });
      continue;
    }
    const logged = answerOf(row as unknown as SqlRow);
    into.transaction(() => {
      into.exec("UPDATE factory SET config_hash = ? WHERE id = 1", [cfgHash]);
      const beforeMergeMarker = mergedFrom !== undefined && row.ts < mergedFrom;
      const replayed = commit(into, env, e, seq, undefined, beforeMergeMarker);
      if (JSON.stringify(replayed) !== JSON.stringify(logged)) {
        throw new Error(`rebuild: event ${seq} was logged as ${JSON.stringify(logged)} and replays as ${JSON.stringify(replayed)}`);
      }
      if (row.ts < builtFrom) into.exec("UPDATE tickets SET built_by = NULL WHERE built_by IS NOT NULL");
    });
  }
}

// Read the UNLOGGED columns from `db` for a rebuild, keyed by table name.
export function readUnlogged(db: Sql): UnloggedSnapshot {
  const out: Partial<Record<Table, SqlRow[]>> = {};
  for (const [table, cols] of Object.entries(UNLOGGED) as [Table, readonly string[]][]) {
    out[table] = db.exec(`SELECT id, ${cols.join(", ")} FROM ${table} ORDER BY id`);
  }
  return out;
}

// Apply a snapshot of UNLOGGED columns onto `into`, row by row.
export function applyUnlogged(into: Sql, snapshot: UnloggedSnapshot): void {
  into.transaction(() => {
    for (const [table, cols] of Object.entries(UNLOGGED) as [Table, readonly string[]][]) {
      const byRowId = new Map<number, SqlRow>();
      for (const r of snapshot[table] ?? []) byRowId.set(r.id as number, r);
      for (const r of into.exec(`SELECT id FROM ${table} ORDER BY id`)) {
        const id = r.id as number;
        const src = byRowId.get(id);
        if (src === undefined) throw new Error(`rebuild: ${table} ${id} is not in the source`);
        into.exec(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [...cols.map((c) => src[c] as SqlValue), id]);
      }
    }
  });
}

// Replay every event of `from` through `step` into `into`, a database that
// `init` made with the same factory row. An event the log rejected for an
// invariant was not applied, and is recorded so again without `step`. Every
// other event must replay to the answer the log holds, or rebuild throws.
// Then the UNLOGGED columns are copied from `from`, row by row.
export function rebuild(from: Sql, into: Sql, env: Env): void {
  const rows = from.exec(
    "SELECT seq, ts, kind, actor, ticket_id, dedup, payload, actions, rejected, config_hash FROM events ORDER BY seq",
  ) as unknown as LoggedEventRow[];
  const builtFrom = from.exec("SELECT applied_at FROM schema_migrations WHERE version = 18")[0]?.applied_at;
  const mergedFrom = from.exec("SELECT applied_at FROM schema_migrations WHERE version = 20")[0]?.applied_at;
  replayLoggedEvents(into, env, rows, typeof builtFrom === "number" ? builtFrom : 0, typeof mergedFrom === "number" ? mergedFrom : undefined);
  applyUnlogged(into, readUnlogged(from));
}

// ---------------------------------------------------------------- a fresh start

// What a fresh start discards, read in the transaction that discards it.
export interface HistoryCount {
  readonly last_seq: Seq;
  readonly events: number;
  readonly tickets: number;
}
export const historyCount = (db: Sql): HistoryCount => {
  const r = db.exec("SELECT COALESCE(MAX(seq), 0) AS last_seq, COUNT(*) AS events, (SELECT COUNT(*) FROM tickets) AS tickets FROM events")[0]!;
  return { last_seq: r.last_seq as Seq, events: r.events as number, tickets: r.tickets as number };
};

// Points inside the fresh start's transaction where a test makes it fail, as a restart would.
export type FreshPoint = "dropped" | "created" | "event" | "unlogged";

// One transaction: every table is dropped and made again from schema.sql, stamped at the
// latest migration, and the new log's first event is HistoryStarted, answered by `step`. The
// runners and the unlogged columns that outlive a history (tick_at, config_hash, runners'
// last_seen_at, version and asked_at) are carried over. Any failure leaves the old history as it was.
export function startAfresh(
  db: Sql,
  env: Env,
  schema: string,
  e: { readonly ts: Ts; readonly actor: Actor; readonly archive: string; readonly export_prefix: string; readonly expect: HistoryCount },
  migrations: readonly Migration[] = MIGRATIONS,
  fail: (at: FreshPoint) => void = () => {},
): Answer {
  return db.transaction(() => {
    const was = historyCount(db);
    if (JSON.stringify(was) !== JSON.stringify(e.expect)) throw new Error(`fresh start: the history moved, from ${JSON.stringify(e.expect)} to ${JSON.stringify(was)}`);
    const old = factoryRow(db);
    const runners = Object.values(byId<RunnerRow>(db, "runners"));
    const next = nextIds(db);
    db.exec("PRAGMA defer_foreign_keys = ON");
    const tables = db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'");
    for (const t of tables) db.exec(`DROP TABLE ${t.name as string}`);
    fail("dropped");
    create(db, schema, {
      id: 1, halted: false, halt_reason: null, halt_seq: null, main_sha: null, main_seen_at: null, baseline_sha: null,
      baseline: "unknown", next_token: 1, config_hash: old.config_hash, tick_at: old.tick_at,
      door: "owner", door_streak: 0, seats: ["claude"], main_red: false, // shut until the owner opens it
    }, migrations);
    fail("created");
    const first: Incoming = {
      ts: e.ts, actor: e.actor, ticket_id: null, dedup: null, kind: "HistoryStarted",
      payload: {
        archive: e.archive, export_prefix: e.export_prefix, previous: { last_seq: was.last_seq, tickets: was.tickets },
        next: { ticket: next.ticket, job: next.job, effect: next.effect, fault: next.fault, token: old.next_token, proposal: next.proposal },
        runners: runners.map(({ id, name, token_hash, enabled, limited, limited_since, paused_since, can }) => ({ id, name, token_hash, enabled, limited, limited_since, paused_since, can })),
        seats: [...old.seats], // a fresh start switches no required reviewer off (T204)
      },
    };
    const answer = commit(db, env, first, 1);
    if (answer.rejected !== null) throw new Error(`fresh start: HistoryStarted was refused (${answer.rejected})`);
    fail("event");
    for (const r of runners) db.exec("UPDATE runners SET last_seen_at = ?, version = ?, asked_at = ? WHERE id = ?", [r.last_seen_at, r.version, r.asked_at, r.id]);
    fail("unlogged");
    return answer;
  });
}
