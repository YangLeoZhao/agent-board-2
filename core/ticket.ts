// spec/Ticket.tla, action for action. Each action is a pure function from a
// state and its arguments to the next state, or null when its guard is false.
// Guards and effects come in the spec's order.
//
// The state is the spec's variables less the model-only ones: the counters
// that bound TLC's search, and the ghost `breach`. `approvalNo` is `nApprove`,
// unbounded here. `maxWork` and `maxEnv` are the spec's MaxWork and MaxEnv.
// StrictBase, PinnedMerge, HaltGates and RetryGuard are TRUE: the guards that
// read them are written for that case. Init is the spec's idle initial state and
// Born its other one, for a ticket created already approved.
import type { CiState, JobKind, Phase, PrState } from "./types.ts";

// The reviewers' seats (spec Seats), and those of reviewers the factory does not run (spec Outside).
export const SEATS = ["claude", "instinct"] as const;
export type Seat = (typeof SEATS)[number];
export const OUTSIDE: readonly Seat[] = ["instinct"];
// Every nonempty set of seats: what the owner may require. A set of seats is kept in the order of SEATS.
export const NEEDS: readonly (readonly Seat[])[] = [["claude"], ["instinct"], ["claude", "instinct"]];
const set = (f: (r: Seat) => boolean): readonly Seat[] => SEATS.filter(f);
const without = (a: readonly Seat[], b: readonly Seat[]) => set((r) => a.includes(r) && !b.includes(r));
const union = (a: readonly Seat[], b: readonly Seat[]) => set((r) => a.includes(r) || b.includes(r));

// `mrec` with `set` TRUE; NoRec is null.
export interface MergeRec {
  readonly tested: boolean;
  readonly reviewed: boolean;
  readonly owner: boolean;
  readonly approved: boolean;
}

export interface TicketState {
  readonly phase: Phase;
  readonly job: JobKind | "none";
  readonly jobFresh: boolean;
  readonly open: readonly Seat[];
  readonly fresh: readonly Seat[];
  readonly approved: boolean;
  readonly specOk: boolean;
  readonly pr: PrState;
  readonly ci: CiState;
  readonly ciRetried: boolean;
  readonly upToDate: boolean;
  readonly ownerLane: boolean;
  readonly ownerOk: boolean;
  readonly yes: readonly Seat[];
  readonly need: readonly Seat[];
  readonly revAt: number;
  readonly approvalNo: number;
  readonly pinned: boolean;
  readonly slot: boolean;
  readonly halted: boolean;
  readonly work: number;
  readonly envs: number;
  readonly mergeRec: MergeRec | null;
  readonly maxWork: number;
  readonly maxEnv: number;
}

// The choices the spec makes, which the caller supplies.
export interface Head {
  readonly upToDate: boolean;
  readonly ownerLane: boolean;
}
export const HEADS: readonly Head[] = [false, true].flatMap((upToDate) =>
  [false, true].map((ownerLane) => ({ upToDate, ownerLane })),
);
export type CiResult = "pass" | "fail" | "error";
export const CI_RESULTS: readonly CiResult[] = ["pass", "fail", "error"];
// UpdateBranch: merged cleanly and GitHub kept or dismissed the owner's approval, or a conflict.
export type UpdateOutcome = "clean-kept" | "clean-dismissed" | "conflict";
export const UPDATE_OUTCOMES: readonly UpdateOutcome[] = ["clean-kept", "clean-dismissed", "conflict"];

type Upd = Partial<TicketState>;

export function Init(maxWork: number, maxEnv: number, need: readonly Seat[] = ["claude"]): TicketState {
  return {
    phase: "idle", job: "none", jobFresh: false, open: [], fresh: [],
    approved: false, specOk: false,
    pr: "none", ci: "none", ciRetried: false, upToDate: true,
    ownerLane: false, ownerOk: false,
    yes: [], revAt: 0, need, approvalNo: 0, pinned: false,
    slot: false, halted: false,
    work: 0, envs: 0,
    mergeRec: null,
    maxWork, maxEnv,
  };
}

// Null while the factory is halted: a birth starts work.
export function Born(maxWork: number, maxEnv: number, halted: boolean, need?: readonly Seat[]): TicketState | null {
  return halted ? null : { ...Init(maxWork, maxEnv, need), approved: true, specOk: true, ...StartBuild() };
}

// ---------------------------------------------------------------- helpers

const revOk = (s: TicketState): boolean => without(s.need, s.yes).length === 0;

function StartBuild(): Upd {
  return { phase: "build", job: "build", jobFresh: true, slot: false, open: [], fresh: [] };
}

