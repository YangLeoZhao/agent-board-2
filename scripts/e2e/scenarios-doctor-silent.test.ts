// The doctor's proposal with one runner that never answers, on the local stack (see scenarios-doctor.test.ts): not
// approved after the window, dropped at the limit, and a person is told. Local only: it moves the Worker's clock.
import { expect, test } from "vitest";
import { LIMIT_MS, WINDOW_MS } from "../../core/door.ts";
import { TRIES } from "../../runner/check.ts";
import { eventually } from "./scenarios/common.ts";
import { doctorOn } from "./scenarios/doctor.ts";
import { registerScenarioGroup } from "./scenarios-harness.ts";

registerScenarioGroup([], (getStack) => {
  const { proposed, told } = doctorOn(getStack);

  test("one runner that never answers: not approved after the window, dropped at the limit, and a person is told", async () => {
    const { stack, o, parent, proposal, now } = await proposed("unanswered", ["yes", "silent"]);
    const silences = () => stack.lines.filter((l) => l.endsWith(`runner: P${proposal}: check.json is not a valid form, nothing is sent`)).length;
    await eventually("one answer, and the other runner's last try", async () => (await now()).answers.length === 1 && silences() === TRIES, 2 * stack.patienceMs);
    await stack.advance(WINDOW_MS);
    const restarted = Date.now();
    await eventually("both runners asking for work again", async () => (await o.runners()).filter((r) => r.last_seen_at !== null && r.last_seen_at > restarted + WINDOW_MS).length === 2, stack.patienceMs);
    expect(await now()).toMatchObject({ state: "open", ticket: null });
    await stack.advance(LIMIT_MS);
    await eventually("the proposal dropped", async () => (await now()).state !== "open", stack.patienceMs);
    expect(await now()).toMatchObject({ state: "dropped", reason: "timeout", ticket: null });
    await eventually("the alert", told(parent, "did not get its two passes within 2 hours"), stack.patienceMs);
    expect((await o.ticket(parent)).phase).toBe("parked");
    expect(silences()).toBe(TRIES);
  }, 300_000);
});
