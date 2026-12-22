// #259: with every build failing on the environment, the sim's runners trip the builds-failing
// tripwire, a paused runner's polls are refused (the sim's PausedLease check), and the drain's
// acknowledgement lets it lease again (PauseLifted). Its plant: plants-harness.ts.
import { expect, test } from "vitest";
import { runSeed } from "./world.ts";

test("a broken factory trips the tripwire, and a paused runner's polls are refused", async () => {
  let tripped = 0;
  let refused = 0;
  for (let seed = 1; seed <= 20; seed++) {
    await runSeed(seed, {
      brokenBuilds: true,
      onPausedPoll: () => void refused++,
      onEnd: async (db) => void (tripped += db.exec("SELECT COUNT(*) AS n FROM faults WHERE class = 'builds-failing'")[0]!.n as number),
    });
  }
  expect(tripped).toBeGreaterThan(0);
  expect(refused).toBeGreaterThan(0);
}, 120_000);
