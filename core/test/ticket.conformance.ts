// core/ticket.ts against TLC's state graphs of five configurations:
//   Ticket.conf      one approval, one rework, every other bound at 1
//   Ticket.reapprove two approvals: Approve again from hold and parked, after
//                    a review, with budgets spent and a closed PR. One approval
//                    never reaches those, so a wrong Approve would pass.
//   Ticket.budgets   MaxWork 2, MaxEnv 3: a count told from a constant, one budget from the other.
//   Ticket.machine.conf  a ticket born approved, and one machine retry.
//   Ticket.seats.conf    two seats, one of them outside the factory, and one change of the seats required.
// Needs the graphs: scripts/tlc-graph.sh Ticket core/test/<name>.cfg
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import * as T from "../ticket.ts";
import type { CiResult, Head, MergeRec, TicketState, UpdateOutcome } from "../ticket.ts";
import { conform, explain, type Action, type Report } from "./conform.ts";
import { graphExists } from "./graph.ts";
import { bool, mvName, num, parseValue, recField, setItems, str, type TlaState, type TlaValue } from "./tla.ts";

const root = new URL("../../", import.meta.url);

// Model-only: they bound TLC's search and the code has none of them.
const COUNTERS = ["nRetry", "nEdit", "nStop", "nHalt", "nPush", "nAdvance", "nClose", "nRed", "nRevoke", "nSeat"];
const KEPT = [
  "approved", "breach", "ci", "ciRetried", "envs", "fresh", "halted", "job", "jobFresh", "mrec", "nApprove", "need", "open", "ownerLane",
  "ownerOk", "phase", "pinned", "pr", "revAt", "slot", "specOk", "upToDate", "work", "yes",
];

// A set of seats, in the order of core/ticket.ts SEATS.
const seats = (v: TlaValue | undefined): readonly T.Seat[] => {
  const xs = setItems(v).map(mvName);
  return T.SEATS.filter((r) => xs.includes(r));
};

class Config {
  readonly graph: string;
  readonly name: string;
  readonly cfg = new Map<string, TlaValue>(); // the constants, read from the cfg so the two cannot drift
  constructor(name: string) {
    this.name = name;
    this.graph = new URL(`.tlc/graph/${name}.dot`, root).pathname;
    for (const m of readFileSync(new URL(`core/test/${name}.cfg`, root), "utf8").matchAll(/^ +(\w+) = (.+)$/gm))
      this.cfg.set(m[1]!, parseValue(m[2]!));
    for (const flag of ["StrictBase", "PinnedMerge", "HaltGates", "RetryGuard", "AllSeats"]) expect(bool(this.cfg.get(flag)), flag).toBe(true);
  }
  K(name: string): number {
    return num(this.cfg.get(name));
  }
  // The guard a model-only counter adds: counter < its bound.
  under(counter: string, max: string): (v: TlaState) => boolean {
    const n = this.K(max);
    return (v) => num(v.get(counter)) < n;
  }
  // Plain checks, not expect: decode runs twice on each of 702,160 states.
  decode = (v: TlaState): TicketState => {
    const keys = [...v.keys()].sort().join();
    if (keys !== KEPT.join()) throw new Error(`Ticket: variables ${keys}`);
    // `breach` is a ghost the code does not have. HaltGates keeps it false.
    if (bool(v.get("breach"))) throw new Error("Ticket: breach is true");
    const mrec = v.get("mrec");
    const rec: MergeRec = {
      tested: bool(recField(mrec, "tested")),
      reviewed: bool(recField(mrec, "reviewed")),
      owner: bool(recField(mrec, "owner")),
      approved: bool(recField(mrec, "approved")),
    };
    const set = bool(recField(mrec, "set"));
    if (!set && Object.values(rec).some((x) => x)) throw new Error("Ticket: mrec is not set, and is not NoRec");
    return {
      phase: str(v.get("phase")) as TicketState["phase"],
      job: str(v.get("job")) as TicketState["job"],
      jobFresh: bool(v.get("jobFresh")),
      approved: bool(v.get("approved")),
      specOk: bool(v.get("specOk")),
      pr: str(v.get("pr")) as TicketState["pr"],
      ci: str(v.get("ci")) as TicketState["ci"],
      ciRetried: bool(v.get("ciRetried")),
      upToDate: bool(v.get("upToDate")),
      ownerLane: bool(v.get("ownerLane")),
      ownerOk: bool(v.get("ownerOk")),
      open: seats(v.get("open")), fresh: seats(v.get("fresh")), yes: seats(v.get("yes")), need: seats(v.get("need")),
      revAt: num(v.get("revAt")),
      approvalNo: num(v.get("nApprove")),
      pinned: bool(v.get("pinned")),
      slot: bool(v.get("slot")),
      halted: bool(v.get("halted")),
      work: num(v.get("work")),
      envs: num(v.get("envs")),
      mergeRec: set ? rec : null,
      maxWork: this.K("MaxWork"),
      maxEnv: this.K("MaxEnv"),
    };
  };
}

