// core/lease.ts against TLC's state graphs of spec/Lease.cfg and spec/Lease.can.cfg (one job
// only one runner may take, #337). Needs the graphs: scripts/tlc-graph.sh Lease spec/<config>
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import * as L from "../lease.ts";
import type { LeaseConst, LeaseState, Msg, Out } from "../lease.ts";
import { conform, explain, type Action, type Report } from "./conform.ts";
import { graphExists } from "./graph.ts";
import { bool, fnByName, mvName, num, parseValue, recField, setItems, str, type TlaState, type TlaValue } from "./tla.ts";

const root = new URL("../../", import.meta.url);
const VARS = ["gen", "holder", "net", "next", "paused", "rjob", "rtok", "st", "stale", "tok"];
// Model-only: nTrip bounds how often TLC lets the environment Trip (#259); the code has no such count.
const COUNTERS = ["nTrip"];
const orNull = (none: string) => (v: TlaValue) => (mvName(v) === none ? null : mvName(v));
type Impl = Pick<typeof L, "Lease" | "Finish" | "Crash" | "LeaseLost" | "Expire" | "Cancel" | "Deliver" | "Trip" | "Ack">;

function model(name: string) {
  const graph = new URL(`.tlc/graph/${name}.dot`, root).pathname;
  // The constants, read from the cfg so the two cannot drift.
  const cfg = new Map<string, TlaValue>();
  for (const m of readFileSync(new URL(`spec/${name}.cfg`, root), "utf8").matchAll(/^ +(\w+) = (.+)$/gm))
    cfg.set(m[1]!, parseValue(m[2]!));
  const K: LeaseConst = {
    jobs: setItems(cfg.get("Jobs")).map(mvName),
    runners: setItems(cfg.get("Runners")).map(mvName),
    maxGen: num(cfg.get("MaxGen")),
    fenced: bool(cfg.get("Fenced")),
    picky: setItems(cfg.get("Picky")).map(mvName),
    picker: setItems(cfg.get("Picker")).map(mvName),
  };
  const noJob = mvName(cfg.get("NoJob"));
  const noRunner = mvName(cfg.get("NoRunner"));
  const maxTrip = num(cfg.get("MaxTrip"));

  const decode = (v: TlaState): LeaseState => {
  expect([...v.keys()].sort()).toEqual(VARS);
  return {
    st: fnByName(v.get("st"), (x) => str(x) as L.JobSt),
    gen: fnByName(v.get("gen"), num),
    tok: fnByName(v.get("tok"), num),
    holder: fnByName(v.get("holder"), orNull(noRunner)),
    next: num(v.get("next")),
    rjob: fnByName(v.get("rjob"), orNull(noJob)),
    rtok: fnByName(v.get("rtok"), num),
    paused: fnByName(v.get("paused"), bool),
    net: setItems(v.get("net"))
      .map((m): Msg => ({ job: mvName(recField(m, "job")), tok: num(recField(m, "tok")), out: str(recField(m, "out")) as Out }))
      .sort(L.msgOrder),
    stale: bool(v.get("stale")),
  };
  };

  const table = (impl: Impl): Action<LeaseState>[] => [
    { name: "Lease", params: [K.runners, K.jobs], fn: (s: LeaseState, r: string, j: string) => impl.Lease(K, s, r, j) },
    { name: "Finish", params: [K.runners, L.OUTS], fn: (s: LeaseState, r: string, o: Out) => impl.Finish(K, s, r, o) },
    { name: "Crash", params: [K.runners], fn: (s: LeaseState, r: string) => impl.Crash(K, s, r) },
    { name: "LeaseLost", params: [K.runners], fn: (s: LeaseState, r: string) => impl.LeaseLost(K, s, r) },
    { name: "Expire", params: [K.jobs], fn: (s: LeaseState, j: string) => impl.Expire(K, s, j) },
    { name: "Cancel", params: [K.jobs], fn: (s: LeaseState, j: string) => impl.Cancel(K, s, j) },
    { name: "Deliver", params: [L.msgs(K)], fn: (s: LeaseState, m: Msg) => impl.Deliver(K, s, m) },
    { name: "Trip", params: [K.runners], fn: (s: LeaseState, r: string) => impl.Trip(K, s, r), bound: (v) => num(v.get("nTrip")) < maxTrip },
    { name: "Ack", params: [K.runners], fn: (s: LeaseState, r: string) => impl.Ack(K, s, r) },
  ];

  // One walk of the graph checks the real code and every mutant named for it.
  let run: Promise<Report> | undefined;
  const report = (): Promise<Report> => (run ??= conform({
    graph, decode, actions: table(L), init: [L.Init(K)], ignore: COUNTERS, stutter: ["Done"],
    mutants: MUTANTS.filter((x) => x.on === name)
      .flatMap((x) => table(x.impl).filter((a) => a.name === x.action).map((action) => ({ name: x.name, action }))),
  }));

  return { name, graph, report };
}

