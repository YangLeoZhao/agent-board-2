import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { canon } from "./conform.ts";
import { readGraph, type GraphItem } from "./graph.ts";
import { parseState, parseValue } from "./tla.ts";
import { tempDir } from "./temp.ts";

const mv = (name: string) => ({ t: "mv", name });

describe("parseValue", () => {
  test("scalars", () => {
    expect(parseValue("42")).toBe(42);
    expect(parseValue("-7")).toBe(-7);
    expect(parseValue('"a \\"b\\" \\\\ c"')).toBe('a "b" \\ c');
    expect(parseValue("TRUE")).toBe(true);
    expect(parseValue("FALSE")).toBe(false);
    expect(parseValue("j1")).toEqual(mv("j1"));
  });

  test("sets, sequences and intervals", () => {
    expect(parseValue("{}")).toEqual({ t: "set", items: [] });
    expect(parseValue('{1, "x", r1}')).toEqual({ t: "set", items: [1, "x", mv("r1")] });
    expect(parseValue("<<>>")).toEqual({ t: "seq", items: [] });
    expect(parseValue("<<1, <<2>>>>")).toEqual({ t: "seq", items: [1, { t: "seq", items: [2] }] });
    expect(parseValue("1..3")).toEqual({ t: "set", items: [1, 2, 3] });
  });

  test("records and functions", () => {
    expect(parseValue('[job |-> j1, tok |-> 1, out |-> "ok"]')).toEqual({
      t: "rec",
      fields: new Map<string, unknown>([["job", mv("j1")], ["tok", 1], ["out", "ok"]]),
    });
    expect(parseValue("(j1 :> 0 @@ j2 :> {})")).toEqual({ t: "fn", pairs: [[mv("j1"), 0], [mv("j2"), { t: "set", items: [] }]] });
    expect(parseValue("(r1 :> NoJob)")).toEqual({ t: "fn", pairs: [[mv("r1"), mv("NoJob")]] });
  });

  test("bad input fails loudly", () => {
    expect(() => parseValue("{1, 2")).toThrow();
    expect(() => parseValue("1 2")).toThrow(/trailing/);
    expect(() => parseValue("(a :> 1 @@)")).toThrow();
    expect(() => parseValue("#")).toThrow(/cannot read/);
  });
});

describe("parseState", () => {
  test("a conjunction, across lines", () => {
    const s = parseState('/\\ x = 1\n/\\ y = [a |-> 1,\n     b |-> "s"]\n/\\ z = {}');
    expect([...s.keys()]).toEqual(["x", "y", "z"]);
    expect(s.get("x")).toBe(1);
  });
  test("one variable, without /\\", () => {
    expect(parseState("x = TRUE").get("x")).toBe(true);
  });
  test("a variable twice is an error", () => {
    expect(() => parseState("/\\ x = 1 /\\ x = 2")).toThrow(/twice/);
  });
});

describe("readGraph", () => {
  const write = (lines: string[]) => {
    const f = join(tempDir("graph-"), "g.dot");
    writeFileSync(f, lines.join("\n") + "\n");
    return f;
  };
  const read = async (f: string) => {
    const out: GraphItem[] = [];
    for await (const x of readGraph(f)) out.push(x);
    return out;
  };

  test("states, edges, and TLC's frame", async () => {
    const f = write([
      "strict digraph DiskGraph {",
      "nodesep=0.35;",
      "subgraph cluster_graph {",
      'color="white";',
      '-5 [label="/\\\\ x = 0\\n/\\\\ s = \\"a\\"",style = filled]',
      '-5 -> 7 [label="Inc",color="black",fontcolor="black"];',
      '7 [label="/\\\\ x = 1\\n/\\\\ s = \\"a\\""];',
      '-5 -> -5 [style="dashed"];',
      "{rank = same; -5;}",
      "{rank = same; 7;}",
      "}",
      "}",
    ]);
    const items = await read(f);
    expect(items.map((x) => (x.kind === "state" ? [x.id, x.initial, canon(Object.fromEntries(x.vars))] : [x.from, x.action, x.to]))).toEqual([
      ["-5", true, '{"s":"a","x":0}'],
      ["-5", "Inc", "7"],
      ["7", false, '{"s":"a","x":1}'],
    ]);
  });

  test("anything else is an error", async () => {
    await expect(read(write(['1 -> 2 [style="dashed"];']))).rejects.toThrow(/not a self-loop/);
    await expect(read(write(["1 -> 2;"]))).rejects.toThrow(/not a line of TLC/);
    await expect(read(write(["strict digraph DiskGraph {", '1 [label="/\\\\ x = 0"];']))).rejects.toThrow(/truncated graph/);
  });
});

test("canon sorts keys and keeps array order", () => {
  expect(canon({ b: [2, 1], a: { d: null, c: true } })).toBe('{"a":{"c":true,"d":null},"b":[2,1]}');
});
