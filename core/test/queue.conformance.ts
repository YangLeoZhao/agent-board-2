// core/queue.ts against TLC's state graphs of the three conformance configs:
// core/test/Queue.conf.cfg, Queue.noslot-nostrict.conf.cfg for the branches
// that only UseSlot = FALSE and StrictBase = FALSE reach, and
// Queue.3t-noslot-strict.conf.cfg for queue order and the switches apart.
// Needs the graphs:
// scripts/tlc-graph.sh Queue core/test/<config>
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import * as Q from "../queue.ts";
import type { QueueConst, QueueState, St, Ticket } from "../queue.ts";
import { canon, conform, explain, type Action, type Report } from "./conform.ts";
import { graphExists, readGraph } from "./graph.ts";
import { bool, fnByName, mvName, num, parseValue, seqItems, setItems, str, type TlaState, type TlaValue } from "./tla.ts";

const root = new URL("../../", import.meta.url);
const VARS = ["bad", "base", "grants", "holder", "main", "nAdvance", "nFail", "queue", "st", "tested", "upd", "work"];

type Impl = Omit<typeof Q, "Init" | "nextHolder">;
type ByTicket = "Grant" | "Update" | "Conflict" | "CiPass" | "CiFail" | "Request" | "Merged" | "Refused" | "Failed" | "Leave" | "Stop";
const BY_TICKET: readonly ByTicket[] = ["Grant", "Update", "Conflict", "CiPass", "CiFail", "Request", "Merged", "Refused", "Failed", "Leave", "Stop"];

function model(name: string) {
  const graph = new URL(`.tlc/graph/${name}.dot`, root).pathname;
  // The constants, read from the cfg so the two cannot drift.
  const cfg = new Map<string, TlaValue>();
  for (const m of readFileSync(new URL(`core/test/${name}.cfg`, root), "utf8").matchAll(/^ +(\w+) = (.+)$/gm))
    cfg.set(m[1]!, parseValue(m[2]!));
  const K: QueueConst = {
    tickets: setItems(cfg.get("Tickets")).map(mvName),
    maxWork: num(cfg.get("MaxWork")),
    maxAdvance: num(cfg.get("MaxAdvance")),
    maxFail: num(cfg.get("MaxFail")),
    useSlot: bool(cfg.get("UseSlot")),
    strictBase: bool(cfg.get("StrictBase")),
  };
  const none = mvName(cfg.get("None"));
  const MAIN = Array.from({ length: K.tickets.length + K.maxAdvance + 1 }, (_, i) => i); // 0..MaxMain

  const decode = (v: TlaState): QueueState => {
    expect([...v.keys()].sort()).toEqual(VARS);
    const holder = mvName(v.get("holder"));
    return {
      st: fnByName(v.get("st"), (x) => str(x) as St),
      base: fnByName(v.get("base"), num),
      tested: fnByName(v.get("tested"), bool),
      work: fnByName(v.get("work"), num),
      queue: seqItems(v.get("queue")).map(mvName),
      holder: holder === none ? null : holder,
      main: num(v.get("main")),
      grants: fnByName(v.get("grants"), num),
      upd: fnByName(v.get("upd"), num),
      nAdvance: num(v.get("nAdvance")),
      nFail: num(v.get("nFail")),
      bad: bool(v.get("bad")),
    };
  };

  const table = (impl: Impl): Action<QueueState>[] => [
    { name: "Ready", params: [K.tickets, MAIN], fn: (s: QueueState, t: Ticket, b: number) => impl.Ready(K, s, t, b) },
    ...BY_TICKET.map((a) => ({ name: a, params: [K.tickets], fn: (s: QueueState, t: Ticket) => impl[a](K, s, t) })),
    { name: "Outside", params: [], fn: (s: QueueState) => impl.Outside(K, s) },
  ];

  // One walk of the graph checks the real code and every mutant named for it.
  let run: Promise<Report> | undefined;
  const report = (): Promise<Report> => (run ??= conform({
    graph, decode, actions: table(Q), init: [Q.Init(K)], stutter: ["Done"],
    mutants: MUTANTS.filter((x) => x.on === name)
      .flatMap((x) => table(x.impl).filter((a) => a.name === x.action).map((action) => ({ name: x.name, action }))),
  }));

  return { name, graph, K, decode, table, report };
}

