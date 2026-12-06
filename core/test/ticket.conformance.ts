// core/ticket.ts against TLC's state graph of core/test/Ticket.conf.cfg.
// Needs the graph: scripts/tlc-graph.sh Ticket core/test/Ticket.conf.cfg
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import * as T from "../ticket.ts";
import type { CiResult, Head, MergeRec, TicketState, UpdateOutcome } from "../ticket.ts";
import { conform, explain, type Action, type Report } from "./conform.ts";
import { bool, num, parseValue, recField, str, type TlaState, type TlaValue } from "./tla.ts";

const root = new URL("../../", import.meta.url);
const graph = new URL(".tlc/graph/Ticket.conf.dot", root).pathname;

// The constants, read from the cfg so the two cannot drift.
const cfg = new Map<string, TlaValue>();
for (const m of readFileSync(new URL("core/test/Ticket.conf.cfg", root), "utf8").matchAll(/^ +(\w+) = (.+)$/gm))
  cfg.set(m[1]!, parseValue(m[2]!));
const K = (name: string): number => num(cfg.get(name));
for (const flag of ["StrictBase", "PinnedMerge", "HaltGates"]) expect(bool(cfg.get(flag)), flag).toBe(true);

// Model-only: they bound TLC's search and the code has none of them.
const COUNTERS = ["nEdit", "nStop", "nHalt", "nPush", "nAdvance", "nClose", "nRed", "nRevoke"];
const KEPT = [
  "approved", "breach", "ci", "ciRetried", "envs", "halted", "job", "jobFresh", "mrec", "nApprove", "ownerLane",
  "ownerOk", "phase", "pinned", "pr", "revAt", "revOk", "slot", "specOk", "upToDate", "work",
];

// Plain checks, not expect: decode runs twice on each of 702,160 states.
function decode(v: TlaState): TicketState {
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
    revOk: bool(v.get("revOk")),
    revAt: num(v.get("revAt")),
    approvalNo: num(v.get("nApprove")),
    pinned: bool(v.get("pinned")),
    slot: bool(v.get("slot")),
    halted: bool(v.get("halted")),
    work: num(v.get("work")),
    envs: num(v.get("envs")),
    mergeRec: set ? rec : null,
    maxWork: K("MaxWork"),
    maxEnv: K("MaxEnv"),
  };
}

// The guard a model-only counter adds: counter < its bound.
const under = (counter: string, max: string) => (v: TlaState) => num(v.get(counter)) < K(max);

type Impl = typeof T;
type S = TicketState;

function table(impl: Impl): Action<S>[] {
  const plain = (name: string, fn: (s: S) => S | null, bound?: (v: TlaState) => boolean): Action<S> =>
    bound ? { name, params: [], fn, bound } : { name, params: [], fn };
  return [
    plain("Approve", impl.Approve, under("nApprove", "MaxApprove")),
    plain("Edit", impl.Edit, under("nEdit", "MaxEdit")),
    plain("Stop", impl.Stop, under("nStop", "MaxStop")),
    plain("Halt", impl.Halt, under("nHalt", "MaxHalt")),
    plain("Resume", impl.Resume),
    plain("OwnerApprove", impl.OwnerApprove),
    plain("OwnerRevoke", impl.OwnerRevoke, under("nRevoke", "MaxRevoke")),
    { name: "BuildPush", params: [T.HEADS], fn: (s: S, h: Head) => impl.BuildPush(s, h) },
    plain("BuildNoChange", impl.BuildNoChange),
    plain("BuildFail", impl.BuildFail),
    plain("BuildEnvFail", impl.BuildEnvFail),
    plain("ReviewApprove", impl.ReviewApprove),
    plain("ReviewChanges", impl.ReviewChanges),
    plain("ReviewEnvFail", impl.ReviewEnvFail),
    { name: "CIDone", params: [T.CI_RESULTS], fn: (s: S, r: CiResult) => impl.CIDone(s, r) },
    plain("CiPass", impl.CiPass),
    plain("CiRetry", impl.CiRetry),
    plain("CiBlame", impl.CiBlame),
    plain("Baseline", impl.Baseline, under("nRed", "MaxRed")),
    plain("CiEnv", impl.CiEnv),
    plain("CiAgain", impl.CiAgain),
    plain("Unqueue", impl.Unqueue),
    plain("NeedReview", impl.NeedReview),
    plain("ToOwner", impl.ToOwner),
    plain("FromOwner", impl.FromOwner),
    plain("SlotGrant", impl.SlotGrant),
    { name: "UpdateBranch", params: [T.UPDATE_OUTCOMES], fn: (s: S, o: UpdateOutcome) => impl.UpdateBranch(s, o) },
    plain("UpdateError", impl.UpdateError),
    plain("RequestMerge", impl.RequestMerge),
    plain("PrClosed", impl.PrClosed),
    plain("MergeOk", impl.MergeOk),
    plain("MergeRefused", impl.MergeRefused),
    plain("MergeError", impl.MergeError),
    { name: "OtherPush", params: [T.HEADS], fn: (s: S, h: Head) => impl.OtherPush(s, h), bound: under("nPush", "MaxPush") },
    plain("MainAdvances", impl.MainAdvances, under("nAdvance", "MaxAdvance")),
    plain("OtherClose", impl.OtherClose, under("nClose", "MaxClose")),
  ];
}

