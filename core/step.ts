// step(state, event): one event in, the changed rows, the effects and the
// spec actions out. It reads only its arguments.
//
// Every transition goes through a reducer of core/ticket.ts, core/lease.ts or core/door.ts:
// the row is abstracted, the reducer is called, its fields are written back,
// and only then are the concrete fields set. Nothing here decides a phase.
// The concrete rules are the design's tables for actions (§5.1, §5.2),
// events (§4.2) and effects (core/types.ts); the rules for readings are core/observe.ts.
import { createHash } from "node:crypto";
import * as D from "./door.ts";
import * as H from "./halt.ts";
import * as L from "./lease.ts";
import { gone, reviewOk, seatReviewOk } from "./outside.ts";
import { LATER_RULES, PR_RULES, RULES, ownerSeen, ownerStands, prClosed, type ReadingAction, type Rule } from "./observe.ts";
import { nameable, ready, type Names, type St } from "./order.ts";
import * as Q from "./queue.ts";
import * as T from "./ticket.ts";
import { DEFAULT_CAN, DEFAULT_LANE, CAPABILITY, LANE, LEAK_NOTE, QUESTIONS } from "./types.ts";
import type {
  Actor, BuildResult, ChangedFile, Config, Effect, EffectId, EffectKind, EffectPayloads, Event, EventPayloads, EventRejection, FactoryRow,
  FaultClass, FaultId, FaultRow, Finding, Hash, HaltReason, JobCause, JobContext, JobId, JobKind, JobRow, Json, Observation,
  ProposalId, ProposalReason, ProposalRow,
  Capability, Expect, Lane, ReviewResult, RunnerId, RunnerRow, Seq, Sha, TicketId, TicketParkReason, TicketRow, Ts, Verdict, WaitingOn,
} from "./types.ts";

// ---------------------------------------------------------------- shapes

export interface PromptRef {
  readonly file: string;
  readonly hash: Hash;
}

export interface State {
  readonly config: Config;
  readonly prompts: { readonly build: PromptRef; readonly review: PromptRef };
  readonly factory: FactoryRow;
  readonly tickets: Readonly<Record<TicketId, TicketRow>>;
  readonly jobs: Readonly<Record<JobId, JobRow>>;
  readonly runners: Readonly<Record<RunnerId, RunnerRow>>;
  readonly faults: Readonly<Record<FaultId, FaultRow>>;
  readonly proposals: Readonly<Record<ProposalId, ProposalRow>>;
  // The next id of each table: the rows step creates are numbered here.
  readonly next: {
    readonly ticket: TicketId; readonly job: JobId; readonly effect: EffectId; readonly fault: FaultId; readonly runner: RunnerId; readonly proposal: ProposalId;
  };
}

// `ticket_id` is read only by EffectFailed, whose payload names the effect and not the ticket.
export type StepEvent = { readonly seq: Seq; readonly ts: Ts; readonly actor: Actor; readonly ticket_id: TicketId | null } & Event;

export type NewEffect = { readonly id: EffectId; readonly ticket_id: TicketId | null } & Effect;

export interface Snapshot {
  readonly factory: FactoryRow;
  readonly ticket: TicketRow | null;
  readonly job: JobRow | null;
}

// One applied spec action, with the rows around it, for the tests that hold step to the reducers.
export type Applied =
  | { readonly spec: "Ticket"; readonly action: TicketAction; readonly args: readonly TicketArg[]; readonly ticket: TicketId | null; readonly before: Snapshot; readonly after: Snapshot }
  | { readonly spec: "Lease"; readonly action: LeaseAction; readonly runner: RunnerId | null; readonly runnerBusy: boolean; readonly runnerPaused: boolean; readonly runnerCan: boolean; readonly out: L.Out | null; readonly tok: number | null; readonly job: JobId; readonly before: Snapshot; readonly after: Snapshot }
  | { readonly spec: "Door"; readonly action: DoorAction; readonly args: readonly DoorArg[]; readonly ticket: TicketId | null }; // the ticket its event is filed under

export interface StepResult {
  readonly state: State;
  readonly rows: {
    readonly factory: FactoryRow | null;
    readonly tickets: readonly TicketRow[];
    readonly jobs: readonly JobRow[];
    readonly runners: readonly RunnerRow[];
    readonly faults: readonly FaultRow[];
    readonly proposals: readonly ProposalRow[];
  };
  readonly effects: readonly NewEffect[];
  readonly actions: readonly string[];
  readonly rejected: EventRejection | null;
  readonly trace: readonly Applied[];
}

export type TicketAction =
  | "Approve" | "Edit" | "Stop" | "Halt" | "Resume" | "OwnerApprove" | "OwnerRevoke"
  | "BuildPush" | "BuildNoChange" | "BuildFail" | "BuildEnvFail" | "BuildWorkflow" | "BuildLeak"
  | "ReviewApprove" | "ReviewChanges" | "ReviewEnvFail" | "ReviewLeak" | "CIDone"
  | "CiPass" | "CiRetry" | "CiBlame" | "Baseline" | "CiEnv" | "CiAgain" | "Unqueue" | "NeedReview"
  | "ReviewMoved" | "SetSeats" | "ToOwner" | "FromOwner" | "SlotGrant" | "UpdateBranch" | "UpdateError" | "RequestMerge" | "MachineRetry" | "PrClosed"
  | "MergeOk" | "MergeRefused" | "MergeError" | "OtherPush" | "MainAdvances" | "OtherClose" | "OwnerLaneChange";
export type TicketArg = T.Head | T.CiResult | T.UpdateOutcome | T.Seat | readonly T.Seat[];
export type LeaseAction = "Lease" | "Expire" | "Cancel" | "Deliver";
// Logged as `Door.<action>`: Door shares names with the other two. Ripen, Expire and Systemic are not
// here: they are the clock's and the factory's, read off the rows and the event's time (doorAbstract).
export type DoorAction =
  | "OwnerApprove" | "OwnerArchive" | "OwnerEdit" | "OwnerHold" | "Close" | "Reopen" | "Disable" | "Park" | "Merge"
  | "CheckPass" | "CheckFail" | "Propose" | "ApproveFix" | "Drop" | "AfterFix" | "SetCap";
export type DoorArg = string | boolean | number;

// ---------------------------------------------------------------- abstraction

// A factory ticket hashes as it always has; another lane is hashed with it (#337), and a hard
// ticket with its mark (#368), and its after and expects. The forms cannot meet: the first has a raw newline, JSON text has none.
export function specHash(title: string, body: string, lane: Lane = DEFAULT_LANE, hard = false, after: readonly TicketId[] = [], expects: readonly Expect[] = []): Hash {
  const text = expects.length > 0 ? JSON.stringify([title, body, lane, hard, after, expects.map((x) => [x.path, x.text])])
    : after.length > 0 ? JSON.stringify([title, body, lane, hard, after])
    : hard ? JSON.stringify([title, body, lane, "hard"]) : lane === DEFAULT_LANE ? `${title}\n${body}` : JSON.stringify([title, body, lane]);
  return createHash("sha256").update(text).digest("hex");
}

export const MAX_AFTER = 8;
export const MAX_EXPECTS = 8;

// A plain path inside the repository, and one line that is not blank: each of 1 to 200 characters.
const pathOk = (p: unknown): boolean =>
  typeof p === "string" && p.length >= 1 && p.length <= 200 && p.split("/").every((part) => part !== "" && part !== "." && part !== "..");
const textOk = (t: unknown): boolean =>
  t === null || (typeof t === "string" && t.length >= 1 && t.length <= 200 && !/[\r\n]/.test(t) && t.trim() !== "");

// Whether `value` is a list of expects a ticket may carry. Takes anything, and never throws.
export function expectsOk(value: unknown): value is readonly Expect[] {
  return Array.isArray(value) && value.length <= MAX_EXPECTS && value.every((x: unknown) => {
    if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
    const keys = Object.keys(x);
    return keys.length === 2 && keys.includes("path") && keys.includes("text") && pathOk((x as Expect).path) && textOk((x as Expect).text);
  });
}

export function orderOf(tickets: State["tickets"], main: Sha | null): Names {
  const st: Record<TicketId, St> = {};
  const after: Record<TicketId, readonly TicketId[]> = {};
  for (const t of Object.values(tickets)) {
    switch (t.phase) {
      case "merged": st[t.id] = main === t.merged_over ? "work" : "merged"; break;
      case "build": st[t.id] = "wait"; break;
      case "idle":
      case "hold":
      case "parked": st[t.id] = t.archived ? "archived" : t.phase; break;
      case "owner": st[t.id] = t.archived ? "archived" : "work"; break; // nothing asks its owner any more: only the owner moves it
      default: st[t.id] = "work";
    }
    after[t.id] = t.after;
  }
  return { st, after };
}

// A review needs `review`; a build needs `build:<the ticket's lane>` (#337).
export const needs = (job: Pick<JobRow, "kind" | "seat">, t: Pick<TicketRow, "lane">): Capability =>
  job.kind === "build" ? `build:${t.lane}` : job.seat === "claude" ? "review" : `review:${job.seat}`;
// A review of the seat claude is never the runner's that built the head it reviews (T280).
export const ownWork = (r: Pick<RunnerRow, "id">, job: Pick<JobRow, "seat">, t: Pick<TicketRow, "built_by">): boolean =>
  job.seat === "claude" && t.built_by === r.id;
export function mayTake(r: Pick<RunnerRow, "id" | "can">, job: Pick<JobRow, "kind" | "seat">, t: Pick<TicketRow, "lane" | "built_by">): boolean {
  return r.can.includes(needs(job, t)) && !ownWork(r, job, t);
}

// `propose` and `check` each stand alone in a key (#406): a key that opens a door can do nothing else. So does
// `review:instinct`, the key that answers for the seat outside (T204).
const ALONE: ReadonlySet<Capability> = new Set(["propose", "check", "review:instinct"]);
export const mixedCan = (can: readonly Capability[]): boolean => can.length > 1 && can.some((c) => ALONE.has(c));
// Whether a key may lease any job at all. scripts/deploy/deploy.sh waits only for these (`takes_jobs`).
export const takesJobs = (r: Pick<RunnerRow, "can">): boolean => r.can.some((c) => c === "review" || c.startsWith("build:"));

// The lanes some enabled runner may build (#337): a ticket goes only to one of them.
export function openLanes(runners: Iterable<RunnerRow>): Set<Lane> {
  const out = new Set<Lane>([DEFAULT_LANE]);
  for (const r of runners) if (r.enabled) for (const c of r.can) if (c.startsWith("build:")) out.add(c.slice(6));
  return out;
}

// Why `step` refused an owner command about a ticket, in the words of the owner's answer,
// from the command and the ticket as it stood. It names a refusal; it decides none.
// `lanes` are the open lanes as they stand (openLanes).
export type OwnerRefusal = "version" | "unchanged" | "lane" | "hash" | "merging" | "phase" | "archived" | "already" | "after";
export function ownerRefusal(e: Event, t: TicketRow | null, lanes: ReadonlySet<Lane>): OwnerRefusal | null {
  if (e.kind === "TicketCreated") return lanes.has(e.payload.lane ?? DEFAULT_LANE) ? "after" : "lane";
  if (e.kind === "DoorSet") return "already"; // open, or shut by the owner, or the number of proposals it has
  if (t === null) return null;
  switch (e.kind) {
    case "TicketEdited": {
      const { version, title, body } = e.payload;
      const lane = e.payload.lane ?? t.lane;
      const { after = t.after, expects = t.expects } = e.payload;
      if (version !== t.version) return "version";
      if ((after === undefined || Array.isArray(after)) && expectsOk(expects) && specHash(title, body, lane, e.payload.hard ?? t.hard, after, expects) === t.spec_hash) return "unchanged";
      if (!lanes.has(lane)) return "lane";
      return t.phase === "merging" ? "merging" : t.phase === "merged" ? "phase" : "after";
    }
    case "Approved":
      if (e.payload.spec_hash !== t.spec_hash) return "hash";
      return t.archived && ["hold", "parked"].includes(t.phase) ? "archived" : "phase"; // the doctor's archived fix
    case "Stopped":
      return t.phase === "merging" ? "merging" : "phase";
    case "TicketArchived":
      return "phase";
    default:
      return null;
  }
}

