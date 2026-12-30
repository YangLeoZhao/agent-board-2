// The nine scenarios of design §6 on the local stack (local.ts), split across three files
// (scenarios.test.ts, scenarios-mid.test.ts, scenarios-edge.test.ts) so CI shards and local
// workers run them side by side (#248). Every file asserts its scenarios' declared counts and
// replays its full event log to the same end state.
import { expect, test } from "vitest";
import type { Owner } from "./owner.ts";
import { leaseBoundMs, runnerOnline } from "./scenarios/common.ts";
import { SCENARIOS } from "./scenarios/index.ts";
import { runnerDiesWith } from "./scenarios/s3-runner-dies.ts";
import { movingMain } from "./scenarios/s4-moving-main.ts";
import { registerScenarioGroup, SCENARIO_GROUPS } from "./scenarios-harness.ts";
import { counted, type World } from "./world.ts";

test("every scenario in SCENARIOS belongs to exactly one e2e test file", () => {
  const all = [...SCENARIO_GROUPS.main, ...SCENARIO_GROUPS.mid, ...SCENARIO_GROUPS.edge].sort();
  expect(all).toEqual(SCENARIOS.map((s) => s.id).sort());
});

registerScenarioGroup(SCENARIO_GROUPS.main, (getStack) => {
  // #237: the stack with §6.3's kill changed: the ticket §6.3 makes is `made.id`, and `kill` runs in place of the kill.
  function killedBy(kill: (id: number) => Promise<void>): { w: World; made: { id: number } } {
    const stack = getStack();
    const made = { id: 0 };
    const o: Owner = Object.create(stack.owner);
    o.create = async (title, body) => (made.id = await stack.owner.create(title, body));
    // The stack keeps its runner: one started through `w` is the stack's to kill.
    const w = Object.create(stack, { owner: { value: o }, killRunner: { value: () => kill(made.id) }, startRunner: { value: () => stack.startRunner() } });
    return { w, made };
  }
  // The runner was killed since line `since` of the stack's log, and started again after.
  const runnerBack = (since: number) => {
    const lines = getStack().lines.slice(since);
    const killed = lines.findLastIndex((l) => l.endsWith("runner: killed"));
    return killed !== -1 && lines.findLastIndex((l) => l.endsWith("runner: started")) > killed;
  };

  // The kill landed late (a password typed late, #237): the ticket merged first. §6.3 fails within the lease's bound,
  // saying so, and the runner is started again.
  test("§6.3 whose ticket merges before the kill fails within the lease's bound, and leaves the runner running", async () => {
    const stack = getStack();
    const since = stack.lines.length;
    let killedAt = 0;
    const { w } = killedBy(async (id) => {
      await stack.owner.phase(id, "merged", stack.patienceMs);
      await stack.killRunner();
      killedAt = Date.now();
    });
    await expect(runnerDiesWith(3_000).run(w)).rejects.toThrow(/assertion failed: the build was still running when the runner was killed \(reported: /);
    expect(Date.now() - killedAt).toBeLessThan(leaseBoundMs(stack));
    expect(runnerBack(since), "the runner started again after the kill").toBe(true);
    await runnerOnline(stack, stack.patienceMs);
  });

  // A failure inside §6.3 after the kill costs the next scenario nothing: its runner is back.
  test("a failure inside §6.3 after the kill, then §6.4 passes", async () => {
    const stack = getStack();
    const since = stack.lines.length;
    const { w, made } = killedBy(async () => {
      await stack.killRunner();
      throw new Error("planted: §6.3 fails after the kill");
    });
    await expect(runnerDiesWith(10_000).run(w)).rejects.toThrow("planted: §6.3 fails after the kill");
    expect(runnerBack(since), "the runner started again after the kill").toBe(true);
    counted.asserts = 0;
    await runnerOnline(stack, stack.patienceMs);
    await movingMain.run(stack);
    expect(counted.asserts).toBe(movingMain.asserts);
    await stack.owner.phase(made.id, "merged", stack.patienceMs); // the killed job, taken again: the factory settles
  });
});
