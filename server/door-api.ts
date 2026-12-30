// The doctor's door over HTTP (#406): the doctor proposes a fix for a parked ticket, and checkers answer whether it
// may go ahead. An outside reviewer lists the reviews that wait for its answer, and answers them (T197): recorded and
// timed, they hold up nothing. The key of a seat outside (`review:<seat>`, T208) lists its seat's jobs at the same
// calls, and its answer counts. Each key opens one door: `propose` this file's /doctor/ calls, `review` or `check` its
// /checker/proposals ones, and `check` or `review:<seat>` alone its /checker/reviews ones.
// No call here approves anything, opens the door or acts on a ticket: the machine does (core/step.ts), on its clock.
//
// Who proposes and who answers is the key's own runner, never anything the request says. A body has exactly its
// call's fields: another is refused. What a ticket or a proposal says is material to judge, passed on as it is. A
// checker is given no review's finding, outside reviewer's finding, checker's note or runner's free text at all
// (diagnose.ts `failureLines`). The doctor is given the same, and in each parked ticket's `history` alone, the notes of
// its builds and the findings of its reviews that count, cleaned, bounded and named untrusted (history.ts, T333).
import { LIMIT_MS, WINDOW_MS, bodyOk, noteOk, shut, titleOk, type Refusal } from "../core/door.ts";
import { reviewOk, seatReviewOk } from "../core/outside.ts";
import { doorAbstract, fixRefusal } from "../core/step.ts";
import {
  QUESTIONS, type Answers, type ChangedFile, type EventPayloads, type Finding, type JobId, type JobRow, type OutsideFinding, type ProposalId,
  type ProposalRow, type RunnerRow, type Seat, type Seq, type Sha, type TicketRow, type Ts,
} from "../core/types.ts";
import { diagnoseTicket, failureLines } from "./diagnose.ts";
import type { Factory } from "./do.ts";
import { ticketHistory } from "./history.ts";
import { flag, idOf, idempotencyKey, json, jsonType, keyUsed, objectBody, oneOf, positive, shaped, type Check } from "./http.ts";
import { WORKFLOWS_REFUSED, changesWorkflows } from "./owner-only.ts";
import { iso, recentReviews, reviewsFor, seatReviews } from "./outside.ts";
import { keyRunner } from "./runner-api.ts";
import type { Sql } from "./sql.ts";
import { LIVE_FIX, UNSETTLED, byId, factoryRow, loadForEvent, madeFrom, row, type Incoming } from "./store.ts";

export const LATEST_PROPOSALS = 20;

// `step`'s own limits, so that a body it would call invalid never becomes an event.
const PROPOSAL = shaped({ parent: positive, park: positive, title: titleOk, body: bodyOk, then: oneOf(["retry", "supersede"]) });
const ANSWER = shaped({ ...Object.fromEntries(QUESTIONS.map((q) => [q, flag])), note: noteOk });
const any: Check = () => true;
const REVIEWED: Check = (v) => shaped({ head: (h) => typeof h === "string" && /^[0-9a-f]{40}$/.test(h), verdict: any, findings: any })(v) &&
  reviewOk((v as Reviewed).verdict, (v as Reviewed).findings);
// How long a read of a change's diff that failed, or named no file, stands before an answer reads again.
const READ_AGAIN_MS = 60_000;
// GitHub's reading of a seat's job's diff against main at `main`: one read for every answer while the heads stay.
interface Reading {
  main: Sha;
  head: Sha;
  lines: Promise<ChangedFile[] | null>; // null: it failed, or named no file, at `failed`
  failed: Ts | null;
}
const verdict = (a: Answers): "pass" | "veto" => (QUESTIONS.every((q) => a[q]) ? "pass" : "veto");
const passes = (r: RunnerRow): boolean => r.can.includes("review");
// When this checker's answer is too late: an outside one's with the window, a factory runner's with the limit.
const closes = (r: RunnerRow, x: ProposalRow): Ts => x.proposed_at + (passes(r) ? LIMIT_MS : WINDOW_MS);

// The state as `step` would see it for a fix of this parent, or of none.
const view = (f: Factory, parent: number | null, now: Ts) =>
  loadForEvent(f.x.db, f.x.env, { ts: now, actor: "server", ticket_id: parent, dedup: null, kind: "FixStep", payload: { proposal: 0 } });

