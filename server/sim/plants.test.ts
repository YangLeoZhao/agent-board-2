// Planted bugs split across plants.test.ts and plants-2..5.test.ts so CI
// shards and local workers run them side by side (#248). Same plants, same budgets, same checks.
import { describe, expect, it } from "vitest";
import { FAILURE, PLANTS, PLANTS_GROUPS, registerPlantsGroup, sim, withPlanted } from "./plants-harness.ts";
import { runSeed } from "./world.ts";

registerPlantsGroup(0);

describe("planted bugs (action count)", () => {
  // Only the run's action counts see an action that stops firing: here the owner's Stop, always refused.
  // Over the seeds that fire Stop on this tree, the planted copy runs clean and reports it missing.
  it("catches an action that never fires (the owner's Stop refused) by its zero count alone", async () => {
    let n = 1;
    while ((await runSeed(n)).actions.Stop === 0 && n < 50) n++;
    expect(n, "Stop fires in none of the first 50 seeds").toBeLessThan(50);
    await withPlanted([["core/step.ts", [['need(c.ticketAction(c.ticket(e.payload.ticket).id, "Stop"));', "need(false);"]]]], async (dir) => {
      const out = await sim(dir, "--seeds", String(n));
      expect(out).not.toMatch(FAILURE);
      expect(out).toMatch(/missing Ticket actions \(\d+\): (.*, )?Stop(,|$)/m);
    });
  }, 300_000);

  it("covers every plant across the plant test files", () => {
    const count = Array.from({ length: PLANTS_GROUPS }, (_, g) => g).reduce(
      (sum, g) => sum + PLANTS.filter((_, i) => i % PLANTS_GROUPS === g).length,
      0,
    );
    expect(count).toBe(PLANTS.length);
  });
});