// The TicketState a row stands for. `job` is the ticket's job, if it has one.
export function abstract(t: TicketRow, f: FactoryRow, job: JobRow | null): T.TicketState {
  if (t.job_id !== null && job?.id !== t.job_id) throw new Error(`abstract: T${t.id} needs its job J${t.job_id}`);
  const kind = t.job_id === null || job === null ? "none" : job.kind;
  return {
    phase: t.phase,
    job: kind,
    jobFresh: t.job_fresh,
    open: t.rev_open,
    fresh: t.rev_fresh,
    approved: t.approved,
    specOk: t.approved_hash !== null && t.approved_hash === t.spec_hash,
    pr: t.pr,
    ci: t.ci,
    ciRetried: t.ci_retried,
    upToDate: t.up_to_date,
    ownerLane: t.owner_lane,
    ownerOk: t.owner_ok,
    yes: t.rev_yes,
    need: f.seats,
    revAt: t.rev_at,
    approvalNo: t.approval_no,
    pinned: t.pinned,
    slot: t.slot,
    halted: f.halted,
    work: t.work_used,
    envs: t.env_used,
    mergeRec: t.merge_rec,
    maxWork: t.max_work,
    maxEnv: t.max_env,
  };
}

// Halt and Resume belong to the factory, not to a ticket: they act on a ticket that has none of its own state.
export function factoryAbstract(f: FactoryRow): T.TicketState {
  return { ...T.Init(0, 0, f.seats), halted: f.halted };
}

function writeBack(t: TicketRow, s: T.TicketState): TicketRow {
  return {
    ...t,
    phase: s.phase,
    job_id: s.job === "none" ? null : t.job_id,
    job_fresh: s.jobFresh,
    rev_open: s.open,
    rev_fresh: s.fresh,
    approved: s.approved,
    // specOk is approved_hash = spec_hash: it is made false by clearing the hash.
    approved_hash: s.specOk ? t.spec_hash : t.approved_hash === t.spec_hash ? null : t.approved_hash,
    pr: s.pr,
    ci: s.ci,
    ci_retried: s.ciRetried,
    up_to_date: s.upToDate,
    owner_lane: s.ownerLane,
    owner_ok: s.ownerOk,
    rev_yes: s.yes,
    rev_at: s.revAt,
    approval_no: s.approvalNo,
    pinned: s.pinned,
    slot: s.slot,
    work_used: s.work,
    env_used: s.envs,
    merge_rec: s.mergeRec,
  };
}

export function callTicket(action: TicketAction, s: T.TicketState, args: readonly TicketArg[]): T.TicketState | null {
  switch (action) {
    case "BuildPush":
    case "OtherPush":
      return T[action](s, args[0] as T.Head);
    case "CIDone":
      return T.CIDone(s, args[0] as T.CiResult);
    case "ReviewApprove":
    case "ReviewChanges":
    case "ReviewEnvFail":
    case "ReviewLeak":
      return T[action](s, args[0] as T.Seat);
    case "SetSeats":
      return T.SetSeats(s, args[0] as readonly T.Seat[]);
    case "UpdateBranch":
      return T.UpdateBranch(s, args[0] as T.UpdateOutcome);
    default:
      return T[action](s);
  }
}

const jobName = (id: JobId): L.Job => `J${id}`;
const runnerName = (id: RunnerId): L.Runner => `R${id}`;

// A runner the owner paused (PauseSet), or one that reported a token leak or tripped the tripwire (#259), receives no
// further leases until each cause is ended: spec Lease `Lease` requires `~paused[r]`. A pause and its end are the spec's
// `Trip(r)` and `Ack(r)`; while another cause holds, neither changes the spec's state.
export function isRunnerPaused({ runners, faults }: Pick<State, "runners" | "faults">, runner: RunnerId): boolean {
  return (runners[runner]?.paused_since ?? null) !== null || Object.values(faults).some(
    (f) => f.class === "token-leak" && f.acked_seq === null && f.resolved_seq === null && f.detail.runner === runner,
  ) || Object.values(faults).some(
    (f) => f.class === "builds-failing" && f.acked_seq === null && f.resolved_seq === null && f.detail.runner === runner,
  );
}

// A `leak: true` result must be sealed: model failure, null or fixed note, no push and no base, no verdict/findings, and a 40-hex review SHA (§3.7).
// Build `pr_number` and review `sha` are further bound to `job.inputs.pr_number` and `job.head_at_lease` at report time.
export function isSealedLeak(r: BuildResult | ReviewResult): boolean {
  if (!r.leak) return true;
  if (r.failed_step !== "model") return false;
  if (r.note !== null && r.note !== LEAK_NOTE) return false;
  if ("pushed" in r) return r.pushed === null && (r.base ?? null) === null;
  return /^[0-9a-f]{40}$/.test(r.sha) && r.verdict === null && r.findings.length === 0;
}

// The Lease state of one job. `runner` is the runner the action names, if any;
// `runnerBusy` says it holds another job; `runnerPaused` says it has an unacked pausing fault;
// `runnerCan` says it may take this job (mayTake). Every job is Picky; its holder is a Picker.
export function leaseAbstract(
  job: JobRow, f: FactoryRow, runner: RunnerId | null, runnerBusy: boolean, runnerPaused = false, runnerCan = true,
): { k: L.LeaseConst; s: L.LeaseState; j: L.Job } {
  const j = jobName(job.id);
  const ids = [...new Set([job.runner_id, runner].filter((r): r is RunnerId => r !== null))];
  const held = (r: RunnerId) => job.state === "leased" && job.runner_id === r;
  return {
    j,
    k: {
      jobs: [j], runners: ids.map(runnerName), maxGen: job.max_gen, fenced: true,
      picky: [j], picker: ids.filter((r) => r !== runner || runnerCan).map(runnerName),
      maxMain: 1, // what a job starts from is between its runner and GitHub
    },
    s: {
      st: { [j]: job.state },
      gen: { [j]: job.gen },
      tok: { [j]: job.token ?? 0 },
      holder: { [j]: job.runner_id === null ? null : runnerName(job.runner_id) },
      next: f.next_token,
      rjob: Object.fromEntries(ids.map((r) => [runnerName(r), held(r) ? j : r === runner && runnerBusy ? "other" : null])),
      rtok: Object.fromEntries(ids.map((r) => [runnerName(r), held(r) ? (job.token ?? 0) : 0])),
      paused: Object.fromEntries(ids.map((r) => [runnerName(r), r === runner && runnerPaused])),
      net: [],
      stale: false,
      main: 1,
      low: Object.fromEntries(ids.map((r) => [runnerName(r), 0])),
      old: false,
    },
  };
}

export function callLease(
  action: LeaseAction, k: L.LeaseConst, s: L.LeaseState, j: L.Job, runner: RunnerId | null, msg: L.Msg | null,
): L.LeaseState | null {
  switch (action) {
    case "Lease":
      return runner === null ? null : L.Lease(k, s, runnerName(runner), j);
    case "Expire":
      return L.Expire(k, s, j);
    case "Cancel":
      return L.Cancel(k, s, j);
    case "Deliver":
      return msg === null ? null : L.Deliver(k, { ...s, net: [msg] }, msg);
  }
}

// What the door reads of the state (#406, spec Door).
export type DoorView = Pick<State, "factory" | "tickets" | "proposals" | "runners" | "faults">;
const ticketName = (id: TicketId): D.Ticket => `T${id}`;
const proposalName = (id: ProposalId): D.Ticket => `P${id}`; // in the spec a proposal and its fix share one id

// The spec's `healable`, for a ticket at rest: a spent budget parked it, the approval it has is the owner's
// (or the door's) of the text it has, and its pull request was not closed or merged by hand.
// Any other park needs a person. False for good once an edit, a stop or a close came: only an approval ends that.
export const healable = (t: TicketRow): boolean =>
  t.phase === "parked" && (t.park_reason === "budget-work" || t.park_reason === "budget-env") &&
  !t.archived && t.pr !== "closed" && t.approved && t.approved_hash === t.spec_hash;

// The spec's `systemic`: what is wrong is not one ticket. The machine then starts nothing.
export const systemic = (v: Pick<State, "factory" | "faults">): boolean =>
  v.factory.halted || v.factory.main_red ||
  Object.values(v.faults).some((f) => f.class === "builds-failing" && f.resolved_seq === null);

// The server's phases as the spec's. A held ticket is at rest until its owner acts, as a parked one is; one that
// waits for the code owner has not parked: it goes on by itself once approved on GitHub.
function doorPhase(t: TicketRow): D.Phase {
  if (t.phase === "merged") return "merged";
  if (t.archived) return "archived";
  return t.phase === "idle" ? "none" : t.phase === "hold" || t.phase === "parked" ? "parked" : "working";
}

const DOOR = { open: "open", breaker: "breaker", owner: "killed" } as const;
const passed = (a: ProposalRow["answers"][number]): boolean => QUESTIONS.every((q) => a[q]);

// The Door state at `ts`: every proposal, and the tickets they are for. `extra` adds the parked ticket and the
// id of a new proposal. Three things are read off the clock, with no action of their own: the window
// (Ripen), the limit (Expire) and the proposals of the last 24 hours (`used`).
export function doorAbstract(
  v: DoorView, ts: Ts, extra: { readonly parent?: TicketId; readonly proposal?: ProposalId } = {},
): { k: D.DoorConst; s: D.DoorState } {
  const ps = Object.values(v.proposals);
  const parents = [...new Set([...ps.map((x) => x.parent), ...(extra.parent === undefined ? [] : [extra.parent])])].map((id) => v.tickets[id]!);
  const isFix = new Set(ps.map((x) => x.ticket));
  const may = (can: Capability, off = false) => Object.values(v.runners).filter((r) => r.can.includes(can) && !(off && r.enabled)).map((r) => runnerName(r.id));
  const req = may("review");
  const off = [...may("review", true), ...may("check", true)].sort();
  const fn = <V>(t: (t: TicketRow) => V, x: (x: ProposalRow, fix: TicketRow | null) => V, none: V): Record<D.Ticket, V> => Object.fromEntries([
    ...parents.map((p) => [ticketName(p.id), t(p)]),
    ...ps.map((p) => [proposalName(p.id), x(p, p.state === "approved" ? v.tickets[p.ticket!]! : null)]),
    ...(extra.proposal === undefined ? [] : [[proposalName(extra.proposal), none]]),
  ]);
  const passes = (x: ProposalRow) => (x.state === "open" ? x.answers.filter(passed).map((a) => runnerName(a.runner)).sort() : []);
  const retries = (t: TicketRow) => ps.filter((x) => x.parent === t.id && x.state === "retried" && x.parent_approval === t.approval_no).length;
  const working = (t: TicketRow | null) => t !== null && doorPhase(t) === "working";
  const k: D.DoorConst = {
    tickets: Object.keys(fn(() => 0, () => 0, 0)), req, opt: may("check"), passes: D.PASSES, break: D.BREAK, cap: D.CAP, caps: D.CAPS,
  };
  return {
    k,
    s: {
      phase: fn<D.Phase>(
        (t) => (t.archived && ps.some((x) => x.parent === t.id && x.state === "superseded") ? "superseded" : doorPhase(t)),
        (x, fix) => {
          if (fix !== null) return fix.phase === "merged" ? "landed" : doorPhase(fix);
          return x.state === "open" ? "proposed" : x.state === "dropped" ? "dropped" : x.reason === "archived" ? "archived" : "merged";
        }, "none"),
      origin: fn<"none" | "owner" | "doctor">((t) => (isFix.has(t.id) ? "doctor" : "owner"), () => "doctor", "none"),
      parent: fn<D.Ticket | null>(() => null, (x) => ticketName(x.parent), null),
      after: fn<"none" | D.Then>(() => "none", (x) => x.after_merge, "none"),
      healable: fn((t) => working(t) || healable(t), (_, fix) => fix !== null && (working(fix) || healable(fix)), false),
      // A claim is for one park, and ends with it: no other needs a record of its end.
      fixes: fn((t) => (healable(t) ? ps.filter((x) => x.parent === t.id && x.park_seq === t.phase_seq).map((x) => proposalName(x.id)) : []), () => [], []),
      proposer: fn((): D.Party | null => null, (x) => (x.state === "open" ? runnerName(x.proposer) : null), null),
      passes: fn(() => [], passes, []),
      failed: fn(() => false, (x) => x.state === "open" && (x.answers.some((a) => !passed(a)) ||
        (ts >= x.proposed_at + D.LIMIT_MS && passes(x).filter((r) => req.includes(r) && !off.includes(r)).length < D.PASSES)), false),
      ripe: fn(() => false, (x) => x.state === "open" && ts >= x.proposed_at + D.WINDOW_MS, false),
      retries: fn(retries, () => 0, 0),
      by: fn<D.By>((t) => (!working(t) ? "none" : retries(t) > 0 ? "retry" : "owner"),
        (_, fix) => (!working(fix) ? "none" : fix!.approval_no === 0 ? "door" : "owner"), "none"),
      used: ps.filter((x) => x.proposed_at > ts - D.DAY_MS).length,
      systemic: systemic(v),
      door: DOOR[v.factory.door],
      streak: v.factory.door_streak,
      off,
      cap: v.factory.proposals_a_day,
    },
  };
}