// The doctor's door as it stands: open, else why not (`shut`), the owner's number of proposals a day (`cap`, T328), how
// many may still be made in the limit's 24 hours, and what the doctor has in hand: proposals being checked (`open`) and
// fixes being built (`approved`). The doctor reads it at /doctor/parked, the owner at /factory.
export function doorNow(f: Factory, now: Ts): {
  open: boolean; why: ReturnType<typeof shut>; proposals_a_day: number; proposals_left: number; checking: number; building: number;
} {
  const { s } = doorAbstract(view(f, null, now), now);
  const why = shut(s);
  const n = Object.fromEntries(f.x.db.exec(`SELECT state, count(*) AS n FROM proposals WHERE ${LIVE_FIX} GROUP BY state`).map((r) => [r.state, r.n as number]));
  return { open: why === null, why, proposals_a_day: s.cap, proposals_left: Math.max(0, s.cap - s.used), checking: n.open ?? 0, building: n.approved ?? 0 };
}

type Call = "parked" | "propose" | "waiting" | "answer" | "reviews" | "reviewed";
const CALLS: readonly (readonly [method: string, path: RegExp, call: Call])[] = [
  ["GET", /^\/doctor\/parked$/, "parked"],
  ["POST", /^\/doctor\/proposals$/, "propose"],
  ["GET", /^\/checker\/proposals$/, "waiting"],
  ["POST", /^\/checker\/proposals\/([^/]+)\/answer$/, "answer"],
  ["GET", /^\/checker\/reviews$/, "reviews"],
  ["POST", /^\/checker\/reviews\/([^/]+)\/answer$/, "reviewed"],
];
// The factory's own runners, which hold `review`, keep to the proposals: an outside review is an outside reviewer's.
const may = (r: RunnerRow, call: Call): boolean =>
  call === "parked" || call === "propose" ? r.can.includes("propose")
  : call === "reviews" || call === "reviewed" ? r.can.includes("check") || seatOf(r) !== null
  : passes(r) || r.can.includes("check");

export class DoorApi {
  private readonly f: Factory;
  private readonly readings = new Map<JobId, Reading>(); // of each open job of a seat outside

  constructor(f: Factory) {
    this.f = f;
  }

  async handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const found = CALLS.find(([method, at]) => method === req.method && at.test(path));
    if (found === undefined) return json(404, { error: "no such call" });
    const [, at, call] = found;
    const key = await keyRunner(this.f.x.db, req);
    if (key === null || !key.enabled) return json(401, { error: "not a key of this factory" });
    if (!may(key, call)) return json(403, { error: "this key does not open this door" });
    // No key is seen (`last_seen_at`) by asking here, a factory runner's neither: only a runner that asks for work, or
    // works, is there to take it (`no-runner`, `waitingOn`). An outside reviewer's asking for reviews is kept apart.
    if (call === "parked") return json(200, this.parked());
    if (call === "waiting") return json(200, { proposals: this.waiting(key) });
    if (call === "reviews") {
      this.f.asked(key.id);
      const seat = seatOf(key);
      return json(200, reviewsFor(seat === null ? recentReviews(this.f.x.db, this.now()) : seatReviews(this.f.x.db, seat), key.id));
    }