function Reviews(open: readonly Seat[], fresh: readonly Seat[]): Upd {
  return { phase: "review", job: "review", jobFresh: false, slot: false, open, fresh };
}

function StartReview(s: TicketState): Upd {
  const missing = without(s.need, s.yes);
  return Reviews(missing, missing);
}

function EndJob(p: Phase): Upd {
  return { phase: p, job: "none", jobFresh: false, slot: false, open: [], fresh: [] };
}

function Go(p: Phase, slot: boolean): Upd {
  return { phase: p, slot };
}

function Rework(s: TicketState): Upd {
  return s.work < s.maxWork ? { work: s.work + 1, ...StartBuild() } : EndJob("parked");
}

function EnvRetry(s: TicketState, again: Upd): Upd {
  return s.envs < s.maxEnv ? { envs: s.envs + 1, ...again } : EndJob("parked");
}

function NewHead(): Upd {
  return { ci: "pending", ciRetried: false };
}

function HumanTurn(s: TicketState): boolean {
  return s.phase !== "merging" && s.phase !== "merged";
}

function Hold(s: TicketState): Upd {
  return EndJob(s.phase === "idle" || s.phase === "parked" ? s.phase : "hold");
}

function Restart(s: TicketState): Upd {
  return {
    work: 0, envs: 0, yes: [],
    ...StartBuild(),
    ...(s.pr === "closed"
      ? { pr: "none", ci: "none", ciRetried: false, upToDate: true, ownerLane: false, ownerOk: false, pinned: false }
      : {}),
  };
}

const Current = (s: TicketState): boolean => s.approved && s.specOk;
const OwnerDone = (s: TicketState): boolean => !s.ownerLane || s.ownerOk;
const MergeAllowed = (s: TicketState): boolean => s.pr === "open" && s.pinned && s.upToDate;

// ----------------------------------------------------------------- humans

export function Approve(s: TicketState): TicketState | null {
  if (!(s.phase === "idle" || s.phase === "hold" || s.phase === "parked")) return null;
  return { ...s, approvalNo: s.approvalNo + 1, approved: true, specOk: true, ...Restart(s) };
}

export function Edit(s: TicketState): TicketState | null {
  if (!HumanTurn(s)) return null;
  return { ...s, specOk: false, ...Hold(s) };
}

export function Stop(s: TicketState): TicketState | null {
  if (!(HumanTurn(s) && s.approved)) return null;
  return { ...s, approved: false, ...Hold(s) };
}

export function Halt(s: TicketState): TicketState | null {
  if (s.halted) return null;
  return { ...s, halted: true };
}

export function Resume(s: TicketState): TicketState | null {
  if (!s.halted) return null;
  return { ...s, halted: false };
}

// `need` is the factory's one setting: null when it is that already, or while a merge call is out.
export function SetSeats(s: TicketState, need: readonly Seat[]): TicketState | null {
  if (!(HumanTurn(s) && need.length > 0 && need.join() !== s.need.join())) return null;
  if (s.phase !== "review") return { ...s, need };
  const missing = without(need, s.yes);
  if (missing.length === 0) return { ...s, need, ...EndJob("queued") };
  return { ...s, need, ...Reviews(missing, set((r) => missing.includes(r) && (s.fresh.includes(r) || !s.open.includes(r)))) };
}

export function OwnerApprove(s: TicketState): TicketState | null {
  if (!(s.ownerLane && s.pr === "open" && !s.ownerOk && s.phase !== "merged")) return null;
  return { ...s, ownerOk: true };
}

export function OwnerRevoke(s: TicketState): TicketState | null {
  if (!(s.ownerLane && s.pr === "open" && s.ownerOk && HumanTurn(s))) return null;
  return { ...s, ownerOk: false };
}

// ------------------------------------------------------------ job outcomes

export function BuildPush(s: TicketState, h: Head): TicketState | null {
  if (!(s.job === "build" && s.jobFresh && s.pr !== "closed")) return null;
  return {
    ...s,
    pr: "open", ...NewHead(),
    upToDate: h.upToDate, ownerLane: h.ownerLane,
    ownerOk: false, yes: [], pinned: false,
    ...EndJob("ci"),
  };
}

export function BuildNoChange(s: TicketState): TicketState | null {
  if (!(s.job === "build" && s.pr !== "closed")) return null;
  return { ...s, ...(s.pr === "open" ? EndJob("ci") : Rework(s)) };
}

export function BuildFail(s: TicketState): TicketState | null {
  if (!(s.job === "build" && s.pr !== "closed")) return null;
  return { ...s, ...Rework(s) };
}