export const callDoor = (action: DoorAction, k: D.DoorConst, s: D.DoorState, args: readonly DoorArg[]): D.DoorState | null =>
  (D[action] as (k: D.DoorConst, s: D.DoorState, ...args: readonly DoorArg[]) => D.DoorState | null)(k, s, ...args);

// Why the doctor's proposal is refused, or null: `step`'s own guard, and the reason to give the doctor.
// `park` names the park it read about: one that is over is "not-parked", whatever came after it.
export function fixRefusal(v: DoorView, p: Pick<EventPayloads["FixProposed"], "parent" | "park" | "then">, ts: Ts): D.Refusal | null {
  const { k, s } = doorAbstract(v, ts, { parent: p.parent });
  const why = D.mayFix(k, s, ticketName(p.parent), p.then);
  const shut = why === "door-closed" || why === "breaker" || why === "systemic";
  return !shut && v.tickets[p.parent]!.phase_seq !== p.park ? "not-parked" : why;
}

// Why the owner's setting of the required seats is refused, or null: `step`'s own guard, and the reason to give the owner.
// `already`: that is the setting now. `merging`: a merge call is out, and the setting waits for its answer, as an edit
// and a stop do. `no-key`: a seat outside would become required, and no enabled key may answer for it.
export type SeatsRefusal = "already" | "merging" | "no-key";
export function seatsRefusal(v: Pick<State, "factory" | "tickets" | "runners">, seats: readonly T.Seat[]): SeatsRefusal | null {
  if (seats.join() === v.factory.seats.join()) return "already";
  if (Object.values(v.tickets).some((t) => t.phase === "merging")) return "merging";
  const keyed = (r: T.Seat) => Object.values(v.runners).some((k) => k.enabled && k.can.includes(`review:${r}`));
  if (seats.some((r) => T.OUTSIDE.includes(r) && !v.factory.seats.includes(r) && !keyed(r))) return "no-key";
  return null;
}

// Whether the one thing between a proposal and its next step is a systemic fault or a shut door: the step would
// start work, or act on its parent, if the machine might start anything now. A person is told (#406).
export function stepHeld(v: DoorView, proposal: ProposalId, ts: Ts): boolean {
  const { k, s } = doorAbstract(v, ts);
  const c = proposalName(proposal);
  const due = (x: D.DoorState) => D.ApproveFix(k, x, c) !== null || (s.fixes[ticketName(v.proposals[proposal]!.parent)]!.includes(c) && D.AfterFix(k, x, c) !== null);
  return D.Drop(k, s, c) === null && !due(s) && due({ ...s, door: "open", systemic: false });
}

// ---------------------------------------------------------------- the event

class Rejected extends Error {
  readonly reason: EventRejection;
  constructor(reason: EventRejection) {
    super(reason);
    this.reason = reason;
  }
}

const REST_PHASES = new Set(["idle", "hold", "parked", "owner", "merged"]);
const WORKING = new Set(["build", "ci", "review", "owner", "queued", "merge"]); // the phases SeatsSet acts on
const UNOBSERVED = new Set(["idle", "hold", "parked", "merged"]);
const SWEEP_ACTIVE = new Set(["ci", "queued", "merge", "merging", "owner"]);

// The cause of the job an action starts. EnvRetry starts no job: Lease requeues the same one.
const JOB_CAUSE: Partial<Record<TicketAction, JobCause>> = {
  Approve: "approve", BuildNoChange: "no-change", BuildFail: "build-failed", ReviewChanges: "review-changes",
  CiBlame: "ci-failed", UpdateBranch: "conflict", CiPass: "ci-passed", NeedReview: "ci-passed", MachineRetry: "approve",
};

const PARK_REASON: Partial<Record<TicketAction, TicketParkReason | "closed">> = {
  BuildNoChange: "budget-work", BuildFail: "budget-work", ReviewChanges: "budget-work", CiBlame: "budget-work",
  UpdateBranch: "budget-work",
  BuildEnvFail: "budget-env", ReviewEnvFail: "budget-env", CiEnv: "budget-env", UpdateError: "budget-env",
  MergeError: "budget-env",
  BuildWorkflow: "workflow-change",
  BuildLeak: "token-leak",
  ReviewLeak: "token-leak",
  PrClosed: "closed", MergeRefused: "closed",
};

// Concrete facts an action needs from its event.
interface Extra {
  readonly reading?: ReadingAction;
  readonly pushed?: Sha;
  readonly pr_number?: number;
  readonly diff_fp?: Hash | null;
  readonly head_sha?: Sha;
  readonly main_sha?: Sha;
  readonly merge_sha?: Sha;
  readonly runs?: readonly number[];
  readonly review?: { readonly job: JobId; readonly findings: readonly Finding[] };
  readonly edit?: { readonly title: string; readonly body: string; readonly lane: Lane; readonly hard: boolean; readonly after: readonly TicketId[]; readonly expects: readonly Expect[] };
}

class Ctx {
  factory: FactoryRow;
  tickets: Record<TicketId, TicketRow>;
  jobs: Record<JobId, JobRow>;
  runners: Record<RunnerId, RunnerRow>;
  faults: Record<FaultId, FaultRow>;
  proposals: Record<ProposalId, ProposalRow>;
  next: { -readonly [K in keyof State["next"]]: State["next"][K] };
  readonly effects: NewEffect[] = [];
  readonly actions: string[] = [];
  readonly trace: Applied[] = [];
  readonly posts = new Map<TicketId, JobId>(); // review findings to post with the status

  readonly s: State;
  readonly e: StepEvent;

  constructor(s: State, e: StepEvent) {
    this.s = s;
    this.e = e;
    this.factory = s.factory;
    this.tickets = { ...s.tickets };
    this.jobs = { ...s.jobs };
    this.runners = { ...s.runners };
    this.faults = { ...s.faults };
    this.proposals = { ...s.proposals };
    this.next = { ...s.next };
  }

  get cfg(): Config {
    return this.s.config;
  }

  ticket(id: TicketId): TicketRow {
    const t = this.tickets[id];
    if (t === undefined) throw new Rejected("invalid");
    return t;
  }

  job(id: JobId): JobRow {
    const j = this.jobs[id];
    if (j === undefined) throw new Rejected("invalid");
    return j;
  }

  jobOf(t: TicketRow | null): JobRow | null {
    return t === null || t.job_id === null ? null : (this.jobs[t.job_id] ?? null);
  }

  snap(t: TicketRow | null, job: JobRow | null = this.jobOf(t)): Snapshot {
    return { factory: this.factory, ticket: t, job };
  }

  emit<K extends EffectKind>(kind: K, ticket: TicketId | null, payload: EffectPayloads[K]): EffectId {
    const id = this.next.effect++;
    this.effects.push({ id, ticket_id: ticket, kind, payload } as NewEffect);
    return id;
  }

  // A fault raised with the event that caused it, so that no restart can lose it. One still open for the subject
  // is ended first: its cause was an earlier one.
  raise(cls: FaultClass, subject: string, detail: { [key: string]: Json }): void {
    for (const f of Object.values(this.faults)) {
      if (f.class !== cls || f.subject !== subject || f.resolved_seq !== null) continue;
      this.faults[f.id] = { ...f, resolved_seq: this.e.seq };
      this.emit("Notify", null, { fault: f.id });
    }
    const id = this.next.fault++;
    this.faults[id] = {
      id, class: cls, subject, detail, raised_seq: this.e.seq, acked_seq: null, resolved_seq: null, notified_at: null, notify_count: 0, issue_number: null,
    };
    this.emit("Notify", null, { fault: id });
  }

  halt(halted: boolean, reason: HaltReason): void {
    if (halted === this.factory.halted) return;
    this.factory = halted
      ? { ...this.factory, halted, halt_reason: reason, halt_seq: this.e.seq }
      : { ...this.factory, halted, halt_reason: null, halt_seq: null };
  }

  // ---------------------------------------------------------- applying actions

  // A Ticket action on one ticket. False when its guard does not hold.
  ticketAction(id: TicketId, action: TicketAction, args: readonly TicketArg[] = [], x: Extra = {}): boolean {
    const t0 = this.ticket(id);
    const job0 = this.jobOf(t0);
    const before = this.snap(t0, job0);
    const s1 = callTicket(action, abstract(t0, this.factory, job0), args);
    if (s1 === null) return false;
    this.halt(s1.halted, "baseline");
    if (s1.need.join() !== this.factory.seats.join()) this.factory = { ...this.factory, seats: s1.need }; // SetSeats: the factory's one setting
    let t = writeBack(t0, s1);
    t = this.concrete(action, t0, t, s1, args, x);
    t = this.normalize(action, t0, t);
    this.trace.push({ spec: "Ticket", action, args, ticket: id, before, after: this.snap(t) });
    this.actions.push(action);
    if (action !== "MachineRetry") this.doorMove(t0, t); // the retry is part of the door's own AfterFix
    this.tickets[id] = t;
    // A job the ticket no longer has, and that is still live, is cancelled in the same event.
    for (const j of this.liveJobs(id)) if (j.seat === null ? j.id !== t.job_id : !t.rev_open.includes(j.seat)) this.leaseAction(j.id, "Cancel");
    return true;
  }

  factoryAction(action: "Halt" | "Resume", reason: HaltReason): boolean {
    const before = this.snap(null);
    const s1 = callTicket(action, factoryAbstract(this.factory), []);
    if (s1 === null) return false;
    this.halt(s1.halted, reason);
    this.trace.push({ spec: "Ticket", action, args: [], ticket: null, before, after: this.snap(null) });
    this.actions.push(action);
    return true;
  }

