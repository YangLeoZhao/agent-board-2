// Which tickets say they change a file under .github/workflows/ (T411): only a "Change only" line's first sentence,
// naming it before any word that takes out.
import { describe, expect, test } from "vitest";
import { changesWorkflows } from "./owner-only.ts";

describe("a ticket that says it changes a workflow", () => {
  test.each([
    ["the line alone", "Change only `.github/workflows/ci.yml`."],
    ["the line among others", "# T1: ci\n\nWhy: it is slow.\n\nChange only `.github/workflows/ci.yml` and `scripts/ci.sh`. Nothing else.\n\nDone when: it passes."],
    ["in bold", "**Change only** `.github/workflows/ci.yml`."],
    ["all in bold", "**Change only `.github/workflows/ci.yml`.**"],
    ["after a dash", "- Change only `.github/workflows/ci.yml`."],
    ["after blanks, a quote and a heading", "  > ## Change only .github/workflows/ci.yml"],
    ["in small letters", "change only `.github/workflows/ci.yml`."],
    ["with \\r\\n", "Why: x.\r\nChange only `.github/workflows/ci.yml`.\r\nDone when: y.\r\n"],
    ["the dots of a path end no sentence", "Change only `server/a.ts`, `server/b.test.ts` and `.github/workflows/ci.yml`."],
    ["a word that takes out after it", "Change only `.github/workflows/ci.yml`, not `server/`."],
    ["more after the first sentence", "Change only `.github/workflows/ci.yml`. Change no markdown file."],
  ])("%s", (_, body) => {
    expect(changesWorkflows(body)).toBe(true);
  });
});

describe("a ticket that does not", () => {
  test.each([
    ["no workflow at all", "Change only `server/owner.ts`."],
    ["a reason", "Why: `.github/workflows/ci.yml` runs the tests.\nChange only `server/owner.ts`."],
    ["a check", "Done when: `.github/workflows/ci.yml` passes.\nChange only `server/owner.ts`."],
    ["must not change", "The build must not change `.github/workflows/ci.yml`.\nChange only `server/owner.ts`."],
    ["the job that runs a test", "- The job `test` in `.github/workflows/ci.yml` runs `npm test`.\nChange only `server/owner.ts`."],
    [".github/CODEOWNERS", "Change only `.github/CODEOWNERS`."],
    ["in a later sentence", "Change only `server/owner.ts`. Its tests run in `.github/workflows/ci.yml`."],
    ["change nothing, in a later sentence", "Change only `server/owner.ts`. Change nothing in `.github/workflows/`."],
    ["not at the start of the line", "Then: Change only `.github/workflows/ci.yml`."],
    ["change nothing in it", "Change nothing in `.github/workflows/`."],
    ["no", "Change only `server/`, no file in `.github/workflows/`."],
    ["not", "Change only `server/`, not `.github/workflows/`."],
    ["nothing", "Change only `server/` and nothing in `.github/workflows/`."],
    ["never", "Change only `server/` and never `.github/workflows/`."],
    ["none", "Change only `server/`, none of `.github/workflows/`."],
    ["except", "Change only files in `.github/` except `.github/workflows/`."],
    ["without", "Change only `server/` without `.github/workflows/`."],
    ["but", "Change only `server/` but `.github/workflows/` stays."],
  ])("%s", (_, body) => {
    expect(changesWorkflows(body)).toBe(false);
  });
});