export function BuildEnvFail(s: TicketState): TicketState | null {
  if (!(s.job === "build" && s.pr !== "closed")) return null;
  return { ...s, ...EnvRetry(s, StartBuild()) };
}

export function BuildWorkflow(s: TicketState): TicketState | null {
  if (!(s.job === "build" && s.pr !== "closed")) return null;
  return { ...s, ...EndJob("parked") };
}

export function BuildLeak(s: TicketState): TicketState | null {
  if (!(s.job === "build" && s.pr !== "closed")) return null;
  return { ...s, ...EndJob("parked") };
}

export function ReviewApprove(s: TicketState, r: Seat): TicketState | null {
  if (!(s.open.includes(r) && s.pr === "open")) return null;
  if (!s.fresh.includes(r)) return { ...s, ...EndJob("ci") };
  const yes = union(s.yes, [r]);
  return {
    ...s, yes, revAt: s.yes.length === 0 ? s.approvalNo : Math.min(s.revAt, s.approvalNo),
    ...(without(s.need, yes).length === 0 ? EndJob("queued") : Reviews(without(s.open, [r]), without(s.fresh, [r]))),
  };
}

export function ReviewChanges(s: TicketState, r: Seat): TicketState | null {
  if (!(s.open.includes(r) && s.pr === "open")) return null;
  return { ...s, ...(s.fresh.includes(r) ? Rework(s) : EndJob("ci")) };
}

export function ReviewEnvFail(s: TicketState, r: Seat): TicketState | null {
  if (!(s.open.includes(r) && s.pr === "open")) return null;
  const missing = without(s.need, s.yes);
  return { ...s, ...EnvRetry(s, Reviews(missing, union(union(s.fresh, [r]), without(missing, s.open)))) };
}

export function ReviewLeak(s: TicketState, r: Seat): TicketState | null {
  if (!(s.open.includes(r) && s.pr === "open")) return null;
  return { ...s, ...EndJob("parked") };
}

export function CIDone(s: TicketState, result: CiResult): TicketState | null {
  if (!(s.ci === "pending")) return null;
  return { ...s, ci: result };
}

// --------------------------------------------------------- factory's steps

export function CiPass(s: TicketState): TicketState | null {
  if (!(s.phase === "ci" && s.pr === "open" && s.ci === "pass")) return null;
  if (!revOk(s)) return { ...s, ...StartReview(s) };
  return { ...s, ...(s.slot ? Go("merge", true) : Go("queued", false)) };
}

export function CiRetry(s: TicketState): TicketState | null {
  if (!(s.phase === "ci" && s.pr === "open" && s.ci === "fail" && !s.ciRetried && !s.halted)) return null;
  return { ...s, ci: "pending", ciRetried: true };
}

export function CiBlame(s: TicketState): TicketState | null {
  if (!(s.phase === "ci" && s.pr === "open" && s.ci === "fail" && s.ciRetried)) return null;
  return { ...s, ...Rework(s) };
}

export function Baseline(s: TicketState): TicketState | null {
  if (!(s.phase === "ci" && s.pr === "open" && s.ci === "fail")) return null;
  return { ...s, halted: true, ci: "none", ciRetried: false };
}

export function CiEnv(s: TicketState): TicketState | null {
  if (!(s.phase === "ci" && s.pr === "open" && s.ci === "error")) return null;
  if (s.envs < s.maxEnv) return !s.upToDate || s.halted ? null : { ...s, envs: s.envs + 1, ci: "pending" };
  return { ...s, ...EndJob("parked") };
}

export function CiAgain(s: TicketState): TicketState | null {
  if (!(s.phase === "ci" && s.pr === "open" && s.ci === "none" && s.upToDate && !s.halted)) return null;
  return { ...s, ci: "pending" };
}

export function Unqueue(s: TicketState): TicketState | null {
  if (!((s.phase === "queued" || s.phase === "owner" || s.phase === "merge") && s.pr === "open" && s.ci !== "pass"))
    return null;
  return { ...s, ...Go("ci", false) };
}

export function NeedReview(s: TicketState): TicketState | null {
  if (!((s.phase === "queued" || s.phase === "merge") && s.pr === "open" && s.ci === "pass" && !revOk(s))) return null;
  return { ...s, ...StartReview(s) };
}

export function ReviewMoved(s: TicketState): TicketState | null {
  if (!(s.phase === "review" && s.pr === "open" && s.fresh.length === 0 && s.open.every((r) => OUTSIDE.includes(r)))) return null;
  return { ...s, ...EndJob("ci") };
}

