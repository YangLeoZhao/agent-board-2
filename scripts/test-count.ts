// How many tests CI ran, against scripts/tests.floor. Each CI shard writes vitest's JSON report as
// tests-<i>-of-<n>.json (scripts/vitest-tmp.sh); the `test` job reads them all through
// server/sim/check-aggregate.ts and fails if a shard's report is missing or fewer tests passed
// than the floor. The number is a floor, not an exact count like scripts/mutants.count: nearly
// every ticket adds a test. A change that removes tests on purpose lowers it, on an owner path; it
// never rises by itself. Only `passed` counts, not skipped or todo, and each shard once, under its
// exact name. CI only: a developer's machine skips some tests. No npm import: the `test` job does
// not run `npm ci`.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPORT = /^tests-(\d+)-of-(\d+)\.json$/;

export type Report = { readonly name: string; readonly statuses: readonly string[] };

export function readReports(dir: string): Report[] {
  return readdirSync(dir).filter((f) => REPORT.test(f)).sort().map((name) => {
    const json = JSON.parse(readFileSync(join(dir, name), "utf8")) as { testResults: { assertionResults: { status: string }[] }[] };
    return { name, statuses: json.testResults.flatMap((f) => f.assertionResults.map((a) => a.status)) };
  });
}

export function readFloor(): number {
  return Number(readFileSync(new URL("./tests.floor", import.meta.url), "utf8").trim());
}

export function countProblems(reports: readonly Report[], floor: number): { ran: number; problems: string[] } {
  const problems: string[] = [];
  const shards: { i: number; n: number }[] = [];
  let ran = 0;
  for (const r of reports) {
    const m = r.name.match(REPORT);
    const i = Number(m?.[1]);
    const n = Number(m?.[2]);
    if (!m || i < 1 || i > n || r.name !== `tests-${i}-of-${n}.json`) problems.push(`${r.name} is not the report of a shard`);
    else if (shards.some((s) => s.i === i && s.n === n)) problems.push(`two reports of shard ${i} of ${n}`);
    else {
      shards.push({ i, n });
      ran += r.statuses.filter((s) => s === "passed").length;
    }
  }
  const ns = [...new Set(shards.map((s) => s.n))].sort((a, b) => a - b);
  if (shards.length === 0) problems.push("no report at all");
  else if (ns.length > 1) problems.push(`the reports disagree on the number of shards: ${ns.join(", ")}`);
  else {
    const n = ns[0]!;
    for (let i = 1; i <= n; i++) if (!shards.some((s) => s.i === i)) problems.push(`no report of shard ${i} of ${n}`);
  }
  if (!Number.isInteger(floor) || floor < 1) problems.push(`scripts/tests.floor holds ${floor}, not a whole number above 0`);
  else if (ran < floor) problems.push(`${ran} tests ran, scripts/tests.floor says at least ${floor}`);
  return { ran, problems };
}
