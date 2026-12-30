// The owner's door: commands and reads over HTTP. The browser is signed in by
// Cloudflare Access; the command line (scripts/factory) sends a bearer token whose
// SHA-256 the Worker holds. A command becomes one event, with its Idempotency-Key as
// the event's `dedup`. Whether it is taken is `step`'s to say: a refusal is a rejected
// event in the log, answered 409 with the reason `step` gave and, for a ticket, why in
// the words of the design (`ownerRefusal`). Every answer to a command is read back from
// its event, so a repeated key gets the first answer if its command is the same, and a 409
// that does nothing if not: another kind, target or body. The SQL, fresh-start, import and recovery
// POSTs take a key and a JSON body too, but are not logged under the key. The setting of
// the required seats is logged when taken only (`setSeats`), and so is a rollout's resume:
// one that comes too late (`late`) is answered 409 and not logged.
import { CAPS } from "../core/door.ts";
import { RolloutEnds, haltOf } from "../core/halt.ts";
import { MAX_AFTER, MAX_EXPECTS, expectsOk, mixedCan, openLanes, ownerRefusal, seatsRefusal, waitingOn, type SeatsRefusal, type Waiting } from "../core/step.ts";
import { OUTSIDE, SEATS } from "../core/ticket.ts";
import { CAPABILITY, LANE } from "../core/types.ts";
import type { Actor, Config, Event, EventPayloads, FactoryRow, FaultRow, Hash, JobId, JobRow, ProposalRow, RunnerRow, Seq, TicketRow, Ts } from "../core/types.ts";
import { accessOwner, bearer, sameText, sha256Hex, type AccessConfig } from "./auth.ts";
import { dayJobs, dayRunners, mergesByHour, type DayEvent, type DayJob, type DayRunner } from "./day.ts";
import { diagnoseTicket } from "./diagnose.ts";
import type { Factory } from "./do.ts";
import { doorNow } from "./door-api.ts";
import { ReadOnlySqlError, runReadOnlySql } from "./export.ts";
import { lacks, missingOf } from "./expects.ts";
import { OUTSIDE_WAIT_MS, faultAction } from "./faults.ts";
import { Refused } from "./fresh.ts";
import { idOf, idempotencyKey, json, jsonType, keyUsed, list, maybe, count, flag, objectBody, positive, shaped, text, type Check } from "./http.ts";
import { afterWait, readOrder, type Order } from "./after.ts";
import { scrubText, shown } from "./log.ts";
import { WORKFLOWS_REFUSED, changesWorkflows } from "./owner-only.ts";
import { holdsBy, pausedDetail, pausesLeave, pauseTells, readWaits, ticketsWaiting, type Holds, type Pauses } from "./pause.ts";
import { WINDOW_MS, metrics, type Metrics, type MetricsEvent, type MetricsFault, type MetricsReview, type PriceTable } from "./metrics.ts";
import { RECENT_REVIEWS, dayReviews, type DayReview } from "./outside.ts";
import { RECOVERY, type RecoveryPoint } from "./recovery.ts";
import { byId, factoryRow, loadForEvent, madeFrom, row, type Incoming } from "./store.ts";
import type { Sql, SqlValue } from "./sql.ts";

export interface OwnerAuth {
  readonly access: AccessConfig | null; // null: no Access application yet, and every Access token is refused
  readonly token_hash: Hash; // SHA-256 of the command line's bearer token
}

// A runner not seen for this long is offline (design §3.6).
export const ONLINE_MS = 120_000;
export const EVENTS_PAGE = 500;
export const PROPOSALS_PAGE = 50;
// The merged tickets the list keeps, the latest by id: merged tickets are never archived by themselves.
export const RECENT_MERGED = 10;

// The owner, or null. An Access token, when one is sent, must be valid: a bad one is not
// passed over for the bearer token.
async function who(req: Request, auth: OwnerAuth, now: Ts): Promise<Actor | null> {
  const jwt = req.headers.get("cf-access-jwt-assertion");
  if (jwt !== null) return auth.access !== null && (await accessOwner(jwt, auth.access, now)) ? `owner:${auth.access.email}` : null;
  const token = bearer(req);
  return token !== null && sameText(await sha256Hex(token), auth.token_hash) ? "owner:cli" : null;
}

// ------------------------------------------------------------------ commands

type Build = (id: number, body: Record<string, unknown>) => Event;
interface Command {
  readonly method: string;
  readonly path: RegExp; // the id, if any, is its first group
  readonly body: Check;
  readonly ticket: boolean; // the id is a ticket's: the event is filed under it
  readonly runner?: true; // the id may be a runner's name
  readonly build: Build;
  readonly refuse?: (body: Record<string, unknown>) => string | null; // why a well-formed body is refused, answered 400
  readonly refuseTicket?: (t: TicketRow) => string | null; // why the ticket, as it stands, is refused, answered 400
  // Why the log, as the event would meet it, refuses the command: answered 409, and nothing is logged. Not asked of a
  // key the log has already, whose first answer stands.
  readonly late?: (db: Sql, body: Record<string, unknown>) => string | null;
}

const none = shaped({});
const lane: Check = (v) => typeof v === "string" && LANE.test(v);
const can: Check = (v) => list((x) => typeof x === "string" && CAPABILITY.test(x))(v) && (v as unknown[]).length > 0 && new Set(v as unknown[]).size === (v as unknown[]).length;
// An optional field goes into the event only when it was sent.
const opt = (b: Record<string, unknown>, k: string) => (b[k] === undefined ? {} : { [k]: b[k] });
// The tickets a ticket comes after, sorted: the same list in another order is the same request.
const afterList = list(positive);
const sortedAfter = (b: Record<string, unknown>) => (b.after === undefined ? {} : { after: [...(b.after as number[])].sort((x, y) => x - y) });
function refuseAfter(b: Record<string, unknown>): string | null {
  const after = (b.after ?? []) as number[];
  return after.length > MAX_AFTER || new Set(after).size !== after.length ? `after: at most ${MAX_AFTER} tickets, each once` : null;
}
// What main must hold before the ticket is built: each a path and a line in it, or the path alone (its text left out,
// null in the event). Left out of an edit, the ticket's stays.
const expectsList = list(shaped({ path: text, text: maybe(text) }, ["text"]));
const expectsOf = (b: Record<string, unknown>) =>
  b.expects === undefined ? {} : { expects: (b.expects as { path: string; text?: string | null }[]).map((x) => ({ path: x.path, text: x.text ?? null })) };
