// core/lease.ts against TLC's state graph of spec/Lease.cfg.
// Needs the graph: scripts/tlc-graph.sh Lease spec/Lease.cfg
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import * as L from "../lease.ts";
import type { LeaseConst, LeaseState, Msg, Out } from "../lease.ts";
import { conform, explain, type Action, type Report } from "./conform.ts";
import { graphExists } from "./graph.ts";
import { bool, fnByName, mvName, num, parseValue, recField, setItems, str, type TlaState, type TlaValue } from "./tla.ts";

const root = new URL("../../", import.meta.url);
const graph = new URL(".tlc/graph/Lease.dot", root).pathname;

// The constants, read from the cfg so the two cannot drift.
const cfg = new Map<string, TlaValue>();
for (const m of readFileSync(new URL("spec/Lease.cfg", root), "utf8").matchAll(/^ +(\w+) = (.+)$/gm))
  cfg.set(m[1]!, parseValue(m[2]!));
const K: LeaseConst = {
  jobs: setItems(cfg.get("Jobs")).map(mvName),
  runners: setItems(cfg.get("Runners")).map(mvName),
  maxGen: num(cfg.get("MaxGen")),
  fenced: bool(cfg.get("Fenced")),
};
const noJob = mvName(cfg.get("NoJob"));
const noRunner = mvName(cfg.get("NoRunner"));

const VARS = ["gen", "holder", "net", "next", "paused", "rjob", "rtok", "st", "stale", "tok"];
// Model-only: nTrip bounds how often TLC lets the environment Trip (#259); the code has no such count.
const COUNTERS = ["nTrip"];
const maxTrip = num(cfg.get("MaxTrip"));
const orNull = (none: string) => (v: TlaValue) => (mvName(v) === none ? null : mvName(v));

function decode(v: TlaState): LeaseState {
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
}

type Impl = Pick<typeof L, "Lease" | "Finish" | "Crash" | "LeaseLost" | "Expire" | "Cancel" | "Deliver" | "Trip" | "Ack">;

function table(impl: Impl): Action<LeaseState>[] {
  return [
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
}

const check = (impl: Impl): Promise<Report> =>
  conform({ graph, decode, actions: table(impl), init: [L.Init(K)], ignore: COUNTERS, stutter: ["Done"] });

// Deliberate mistakes. The check must report each one.
const MUTANTS: { name: string; action: string; impl: Impl }[] = [
  {
    name: "Deliver without the token check",
    action: "Deliver",
    impl: { ...L, Deliver: (k, s, m) => L.Deliver({ ...k, fenced: false }, s, m) },
  },
  {
    name: "Cancel also parks a succeeded job (an added transition)",
    action: "Cancel",
    impl: {
      ...L,
      Cancel: (k, s, j) =>
        s.st[j] === "succeeded" ? { ...s, st: { ...s.st, [j]: "parked" } } : L.Cancel(k, s, j),
    },
  },
  {
    name: "Expire leaves the holder set (a wrong field)",
    action: "Expire",
    impl: {
      ...L,
      Expire: (k, s, j) => {
        const n = L.Expire(k, s, j);
        return n && { ...n, holder: s.holder };
      },
    },
  },
  {
    name: "Trip also takes the runner's job away (a wrong field)",
    action: "Trip",
    impl: {
      ...L,
      Trip: (k, s, r) => {
        const n = L.Trip(k, s, r);
        return n && { ...n, rjob: { ...n.rjob, [r]: null } };
      },
    },
  },
];

describe("Lease conformance", () => {
  test("the graph exists", () => {
    expect(graphExists(graph), `missing ${graph}: run scripts/tlc-graph.sh Lease spec/Lease.cfg`).toBe(true);
  });

  test("core/lease.ts makes exactly the transitions of TLC's graph", async () => {
    const r = await check(L);
    const mb = Math.round(process.resourceUsage().maxRSS / 1024);
    console.log(`Lease: ${r.states} states, ${r.distinct} distinct without nTrip, ${r.edges} edges, ${r.ms} ms, peak RSS ${mb} MB, labels ${JSON.stringify(r.labels)}`);
    expect(r.failures.map(explain)).toEqual([]);
    expect(r.states).toBeGreaterThan(0);
    // nTrip is Lease's one model-only variable: dropping it merges states, and its bound is reached.
    expect(r.distinct).toBeLessThan(r.states);
    expect(r.bounded.Trip).toBeGreaterThan(0);
    expect(Object.keys(r.labels).sort()).toEqual(["Ack", "Cancel", "Crash", "Deliver", "Done", "Expire", "Finish", "Lease", "LeaseLost", "Trip"]);
    expect(r.labels).not.toHaveProperty("Next");
  });

  for (const m of MUTANTS)
    test(`the check reports a mutant: ${m.name}`, async () => {
      const r = await check(m.impl);
      expect(r.failures.length).toBeGreaterThan(0);
      const f = r.failures[0]!;
      console.log(`${m.name}:\n${explain(f)}`);
      expect(f.action).toBe(m.action);
      expect(f.state).toMatch(/^-?\d+$/);
      expect(explain(f)).toContain(`${m.action} differs at state ${f.state}: {`);
      expect(r.failures.every((x) => x.action === m.action)).toBe(true);
    });
});
