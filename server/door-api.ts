// The doctor's door over HTTP (#406): the doctor proposes a fix for a parked ticket, and checkers answer whether it
// may go ahead. Each key opens one door: `propose` this file's /doctor/ calls, `review` or `check` its /checker/ ones.
// No call here approves anything, opens the door or acts on a ticket: the machine does (core/step.ts), on its clock.
//
// Who proposes and who answers is the key's own runner, never anything the request says. A body has exactly its
// call's fields: another is refused. What a ticket or a proposal says is material to judge, passed on as it is; no
// review's finding, checker's note or runner's free text is passed on at all (diagnose.ts `failureLines`).
import { CAP, LIMIT_MS, WINDOW_MS, bodyOk, noteOk, shut, titleOk, type Refusal } from "../core/door.ts";
import { doorAbstract, fixRefusal } from "../core/step.ts";
import { QUESTIONS, type Answers, type EventPayloads, type ProposalId, type ProposalRow, type RunnerRow, type TicketRow, type Ts } from "../core/types.ts";
import { diagnoseTicket, failureLines } from "./diagnose.ts";
import type { Factory } from "./do.ts";
import { stamp } from "./fresh.ts";
import { flag, idOf, json, objectBody, oneOf, positive, shaped } from "./http.ts";
import { keyRunner } from "./runner-api.ts";
import { LIVE_FIX, UNSETTLED, byId, factoryRow, loadForEvent, row, type Incoming } from "./store.ts";

export const LATEST_PROPOSALS = 20;

// `step`'s own limits, so that a body it would call invalid never becomes an event.
const PROPOSAL = shaped({ parent: positive, park: positive, title: titleOk, body: bodyOk, then: oneOf(["retry", "supersede"]) });
const ANSWER = shaped({ ...Object.fromEntries(QUESTIONS.map((q) => [q, flag])), note: noteOk });

// ISO 8601 in UTC, to the millisecond.
const iso = (ts: Ts): string => stamp(ts).replace(/-(\d\d)-(\d\d)Z$/, `:$1:$2.${String(ts % 1000).padStart(3, "0")}Z`);
const verdict = (a: Answers): "pass" | "veto" => (QUESTIONS.every((q) => a[q]) ? "pass" : "veto");
const passes = (r: RunnerRow): boolean => r.can.includes("review");
// When this checker's answer is too late: an outside one's with the window, a factory runner's with the limit.
const closes = (r: RunnerRow, x: ProposalRow): Ts => x.proposed_at + (passes(r) ? LIMIT_MS : WINDOW_MS);

// The state as `step` would see it for a fix of this parent, or of none.
const view = (f: Factory, parent: number | null, now: Ts) =>
  loadForEvent(f.x.db, f.x.env, { ts: now, actor: "server", ticket_id: parent, dedup: null, kind: "FixStep", payload: { proposal: 0 } });

// The doctor's door as it stands: open, else why not (`shut`), how many proposals may still be made in the limit's
// 24 hours, and what the doctor has in hand: proposals being checked (`open`) and fixes being built (`approved`).
// The doctor reads it at /doctor/parked, the owner at /factory.
export function doorNow(f: Factory, now: Ts): { open: boolean; why: ReturnType<typeof shut>; proposals_left: number; checking: number; building: number } {
  const { s } = doorAbstract(view(f, null, now), now);
  const why = shut(s);
  const n = Object.fromEntries(f.x.db.exec(`SELECT state, count(*) AS n FROM proposals WHERE ${LIVE_FIX} GROUP BY state`).map((r) => [r.state, r.n as number]));
  return { open: why === null, why, proposals_left: Math.max(0, CAP - s.used), checking: n.open ?? 0, building: n.approved ?? 0 };
}

type Call = "parked" | "propose" | "waiting" | "answer";
const CALLS: readonly (readonly [method: string, path: RegExp, call: Call])[] = [
  ["GET", /^\/doctor\/parked$/, "parked"],
  ["POST", /^\/doctor\/proposals$/, "propose"],
  ["GET", /^\/checker\/proposals$/, "waiting"],
  ["POST", /^\/checker\/proposals\/([^/]+)\/answer$/, "answer"],
];
const may = (r: RunnerRow, call: Call): boolean =>
  call === "parked" || call === "propose" ? r.can.includes("propose") : passes(r) || r.can.includes("check");

export class DoorApi {
  private readonly f: Factory;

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
    // works, is there to take it (`no-runner`, `waitingOn`).
    if (call === "parked") return json(200, this.parked());
    if (call === "waiting") return json(200, { proposals: this.waiting(key) });