// Its words stand in rows, alarms and the page, and stay in the log: what server/log.ts would scrub or not show is
// refused here, by its own rules, and no refusal repeats the value. Entries are counted from 1.
function refuseExpects(b: Record<string, unknown>): string | null {
  const { expects = [] } = expectsOf(b);
  if (!expectsOk(expects)) return `expects: at most ${MAX_EXPECTS} files, each by its path in the repository, up to 200 letters, with a text of one line, up to 200 letters, or none`;
  const fields = expects.flatMap((x, i) => [[`the path of entry ${i + 1}`, x.path], [`the text of entry ${i + 1}`, x.text ?? ""]] as const);
  for (const [name, value] of fields) if (scrubText(value) !== value) return `expects: ${name} looks like a credential or an address: name something else`;
  for (const [name, value] of fields) if (shown(value, Infinity, " ").text !== value) return `expects: ${name} has a character that is not seen, a tab or a line break`;
  return null;
}
const refuseTicketBody = (b: Record<string, unknown>) => refuseAfter(b) ?? refuseExpects(b);
// The owner has pressed Halt after the event `seq`: of the log, only the events after it are read.
const askedSince = (db: Sql, seq: Seq): boolean =>
  db.exec("SELECT 1 FROM events WHERE seq > ? AND kind = 'Halted' AND json_extract(payload, '$.reason') = 'owner' LIMIT 1", [seq]).length > 0;
// A rollout's resume ends only the halt its event `if_halt` made, and only as core/halt.ts RolloutEnds says, given
// whether the owner has pressed Halt since: a Halt of his before it is the halt in force, `halt_seq` his event.
function haltedSince(db: Sql, b: Record<string, unknown>): string | null {
  if (b.if_halt === undefined) return null;
  const f = factoryRow(db);
  const seq = b.if_halt as Seq;
  return f.halt_seq === seq && RolloutEnds(haltOf(f), askedSince(db, seq)) !== null ? null : "halted-since";
}
const COMMANDS: readonly Command[] = [
  { method: "POST", path: /^\/tickets$/, ticket: false, body: shaped({ title: text, body: text, lane, hard: flag, after: afterList, expects: expectsList }, ["lane", "hard", "after", "expects"]), refuse: refuseTicketBody,
    build: (_, b) => ({ kind: "TicketCreated", payload: { title: b.title as string, body: b.body as string, ...opt(b, "lane"), ...opt(b, "hard"), ...sortedAfter(b), ...expectsOf(b) } }) },
  { method: "PUT", path: /^\/tickets\/([^/]+)$/, ticket: true, body: shaped({ version: count, title: text, body: text, lane, hard: flag, after: afterList, expects: expectsList }, ["lane", "hard", "after", "expects"]), refuse: refuseTicketBody,
    build: (id, b) => ({ kind: "TicketEdited", payload: { ticket: id, version: b.version as number, title: b.title as string, body: b.body as string, ...opt(b, "lane"), ...opt(b, "hard"), ...sortedAfter(b), ...expectsOf(b) } }) },
  // A ticket that changes a workflow is the owner's to make by hand (T411): refused before any build.
  { method: "POST", path: /^\/tickets\/([^/]+)\/approve$/, ticket: true, body: shaped({ spec_hash: text }),
    refuseTicket: (t) => (changesWorkflows(t.body) ? WORKFLOWS_REFUSED : null),
    build: (id, b) => ({ kind: "Approved", payload: { ticket: id, spec_hash: b.spec_hash as string } }) },
  { method: "POST", path: /^\/tickets\/([^/]+)\/stop$/, ticket: true, body: none,
    build: (id) => ({ kind: "Stopped", payload: { ticket: id } }) },
  { method: "POST", path: /^\/tickets\/([^/]+)\/archive$/, ticket: true, body: none,
    build: (id) => ({ kind: "TicketArchived", payload: { ticket: id } }) },
  { method: "POST", path: /^\/factory\/halt$/, ticket: false, body: shaped({ note: maybe(text) }, ["note"]),
    build: (_, b) => ({ kind: "Halted", payload: { reason: "owner", note: (b.note ?? null) as string | null } }) },
  // With `unless_red`, the owner's halt only, and over a red main it becomes the red main's (core/halt.ts ResumeUnlessRed).
  // With `if_halt` too, a rollout's, of the halt that event made, and only while the owner has set no other (T418).
  { method: "POST", path: /^\/factory\/resume$/, ticket: false, body: shaped({ unless_red: (v) => v === true, if_halt: positive }, ["unless_red", "if_halt"]),
    refuse: (b) => (b.if_halt !== undefined && b.unless_red !== true ? "if_halt: only with unless_red" : null),
    late: haltedSince,
    build: (_, b) => ({ kind: "Resumed", payload: b.unless_red === true ? { unless_red: true, ...opt(b, "if_halt") } : {} }) },
  // The doctor's door (#406): the owner's switch, and the only way the breaker is reset; or the number of proposals the
  // doctor may make in any 24 hours (T328). One of the two, never both.
  { method: "POST", path: /^\/factory\/door$/, ticket: false, body: (v) => shaped({ open: flag })(v) || shaped({ proposals_a_day: Number.isInteger })(v),
    build: (_, b) => ({ kind: "DoorSet", payload: "proposals_a_day" in b ? { proposals_a_day: b.proposals_a_day as number } : { open: b.open as boolean } }),
    refuse: (b) => ("proposals_a_day" in b && !CAPS.includes(b.proposals_a_day as number) ? `proposals_a_day: a whole number from ${CAPS[0]} to ${CAPS.at(-1)}` : null) },
  { method: "POST", path: /^\/faults\/([^/]+)\/ack$/, ticket: false, body: none,
    build: (id) => ({ kind: "FaultAcked", payload: { fault: id } }) },
  // The credential is made by the owner's client: only its hash ever reaches the server.
  { method: "POST", path: /^\/runners$/, ticket: false, body: shaped({ name: text, token_hash: text, can }, ["can"]),
    build: (_, b) => ({ kind: "RunnerRegistered", payload: { name: b.name as string, token_hash: b.token_hash as string, ...opt(b, "can") } }),
    refuse: (b) => (mixedCan((b.can ?? []) as string[]) ? "can: propose, check and review:instinct each stand alone in a key: register one key for each" : null) },
  { method: "DELETE", path: /^\/runners\/([^/]+)$/, ticket: false, body: none,
    build: (id) => ({ kind: "RunnerDisabled", payload: { runner: id } }) },
  { method: "PUT", path: /^\/runners\/([^/]+)$/, ticket: false, runner: true, body: shaped({ paused: flag }),
    build: (id, b) => ({ kind: "PauseSet", payload: { runner: id, paused: b.paused as boolean } }) },
];

