// core/order.ts against TLC's state graph of core/test/Order.conf.cfg: three
// tickets, the whole graph, every variable kept.
// Needs the graph:
// scripts/tlc-graph.sh Order core/test/Order.conf.cfg
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import * as O from "../order.ts";
import type { OrderConst, OrderState, St, Ticket } from "../order.ts";
import { conform, explain, type Action, type Report } from "./conform.ts";
import { graphExists } from "./graph.ts";
import { bool, num, seqItems, setItems, str, type TlaState, type TlaValue } from "./tla.ts";

const root = new URL("../../", import.meta.url);
const NAME = "Order.conf";
const VARS = ["after", "st", "told"];

type Impl = Omit<typeof O, "Init" | "nameable" | "unmerged" | "ready" | "blockers">;
type ByTicket = "Approve" | "Stop" | "Archive" | "Start" | "Merge" | "Park" | "Supersede" | "Tell";
const BY_TICKET: readonly ByTicket[] = ["Approve", "Stop", "Archive", "Start", "Merge", "Park", "Supersede", "Tell"];

const graph = new URL(`.tlc/graph/${NAME}.dot`, root).pathname;
// N, read from the cfg so the two cannot drift.
const n = readFileSync(new URL(`core/test/${NAME}.cfg`, root), "utf8").match(/^ +N = (\d+)$/m);
const K: OrderConst = { n: Number(n![1]) };
const TICKETS: Ticket[] = Array.from({ length: K.n }, (_, i) => i + 1);
// Every set of tickets, ascending: the code must refuse those that are not earlier.
const SUBSETS: Ticket[][] = TICKETS.reduce<Ticket[][]>((acc, t) => acc.concat(acc.map((s) => [...s, t])), [[]]);

// A function on 1..N, which TLC prints as a tuple, as a record keyed by ticket.
function byTicket<T>(v: TlaValue | undefined, value: (x: TlaValue) => T): Record<Ticket, T> {
  const items = seqItems(v);
  expect(items.length).toBe(K.n);
  return Object.fromEntries(items.map((x, i) => [i + 1, value(x)]));
}

const decode = (v: TlaState): OrderState => {
  expect([...v.keys()].sort()).toEqual(VARS);
  return {
    st: byTicket(v.get("st"), (x) => str(x) as St),
    after: byTicket(v.get("after"), (x) => setItems(x).map(num).sort((a, b) => a - b)),
    told: byTicket(v.get("told"), bool),
  };
};

const table = (impl: Impl): Action<OrderState>[] => [
  { name: "File", params: [TICKETS, SUBSETS], fn: (s: OrderState, t: Ticket, a: Ticket[]) => impl.File(K, s, t, a) },
  { name: "Edit", params: [TICKETS, SUBSETS], fn: (s: OrderState, t: Ticket, a: Ticket[]) => impl.Edit(K, s, t, a) },
  ...BY_TICKET.map((a) => ({ name: a, params: [TICKETS], fn: (s: OrderState, t: Ticket) => impl[a](K, s, t) })),
];

// Deliberate mistakes. The check must report each one.
const MUTANTS: { name: string; action: string; impl: Impl }[] = [
  {
    name: "Start looks at the first name only",
    action: "Start",
    impl: {
      ...O,
      Start: (k, s, t) => {
        const next = O.Start(k, { ...s, after: { ...s.after, [t]: s.after[t]!.slice(0, 1) } }, t);
        return next && { ...next, after: s.after };
      },
    },
  },
  {
    name: "Tell looks no further than the names",
    action: "Tell",
    impl: {
      ...O,
      Tell: (k, s, t) => {
        const direct = Object.fromEntries(TICKETS.map((d) => [d, d === t ? s.after[d]! : []]));
        const next = O.Tell(k, { ...s, after: direct }, t);
        return next && { ...next, after: s.after };
      },
    },
  },
  {
    name: "Supersede closes without a later merged ticket",
    action: "Supersede",
    impl: {
      ...O,
      Supersede: (k, s, t) => {
        // A ticket past the last has merged: every ticket has a later merged one.
        const next = O.Supersede({ n: k.n + 1 }, { ...s, st: { ...s.st, [k.n + 1]: "merged" } }, t);
        return next && { ...next, st: { ...s.st, [t]: next.st[t]! } };
      },
    },
  },
  {
    name: "Supersede does not look at what the ticket names",
    action: "Supersede",
    impl: {
      ...O,
      Supersede: (k, s, t) => {
        const next = O.Supersede(k, { ...s, after: { ...s.after, [t]: [] } }, t);
        return next && { ...next, after: s.after };
      },
    },
  },
];

// One walk of the graph checks the real code and every mutant.
let run: Promise<Report> | undefined;
const report = (): Promise<Report> => (run ??= conform({
  graph, decode, actions: table(O), init: [O.Init(K)], stutter: ["Done"],
  mutants: MUTANTS.flatMap((x) => table(x.impl).filter((a) => a.name === x.action).map((action) => ({ name: x.name, action }))),
}));

describe(`Order conformance on ${NAME}`, () => {
  test("the graph exists", () => {
    expect(graphExists(graph), `missing ${graph}: run scripts/tlc-graph.sh Order core/test/${NAME}.cfg`).toBe(true);
  });

  test("core/order.ts makes exactly the transitions of TLC's graph", async () => {
    const r = await report();
    const mb = Math.round(process.resourceUsage().maxRSS / 1024);
    console.log(`${NAME}: ${r.states} states, ${r.edges} edges, ${r.ms} ms, peak RSS ${mb} MB, labels ${JSON.stringify(r.labels)}`);
    expect(r.failures.map(explain)).toEqual([]);
    expect(r.states).toBeGreaterThan(0);
    expect(r.distinct).toBe(r.states); // every variable is kept: nothing is grouped
    expect(Object.keys(r.labels).sort()).toEqual([...table(O).map((a) => a.name), "Done"].sort());
    expect(r.bounded).toEqual({});
  });

  for (const x of MUTANTS)
    test(`the check reports a mutant: ${x.name}`, async () => {
      const failures = (await report()).mutants[x.name] ?? [];
      expect(failures.length).toBeGreaterThan(0);
      console.log(`${x.name}:\n${explain(failures[0]!)}`);
    });
});
