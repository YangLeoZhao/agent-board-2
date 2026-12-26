// What the owner's pauses leave with no runner (T301). A pause is never refused for what it causes: its answer says
// it, an unpause's says what is still left, and GET /day says it while it holds. No alarm comes of it: the owner chose it.
// Pure functions of the rows, but `readWaits`, which reads them.
import { LIMIT_MS, PASSES } from "../core/door.ts";
import { isRunnerPaused, mayTake } from "../core/step.ts";
import type { FactoryRow, FaultRow, JobRow, Lane, RunnerId, RunnerRow, TicketRow } from "../core/types.ts";
import type { Sql } from "./sql.ts";
import { byId, factoryRow } from "./store.ts";

export interface Waits {
  readonly factory: Pick<FactoryRow, "seats" | "door">;
  readonly runners: readonly RunnerRow[];
  readonly faults: readonly FaultRow[]; // the open ones
  readonly jobs: readonly JobRow[]; // the queued ones
  readonly tickets: readonly TicketRow[]; // those of the queued jobs
}

export interface Consequence {
  readonly what: string;
  readonly why: string;
}

export interface Pauses {
  readonly consequences: readonly Consequence[]; // the gravest first
  readonly runners: readonly { readonly id: RunnerId; readonly name: string }[]; // the paused ones whose unpause would help
  readonly waiting: string | null; // the sentence on tickets
}

type Taker = Pick<RunnerRow, "id" | "can" | "enabled" | "paused_since">;

// The runners a queued job waits on: every enabled runner that may take it, when there is one and each is paused by
// the owner (T283). Otherwise none.
export function pausedFor<R extends Taker>(job: Pick<JobRow, "kind" | "seat">, t: Pick<TicketRow, "lane" | "built_by">, runners: readonly R[]): R[] {
  const able = runners.filter((r) => r.enabled && mayTake(r, job, t));
  return able.every((r) => r.paused_since !== null) ? able : [];
}

// The factory, the runners, the open faults and the queued jobs with their tickets.
export function readWaits(db: Sql): Waits {
  return {
    factory: factoryRow(db),
    runners: Object.values(byId<RunnerRow>(db, "runners")),
    faults: Object.values(byId<FaultRow>(db, "faults", "resolved_seq IS NULL")),
    jobs: Object.values(byId<JobRow>(db, "jobs", "state = 'queued'")),
    tickets: Object.values(byId<TicketRow>(db, "tickets", "id IN (SELECT ticket_id FROM jobs WHERE state = 'queued')")),
  };
}

// Whether a pausing fault holds the runner, the owner's pause aside. Such a runner is no more left than a disabled one,
// and its unpause helps nothing.
function heldBy(v: Waits): (r: RunnerRow) => boolean {
  const faults = Object.fromEntries(v.faults.map((f) => [f.id, f]));
  return (r) => isRunnerPaused({ runners: { [r.id]: { ...r, paused_since: null } }, faults }, r.id);
}

// The tickets with a queued job that waits on one of these runners. A runner held by a fault is left out before the
// wait is decided: unpausing it would not let it take the job, and its fault is no owner's pause that frees the job
// from waiting on the others. The alarms (faults.ts) still count all runners.
export function ticketsWaiting(v: Waits, ids: readonly RunnerId[]): number {
  const held = heldBy(v);
  const unheld = v.runners.filter((r) => !held(r));
  return v.tickets.filter((t) => v.jobs.some((j) => j.ticket_id === t.id && j.state === "queued" &&
    pausedFor(j, t, unheld).some((r) => ids.includes(r.id)))).length;
}

const names = (rs: readonly Pick<RunnerRow, "name">[]): string =>
  rs.length === 1 ? rs[0]!.name : `${rs.slice(0, -1).map((r) => r.name).join(", ")} or ${rs.at(-1)!.name}`;