function runnerNamed(db: Sql, text: string): number | null {
  const id = idOf(text);
  let name: string;
  try {
    name = decodeURIComponent(text);
  } catch {
    return null;
  }
  return (db.exec("SELECT id FROM runners WHERE id = ? OR name = ? ORDER BY id = ? DESC LIMIT 1", [id, name, id])[0]?.id ?? null) as number | null;
}

// The answer to the command logged at `seq`.
function answer(db: Sql, seq: Seq): Response {
  const e = db.exec("SELECT kind, ticket_id, payload, actions, rejected, ticket_after FROM events WHERE seq = ?", [seq])[0]!;
  const event = { kind: e.kind, payload: JSON.parse(e.payload as string) } as Event;
  if (e.rejected !== null) {
    if (event.kind === "PauseSet") {
      const why = e.rejected === "not-enabled" ? "already" : e.rejected === "invalid" ? "no-jobs" : null;
      return json(409, { seq, rejected: e.rejected, why });
    }
    const stood = e.ticket_after === null ? null : (JSON.parse(e.ticket_after as string) as TicketRow);
    const why = event.kind === "TicketCreated" || event.kind === "DoorSet" || stood !== null ? ownerRefusal(event, stood, openLanes(Object.values(byId<RunnerRow>(db, "runners")))) : null;
    return json(409, { seq, rejected: e.rejected, why });
  }
  if (event.kind === "TicketCreated") return json(200, { seq, ticket: e.ticket_id });
  // A halt of a factory already halted is logged and takes no action (core/step.ts). A red-main halt
  // becomes the owner's, and any halt, the owner's or not, lasts until the owner resumes.
  if (event.kind === "Halted" && e.actions === "[]") return json(200, { seq, already: "the factory was already halted: it stays halted until you resume it" });
  // A resume unless main is red that ended no halt handed it to the red main.
  if (event.kind === "Resumed" && event.payload.unless_red === true && e.actions === "[]") {
    return json(200, { seq, halted: "main is red: the factory stays halted, and resumes by itself once main is green" });
  }
  if (event.kind === "RunnerRegistered") {
    return json(200, { seq, runner: db.exec("SELECT id FROM runners WHERE name = ?", [event.payload.name])[0]!.id });
  }
  // A pause, or an unpause, says what the pauses leave with no runner, as it is now (server/pause.ts, T301).
  if (event.kind === "PauseSet") {
    const consequences = pauseTells(readWaits(db), event.payload.runner);
    return json(200, consequences.length === 0 ? { seq } : { seq, consequences });
  }
  return json(200, { seq });
}

// A key, then a JSON content type: the 400 that refuses either, or null.
function keyAndJson(req: Request): Response | null {
  const key = idempotencyKey(req);
  return key instanceof Response ? key : jsonType(req);
}

async function command(f: Factory, actor: Actor, c: Command, id: number, req: Request): Promise<Response> {
  const key = idempotencyKey(req);
  if (key instanceof Response) return key;
  const body = req.method === "DELETE" ? {} : await objectBody(req);
  if (body instanceof Response) return body;
  if (!c.body(body)) return json(400, { error: "body does not have this command's fields" });
  const refused = c.refuse?.(body) ?? null;
  if (refused !== null) return json(400, { error: refused });
  // Asked of the ticket as it is now: if its text changes after, the hash sent is no longer its own, and `step` refuses.
  // A ticket that does not exist goes on to `step`.
  const t = c.refuseTicket === undefined ? undefined : row<TicketRow>(f.x.db, "tickets", id);
  const why = t === undefined ? null : c.refuseTicket!(t);
  if (why !== null) return json(400, { error: why });
  const e = c.build(id, body);
  const dedup = `owner:${key}`;
  let late: string | null = null;
  // Looked at on the very state the event would meet (Factory.submit), so that nothing comes between.
  const a = await f.submit((): Incoming | null => {
    const made = { ts: f.x.clock.now(), actor, ticket_id: c.ticket ? id : null, dedup, ...e } as Incoming;
    if (c.late === undefined || f.x.db.exec("SELECT 1 FROM events WHERE dedup = ?", [dedup]).length > 0) return made;
    late = c.late(f.x.db, body);
    return late === null ? made : null;
  });
  if (a === null) return json(409, { why: late });
  // A used key writes nothing and gives the first event's seq: no lock is needed to see whose it was.
  if (!madeFrom(f.x.db, a.seq, e)) return keyUsed();
  return answer(f.x.db, a.seq);
}