  // A Door action, on the rows as they are. Writes back the door and its count, and returns the state after it, from
  // which the caller changes the rows of the proposal and the tickets. Null when its guard does not hold.
  doorAction(action: DoorAction, ticket: TicketId | null, args: readonly DoorArg[], extra: Parameters<typeof doorAbstract>[2] = {}): D.DoorState | null {
    const { k, s } = doorAbstract(this, this.e.ts, extra);
    const s1 = callDoor(action, k, s, args);
    if (s1 === null) return null;
    const door = s1.door === "killed" ? "owner" : s1.door;
    const tripped = door === "breaker" && this.factory.door !== "breaker";
    if (door !== this.factory.door || s1.streak !== this.factory.door_streak) this.factory = { ...this.factory, door, door_streak: s1.streak };
    this.trace.push({ spec: "Door", action, args, ticket });
    this.actions.push(`Door.${action}`);
    if (tripped) this.raise("doctor", "door", { reason: "breaker", ticket, parent: this.proposalOf(ticket!)!.parent });
    return s1;
  }

  // The proposal a fix was made from.
  proposalOf(ticket: TicketId): ProposalRow | undefined {
    return Object.values(this.proposals).find((x) => x.ticket === ticket);
  }

  // The name of a ticket the door still watches: a fix until its step is done, or a ticket that had a proposal.
  doorName(t: TicketRow): D.Ticket | null {
    const own = this.proposalOf(t.id);
    if (own !== undefined) return own.state === "approved" ? proposalName(own.id) : null;
    return !t.archived && Object.values(this.proposals).some((x) => x.parent === t.id) ? ticketName(t.id) : null;
  }

  // What a Ticket action was to the door, in the same event: so the park that trips the breaker shuts the door.
  private doorMove(t0: TicketRow, t: TicketRow): void {
    const name = this.doorName(t0);
    if (name === null) return;
    const [was, is] = [doorPhase(t0), doorPhase(t)];
    const move: readonly [DoorAction, ...DoorArg[]] | null =
      was === "parked" ? (is === "working" ? ["OwnerApprove"] : healable(t0) && !healable(t) ? ["OwnerEdit"] : null)
        : was !== "working" || is === "working" ? null
          : is === "merged" ? ["Merge"] : t.phase === "hold" ? ["OwnerHold"] : ["Park", healable(t)];
    if (move === null) return;
    const [action, ...args] = move;
    if (this.doorAction(action, t.id, [name, ...args]) === null) throw new Error(`door: ${action} on ${name} (T${t.id}) is not enabled`);
  }

  leaseAction(id: JobId, action: LeaseAction, runner: RunnerId | null = null, msg: L.Msg | null = null): boolean {
    const j0 = this.job(id);
    const busy = runner !== null && Object.values(this.jobs).some((j) => j.state === "leased" && j.runner_id === runner && j.id !== id);
    const paused = runner !== null && isRunnerPaused(this, runner);
    const can = runner === null || mayTake(this.runners[runner]!, j0, this.ticket(j0.ticket_id));
    const { k, s, j: name } = leaseAbstract(j0, this.factory, runner, busy, paused, can);
    const s1 = callLease(action, k, s, name, runner, msg);
    if (s1 === null) return false;
    const before = { factory: this.factory, ticket: null, job: j0 };
    const st = s1.st[name]!;
    const tok = s1.tok[name]!;
    const holder = s1.holder[name]!;
    let j: JobRow = {
      ...j0,
      state: st,
      gen: s1.gen[name]!,
      token: tok === 0 ? null : tok,
      runner_id: holder === null ? null : Number(holder.slice(1)),
    };
    this.factory = { ...this.factory, next_token: s1.next };
    const ts = this.e.ts;
    if (action === "Lease") {
      j = { ...j, leased_at: ts, expires_at: ts + this.cfg.timers.lease_ttl_s * 1000, head_at_lease: this.ticket(j.ticket_id).head_sha };
    } else if (j.token === null) {
      j = { ...j, leased_at: null, expires_at: null, head_at_lease: action === "Deliver" ? j0.head_at_lease : null };
    }
    if (st === "parked" && j0.state !== "parked") j = { ...j, park_reason: action === "Cancel" ? "cancelled" : "budget-env" };
    if ((st === "parked" || st === "succeeded") && j0.settled_seq === null) j = { ...j, settled_seq: this.e.seq };
    this.jobs[id] = j;
    this.trace.push({ spec: "Lease", action, runner, runnerBusy: busy, runnerPaused: paused, runnerCan: can, out: msg?.out ?? null, tok: msg?.tok ?? null, job: id, before, after: { factory: this.factory, ticket: null, job: j } });
    this.actions.push(action);
    return true;
  }

  // ---------------------------------------------------------- concrete fields

  private concrete(action: TicketAction, t0: TicketRow, t: TicketRow, s1: T.TicketState, args: readonly TicketArg[], x: Extra): TicketRow {
    const { ts } = this.e;
    const redMain = (mainSha: Sha | null = this.factory.main_sha, upToDate = true) =>
      this.factory.baseline === "red" && (this.factory.baseline_sha === mainSha || !upToDate);
    const newHead = (sha: Sha, fp: Hash | null): Partial<TicketRow> => ({
      head_sha: sha, diff_fp: fp, ci_since: ts, ci_seen: null, ci_red: redMain(x.main_sha, s1.upToDate),
    });
    const rerun = (r: TicketRow): TicketRow => {
      this.emit("RerunCi", r.id, { ticket: r.id, sha: r.head_sha!, runs: [...(r.ci_seen ?? [])] });
      return { ...r, ci_since: ts, ci_red: redMain() };
    };
    switch (action) {
      case "Approve":
      case "MachineRetry": {
        if (action === "Approve") t = { ...t, approved_by: this.e.actor, approved_seq: this.e.seq };
        if (t0.pr === "closed") {
          t = {
            ...t, pr_number: null, head_sha: null, diff_fp: null, owner_reviews: null, observed_at: null,
            observed_seq: null, observe_due: null, ci_since: null, ci_seen: null, merge_sha: null, built_by: null,
          };
        }
        if (t0.pr === "closed" || t0.branch === null) t = { ...t, pr_gen: t.pr_gen + 1, branch: `factory/T${t.id}-${t.pr_gen + 1}` };
        break;
      }
      case "Edit": {
        const { title, body, lane, hard, after, expects } = x.edit!;
        t = { ...t, title, body, lane, hard, after, expects, spec_hash: specHash(title, body, lane, hard, after, expects), version: t.version + 1, ci_red: false };
        break;
      }
      // The record outlives a revoke and a new head: the reviews it names count again only for its diff (#180).
      case "OwnerApprove":
        if (x.reading?.action === "OwnerApprove") t = { ...t, owner_reviews: { seen: t.owner_reviews?.seen ?? null, accepted: x.reading.approval } };
        break;
      case "BuildPush":
        t = { ...t, pr_number: x.pr_number!, ...newHead(x.pushed!, x.diff_fp ?? null) };
        break;
      case "CIDone":
        if (x.runs !== undefined) t = { ...t, ci_seen: [...x.runs] };
        break;
      case "CiRetry":
      case "CiAgain":
        t = rerun(t);
        break;
      case "CiEnv":
        if (s1.ci === "pending") t = rerun(t);
        break;
      case "Baseline":
        t = { ...t, ci_since: null, ci_red: false };
        break;
      case "CiPass":
      case "CiBlame":
      case "PrClosed":
      case "Stop":
        t = { ...t, ci_red: false };
        break;
      case "SlotGrant":
        t = { ...t, observe_due: ts }; // read the PR now: the merge decision waits for a reading after the grant
        break;
      case "UpdateBranch":
        if (args[0] !== "conflict") {
          t = { ...t, ...newHead(x.head_sha!, x.diff_fp ?? null) };
        } else {
          t = { ...t, ci_red: false };
        }
        break;
      case "RequestMerge":
        t = { ...t, merged_over: this.factory.main_sha, effect_id: this.emit("MergePr", t.id, { ticket: t.id, pr: t.pr_number!, sha: t.head_sha!, method: this.cfg.repo.merge_method }) };
        break;
      case "MergeOk":
        t = { ...t, merge_sha: x.merge_sha! };
        break;
      // The factory's own merge of main keeps who built the head, also when it changed the diff. A reading names the
      // runner of the ticket's last lease when it sees a push that may be its own; else a head that may be the
      // factory's own merge of main (`own_update`, T398) keeps the builder; any other push is nobody's.
      case "OtherPush":
        if (x.reading?.action === "OtherPush") {
          const e = this.e;
          const merged = e.kind === "BranchAnswered" && e.payload.outcome === "updated" && e.payload.sha === x.reading.head_sha;
          const runner = e.kind === "PrObserved" ? e.payload.reviewer : e.kind === "JobReported" ? e.payload.observation?.reviewer : undefined;
          const own = (e.kind === "BranchAnswered" || e.kind === "PrObserved") && e.payload.own_update === true;
          const built_by = merged ? t.built_by : runner ?? (own ? t.built_by : null);
          t = { ...t, ...newHead(x.reading.head_sha, x.reading.diff_fp), built_by };
        }
        break;
      case "OtherClose":
        if (x.reading?.action === "OtherClose" && x.reading.merge_sha !== null) t = { ...t, merge_sha: x.reading.merge_sha };
        break;
      default:
        break;
    }
    if (s1.job === "review") {
      // A job for each seat that had none; the ticket's own is the oldest of those in flight.
      for (const seat of s1.open) if (!t0.rev_open.includes(seat)) this.newJob(t, "review", "ci-passed", x, seat);
      return { ...t, job_id: this.liveJobs(t.id).find((j) => j.kind === "review" && s1.open.includes(j.seat!))!.id };
    }
    const cause = JOB_CAUSE[action];
    if (s1.job !== "none" && cause !== undefined) t = this.newJob(t, s1.job, cause, x);
    return t;
  }

  // The ticket's jobs queued or leased, oldest first.
  liveJobs(id: TicketId): JobRow[] {
    return Object.values(this.jobs).filter((j) => j.ticket_id === id && (j.state === "queued" || j.state === "leased")).sort((a, b) => a.id - b.id);
  }

  newJob(t: TicketRow, kind: JobKind, cause: JobCause, x: Extra, seat: T.Seat | null = null): TicketRow {
    const id = this.next.job++;
    const c = this.cfg;
    const context: JobContext =
      cause === "review-changes"
        ? { cause, review_job: x.review!.job, findings: [...x.review!.findings] }
        : cause === "ci-failed"
          ? { cause, sha: t.head_sha!, runs: [...(t.ci_seen ?? [])] }
          : cause === "conflict"
            ? { cause, main_sha: x.main_sha! }
            : { cause };
    this.jobs[id] = {
      id, ticket_id: t.id, kind, seat, approval_no: t.approval_no, cause,
      inputs: {
        ticket: { id: t.id, title: t.title, body: t.body, spec_hash: t.spec_hash, hard: t.hard },
        repo: c.repo.name,
        branch: t.branch!,
        pr_number: t.pr_number,
        prompt: { ...this.s.prompts[kind] },
        model: c.models[kind],
        limits: { wall_s: c.limits[kind].wall_s, max_turns: c.agent.max_turns, max_files: c.limits.diff.max_files, max_bytes: c.limits.diff.max_bytes },
        context,
        config_hash: this.factory.config_hash,
      },
      state: "queued", park_reason: null, gen: 0,
      max_gen: 1 + t.max_env - t.env_used, // the retries the ticket can still afford, plus the first run
      token: null, runner_id: null, leased_at: null, expires_at: null, head_at_lease: null,
      result: null, outcome: null, usage: null, created_seq: this.e.seq, settled_seq: null,
      listed_head: kind === "review" ? t.head_sha : null, outside: [],
    };
    return { ...t, job_id: id };
  }