type Impl = typeof T;
type S = TicketState;

function table(c: Config, impl: Impl): Action<S>[] {
  const under = c.under.bind(c);
  const plain = (name: string, fn: (s: S) => S | null, bound?: (v: TlaState) => boolean): Action<S> =>
    bound ? { name, params: [], fn, bound } : { name, params: [], fn };
  return [
    plain("Approve", impl.Approve, under("nApprove", "MaxApprove")),
    plain("Edit", impl.Edit, under("nEdit", "MaxEdit")),
    plain("Stop", impl.Stop, under("nStop", "MaxStop")),
    plain("Halt", impl.Halt, under("nHalt", "MaxHalt")),
    plain("Resume", impl.Resume),
    { name: "SetSeats", params: [T.NEEDS], fn: (s: S, n: readonly T.Seat[]) => impl.SetSeats(s, n), bound: under("nSeat", "MaxSeat") },
    plain("OwnerApprove", impl.OwnerApprove),
    plain("OwnerRevoke", impl.OwnerRevoke, under("nRevoke", "MaxRevoke")),
    { name: "BuildPush", params: [T.HEADS], fn: (s: S, h: Head) => impl.BuildPush(s, h) },
    plain("BuildNoChange", impl.BuildNoChange),
    plain("BuildFail", impl.BuildFail),
    plain("BuildEnvFail", impl.BuildEnvFail),
    plain("BuildWorkflow", impl.BuildWorkflow),
    plain("BuildLeak", impl.BuildLeak),
    { name: "ReviewApprove", params: [T.SEATS], fn: (s: S, r: T.Seat) => impl.ReviewApprove(s, r) },
    { name: "ReviewChanges", params: [T.SEATS], fn: (s: S, r: T.Seat) => impl.ReviewChanges(s, r) },
    { name: "ReviewEnvFail", params: [T.SEATS], fn: (s: S, r: T.Seat) => impl.ReviewEnvFail(s, r) },
    { name: "ReviewLeak", params: [T.SEATS], fn: (s: S, r: T.Seat) => impl.ReviewLeak(s, r) },
    { name: "CIDone", params: [T.CI_RESULTS], fn: (s: S, r: CiResult) => impl.CIDone(s, r) },
    plain("CiPass", impl.CiPass),
    plain("CiRetry", impl.CiRetry),
    plain("CiBlame", impl.CiBlame),
    plain("Baseline", impl.Baseline, under("nRed", "MaxRed")),
    plain("CiEnv", impl.CiEnv),
    plain("CiAgain", impl.CiAgain),
    plain("Unqueue", impl.Unqueue),
    plain("NeedReview", impl.NeedReview),
    plain("ReviewMoved", impl.ReviewMoved),
    plain("ToOwner", impl.ToOwner),
    plain("FromOwner", impl.FromOwner),
    plain("SlotGrant", impl.SlotGrant),
    { name: "UpdateBranch", params: [T.UPDATE_OUTCOMES], fn: (s: S, o: UpdateOutcome) => impl.UpdateBranch(s, o) },
    plain("UpdateError", impl.UpdateError),
    plain("RequestMerge", impl.RequestMerge),
    plain("MachineRetry", impl.MachineRetry, under("nRetry", "MaxRetry")),
    plain("PrClosed", impl.PrClosed),
    plain("MergeOk", impl.MergeOk),
    plain("MergeRefused", impl.MergeRefused),
    plain("MergeError", impl.MergeError),
    { name: "OtherPush", params: [T.HEADS], fn: (s: S, h: Head) => impl.OtherPush(s, h), bound: under("nPush", "MaxPush") },
    plain("MainAdvances", impl.MainAdvances, under("nAdvance", "MaxAdvance")),
    plain("OtherClose", impl.OtherClose, under("nClose", "MaxClose")),
    plain("OwnerLaneChange", impl.OwnerLaneChange, under("nPush", "MaxPush")),
  ];
}

const conf = new Config("Ticket.conf");
const reapprove = new Config("Ticket.reapprove");
const budgets = new Config("Ticket.budgets");
const machine = new Config("Ticket.machine.conf");
const paired = new Config("Ticket.seats.conf");
const ACTIONS = table(conf, T).map((a) => a.name);

