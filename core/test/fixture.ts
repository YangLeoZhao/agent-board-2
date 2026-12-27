// A factory for step's tests: the starting state, readable SHAs, readings of a
// ticket's PR, and a driver that feeds events in order.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseConfig } from "../config.ts";
import { CAP } from "../door.ts";
import { step, type State, type StepEvent, type StepResult } from "../step.ts";
import type { Actor, Event, EventPayloads, EventKind, JobRow, Observation, Sha, TicketId, TicketRow } from "../types.ts";

const parsed = parseConfig(JSON.parse(readFileSync(new URL("../../factory.config.json", import.meta.url), "utf8")));
if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
export const CONFIG = parsed.config;

// A 40-character SHA with a readable name: sha("abc").
export function sha(label: string): Sha {
  return createHash("sha1").update(label).digest("hex");
}

export function fp(label: string): string {
  return createHash("sha256").update(`fp:${label}`).digest("hex");
}

export function initial(runners = 2): State {
  return {
    config: CONFIG,
    prompts: { build: { file: "prompts/build.md", hash: "b".repeat(64) }, review: { file: "prompts/review.md", hash: "r".repeat(64) } },
    factory: {
      id: 1, halted: false, halt_reason: null, halt_seq: null, main_sha: sha("m0"), main_seen_at: 0,
      baseline_sha: null, baseline: "unknown", next_token: 1, config_hash: "c".repeat(64), tick_at: 0,
      door: "owner", door_streak: 0, seats: ["claude"], main_red: false, proposals_a_day: CAP,
    },
    tickets: {},
    jobs: {},
    runners: Object.fromEntries(
      Array.from({ length: runners }, (_, i) => [i + 1, {
        id: i + 1, name: `r${i + 1}`, token_hash: "h", enabled: true, last_seen_at: null, limited: false, limited_since: null, paused_since: null, version: null, can: ["build:factory", "review"], asked_at: null,
      }]),
    ),
    faults: {},
    proposals: {},
    next: { ticket: 1, job: 1, effect: 1, fault: 1, runner: runners + 1, proposal: 1 },
  };
}

// The doctor's key and an outside checker's (#406), after the runners that build and review.
export function withDoctor(s: State): State {
  const id = s.next.runner;
  const key = (i: number, can: string) => ({ ...Object.values(s.runners)[0]!, id: i, name: `r${i}`, can: [can] });
  return { ...s, runners: { ...s.runners, [id]: key(id, "propose"), [id + 1]: key(id + 1, "check") }, next: { ...s.next, runner: id + 2 } };
}

// The reading GitHub would give of the ticket's PR as the row knows it. `over` changes what has moved.
export function reading(s: State, t: TicketRow, over: Partial<Observation> = {}): Observation {
  const head = t.head_sha ?? sha("none");
  return {
    pr_number: t.pr_number ?? 0,
    state: "open",
    merged: false,
    merge_sha: null,
    base_ref: s.config.repo.main,
    head_ref: t.branch ?? "none",
    head_sha: head,
    main_sha: s.factory.main_sha ?? sha("m0"),
    behind_by: t.up_to_date ? 0 : 1,
    diff_fp: t.diff_fp,
    files: [],
    owner_lane: t.owner_lane,
    owner_review: t.owner_ok && t.owner_reviews?.accepted ? { state: "approved", id: t.owner_reviews.accepted.id, present: t.owner_reviews.accepted.id, on_head: true } : null,
    ci: { sha: head, state: t.ci === "none" ? "pending" : t.ci, runs: [...(t.ci_seen ?? [])] },
    ...over,
  };
}

const actorOf = (kind: EventKind, payload: object): Actor =>
  kind === "FixProposed" || kind === "FixChecked" || kind === "OutsideReviewed" || kind === "SeatReported" ? `runner:${(payload as { runner: number }).runner}` :
  ["LeaseGranted", "JobReported", "RunnerLimited", "RunnerRecovered"].includes(kind)
    ? "runner:1"
    : ["PrObserved", "MainObserved", "BranchAnswered", "MergeAnswered"].includes(kind)
      ? "github"
      : ["LeaseExpired", "CiTimedOut", "FaultRaised", "FaultResolved", "FixStep"].includes(kind)
        ? "timer"
        : kind === "EffectFailed" || kind === "InvariantViolated"
          ? "server"
          : "owner:leo";