  // The fields that follow from the phase the reducer chose.
  private normalize(action: TicketAction, t0: TicketRow, t: TicketRow): TicketRow {
    const { seq, ts } = this.e;
    const entered = t.phase !== t0.phase;
    let park: TicketParkReason | null = null;
    if (t.phase === "parked") {
      const r = PARK_REASON[action];
      if (!entered) park = t0.park_reason;
      else if (r === "closed") park = t.merge_sha !== null ? "merged-outside" : "pr-closed";
      else if (r !== undefined) park = r;
      else throw new Error(`step: ${action} parked T${t.id} with no reason`);
    }
    const observed = t.pr === "open" && !UNOBSERVED.has(t.phase);
    return {
      ...t,
      phase_seq: entered ? seq : t.phase_seq,
      slot_seq: !t.slot ? null : t0.slot ? t0.slot_seq : seq,
      queued_seq: t.phase !== "queued" ? null : entered ? seq : t.queued_seq,
      park_reason: park,
      observe_due: !observed ? null : (t.observe_due ?? ts + this.sweep(t) * 1000),
    };
  }

  sweep(t: TicketRow): number {
    return sweepSeconds(this.cfg, t);
  }

  // ---------------------------------------------------------- readings

  reading(id: TicketId, o: Observation, rules: readonly Rule[] = RULES): void {
    for (const rule of rules) {
      const r = rule(this.ticket(id), o, this.cfg.repo.main);
      if (r === null) continue;
      switch (r.action) {
        case "OtherPush":
          this.ticketAction(id, "OtherPush", [r.head], { reading: r, main_sha: o.main_sha });
          break;
        case "CIDone":
          this.ticketAction(id, "CIDone", [r.result], { runs: r.runs });
          break;
        default:
          this.ticketAction(id, r.action, [], { reading: r });
      }
    }
  }

  read(id: TicketId, o: Observation): void {
    const t = this.ticket(id);
    const { ts } = this.e;
    const observed = t.pr === "open" && !UNOBSERVED.has(t.phase);
    const diff_fp = t.diff_fp === null && o.head_sha === t.head_sha ? o.diff_fp : t.diff_fp;
    const seen = o.head_sha === t.head_sha && t.pr === "open" ? ownerSeen(t, o) : (t.owner_reviews?.seen ?? null);
    const owner_reviews = seen === (t.owner_reviews?.seen ?? null) ? t.owner_reviews : { accepted: t.owner_reviews?.accepted ?? null, seen };
    this.tickets[id] = { ...t, diff_fp, owner_reviews, observed_at: ts, observed_seq: this.e.seq, observe_due: observed ? ts + this.sweep(t) * 1000 : null };
    if (o.main_sha !== this.factory.main_sha) {
      const moved = this.factory.main_sha !== null;
      this.factory = { ...this.factory, main_sha: o.main_sha, main_seen_at: ts };
      if (moved) this.staleCiReadings(id);
    }
  }

  // When main moves, open tickets in ci still carry an up_to_date flag from
  // before the move. Clear observed_seq and schedule an immediate read so
  // CiAgain waits for a fresh observation instead of rerunning stale CI.
  staleCiReadings(skip?: TicketId): void {
    const { ts } = this.e;
    for (const t of Object.values(this.tickets)) {
      if (t.id === skip || t.pr !== "open" || t.phase !== "ci") continue;
      this.tickets[t.id] = { ...t, observed_seq: null, observe_due: ts };
    }
  }
}

// How often a ticket's PR is read when nothing calls for it sooner (design §3.8).
export function sweepSeconds(config: Config, t: TicketRow): number {
  return SWEEP_ACTIVE.has(t.phase) ? config.timers.sweep_active_s : config.timers.sweep_job_s;
}

// ---------------------------------------------------------------- settle and grant

type Choice =
  | "CiPass" | "CiRetry" | "CiFailTwice" | "CiEnv" | "CiAgain" | "Unqueue" | "NeedReview" | "ReviewMoved" | "ToOwner" | "FromOwner"
  | "RequestMerge" | "PrClosed" | "Update";

// The factory actions settle takes. CiBlame and Baseline share a guard and are
// one choice, settled by main's state; so are UpdateBranch and UpdateError,
// settled by GitHub's answer. SlotGrant is grant's.
const CHOICES: readonly [Choice, (s: T.TicketState) => T.TicketState | null][] = [
  ["CiPass", T.CiPass], ["CiRetry", T.CiRetry], ["CiFailTwice", T.CiBlame], ["CiEnv", T.CiEnv],
  ["CiAgain", T.CiAgain], ["Unqueue", T.Unqueue], ["NeedReview", T.NeedReview], ["ReviewMoved", T.ReviewMoved], ["ToOwner", T.ToOwner],
  ["FromOwner", T.FromOwner], ["RequestMerge", T.RequestMerge], ["PrClosed", T.PrClosed],
  ["Update", (s) => T.UpdateBranch(s, "clean-kept")],
];

export const SETTLE_LIMIT = 16;

export function enabledFactoryActions(s: T.TicketState): Choice[] {
  return CHOICES.filter(([, guard]) => guard(s) !== null).map(([c]) => c);
}

// The holder reads the PR once more before it decides. A reading in the event
// that granted the slot came before the grant, so it does not count.
function readSinceGrant(t: TicketRow): boolean {
  return t.slot_seq !== null && t.observed_seq !== null && t.observed_seq > t.slot_seq;
}

function baselineKnown(f: FactoryRow): boolean {
  return f.baseline_sha === f.main_sha && (f.baseline === "green" || f.baseline === "red");
}

function settle(c: Ctx, id: TicketId): void {
  for (let applied = 0; ; applied++) {
    const t = c.ticket(id);
    if (t.effect_id !== null) return; // waiting on a branch update or a merge call
    const on = enabledFactoryActions(abstract(t, c.factory, c.jobOf(t)));
    let choice: Choice | undefined;
    if (on.length === 2 && on.includes("CiRetry") && on.includes("Update")) {
      // A first CI failure on a behind head updates from fixed main if CI was
      // in flight during a red-main baseline; otherwise it gets one free CiRetry.
      choice = t.ci_red ? "Update" : "CiRetry";
    } else if (on.length > 1) {
      throw new Error(`settle: T${id} has ${on.join(" and ")} enabled at once`);
    } else {
      choice = on[0];
    }
    if (choice === undefined) {
      if (c.factory.baseline === "red" && c.ticketAction(id, "Baseline")) continue;
      return;
    }
    if (applied === SETTLE_LIMIT) throw new Error(`settle: T${id} took more than ${SETTLE_LIMIT} actions`);
    const f = c.factory;
    switch (choice) {
      case "CiAgain":
        if (t.observed_seq === null) return;
        c.ticketAction(id, choice);
        break;
      case "Update":
        if (t.phase === "merge" && !readSinceGrant(t)) return;
        if (f.main_sha === null) throw new Error(`settle: T${id} needs UpdateBranch with no main_sha`);
        c.tickets[id] = {
          ...t,
          effect_id: c.emit("UpdateBranch", id, { ticket: id, branch: t.branch!, head_sha: t.head_sha!, main_sha: f.main_sha }),
        };
        return;
      case "RequestMerge":
        if (!readSinceGrant(t)) return;
        c.ticketAction(id, "RequestMerge");
        break;
      case "CiFailTwice":
        if (f.main_sha === null) return;
        if (!baselineKnown(f)) {
          if (f.baseline_sha !== f.main_sha || f.baseline !== "probing") {
            c.factory = { ...f, baseline: "probing", baseline_sha: f.main_sha };
            c.emit("ProbeMain", null, { main_sha: f.main_sha });
          }
          return;
        }
        if (f.baseline === "green") {
          c.ticketAction(id, "CiBlame");
        } else {
          c.ticketAction(id, "Baseline");
          taintPendingCi(c);
        }
        break;
      default:
        c.ticketAction(id, choice);
    }
  }
}

// Mark open tickets whose CI is still in flight when main is observed red so
// that if their stale run fails after main is fixed and resumed, they update
// from fixed main instead of taking CiRetry on the stale head (#87).
function taintPendingCi(c: Ctx): void {
  for (const t of Object.values(c.tickets)) {
    if (t.phase === "ci" && t.pr === "open" && t.ci === "pending" && !t.ci_red) {
      c.tickets[t.id] = { ...t, ci_red: true };
    }
  }
}

function settleAll(c: Ctx): void {
  for (const t of Object.values(c.tickets).sort((a, b) => a.id - b.id)) if (!REST_PHASES.has(t.phase)) settle(c, t.id);
}

function grant(c: Ctx): void {
  for (;;) {
    if (c.factory.halted) return;
    const all = Object.values(c.tickets);
    const holder = all.find((t) => t.slot) ?? null;
    const queue = all
      .filter((t) => t.phase === "queued")
      .sort((a, b) => a.queued_seq! - b.queued_seq! || a.id - b.id)
      .map((t) => String(t.id));
    const next = Q.nextHolder(queue, holder === null ? null : String(holder.id));
    if (next === null) return;
    if (!c.ticketAction(Number(next), "SlotGrant")) throw new Error(`grant: T${next} is first in line and SlotGrant is not enabled`);
    settle(c, Number(next));
  }
}

// ---------------------------------------------------------------- events

function need(ok: boolean, reason: EventRejection = "not-enabled"): asserts ok {
  if (!ok) throw new Rejected(reason);
}

function openTicket(c: Ctx, pr: number): TicketRow {
  const t = Object.values(c.tickets).find((x) => x.pr === "open" && x.pr_number === pr);
  if (t === undefined) throw new Rejected("invalid");
  return t;
}

function staleRead(o: Observation, before: Sha | null, after: Sha, main: string): boolean {
  return o.head_sha === before && o.head_sha !== after && !prClosed(o, main);
}

// How long after a BuildPush a PR observation still on the pre-push head is treated as
// GitHub read-after-write lag; after this window, a real rollback to the old head counts as OtherPush.
export const PUSH_LAG_MS = 120_000;

// A reading of the pre-push head while GitHub is still catching up to the factory's own
// push is stale (#190): ignore it instead of reading it back as OtherPush + stale CIDone.
function isLaggingPushRead(c: Ctx, t: TicketRow, o: Observation): boolean {
  if (t.pr !== "open" || t.observed_at !== null || t.head_sha === null || t.ci_since === null) return false;
  if (c.e.ts - t.ci_since >= PUSH_LAG_MS) return false;
  const after = t.head_sha;
  return Object.values(c.jobs).some(
    (j) =>
      j.ticket_id === t.id &&
      j.kind === "build" &&
      j.outcome === "pushed" &&
      j.result !== null &&
      "pushed" in j.result &&
      j.result.pushed === after &&
      staleRead(o, j.head_at_lease, after, c.cfg.repo.main),
  );
}

const SHA = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;
// A runner's capabilities: at least one, each once, and `propose` or `check` alone.
const validCan = (can: unknown): can is string[] =>
  Array.isArray(can) && can.length > 0 && can.every((x) => typeof x === "string" && CAPABILITY.test(x)) && new Set(can).size === can.length && !mixedCan(can);

// A set of seats as an event names it: one of NEEDS, in its order, or undefined.
const seatSet = (v: unknown): readonly T.Seat[] | undefined => T.NEEDS.find((n) => JSON.stringify(n) === JSON.stringify(v));

// A finding names a file the diff touches, and a line it adds unless it is about the whole file.
const inDiff = (diff: readonly ChangedFile[] | null) => (f: Finding): boolean =>
  diff !== null && diff.some((d) => d.path === f.path && (f.line === null || d.lines.includes(f.line)));

