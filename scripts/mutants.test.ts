import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { declaredMutants, expectedMutants, mutantProblems } from "./mutants.ts";

const ROOT = resolve(new URL("..", import.meta.url).pathname);
const P = "the check reports a mutant: ";

describe("scripts/mutants.ts", () => {
  test("the real conformance files declare mutants, each once", () => {
    const names = expectedMutants(ROOT);
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
  });

  test("reads names from a typed MUTANTS literal, with quotes and comments in the way", () => {
    const src = `const MUTANTS: { name: string }[] = [\n  { name: "it's \\"one\\"", impl: x }, // a comment with a "quote\n  /* { name: "not me" } */ { impl: y, name: 'two' },\n];`;
    expect(declaredMutants(src)).toEqual(['it\'s "one"', "two"]);
    expect(() => declaredMutants("const MUTANTS = [{ name: n }];")).toThrow(/literal name/);
  });

  test("the pinned count in scripts/mutants.count equals the declared mutants", () => {
    expect(expectedMutants(ROOT)).toHaveLength(Number(readFileSync(resolve(ROOT, "scripts/mutants.count"), "utf8").trim()));
  });

  test("fails when a declared mutant is missing, any test is skipped, todo or failed, an undeclared one appears, or the count moves", () => {
    const pass = (n: string) => ({ title: P + n, status: "passed" });
    const other = { title: "other", status: "passed" };
    expect(mutantProblems(["a", "b"], [pass("a"), pass("b"), other], 2)).toEqual([]);
    expect(mutantProblems(["a", "b"], [pass("a")], 2)).toEqual(["not collected: b"]);
    expect(mutantProblems(["a", "b"], [pass("a"), { title: P + "b", status: "skipped" }], 2)).toEqual([`skipped: ${P}b`]);
    expect(mutantProblems(["a"], [pass("a"), { title: "other", status: "skipped" }], 1)).toEqual(["skipped: other"]);
    expect(mutantProblems(["a"], [pass("a"), { title: "other", status: "todo" }], 1)).toEqual(["todo: other"]);
    expect(mutantProblems(["a"], [pass("a"), { title: "other", status: "failed" }], 1)).toEqual(["failed: other"]);
    expect(mutantProblems(["a"], [pass("a"), pass("c")], 1)).toEqual([`not declared: ${P}c`]);
    // A mutant removed together with its test: the declared set shrinks, the pin does not.
    expect(mutantProblems(["a"], [pass("a")], 2)).toEqual(["1 mutants declared, scripts/mutants.count says 2"]);
    expect(mutantProblems([], [], 0)).toEqual(["no mutants declared"]);
  });
});
