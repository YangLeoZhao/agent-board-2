// spec/Order.tla, action for action: tickets that come after other tickets.
// Each action is a pure function from a state and its arguments to the next
// state, or null when its guard is false, as in core/queue.ts. The state is all
// three of the spec's variables, so conformance compares it exactly. A set of
// tickets is an array in ascending order.
//
// The rules the server asks are nameable, unmerged, ready and blockers. They
// read only st and after, and take a ticket missing from st for one that has
// not merged.

export type Ticket = number; // a ticket's number: 1..N, as they are filed
export type St = "none" | "idle" | "wait" | "work" | "hold" | "parked" | "archived" | "merged";

export interface OrderConst {
  readonly n: number; // the tickets are 1..n
}

export interface OrderState {
  readonly st: Readonly<Record<Ticket, St>>;
  readonly after: Readonly<Record<Ticket, readonly Ticket[]>>; // the tickets each names, ascending
  readonly told: Readonly<Record<Ticket, boolean>>; // the alarm that it is blocked is raised
}

// What the rules read.
export type Names = Pick<OrderState, "st" | "after">;

// Only the owner moves a ticket on from these; the door closes a parked one (Supersede).
const OWNER_MOVES: ReadonlySet<St> = new Set(["idle", "hold", "parked", "archived"]);

function at<V>(f: Readonly<Record<Ticket, V>>, t: Ticket): V {
  const v = f[t];
  if (v === undefined) throw new Error(`ticket ${t} is not in the state`);
  return v;
}

function except<V>(f: Readonly<Record<Ticket, V>>, t: Ticket, v: V): Readonly<Record<Ticket, V>> {
  at(f, t);
  return { ...f, [t]: v };
}

const tickets = (k: OrderConst): Ticket[] => Array.from({ length: k.n }, (_, i) => i + 1);

export function Init(k: OrderConst): OrderState {
  const all = <V>(v: V) => Object.fromEntries(tickets(k).map((t) => [t, v])) as Record<Ticket, V>;
  return { st: all<St>("none"), after: all<readonly Ticket[]>([]), told: all(false) };
}

// Nameable(t): what t may name when it is filed and at every edit. Ticket numbers,
// each once and ascending, all below t.
export function nameable(t: Ticket, named: readonly Ticket[]): boolean {
  return named.every((d, i) => Number.isInteger(d) && d >= 1 && d < t && (i === 0 || named[i - 1]! < d));
}

// The tickets t names that have not merged.
export function unmerged(s: Names, t: Ticket): Ticket[] {
  return at(s.after, t).filter((d) => s.st[d] !== "merged");
}

// Ready(t): all t names have merged.
export function ready(s: Names, t: Ticket): boolean {
  return unmerged(s, t).length === 0;
}

// Blockers(t): of all t waits for, and what those wait for in turn, the ones only
// the owner moves, ascending. Each ticket is looked at once.
export function blockers(s: Names, t: Ticket): Ticket[] {
  const seen = new Set<Ticket>();
  const todo = [...at(s.after, t)];
  const out: Ticket[] = [];
  for (let d = todo.pop(); d !== undefined; d = todo.pop()) {
    if (seen.has(d)) continue;
    seen.add(d);
    const st = s.st[d];
    if (st !== undefined && OWNER_MOVES.has(st)) out.push(d);
    todo.push(...(s.after[d] ?? []));
  }
  return out.sort((a, b) => a - b);
}

// Blocked(t): t waits, and something it waits for only the owner moves.
function blocked(s: Names, t: Ticket): boolean {
  return at(s.st, t) === "wait" && blockers(s, t).length > 0;
}

function move(s: OrderState, t: Ticket, from: readonly St[], to: St): OrderState | null {
  if (!from.includes(at(s.st, t))) return null;
  return { ...s, st: except(s.st, t, to) }; // UNCHANGED <<after, told>>
}

// The owner.

// The owner files the next ticket, naming earlier ones.
export function File(_k: OrderConst, s: OrderState, t: Ticket, named: readonly Ticket[]): OrderState | null {
  if (!(at(s.st, t) === "none" && (t === 1 || at(s.st, t - 1) !== "none") && nameable(t, named))) return null;
  return { ...s, st: except(s.st, t, "idle"), after: except(s.after, t, [...named]) }; // UNCHANGED told
}

export function Approve(_k: OrderConst, s: OrderState, t: Ticket): OrderState | null {
  return move(s, t, ["idle", "hold", "parked"], "wait");
}

// An edit of the list takes the approval back: an idle or parked ticket stays, any other holds.
export function Edit(_k: OrderConst, s: OrderState, t: Ticket, named: readonly Ticket[]): OrderState | null {
  const st = at(s.st, t);
  if (!(["idle", "wait", "work", "hold", "parked"].includes(st) && nameable(t, named))) return null;
  const to = st === "idle" || st === "parked" ? st : "hold";
  return { ...s, st: except(s.st, t, to), after: except(s.after, t, [...named]) }; // UNCHANGED told
}

export function Stop(_k: OrderConst, s: OrderState, t: Ticket): OrderState | null {
  return move(s, t, ["wait", "work"], "hold");
}

export function Archive(_k: OrderConst, s: OrderState, t: Ticket): OrderState | null {
  return move(s, t, ["idle", "hold", "parked"], "archived");
}

// The factory.

// The lease of a waiting ticket's job, once all it names have merged.
export function Start(_k: OrderConst, s: OrderState, t: Ticket): OrderState | null {
  return ready(s, t) ? move(s, t, ["wait"], "work") : null;
}

export function Merge(_k: OrderConst, s: OrderState, t: Ticket): OrderState | null {
  return move(s, t, ["work"], "merged");
}

export function Park(_k: OrderConst, s: OrderState, t: Ticket): OrderState | null {
  return move(s, t, ["work"], "parked");
}

// The door.

// The door closes a parked ticket once a later one, its fix, has merged: for the
// order it has merged. Only one all of whose names have merged.
export function Supersede(k: OrderConst, s: OrderState, t: Ticket): OrderState | null {
  if (!(ready(s, t) && tickets(k).some((c) => c > t && s.st[c] === "merged"))) return null;
  return move(s, t, ["parked"], "merged");
}

// The alarm follows Blocked: raised while t is blocked, lowered once it is not.
export function Tell(_k: OrderConst, s: OrderState, t: Ticket): OrderState | null {
  const b = blocked(s, t);
  if (at(s.told, t) === b) return null;
  return { ...s, told: except(s.told, t, b) }; // UNCHANGED <<st, after>>
}