// POST /factory/seats {seats}: the review seats required (T209), in any order; the event has them in the order of SEATS.
// It is filed under no ticket, and why `step` would refuse it cannot be told from the log afterwards: so it is refused
// here, on the very state the event would meet (Factory.submit), by `step`'s own function, and a refusal writes nothing.
// A repeat of a refused request is decided afresh; of one taken, gets its answer; its key with other seats, a 409.
const seatsBody = shaped({ seats: list((v) => typeof v === "string") });
async function setSeats(f: Factory, actor: Actor, req: Request): Promise<Response> {
  const { db, env } = f.x;
  const key = idempotencyKey(req);
  if (key instanceof Response) return key;
  const body = await objectBody(req);
  if (body instanceof Response) return body;
  if (!seatsBody(body)) return json(400, { error: "body does not have this command's fields" });
  const asked = body.seats as string[];
  if (asked.length === 0 || new Set(asked).size !== asked.length || !asked.every((s) => (SEATS as readonly string[]).includes(s))) {
    return json(400, { error: `seats: one or more of ${SEATS.join(", ")}, each once` });
  }
  const payload: EventPayloads["SeatsSet"] = { seats: SEATS.filter((s) => asked.includes(s)) };
  const dedup = `owner:${key}`;
  let why: SeatsRefusal | null = null;
  const taken = await f.submit((): Incoming | null => {
    const e: Incoming = { ts: f.x.clock.now(), actor, ticket_id: null, dedup, kind: "SeatsSet", payload };
    if (db.exec("SELECT 1 FROM events WHERE dedup = ?", [dedup]).length > 0) return e; // answered with the first
    why = seatsRefusal(loadForEvent(db, env, e), payload.seats);
    return why === null ? e : null;
  });
  if (taken === null) return json(409, { why });
  if (!madeFrom(db, taken.seq, { kind: "SeatsSet", payload })) return keyUsed();
  if (taken.rejected !== null) return json(409, { why: "systemic" }); // an invariant broke: the factory has halted
  return json(200, { seq: taken.seq });
}

// ------------------------------------------------------------------ reads

interface Enabled {
  readonly runners: readonly RunnerRow[];
  readonly holds: Holds;
  readonly order: () => Order;
}

// Every enabled runner, and what holds each back (server/pause.ts holdsBy). The open faults are read at the first use of
// `holds`, so a read in which no ticket waits for a runner reads them not at all. So are the tickets that come after
// others (server/after.ts readOrder), at the first ticket with a list whose build waits.
function enabledRunners(db: Sql): Enabled {
  let holds: Holds | null = null;
  let order: Order | null = null;
  return {
    runners: Object.values(byId<RunnerRow>(db, "runners", "enabled = 1")),
    holds: (r) => (holds ??= holdsBy(Object.values(byId<FaultRow>(db, "faults", "resolved_seq IS NULL"))))(r),
    order: () => (order ??= readOrder(db)),
  };
}

// A queued build that waits for tickets says for whom (server/after.ts afterWait), after a halt and before any runner.
// A queued job no free runner may take waits on runner:paused, seen or not (T302): on the paused runners whose unpause
// would free it, or on those open alarms hold (server/pause.ts pausedDetail). `waitingOn` is told of the runners seen
// within ONLINE_MS only.
function withWaiting(db: Sql, t: TicketRow, f: FactoryRow, enabled: Enabled, now: Ts) {
  // `job_id` is the oldest live job: when it is an outside seat's and a seat of the factory's own is open too,
  // `waitingOn` is given that seat's job (T206).
  let job = t.job_id === null ? null : row<JobRow>(db, "jobs", t.job_id)!;
  const own = t.rev_open.find((s) => !OUTSIDE.includes(s));
  if (job !== null && job.seat !== null && OUTSIDE.includes(job.seat) && own !== undefined) {
    job = Object.values(byId<JobRow>(db, "jobs", "ticket_id = ? AND COALESCE(seat, 'build') = ? AND state IN ('queued', 'leased')", [t.id, own]))[0] ?? job;
  }
  const seen = enabled.runners.filter((r) => r.last_seen_at !== null && r.last_seen_at > now - ONLINE_MS);
  const w = waitingOn(t, f, job, seen);
  // Stopped by the server, as main lacks what the ticket expects (server/expects.ts): says what, while it still expects it.
  const missing = missingOf(db, t);
  if (missing.length > 0) return { ...t, waiting: { on: w.on, detail: `main lacks ${lacks(missing)}` } satisfies Waiting };
  const after = w.on.startsWith("runner:") && t.phase === "build" && t.after.length > 0 ? afterWait(enabled.order(), t.id) : null;
  if (after !== null) return { ...t, waiting: after };
  const paused = w.on.startsWith("runner:") ? pausedDetail(enabled.holds, job!, t, enabled.runners) : null;
  if (paused !== null) return { ...t, waiting: { on: "runner:paused", detail: paused } satisfies Waiting };
  // #201: an owner wait whose diff no reading could vouch for says so, as its open fault does.
  const unverified = t.phase === "owner" && db.exec(
    "SELECT 1 FROM faults WHERE class = 'wait-owner' AND subject = ? AND resolved_seq IS NULL AND json_extract(detail, '$.reason') = 'diff-unverified'",
    [`T${t.id}`],
  ).length > 0;
  return { ...t, waiting: unverified ? { ...w, detail: "diff-unverified" } : w };
}

function events(db: Sql, where: string, params: readonly (number | string)[]) {
  return db.exec(`SELECT seq, ts, kind, actor, ticket_id, job_id, payload, actions, rejected FROM events WHERE ${where} ORDER BY seq LIMIT ${EVENTS_PAGE}`, params)
    .map((e) => ({ ...e, payload: JSON.parse(e.payload as string), actions: JSON.parse(e.actions as string) }));
}

function latestTicketEvents(db: Sql, id: number, page: number) {
  const rows = db
    .exec(
      `SELECT seq, ts, kind, actor, ticket_id, job_id, payload, actions, rejected FROM events WHERE ticket_id = ? ORDER BY seq DESC LIMIT ${page + 1}`,
      [id],
    )
    .map((e) => ({ ...e, payload: JSON.parse(e.payload as string), actions: JSON.parse(e.actions as string) }));
  const has_older_events = rows.length > page;
  const latest = (has_older_events ? rows.slice(0, page) : rows).reverse();
  return { events: latest, has_older_events };
}

