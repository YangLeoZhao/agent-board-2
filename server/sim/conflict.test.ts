// #303: GitHub starts no CI for a PR that conflicts with main. The factory notices after ci_start_s,
// tries to bring main in, and rebuilds on the conflict: the ticket ends merged. Its plant: plants-harness.ts.
import { expect, test } from "vitest";
import { ENV } from "../test/world.ts";
import { runSeed } from "./world.ts";

test("a PR that opens conflicting and gets no CI run is rebuilt and merged, not waited on or parked", async () => {
  const { ci_start_s, ci_timeout_s } = ENV.config.timers;
  let timeouts = 0;
  let rebuilt = 0;
  for (let seed = 1; seed <= 20; seed++) {
    await runSeed(seed, {
      conflictAtOpen: true, // fails if a ticket ends with its conflict unanswered
      onEnd: async (db) => {
        const rows = (q: string) => db.exec(q) as { ticket_id: number; ts: number }[];
        for (const out of rows("SELECT ticket_id, ts FROM events WHERE kind = 'CiTimedOut' AND rejected IS NULL")) {
          timeouts++;
          const opened = rows(`SELECT ticket_id, ts FROM events WHERE kind = 'JobReported' AND ticket_id = ${out.ticket_id} ORDER BY seq`)[0]!;
          const waited = (out.ts - opened.ts) / 1000;
          expect(waited, `seed ${seed} T${out.ticket_id}`).toBeGreaterThanOrEqual(ci_start_s);
          expect(waited, `seed ${seed} T${out.ticket_id}`).toBeLessThan(ci_timeout_s / 2);
          expect(db.exec(`SELECT phase FROM tickets WHERE id = ${out.ticket_id}`), `seed ${seed}`).toEqual([{ phase: "merged" }]);
        }
        expect(db.exec("SELECT 1 FROM events WHERE actions LIKE '%\"CiEnv\"%'"), `seed ${seed}`).toEqual([]); // no rerun
        rebuilt += db.exec("SELECT COUNT(*) AS n FROM jobs WHERE cause = 'conflict'")[0]!.n as number;
      },
    });
  }
  expect(timeouts).toBeGreaterThanOrEqual(20);
  expect(rebuilt).toBe(timeouts); // each timeout led to one rebuild
}, 120_000);