// Feeds events in order, keeping the state and the last result.
export class Run {
  state: State;
  seq = 0;
  ts = 1_000_000;
  last: StepResult | null = null;
  sent: StepEvent | null = null;

  constructor(state: State = initial()) {
    this.state = state;
  }

  send<K extends EventKind>(kind: K, payload: EventPayloads[K], ticket_id: TicketId | null = null, actor: Actor = actorOf(kind, payload)): StepResult {
    this.seq += 1;
    this.ts += 1000;
    const e = { seq: this.seq, ts: this.ts, actor, ticket_id, kind, payload } as StepEvent & Event;
    const r = this.step(this.state, e);
    this.state = r.state;
    this.last = r;
    this.sent = e;
    return r;
  }

  // The store's tests override this to apply each event to a database as well.
  step(state: State, e: StepEvent): StepResult {
    return step(state, e);
  }

  ticket(id: TicketId): TicketRow {
    const t = this.state.tickets[id];
    if (t === undefined) throw new Error(`no T${id}`);
    return t;
  }

  job(id: number): JobRow {
    const j = this.state.jobs[id];
    if (j === undefined) throw new Error(`no J${id}`);
    return j;
  }

  jobOf(id: TicketId): JobRow {
    return this.job(this.ticket(id).job_id!);
  }

  read(id: TicketId, over: Partial<Observation> = {}): Observation {
    return reading(this.state, this.ticket(id), over);
  }

  // ---- common steps

  create(title = "Add a thing", body = "Make it so."): TicketId {
    this.send("TicketCreated", { title, body });
    return this.state.next.ticket - 1;
  }

  approve(id: TicketId): StepResult {
    return this.send("Approved", { ticket: id, spec_hash: this.ticket(id).spec_hash });
  }

  // Who pushed each ticket's head: a review is leased by another runner (#279).
  readonly builders = new Map<TicketId, number>();

  lease(id: TicketId, runner = this.jobOf(id).kind === "review" && this.builders.get(id) !== 2 ? 2 : 1): number {
    const j = this.jobOf(id);
    const token = this.state.factory.next_token;
    this.send("LeaseGranted", { job: j.id, runner, token, head_at_lease: this.ticket(id).head_sha, main_sha: this.state.factory.main_sha });
    return token;
  }

  // A build that pushes `head`, with the server's reading of the PR.
  push(id: TicketId, head: Sha, over: Partial<Observation> = {}): StepResult {
    const j = this.jobOf(id);
    const t = this.ticket(id);
    const pr = t.pr_number ?? 50 + id;
    const o: Observation = {
      ...reading(this.state, t),
      pr_number: pr, head_sha: head, behind_by: 0, diff_fp: fp(head), owner_lane: false, owner_review: null,
      ci: { sha: head, state: "pending", runs: [] }, ...over,
    };
    this.builders.set(id, j.runner_id!);
    return this.send("JobReported", {
      job: j.id, token: j.token!, runner: j.runner_id!,
      result: { pushed: head, pr_number: pr, failed_step: null, note: null, usage: null, leak: false },
      observation: o, diff: null,
    });
  }

  review(id: TicketId, verdict: "approve" | "changes", findings = 1): StepResult {
    const j = this.jobOf(id);
    const lines = Array.from({ length: findings }, (_, i) => i + 1);
    return this.send("JobReported", {
      job: j.id, token: j.token!, runner: j.runner_id!,
      result: {
        sha: j.head_at_lease!, verdict,
        findings: lines.map((line) => ({ path: "src/a.ts", line, text: `finding ${line}` })),
        failed_step: null, note: null, usage: null, leak: false,
      },
      observation: null, diff: [{ path: "src/a.ts", lines }],
    });
  }

  ci(id: TicketId, state: "pass" | "fail" | "error", runs: number[], over: Partial<Observation> = {}): StepResult {
    const t = this.ticket(id);
    return this.send("PrObserved", this.read(id, { ci: { sha: t.head_sha!, state, runs }, ...over }));
  }

  // Approve, build, CI, and stop where the review job is queued.
  toReview(id: TicketId, head = sha(`head-${id}`)): void {
    this.approve(id);
    this.lease(id);
    this.push(id, head);
    this.ci(id, "pass", [id * 100]);
  }
}
