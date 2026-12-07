// The prompts are passed to the agent word for word, and the review prompt's
// example must be a review.json the runner accepts, so the two cannot drift.

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { Finding } from "../core/types.ts";
import { PLACEHOLDERS } from "./agent.ts";
import { changedLines, parseReview } from "./job.ts";

const prompt = (kind: string) => readFileSync(new URL(`../prompts/${kind}.md`, import.meta.url), "utf8");

// A diff that adds exactly the lines the findings name.
function diffAdding(findings: Finding[]): string {
  return findings
    .map((f) => `diff --git a/${f.path} b/${f.path}\n--- a/${f.path}\n+++ b/${f.path}\n@@ -${f.line},0 +${f.line},1 @@\n+x\n`)
    .join("");
}

describe("the prompts", () => {
  test.each(["build", "review"])("%s.md holds no placeholder", (kind) => {
    for (const p of PLACEHOLDERS) expect(prompt(kind)).not.toContain(p);
  });

  test("the review prompt's example is a review the runner accepts", () => {
    const blocks = [...prompt("review").matchAll(/^```json\n([\s\S]*?)^```$/gm)].map((m) => m[1]!);
    expect(blocks).toHaveLength(1);
    const example = JSON.parse(blocks[0]!) as { verdict: string; findings: Finding[] };
    expect(example.findings.length).toBeGreaterThan(0);
    expect(parseReview(blocks[0]!, changedLines(diffAdding(example.findings)))).toEqual(example);
    // The same findings on lines the diff does not add are refused.
    expect(parseReview(blocks[0]!, changedLines(diffAdding(example.findings.map((f) => ({ ...f, line: f.line + 1 })))))).toBeNull();
  });
});