    const idempotency = idempotencyKey(req);
    if (idempotency instanceof Response) return idempotency;
    const type = call === "reviewed" ? jsonType(req) : null; // the runner calls the others, with no content type
    if (type !== null) return type;
    const body = await objectBody(req);
    if (body instanceof Response) return body;
    if (!(call === "propose" ? PROPOSAL : call === "reviewed" ? REVIEWED : ANSWER)(body)) {
      return json(400, { error: "body does not have this call's fields, or one is too long or holds a control character" });
    }
    // The body may have been slow to come: the key as it is now. Nothing else happens from here to the event.
    const r = row<RunnerRow>(this.f.x.db, "runners", key.id);
    if (r === undefined || !r.enabled) return json(401, { error: "not a key of this factory" });
    // A fix that changes a workflow is the owner's to make by hand (T411): refused before it is an event, so it costs
    // none of the doctor's proposals.
    if (call === "propose" && changesWorkflows((body as unknown as Proposed).body)) return json(400, { error: WORKFLOWS_REFUSED });
    if (call === "propose") return this.propose(r, idempotency, body as unknown as Proposed);
    const id = idOf(at.exec(path)![1]);
    if (call === "reviewed") {
      if (id === null) return json(404, { error: "no such review" });
      const seat = seatOf(r);
      return seat === null ? this.reviewed(r, id, idempotency, body as unknown as Reviewed) : this.seatReported(r, seat, id, idempotency, body as unknown as Reviewed);
    }
    return id === null ? json(404, { error: "no such proposal" }) : this.answer(r, id, idempotency, body as unknown as Answers);
  }

  private now(): Ts {
    return this.f.x.clock.now();
  }

  // ------------------------------------------------------------ the doctor

  // Every parked ticket, why it parked, whether a fix may be proposed for it now (null, or `step`'s own reason), and
  // what its builds and reviews reported since its approval.
  private parked() {
    const { db } = this.f.x;
    const now = this.now();
    const tickets = Object.values(byId<TicketRow>(db, "tickets", `id IN (SELECT id FROM tickets WHERE ${UNSETTLED})`)).filter((t) => t.phase === "parked" && !t.archived);
    const latest = Object.values(byId<ProposalRow>(db, "proposals", `id IN (SELECT id FROM proposals ORDER BY id DESC LIMIT ${LATEST_PROPOSALS})`)).reverse();
    return {
      door: doorNow(this.f, now),
      parked: tickets.map((t) => {
        const v = view(this.f, t.id, now);
        const refusal = (then: "retry" | "supersede") => fixRefusal(v, { parent: t.id, park: t.phase_seq, then }, now);
        const d = diagnoseTicket(db, t.id, now);
        return {
          id: t.id, park: t.phase_seq, title: t.title, body: t.body, park_reason: t.park_reason, failure: failureLines(db, t.id),
          verdict: d !== null && (d.outcome === "ticket" || d.outcome === "outside") ? d.outcome : null, // of a park on failed builds only
          refused: { retry: refusal("retry"), supersede: refusal("supersede") },
          history: ticketHistory(db, t.id),
        };
      }),
      // How each ended, and not what a checker wrote of it.
      proposals: latest.map((x) => ({ id: x.id, parent: x.parent, park: x.park_seq, title: x.title, then: x.after_merge, proposed_at: iso(x.proposed_at), state: x.state, reason: x.reason, ticket: x.ticket })),
    };
  }

  // A proposal taken is an event, and a repeat of its request gets its answer; its key with another body, a 409 that
  // does nothing. One refused is none: neither the cap nor a shut door bounds how often a doctor asks, and the log keeps
  // all it is given. A repeat of it is decided afresh.
  // The reason is read off the very state `step` would refuse it on (Factory.submit), by `step`'s own function.
  private async propose(r: RunnerRow, key: string, b: Proposed): Promise<Response> {
    const { db, env } = this.f.x;
    const dedup = `propose:${r.id}:${key}`;
    let why: Refusal | null = null;
    const payload: EventPayloads["FixProposed"] = { runner: r.id, parent: b.parent, park: b.park, title: b.title, body: b.body, then: b.then };
    const taken = await this.f.submit((): Incoming | null => {
      const e: Incoming = { ts: this.now(), actor: `runner:${r.id}`, ticket_id: null, dedup, kind: "FixProposed", payload };
      if (db.exec("SELECT 1 FROM events WHERE dedup = ?", [dedup]).length > 0) return e; // answered with the first
      const v = loadForEvent(db, env, e);
      why = v.tickets[b.parent] === undefined ? "not-parked" : fixRefusal(v, payload, e.ts);
      return why === null ? e : null;
    });
    if (taken === null) return json(409, { why });
    if (!madeFrom(db, taken.seq, { kind: "FixProposed", payload })) return keyUsed();
    if (taken.rejected !== null) return json(409, { why: "systemic" }); // an invariant broke: the factory has halted
    const p = JSON.parse(db.exec("SELECT payload FROM events WHERE seq = ?", [taken.seq])[0]!.payload as string) as EventPayloads["FixProposed"];
    const x = db.exec("SELECT id, proposed_at FROM proposals WHERE parent = ? AND park_seq = ?", [p.parent, p.park])[0]!;
    return json(200, { proposal: x.id, closes_at: iso((x.proposed_at as Ts) + WINDOW_MS) });
  }

  // ------------------------------------------------------------ the checkers

  // The proposals this checker may still answer. A halted factory approves nothing, so its own runners are given none
  // to check then: a check started in a rollout's halt would hold the rollout. An outside checker keeps its veto.
  // A runner the owner paused is given none either, for a check costs its account a session; its answer to one it has
  // begun is taken (T283).
  private waiting(r: RunnerRow) {
    const { db } = this.f.x;
    if (passes(r) && (factoryRow(db).halted || r.paused_since !== null)) return [];
    const now = this.now();
    return Object.values(byId<ProposalRow>(db, "proposals", `${LIVE_FIX} AND state = 'open'`))
      .filter((x) => refusedAnswer(r, x, now) === null)
      .map((x) => {
        const t = row<TicketRow>(db, "tickets", x.parent)!;
        return {
          id: x.id, proposed_at: iso(x.proposed_at), closes_at: iso(closes(r, x)),
          parent: { id: t.id, title: t.title, body: t.body, park_reason: t.park_reason },
          failure: failureLines(db, t.id),
          proposal: { title: x.title, body: x.body, then: x.after_merge },
        };
      });
  }

  // An answer taken is an event. One refused is none: why it is refused never changes, so a repeat needs no record.
  private async answer(r: RunnerRow, id: ProposalId, key: string, b: Answers): Promise<Response> {
    const { db } = this.f.x;
    const dedup = `check:${r.id}:${id}:${key}`;
    const ts = this.now();
    if (db.exec("SELECT 1 FROM events WHERE dedup = ?", [dedup]).length === 0) {
      const x = row<ProposalRow>(db, "proposals", id);
      if (x === undefined) return json(404, { error: "no such proposal" });
      const no = refusedAnswer(r, x, ts);
      if (no !== null) return json(no[0], { error: no[1] });
    }
    const { addresses_failure, within_ask, weakens_nothing, small_enough, note } = b;
    const payload = { proposal: id, runner: r.id, addresses_failure, within_ask, weakens_nothing, small_enough, note };
    const { seq } = await this.f.submit({ ts, actor: `runner:${r.id}`, ticket_id: null, dedup, kind: "FixChecked", payload });
    if (!madeFrom(db, seq, { kind: "FixChecked", payload })) return keyUsed();
    const e = db.exec("SELECT payload, rejected FROM events WHERE seq = ?", [seq])[0]!;
    if (e.rejected !== null) return json(410, { error: "this proposal is closed" });
    return json(200, { recorded: true, verdict: verdict(JSON.parse(e.payload as string) as Answers) });
  }

  // ------------------------------------------------------------ an outside reviewer

  // An answer to a review taken is an event, and a repeat of its request gets its answer; its key with another body, a
  // 409 that does nothing. One refused is none, and is refused here on the state `step` would see, so that the log
  // never holds an answer `step` refuses. An answer to the listed head is taken whatever came after it: a push, an
  // expired lease, a stop or a merge.
  private async reviewed(r: RunnerRow, id: JobId, key: string, b: Reviewed): Promise<Response> {
    const { db } = this.f.x;
    const dedup = `outside:${r.id}:${id}:${key}`;
    let no: readonly [status: number, error: string] | null = null;
    // Filed under no ticket: the alarm for a stuck ticket reads the ticket's latest event, and an answer filed under
    // it would look like progress. The job is in the payload.
    const payload: EventPayloads["OutsideReviewed"] = { runner: r.id, job: id, head: b.head, verdict: b.verdict, findings: b.findings };
    const taken = await this.f.submit((): Incoming | null => {
      const e: Incoming = { ts: this.now(), actor: `runner:${r.id}`, ticket_id: null, dedup, kind: "OutsideReviewed", payload };
      if (db.exec("SELECT 1 FROM events WHERE dedup = ?", [dedup]).length > 0) return e; // answered with the first
      no = refusedReview(r, row<JobRow>(db, "jobs", id), b);
      return no === null ? e : null;
    });
    if (taken === null) return json(no![0], { error: no![1] });
    if (!madeFrom(db, taken.seq, { kind: "OutsideReviewed", payload })) return keyUsed();
    if (taken.rejected !== null) return json(409, { why: "systemic" }); // an invariant broke: the factory has halted
    const a = row<JobRow>(db, "jobs", id)!.outside.find((x) => x.runner === r.id)!;
    return json(200, { recorded: true, late: a.late, moved: a.moved });
  }

  // The key of a seat outside answers its seat's job, and the answer counts (SeatReported): as a lease and a report do.
  // One refused is none, and is refused here on the state `step` would see. GitHub is read for the lines the findings
  // name last of all, once for the job while main and its head stay (`diffOf`), and the key and the job are checked
  // again on the state the event meets. The payload holds that diff, of main as it was: a repeat is known by its key
  // and its job, head, verdict and findings, before GitHub is read and again after.
  private async seatReported(r: RunnerRow, seat: Seat, id: JobId, key: string, b: Reviewed): Promise<Response> {
    const { db } = this.f.x;
    const findings = b.findings.map(({ path, line, text }) => ({ path, line, text }));
    const bad = findings.findIndex((f) => unfit(f) !== null);
    if (bad >= 0) return json(400, { error: `finding ${bad + 1}: ${unfit(findings[bad]!)}` });
    if (!seatReviewOk(b.verdict, findings)) return json(400, { error: "body does not have this call's fields, or one is too long or holds a control character" });
    const dedup = `seat:${r.id}:${key}`;
    const asked = { job: id, head: b.head, verdict: b.verdict, findings };
    const first = db.exec("SELECT seq, rejected FROM events WHERE dedup = ?", [dedup])[0];
    if (first !== undefined) return seatAnswer(db, first.seq as Seq, first.rejected, asked);
    const no = refusedSeat(seat, db, id, b.head);
    if (no !== null) return json(no[0], { error: no[1] });
    let diff: ChangedFile[] | null = null;
    if (findings.length > 0) {
      const main = factoryRow(db).main_sha;
      diff = main === null ? null : await this.diffOf(id, main, b.head);
      if (diff === null) return json(503, { error: "GitHub could not be read for this change's diff: nothing was recorded; send this request again in a minute" });
      const at = findings.findIndex((f) => offDiff(diff!, f) !== null);
      if (at >= 0) return json(400, { error: `finding ${at + 1}: ${offDiff(diff, findings[at]!)}` });
    }
    let refused: readonly [status: number, error: string] | null = null;
    const payload: EventPayloads["SeatReported"] = { runner: r.id, ...asked, diff };
    const taken = await this.f.submit((): Incoming | null => {
      const e: Incoming = { ts: this.now(), actor: `runner:${r.id}`, ticket_id: null, dedup, kind: "SeatReported", payload };
      if (db.exec("SELECT 1 FROM events WHERE dedup = ?", [dedup]).length > 0) return e; // answered with the first
      const now = row<RunnerRow>(db, "runners", r.id);
      refused = now === undefined || !now.enabled ? [401, "not a key of this factory"] : refusedSeat(seat, db, id, b.head);
      return refused === null ? e : null;
    });
    if (taken === null) return json(refused![0], { error: refused![1] });
    return seatAnswer(db, taken.seq, taken.rejected, asked);
  }

  // The lines `head` changes against `main`, read from GitHub at most once while both stay: the diff between two
  // commits never changes, so however many answers the key sends, one read judges them all. Null if the read failed
  // or named no file (GitHub is behind its own push), and then for a minute without another read.
  private diffOf(id: JobId, main: Sha, head: Sha): Promise<ChangedFile[] | null> {
    const had = this.readings.get(id);
    if (had?.main === main && had.head === head && (had.failed === null || this.now() - had.failed < READ_AGAIN_MS)) return had.lines;
    for (const j of [...this.readings.keys()]) if (row<JobRow>(this.f.x.db, "jobs", j)?.state !== "queued") this.readings.delete(j);
    const lines = this.f.x.github.changedLines(main, head).catch(() => []).then((d) => {
      if (d.length > 0) return d;
      r.failed = this.now();
      return null;
    });
    const r: Reading = { main, head, lines, failed: null };
    this.readings.set(id, r); // kept as a promise: two answers at once share one read
    return lines;
  }
}