// The tickets with an event at or after `from`, and the first such event, walking `events` back by its key
// a page at a time to the first older event.
function inWindow(db: Sql, from: Ts): { ids: Set<number>; first: Seq | null } {
  const ids = new Set<number>();
  let first: Seq | null = null; // the window's first event
  for (let below = Number.MAX_SAFE_INTEGER; ; ) {
    const page = db.exec(`SELECT seq, ts, ticket_id FROM events WHERE seq < ? ORDER BY seq DESC LIMIT ${EVENTS_PAGE}`, [below]);
    const older = page.findIndex((e) => (e.ts as number) < from);
    const inWindow = older < 0 ? page : page.slice(0, older);
    for (const e of inWindow) if (e.ticket_id !== null) ids.add(e.ticket_id as number);
    if (inWindow.length > 0) first = inWindow.at(-1)!.seq as Seq;
    if (older >= 0 || page.length < EVENTS_PAGE) break;
    below = page.at(-1)!.seq as number;
  }
  return { ids, first };
}

// The job an event is about: the one its lease actions are of, else its payload's. A `Cancel` in another job's
// event is named by neither, so each LeaseGranted carries the seq at which its job was settled, read by key.
const JOB_OF = "COALESCE(job_id, json_extract(payload, '$.job'))";
const SETTLED = "CASE kind WHEN 'LeaseGranted' THEN (SELECT j.settled_seq FROM jobs j WHERE j.id = json_extract(payload, '$.job')) END";

// The last 24 hours (server/metrics.ts), in reads by key or index: the tickets with an event in the window,
// walking `events` back by its key a page at a time to the first older event; then their whole timelines
// through `ticket_events`, the ids bound as one JSON parameter, with each report's usage and kind, each event's
// job, each lease's settling seq and the review seats open after it. Then the
// faults raised in the window, walking `faults` back by its key (ids rise with `raised_seq`) to the first
// raised before the window's first event, and the timestamps of their events by key, the seqs as one JSON parameter.
function metricsNow(db: Sql, now: Ts, table: PriceTable): Metrics {
  const { ids, first } = inWindow(db, now - WINDOW_MS);
  // Read the bounded review jobs and their event times alongside the ticket timelines.
  const rows = db.exec(
    `WITH recent_reviews AS (
       SELECT ticket_id, approval_no, seat, created_seq, settled_seq, outcome, json_extract(result, '$.sha') AS sha
       FROM jobs WHERE kind = 'review' ORDER BY created_seq DESC LIMIT ${RECENT_REVIEWS}
     )
     SELECT seq, ts, kind, actor, ticket_id, actions, json_extract(ticket_after, '$.phase') AS phase,
      json_extract(ticket_after, '$.park_reason') AS park_reason,
      CASE WHEN ticket_after IS NOT NULL THEN COALESCE(json_extract(ticket_after, '$.rev_open'), '[]') END AS rev_open,
      ${JOB_OF} AS job, ${SETTLED} AS settled,
      CASE kind WHEN 'TicketCreated' THEN json_extract(payload, '$.title') WHEN 'FixStep' THEN json_extract(ticket_after, '$.title') END AS title,
      CASE WHEN kind = 'JobReported' THEN CASE
        WHEN json_type(payload, '$.result.pushed') IS NOT NULL THEN 'build'
        WHEN json_type(payload, '$.result.verdict') IS NOT NULL THEN 'review' END END AS job_kind,
      CASE kind WHEN 'JobReported' THEN json_extract(payload, '$.result.usage') END AS usage, NULL AS review_jobs
     FROM events WHERE ticket_id IN (SELECT value FROM json_each(?))
     UNION ALL SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
       json_group_array(json_object('ticket_id', j.ticket_id, 'approval_no', j.approval_no, 'seat', j.seat,
         'created_seq', j.created_seq, 'settled_seq', j.settled_seq, 'created_at', c.ts, 'settled_at', s.ts, 'outcome', j.outcome, 'sha', j.sha))
     FROM recent_reviews j JOIN events c ON c.seq = j.created_seq JOIN events s ON s.seq = j.settled_seq
     WHERE j.seat IS NOT NULL`,
    [JSON.stringify([...ids])],
  );
  const reviews = JSON.parse(rows.find((e) => e.review_jobs !== null)!.review_jobs as string) as MetricsReview[];
  const timeline = rows.filter((e) => e.review_jobs === null).map((e) => ({
    ...e, actions: JSON.parse(e.actions as string), usage: e.usage === null ? null : JSON.parse(e.usage as string),
    rev_open: e.rev_open === null ? null : JSON.parse(e.rev_open as string),
  }) as unknown as MetricsEvent);
  return metrics(timeline, faultsSince(db, first), now, table, reviews);
}

