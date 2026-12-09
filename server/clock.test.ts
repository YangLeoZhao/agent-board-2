// All time comes from the Clock, and nothing is random: no file the server runs
// reads the wall clock, sets a real timer, or draws a random number.
import { readFileSync, readdirSync } from "node:fs";
import { expect, test } from "vitest";

const DIR = new URL(".", import.meta.url);
const FORBIDDEN = /\bDate\.now\b|\bnew Date\b|\bperformance\.now\b|\bsetTimeout\b|\bsetInterval\b|\bMath\.random\b/;

test("the server's files take time only from the Clock", () => {
  const files = readdirSync(DIR).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  expect(files).toEqual(expect.arrayContaining(["do.ts", "effects.ts", "faults.ts", "observer.ts", "sql.ts", "store.ts"]));
  const found = files.flatMap((f) => readFileSync(new URL(f, DIR), "utf8").split("\n").filter((l) => FORBIDDEN.test(l)).map((l) => `${f}: ${l.trim()}`));
  expect(found).toEqual([]);
});

test("the search finds what it looks for", () => {
  for (const line of ["Date.now()", "new Date()", "performance.now()", "setTimeout(f, 1)", "setInterval(f)", "Math.random()"]) {
    expect(FORBIDDEN.test(line)).toBe(true);
  }
});