type Proposed = Pick<EventPayloads["FixProposed"], "parent" | "park" | "title" | "body" | "then">;
type Reviewed = Pick<EventPayloads["OutsideReviewed"], "head" | "verdict" | "findings">;

// The seat whose jobs this key of the reviews' doors answers, so that its answers count; null for a `check` key, whose
// answers are recorded. A key holding `review:<seat>` holds nothing else (step.ts `mixedCan`).
function seatOf(r: RunnerRow): Seat | null {
  const can = r.can.find((c) => c.startsWith("review:"));
  return can === undefined ? null : (can.slice("review:".length) as Seat);
}

// Why this outside reviewer may not answer this job with this head, or null. A job made before `listed_head` was there
// has none, and is no review an outside reviewer was ever given. A `check` key reviews the seat `claude`'s jobs only.
function refusedReview(r: RunnerRow, j: JobRow | undefined, b: Reviewed): readonly [status: number, error: string] | null {
  if (j === undefined || j.kind !== "review" || j.seat !== "claude" || j.listed_head === null) return [404, "no such review"];
  if (j.outside.some((a) => a.runner === r.id)) return [409, "this key has answered this review"];
  return b.head === j.listed_head ? null : [410, "this is not the head the review was listed with"];
}

// Why the key of this seat may not answer this job with this head, or null: `step`'s own conditions for SeatReported.
function refusedSeat(seat: Seat, db: Sql, id: JobId, head: string): readonly [status: number, error: string] | null {
  const j = row<JobRow>(db, "jobs", id);
  if (j === undefined || j.kind !== "review" || j.seat !== seat || j.listed_head === null) return [404, "no such review"];
  if (j.state === "succeeded") return [409, "this review is answered"];
  const t = row<TicketRow>(db, "tickets", j.ticket_id)!;
  const current = j.state === "queued" && t.rev_fresh.includes(seat) && head === t.head_sha && head === j.listed_head;
  return current ? null : [410, "this review was called off, or its diff has moved"];
}