    const idempotency = req.headers.get("idempotency-key");
    if (idempotency === null || !/^[\x21-\x7e]{1,200}$/.test(idempotency)) return json(400, { error: "Idempotency-Key: 1 to 200 printable characters" });
    const body = await objectBody(req);
    if (body instanceof Response) return body;
    if (!(call === "propose" ? PROPOSAL : ANSWER)(body)) return json(400, { error: "body does not have this call's fields, or one is too long or holds a control character" });
    // The body may have been slow to come: the key as it is now. Nothing else happens from here to the event.
    const r = row<RunnerRow>(this.f.x.db, "runners", key.id);
    if (r === undefined || !r.enabled) return json(401, { error: "not a key of this factory" });
    if (call === "propose") return this.propose(r, idempotency, body as unknown as Proposed);
    const id = idOf(at.exec(path)![1]);
    return id === null ? json(404, { error: "no such proposal" }) : this.answer(r, id, idempotency, body as unknown as Answers);
  }

  private now(): Ts {
    return this.f.x.clock.now();
  }

  // ------------------------------------------------------------ the doctor

  // Every parked ticket, why it parked, and whether a fix may be proposed for it now: null, or `step`'s own reason.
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
        };
      }),
      // How each ended, and not what a checker wrote of it.
      proposals: latest.map((x) => ({ id: x.id, parent: x.parent, park: x.park_seq, title: x.title, then: x.after_merge, proposed_at: iso(x.proposed_at), state: x.state, reason: x.reason, ticket: x.ticket })),
    };
  }

  // A proposal taken is an event, and a repeat of its request gets its answer. One refused is none: neither the cap nor
  // a shut door bounds how often a doctor asks, and the log keeps all it is given. A repeat of it is decided afresh.
  // The reason is read off the very state `step` would refuse it on (Factory.submit), by `step`'s own function.
  private async propose(r: RunnerRow, key: string, b: Proposed): Promise<Response> {
    const { db, env } = this.f.x;
    const dedup = `propose:${r.id}:${key}`;
    let why: Refusal | null = null;
    const taken = await this.f.submit((): Incoming | null => {
      const payload: EventPayloads["FixProposed"] = { runner: r.id, parent: b.parent, park: b.park, title: b.title, body: b.body, then: b.then };
      const e: Incoming = { ts: this.now(), actor: `runner:${r.id}`, ticket_id: null, dedup, kind: "FixProposed", payload };
      if (db.exec("SELECT 1 FROM events WHERE dedup = ?", [dedup]).length > 0) return e; // answered with the first
      const v = loadForEvent(db, env, e);
      why = v.tickets[b.parent] === undefined ? "not-parked" : fixRefusal(v, payload, e.ts);
      return why === null ? e : null;
    });
    if (taken === null) return json(409, { why });
    if (taken.rejected !== null) return json(409, { why: "systemic" }); // an invariant broke: the factory has halted
    const p = JSON.parse(db.exec("SELECT payload FROM events WHERE seq = ?", [taken.seq])[0]!.payload as string) as EventPayloads["FixProposed"];
    const x = db.exec("SELECT id, proposed_at FROM proposals WHERE parent = ? AND park_seq = ?", [p.parent, p.park])[0]!;
    return json(200, { proposal: x.id, closes_at: iso((x.proposed_at as Ts) + WINDOW_MS) });
  }

  // ------------------------------------------------------------ the checkers

  // The proposals this checker may still answer. A halted factory approves nothing, so its own runners are given none
  // to check then: a check started in a rollout's halt would hold the rollout. An outside checker keeps its veto.
  private waiting(r: RunnerRow) {
    const { db } = this.f.x;
    if (passes(r) && factoryRow(db).halted) return [];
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
    const e = db.exec("SELECT payload, rejected FROM events WHERE seq = ?", [seq])[0]!;
    if (e.rejected !== null) return json(410, { error: "this proposal is closed" });
    return json(200, { recorded: true, verdict: verdict(JSON.parse(e.payload as string) as Answers) });
  }
}

type Proposed = Pick<EventPayloads["FixProposed"], "parent" | "park" | "title" | "body" | "then">;

// Why this checker may not answer this proposal, or null.
function refusedAnswer(r: RunnerRow, x: ProposalRow, now: Ts): readonly [status: number, error: string] | null {
  if (x.proposer === r.id) return [403, "this key made the proposal"];
  if (x.answers.some((a) => a.runner === r.id)) return [409, "this key has answered this proposal"];
  const over = x.state !== "open" || x.answers.some((a) => verdict(a) === "veto") || now >= closes(r, x);
  return over ? [410, "this proposal is closed"] : null;
}
