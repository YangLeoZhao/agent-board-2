// spec/Queue.tla, action for action. Each action is a pure function from a
// state and its arguments to the next state, or null when its guard is false.
// Guards and effects come in the spec's order. The state is all twelve of the
// spec's variables, so conformance compares it exactly: what the server needs
// (st, base, tested, work, queue, holder, main), the ghosts its invariants
// read (grants, upd, bad), and the counters that bound outside events
// (nAdvance, nFail), which a caller that wants no bound runs with Infinity.

export type Ticket = string; // a member of Tickets
export type St = "work" | "queued" | "front" | "testing" | "merging" | "merged" | "parked";

export interface QueueConst {
  readonly tickets: readonly Ticket[];
  readonly maxWork: number; // reworks per ticket before it parks
  readonly maxAdvance: number; // merges into main by anyone else
  readonly maxFail: number; // merge calls that fail though main has not moved
  readonly useSlot: boolean; // one ticket at the front at a time, first come first
  readonly strictBase: boolean; // GitHub refuses to merge a head that is behind main
}

type Fn<V> = Readonly<Record<Ticket, V>>;

export interface QueueState {
  readonly st: Fn<St>;
  readonly base: Fn<number>; // the version of main that the ticket's head contains
  readonly tested: Fn<boolean>; // CI passed on the ticket's current head
  readonly work: Fn<number>; // reworks used
  readonly queue: readonly Ticket[]; // the waiting tickets, oldest first
  readonly holder: Ticket | null; // null is None
  readonly main: number; // the version of main: one more per merge
  readonly grants: Fn<number>; // ghost: turns at the front
  readonly upd: Fn<number>; // ghost: CI runs spent re-testing at the front
  readonly nAdvance: number; // merges into main by anyone else, so far
  readonly nFail: number; // failed merge calls, so far
  readonly bad: boolean; // ghost: a head merged that was never tested on the main it met
}

function at<V>(f: Fn<V>, t: Ticket): V {
  const v = f[t];
  if (v === undefined) throw new Error(`Queue: ${t} is not a ticket`);
  return v;
}

// [f EXCEPT ![t] = v]
function except<V>(f: Fn<V>, t: Ticket, v: V): Fn<V> {
  at(f, t);
  return { ...f, [t]: v };
}

const all = <V>(k: QueueConst, v: V): Fn<V> => Object.fromEntries(k.tickets.map((t) => [t, v]));
const Without = (q: readonly Ticket[], t: Ticket): readonly Ticket[] => q.filter((x) => x !== t);

export function Init(k: QueueConst): QueueState {
  return {
    st: all(k, "work"),
    base: all(k, 0),
    tested: all(k, false),
    work: all(k, 0),
    queue: [],
    holder: null,
    main: 0,
    grants: all(k, 0),
    upd: all(k, 0),
    nAdvance: 0,
    nFail: 0,
    bad: false,
  };
}

// The ticket Grant gives the slot to: the oldest waiter, when the slot is free.
// This is the one rule the server calls.
export function nextHolder(queue: readonly Ticket[], holder: Ticket | null): Ticket | null {
  return holder === null ? (queue[0] ?? null) : null;
}

function Release(s: QueueState, t: Ticket): Pick<QueueState, "holder"> {
  return { holder: s.holder === t ? null : s.holder };
}

// Built, tested and reviewed: t joins the back of the queue, its head tested
// on main version b, which may already be behind.
export function Ready(_k: QueueConst, s: QueueState, t: Ticket, b: number): QueueState | null {
  if (!(at(s.st, t) === "work" && 0 <= b && b <= s.main)) return null;
  return {
    ...s, // UNCHANGED <<work, holder, main, grants, upd, nAdvance, nFail, bad>>
    st: except(s.st, t, "queued"),
    base: except(s.base, t, b),
    tested: except(s.tested, t, true),
    queue: [...s.queue, t],
  };
}

export function Grant(k: QueueConst, s: QueueState, t: Ticket): QueueState | null {
  if (!(at(s.st, t) === "queued" && (!k.useSlot || (s.holder === null && s.queue[0] === t)))) return null;
  return {
    ...s, // UNCHANGED <<base, tested, work, main, upd, nAdvance, nFail, bad>>
    st: except(s.st, t, "front"),
    queue: Without(s.queue, t),
    holder: k.useSlot ? t : s.holder,
    grants: except(s.grants, t, at(s.grants, t) + 1),
  };
}

