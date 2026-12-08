// The prompts are passed to the agent word for word. They must name what the
// runner gives the agent, and the review prompt's example must be a
// review.json the runner accepts, so the prompts and the code cannot drift.

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { JOB_CAUSES } from "../core/types.ts";
import { PLACEHOLDERS } from "./agent.ts";
import { changedLines, parseReview } from "./job.ts";

const prompt = (kind: string) => readFileSync(new URL(`../prompts/${kind}.md`, import.meta.url), "utf8");

// As `git diff` writes it: src/parse.ts gains line 42 between lines 41 and 43.
const DIFF = `diff --git a/src/parse.ts b/src/parse.ts
index 1111111..2222222 100644
--- a/src/parse.ts
+++ b/src/parse.ts
@@ -40,3 +40,4 @@ export function parse(input: string) {
   const trimmed = input.trim();
   if (trimmed === "") {
+    return undefined;
   }
`;

describe("the prompts", () => {
  test.each(["build", "review"])("%s.md holds no placeholder", (kind) => {
    for (const p of PLACEHOLDERS) expect(prompt(kind)).not.toContain(p);
  });

  // The job files are pinned by "what the agent sees" in runner.test.ts.
  test("the build prompt names its job files and every cause a build can have", () => {
    const text = prompt("build");
    for (const f of ["../job/ticket.md", "../job/context.json", "../job/ci-logs.txt"]) expect(text).toContain(f);
    // `ci-passed` starts a review, never a build (JOB_CAUSE in core/step.ts).
    for (const c of JOB_CAUSES.filter((c) => c !== "ci-passed")) expect(text).toContain(`\`${c}\``);
    for (const k of ["`findings`", "`sha`"]) expect(text).toContain(k);
  });

  test("the review prompt names its job files", () => {
    for (const f of ["../job/ticket.md", "../job/diff.patch", "../job/review.json"]) expect(prompt("review")).toContain(f);
  });

  test("the review prompt's example is a review the runner accepts for a real diff", () => {
    const blocks = [...prompt("review").matchAll(/^```json\n([\s\S]*?)^```$/gm)].map((m) => m[1]!);
    expect(blocks).toHaveLength(1);
    const lines = changedLines(DIFF);
    expect(lines).toEqual(new Map([["src/parse.ts", new Set([42])]]));
    const example = JSON.parse(blocks[0]!) as unknown;
    expect(parseReview(blocks[0]!, lines)).toEqual(example);
    expect((example as { findings: unknown[] }).findings.length).toBeGreaterThan(0);
  });
});
