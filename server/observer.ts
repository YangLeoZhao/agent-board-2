// The observer: reads due PRs and main through GitHubPort (design §3.8), and
// turns a reading into a PrObserved or MainObserved event only if `step` would
// change something with it. A reading that changes nothing is not logged, so the
// time of the next one is kept here, in memory: a restart only reads once more. So is a
// webhook's ask to read a PR now: a restart that loses it leaves the PR to its next sweep.
//
// A reading is complete or it is discarded: if the port's promise rejects, no
// event is produced, and the PR is read again at its next sweep.
import { sweepSeconds, type StepResult } from "../core/step.ts";
import type { EventPayloads, FactoryRow, Observation, RunnerId, Seq, Sha, TicketId, TicketRow, Ts } from "../core/types.ts";
import type { Ctx } from "./effects.ts";
import type { Sql } from "./sql.ts";
import { mainRead } from "./resume.ts";
import { LIVE_FIX, UNSETTLED, applyIf, byId, factoryRow, row, type Incoming } from "./store.ts";

// Since when the ticket's logged readings from `since` on have had no fingerprint; null if the latest has one,
// or there is none (faults.ts wait-owner, #201). Readings are PrObserved payloads and the observations of
// branch and merge answers.
export function unverifiedSince(db: Sql, ticket: TicketId, since: Seq): Ts | null {
  const rows = db.iterate( // stops at the first verified reading, however long the history
    `SELECT ts, CASE kind WHEN 'PrObserved' THEN json_type(payload, '$.diff_fp') ELSE json_type(payload, '$.observation.diff_fp') END AS fp
     FROM events WHERE ticket_id = ? AND seq >= ? AND rejected IS NULL AND kind IN ('PrObserved', 'BranchAnswered', 'MergeAnswered')
     ORDER BY seq DESC`,
    [ticket, since],
  );
  let first: Ts | null = null;
  for (const r of rows) {
    if (r.fp === null) continue; // a merge answer with no reading
    if (r.fp !== "null") break;
    first = r.ts as Ts;
  }
  return first;
}

// The ticket's last lease, of a build or a review (a seat outside holds none): whose it was, whether it still runs,
// and whether a reading logged since its job was settled shows what it left on the branch.
interface LastLease { readonly seq: Seq; readonly runner: RunnerId; readonly live: boolean; readonly read: boolean }
function lastLease(db: Sql, ticket: TicketId): LastLease | null {
  const r = db.exec(
    `SELECT e.seq, json_extract(e.payload, '$.runner') AS runner, j.state = 'leased' AS live,
       EXISTS (SELECT 1 FROM events o WHERE o.ticket_id = e.ticket_id AND o.kind = 'PrObserved' AND o.rejected IS NULL AND o.seq > j.settled_seq) AS read
     FROM events e JOIN jobs j ON j.id = e.job_id
     WHERE e.ticket_id = ? AND e.kind = 'LeaseGranted' AND e.rejected IS NULL ORDER BY e.seq DESC LIMIT 1`,
    [ticket],
  )[0];
  return r === undefined ? null : { seq: r.seq as Seq, runner: r.runner as RunnerId, live: r.live === 1, read: r.read === 1 };
}

// The ticket's last branch answer, if its reading still showed the ticket's head, and that head was not one its own
// reading moved the ticket to (OtherPush: such an answer's doubt is settled): the head it named, if any, and whether
// the server gave up on it (effects.ts). Uses the `ticket_events` index.
function lastAnswer(db: Sql, t: TicketRow): { readonly sha: Sha | null; readonly givenUp: boolean } | null {
  const r = db.exec(
    `SELECT json_extract(payload, '$.sha') AS sha, json_extract(payload, '$.own_update') AS own,
       json_extract(payload, '$.observation.head_sha') AS head, instr(actions, '"OtherPush"') > 0 AS moved
     FROM events WHERE ticket_id = ? AND kind = 'BranchAnswered' AND rejected IS NULL ORDER BY seq DESC LIMIT 1`,
    [t.id],
  )[0];
  return r === undefined || r.head !== t.head_sha || r.moved === 1 ? null : { sha: r.sha as Sha | null, givenUp: r.own === 1 };
}

// A reading as its event's payload. A head that is not the ticket's names the runner of the ticket's last lease: the
// push may be its own, and it is refused the review of that head (T300). However the lease ended, that holds until a
// good reading after its end: one that is logged, or that of the lease `cleared`, which changed nothing (Observer).
// The head the ticket's last branch answer named is the factory's own merge of main, and names nobody; after an
// answer given up on, a head no lease is named for may be that merge (T398): both carry `own_update`.
export function prObserved(db: Sql, t: TicketRow, o: Observation, cleared?: Seq): EventPayloads["PrObserved"] {
  if (o.head_sha === t.head_sha) return o;
  const answer = lastAnswer(db, t);
  if (answer !== null && answer.sha === o.head_sha) return { ...o, own_update: true };
  const last = lastLease(db, t.id);
  if (last !== null && !last.read && last.seq !== cleared) return { ...o, reviewer: last.runner };
  return answer?.givenUp === true ? { ...o, own_update: true } : o;
}