// Give up the slot; park once the budget is spent.
function Rework(k: QueueConst, s: QueueState, t: Ticket): Pick<QueueState, "holder" | "work" | "st"> {
  const w = at(s.work, t);
  return {
    ...Release(s, t),
    ...(w < k.maxWork
      ? { work: except(s.work, t, w + 1), st: except(s.st, t, "work") }
      : { work: s.work, st: except(s.st, t, "parked") }),
  };
}

export function Update(_k: QueueConst, s: QueueState, t: Ticket): QueueState | null {
  if (!(at(s.st, t) === "front" && at(s.base, t) !== s.main)) return null;
  return {
    ...s, // UNCHANGED <<work, queue, holder, main, grants, nAdvance, nFail, bad>>
    st: except(s.st, t, "testing"),
    base: except(s.base, t, s.main),
    tested: except(s.tested, t, false),
    upd: except(s.upd, t, at(s.upd, t) + 1),
  };
}

export function Conflict(k: QueueConst, s: QueueState, t: Ticket): QueueState | null {
  if (!(at(s.st, t) === "front" && at(s.base, t) !== s.main)) return null;
  return { ...s, ...Rework(k, s, t) }; // UNCHANGED <<base, tested, queue, main, grants, upd, nAdvance, nFail, bad>>
}

export function CiPass(_k: QueueConst, s: QueueState, t: Ticket): QueueState | null {
  if (!(at(s.st, t) === "testing")) return null;
  return { ...s, st: except(s.st, t, "front"), tested: except(s.tested, t, true) };
}

export function CiFail(k: QueueConst, s: QueueState, t: Ticket): QueueState | null {
  if (!(at(s.st, t) === "testing")) return null;
  return { ...s, ...Rework(k, s, t) }; // UNCHANGED <<base, tested, queue, main, grants, upd, nAdvance, nFail, bad>>
}

// The factory calls the merge on what it knows: tested, and up to date.
export function Request(_k: QueueConst, s: QueueState, t: Ticket): QueueState | null {
  if (!(at(s.st, t) === "front" && at(s.tested, t) && at(s.base, t) === s.main)) return null;
  return { ...s, st: except(s.st, t, "merging") };
}

export function Merged(k: QueueConst, s: QueueState, t: Ticket): QueueState | null {
  if (!(at(s.st, t) === "merging" && (!k.strictBase || at(s.base, t) === s.main))) return null;
  return {
    ...s, // UNCHANGED <<base, tested, work, queue, grants, upd, nAdvance, nFail>>
    st: except(s.st, t, "merged"),
    bad: s.bad || at(s.base, t) !== s.main,
    main: s.main + 1,
    ...Release(s, t),
  };
}

export function Refused(k: QueueConst, s: QueueState, t: Ticket): QueueState | null {
  if (!(at(s.st, t) === "merging" && k.strictBase && at(s.base, t) !== s.main)) return null;
  return { ...s, st: except(s.st, t, "front") };
}

// The merge call fails though main has not moved. t still holds the slot.
export function Failed(k: QueueConst, s: QueueState, t: Ticket): QueueState | null {
  if (!(at(s.st, t) === "merging" && s.nFail < k.maxFail)) return null;
  return { ...s, nFail: s.nFail + 1, st: except(s.st, t, "front") };
}

// t leaves the line or the front and will come back.
export function Leave(k: QueueConst, s: QueueState, t: Ticket): QueueState | null {
  const st = at(s.st, t);
  if (!(st === "queued" || st === "front" || st === "testing")) return null;
  return { ...s, queue: Without(s.queue, t), ...Rework(k, s, t) }; // UNCHANGED <<base, tested, main, grants, upd, nAdvance, nFail, bad>>
}

// Someone outside the factory merges into main.
export function Outside(k: QueueConst, s: QueueState): QueueState | null {
  if (!(s.nAdvance < k.maxAdvance)) return null;
  return { ...s, nAdvance: s.nAdvance + 1, main: s.main + 1 };
}

// t stops for good. From a merge call, only by the call's own answer.
export function Stop(_k: QueueConst, s: QueueState, t: Ticket): QueueState | null {
  const st = at(s.st, t);
  if (!(st === "work" || st === "queued" || st === "front" || st === "testing" || st === "merging")) return null;
  return { ...s, st: except(s.st, t, "parked"), queue: Without(s.queue, t), ...Release(s, t) };
}
