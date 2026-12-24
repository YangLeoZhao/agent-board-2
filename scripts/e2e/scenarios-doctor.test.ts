// The doctor's loop with no person in it (#406), on the local stack: a ticket parks on its budget, a proposal comes in
// through the doctor's door, and both runners check it (runner/check.ts). Two passes: the window passes, the machine
// approves, the fix is built and merged, and the parent is built again and merged. One no, or one runner that never
// answers: the proposal is dropped and a person is told. Local only: it moves the Worker's clock over the 15 minutes
// and the 2 hours. The harness then replays the log, so every deadline held on the events' own times.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { LIMIT_MS, WINDOW_MS } from "../../core/door.ts";
import { TRIES } from "../../runner/check.ts";
import { actions, approved, eventually, fresh, made } from "./scenarios/common.ts";
import { registerScenarioGroup } from "./scenarios-harness.ts";
import type { Plan } from "./world.ts";

const DOCTOR = "fake-doctor-credential";

registerScenarioGroup([], (getStack) => {
  let ids: { doctor: number; second: number } | null = null;
  // The doctor's key, the open door and the second runner, once for all the tests here.
  const ready = async () => {
    const stack = getStack();
    if (ids !== null) return ids;
    const doctor = await stack.owner.runnerAdd("doctor", createHash("sha256").update(DOCTOR).digest("hex"), ["propose"]);
    await stack.owner.door(true);
    return (ids = { doctor, second: await stack.startSecondRunner() });
  };

  const door = async (method: string, path: string, body?: object): Promise<any> => {
    const res = await fetch(`${getStack().url}/doctor/${path}`, {
      method, headers: { authorization: `Bearer ${DOCTOR}`, "idempotency-key": `e2e-${JSON.stringify(body ?? {}).length}-${Date.now()}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(res.status, `${method} /doctor/${path}`).toBe(200);
    return res.json();
  };

  // A ticket parked on its budget, and the doctor's proposal for it. Each review of the first three attempts asks for
  // changes, which spends the budget; the fourth is accepted.
  async function proposed(name: string, check: Plan["check"]) {
    const stack = getStack();
    const o = stack.owner;
    await ready();
    const f = fresh(`${name}-parent`);
    const parent = await approved(stack, "doctor", f.words, { build: [1, 2, 3, 4].map((n) => ({ write: { [f.path]: `${f.text}${n}\n` } })), review: ["changes", "changes", "changes", "approve"] });
    expect((await o.phase(parent, "parked", stack.patienceMs)).park_reason).toBe("budget-work");
    const mine = (await door("GET", "parked")).parked.find((t: { id: number }) => t.id === parent);
    expect(mine.refused).toEqual({ retry: null, supersede: null });
    const fix = fresh(`${name}-fix`);
    const body = stack.body(fix.words, { build: [{ write: { [fix.path]: fix.text } }], ...(check === undefined ? {} : { check }) });
    const { proposal } = await door("POST", "proposals", { parent, park: mine.park, title: `e2e ${name}'s fix`, body, then: "retry" });
    return { stack, o, f, fix, parent, proposal: proposal as number, now: async () => (await o.proposals()).find((p) => p.id === proposal)! };
  }
  // What the owner reads: the alert GitHub holds.
  const told = (parent: number, words: string) => async () =>
    getStack().gh.alertIssues().some((i) => [i.body, ...i.comments.map((c) => c.body)].some((b) => b.includes(`The doctor's fix for T${parent} ${words}`)));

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

  test("one runner that never answers: not approved after the window, dropped at the limit, and a person is told", async () => {
    const { stack, o, parent, proposal, now } = await proposed("unanswered", ["yes", "silent"]);
    const silences = () => stack.lines.filter((l) => l.endsWith(`runner: P${proposal}: check.json is not a valid form, nothing is sent`)).length;
    await eventually("one answer, and the other runner's last try", async () => (await now()).answers.length === 1 && silences() === TRIES, 2 * stack.patienceMs);
    await stack.advance(WINDOW_MS);
    await eventually("both runners asking for work again", async () => (await o.runners()).filter((r) => r.last_seen_at !== null && r.last_seen_at > Date.now() + WINDOW_MS).length === 2, stack.patienceMs);
    expect(await now()).toMatchObject({ state: "open", ticket: null });
    await stack.advance(LIMIT_MS);
    await eventually("the proposal dropped", async () => (await now()).state !== "open", stack.patienceMs);
    expect(await now()).toMatchObject({ state: "dropped", reason: "timeout", ticket: null });
    await eventually("the alert", told(parent, "did not get its two passes within 2 hours"), stack.patienceMs);
    expect((await o.ticket(parent)).phase).toBe("parked");
    expect(silences()).toBe(TRIES);
  }, 300_000);
});