// Spec `Busy`: main is read on its own only while one of these is moving.
const BUSY: ReadonlySet<string> = new Set(["build", "ci", "review", "queued", "merge", "merging"]);

// A reading changes something if `step` takes an action or requests an effect with
// it, if it is the first observation of a pushed head (filling observed_at / diff_fp),
// if it records the owner's reviews it found on a diff (#180: the first-sighting baseline),
// or if it changes the factory row other than the time main was last seen.
export function changes(before: FactoryRow, r: StepResult, beforeTicket?: TicketRow): boolean {
  if (r.actions.length > 0 || r.effects.length > 0) return true;
  if (beforeTicket !== undefined) {
    const after = r.rows.tickets.find((t) => t.id === beforeTicket.id);
    if (after !== undefined && beforeTicket.observed_at === null && after.observed_at !== null) return true;
    if (after !== undefined && JSON.stringify(after.owner_reviews) !== JSON.stringify(beforeTicket.owner_reviews)) return true;
  }
  return r.rows.factory !== null && JSON.stringify({ ...r.rows.factory, main_seen_at: 0 }) !== JSON.stringify({ ...before, main_seen_at: 0 });
}

export class Observer {
  // Tickets whose last reading changed nothing, or failed: the observe_due it was for, and when to read again.
  private readonly quiet = new Map<TicketId, { readonly due: Ts; readonly until: Ts; readonly failed: boolean }>();
  private readonly out = new Set<TicketId>(); // readings whose call is out
  private readonly asked = new Map<TicketId, Ts>(); // PRs a webhook asked to read, and since when
  private readonly started = new Map<TicketId, Sha>(); // the ticket's head on which a reading last showed a CI run
  // The ticket's last lease, ended, whose PR a reading has read since: a push from then on is nobody's (prObserved).
  // A reading that changes nothing is not logged, so it is kept here; after a restart a push is the last runner's.
  private readonly cleared = new Map<TicketId, Seq>();
  private mainAt: Ts = -Infinity; // main is read again at this time, or never while its reading is out
  private pushed: Ts | null = null; // when main was last pushed to, until a reading shows its CI at an end
  private readonly x: Ctx;

  constructor(x: Ctx) {
    this.x = x;
  }

  // When the ticket's PR is next read. Never while a branch update or merge call is out (its
  // answer comes first), and never while a reading of it is out.
  dueAt(t: TicketRow): Ts | null {
    if (t.observe_due === null || t.effect_id !== null || this.out.has(t.id)) return null;
    const q = this.quiet.get(t.id);
    return Math.min(this.asked.get(t.id) ?? Infinity, q !== undefined && q.due === t.observe_due ? q.until : t.observe_due);
  }

  // A webhook asks for these PRs to be read now. A PR `step` does not observe is not read.
  readNow(ids: readonly TicketId[], now: Ts): void {
    for (const id of ids) if (!this.asked.has(id)) this.asked.set(id, now);
  }

  // Whether the ticket's PR may be read out of turn now: not while a reading is out, nor
  // until a sweep after a reading that failed.
  mayRead(t: TicketRow, now: Ts): boolean {
    const q = this.quiet.get(t.id);
    return !this.out.has(t.id) && (this.asked.has(t.id) || q === undefined || q.due !== t.observe_due || !q.failed || q.until <= now);
  }

  // Whether a runner other than `runner` had the ticket's last lease, and no reading has yet shown what it left on the
  // branch. Only one runner at a time may have made an unseen push: so no job goes to another before a reading.
  owesReading(id: TicketId, runner: RunnerId): boolean {
    const last = row<TicketRow>(this.x.db, "tickets", id)!.pr === "open" ? lastLease(this.x.db, id) : null;
    return last !== null && last.runner !== runner && !last.read && last.seq !== this.cleared.get(id);
  }

  // Whether a CI run has been seen on the ticket's head. A pending run is remembered here only: after a restart
  // the reading a CI timeout takes first (do.ts ciTimeouts) finds it again.
  ciStarted(t: TicketRow): boolean {
    return t.ci_seen !== null || this.started.get(t.id) === t.head_sha;
  }

  // When main is next read on its own, if it is: while a ticket is busy; while the doctor's door is open and only
  // a red main may hold it (#406), or a main that turned green with every ticket at rest would hold it for ever;
  // after a push to main, until a reading shows its CI at an end or ci_timeout_s has passed (it may have no CI); and
  // while it is halted because main is red, which a reading of main green ends (server/resume.ts).
  mainDueAt(): Ts | null {
    const held = () => this.x.db.exec(`SELECT 1 FROM factory WHERE door = 'open' AND main_red = 1
      AND (EXISTS (SELECT 1 FROM tickets WHERE ${UNSETTLED} AND phase = 'parked') OR EXISTS (SELECT 1 FROM proposals WHERE ${LIVE_FIX}))`);
    const pushed = this.pushed !== null && this.x.clock.now() < this.pushed + this.x.env.config.timers.ci_timeout_s * 1000;
    const red = () => factoryRow(this.x.db).halt_reason === "baseline";
    return pushed || this.busy() || held().length > 0 || red() ? this.mainAt : null;
  }