export function ToOwner(s: TicketState): TicketState | null {
  if (!((s.phase === "queued" || s.phase === "merge") && s.pr === "open" && s.ci === "pass" && revOk(s) && !OwnerDone(s)))
    return null;
  return { ...s, ...Go("owner", false) };
}

export function FromOwner(s: TicketState): TicketState | null {
  if (!(s.phase === "owner" && s.pr === "open" && s.ci === "pass" && OwnerDone(s))) return null;
  return { ...s, ...Go("queued", false) };
}

export function SlotGrant(s: TicketState): TicketState | null {
  if (!(s.phase === "queued" && s.pr === "open" && s.ci === "pass" && revOk(s) && OwnerDone(s) && !s.halted)) return null;
  return { ...s, ...Go("merge", true) };
}

// The guard UpdateBranch and UpdateError share.
const MayUpdate = (s: TicketState): boolean =>
  ((s.phase === "merge" && s.ci === "pass" && revOk(s) && OwnerDone(s)) ||
    (s.phase === "ci" && (s.ci === "none" || (s.ci === "fail" && !s.ciRetried) || (s.ci === "error" && s.envs < s.maxEnv)))) &&
  s.pr === "open" && !s.upToDate && !s.halted;

export function UpdateBranch(s: TicketState, outcome: UpdateOutcome): TicketState | null {
  if (!MayUpdate(s)) return null;
  if (outcome === "conflict") return { ...s, ...Rework(s) };
  return {
    ...s,
    upToDate: true, ...NewHead(), pinned: false,
    ownerOk: outcome === "clean-kept" && s.ownerOk,
    ...Go("ci", s.slot),
    envs: s.ci === "error" ? s.envs + 1 : s.envs,
  };
}

export function UpdateError(s: TicketState): TicketState | null {
  if (!MayUpdate(s)) return null;
  return { ...s, ...(s.envs < s.maxEnv ? { envs: s.envs + 1 } : Go("parked", false)) };
}

export function RequestMerge(s: TicketState): TicketState | null {
  if (!(s.phase === "merge" && s.pr === "open" && s.ci === "pass" && revOk(s) && s.upToDate && OwnerDone(s) && !s.halted))
    return null;
  return { ...s, pinned: true, ...Go("merging", true) };
}

export function MachineRetry(s: TicketState): TicketState | null {
  if (!(s.phase === "parked" && Current(s) && !s.halted)) return null;
  return { ...s, ...Restart(s) };
}

export function PrClosed(s: TicketState): TicketState | null {
  const busy = ["build", "ci", "review", "owner", "queued", "merge"].includes(s.phase);
  if (!(busy && s.pr === "closed")) return null;
  return { ...s, ...EndJob("parked") };
}

// ------------------------------------------------- GitHub answers a merge

export function MergeOk(s: TicketState): TicketState | null {
  if (!(s.phase === "merging" && MergeAllowed(s))) return null;
  return {
    ...s,
    pinned: false,
    ...Go("merged", false),
    mergeRec: {
      tested: s.ci === "pass" && s.upToDate,
      reviewed: revOk(s) && s.revAt === s.approvalNo,
      owner: OwnerDone(s),
      approved: Current(s),
    },
  };
}

export function MergeRefused(s: TicketState): TicketState | null {
  if (!(s.phase === "merging" && !MergeAllowed(s))) return null;
  return { ...s, pinned: false, ...(s.pr === "open" ? Go("merge", true) : Go("parked", false)) };
}

export function MergeError(s: TicketState): TicketState | null {
  if (!(s.phase === "merging" && MergeAllowed(s))) return null;
  return {
    ...s,
    pinned: false,
    ...(s.envs < s.maxEnv ? { envs: s.envs + 1, ...Go("merge", true) } : Go("parked", false)),
  };
}

// ----------------------------------------------------------------- others

export function OtherPush(s: TicketState, h: Head): TicketState | null {
  if (!(s.pr === "open" && s.phase !== "merged")) return null;
  return {
    ...s,
    ...NewHead(), upToDate: h.upToDate, ownerLane: h.ownerLane,
    ownerOk: false, yes: [], pinned: false, jobFresh: false, fresh: [],
  };
}

export function MainAdvances(s: TicketState): TicketState | null {
  if (!(s.phase !== "merged")) return null;
  return { ...s, upToDate: false };
}

export function OtherClose(s: TicketState): TicketState | null {
  if (!(s.pr === "open" && s.phase !== "merged")) return null;
  return { ...s, pr: "closed" };
}

export function OwnerLaneChange(s: TicketState): TicketState | null {
  if (!(s.pr === "open" && HumanTurn(s))) return null;
  return { ...s, ownerLane: !s.ownerLane, ownerOk: false };
}