// Run each config's graph once, checking both T and all mutants targeting that config in one pass.
const cachedRuns = new Map<Config, Promise<Report>>();
const runConfig = (c: Config): Promise<Report> => {
  let p = cachedRuns.get(c);
  if (p === undefined) {
    const mutants = MUTANTS.filter((m) => m.config === c).map((m) => {
      const action = table(c, m.impl).find((a) => a.name === m.action);
      if (action === undefined) throw new Error(`mutant ${m.name}: unknown action ${m.action}`);
      return { name: m.name, action };
    });
    const [maxWork, maxEnv] = [c.K("MaxWork"), c.K("MaxEnv")];
    p = conform({
      graph: c.graph,
      decode: c.decode,
      actions: table(c, T),
      init: [T.Init(maxWork, maxEnv, seats(c.cfg.get("Asked"))), ...(bool(c.cfg.get("Born")) ? [T.Born(maxWork, maxEnv, false)!] : [])],
      ignore: COUNTERS,
      // Wait is UNCHANGED vars, where the ticket is at rest or halted.
      stutter: ["Wait"],
      mutants,
    });
    cachedRuns.set(c, p);
  }
  return p;
};

// Deliberate mistakes. The check must report each one.
const MUTANTS: { name: string; action: string; config: Config; impl: Impl }[] = [
  {
    name: "RequestMerge without the halt guard",
    action: "RequestMerge",
    config: conf,
    impl: { ...T, RequestMerge: (s) => { const n = T.RequestMerge({ ...s, halted: false }); return n && { ...n, halted: s.halted }; } },
  },
  {
    name: "OtherPush that keeps revOk",
    action: "OtherPush",
    config: conf,
    impl: { ...T, OtherPush: (s, h) => { const n = T.OtherPush(s, h); return n && { ...n, yes: s.yes }; } },
  },
  {
    name: "CiBlame that does not charge work",
    action: "CiBlame",
    config: conf,
    impl: { ...T, CiBlame: (s) => { const n = T.CiBlame(s); return n && { ...n, work: s.work }; } },
  },
  {
    name: "Approve that keeps a closed PR",
    action: "Approve",
    config: reapprove,
    impl: { ...T, Approve: (s) => { const n = T.Approve(s); return n && { ...n, pr: s.pr }; } },
  },
  {
    name: "BuildFail that reworks on a budget of 1",
    action: "BuildFail",
    config: budgets,
    impl: { ...T, BuildFail: (s) => { const n = T.BuildFail({ ...s, maxWork: 1 }); return n && { ...n, maxWork: s.maxWork }; } },
  },
  {
    name: "CiEnv that reads the work budget",
    action: "CiEnv",
    config: budgets,
    impl: { ...T, CiEnv: (s) => { const n = T.CiEnv({ ...s, maxEnv: s.maxWork }); return n && { ...n, maxEnv: s.maxEnv }; } },
  },
  {
    name: "UpdateBranch that leaves a CI error on a behind head alone",
    action: "UpdateBranch",
    config: budgets,
    impl: { ...T, UpdateBranch: (s, o) => (s.ci === "error" ? null : T.UpdateBranch(s, o)) },
  },
  {
    name: "UpdateBranch that does not charge the new run after a CI error",
    action: "UpdateBranch",
    config: budgets,
    impl: { ...T, UpdateBranch: (s, o) => { const n = T.UpdateBranch(s, o); return n && { ...n, envs: s.envs }; } },
  },
  {
    name: "MergeError that sets envs to 1",
    action: "MergeError",
    config: budgets,
    impl: { ...T, MergeError: (s) => { const n = T.MergeError(s); return n && n.envs !== s.envs ? { ...n, envs: 1 } : n; } },
  },
  {
    name: "MachineRetry without a current approval",
    action: "MachineRetry",
    config: machine,
    impl: { ...T, MachineRetry: (s) => { const n = T.MachineRetry({ ...s, approved: true, specOk: true }); return n && { ...n, approved: s.approved, specOk: s.specOk }; } },
  },
  {
    name: "MachineRetry that keeps revOk",
    action: "MachineRetry",
    config: machine,
    impl: { ...T, MachineRetry: (s) => { const n = T.MachineRetry(s); return n && { ...n, yes: s.yes }; } },
  },
  {
    name: "MachineRetry without the halt guard",
    action: "MachineRetry",
    config: machine,
    impl: { ...T, MachineRetry: (s) => { const n = T.MachineRetry({ ...s, halted: false }); return n && { ...n, halted: s.halted }; } },
  },
  {
    name: "ReviewApprove that goes on after one of two seats",
    action: "ReviewApprove",
    config: paired,
    impl: { ...T, ReviewApprove: (s, r) => { const n = T.ReviewApprove({ ...s, need: [r] }, r); return n && { ...n, need: s.need }; } },
  },
  {
    name: "ReviewChanges that leaves the other seat's job",
    action: "ReviewChanges",
    config: paired,
    impl: { ...T, ReviewChanges: (s, r) => { const n = T.ReviewChanges(s, r); return n && { ...n, open: s.open.filter((x) => x !== r) }; } },
  },
  {
    name: "ReviewEnvFail that restarts the other seat's job",
    action: "ReviewEnvFail",
    config: paired,
    impl: { ...T, ReviewEnvFail: (s, r) => { const n = T.ReviewEnvFail(s, r); return n && { ...n, fresh: n.open }; } },
  },
  {
    name: "SetSeats that waits for a seat turned off",
    action: "SetSeats",
    config: paired,
    impl: { ...T, SetSeats: (s, need) => { const n = T.SetSeats(s, need); return n && s.phase === "review" ? { ...n, phase: s.phase, job: s.job, open: s.open, fresh: s.fresh } : n; } },
  },
];

