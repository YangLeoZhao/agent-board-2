// spec/Door.tla, action for action: the doctor's door (#406). Each action is a
// pure function from a state and its arguments to the next state, or null when
// its guard is false. The spec's safeguards are constants there, for its
// negative controls; here they are simply the code. Four ghosts no guard reads
// are left out (stale, bad, chain, builds), and so is NewDay: the server counts
// `used` over a sliding 24 hours, which allows fewer proposals than a cap that
// may reset at any moment.
import { at, except, type Fn as F } from "./fn.ts";

export const WINDOW_MS = 15 * 60_000; // Ripen: outside checkers may answer until then
export const LIMIT_MS = 2 * 60 * 60_000; // Expire: the required passes must be in by then
export const CAP = 3; // proposals per DAY_MS, at the start
export const CAPS: readonly number[] = Array.from({ length: 12 }, (_, i) => i + 1); // the numbers the owner may set
export const DAY_MS = 24 * 60 * 60_000; // any 24 hours, not a calendar day
export const BREAK = 2; // parked fixes in a row that close the door
export const PASSES = 2; // required passes, from different runners that may review
export const TITLE_MAX = 200; // characters, on one line
export const BODY_MAX = 10_000;
export const NOTE_MAX = 500;

// What a title, a body and a note may be. A title is one printable line: no control character, line or paragraph
// separator, lone surrogate or bidirectional control. A body and a note may hold newlines and tabs, and no other control.
const text = (v: unknown, max: number, bad: RegExp): v is string => typeof v === "string" && v.length <= max && !bad.test(v);
export const titleOk = (v: unknown): v is string => text(v, TITLE_MAX, /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u) && v.trim() !== "";
export const bodyOk = (v: unknown): v is string => text(v, BODY_MAX, /(?![\n\t])\p{Cc}/u) && v.trim() !== "";
export const noteOk = (v: unknown): v is string => text(v, NOTE_MAX, /(?![\n\t])\p{Cc}/u);

export type Ticket = string; // a member of Tickets
export type Party = string; // a member of Req, Opt or Proposers
export type Phase =
  | "none" | "proposed" | "working" | "parked" | "landed" | "merged" | "archived" | "superseded" | "dropped";
export type Then = "retry" | "supersede";
export type By = "none" | "owner" | "door" | "retry";

export interface DoorConst {
  readonly tickets: readonly Ticket[];
  readonly req: readonly Party[]; // the factory's own review-capable runners
  readonly opt: readonly Party[]; // outside checkers: only their "no" counts
  readonly passes: number; // Passes, and the spec's Need
  readonly break: number; // KBreak
  readonly cap: number; // the number at the start
  readonly caps: readonly number[]; // the numbers the owner may set
}

type Fn<V> = F<Ticket, V>;

export interface DoorState {
  readonly phase: Fn<Phase>;
  readonly origin: Fn<"none" | "owner" | "doctor">;
  readonly parent: Fn<Ticket | null>; // the parked ticket a fix is for; null is None
  readonly after: Fn<"none" | Then>; // what a merged fix does to its parent
  readonly healable: Fn<boolean>; // the owner's approval still holds, and the park needs no person
  readonly fixes: Fn<readonly Ticket[]>; // the proposal or fix made for the current park, if any
  readonly proposer: Fn<Party | null>; // who made a proposal that is still open
  readonly passes: Fn<readonly Party[]>; // a set, kept sorted: who passed an open proposal
  readonly failed: Fn<boolean>; // a checker said no, or the passes did not come in time
  readonly ripe: Fn<boolean>; // the window has closed
  readonly retries: Fn<number>; // machine retries since the owner's last approval
  readonly by: Fn<By>; // who started the work now running
  readonly used: number; // proposals made today
  readonly systemic: boolean; // factory halted, main red, or builds failing everywhere
  readonly door: "open" | "breaker" | "killed";
  readonly streak: number; // fixes parked in a row
  readonly off: readonly Party[]; // a set, kept sorted: the checkers whose keys the owner has disabled
  readonly cap: number; // proposals per day: the owner's number
}

export type Refusal =
  | "door-closed" | "breaker" | "systemic" | "not-parked" | "not-healable" | "fix-of-fix"
  | "already-proposed" | "unfinished-fix" | "cap" | "retry-used";

const all = <V>(k: DoorConst, v: V): Fn<V> => Object.fromEntries(k.tickets.map((t) => [t, v]));
const UNFINISHED: ReadonlySet<Phase> = new Set(["proposed", "working", "landed", "parked"]);

function parentOf(s: DoorState, c: Ticket): Ticket {
  const p = at(s.parent, c);
  if (p === null) throw new Error(`${c} has no parent`);
  return p;
}

export function Init(k: DoorConst): DoorState {
  return {
    phase: all(k, "none"),
    origin: all(k, "none"),
    parent: all(k, null),
    after: all(k, "none"),
    healable: all(k, false),
    fixes: all(k, []),
    proposer: all(k, null),
    passes: all(k, []),
    failed: all(k, false),
    ripe: all(k, false),
    retries: all(k, 0),
    by: all(k, "none"),
    used: 0,
    systemic: false,
    door: "open",
    streak: 0,
    off: [],
    cap: k.cap,
  };
}