const ACTIONS = table(T).map((a) => a.name);

// `only`: check one action and leave the other labels out, which is enough to
// see a mutant of that action, for a fraction of the full check's time.
const check = (impl: Impl, only?: string): Promise<Report> =>
  conform({
    graph,
    decode,
    actions: table(impl).filter((a) => only === undefined || a.name === only),
    init: [T.Init(K("MaxWork"), K("MaxEnv"))],
    ignore: COUNTERS,
    // Wait is UNCHANGED vars, where the ticket is at rest or halted.
    stutter: ["Wait", ...ACTIONS.filter((a) => only !== undefined && a !== only)],
  });

// Deliberate mistakes. The check must report each one.
const MUTANTS: { name: string; action: string; impl: Impl }[] = [
  {
    name: "RequestMerge without the halt guard",
    action: "RequestMerge",
    impl: { ...T, RequestMerge: (s) => { const n = T.RequestMerge({ ...s, halted: false }); return n && { ...n, halted: s.halted }; } },
  },
  {
    name: "OtherPush that keeps revOk",
    action: "OtherPush",
    impl: { ...T, OtherPush: (s, h) => { const n = T.OtherPush(s, h); return n && { ...n, revOk: s.revOk }; } },
  },
  {
    name: "CiBlame that does not charge work",
    action: "CiBlame",
    impl: { ...T, CiBlame: (s) => { const n = T.CiBlame(s); return n && { ...n, work: s.work }; } },
  },
];

describe("Ticket conformance", () => {
  test("the graph exists", () => {
    expect(existsSync(graph), `missing ${graph}: run scripts/tlc-graph.sh Ticket core/test/Ticket.conf.cfg`).toBe(true);
  });

  test("core/ticket.ts makes exactly the transitions of TLC's graph", async () => {
    const r = await check(T);
    const mb = Math.round(process.resourceUsage().maxRSS / 1024);
    console.log(`Ticket: ${r.states} states, ${r.distinct} distinct without counters, ${r.edges} edges, ${r.ms} ms, peak RSS ${mb} MB`);
    console.log(`labels ${JSON.stringify(r.labels)}\nbounded ${JSON.stringify(r.bounded)}`);
    expect(r.failures.map(explain)).toEqual([]);
    expect(ACTIONS).toHaveLength(36);
    expect(Object.keys(r.labels).sort()).toEqual([...ACTIONS, "Wait"].sort()); // all 36 fire, and no Next
    expect(r.labels).not.toHaveProperty("Next");
  });

  for (const m of MUTANTS)
    test(`the check reports a mutant: ${m.name}`, async () => {
      const r = await check(m.impl, m.action);
      expect(r.failures.length).toBeGreaterThan(0);
      const f = r.failures[0]!;
      console.log(`${m.name}:\n${explain(f)}`);
      expect(f.action).toBe(m.action);
      expect(f.state).toMatch(/^-?\d+$/);
      expect(r.failures.every((x) => x.action === m.action)).toBe(true);
    });
});