const STRICT = model("Queue.conf");
const LOOSE = model("Queue.noslot-nostrict.conf");
const THREE = model("Queue.3t-noslot-strict.conf");

// Deliberate mistakes. The check must report each one, on the graph named.
const MUTANTS: { name: string; action: string; on: string; impl: Impl }[] = [
  {
    name: "Grant ignores holder",
    action: "Grant",
    on: STRICT.name,
    impl: { ...Q, Grant: (k, s, t) => { const n = Q.Grant(k, { ...s, holder: null }, t); return n && { ...n, holder: t }; } },
  },
  {
    name: "Merged leaves bad unchanged",
    action: "Merged",
    on: LOOSE.name,
    impl: { ...Q, Merged: (k, s, t) => { const n = Q.Merged(k, s, t); return n && { ...n, bad: s.bad }; } },
  },
  {
    name: "Refused without the StrictBase guard",
    action: "Refused",
    on: LOOSE.name,
    impl: { ...Q, Refused: (k, s, t) => Q.Refused({ ...k, strictBase: true }, s, t) },
  },
];

describe.each([
  [STRICT, []],
  [LOOSE, ["Refused"]], // its guard needs StrictBase
  [THREE, ["Outside", "Failed"]], // their bounds are 0
])("Queue conformance on $name", (m, never: string[]) => {
  test("the graph exists", () => {
    expect(graphExists(m.graph), `missing ${m.graph}: run scripts/tlc-graph.sh Queue core/test/${m.name}.cfg`).toBe(true);
  });

  test("core/queue.ts makes exactly the transitions of TLC's graph", async () => {
    const r = await m.report();
    const mb = Math.round(process.resourceUsage().maxRSS / 1024);
    console.log(`${m.name}: ${r.states} states, ${r.edges} edges, ${r.ms} ms, peak RSS ${mb} MB, labels ${JSON.stringify(r.labels)}`);
    expect(r.failures.map(explain)).toEqual([]);
    expect(r.states).toBeGreaterThan(0);
    expect(r.distinct).toBe(r.states); // every variable is kept: nothing is grouped
    const fired = m.table(Q).map((a) => a.name).filter((a) => !never.includes(a));
    expect(Object.keys(r.labels).sort()).toEqual([...fired, "Done"].sort());
    expect(r.bounded).toEqual({});
  });

  for (const x of MUTANTS.filter((x) => x.on === m.name))
    test(`the check reports a mutant: ${x.name}`, async () => {
      const failures = (await m.report()).mutants[x.name] ?? [];
      expect(failures.length).toBeGreaterThan(0);
      const f = failures[0]!;
      console.log(`${x.name}:\n${explain(f)}`);
      expect(f.action).toBe(x.action);
      expect(f.state).toMatch(/^-?\d+$/);
      expect(failures.every((y) => y.action === x.action)).toBe(true);
    });
});

test("nextHolder picks exactly the ticket the code's Grant enables, on every state of Queue.conf", async () => {
  const { K, graph, decode } = STRICT;
  expect(K.useSlot).toBe(true); // nextHolder is the rule with the slot
  let states = 0, granted = 0;
  const wrong: string[] = [];
  for await (const item of readGraph(graph)) {
    if (item.kind !== "state") continue;
    states++;
    const s = decode(item.vars);
    const grant = K.tickets.filter((t) => Q.Grant(K, s, t) !== null);
    const next = Q.nextHolder(s.queue, s.holder);
    granted += grant.length;
    if (canon(grant) !== canon(next === null ? [] : [next]) && wrong.length < 5)
      wrong.push(`state ${item.id}: Grant ${canon(grant)}, nextHolder ${next}: ${canon(s)}`);
  }
  expect(wrong).toEqual([]);
  expect(states).toBeGreaterThan(0);
  expect(granted).toBeGreaterThan(0);
});