// ---- the owner

export function OwnerCreate(_k: DoorConst, s: DoorState, t: Ticket): DoorState | null {
  if (!(at(s.phase, t) === "none")) return null;
  return {
    ...s,
    phase: except(s.phase, t, "working"),
    origin: except(s.origin, t, "owner"),
    by: except(s.by, t, "owner"),
    healable: except(s.healable, t, true),
  };
}

// Every owner action on a parked ticket ends that park.
export function OwnerApprove(_k: DoorConst, s: DoorState, t: Ticket): DoorState | null {
  if (!(at(s.phase, t) === "parked")) return null;
  return {
    ...s,
    phase: except(s.phase, t, "working"),
    by: except(s.by, t, "owner"),
    healable: except(s.healable, t, true),
    fixes: except(s.fixes, t, []),
    retries: except(s.retries, t, 0),
  };
}

// Archiving a merged fix calls off its step on the parent.
export function OwnerArchive(_k: DoorConst, s: DoorState, t: Ticket): DoorState | null {
  const ph = at(s.phase, t);
  if (!(ph === "parked" || ph === "landed")) return null;
  return { ...s, phase: except(s.phase, t, "archived"), fixes: except(s.fixes, t, []) };
}

// An edit or a stop while parked: still parked, but only the owner restarts it.
export function OwnerEdit(_k: DoorConst, s: DoorState, t: Ticket): DoorState | null {
  if (!(at(s.phase, t) === "parked" && at(s.healable, t))) return null;
  return { ...s, healable: except(s.healable, t, false), fixes: except(s.fixes, t, []) };
}

// An edit or a stop of running work: the breaker does not count it.
export function OwnerHold(_k: DoorConst, s: DoorState, t: Ticket): DoorState | null {
  if (!(at(s.phase, t) === "working")) return null;
  return {
    ...s,
    phase: except(s.phase, t, "parked"),
    by: except(s.by, t, "none"),
    healable: except(s.healable, t, false),
  };
}

export function Close(_k: DoorConst, s: DoorState): DoorState | null {
  return s.door !== "killed" ? { ...s, door: "killed" } : null;
}

export function Reopen(_k: DoorConst, s: DoorState): DoorState | null {
  return s.door !== "open" ? { ...s, door: "open", streak: 0 } : null;
}

// who answers and proposes no more, and a pass it gave counts no more; its "no" stands. For good: no event enables a key.
export function Disable(k: DoorConst, s: DoorState, who: Party): DoorState | null {
  if (!((k.req.includes(who) || k.opt.includes(who)) && !s.off.includes(who))) return null;
  return { ...s, off: [...s.off, who].sort() };
}

// Nothing else changes: with more proposals than n, none is made until fewer are left.
export function SetCap(k: DoorConst, s: DoorState, n: number): DoorState | null {
  if (!(k.caps.includes(n) && n !== s.cap)) return null;
  return { ...s, cap: n };
}

// ---- the environment

// The ticket gives up. h: a spent budget, which a fix may heal, or a park that
// needs a person. Only a park of work the door approved counts for the breaker.
export function Park(k: DoorConst, s: DoorState, t: Ticket, h: boolean): DoorState | null {
  if (!(at(s.phase, t) === "working")) return null;
  const counts = at(s.by, t) === "door";
  const streak = counts ? Math.min(s.streak + 1, k.break) : s.streak;
  return {
    ...s,
    phase: except(s.phase, t, "parked"),
    by: except(s.by, t, "none"),
    healable: except(s.healable, t, h),
    streak,
    door: counts && streak === k.break && s.door === "open" ? "breaker" : s.door,
  };
}

// A merged fix clears the count, but never opens a closed door.
export function Merge(_k: DoorConst, s: DoorState, t: Ticket): DoorState | null {
  if (!(at(s.phase, t) === "working")) return null;
  const fix = at(s.origin, t) === "doctor";
  return {
    ...s,
    phase: except(s.phase, t, fix ? "landed" : "merged"),
    by: except(s.by, t, "none"),
    streak: fix ? 0 : s.streak,
  };
}

export function Systemic(_k: DoorConst, s: DoorState): DoorState {
  return { ...s, systemic: !s.systemic };
}

// ---- the checkers and the clock

// k may still answer: once each, never the proposer, an outside checker only inside the window.
function MayAnswer(k: DoorConst, s: DoorState, c: Ticket, who: Party): boolean {
  return at(s.phase, c) === "proposed" && !at(s.failed, c) && !at(s.passes, c).includes(who) && !s.off.includes(who) &&
    who !== at(s.proposer, c) && (k.req.includes(who) || (k.opt.includes(who) && !at(s.ripe, c)));
}

export function CheckPass(k: DoorConst, s: DoorState, c: Ticket, who: Party): DoorState | null {
  if (!MayAnswer(k, s, c, who)) return null;
  return { ...s, passes: except(s.passes, c, [...at(s.passes, c), who].sort()) };
}