// What a report means: the Lease outcome, the Ticket action and the job's outcome (design §3.4, §3.7).
function outcomeOf(job: JobRow, t: TicketRow, r: BuildResult | ReviewResult, diff: readonly ChangedFile[] | null) {
  if (job.kind === "build") {
    const b = r as BuildResult;
    if (b.leak) return { out: "leak", action: "BuildLeak", outcome: "token-leak" } as const;
    // A malformed SHA is output the runner should have rejected: the session failed.
    const failed = b.pushed !== null && !SHA.test(b.pushed) ? "model" : b.failed_step;
    if (failed === null && b.pushed !== null)
      return { out: "ok", action: t.job_fresh ? "BuildPush" : "BuildNoChange", outcome: "pushed" } as const;
    if (failed === null) return { out: "ok", action: "BuildNoChange", outcome: "no-change" } as const;
    if (failed === "model") return { out: "ok", action: "BuildFail", outcome: "model-failed" } as const;
    if (failed === "workflow") return { out: "ok", action: "BuildWorkflow", outcome: "workflow-refused" } as const;
    return { out: "fail", action: "BuildEnvFail", outcome: null } as const;
  }
  const v = r as ReviewResult;
  if (v.leak) return { out: "leak", action: "ReviewLeak", outcome: "token-leak" } as const;
  // The verdict must be about the head the lease started on, a request for changes must say what,
  // and every finding must point into the diff the server read for that head.
  const valid = v.sha === job.head_at_lease && (v.verdict !== "changes" || v.findings.length > 0) && v.findings.every(inDiff(diff));
  if (valid && v.failed_step === null && v.verdict === "approve") return { out: "ok", action: "ReviewApprove", outcome: "approve" } as const;
  if (valid && v.failed_step === null && v.verdict === "changes") return { out: "ok", action: "ReviewChanges", outcome: "changes" } as const;
  return { out: "fail", action: "ReviewEnvFail", outcome: null } as const; // a review that gave no verdict is the environment's
}

// What follows a review's verdict, reported by a runner or by a seat outside: the seat's Ticket action, with the
// findings as the context of the rework it may start, and posted with the status.
function verdictFollows(c: Ctx, t: TicketId, j: JobRow, verdict: Verdict, findings: readonly Finding[]): void {
  const action = verdict === "approve" ? "ReviewApprove" : "ReviewChanges";
  need(c.ticketAction(t, action, [j.seat!], action === "ReviewChanges" ? { review: { job: j.id, findings } } : {}));
  if (findings.length > 0) c.posts.set(t, j.id);
}

// A ticket as it is first written.
function newTicket(id: TicketId, title: string, body: string, lane: Lane, hard: boolean, seq: Seq, after: readonly TicketId[] = [], expects: readonly Expect[] = []): TicketRow {
  return {
    id, title, body, lane, hard, after, expects, spec_hash: specHash(title, body, lane, hard, after, expects), version: 1, created_seq: seq, archived: false,
    phase: "idle", phase_seq: seq, park_reason: null, job_id: null, job_fresh: false, slot: false, slot_seq: null,
    queued_seq: null, effect_id: null,
    approved: false, approved_hash: null, approval_no: 0, approved_by: null, approved_seq: null,
    max_work: 0, max_env: 0, work_used: 0, env_used: 0,
    pr: "none", pr_number: null, pr_gen: 0, branch: null, head_sha: null, up_to_date: true, diff_fp: null,
    owner_lane: false, owner_ok: false, owner_reviews: null, observed_at: null, observed_seq: null, observe_due: null,
    ci: "none", ci_retried: false, ci_red: false, ci_since: null, ci_seen: null, rev_open: [], rev_fresh: [], rev_yes: [], rev_at: 0,
    pinned: false, merge_sha: null, merged_over: null, merge_rec: null, built_by: null,
  };
}

// The one step the door owes a proposal now: drop it, make it a ticket that is already building, or, once that
// ticket has merged, act on the ticket it was for. Refused while it owes none.
function fixStep(c: Ctx, x: ProposalRow): void {
  const [name, parent] = [proposalName(x.id), c.ticket(x.parent)];
  const end = (state: ProposalRow["state"], reason: ProposalReason | null = null) => void (c.proposals[x.id] = { ...x, state, reason });
  const { s } = doorAbstract(c, c.e.ts);
  if (c.doorAction("Drop", parent.id, [name]) !== null) {
    end("dropped", x.answers.some((a) => !passed(a)) ? "veto" : s.failed[name] ? "timeout" : s.door !== "open" ? "door-closed" : "park-over");
    return;
  }
  const id = c.next.ticket;
  if (c.doorAction("ApproveFix", id, [name]) !== null) {
    const { max_work, max_env } = c.cfg.budgets;
    const born = T.Born(max_work, max_env, c.factory.halted);
    need(born !== null);
    c.next.ticket++;
    const t = newTicket(id, x.title, x.body, DEFAULT_LANE, false, c.e.seq);
    c.tickets[id] = c.newJob(
      writeBack({ ...t, max_work, max_env, approved_by: "door", approved_seq: c.e.seq, pr_gen: 1, branch: `factory/T${id}-1` }, born), "build", "approve", {},
    );
    c.proposals[x.id] = { ...x, state: "approved", ticket: id };
    return;
  }
  const after = c.doorAction("AfterFix", parent.id, [name]);
  need(after !== null);
  const now = after.phase[ticketName(parent.id)]!;
  switch (now === s.phase[ticketName(parent.id)] ? "none" : now) { // unchanged: its owner acted, and may have it building again
    case "working":
      end("retried");
      need(c.ticketAction(parent.id, "MachineRetry"));
      return;
    case "superseded":
      end("superseded");
      c.tickets[parent.id] = { ...parent, archived: true };
      c.raise("doctor", `T${parent.id}`, { reason: "superseded", ticket: parent.id, fix: x.ticket });
      return;
    default:
      end("lapsed", "park-over");
  }
}

function checkAfter(tickets: State["tickets"], id: TicketId, after: readonly TicketId[]): readonly TicketId[] {
  need(Array.isArray(after), "invalid");
  need(after.length <= MAX_AFTER);
  const named = [...after];
  need(nameable(id, named) && named.every((d) => tickets[d] !== undefined));
  return named;
}

