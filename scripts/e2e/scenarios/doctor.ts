// What the doctor's scenarios share (scenarios-doctor*.test.ts): the doctor's key and door, a ticket parked with a
// proposal for it, and the alert a person reads. Each file has its own stack, so each makes these once for itself.
import { createHash } from "node:crypto";
import { expect } from "vitest";
import type { LocalStack } from "../local.ts";
import type { Plan } from "../world.ts";
import { approved, fresh } from "./common.ts";

const DOCTOR = "fake-doctor-credential";

export function doctorOn(getStack: () => LocalStack) {
  let ids: { doctor: number; second: number } | null = null;
  // The doctor's key and the open door, once for all the tests here; the second runner is the stack's own.
  const ready = async () => {
    const stack = getStack();
    if (ids !== null) return ids;
    const doctor = await stack.owner.runnerAdd("doctor", createHash("sha256").update(DOCTOR).digest("hex"), ["propose"]);
    await stack.owner.door(true);
    return (ids = { doctor, second: stack.reviewer });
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

  return { ready, proposed, told };
}
