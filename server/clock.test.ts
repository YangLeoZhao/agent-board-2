// All time comes from the Clock, and nothing is random: no file the server runs
// reads the wall clock, sets a real timer, or draws a random number. `new Date` with a time
// in its brackets only holds that time.
import { readFileSync, readdirSync } from "node:fs";
import { expect, test } from "vitest";

const DIR = new URL(".", import.meta.url);
const FORBIDDEN = /\bDate\.now\b|\bnew Date\b(?!\(\s*[^\s)])|(?<!\bnew )\bDate\(|\bperformance\.now\b|\bsetTimeout\b|\bsetInterval\b|\bMath\.random\b/;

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
  for (const line of ["new Date( )", "new Date", "new Date(", "Date()"]) expect(FORBIDDEN.test(line)).toBe(true);
  expect(FORBIDDEN.test("new Date(ts).toISOString()")).toBe(false);
});

// The production Clock is the one reader of the wall clock in everything the server and the
// health Worker run: every non-test file under server/, its adapters (github/, prod/) included.
// The simulation and the test helpers keep their own virtual clocks and are not the server.
test("in all of server/, only server/prod/clock.ts reads the wall clock", () => {
  const walk = (dir: URL): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? (["test", "sim"].includes(e.name) && dir.href === DIR.href ? [] : walk(new URL(`${e.name}/`, dir)).map((f) => `${e.name}/${f}`)) : [e.name]);
  const files = walk(DIR).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".d.ts"));
  expect(files).toEqual(expect.arrayContaining(["prod/clock.ts", "prod/wiring.ts", "github/auth.ts", "github/alerts.ts", "health-worker.ts"]));
  const readers = files.filter((f) => readFileSync(new URL(f, DIR), "utf8").split("\n").some((l) => FORBIDDEN.test(l)));
  expect(readers).toEqual(["prod/clock.ts"]);
  expect(readFileSync(new URL("prod/wiring.ts", DIR), "utf8")).toMatch(/clock: wallClock/);
});