function apply(c: Ctx): void {
  const e = c.e;
  const settled: TicketId[] = [];
  switch (e.kind) {
    // ------------------------------------------------ the owner
    case "TicketCreated": {
      const id = c.next.ticket++;
      const { title, body, lane = DEFAULT_LANE, hard = false, after = [], expects = [] } = e.payload;
      need(typeof lane === "string" && LANE.test(lane) && typeof hard === "boolean" && expectsOk(expects), "invalid");
      const named = checkAfter(c.tickets, id, after);
      need(openLanes(Object.values(c.runners)).has(lane));
      c.tickets[id] = newTicket(id, title, body, lane, hard, e.seq, named, expects);
      return;
    }
    case "TicketEdited": {
      const t = c.ticket(e.payload.ticket);
      const { version, title, body, lane = t.lane, hard = t.hard, expects = t.expects } = e.payload;
      need(typeof lane === "string" && LANE.test(lane) && typeof hard === "boolean" && expectsOk(expects), "invalid");
      const after = e.payload.after === undefined ? t.after : checkAfter(c.tickets, t.id, e.payload.after);
      need(version === t.version && specHash(title, body, lane, hard, after, expects) !== t.spec_hash);
      need(openLanes(Object.values(c.runners)).has(lane));
      need(c.ticketAction(t.id, "Edit", [], { edit: { title, body, lane, hard, after, expects } }));
      break;
    }
    case "Approved": {
      const t = c.ticket(e.payload.ticket);
      need(e.payload.spec_hash === t.spec_hash);
      // Spec Door: `archived` is final for a fix. Approved again, it could run beside its parent's next one.
      need(!(t.archived && c.proposalOf(t.id) !== undefined));
      c.tickets[t.id] = { ...t, max_work: c.cfg.budgets.max_work, max_env: c.cfg.budgets.max_env };
      need(c.ticketAction(t.id, "Approve"));
      settled.push(t.id);
      break;
    }
    case "Stopped":
      need(c.ticketAction(c.ticket(e.payload.ticket).id, "Stop"));
      break;
    case "Halted":
      // The owner's halt of a factory already halted is logged and takes no action. A halt because
      // main is red becomes the owner's, from this event (core/halt.ts Press); any other stays as it
      // is, the owner's with its `halt_seq`. The import's halt of a restored, halted factory is one (server/import.ts, issue #211).
      if (c.factory.halted && e.payload.reason === "owner") {
        if (c.factory.halt_reason === "owner") return; // Press over the owner's halt changes nothing: `halt_seq` stays
        if (H.Press(H.haltOf(c.factory)) !== null) c.factory = { ...c.factory, halt_reason: "owner", halt_seq: e.seq };
        return;
      }
      need(c.factoryAction("Halt", e.payload.reason));
      return;
    case "InvariantViolated":
      // The gravest reason: a factory already halted for another one now gives this one.
      if (!c.factory.halted) need(c.factoryAction("Halt", "invariant"));
      else if (c.factory.halt_reason !== "invariant") c.factory = { ...c.factory, halt_reason: "invariant" };
      return;
    case "Resumed": {
      // With `main`, the factory's own resume: only of a red-main halt, once main reads green on the
      // newest commit it has seen, and `main` is that commit (core/halt.ts Go).
      const main = e.payload.main;
      if (main !== undefined) need(H.Go(H.haltOf(c.factory)) !== null && main === c.factory.main_sha);
      // With `unless_red`, the owner's resume of the owner's halt unless main is red (core/halt.ts ResumeUnlessRed). Main
      // red, the halt becomes one because main is red, from this event, which keys the factory's own resume of it.
      // With `if_halt` too, a rollout's (core/halt.ts RolloutEnds): of the halt that event made. That the owner pressed
      // no Halt since is the server's to check, before the event is made: `step` cannot see the log.
      const { unless_red, if_halt } = e.payload;
      need(unless_red === undefined || unless_red === true, "invalid");
      need(if_halt === undefined || (unless_red === true && Number.isInteger(if_halt)), "invalid");
      if (if_halt !== undefined) need(c.factory.halt_seq === if_halt);
      if (unless_red === true) {
        const next = H.ResumeUnlessRed(H.haltOf(c.factory));
        need(next !== null);
        if (next.reason !== "none") {
          c.factory = { ...c.factory, halt_reason: next.reason, halt_seq: e.seq };
          return;
        }
      }
      need(c.factoryAction("Resume", "owner"));
      settleAll(c);
      break;
    }
    case "TicketArchived": {
      const t = c.ticket(e.payload.ticket);
      need(REST_PHASES.has(t.phase) && !t.archived);
      const name = c.doorName(t);
      const fix = c.proposalOf(t.id);
      // A live fix is over for good. One waiting for the code owner is stopped first: an approval on GitHub cannot merge it.
      if (name !== null && fix !== undefined && t.phase === "owner") need(c.ticketAction(t.id, "Stop"));
      if (name !== null) c.doorAction("OwnerArchive", t.id, [name]); // null: a parent that merged or waits for the code owner, with no claim to end
      if (name !== null && fix !== undefined) c.proposals[fix.id] = { ...fix, state: "lapsed", reason: "archived" };
      c.tickets[t.id] = { ...c.ticket(t.id), archived: true };
      return;
    }
    case "FaultAcked": {
      const f = c.faults[e.payload.fault];
      need(f !== undefined, "invalid");
      need(f.acked_seq === null);
      c.faults[f.id] = { ...f, acked_seq: e.seq };
      return;
    }
    case "RunnerRegistered": {
      // The hash is in the log, so rebuild restores it. A credential names one runner.
      const { name, token_hash, can = [...DEFAULT_CAN] } = e.payload;
      need(HASH.test(token_hash) && !Object.values(c.runners).some((r) => r.name === name || r.token_hash === token_hash), "invalid");
      need(validCan(can), "invalid");
      const id = c.next.runner++;
      c.runners[id] = { id, name, token_hash, enabled: true, last_seen_at: null, limited: false, limited_since: null, paused_since: null, version: null, can, asked_at: null };
      return;
    }
    case "HistoryStarted": {
      // Only as the first event of a log. Ids resume past the old history's, so that no new
      // ticket meets an old one's branch or PR; the runners keep their ids and credentials.
      const { next, runners } = e.payload;
      const pos = (n: unknown) => Number.isInteger(n) && (n as number) >= 1;
      need(e.seq === 1 && Object.values(next).every(pos), "invalid");
      need(runners.every((r, i) => pos(r.id) && HASH.test(r.token_hash) && (r.can === undefined || validCan(r.can)) &&
        runners.findIndex((q) => q.id === r.id || q.name === r.name || q.token_hash === r.token_hash) === i), "invalid");
      // The seats the old history required: a fresh start switches no required reviewer off.
      const seats = e.payload.seats === undefined ? T.NEEDS[0]! : seatSet(e.payload.seats);
      need(seats !== undefined, "invalid");
      for (const r of runners) c.runners[r.id] = { ...r, paused_since: r.paused_since ?? null, last_seen_at: null, version: null, can: r.can ?? [...DEFAULT_CAN], asked_at: null };
      c.factory = { ...c.factory, next_token: Math.max(c.factory.next_token, next.token), seats };
      // It starts halted: the owner resumes it once the new code is deployed.
      if (!c.factory.halted) need(c.factoryAction("Halt", "owner"));
      return;
    }
    case "RunnerDisabled":
    case "RunnerLimited":
    case "RunnerRecovered": {
      const r = c.runners[e.payload.runner];
      need(r !== undefined, "invalid");
      // It is the door's to know only while a proposal is being checked: then a pass it gave is void.
      if (e.kind === "RunnerDisabled" && r.enabled && (r.can.includes("review") || r.can.includes("check")) && Object.values(c.proposals).some((x) => x.state === "open"))
        need(c.doorAction("Disable", null, [runnerName(r.id)]) !== null);
      // A runner asks for work every 25 seconds: only a change of its flag is an event.
      if (e.kind !== "RunnerDisabled") need(r.limited === (e.kind === "RunnerRecovered"));
      c.runners[r.id] =
        e.kind === "RunnerDisabled"
          ? { ...r, enabled: false }
          : e.kind === "RunnerLimited"
            ? { ...r, limited: true, limited_since: r.limited_since ?? e.ts }
            : { ...r, limited: false, limited_since: null };
      return;
    }
    // The owner's switch for one runner (T282): paused, it is leased no job. The job it holds goes on.
    case "PauseSet": {
      const { runner, paused } = e.payload;
      need(e.actor.startsWith("owner:"), "invalid");
      need(typeof paused === "boolean", "invalid");
      const r = c.runners[runner];
      need(r !== undefined && takesJobs(r), "invalid");
      need((r.paused_since !== null) !== paused);
      c.runners[r.id] = { ...r, paused_since: paused ? e.ts : null };
      return;
    }
    // ------------------------------------------------ the doctor's door (#406)
    // Who sent each is `step`'s to check too, whatever route took it in: the actor is the one the server authenticated.
    // Either the switch or the number of proposals a day, never both: a refusal could not say which was meant.
    case "DoorSet": {
      need(e.actor.startsWith("owner:"), "invalid");
      const p: Record<string, unknown> = e.payload;
      if ("proposals_a_day" in p) {
        const n = p.proposals_a_day;
        need(typeof n === "number" && D.CAPS.includes(n) && Object.keys(p).length === 1, "invalid");
        need(c.doorAction("SetCap", null, [n]) !== null);
        c.factory = { ...c.factory, proposals_a_day: n };
        return;
      }
      need(typeof p.open === "boolean", "invalid");
      need(c.doorAction(p.open ? "Reopen" : "Close", null, []) !== null);
      return;
    }
    // The owner's setting of the seats required (T204): each working ticket takes it, in the order of ids. Its guard
    // compares with the one shared setting, so each sees the factory as it was; then the factory takes it once more,
    // for a factory with no such ticket.
    case "SeatsSet": {
      need(e.actor.startsWith("owner:"), "invalid");
      const seats = seatSet(e.payload.seats);
      need(seats !== undefined, "invalid");
      need(seatsRefusal(c, seats) === null);
      const was = c.factory.seats;
      for (const t of Object.values(c.tickets).filter((x) => WORKING.has(x.phase)).sort((a, b) => a.id - b.id)) {
        c.factory = { ...c.factory, seats: was };
        if (!c.ticketAction(t.id, "SetSeats", [seats])) throw new Error(`SeatsSet: SetSeats is not enabled on T${t.id}`);
      }
      c.factory = { ...c.factory, seats };
      settleAll(c);
      break;
    }
    case "FixProposed": {
      const { runner, parent, park, title, body, then } = e.payload;
      need(e.actor === `runner:${runner}`, "invalid");
      need(D.titleOk(title) && D.bodyOk(body) && (then === "retry" || then === "supersede"), "invalid");
      const t = c.ticket(parent);
      const r = c.runners[runner];
      need(r !== undefined, "invalid");
      need(r.enabled && r.can.includes("propose") && fixRefusal(c, e.payload, e.ts) === null);
      const id = c.next.proposal++;
      need(c.doorAction("Propose", t.id, [ticketName(t.id), proposalName(id), then, runnerName(runner)], { parent, proposal: id }) !== null);
      c.proposals[id] = {
        id, parent, park_seq: park, parent_approval: t.approval_no, proposer: runner, proposed_at: e.ts, after_merge: then, title, body,
        answers: [], state: "open", reason: null, ticket: null,
      };
      return;
    }
    case "FixChecked": {
      const { proposal, runner, ...given } = e.payload;
      need(e.actor === `runner:${runner}`, "invalid");
      const x = c.proposals[proposal];
      const r = c.runners[runner];
      need(x !== undefined && r !== undefined && QUESTIONS.every((q) => typeof given[q] === "boolean"), "invalid");
      need(D.noteOk(given.note), "invalid");
      need(r.enabled && c.doorAction(passed({ runner, ...given }) ? "CheckPass" : "CheckFail", x.parent, [proposalName(x.id), runnerName(runner)]) !== null);
      c.proposals[x.id] = { ...x, answers: [...x.answers, { runner, ...given }] };
      return;
    }
    case "FixStep": {
      need(e.actor === "timer", "invalid");
      const x = c.proposals[e.payload.proposal];
      need(x !== undefined, "invalid");
      fixStep(c, x);
      return;
    }
    // An outside reviewer's answer to a review (T196): recorded on the job, and nothing more. No action, no effect.
    case "OutsideReviewed": {
      const { runner, job: jid, head, verdict, findings } = e.payload;
      need(e.actor === `runner:${runner}` && typeof runner === "number", "invalid");
      need(typeof head === "string" && SHA.test(head), "invalid");
      const r = c.runners[runner];
      need(r !== undefined, "invalid");
      const j = c.job(jid);
      need(reviewOk(verdict, findings), "invalid");
      const t = c.ticket(j.ticket_id);
      // A review job is listed with one head, for good: an answer names it, once for each runner.
      need(r.enabled && r.can.includes("check") && j.kind === "review" && head === j.listed_head);
      need(!j.outside.some((a) => a.runner === runner));
      c.jobs[j.id] = {
        ...j,
        outside: [...j.outside, {
          runner, head, verdict, findings: findings.map(({ path, line, text }) => ({ path, line, text })),
          at: e.ts, late: t.merge_sha !== null, moved: gone(j, t) === "moved",
        }],
      };
      return;
    }
    // A verdict from the key of a seat outside, which never holds a lease: in one event, what a lease and a report do.
    // A halted factory takes it, as it takes a report. A refused one changes nothing, and costs no environment retry.
    case "SeatReported": {
      const { runner, job: jid, head, verdict, findings, diff } = e.payload;
      need(e.actor === `runner:${runner}` && typeof runner === "number", "invalid");
      const r = c.runners[runner];
      need(r !== undefined, "invalid");
      const j = c.job(jid);
      // Bounded as a `check` key's answer is, with no hidden character, and each finding on this diff: its text may reach a build.
      need(seatReviewOk(verdict, findings) && findings.every(inDiff(diff)), "invalid");
      const t = c.ticket(j.ticket_id);
      need(r.enabled && j.kind === "review" && r.can.includes(`review:${j.seat}`));
      need(j.state === "queued" && t.rev_fresh.includes(j.seat!) && head === t.head_sha && head === j.listed_head);
      need(c.leaseAction(j.id, "Lease", runner));
      need(c.leaseAction(j.id, "Deliver", null, { job: jobName(j.id), tok: c.job(j.id).token!, out: "ok" }));
      const result: ReviewResult = {
        sha: head, verdict, findings: findings.map(({ path, line, text }) => ({ path, line, text })), failed_step: null, note: null, usage: null, leak: false,
      };
      c.jobs[j.id] = { ...c.job(j.id), result, usage: null, outcome: verdict };
      verdictFollows(c, t.id, j, verdict, result.findings);
      settled.push(t.id);
      break;
    }
    // ------------------------------------------------ runners and timers
    case "LeaseGranted": {
      const { job: jid, runner: rid, token, head_at_lease, main_sha } = e.payload;
      const j = c.job(jid);
      const r = c.runners[rid];
      need(r !== undefined, "invalid");
      need(token === c.factory.next_token && head_at_lease === c.ticket(j.ticket_id).head_sha && main_sha === c.factory.main_sha, "invalid");
      need(r!.enabled && !r!.limited && !c.factory.halted);
      if (j.kind === "build") need(ready(orderOf(c.tickets, main_sha), j.ticket_id));
      need(c.leaseAction(jid, "Lease", rid));
      return;
    }
    case "JobReported":
    case "LeaseExpired": {
      const j = c.job(e.payload.job);
      const t = c.ticket(j.ticket_id);
      // A token is a number a runner could guess: a report counts only from the runner holding it.
      need(j.state === "leased" && j.token === e.payload.token && (e.kind === "LeaseExpired" || j.runner_id === e.payload.runner), "stale-token");
      if (e.kind === "LeaseExpired") {
        need(c.leaseAction(j.id, "Expire"));
        need(j.kind === "build" ? c.ticketAction(t.id, "BuildEnvFail") : c.ticketAction(t.id, "ReviewEnvFail", [j.seat!]));
        settled.push(t.id);
        break;
      }
      const { result, observation: o, diff } = e.payload;
      need(("pushed" in result) === (j.kind === "build"), "invalid");
      if (result.leak === true) {
        need(isSealedLeak(result), "invalid");
        need("pushed" in result ? result.pr_number === j.inputs.pr_number : result.sha === j.head_at_lease, "invalid");
      }
      const m = outcomeOf(j, t, result, diff);
      need(m.outcome !== "pushed" || o !== null, "invalid"); // a push comes with the server's reading of the PR
      // A first push names the PR it opened, from the runner: it counts only if that PR is on the
      // job's branch and its head is the pushed commit. Once the ticket has a PR, a reading is of that PR.
      need(m.outcome !== "pushed" || t.pr === "open" || (o!.head_ref === j.inputs.branch && o!.head_sha === (result as BuildResult).pushed), "invalid");
      need(o === null || t.pr !== "open" || o.pr_number === t.pr_number, "invalid");
      need(c.leaseAction(j.id, "Deliver", null, { job: jobName(j.id), tok: e.payload.token, out: m.out }));
      c.jobs[j.id] = { ...c.job(j.id), result, usage: result.usage, outcome: m.outcome };
      // The runner found the model token in what the job produced (#116): a token-leak fault,
      // raised with the report that says so, so that no restart can lose it. Once per job:
      // a job's report is accepted once.
      if (result.leak === true) {
        c.raise("token-leak", `J${j.id}`, { job: j.id, ticket: t.id, runner: e.payload.runner });
      }
      const pushed = m.action === "BuildPush" ? (result as BuildResult).pushed! : null;
      const matched = pushed !== null && o !== null && o.head_sha === pushed;
      // GitHub's PR endpoint can lag behind a rework push and return the pre-push head (#190):
      // keep the pushed SHA without feeding the stale reading into RULES or CI.
      const lagging =
        pushed !== null &&
        o !== null &&
        t.pr === "open" &&
        o.pr_number === t.pr_number &&
        !matched &&
        staleRead(o, t.head_sha, pushed, c.cfg.repo.main);
      const x: Extra =
        m.action === "BuildPush"
          ? {
              pushed: pushed!,
              pr_number: o!.pr_number,
              diff_fp: matched ? o!.diff_fp : null,
              main_sha: o!.main_sha,
            }
          : {};
      const head: T.Head[] =
        m.action === "BuildPush"
          ? [matched ? { upToDate: o!.behind_by === 0, ownerLane: o!.owner_lane } : { upToDate: true, ownerLane: t.owner_lane }]
          : [];
      if (m.outcome === "approve" || m.outcome === "changes") verdictFollows(c, t.id, j, m.outcome, (result as ReviewResult).findings);
      else need(c.ticketAction(t.id, m.action, j.kind === "review" ? [j.seat!] : head, x));
      if (o !== null && c.ticket(t.id).pr === "open") {
        if (lagging) {
          // Whether the pushed head is behind main is unknown until GitHub catches up. ci_red only
          // decides anything once the head is behind (Update vs CiRetry), so take its value for behind.
          const ci_red = c.ticket(t.id).ci_red || c.factory.baseline === "red";
          c.tickets[t.id] = { ...c.ticket(t.id), ci_red, observed_at: null, observed_seq: null, observe_due: e.ts };
        } else {
          c.reading(t.id, o);
          c.read(t.id, o);
        }
      }
      // The head is this build's push, also when a reading showed it first (OtherPush, then nobody's): its runner built it.
      const now = c.ticket(t.id);
      if ("pushed" in result && result.pushed !== null && now.head_sha === result.pushed) c.tickets[t.id] = { ...now, built_by: e.payload.runner };
      settled.push(t.id);
      break;
    }
    case "CiTimedOut": {
      const t = c.ticket(e.payload.ticket);
      need(t.head_sha === e.payload.head_sha);
      need(c.ticketAction(t.id, "CIDone", ["error"]));
      settled.push(t.id);
      break;
    }
    case "FaultRaised": {
      const { class: cls, subject, detail } = e.payload;
      need(!Object.values(c.faults).some((f) => f.class === cls && f.subject === subject && f.resolved_seq === null));
      c.raise(cls, subject, detail);
      return;
    }
    case "FaultResolved": {
      const f = c.faults[e.payload.fault];
      need(f !== undefined, "invalid");
      need(f.resolved_seq === null);
      c.faults[f.id] = { ...f, resolved_seq: e.seq };
      c.emit("Notify", null, { fault: f.id });
      return;
    }
    // ------------------------------------------------ GitHub
    case "PrObserved": {
      const t = openTicket(c, e.payload.pr_number);
      need(t.effect_id === null); // a branch update or merge call is out: its answer comes first
      if (isLaggingPushRead(c, t, e.payload)) break;
      c.reading(t.id, e.payload);
      c.read(t.id, e.payload);
      settled.push(t.id);
      break;
    }
    case "MainObserved": {
      const f = c.factory;
      const { main_sha, ci } = e.payload;
      const baseline = ci === "pass" ? "green" : ci === "fail" ? "red" : "unknown";
      const moved = f.main_sha !== null && main_sha !== f.main_sha;
      // For the door, a main that failed is red until it passes: `baseline` judges a ticket's CI, and pending clears it.
      const main_red = baseline === "red" || (f.main_red && baseline !== "green");
      c.factory = { ...f, main_sha, main_seen_at: e.ts, baseline, baseline_sha: main_sha, main_red };
      if (moved) c.staleCiReadings();
      if (baseline === "red") {
        taintPendingCi(c);
        if (!c.factory.halted) c.factoryAction("Halt", "baseline");
      }
      if (baseline !== f.baseline || main_sha !== f.baseline_sha) settleAll(c);
      break;
    }
    case "BranchAnswered": {
      const t0 = c.ticket(e.payload.ticket);
      need(t0.effect_id !== null);
      c.tickets[t0.id] = { ...t0, effect_id: null };
      const o = e.payload.observation;
      const t = c.ticket(t0.id);
      const may = T.UpdateBranch(abstract(t, c.factory, c.jobOf(t)), "clean-kept") !== null;
      const lagging =
        may &&
        e.payload.outcome === "updated" &&
        e.payload.sha !== null &&
        staleRead(o, t0.head_sha, e.payload.sha, c.cfg.repo.main);
      // An answer whose action is no longer enabled, or whose update changed the diff, is a plain reading.
      // A diff nobody could fingerprint (truncated, or unverified: #195) is never the same diff.
      if (may && e.payload.outcome === "updated" && !lagging && o.diff_fp !== null && o.diff_fp === t.diff_fp) {
        c.ticketAction(t.id, "UpdateBranch", [ownerStands(t, o) ? "clean-kept" : "clean-dismissed"], {
          head_sha: e.payload.sha ?? o.head_sha, diff_fp: o.diff_fp, main_sha: o.main_sha,
        });
      } else if (lagging || (may && e.payload.outcome === "updated" && t.ci === "error")) {
        // After a CI error the new head costs an environment retry, as UpdateBranch's does (#303), also when its
        // diff is not the reviewed one and the reading below takes it as OtherPush.
        c.ticketAction(t.id, "UpdateError");
      } else if (may && e.payload.outcome === "conflict") {
        c.ticketAction(t.id, "UpdateBranch", ["conflict"], { main_sha: o.main_sha });
      } else if (may && e.payload.outcome === "error") {
        c.ticketAction(t.id, "UpdateError");
      }
      if (lagging) {
        c.tickets[t.id] = { ...c.ticket(t.id), observe_due: e.ts };
      } else {
        c.reading(t.id, o);
        c.read(t.id, o);
      }
      settled.push(t.id);
      break;
    }
    case "MergeAnswered": {
      const t0 = c.ticket(e.payload.ticket);
      need(t0.effect_id !== null && t0.phase === "merging");
      c.tickets[t0.id] = { ...t0, effect_id: null };
      const { outcome, merge_sha, observation: o } = e.payload;
      if (outcome === "merged") {
        need(merge_sha !== null, "invalid");
        need(c.ticketAction(t0.id, "MergeOk", [], { merge_sha }));
        if (o !== null) c.read(t0.id, o);
      } else {
        need(o !== null, "invalid");
        // The PR's own changes first; then the answer; then the owner and CI, now that they are enabled again.
        // In this order a dismissed owner approval costs one MergeError and sends the ticket to `owner`;
        // read first, it would be dropped while `merging`, and the merge retried until the environment budget ran out.
        c.reading(t0.id, o, PR_RULES);
        need(c.ticketAction(t0.id, "MergeRefused") || c.ticketAction(t0.id, "MergeError"));
        c.reading(t0.id, o, LATER_RULES);
        c.read(t0.id, o);
      }
      settled.push(t0.id);
      break;
    }
    case "EffectFailed": {
      if (e.payload.kind !== "RerunCi") return; // a fault only: the fault conditions see the failed effect
      need(e.ticket_id !== null, "invalid");
      need(c.ticketAction(c.ticket(e.ticket_id).id, "CIDone", ["error"]));
      settled.push(e.ticket_id);
      break;
    }
  }
  for (const id of settled) settle(c, id);
  grant(c);
}