// What is wrong with a seat's finding that a `check` key's would be taken with (core/outside.ts `seatReviewOk`), or
// null. Which of its fields holds a hidden character is said, never the character.
function unfit(f: OutsideFinding): string | null {
  if (f.path === null) return "no path";
  if (!seatReviewOk("approve", [{ ...f, text: "-" }])) return "a hidden character in its path";
  if (!seatReviewOk("approve", [{ ...f, path: "-" }])) return "a hidden character in its text";
  return null;
}

// Why a finding is not on this diff, or null: a file it changes, and a line it adds unless the finding is of the file.
function offDiff(diff: readonly ChangedFile[], f: Finding): string | null {
  const file = diff.find((d) => d.path === f.path);
  if (file === undefined) return "not a file this change changes";
  return f.line === null || file.lines.includes(f.line) ? null : "not a line this change adds";
}

// The answer to a seat's request whose key named the event at `seq`: the first answer if it is the same request,
// else a 409 that does nothing.
function seatAnswer(db: Sql, seq: Seq, rejected: unknown, asked: Pick<EventPayloads["SeatReported"], "job" | "head" | "verdict" | "findings">): Response {
  const p = JSON.parse(db.exec("SELECT payload FROM events WHERE seq = ?", [seq])[0]!.payload as string) as EventPayloads["SeatReported"];
  const was = { job: p.job, head: p.head, verdict: p.verdict, findings: p.findings };
  if (JSON.stringify(was) !== JSON.stringify(asked)) return keyUsed();
  if (rejected !== null) return json(409, { why: "systemic" }); // an invariant broke: the factory has halted
  return json(200, { recorded: true, counted: true });
}

// Why this checker may not answer this proposal, or null.
function refusedAnswer(r: RunnerRow, x: ProposalRow, now: Ts): readonly [status: number, error: string] | null {
  if (x.proposer === r.id) return [403, "this key made the proposal"];
  if (x.answers.some((a) => a.runner === r.id)) return [409, "this key has answered this proposal"];
  const over = x.state !== "open" || x.answers.some((a) => verdict(a) === "veto") || now >= closes(r, x);
  return over ? [410, "this proposal is closed"] : null;
}
