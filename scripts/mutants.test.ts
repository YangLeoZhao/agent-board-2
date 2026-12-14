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

  test("fails when a declared mutant is not collected, not passed, or an undeclared one appears", () => {
    const pass = (n: string) => ({ title: P + n, status: "passed" });
    expect(mutantProblems(["a", "b"], [pass("a"), pass("b"), { title: "other", status: "passed" }])).toEqual([]);
    expect(mutantProblems(["a", "b"], [pass("a")])).toEqual(["not collected: b"]);
    expect(mutantProblems(["a", "b"], [pass("a"), { title: P + "b", status: "skipped" }])).toEqual(["not passed: b"]);
    expect(mutantProblems(["a"], [pass("a"), pass("c")])).toEqual([`not declared: ${P}c`]);
    expect(mutantProblems([], [])).toEqual(["no mutants declared"]);
  });
});