// The jobs of the last 24 hours (server/day.ts): the tickets with an event in the window, as for the metrics;
// then their accepted events through `ticket_events`, the ids bound as one JSON parameter, each with its job, and each
// lease's job kind and settling seq by key. A LeaseGranted's `ticket_after` is null, and so is any that left the ticket as it was.
// Then each runner's sums: the runners, and when those registered in the window did, from the window's first event by key.
// The same events give the merges in each of the window's 24 hours. And the open tickets (openTickets). The same
// runners give the outside reviewers, every key with `check` or a `review:<seat>` by id; and the review jobs of the last
// 24 hours with their answers (server/outside.ts dayReviews), through the index `review_jobs`, each job's event by key.
// When some runner is paused, what the pauses leave (server/pause.ts) and the tickets that wait on each paused runner,
// from the open faults and the queued jobs and their tickets; with none paused, nothing more is read.
function dayNow(
  db: Sql, now: Ts, limits: { build: { wall_s: number }; review: { wall_s: number } },
): {
  window: { from: Ts; to: Ts }; jobs: DayJob[]; runners: (DayRunner & { tickets_waiting?: number })[]; merges_by_hour: number[];
  tickets: OpenTicket[]; reviewers: Reviewer[]; reviews: DayReview[]; pauses: Pauses | null;
} {
  const from = now - WINDOW_MS;
  const { ids, first } = inWindow(db, from);
  const rows = db.exec(
    `SELECT seq, ts, kind, ticket_id, actions, ticket_after IS NOT NULL AS changed, json_extract(ticket_after, '$.pr_number') AS pr,
      ${JOB_OF} AS job,
      CASE kind WHEN 'LeaseGranted' THEN json_extract(payload, '$.runner') END AS runner,
      CASE kind WHEN 'LeaseGranted' THEN (SELECT j.kind FROM jobs j WHERE j.id = json_extract(payload, '$.job')) END AS job_kind,
      ${SETTLED} AS settled,
      CASE kind WHEN 'JobReported' THEN json_extract(payload, '$.result.failed_step') END AS failed_step,
      CASE kind WHEN 'JobReported' THEN json_extract(payload, '$.result.leak') END AS leak,
      CASE kind WHEN 'JobReported' THEN substr(json_extract(payload, '$.result.note'), 1, 1000) END AS note
     FROM events WHERE ticket_id IN (SELECT value FROM json_each(?)) AND actions != '[]' ORDER BY ticket_id, seq`,
    [JSON.stringify([...ids])],
  );
  const events = rows.map((e) => ({
    ...e, actions: JSON.parse(e.actions as string), changed: e.changed === 1, leak: e.leak === null ? null : e.leak === 1,
  }) as unknown as DayEvent);
  const wall_ms = { build: limits.build.wall_s * 1000, review: limits.review.wall_s * 1000 };
  const settled = new Map(rows.filter((e) => e.settled !== null).map((e) => [e.job as JobId, e.settled as Seq]));
  const jobs = dayJobs(events, settled, from, wall_ms);
  const registered = new Map(first === null ? [] : db.exec(
    "SELECT ts, json_extract(payload, '$.name') AS name FROM events WHERE seq >= ? AND kind = 'RunnerRegistered' AND rejected IS NULL",
    [first],
  ).map((e) => [e.name as string, e.ts as Ts]));
  const runners = Object.values(byId<RunnerRow>(db, "runners"));
  const window = { from, to: now };
  const waits = runners.some((r) => r.paused_since !== null) ? readWaits(db) : null;
  const cards = dayRunners(runners, registered, jobs, window, ONLINE_MS)
    .map((r) => (waits === null || r.paused_since === null ? r : { ...r, tickets_waiting: ticketsWaiting(waits, [r.id]) }));
  return {
    window, jobs, runners: cards, merges_by_hour: mergesByHour(events, from),
    tickets: openTickets(db, now),
    reviewers: runners.filter((r) => r.can.some((c) => c === "check" || c.startsWith("review:"))).map(({ id, name, enabled, asked_at }) => ({ id, name, enabled, asked_at })),
    reviews: dayReviews(db, now),
    pauses: waits === null ? null : pausesLeave(waits),
  };
}

type Reviewer = Pick<RunnerRow, "id" | "name" | "enabled" | "asked_at">;

type OpenTicket = Pick<TicketRow, "id" | "title" | "phase"> & { waiting: Waiting; pr: number | null };

// Every ticket neither archived nor merged, by id, through the partial index `listed`: five fields each, picked by
// name, `waiting` as GET /tickets gives it, `pr` its pull request's number or null.
function openTickets(db: Sql, now: Ts): OpenTicket[] {
  const fr = factoryRow(db);
  const enabled = enabledRunners(db);
  const open = "id IN (SELECT id FROM tickets WHERE archived = 0 AND phase != 'merged')";
  return Object.values(byId<TicketRow>(db, "tickets", open)).map((t) => {
    const { id, title, phase, waiting } = withWaiting(db, t, fr, enabled, now);
    return { id, title, phase, waiting, pr: t.pr_number };
  });
}

// The faults raised at or after `first` (null: no event in the window, so none), with their events' timestamps.
function faultsSince(db: Sql, first: Seq | null): MetricsFault[] {
  if (first === null) return [];
  const faults: Pick<FaultRow, "class" | "raised_seq" | "acked_seq" | "resolved_seq">[] = [];
  for (let below = Number.MAX_SAFE_INTEGER; ; ) {
    const page = db.exec(`SELECT id, class, raised_seq, acked_seq, resolved_seq FROM faults WHERE id < ? ORDER BY id DESC LIMIT ${EVENTS_PAGE}`, [below]);
    const older = page.findIndex((f) => (f.raised_seq as number) < first);
    faults.push(...(older < 0 ? page : page.slice(0, older)) as unknown as typeof faults);
    if (older >= 0 || page.length < EVENTS_PAGE) break;
    below = page.at(-1)!.id as number;
  }
  if (faults.length === 0) return [];
  const seqs = new Set(faults.flatMap((f) => [f.raised_seq, f.acked_seq, f.resolved_seq].filter((s) => s !== null)));
  const ts = new Map(db.exec("SELECT seq, ts FROM events WHERE seq IN (SELECT value FROM json_each(?))", [JSON.stringify([...seqs])])
    .map((e) => [e.seq as Seq, e.ts as Ts]));
  const at = (s: Seq | null) => (s === null ? null : ts.get(s)!);
  return faults.map((f) => ({ class: f.class, raised_at: at(f.raised_seq)!, acked_at: at(f.acked_seq), resolved_at: at(f.resolved_seq) }));
}

