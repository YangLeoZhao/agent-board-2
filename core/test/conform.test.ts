// The harness on hand-written toy graphs, in the format TLC writes.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { conform, type Action, type ConformSpec } from "./conform.ts";
import { num, type TlaState } from "./tla.ts";
import { tempDir } from "./temp.ts";

type Node = { id: string; vars: Record<string, number>; initial?: boolean };
type Edge = [from: string, action: string, to: string];

function dot(nodes: Node[], edges: Edge[], extra: string[] = []): string {
  const label = (v: Record<string, number>) => Object.entries(v).map(([k, x]) => `/\\\\ ${k} = ${x}`).join("\\n");
  const lines = ["strict digraph DiskGraph {", "nodesep=0.35;", "subgraph cluster_graph {", 'color="white";'];
  for (const n of nodes) lines.push(`${n.id} [label="${label(n.vars)}"${n.initial ? ",style = filled]" : "];"}`);
  for (const [f, a, t] of edges) lines.push(`${f} -> ${t} [label="${a}",color="black",fontcolor="black"];`);
  for (const n of nodes) lines.push(`${n.id} -> ${n.id} [style="dashed"];`);
  lines.push(...extra, "}", "}");
  const file = join(tempDir("conform-"), "g.dot");
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

// Toy 1: x counts 0, 1, 2. Inc: x < 2 -> x + 1. Reset: x = 2 -> 0.
type X = { x: number };
const decodeX = (v: TlaState): X => {
  if ([...v.keys()].join() !== "x") throw new Error(`decodeX: variables ${[...v.keys()].join()}`);
  return { x: num(v.get("x")) };
};
const counter = (edges: Edge[] = [["-1", "Inc", "2"], ["2", "Inc", "3"], ["3", "Reset", "-1"]], extra: string[] = []) =>
  dot([{ id: "-1", vars: { x: 0 }, initial: true }, { id: "2", vars: { x: 1 } }, { id: "3", vars: { x: 2 } }], edges, extra);
const inc: Action<X> = { name: "Inc", params: [], fn: (s: X) => (s.x < 2 ? { x: s.x + 1 } : null) };
const reset: Action<X> = { name: "Reset", params: [], fn: (s: X) => (s.x === 2 ? { x: 0 } : null) };
const check = (graph: string, over: Partial<ConformSpec<X>> = {}) =>
  conform<X>({ graph, decode: decodeX, actions: [inc, reset], init: [{ x: 0 }], ...over });

describe("conform", () => {
  test("a correct table passes", async () => {
    const r = await check(counter());
    expect(r.failures).toEqual([]);
    expect(r).toMatchObject({ states: 3, distinct: 3, edges: 3, labels: { Inc: 2, Reset: 1 } });
  });

  test("an edge label that names no action fails: Next", async () => {
    const r = await check(counter([["-1", "Inc", "2"], ["2", "Next", "3"], ["3", "Reset", "-1"]]));
    expect(r.failures[0]).toMatchObject({ action: "Next", state: "graph" });
    expect(r.failures.some((f) => f.action === "Inc" && f.state === "2")).toBe(true); // and the code's Inc there is extra
  });

  test("a transition the code lacks is missing", async () => {
    const r = await check(counter(), { actions: [{ ...inc, fn: (s: X) => (s.x < 1 ? { x: s.x + 1 } : null) }, reset] });
    expect(r.failures).toEqual([{ action: "Inc", state: "2", at: '{"x":1}', extra: [], missing: ['{"x":2} (TLC state 3)'] }]);
  });

  test("a transition the code adds is extra", async () => {
    const r = await check(counter(), { actions: [inc, { ...reset, fn: (s: X) => (s.x >= 1 ? { x: 0 } : null) }] });
    expect(r.failures).toEqual([{ action: "Reset", state: "2", at: '{"x":1}', extra: ['{"x":0}'], missing: [] }]);
  });

  test("an unlabelled edge that is not a dashed self-loop throws", async () => {
    await expect(check(counter(undefined, ['-1 -> 2 [style="dashed"];']))).rejects.toThrow(/not a self-loop/);
    await expect(check(counter(undefined, ["-1 -> 2;"]))).rejects.toThrow(/not a line of TLC/);
  });

  test("a stutter label on a self-loop is left out of the check", async () => {
    const r = await check(counter([["-1", "Inc", "2"], ["2", "Inc", "3"], ["3", "Reset", "-1"], ["3", "Wait", "3"]]), { stutter: ["Wait"] });
    expect(r.failures).toEqual([]);
    expect(r.labels).toEqual({ Inc: 2, Reset: 1, Wait: 1 });
  });

  test("a stutter label on an edge between two states throws, naming the edge", async () => {
    const g = counter([["-1", "Inc", "2"], ["2", "Inc", "3"], ["3", "Reset", "-1"], ["2", "Wait", "3"]]);
    await expect(check(g, { stutter: ["Wait"] })).rejects.toThrow(/a Wait edge that is not a self-loop: 2 -> 3$/);
  });

  test("only: a wrong other action passes, a wrong only action fails", async () => {
    const wrongReset = { ...reset, fn: (s: X) => (s.x >= 1 ? { x: 0 } : null) };
    const wrongInc = { ...inc, fn: (s: X) => (s.x < 1 ? { x: s.x + 1 } : null) };
    expect((await check(counter(), { actions: [inc, wrongReset], only: "Inc" })).failures).toEqual([]);
    expect((await check(counter(), { actions: [wrongInc, reset], only: "Inc" })).failures.map((f) => [f.action, f.state])).toEqual([["Inc", "2"]]);
  });

  test("only: an edge label that names no action still fails", async () => {
    const r = await check(counter([["-1", "Inc", "2"], ["2", "Inc", "3"], ["3", "Next", "-1"]]), { only: "Inc" });
    expect(r.failures).toEqual([{ action: "Next", state: "graph", at: "", extra: [], missing: ["1 edges labelled Next, which names no action"] }]);
  });

  test("only: a name that is no action throws", async () => {
    await expect(check(counter(), { only: "Inc2" })).rejects.toThrow(/only: Inc2 names no action/);
  });

  test("a wrong init is reported", async () => {
    const r = await check(counter(), { init: [{ x: 1 }] });
    expect(r.failures).toEqual([{ action: "Init", state: "init", at: "", extra: ['{"x":1}'], missing: ['{"x":0} (TLC state -1)'] }]);
  });
});

// Toy 2: x flips; the model-only counter n bounds Push. Flip: x' = 1 - x.
// Push: n < 1 -> x' = 1 - x, n' = n + 1.
describe("conform with model-only variables", () => {
  const graph = () => dot(
    [
      { id: "10", vars: { x: 0, n: 0 }, initial: true },
      { id: "11", vars: { x: 1, n: 0 } },
      { id: "12", vars: { x: 1, n: 1 } },
      { id: "13", vars: { x: 0, n: 1 } },
    ],
    [["10", "Flip", "11"], ["10", "Push", "12"], ["11", "Flip", "10"], ["11", "Push", "13"], ["12", "Flip", "13"], ["13", "Flip", "12"]],
  );
  const flip: Action<X> = { name: "Flip", params: [], fn: (s: X) => ({ x: 1 - s.x }) };
  const push: Action<X> = { name: "Push", params: [], fn: (s: X) => ({ x: 1 - s.x }) };
  const run = (p: Action<X>) => conform<X>({ graph: graph(), decode: decodeX, actions: [flip, p], init: [{ x: 0 }], ignore: ["n"] });

  test("ignore collapses states and the check still passes", async () => {
    const r = await run({ ...push, bound: (v) => num(v.get("n")) < 1 });
    expect(r.failures).toEqual([]);
    expect(r).toMatchObject({ states: 4, distinct: 2 });
  });

  test("without ignore, the decoder rejects n", async () => {
    await expect(conform<X>({ graph: graph(), decode: decodeX, actions: [flip, push] })).rejects.toThrow(/decodeX: variables/);
  });

  test("without a bound, the code's Push is extra where TLC's counter is spent", async () => {
    const r = await run(push);
    expect(r.failures.map((f) => [f.action, f.state])).toEqual([["Push", "12"], ["Push", "13"]]);
  });

  test("a bound makes that transition pass, and is counted", async () => {
    const r = await run({ ...push, bound: (v) => num(v.get("n")) < 1 });
    expect(r.failures).toEqual([]);
    expect(r.bounded).toEqual({ Push: 2 });
  });

  test("only: bounded counts only the checked action", async () => {
    const bounded = { ...push, bound: (v: TlaState) => num(v.get("n")) < 1 };
    const runOnly = (only: string) => conform<X>({ graph: graph(), decode: decodeX, actions: [flip, bounded], init: [{ x: 0 }], ignore: ["n"], only });
    expect((await runOnly("Push")).bounded).toEqual({ Push: 2 });
    expect((await runOnly("Flip")).bounded).toEqual({});
  });

  test("a bound that is false where TLC has an edge fails", async () => {
    const r = await run({ ...push, bound: () => false });
    expect(r.failures.map((f) => [f.action, f.state, f.missing.length])).toEqual([["Push", "10", 1], ["Push", "11", 1]]);
  });

  test("mutants: identical mutant has 0 failures, wrong mutant fails, cap is per mutant", async () => {
    const r = await check(counter(), {
      maxFailures: 1,
      mutants: [
        { name: "same", action: inc },
        { name: "broken-a", action: { ...inc, fn: () => null } },
        { name: "broken-b", action: { ...inc, fn: (s) => ({ x: s.x + 2 }) } },
      ],
    });
    expect(r.failures).toEqual([]);
    expect(r.mutants.same).toEqual([]);
    expect(r.mutants["broken-a"]).toHaveLength(1);
    expect(r.mutants["broken-b"]).toHaveLength(1);
    expect(r.mutants["broken-a"]![0]!.action).toBe("Inc");
    expect(r.mutants["broken-b"]![0]!.action).toBe("Inc");
  });
});
