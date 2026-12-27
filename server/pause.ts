// What the owner's pauses leave with no runner (T301). A pause is never refused for what it causes: its answer says
// it, an unpause's says what is still left, and GET /day says it while it holds. No alarm comes of it: the owner chose it.
// Pure functions of the rows, but `readWaits`, which reads them.
import { LIMIT_MS, PASSES } from "../core/door.ts";
import { isRunnerPaused, mayTake } from "../core/step.ts";
import type { FactoryRow, FaultRow, JobRow, Lane, RunnerId, RunnerRow, TicketRow } from "../core/types.ts";
import { readOrder, waiting } from "./after.ts";
import type { Sql } from "./sql.ts";
import { byId, factoryRow } from "./store.ts";

export interface Waits {
  readonly factory: Pick<FactoryRow, "seats" | "door">;
  readonly runners: readonly RunnerRow[];
  readonly faults: readonly FaultRow[]; // the open ones
  readonly jobs: readonly JobRow[]; // the queued ones, but the builds that wait for tickets (server/after.ts)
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

// What holds a runner back from a lease. A new way to hold a runner belongs here, or every reading below is wrong.
export type Hold = "paused" | "fault" | "limited";
export type Holds = (r: RunnerRow) => readonly Hold[];

// The holds of each runner under these open faults: the fault is asked of the runner with its pause set aside.
export function holdsBy(faults: readonly FaultRow[]): Holds {
  const byFault = Object.fromEntries(faults.map((f) => [f.id, f]));
  return (r) => {
    const out: Hold[] = r.paused_since === null ? [] : ["paused"];
    if (isRunnerPaused({ runners: { [r.id]: { ...r, paused_since: null } }, faults: byFault }, r.id)) out.push("fault");
    if (r.limited) out.push("limited");
    return out;
  };
}

// Whether the owner's unpause frees the runner: a fault's hold outlasts it.
const freeable = (by: readonly Hold[]): boolean => by.includes("paused") && !by.includes("fault");
const returns = (by: readonly Hold[]): boolean => by.includes("limited") && by.length === 1;

// The enabled runners that may take the job: none disabled, none without the capability, none that built the change.
const takers = (job: Pick<JobRow, "kind" | "seat">, t: Pick<TicketRow, "lane" | "built_by">, runners: readonly RunnerRow[]): RunnerRow[] =>
  runners.filter((r) => r.enabled && mayTake(r, job, t));

// The runners a queued job waits on, those whose unpause would free it: none while a taker is held by nothing (a busy
// one comes back by itself), else each taker the owner paused and no fault holds.
export function waitsOn(holds: Holds, job: Pick<JobRow, "kind" | "seat">, t: Pick<TicketRow, "lane" | "built_by">, runners: readonly RunnerRow[]): RunnerRow[] {
  const able = takers(job, t, runners);
  return able.some((r) => holds(r).length === 0) ? [] : able.filter((r) => freeable(holds(r)));
}

// The detail of a ticket's `runner:paused` wait: the paused takers it waits on and those that can return on their own,
// or, when faults hold every taker, those with "by an open alarm". Null when it waits on neither.
export function pausedDetail(holds: Holds, job: Pick<JobRow, "kind" | "seat">, t: Pick<TicketRow, "lane" | "built_by">, runners: readonly RunnerRow[]): string | null {
  const on = waitsOn(holds, job, t, runners);
  const able = takers(job, t, runners);
  if (on.length > 0) {
    const limited = able.filter((r) => returns(holds(r)));
    const paused = on.map((r) => r.name).join(", ");
    return limited.length === 0 ? paused : `${paused}; at the usage limit: ${limited.map((r) => r.name).join(", ")}`;
  }
  return able.length > 0 && able.every((r) => holds(r).includes("fault")) ? `${able.map((r) => r.name).join(", ")}, by an open alarm` : null;
}

// The alarms' rule (server/faults.ts) alone: a queued job is the owner's wait, and no alarm is raised for it, when every
// enabled runner that may take it is paused by the owner (T283). It asks whether to stay silent, not what an unpause
// frees: a runner held by a fault is no reason to stay silent, so faults are not looked at. Otherwise none.
export function pausedFor<R extends Taker>(job: Pick<JobRow, "kind" | "seat">, t: Pick<TicketRow, "lane" | "built_by">, runners: readonly R[]): R[] {
  const able = runners.filter((r) => r.enabled && mayTake(r, job, t));
  return able.every((r) => r.paused_since !== null) ? able : [];
}

// The factory, the runners, the open faults and the queued jobs with their tickets. A build that waits for tickets
// waits on no runner: neither it nor its ticket is counted.
export function readWaits(db: Sql): Waits {
  const after = new Set(waiting(readOrder(db)));
  const jobs = Object.values(byId<JobRow>(db, "jobs", "state = 'queued'")).filter((j) => !(j.kind === "build" && after.has(j.ticket_id)));
  return {
    factory: factoryRow(db),
    runners: Object.values(byId<RunnerRow>(db, "runners")),
    faults: Object.values(byId<FaultRow>(db, "faults", "resolved_seq IS NULL")),
    jobs,
    tickets: Object.values(byId<TicketRow>(db, "tickets", "id IN (SELECT ticket_id FROM jobs WHERE state = 'queued')"))
      .filter((t) => jobs.some((j) => j.ticket_id === t.id)),
  };
}

// The tickets with a queued job that waits on one of these runners (waitsOn).
export function ticketsWaiting(v: Waits, ids: readonly RunnerId[]): number {
  const holds = holdsBy(v.faults);
  return v.tickets.filter((t) => v.jobs.some((j) => j.ticket_id === t.id && j.state === "queued" &&
    waitsOn(holds, j, t, v.runners).some((r) => ids.includes(r.id)))).length;
}

const names = (rs: readonly Pick<RunnerRow, "name">[], last = "or"): string =>
  rs.length === 1 ? rs[0]!.name : `${rs.slice(0, -1).map((r) => r.name).join(", ")} ${last} ${rs.at(-1)!.name}`;
const are = (rs: readonly RunnerRow[]): string => rs.length === 1 ? "is" : "are";
const atLimit = (rs: readonly RunnerRow[]): string => `${names(rs, "and")} ${are(rs)} at ${rs.length === 1 ? "its" : "their"} usage limit`;
const both = (paused: readonly RunnerRow[], limited: readonly RunnerRow[]): string =>
  `${names(paused, "and")} ${are(paused)} paused and ${atLimit(limited)}`;
const until = (paused: readonly RunnerRow[], limited: readonly RunnerRow[]): string =>
  `${names(paused)} is unpaused${limited.length === 0 ? "" : ` or the usage limit of ${names(limited)} ends`}`;
const ticketsOn = (n: number, rs: readonly Pick<RunnerRow, "name">[]): string =>
  `${n} ${n === 1 ? "ticket waits" : "tickets wait"} on ${names(rs)}.`;

interface Told extends Consequence {
  readonly helps: readonly RunnerRow[];
}

// Each kind of work the pauses leave with no runner, while an unpause would help it, with the runners that would. With
// no job to ask about, a whole kind of work: the runners held by nothing are left, and the freeable ones would help.
function told(v: Waits): Told[] {
  const holds = holdsBy(v.faults);
  const enabled = v.runners.filter((r) => r.enabled);
  const left = enabled.filter((r) => holds(r).length === 0);
  const unpausable = enabled.filter((r) => freeable(holds(r)));
  const returning = enabled.filter((r) => returns(holds(r)));
  const reviews = (r: RunnerRow) => r.can.includes("review");
  const builds = (lane?: Lane) => (r: RunnerRow) => r.can.some((c) => (lane === undefined ? c.startsWith("build:") : c === `build:${lane}`));
  const out: Told[] = [];

  const reviewers = left.filter(reviews);
  const pausedReviewers = unpausable.filter(reviews);
  const limitedReviewers = returning.filter(reviews);
  const reviewForNow = limitedReviewers.length > 0;
  if (v.factory.seats.includes("claude") && pausedReviewers.length > 0) {
    if (reviewers.length === 0) {
      out.push({
        what: reviewForNow ? "The factory stands still for now." : "The factory stands still.",
        why: `${reviewForNow ? both(pausedReviewers, limitedReviewers) : "No reviewer is left"}: no change that still needs a review can merge until ${until(pausedReviewers, limitedReviewers)}.`,
        helps: pausedReviewers,
      });
    } else if (reviewers.length === 1 && builds()(reviewers[0]!)) {
      const last = reviewers[0]!.name;
      out.push({
        what: `Every change ${last} builds will wait${reviewForNow ? " for now" : ""}.`,
        why: reviewForNow ? `${last} cannot review its own builds, ${both(pausedReviewers, limitedReviewers)}.`
          : `${last} is now the only reviewer and cannot review its own builds.`,
        helps: pausedReviewers,
      });
    }
  }

  const lanes = [...new Set(unpausable.flatMap((r) => r.can.filter((c) => c.startsWith("build:")).map((c) => c.slice(6))))].sort();
  for (const lane of lanes) {
    if (left.some(builds(lane))) continue;
    const helps = unpausable.filter(builds(lane));
    const limited = returning.filter(builds(lane));
    out.push({
      what: `Nothing is built in the lane ${lane}${limited.length > 0 ? " for now" : ""}.`,
      why: `${limited.length > 0 ? `${both(helps, limited)}: its tickets wait` : "No runner is left for it"} until ${until(helps, limited)}.`,
      helps,
    });
  }

  if (v.factory.door === "open" && reviewers.length < PASSES && pausedReviewers.length > 0 && reviewers.length + pausedReviewers.length >= PASSES) {
    const hours = LIMIT_MS / 3_600_000;
    out.push({
      what: reviewForNow ? "The doctor's fixes may be dropped." : "The doctor's fixes will be dropped.",
      why: `Each needs ${PASSES} runners to check it within ${hours} ${hours === 1 ? "hour" : "hours"}, and ${reviewers.length === 0 ? "none is" : `only ${reviewers.length} is`} left${reviewForNow ? ` while ${atLimit(limitedReviewers)}` : ""}.`,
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