// The limits the factory runs with, for the settings page: the config's, and the code's wait before the instinct alarm
// (server/faults.ts). Times are in seconds. The doctor's proposals a day, the owner's number, is the door's (`doorNow`).
export function limitsOf(config: Config) {
  return {
    build_s: config.limits.build.wall_s,
    review_s: config.limits.review.wall_s,
    max_files: config.limits.diff.max_files,
    max_bytes: config.limits.diff.max_bytes,
    max_work: config.budgets.max_work,
    max_env: config.budgets.max_env,
    stuck_s: config.timers.stuck_s,
    no_runner_s: config.timers.no_runner_s,
    outside_s: OUTSIDE_WAIT_MS / 1000,
  };
}

// When the owner last set each switch, for the settings page: the seats, the doctor's door, the doctor's proposals a day
// (a `DoorSet` with `proposals_a_day`, T328) and a resume, each the time of his latest such command taken; a resume is
// the later of the owner's and the factory's own (server/resume.ts). His commands are found by their keys (`owner:<key>`), and
// the factory's resumes by theirs (`resume:<halt_seq>`), through the index of `dedup`, so the log is not walked; a refused
// one is left out, and so is a resume that ended no halt (a resume unless main is red, over a red main). And `halted`, since when the factory is halted: the time of the event `halt_seq`, whoever halted it.
// Each is a time or null.
export function switchedAt(db: Sql): { seats: Ts | null; door: Ts | null; proposals: Ts | null; resumed: Ts | null; halted: Ts | null } {
  // The ends of each range are bound: the simulation's database takes no `;` inside the SQL.
  const at = new Map(db.exec(
    `SELECT CASE WHEN kind = 'DoorSet' AND json_type(payload, '$.proposals_a_day') IS NOT NULL THEN 'proposals' ELSE kind END AS k,
      max(ts) AS ts FROM events WHERE ((dedup >= ? AND dedup < ?) OR (dedup >= ? AND dedup < ? AND kind = 'Resumed')) AND rejected IS NULL
      AND kind IN ('SeatsSet', 'DoorSet', 'Resumed') AND NOT (kind = 'Resumed' AND actions = '[]') GROUP BY k`,
    ["owner:", "owner;", "resume:", "resume;"],
  ).map((e) => [e.k as string, e.ts as Ts]));
  const f = factoryRow(db);
  const halted = f.halted && f.halt_seq !== null ? ((db.exec("SELECT ts FROM events WHERE seq = ?", [f.halt_seq])[0]?.ts ?? null) as Ts | null) : null;
  return { seats: at.get("SeatsSet") ?? null, door: at.get("DoorSet") ?? null, proposals: at.get("proposals") ?? null, resumed: at.get("Resumed") ?? null, halted };
}

function read(f: Factory, path: string, query: URLSearchParams): Response {
  const { db } = f.x;
  const now = f.x.clock.now();
  const [, top, idText, more, extra] = path.split("/");
  const id = idOf(idText);
  if (top === "tickets" && idText === undefined) {
    const fr = factoryRow(db);
    const enabled = enabledRunners(db);
    // An archived ticket is left out of the list, and so is a merged one but the latest few by merge order (`phase_seq`);
    // each is still read by its id. Both branches walk their partial covering indexes (`listed` and `recent_merged`).
    const listed = `id IN (SELECT id FROM tickets WHERE archived = 0 AND phase != 'merged'
      UNION ALL SELECT id FROM (SELECT id FROM tickets WHERE archived = 0 AND phase = 'merged' ORDER BY phase_seq DESC LIMIT ${RECENT_MERGED}))`;
    return json(200, { tickets: Object.values(byId<TicketRow>(db, "tickets", listed)).map((t) => withWaiting(db, t, fr, enabled, now)) });
  }
  if (top === "tickets" && id !== null && more === "diagnose" && extra === undefined) {
    const diag = diagnoseTicket(db, id, now);
    return diag === null ? json(404, { error: "no such ticket" }) : json(200, diag);
  }
  if (top === "tickets" && id !== null && more === undefined) {
    const t = row<TicketRow>(db, "tickets", id);
    if (t === undefined) return json(404, { error: "no such ticket" });
    const page = query.get("events") ?? String(EVENTS_PAGE);
    if (!/^[1-9][0-9]*$/.test(page) || Number(page) > EVENTS_PAGE) return json(400, { error: `events: 1 to ${EVENTS_PAGE}` });
    return json(200, { ticket: withWaiting(db, t, factoryRow(db), enabledRunners(db), now), ...latestTicketEvents(db, id, Number(page)) });
  }
  if (top === "jobs" && id !== null && more === undefined) {
    const j = row<JobRow>(db, "jobs", id);
    return j === undefined ? json(404, { error: "no such job" }) : json(200, { job: j });
  }
  // The repository, running commit, and runners (without credentials), for links and paired-upgrade checks; the limits,
  // and when the owner last set each switch.
  if (path === "/factory") {
    const exp = f.exportStatus();
    const runners = Object.values(byId<RunnerRow>(db, "runners")).map((r) => ({
      id: r.id,
      name: r.name,
      enabled: r.enabled,
      limited: r.limited,
      paused_since: r.paused_since,
      last_seen_at: r.last_seen_at,
      asked_at: r.asked_at,
      version: r.version,
      can: r.can,
    }));
    return json(200, {
      factory: factoryRow(db),
      repo: f.x.env.config.repo.name,
      commit: f.commit,
      runners,
      db: f.dbCalls(), // the costliest database calls since the last fault sweep (#292)
      door: doorNow(f, now), // the doctor's door as the doctor reads it (/doctor/parked)
      limits: limitsOf(f.x.env.config),
      switched: switchedAt(db),
      ...(exp === null ? {} : { export: exp }),
    });
  }
  if (path === "/faults") {
    const open = query.get("open") === "1"; // the open ones only, through their index
    return json(200, { faults: Object.values(byId<FaultRow>(db, "faults", open ? "resolved_seq IS NULL" : "")).map((f) => ({ ...f, action: faultAction(f) })) });
  }
  // The doctor's latest proposals (#406), newest first, whole: their words are what a fix is built from.
  if (path === "/proposals") {
    return json(200, { proposals: Object.values(byId<ProposalRow>(db, "proposals", `id IN (SELECT id FROM proposals ORDER BY id DESC LIMIT ${PROPOSALS_PAGE})`)).reverse() });
  }
  if (path === "/metrics") return json(200, metricsNow(db, now, { models: f.x.env.config.models, prices: f.x.env.config.prices }));
  if (path === "/day") return json(200, dayNow(db, now, f.x.env.config.limits));
  if (path === "/events") {
    const after = query.get("after") ?? "0";
    if (!/^(0|[1-9][0-9]{0,14})$/.test(after)) return json(400, { error: "after: a seq" });
    return json(200, { events: events(db, "seq > ?", [Number(after)]) });
  }
  return json(404, { error: "no such read" });
}

