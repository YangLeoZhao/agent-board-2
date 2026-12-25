// The doctor's proposal with one runner's no, on the local stack (see scenarios-doctor.test.ts): it is dropped and a
// person is told.
import { expect, test } from "vitest";
import { eventually } from "./scenarios/common.ts";
import { doctorOn } from "./scenarios/doctor.ts";
import { registerScenarioGroup } from "./scenarios-harness.ts";

registerScenarioGroup([], (getStack) => {
  const { ready, proposed, told } = doctorOn(getStack);

  test("one runner's no drops the proposal, and a person is told", async () => {
    const { stack, o, parent, proposal, now } = await proposed("vetoed", ["yes", "no"]);
    const { second } = await ready();
    await eventually("the proposal dropped", async () => (await now()).state !== "open", stack.patienceMs);
    const x = await now();
    expect(x).toMatchObject({ state: "dropped", reason: "veto", ticket: null });
    expect(x.answers.find((a) => a.runner === second)).toMatchObject({ weakens_nothing: false, note: "The scripted check says no." });
    expect(stack.lines.filter((l) => l.endsWith(`runner: P${proposal}: answered: veto`))).toHaveLength(1);
    await eventually("the alert", told(parent, "was refused by a checker"), stack.patienceMs);
    expect((await o.ticket(parent)).phase).toBe("parked");
  }, 240_000);
});