export function step(state: State, event: StepEvent): StepResult {
  const c = new Ctx(state, event);
  try {
    apply(c);
  } catch (err) {
    if (!(err instanceof Rejected)) throw err;
    return { state, rows: { factory: null, tickets: [], jobs: [], runners: [], faults: [], proposals: [] }, effects: [], actions: [], rejected: err.reason, trace: [] };
  }
  // One status per ticket whose phase changed, with the review findings this event accepted.
  for (const t of Object.values(c.tickets)) {
    const before = state.tickets[t.id];
    if (before !== undefined && before.phase !== t.phase && t.head_sha !== null) {
      c.emit("PostStatus", t.id, { ticket: t.id, sha: t.head_sha, phase: t.phase, review_job: c.posts.get(t.id) ?? null });
    }
  }
  const changed = <V>(now: Record<number, V>, was: Readonly<Record<number, V>>): V[] =>
    Object.keys(now).map(Number).filter((k) => now[k] !== was[k]).map((k) => now[k]!);
  const next: State = {
    ...state, factory: c.factory, tickets: c.tickets, jobs: c.jobs, runners: c.runners, faults: c.faults, proposals: c.proposals, next: c.next,
  };
  return {
    state: next,
    rows: {
      factory: c.factory === state.factory ? null : c.factory,
      tickets: changed(c.tickets, state.tickets),
      jobs: changed(c.jobs, state.jobs),
      runners: changed(c.runners, state.runners),
      faults: changed(c.faults, state.faults),
      proposals: changed(c.proposals, state.proposals),
    },
    effects: c.effects,
    actions: c.actions,
    rejected: null,
    trace: c.trace,
  };
}

// ---------------------------------------------------------------- waitingOn

export interface Waiting {
  readonly on: WaitingOn;
  readonly detail: string | null; // why: stopped, edited, the park or halt reason
}

// What a ticket is waiting on (design §3.2). `seen` is the runners seen in the
// last 2 minutes; the queue position is the caller's to add.
export function waitingOn(t: TicketRow, f: FactoryRow, job: JobRow | null, seen: readonly RunnerRow[]): Waiting {
  const w = (on: WaitingOn, detail: string | null = null): Waiting => ({ on, detail });
  switch (t.phase) {
    case "merged":
      return w("nothing");
    case "idle":
      return w("owner:approve");
    case "hold":
      return w("owner:approve", t.approved ? "edited" : "stopped");
    case "parked":
      return w("owner:approve", t.park_reason);
    case "owner":
      return w("owner:github-review");
    default:
      break;
  }
  // A review whose open seats are all outside waits for that reviewer, whom no runner and no halt gates (SeatReported).
  // With a seat of the factory's own open beside it, `job` is that seat's, and the wait is told of it.
  if (t.phase === "review" && t.rev_open.length > 0 && t.rev_open.every((s) => T.OUTSIDE.includes(s))) {
    return w("reviewer:outside", t.rev_open.join(","));
  }
  const queuedJob = (t.phase === "build" || t.phase === "review") && job?.state === "queued";
  const gated =
    queuedJob ||
    (t.phase === "ci" && ((t.ci === "fail" && !t.ci_retried) || t.ci === "error" || t.ci === "none")) ||
    t.phase === "queued" || t.phase === "merge";
  if (f.halted && gated) return w("owner:resume", f.halt_reason);
  if (queuedJob) {
    if (seen.length === 0) return w("runner:none-online");
    return w(seen.every((r) => r.limited) ? "runner:model-limit" : "runner:busy");
  }
  if (t.phase === "build" || t.phase === "review") return w("job:running");
  if (t.phase === "ci") {
    return w(t.ci === "fail" && t.ci_retried && !baselineKnown(f) ? "baseline-probe" : "ci");
  }
  if (t.phase === "queued") return w("merge-slot");
  return w("github:merge");
}
