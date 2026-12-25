// The doctor's loop with no person in it (#406), on the local stack: a ticket parks on its budget, a proposal comes in
// through the doctor's door, and both runners check it (runner/check.ts). Two passes: the window passes, the machine
// approves, the fix is built and merged, and the parent is built again and merged. One no, or one runner that never
// answers: the proposal is dropped and a person is told (scenarios-doctor-veto.test.ts, scenarios-doctor-silent.test.ts).
// Local only: it moves the Worker's clock over the 15 minutes and the 2 hours. The harness then replays the log, so
// every deadline held on the events' own times.
import { expect, test } from "vitest";
import { WINDOW_MS } from "../../core/door.ts";
import { actions, eventually, made } from "./scenarios/common.ts";
import { doctorOn } from "./scenarios/doctor.ts";
import { registerScenarioGroup } from "./scenarios-harness.ts";

registerScenarioGroup([], (getStack) => {
  const { ready, proposed } = doctorOn(getStack);

  test("a parked ticket is fixed and merged by the doctor, two runners' checks and the machine", async () => {
    const { stack, o, f, fix, parent, proposal, now } = await proposed("doctor", undefined);
    made.tickets++; // the fix's own ticket, once the machine makes it
    const { doctor, second } = await ready();
    await eventually("both runners' checks", async () => (await now()).answers.length === 2, stack.patienceMs);
    const checked = await now();
    expect(checked.answers.map((a) => a.runner).sort()).toEqual([1, second]);
    expect(checked.answers.map((a) => a.runner)).not.toContain(doctor);
    for (const a of checked.answers) expect(a).toMatchObject({ addresses_failure: true, within_ask: true, weakens_nothing: true, small_enough: true, note: "The scripted check says yes." });
    // Two passes, and still it waits for the window.
    expect(checked).toMatchObject({ state: "open", ticket: null });
    expect((await o.ticket(parent)).phase).toBe("parked");

    await stack.advance(WINDOW_MS);
    await eventually("the machine's approval", async () => (await now()).ticket !== null, stack.patienceMs);
    const id = (await now()).ticket!;
    await o.phase(id, "merged", stack.patienceMs);
    await eventually("the parent retried", async () => (await o.ticket(parent)).phase !== "parked", stack.patienceMs);
    await o.phase(parent, "merged", stack.patienceMs);

    const did = await actions(o, parent);
    expect(did.filter((a) => a === "Approve"), "the owner approved the parent once").toHaveLength(1);
    expect(did.filter((a) => a === "MachineRetry"), "the machine retried it once").toHaveLength(1);
    expect(await actions(o, id), "nobody approved the fix").not.toContain("Approve");
    expect(stack.gh.git(["show", `main:${fix.path}`])).toBe(fix.text.trim());
    expect(stack.gh.git(["show", `main:${f.path}`])).toBe(`${f.text}4`);
    expect(stack.lines.filter((l) => l.endsWith(`runner: P${proposal}: answered: pass`))).toHaveLength(2);
  }, 240_000);
});