const ticketsOn = (n: number, rs: readonly Pick<RunnerRow, "name">[]): string =>
  `${n} ${n === 1 ? "ticket waits" : "tickets wait"} on ${names(rs)}.`;

interface Told extends Consequence {
  readonly helps: readonly RunnerRow[];
}

// Each kind of work the pauses leave with no runner, while an unpause would help it, with the runners that would.
function told(v: Waits): Told[] {
  const held = heldBy(v);
  const left = v.runners.filter((r) => r.enabled && r.paused_since === null && !held(r));
  const freeable = v.runners.filter((r) => r.enabled && r.paused_since !== null && !held(r));
  const reviews = (r: RunnerRow) => r.can.includes("review");
  const builds = (lane?: Lane) => (r: RunnerRow) => r.can.some((c) => (lane === undefined ? c.startsWith("build:") : c === `build:${lane}`));
  const out: Told[] = [];

  const reviewers = left.filter(reviews);
  const pausedReviewers = freeable.filter(reviews);
  if (v.factory.seats.includes("claude") && pausedReviewers.length > 0) {
    if (reviewers.length === 0) {
      out.push({
        what: "The factory stands still.",
        why: `No reviewer is left: no change that still needs a review can merge until ${names(pausedReviewers)} is unpaused.`,
        helps: pausedReviewers,
      });
    } else if (reviewers.length === 1 && builds()(reviewers[0]!)) {
      const last = reviewers[0]!.name;
      out.push({
        what: `Every change ${last} builds will wait.`,
        why: `${last} is now the only reviewer and cannot review its own builds.`,
        helps: pausedReviewers,
      });
    }
  }

  const lanes = [...new Set(freeable.flatMap((r) => r.can.filter((c) => c.startsWith("build:")).map((c) => c.slice(6))))].sort();
  for (const lane of lanes) {
    if (left.some(builds(lane))) continue;
    const helps = freeable.filter(builds(lane));
    out.push({ what: `Nothing is built in the lane ${lane}.`, why: `No runner is left for it until ${names(helps)} is unpaused.`, helps });
  }

  if (v.factory.door === "open" && reviewers.length < PASSES && pausedReviewers.length > 0 && reviewers.length + pausedReviewers.length >= PASSES) {
    const hours = LIMIT_MS / 3_600_000;
    out.push({
      what: "The doctor's fixes will be dropped.",
      why: `Each needs ${PASSES} runners to check it within ${hours} ${hours === 1 ? "hour" : "hours"}, and ${reviewers.length === 0 ? "none is" : `only ${reviewers.length} is`} left.`,
      helps: pausedReviewers,
    });
  }
  return out;
}

// What the pauses leave, or null when they leave nothing to say.
export function pausesLeave(v: Waits): Pauses | null {
  const said = told(v);
  const paused = v.runners.filter((r) => r.paused_since !== null);
  const waitedOn = paused.filter((r) => ticketsWaiting(v, [r.id]) > 0);
  const n = ticketsWaiting(v, paused.map((r) => r.id));
  if (said.length === 0 && n === 0) return null;
  const helps = new Set([...said.flatMap((c) => c.helps), ...waitedOn].map((r) => r.id));
  return {
    consequences: said.map(({ what, why }) => ({ what, why })),
    runners: v.runners.filter((r) => helps.has(r.id)).sort((a, b) => a.id - b.id).map(({ id, name }) => ({ id, name })),
    waiting: n === 0 ? null : ticketsOn(n, waitedOn),
  };
}

// The answer to a pause or an unpause of runner `id`: each consequence as one sentence, then the tickets that wait on it.
export function pauseTells(v: Waits, id: RunnerId): string[] {
  const out = (pausesLeave(v)?.consequences ?? []).map((c) => `${c.what} ${c.why}`);
  const n = ticketsWaiting(v, [id]);
  const r = v.runners.find((x) => x.id === id);
  if (n > 0 && r !== undefined) out.push(ticketsOn(n, [r]));
  return out;
}