  private busy(): boolean {
    return this.x.db.exec(`SELECT 1 FROM tickets WHERE ${UNSETTLED} AND phase IN (${[...BUSY].map((p) => `'${p}'`).join(", ")}) LIMIT 1`).length > 0;
  }

  // Main moved: read it again now, unless a reading of it is out.
  mainMoved(): void {
    this.pushed = this.x.clock.now();
    if (this.mainAt !== Infinity) this.mainAt = -Infinity;
  }

  // Starts the readings that are due. Each runs on its own (`spawn`).
  start(now: Ts, spawn: (work: () => Promise<unknown>) => void): void {
    const observed = byId<TicketRow>(this.x.db, "tickets", "pr = 'open' AND observe_due IS NOT NULL");
    for (const id of this.asked.keys()) if (observed[id] === undefined) this.asked.delete(id);
    for (const t of Object.values(observed)) {
      if ((this.dueAt(t) ?? Infinity) <= now) spawn(() => this.readPr(t, now));
    }
    if ((this.mainDueAt() ?? Infinity) <= now) spawn(() => this.readMain());
  }

  // Applies the event if it changes something. At the owner, a reading that starts or ends an unverified
  // diff is kept too, though `step` takes no action on it: the wait-owner fault is timed by it (#201).
  private offer(e: Incoming, beforeTicket?: TicketRow): void {
    const { db, env } = this.x;
    const unverified = e.kind === "PrObserved" && beforeTicket?.phase === "owner" &&
      (e.payload.diff_fp === null) !== (unverifiedSince(db, beforeTicket.id, beforeTicket.phase_seq) !== null);
    applyIf(db, env, e, (r, before) => unverified || changes(before.factory, r, beforeTicket));
  }

  // Reads the ticket's PR now. False if the call failed. A reading that `step` throws on
  // is discarded, and the error is the caller's.
  async readPr(t: TicketRow, now: Ts): Promise<boolean> {
    const quiet = (failed: boolean) => this.quiet.set(t.id, { due: t.observe_due!, until: now + sweepSeconds(this.x.env.config, t) * 1000, failed });
    this.out.add(t.id);
    this.asked.delete(t.id); // a webhook during the call asks again
    const last = lastLease(this.x.db, t.id);
    let o;
    try {
      o = await this.x.github.observePr(t.pr_number!);
    } catch {
      quiet(true);
      return false;
    } finally {
      this.out.delete(t.id);
    }
    // The lease ended while the call was out: the reading may be older than its runner's last push. Read again now.
    if (last?.live === true) {
      const after = lastLease(this.x.db, t.id);
      if (after?.seq !== last.seq || !after.live) {
        this.asked.set(t.id, now);
        return false;
      }
    }
    // A reading that was applied gave the ticket a new observe_due, which the quiet entry does not hold back.
    quiet(false);
    if (o.ci.runs.length > 0) this.started.set(t.id, o.ci.sha);
    const before = row<TicketRow>(this.x.db, "tickets", t.id) ?? undefined;
    this.offer({ ts: this.x.clock.now(), actor: "github", ticket_id: t.id, dedup: null, kind: "PrObserved", payload: prObserved(this.x.db, before ?? t, o, this.cleared.get(t.id)) }, before);
    if (last !== null && !last.live) this.cleared.set(t.id, last.seq);
    return true;
  }

  private async readMain(): Promise<void> {
    this.mainAt = Infinity;
    const seen = factoryRow(this.x.db).main_seen_at;
    const pushed = this.pushed;
    const began = this.x.clock.now();
    const sweep = this.x.env.config.timers.sweep_active_s * 1000;
    const payload = await this.x.github.observeMain().catch(() => null);
    this.mainAt = this.x.clock.now() + sweep;
    // Main read since this one began (by a PR's reading): this reading may be of an older main.
    if (payload === null || factoryRow(this.x.db).main_seen_at !== seen) return;
    // Soon after a push, GitHub's API may still show the main before it: only a later reading ends the push's.
    if (pushed !== null && this.pushed === pushed && payload.ci !== "pending" && began >= pushed + sweep) this.pushed = null;
    // At rest, a main known to be red stays so until it is green, and red again must not halt a factory its owner
    // resumed. Any other reading counts, though its last busy ticket came to rest.
    if (payload.ci !== "pass" && !this.busy() && factoryRow(this.x.db).main_red) return;
    this.offer({ ts: this.x.clock.now(), actor: "github", ticket_id: null, dedup: null, kind: "MainObserved", payload });
    mainRead(this.x); // also when the reading changed nothing and was not logged (server/resume.ts)
  }
}
