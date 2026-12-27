// Tickets that come after other tickets (spec/Order.tla), as the server reads them: what a waiting build still waits
// for, the row's wait, and what the alarm `after` asks (server/faults.ts). Pure functions of an Order, but `readOrder`.
import { blockers, unmerged, type Names, type St } from "../core/order.ts";
import { orderOf, type Waiting } from "../core/step.ts";
import type { TicketId, TicketRow } from "../core/types.ts";
import type { Sql } from "./sql.ts";
import { UNSETTLED, byId, factoryRow } from "./store.ts";

export interface Order {
  readonly tickets: Readonly<Record<TicketId, TicketRow>>; // the live tickets that have a list, and all their lists name
  readonly names: Names; // orderOf of them, main as last read
}

export const NO_ORDER: Order = { tickets: {}, names: { st: {}, after: {} } };

// The live tickets that have a list, through the index `unsettled`, and, only if there are any, the tickets they name,
// next and further back, one query a level: an idle or archived ticket in between has a list of its own, and `blockers`
// follows it. Not behind a merged ticket: all it named merged before it, so nothing there blocks.
export function readOrder(db: Sql): Order {
  const live = byId<TicketRow>(db, "tickets", `id IN (SELECT id FROM tickets WHERE ${UNSETTLED}) AND "after" != '[]'`);
  if (Object.keys(live).length === 0) return NO_ORDER;
  const tickets: Record<TicketId, TicketRow> = { ...live };
  for (let read = Object.values(live); read.length > 0;) {
    const named = [...new Set(read.filter((t) => t.phase !== "merged").flatMap((t) => t.after))].filter((id) => tickets[id] === undefined);
    read = named.length === 0 ? [] : Object.values(byId<TicketRow>(db, "tickets", "id IN (SELECT value FROM json_each(?))", [JSON.stringify(named)]));
    for (const t of read) tickets[t.id] = t;
  }
  return { tickets, names: orderOf(tickets, factoryRow(db).main_sha) };
}

const listed = (o: Order, id: TicketId): boolean => o.names.after[id] !== undefined;

// The tickets it names that have not merged, as main was last read.
export const waitsFor = (o: Order, id: TicketId): TicketId[] => (listed(o, id) ? unmerged(o.names, id) : []);

// Of all it waits for, next or further back, those only the owner moves.
export const blockedBy = (o: Order, id: TicketId): TicketId[] => (listed(o, id) ? blockers(o.names, id) : []);

// Whether all it names have merged, as main was last read: `step` would lease its build.
export const couldStart = (o: Order, id: TicketId): boolean => waitsFor(o, id).length === 0;

// The builds that wait for tickets, ascending.
export const waiting = (o: Order): TicketId[] =>
  Object.values(o.tickets).filter((t) => t.phase === "build" && !couldStart(o, t.id)).map((t) => t.id).sort((a, b) => a - b);

// The row says merged, and main as last read is still the one before that merge.
export const unseen = (o: Order, id: TicketId): boolean => o.tickets[id]?.phase === "merged" && o.names.st[id] !== "merged";

// How a ticket only the owner moves stands, in the words of a row.
export const STANDS: Readonly<Partial<Record<St, string>>> = { idle: "not approved", hold: "on hold", parked: "parked", archived: "archived" };

// The wait of a build that waits for tickets: blocked, with those only the owner moves; else the tickets it waits for.
export function afterWait(o: Order, id: TicketId): Waiting | null {
  if (o.tickets[id]?.phase !== "build") return null;
  const on = waitsFor(o, id);
  if (on.length === 0) return null;
  const by = blockedBy(o, id);
  if (by.length > 0) return { on: "ticket:blocked", detail: by.map((d) => `T${d} ${STANDS[o.names.st[d]!]}`).join(", ") };
  return { on: "ticket:after", detail: on.map((d) => (unseen(o, d) ? `T${d} merged, main not read since` : `T${d}`)).join(", ") };
}
