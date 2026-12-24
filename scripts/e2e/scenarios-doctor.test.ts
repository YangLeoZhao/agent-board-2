// The doctor's loop closed with no person in it (#406), on the local stack: a ticket parks on its budget, a proposal
// comes in through the doctor's door, both runners check it (runner/check.ts), the window passes, the machine approves,
// the fix is built and merged, and the parent is built again and merged. Local only: it moves the Worker's clock over
// the 15-minute window. The harness then replays the log, so every deadline held on the events' own times.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { WINDOW_MS } from "../../core/door.ts";
import { actions, approved, eventually, fresh, made } from "./scenarios/common.ts";
import { registerScenarioGroup } from "./scenarios-harness.ts";

const DOCTOR = "fake-doctor-credential";

registerScenarioGroup([], (getStack) => {
  test("a parked ticket is fixed and merged by the doctor, two runners' checks and the machine", async () => {
    const stack = getStack();
    const o = stack.owner;
    const doctor = async (method: string, path: string, body?: object): Promise<any> => {
      const res = await fetch(`${stack.url}/doctor/${path}`, {
        method, headers: { authorization: `Bearer ${DOCTOR}`, "idempotency-key": "e2e-1" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(res.status, `${method} /doctor/${path}`).toBe(200);
      return res.json();
    };
    const proposer = await o.runnerAdd("doctor", createHash("sha256").update(DOCTOR).digest("hex"), ["propose"]);
    await o.door(true);

    // Each review of the first three attempts asks for changes, which spends the budget; the fourth is accepted.
    const f = fresh("doctor-parent");
    const parent = await approved(stack, "doctor", f.words, { build: [1, 2, 3, 4].map((n) => ({ write: { [f.path]: `${f.text}${n}\n` } })), review: ["changes", "changes", "changes", "approve"] });
    const parked = await o.phase(parent, "parked", stack.patienceMs);
    expect(parked.park_reason).toBe("budget-work");

    const mine = (await doctor("GET", "parked")).parked.find((t: { id: number }) => t.id === parent);
    expect(mine.refused).toEqual({ retry: null, supersede: null });
    const fix = fresh("doctor-fix");
    const { proposal } = await doctor("POST", "proposals", {
      parent, park: mine.park, title: "e2e doctor's fix", body: stack.body(fix.words, { build: [{ write: { [fix.path]: fix.text } }] }), then: "retry",
    });
    made.tickets++; // the fix's own ticket, once the machine makes it
    const mineNow = async () => (await o.proposals()).find((p) => p.id === proposal)!;

    // The second runner's first act is the check; the first one's comes after the lease request it is holding.
    const second = await stack.startSecondRunner();
    await eventually("both runners' checks", async () => (await mineNow()).answers.length === 2, stack.patienceMs);
    const checked = await mineNow();
    expect(checked.answers.map((a) => a.runner).sort()).toEqual([1, second]);
    expect(checked.answers.map((a) => a.runner)).not.toContain(proposer);
    for (const a of checked.answers) expect(a).toMatchObject({ addresses_failure: true, within_ask: true, weakens_nothing: true, small_enough: true, note: "The scripted check passes." });
    // Two passes, and still it waits for the window.
    expect(checked).toMatchObject({ state: "open", ticket: null });
    expect((await o.ticket(parent)).phase).toBe("parked");

    await stack.advance(WINDOW_MS);
    await eventually("the machine's approval", async () => (await mineNow()).ticket !== null, stack.patienceMs);
    const id = (await mineNow()).ticket!;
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