// Deliberate mistakes. The check must report each one, on the graph named.
const MUTANTS: { name: string; action: string; on: string; impl: Impl }[] = [
  {
    name: "Lease to a runner that may not take the job (#337)",
    action: "Lease",
    on: "Lease.can",
    impl: { ...L, Lease: (k, s, r, j) => L.Lease({ ...k, picky: [] }, s, r, j) },
  },
  {
    name: "Deliver without the token check",
    on: "Lease",
    action: "Deliver",
    impl: { ...L, Deliver: (k, s, m) => L.Deliver({ ...k, fenced: false }, s, m) },
  },
  {
    name: "Cancel also parks a succeeded job (an added transition)",
    on: "Lease",
    action: "Cancel",
    impl: { ...L, Cancel: (k, s, j) => (s.st[j] === "succeeded" ? { ...s, st: { ...s.st, [j]: "parked" } } : L.Cancel(k, s, j)) },
  },
  {
    name: "Expire leaves the holder set (a wrong field)",
    on: "Lease",
    action: "Expire",
    impl: { ...L, Expire: (k, s, j) => { const n = L.Expire(k, s, j); return n && { ...n, holder: s.holder }; } },
  },
  {
    name: "Trip also takes the runner's job away (a wrong field)",
    on: "Lease",
    action: "Trip",
    impl: { ...L, Trip: (k, s, r) => { const n = L.Trip(k, s, r); return n && { ...n, rjob: { ...n.rjob, [r]: null } }; } },
  },
];

describe.each([model("Lease"), model("Lease.can")])("Lease conformance on $name", (m) => {
  test("the graph exists", () => {
    expect(graphExists(m.graph), `missing ${m.graph}: run scripts/tlc-graph.sh Lease spec/${m.name}.cfg`).toBe(true);
  });

  test("core/lease.ts makes exactly the transitions of TLC's graph", async () => {
    const r = await m.report();
    const mb = Math.round(process.resourceUsage().maxRSS / 1024);
    console.log(`${m.name}: ${r.states} states, ${r.distinct} distinct without nTrip, ${r.edges} edges, ${r.ms} ms, peak RSS ${mb} MB, labels ${JSON.stringify(r.labels)}`);
    expect(r.failures.map(explain)).toEqual([]);
    expect(r.states).toBeGreaterThan(0);
    // nTrip is Lease's one model-only variable: dropping it merges states, and its bound is reached.
    expect(r.distinct).toBeLessThan(r.states);
    expect(r.bounded.Trip).toBeGreaterThan(0);
    expect(Object.keys(r.labels).sort()).toEqual(["Ack", "Cancel", "Crash", "Deliver", "Done", "Expire", "Finish", "Lease", "LeaseLost", "Trip"]);
    expect(r.labels).not.toHaveProperty("Next");
  });

  for (const x of MUTANTS.filter((x) => x.on === m.name))
    test(`the check reports a mutant: ${x.name}`, async () => {
      const failures = (await m.report()).mutants[x.name] ?? [];
      expect(failures.length).toBeGreaterThan(0);
      const f = failures[0]!;
      console.log(`${x.name}:\n${explain(f)}`);
      expect(f.action).toBe(x.action);
      expect(f.state).toMatch(/^-?\d+$/);
      expect(explain(f)).toContain(`${x.action} differs at state ${f.state}: {`);
      expect(failures.every((y) => y.action === x.action)).toBe(true);
    });
});
