// core/halt.ts against TLC's state graph of core/test/Halt.conf.cfg: the whole
// graph. The state compared is the code's with the world, gh and seen; the
// history, asked and by, only the spec's properties read. Move and Check are the
// world's, so they are this test's own; Read and See read the world here.
// Needs the graph:
// scripts/tlc-graph.sh Halt core/test/Halt.conf.cfg
import { describe, expect, test } from "vitest";
import * as H from "../halt.ts";
import type { Base, Ci, HaltState } from "../halt.ts";
import { conform, explain, type Action, type Report } from "./conform.ts";
import { graphExists } from "./graph.ts";
import { bool, str, type TlaState } from "./tla.ts";

const root = new URL("../../", import.meta.url);
const NAME = "Halt.conf";
const VARS = ["at", "base", "gh", "reason", "red", "seen"];
// The history: what the owner and the factory did, which the code does not keep.
const HISTORY = ["asked", "by"];

type Impl = Omit<typeof H, "Init">;
// The code's state and the world: main's checks on its newest commit, and whether
// the factory has seen that commit.
type World = HaltState & { readonly gh: Ci; readonly seen: boolean };

const graph = new URL(`.tlc/graph/${NAME}.dot`, root).pathname;

const decode = (v: TlaState): World => {
  expect([...v.keys()].sort()).toEqual(VARS);
  return {
    gh: str(v.get("gh")) as Ci,
    seen: bool(v.get("seen")),
    base: str(v.get("base")) as Base,
    at: bool(v.get("at")),
    red: bool(v.get("red")),
    reason: str(v.get("reason")) as HaltState["reason"],
  };
};

// The code's next state, with the world as it was.
const keep = (w: World, next: HaltState | null): World | null => next && { ...next, gh: w.gh, seen: w.seen };

const table = (impl: Impl): Action<World>[] => [
  { name: "Move", params: [], fn: (w: World) => ({ ...w, gh: "pending", seen: false }) },
  {
    name: "Check",
    params: [["pass", "fail"] as Ci[]],
    fn: (w: World, ci: Ci) => (ci === w.gh ? null : { ...w, gh: ci }),
  },
  { name: "Press", params: [], fn: (w: World) => keep(w, impl.Press(w)) },
  { name: "Resume", params: [], fn: (w: World) => keep(w, impl.Resume(w)) },
  { name: "ResumeUnlessRed", params: [], fn: (w: World) => keep(w, impl.ResumeUnlessRed(w)) },
  { name: "Read", params: [], fn: (w: World) => ({ ...impl.Read(w, w.gh), gh: w.gh, seen: true }) },
  { name: "See", params: [], fn: (w: World) => (w.seen ? null : { ...impl.See(w), gh: w.gh, seen: true }) },
  { name: "Blame", params: [], fn: (w: World) => keep(w, impl.Blame(w)) },
  { name: "Trip", params: [], fn: (w: World) => keep(w, impl.Trip(w)) },
  { name: "Go", params: [], fn: (w: World) => keep(w, impl.Go(w)) },
];

// Deliberate mistakes. The check must report each one.
const MUTANTS: { name: string; action: string; impl: Impl }[] = [
  {
    name: "Go ends any halt",
    action: "Go",
    impl: { ...H, Go: (s) => (s.reason !== "none" && s.base === "pass" && s.at ? { ...s, reason: "none" } : null) },
  },
  {
    name: "Go takes green on an older commit",
    action: "Go",
    impl: { ...H, Go: (s) => H.Go({ ...s, at: true }) && { ...s, reason: "none" } },
  },
  {
    name: "Press leaves a halt as it is",
    action: "Press",
    impl: { ...H, Press: (s) => (s.reason === "none" ? H.Press(s) : s.reason === "baseline" ? s : null) },
  },
  {
    name: "ResumeUnlessRed looks at the last verdict alone",
    action: "ResumeUnlessRed",
    impl: { ...H, ResumeUnlessRed: (s) => (s.reason === "owner" ? { ...s, reason: s.base === "fail" ? "baseline" : "none" } : null) },
  },
];

// One walk of the graph checks the real code and every mutant.
let run: Promise<Report> | undefined;
const report = (): Promise<Report> => (run ??= conform<World>({
  graph, decode, actions: table(H), init: [{ ...H.Init(), gh: "pending", seen: false }], ignore: HISTORY,
  mutants: MUTANTS.flatMap((x) => table(x.impl).filter((a) => a.name === x.action).map((action) => ({ name: x.name, action }))),
}));

describe(`Halt conformance on ${NAME}`, () => {
  test("the graph exists", () => {
    expect(graphExists(graph), `missing ${graph}: run scripts/tlc-graph.sh Halt core/test/${NAME}.cfg`).toBe(true);
  });

  test("core/halt.ts makes exactly the transitions of TLC's graph", async () => {
    const r = await report();
    const mb = Math.round(process.resourceUsage().maxRSS / 1024);
    console.log(`${NAME}: ${r.states} states, ${r.distinct} distinct without the history, ${r.edges} edges, ${r.ms} ms, peak RSS ${mb} MB, labels ${JSON.stringify(r.labels)}`);
    expect(r.failures.map(explain)).toEqual([]);
    expect(r.states).toBeGreaterThan(0);
    expect(r.distinct).toBeLessThan(r.states); // the history is dropped, so states merge
    expect(Object.keys(r.labels).sort()).toEqual(table(H).map((a) => a.name).sort());
    expect(r.bounded).toEqual({});
  });

  for (const x of MUTANTS)
    test(`the check reports a mutant: ${x.name}`, async () => {
      const failures = (await report()).mutants[x.name] ?? [];
      expect(failures.length).toBeGreaterThan(0);
      console.log(`${x.name}:\n${explain(failures[0]!)}`);
    });
});