// ------------------------------------------------------------------ the way back

// GET /factory/recovery ?seq=: what runs, the database's migration, what stands against going back, the point of the
// log's end and the phrase to type (server/recovery.ts).
// POST {point, confirm}: the database put back to the point's bookmark at the restart that follows (Factory.goBack),
// and the point that undoes it, with where the next backups go (`backups_to`, or null with no bucket): the backups so far
// stay where they are. A refusal is a 409 that lists every reason, a point the server did not give among them.
// The only path that answers on a database newer than the code: it reads only what it names, and writes nothing.
const backBody = shaped({ point: shaped({ seq: count, bookmark: text, proof: maybe(text) }), confirm: text });
async function recovery(f: Factory, req: Request, query: URLSearchParams): Promise<Response> {
  if (req.method === "GET") {
    const seq = query.get("seq");
    if (seq !== null && !/^(0|[1-9][0-9]{0,14})$/.test(seq)) return json(400, { error: "seq: a seq" });
    return json(200, await f.recoveryStatus(seq === null ? undefined : (Number(seq) as Seq)));
  }
  const body = await objectBody(req);
  if (body instanceof Response) return body;
  if (!backBody(body)) return json(400, { error: "body does not have this command's fields" });
  try {
    const { undo, backups_to } = await f.goBack(body.point as RecoveryPoint, body.confirm);
    return json(200, { undo, backups_to });
  } catch (err) {
    if (err instanceof Refused) return json(409, { refused: err.refusals });
    throw err;
  }
}

// ------------------------------------------------------------------ a fresh start

// GET: what a fresh start would discard, the phrase to type, and why it would refuse now.
// POST {confirm}: the fresh start (server/fresh.ts). A refusal is a 409 that lists every reason.
async function fresh(f: Factory, actor: Actor, req: Request): Promise<Response> {
  if (req.method === "GET") return json(200, await f.freshPlan());
  const body = await objectBody(req);
  if (body instanceof Response) return body;
  try {
    return json(200, await f.freshStart(actor, body.confirm));
  } catch (err) {
    if (err instanceof Refused) return json(409, { refused: err.refusals });
    throw err;
  }
}

// ------------------------------------------------------------------ an import

// GET ?prefix=: what an import would load, the phrase to type, and why it would refuse now.
// POST {prefix, confirm}: the import (server/import.ts) into this factory, empty. A refusal is a 409.
async function load(f: Factory, actor: Actor, req: Request, prefix: string | null): Promise<Response> {
  if (req.method === "GET") return json(200, await f.importPlan(prefix ?? ""));
  const body = await objectBody(req);
  if (body instanceof Response) return body;
  try {
    return json(200, await f.importHistory(actor, body.prefix, body.confirm));
  } catch (err) {
    if (err instanceof Refused) return json(409, { refused: err.refusals });
    throw err;
  }
}

// ------------------------------------------------------------------ the door

async function readOnlyQuery(f: Factory, req: Request): Promise<Response> {
  const body = await objectBody(req);
  if (body instanceof Response) return body;
  if (typeof body.sql !== "string") return json(400, { error: "sql must be a string" });
  const rawParams = body.params ?? [];
  if (
    !Array.isArray(rawParams) ||
    !rawParams.every((p) => p === null || typeof p === "string" || (typeof p === "number" && Number.isFinite(p)))
  ) {
    return json(400, { error: "params must be an array of string, number, or null" });
  }
  try {
    const result = runReadOnlySql(f.ownerQueryDb(), body.sql, rawParams as SqlValue[]);
    return json(200, result);
  } catch (err) {
    if (err instanceof ReadOnlySqlError) return json(400, { error: err.message });
    return json(400, { error: err instanceof Error ? err.message : "SQL error" });
  }
}

export async function owner(f: Factory, auth: OwnerAuth, req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "GET" && url.pathname === "/healthz") return json(200, { tick_at: factoryRow(f.x.db).tick_at });
  const actor = await who(req, auth, f.x.clock.now());
  if (actor === null) return json(401, { error: "not signed in" });
  if (req.method === "POST" && ["/factory/sql", "/factory/fresh-start", "/factory/import", RECOVERY].includes(url.pathname)) {
    const refused = keyAndJson(req);
    if (refused !== null) return refused;
  }
  if (url.pathname === RECOVERY && (req.method === "GET" || req.method === "POST")) return recovery(f, req, url.searchParams);
  if (url.pathname === "/factory/fresh-start" && (req.method === "GET" || req.method === "POST")) return fresh(f, actor, req);
  if (url.pathname === "/factory/import" && (req.method === "GET" || req.method === "POST")) return load(f, actor, req, url.searchParams.get("prefix"));
  if (req.method === "GET") return read(f, url.pathname, url.searchParams);
  if (req.method === "POST" && url.pathname === "/factory/sql") return readOnlyQuery(f, req);
  if (req.method === "POST" && url.pathname === "/factory/seats") return setSeats(f, actor, req);
  for (const c of COMMANDS) {
    const m = c.path.exec(url.pathname);
    if (m === null || c.method !== req.method) continue;
    const id = m[1] === undefined ? 0 : c.runner ? runnerNamed(f.x.db, m[1]) : idOf(m[1]);
    return id === null ? json(404, { error: "no such id" }) : command(f, actor, c, id, req);
  }
  return json(404, { error: "no such command" });
}
