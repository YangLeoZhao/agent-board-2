// The nine scenarios of design §6 on the local stack (local.ts), split across three files
// (scenarios.test.ts, scenarios-mid.test.ts, scenarios-edge.test.ts) so CI shards and local
// workers run them side by side (#248). Every file asserts its scenarios' declared counts and
// replays its full event log to the same end state.
import { expect, test } from "vitest";
import { SCENARIOS } from "./scenarios/index.ts";
import { registerScenarioGroup, SCENARIO_GROUPS } from "./scenarios-harness.ts";

test("every scenario in SCENARIOS belongs to exactly one e2e test file", () => {
  const all = [...SCENARIO_GROUPS.main, ...SCENARIO_GROUPS.mid, ...SCENARIO_GROUPS.edge].sort();
  expect(all).toEqual(SCENARIOS.map((s) => s.id).sort());
});

registerScenarioGroup(SCENARIO_GROUPS.main);