export function CheckFail(k: DoorConst, s: DoorState, c: Ticket, who: Party): DoorState | null {
  if (!MayAnswer(k, s, c, who)) return null;
  return { ...s, failed: except(s.failed, c, true) };
}

// WINDOW_MS have passed since c was proposed.
export function Ripen(_k: DoorConst, s: DoorState, c: Ticket): DoorState | null {
  if (!(at(s.phase, c) === "proposed" && !at(s.ripe, c))) return null;
  return { ...s, ripe: except(s.ripe, c, true) };
}

function Enough(k: DoorConst, s: DoorState, c: Ticket): boolean {
  return at(s.passes, c).filter((who) => k.req.includes(who) && !s.off.includes(who)).length >= k.passes;
}

// LIMIT_MS have passed, and the required passes are not in.
export function Expire(k: DoorConst, s: DoorState, c: Ticket): DoorState | null {
  if (!(at(s.phase, c) === "proposed" && !at(s.failed, c) && at(s.ripe, c) && !Enough(k, s, c))) return null;
  return { ...s, failed: except(s.failed, c, true) };
}

// ---- the machine

// MayStart: why the machine may start nothing now, or null.
export function shut(s: DoorState): "door-closed" | "breaker" | "systemic" | null {
  if (s.door === "killed") return "door-closed";
  if (s.door === "breaker") return "breaker";
  return s.systemic ? "systemic" : null;
}

// MayStart, MayFix and the retry rule: the first reason why no fix may be
// proposed for p, or null. Propose's guard and the doctor's answer are both this.
export function mayFix(k: DoorConst, s: DoorState, p: Ticket, then: Then): Refusal | null {
  const closed = shut(s);
  if (closed !== null) return closed;
  if (at(s.phase, p) !== "parked") return "not-parked";
  if (at(s.origin, p) !== "owner") return "fix-of-fix";
  if (!at(s.healable, p)) return "not-healable";
  if (at(s.fixes, p).length > 0) return "already-proposed";
  if (k.tickets.some((c) => at(s.parent, c) === p && UNFINISHED.has(at(s.phase, c)))) return "unfinished-fix";
  if (then === "retry" && at(s.retries, p) > 0) return "retry-used";
  if (s.used >= s.cap) return "cap";
  return null;
}

// q proposes c for p. Nothing is built.
export function Propose(k: DoorConst, s: DoorState, p: Ticket, c: Ticket, then: Then, q: Party): DoorState | null {
  if (!(mayFix(k, s, p, then) === null && at(s.phase, c) === "none" && !s.off.includes(q))) return null;
  return {
    ...s,
    phase: except(s.phase, c, "proposed"),
    origin: except(s.origin, c, "doctor"),
    parent: except(s.parent, c, p),
    after: except(s.after, c, then),
    fixes: except(s.fixes, p, [c]),
    proposer: except(s.proposer, c, q),
    used: s.used + 1,
  };
}

function EndCheck(s: DoorState, c: Ticket): Pick<DoorState, "proposer" | "passes" | "failed" | "ripe"> {
  return {
    proposer: except(s.proposer, c, null),
    passes: except(s.passes, c, []),
    failed: except(s.failed, c, false),
    ripe: except(s.ripe, c, false),
  };
}

// c still answers the park it was made for.
const Pinned = (s: DoorState, c: Ticket): boolean => at(s.fixes, parentOf(s, c)).includes(c);

export function ApproveFix(k: DoorConst, s: DoorState, c: Ticket): DoorState | null {
  if (!(shut(s) === null && at(s.phase, c) === "proposed" && Enough(k, s, c) && !at(s.failed, c) &&
    at(s.ripe, c) && Pinned(s, c))) return null;
  return {
    ...s,
    phase: except(s.phase, c, "working"),
    by: except(s.by, c, "door"),
    healable: except(s.healable, c, true),
    ...EndCheck(s, c),
  };
}

// Failed, made for a park that is over, or caught by a closed door.
export function Drop(_k: DoorConst, s: DoorState, c: Ticket): DoorState | null {
  if (!(at(s.phase, c) === "proposed" && (at(s.failed, c) || !Pinned(s, c) || s.door !== "open"))) return null;
  return { ...s, phase: except(s.phase, c, "dropped"), ...EndCheck(s, c) };
}

// Once, after a fix merges. Delayed while the machine may start nothing; if the
// owner acted on the parent meanwhile, it does nothing to the parent.
export function AfterFix(_k: DoorConst, s: DoorState, c: Ticket): DoorState | null {
  if (!(shut(s) === null && at(s.phase, c) === "landed")) return null;
  const p = parentOf(s, c);
  const phase = except(s.phase, c, "merged");
  if (!(at(s.phase, p) === "parked" && Pinned(s, c))) return { ...s, phase };
  const fixes = except(s.fixes, p, []);
  if (at(s.after, c) === "supersede") return { ...s, fixes, phase: except(phase, p, "superseded") };
  return {
    ...s,
    fixes,
    phase: except(phase, p, "working"),
    by: except(s.by, p, "retry"),
    retries: except(s.retries, p, at(s.retries, p) + 1),
  };
}