const report = (c: Config, r: Report): void => {
  const mb = Math.round(process.resourceUsage().maxRSS / 1024);
  console.log(`${c.name}: ${r.states} states, ${r.distinct} distinct without counters, ${r.edges} edges, ${r.ms} ms, peak RSS ${mb} MB`);
  console.log(`labels ${JSON.stringify(r.labels)}\nbounded ${JSON.stringify(r.bounded)}`);
};

describe("Ticket conformance", () => {
  test("the graphs exist", () => {
    for (const c of [conf, reapprove, budgets, machine, paired])
      expect(graphExists(c.graph), `missing ${c.graph}: run scripts/tlc-graph.sh Ticket core/test/${c.name}.cfg`).toBe(true);
  });

  test("core/ticket.ts makes exactly the transitions of Ticket.conf", async () => {
    const r = await runConfig(conf);
    report(conf, r);
    expect(r.failures.map(explain)).toEqual([]);
    expect(ACTIONS).toHaveLength(43);
    // All but MachineRetry fire, and no Next: MaxRetry is 0 here, and Ticket.machine.conf fires it.
    expect(conf.K("MaxRetry")).toBe(0);
    expect(Object.keys(r.labels).sort()).toEqual([...ACTIONS.filter((a) => !["MachineRetry", "SetSeats", "ReviewMoved"].includes(a)), "Wait"].sort());
    expect(r.labels).not.toHaveProperty("Next");
  });

  test("core/ticket.ts makes exactly the transitions of Ticket.reapprove", async () => {
    const r = await runConfig(reapprove);
    report(reapprove, r);
    expect(r.failures.map(explain)).toEqual([]);
    expect(r.labels).not.toHaveProperty("Next");
  });

  test("core/ticket.ts makes exactly the transitions of Ticket.budgets", async () => {
    expect(budgets.K("MaxWork")).toBeGreaterThanOrEqual(2);
    expect(budgets.K("MaxEnv")).toBeGreaterThanOrEqual(2);
    expect(budgets.K("MaxWork")).not.toBe(budgets.K("MaxEnv"));
    const r = await runConfig(budgets);
    report(budgets, r);
    expect(r.failures.map(explain)).toEqual([]);
    expect(r.labels).not.toHaveProperty("Next");
    // The actions that spend a budget, or retry on one.
    for (const a of ["BuildFail", "BuildEnvFail", "ReviewEnvFail", "CiBlame", "CiEnv", "UpdateBranch", "UpdateError", "MergeError"])
      expect(r.labels[a] ?? 0, a).toBeGreaterThan(0);
  });

  test("core/ticket.ts makes exactly the transitions of Ticket.machine.conf", async () => {
    expect(bool(machine.cfg.get("Born"))).toBe(true); // so TLC's initial states are Init's and Born's
    const r = await runConfig(machine);
    report(machine, r);
    expect(r.failures.map(explain)).toEqual([]);
    expect(r.labels).not.toHaveProperty("Next");
    expect(r.labels["MachineRetry"] ?? 0).toBeGreaterThan(0);
  });

  test("core/ticket.ts makes exactly the transitions of Ticket.seats.conf", async () => {
    const r = await runConfig(paired);
    report(paired, r);
    expect(r.failures.map(explain)).toEqual([]);
    expect(r.labels).not.toHaveProperty("Next");
    for (const a of ["SetSeats", "ReviewMoved", "ReviewApprove", "ReviewChanges", "ReviewEnvFail"]) expect(r.labels[a] ?? 0, a).toBeGreaterThan(0);
  });

  for (const m of MUTANTS)
    test(`the check reports a mutant: ${m.name}`, async () => {
      const r = await runConfig(m.config);
      const failures = r.mutants[m.name] ?? [];
      expect(failures.length).toBeGreaterThan(0);
      const f = failures[0]!;
      console.log(`${m.name}:\n${explain(f)}`);
    });
});
