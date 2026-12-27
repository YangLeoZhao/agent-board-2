// The doctor's door in `step` and the store (#406, spec Door): the rules at their edges, what the owner's
// acts do at each stage, and what the machine may never start. core/step.random.test.ts holds the same code to
// core/door.ts on random events; the sweep that sends FixStep is server/do.ts.
import { afterAll, describe, expect, test } from "vitest";
import { BODY_MAX, DAY_MS, LIMIT_MS, NOTE_MAX, TITLE_MAX, WINDOW_MS, type Refusal } from "../core/door.ts";
import { ownerRefusal } from "../core/step.ts";
import { initial, sha } from "../core/test/fixture.ts";
import type { EventPayloads, FaultRow, TicketId, TicketRow } from "../core/types.ts";
import { MANIFEST_KEY, dumpAll, exportSnapshot, restoreSnapshot, type Manifest } from "./export.ts";
import { importHistory, importPhrase } from "./import.ts";
import { historyCount, init, load, row, startAfresh } from "./store.ts";
import { MemoryBucket } from "./test/bucket.ts";
import { DOCTOR, DoorRun, OUTSIDE, YES, fixOf } from "./test/door.ts";
import { SCHEMA, dump, envOf, memory, opened } from "./test/harness.ts";

afterAll(() => {
  for (const run of opened.splice(0)) run.rebuilt();
});

const refused = { rejected: "not-enabled", actions: [] };
const fault = (r: DoorRun, subject: string): FaultRow | undefined => Object.values(r.state.faults).findLast((f) => f.class === "doctor" && f.subject === subject);

describe("a fix, from the proposal to the parent's retry", () => {
  const r = new DoorRun();
  const parent = r.parked();
  const was = r.ticket(parent);
  const proposal = r.propose(parent);
  const at = r.proposal().proposed_at;

  test("a proposal is a row, and no ticket", () => {
    expect(r.proposal()).toEqual({
      id: 1, parent, park_seq: was.phase_seq, parent_approval: 1, proposer: DOCTOR, proposed_at: r.ts, after_merge: "retry",
      title: `Fix T${parent}`, body: "Why, what, how.", answers: [], state: "open", reason: null, ticket: null,
    });
    expect(Object.keys(r.state.tickets)).toHaveLength(1);
    expect(r.last!.actions).toEqual(["Door.Propose"]);
    expect(r.db.exec("SELECT ticket_id FROM events ORDER BY seq DESC LIMIT 1")).toEqual([{ ticket_id: parent }]);
  });

  test("two passes of the factory's own runners, and the window over to the millisecond, make it a ticket that builds", () => {
    expect(r.sendAt(at + 2000, "FixStep", { proposal })).toMatchObject(refused);
    r.check(proposal, 1);
    r.check(proposal, 2);
    expect(r.sendAt(at + WINDOW_MS - 1, "FixStep", { proposal })).toMatchObject(refused);
    expect(r.sendAt(at + WINDOW_MS, "FixStep", { proposal })).toMatchObject({ rejected: null, actions: ["Door.ApproveFix"] });
    const fix = r.ticket(2);
    expect(r.proposal(proposal)).toMatchObject({ state: "approved", ticket: 2 });
    expect(fix).toMatchObject({
      title: `Fix T${parent}`, body: "Why, what, how.", lane: "factory", hard: false, phase: "build", approved: true, approved_hash: fix.spec_hash,
      approval_no: 0, approved_by: "door", max_work: 2, max_env: 2, branch: "factory/T2-1", pr_gen: 1,
    });
    expect(r.jobOf(2)).toMatchObject({ kind: "build", cause: "approve", state: "queued", inputs: { branch: "factory/T2-1", ticket: { title: fix.title, body: fix.body } } });
    // Filed under the fix: a busy ticket has an event of its own.
    expect(r.db.exec("SELECT ticket_id, json_extract(ticket_after, '$.title') AS title FROM events ORDER BY seq DESC LIMIT 1")).toEqual([{ ticket_id: 2, title: fix.title }]);
  });

  test("once it has merged, the parent builds again on the approval it had", () => {
    expect(r.step1(proposal)).toMatchObject(refused); // it owes nothing while the fix is built
    r.merge(2);
    expect(r.last!.actions).toEqual(["MergeOk", "Door.Merge"]);
    expect(r.step1(proposal)).toMatchObject({ rejected: null, actions: ["Door.AfterFix", "MachineRetry"] });
    const now = r.ticket(parent);
    expect(now).toMatchObject({ phase: "build", work_used: 0, env_used: 0, rev_yes: [] });
    for (const k of ["approved", "approved_hash", "approval_no", "approved_by", "approved_seq", "spec_hash", "version", "max_work", "max_env", "branch"] as const) expect(now[k], k).toEqual(was[k]);
    expect(r.jobOf(parent)).toMatchObject({ kind: "build", cause: "approve", approval_no: 1 });
    expect(r.proposal(proposal).state).toBe("retried");
    expect(r.step1(proposal)).toMatchObject(refused);
  });

  test("one retry for each approval: parked again, only a supersede may be proposed, until the owner approves", () => {
    r.exhaust(parent);
    expect(r.refusal(parent)).toBe("retry-used");
    expect(r.refusal(parent, "supersede")).toBeNull();
    r.approve(parent);
    r.exhaust(parent);
    expect(r.refusal(parent)).toBeNull();
  });
});

test("a supersede archives the parent and raises its fault with the merged fix's step, in one event", () => {
  const r = new DoorRun();
  const { parent, proposal, fix } = r.landed("supersede");
  expect(r.step1(proposal)).toMatchObject({ rejected: null, actions: ["Door.AfterFix"] });
  expect(r.ticket(parent)).toMatchObject({ archived: true, phase: "parked" });
  expect(r.proposal(proposal)).toMatchObject({ state: "superseded", reason: null });
  expect(fault(r, `T${parent}`)).toMatchObject({ detail: { reason: "superseded", ticket: parent, fix }, raised_seq: r.seq });
  expect(r.last!.effects.map((e) => e.kind)).toEqual(["Notify"]);
  // Its owner may still approve it, as any archived ticket that is not a fix; the door watches it no more.
  expect(r.approve(parent)).toMatchObject({ rejected: null, actions: ["Approve"] });
  r.exhaust(parent);
  expect(r.refusal(parent)).toBe("not-parked");
});

describe("every reason a proposal is refused, by `step` too", () => {
  const cases: [Refusal, (r: DoorRun) => TicketId, ("retry" | "supersede")?][] = [
    ["door-closed", (r) => { const p = r.parked(); r.send("DoorSet", { open: false }); return p; }],
    ["breaker", (r) => { const p = r.parked(); trip(r); return p; }],
    ["systemic", (r) => { const p = r.parked(); r.send("Halted", { reason: "owner", note: null }); return p; }],
    ["not-parked", (r) => { const p = r.create(); r.approve(p); return p; }],
    ["fix-of-fix", (r) => { const { fix } = r.approved(r.parked()); r.exhaust(fix); return fix; }],
    ["not-healable", (r) => { const p = r.parked(); r.send("Stopped", { ticket: p }); return p; }],
    ["already-proposed", (r) => { const p = r.parked(); const x = r.propose(p); r.check(x, 1, { small_enough: false }); r.step1(x); return p; }],
    ["unfinished-fix", (r) => { const p = r.parked(); r.approved(p); r.approve(p); r.exhaust(p); return p; }],
    ["retry-used", (r) => { const { parent, proposal } = r.landed(); r.step1(proposal); r.exhaust(parent); return parent; }],
    ["cap", (r) => { for (let i = 0; i < 3; i++) r.propose(r.parked()); return r.parked(); }],
  ];
  test.each(cases)("%s", (why, make) => {
    const r = new DoorRun();
    const p = make(r);
    expect(r.refusal(p)).toBe(why);
    const n = r.state.next.proposal;
    expect(r.send("FixProposed", { runner: DOCTOR, parent: p, park: r.ticket(p).phase_seq, ...fixOf() })).toMatchObject(refused);
    expect(r.state.next.proposal).toBe(n);
  });

  test("a park that is over is not-parked, though the ticket has parked again", () => {
    const r = new DoorRun();
    const p = r.parked();
    const park = r.ticket(p).phase_seq;
    r.approve(p);
    r.exhaust(p);
    expect(r.send("FixProposed", { runner: DOCTOR, parent: p, park, ...fixOf() })).toMatchObject(refused);
    expect(r.refusal(p)).toBeNull();
  });
});

test("the door ships shut", () => {
  const r = new DoorRun(false);
  expect(r.state.factory).toMatchObject({ door: "owner", door_streak: 0 });
  expect(r.refusal(r.parked())).toBe("door-closed");
  expect(r.send("DoorSet", { open: false })).toMatchObject(refused); // already
  expect(r.send("DoorSet", { open: true })).toMatchObject({ rejected: null, actions: ["Door.Reopen"] });
  expect(r.send("DoorSet", { open: true })).toMatchObject(refused);
});

describe("a park that needs a person is never healed", () => {
  const report = (r: DoorRun, id: TicketId, result: Partial<EventPayloads["JobReported"]["result"]>) => {
    r.approve(id);
    r.lease(id);
    const j = r.jobOf(id);
    r.send("JobReported", { job: j.id, token: j.token!, runner: 1, observation: null, diff: null,
      result: { pushed: null, pr_number: null, failed_step: null, note: null, usage: null, leak: false, ...result } as never });
  };
  test.each([
    ["token-leak", (r: DoorRun, id: TicketId) => report(r, id, { failed_step: "model", leak: true } as never)],
    ["workflow-change", (r: DoorRun, id: TicketId) => report(r, id, { failed_step: "workflow" } as never)],
    ["pr-closed", (r: DoorRun, id: TicketId) => { r.toReview(id); r.send("PrObserved", r.read(id, { state: "closed" })); }],
    ["merged-outside", (r: DoorRun, id: TicketId) => { r.toReview(id); r.send("PrObserved", r.read(id, { state: "closed", merged: true, merge_sha: sha("m") })); }],
  ] as const)("%s", (reason, park) => {
    const r = new DoorRun();
    const id = r.create();
    park(r, id);
    expect(r.ticket(id)).toMatchObject({ phase: "parked", park_reason: reason });
    expect(r.refusal(id)).toBe("not-healable");
  });
});

// A parent parked on its budget with a pull request open.
function parkedOnPr(r: DoorRun): TicketId {
  const id = r.create();
  r.toReview(id);
  r.lease(id);
  r.review(id, "changes");
  r.exhaust(id);
  expect(r.ticket(id)).toMatchObject({ phase: "parked", pr: "open", park_reason: "budget-work" });
  return id;
}

test.each([["closed", {}], ["merged by hand", { merged: true, merge_sha: sha("by-hand") }]])("a pull request %s while its ticket is parked ends the claim: the merged fix retries nothing", (_, over) => {
  const r = new DoorRun();
  const parent = parkedOnPr(r);
  const { proposal, fix } = r.approved(parent);
  r.merge(fix);
  expect(r.send("PrObserved", r.read(parent, { state: "closed", ...over })).actions).toEqual(["OtherClose", "Door.OwnerEdit"]);
  expect(r.step1(proposal)).toMatchObject({ rejected: null, actions: ["Door.AfterFix"] });
  expect(r.proposal(proposal)).toMatchObject({ state: "lapsed", reason: "park-over" });
  expect(r.ticket(parent).phase).toBe("parked");
});

describe("the owner acts on the parent", () => {
  const ACTS: Record<string, (r: DoorRun, id: TicketId) => void> = {
    approves: (r, id) => void r.approve(id),
    edits: (r, id) => void r.send("TicketEdited", { ticket: id, version: r.ticket(id).version, title: "Other", body: "words" }),
    stops: (r, id) => void r.send("Stopped", { ticket: id }),
    archives: (r, id) => void r.send("TicketArchived", { ticket: id }),
  };
  test.each(Object.entries(ACTS))("%s it: its claim is over at every stage", (_, act) => {
    const over = (r: DoorRun, id: TicketId) => { // whatever the fix does, the parent stays as the owner left it
      const t = r.ticket(id);
      return () => expect(r.ticket(id)).toEqual(t);
    };
    { // a proposal still being checked is dropped, two passes or not
      const r = new DoorRun();
      const p = r.parked();
      const x = r.propose(p);
      r.check(x, 1);
      r.check(x, 2);
      act(r, p);
      expect(r.last!.rejected).toBeNull();
      const same = over(r, p);
      expect(r.sendAt(r.proposal(x).proposed_at + WINDOW_MS, "FixStep", { proposal: x }).actions).toEqual(["Door.Drop"]);
      expect(r.proposal(x)).toMatchObject({ state: "dropped", reason: "park-over", ticket: null });
      same();
    }
    { // a fix being built goes on, through every gate, and then does nothing to the parent
      const r = new DoorRun();
      const p = r.parked();
      const { proposal, fix } = r.approved(p);
      act(r, p);
      const same = over(r, p);
      r.merge(fix);
      expect(r.step1(proposal).actions).toEqual(["Door.AfterFix"]);
      expect(r.proposal(proposal)).toMatchObject({ state: "lapsed", reason: "park-over" });
      same();
    }
    { // a fix that parked stays parked, and is still the parent's unfinished fix
      const r = new DoorRun();
      const p = r.parked();
      const { fix, proposal } = r.approved(p);
      r.exhaust(fix);
      act(r, p);
      expect(r.step1(proposal)).toMatchObject(refused);
      expect(r.proposal(proposal).state).toBe("approved");
      if (r.ticket(p).phase === "build") {
        r.exhaust(p);
        expect(r.refusal(p)).toBe("unfinished-fix");
        r.send("TicketArchived", { ticket: fix });
        expect(r.refusal(p)).toBeNull();
      }
    }
    { // a step delayed by a fault lapses
      const r = new DoorRun();
      const { parent, proposal } = r.landed();
      r.send("Halted", { reason: "owner", note: null });
      expect(r.step1(proposal)).toMatchObject(refused);
      act(r, parent);
      const same = over(r, parent);
      r.send("Resumed", {});
      expect(r.step1(proposal).actions).toEqual(["Door.AfterFix"]);
      expect(r.proposal(proposal)).toMatchObject({ state: "lapsed", reason: "park-over" });
      same();
    }
    { // retried already, the parent is the owner's again
      const r = new DoorRun();
      const { parent, proposal } = r.landed();
      r.step1(proposal);
      r.exhaust(parent);
      act(r, parent);
      expect(r.last!.rejected).toBeNull();
      expect(r.step1(proposal)).toMatchObject(refused);
      expect(r.refusal(parent)).toBe(r.ticket(parent).phase === "build" ? "not-parked" : r.ticket(parent).archived ? "not-parked" : "not-healable");
    }
  });
});

describe("the owner acts on the fix", () => {
  test("stopped, it blocks its parent and does not count for the breaker; approved again, its park does not either", () => {
    const r = new DoorRun();
    const p = r.parked();
    const { fix } = r.approved(p);
    expect(r.send("Stopped", { ticket: fix }).actions).toEqual(["Stop", "Door.OwnerHold", "Cancel"]);
    expect(r.state.factory.door_streak).toBe(0);
    r.approve(p);
    r.exhaust(p);
    expect(r.refusal(p)).toBe("unfinished-fix");
    r.approve(fix);
    r.exhaust(fix);
    expect(r.last!.actions).toContain("Door.Park");
    expect(r.state.factory.door_streak).toBe(0);
  });

  test("the owner's stop or edit of running fixes, however many in a row, never moves the breaker", () => {
    const r = new DoorRun();
    failedFix(r); // one short of it
    for (const act of [
      (fix: TicketId) => r.send("Stopped", { ticket: fix }),
      (fix: TicketId) => r.send("TicketEdited", { ticket: fix, version: 1, title: "Mine now", body: "words" }),
    ]) {
      const { fix } = r.approved(r.parked());
      expect(act(fix).actions).toContain("Door.OwnerHold");
      expect(r.state.factory).toMatchObject({ door: "open", door_streak: 1 });
      expect(fault(r, "door")).toBeUndefined();
    }
  });

  test("archived, it is over: its approval is refused, and says why; another ticket's is not", () => {
    const r = new DoorRun();
    const p = r.parked();
    const { fix, proposal } = r.approved(p);
    r.exhaust(fix);
    expect(r.send("TicketArchived", { ticket: fix }).actions).toEqual(["Door.OwnerArchive"]);
    expect(r.proposal(proposal)).toMatchObject({ state: "lapsed", reason: "archived" });
    expect(r.approve(fix)).toMatchObject(refused);
    const approve = { kind: "Approved", payload: { ticket: fix, spec_hash: r.ticket(fix).spec_hash } } as const;
    expect(ownerRefusal(approve, r.ticket(fix), new Set())).toBe("archived");
    expect(r.refusal(p)).toBe("already-proposed"); // this park has had its one
    r.send("TicketArchived", { ticket: p });
    expect(r.approve(p)).toMatchObject({ rejected: null, actions: ["Approve"] });
  });

  test("archived while it waits for the code owner, it is stopped first: an approval on GitHub cannot merge it", () => {
    const r = new DoorRun();
    const { fix, proposal } = r.approved(r.parked());
    r.lease(fix);
    r.push(fix, sha("owned"), { owner_lane: true });
    r.ci(fix, "pass", [1]);
    r.lease(fix);
    r.review(fix, "approve");
    expect(r.ticket(fix).phase).toBe("owner");
    expect(r.send("TicketArchived", { ticket: fix }).actions).toEqual(["Stop", "Door.OwnerHold", "Door.OwnerArchive"]);
    expect(r.ticket(fix)).toMatchObject({ phase: "hold", archived: true, approved: false });
    expect(r.proposal(proposal)).toMatchObject({ state: "lapsed", reason: "archived" });
    r.send("PrObserved", r.read(fix, { owner_review: { state: "approved", id: "9", present: "9", on_head: true } }));
    expect(r.ticket(fix).phase).toBe("hold");
  });

  test("a ticket of the owner's archived in `owner` still waits there, as before the door", () => {
    const r = new DoorRun();
    const id = r.create();
    r.approve(id);
    r.lease(id);
    r.push(id, sha("mine"), { owner_lane: true });
    r.ci(id, "pass", [1]);
    r.lease(id);
    r.review(id, "approve");
    expect(r.send("TicketArchived", { ticket: id }).actions).toEqual([]);
    expect(r.ticket(id)).toMatchObject({ phase: "owner", archived: true, approved: true });
  });

  test("archived after it merged, its step on the parent is called off", () => {
    const r = new DoorRun();
    const { parent, proposal, fix } = r.landed();
    r.send("TicketArchived", { ticket: fix });
    expect(r.step1(proposal)).toMatchObject(refused);
    expect(r.ticket(parent).phase).toBe("parked");
    expect(r.proposal(proposal)).toMatchObject({ state: "lapsed", reason: "archived" });
  });
});

describe("the checkers", () => {
  const start = () => {
    const r = new DoorRun();
    const x = r.propose(r.parked());
    return { r, x, at: r.proposal().proposed_at };
  };

  test("an outside pass is recorded and never counted", () => {
    const { r, x, at } = start();
    r.check(x, 1);
    expect(r.check(x, OUTSIDE)).toMatchObject({ rejected: null, actions: ["Door.CheckPass"] });
    expect(r.sendAt(at + WINDOW_MS, "FixStep", { proposal: x })).toMatchObject(refused);
    r.check(x, 2);
    expect(r.step1(x).actions).toEqual(["Door.ApproveFix"]);
  });

  test("any `no` is a veto, an outside checker's too, and the first ends the check", () => {
    for (const q of ["addresses_failure", "within_ask", "weakens_nothing", "small_enough"] as const) {
      const { r, x } = start();
      r.check(x, 1);
      r.check(x, 2);
      expect(r.check(x, OUTSIDE, { [q]: false }).actions).toEqual(["Door.CheckFail"]);
      expect(r.check(x, 3)).toMatchObject(refused);
      expect(r.step1(x).actions).toEqual(["Door.Drop"]);
      expect(r.proposal(x)).toMatchObject({ state: "dropped", reason: "veto" });
    }
  });

  test("an outside answer counts until the window closes; a required one until the limit", () => {
    const { r, x, at } = start();
    expect(r.sendAt(at + WINDOW_MS, "FixChecked", { proposal: x, runner: OUTSIDE, ...YES, small_enough: false })).toMatchObject(refused);
    expect(r.sendAt(at + WINDOW_MS - 1, "FixChecked", { proposal: x, runner: OUTSIDE, ...YES })).toMatchObject({ rejected: null });
    expect(r.sendAt(at + WINDOW_MS, "FixChecked", { proposal: x, runner: 1, ...YES })).toMatchObject({ rejected: null });
    expect(r.sendAt(at + LIMIT_MS - 1, "FixStep", { proposal: x })).toMatchObject(refused);
    expect(r.sendAt(at + LIMIT_MS, "FixChecked", { proposal: x, runner: 2, ...YES })).toMatchObject(refused); // before any timer saw it
    expect(r.sendAt(at + LIMIT_MS, "FixStep", { proposal: x }).actions).toEqual(["Door.Drop"]);
    expect(r.proposal(x)).toMatchObject({ state: "dropped", reason: "timeout" });
  });

  test("with both passes in, a fault may hold it past the limit", () => {
    const { r, x, at } = start();
    r.check(x, 1);
    r.check(x, 2);
    r.send("Halted", { reason: "owner", note: null });
    expect(r.sendAt(at + LIMIT_MS, "FixStep", { proposal: x })).toMatchObject(refused); // and none is born while halted
    r.send("Resumed", {});
    expect(r.step1(x).actions).toEqual(["Door.ApproveFix"]);
  });

  test("each answers once, never its own proposal, and only with a key that checks", () => {
    const { r, x } = start();
    r.check(x, 1);
    for (const runner of [1, DOCTOR]) expect(r.check(x, runner), `R${runner}`).toMatchObject(refused);
    r.send("RunnerDisabled", { runner: 2 });
    expect(r.check(x, 2)).toMatchObject(refused);
    expect(r.check(x, 99).rejected).toBe("invalid");
    expect(r.check(99, 3).rejected).toBe("invalid");
    expect(r.check(x, 3, { note: "x".repeat(NOTE_MAX + 1) }).rejected).toBe("invalid");
    expect(r.check(x, 3, { small_enough: "yes" as never }).rejected).toBe("invalid");
    expect(r.check(x, 3, { note: "x".repeat(NOTE_MAX) }).rejected).toBeNull();
  });

  test("a pass of a runner disabled since counts no more, and another's takes its place", () => {
    const { r, x, at } = start();
    r.check(x, 1);
    r.check(x, 2);
    r.send("RunnerDisabled", { runner: 2 });
    expect(r.sendAt(at + WINDOW_MS, "FixStep", { proposal: x })).toMatchObject(refused);
    r.check(x, 3);
    expect(r.step1(x).actions).toEqual(["Door.ApproveFix"]);
  });

  test("disabling a checker is a step of the door's while a proposal is being checked, and only then", () => {
    const { r, x } = start();
    const off = (runner: number) => r.send("RunnerDisabled", { runner });
    expect(off(OUTSIDE).actions).toEqual(["Door.Disable"]);
    expect(off(OUTSIDE)).toMatchObject({ rejected: null, actions: [] }); // it was
    expect(off(DOCTOR).actions).toEqual([]); // no checker
    expect(off(1).actions).toEqual(["Door.Disable"]);
    r.check(x, 2, { within_ask: false });
    r.step1(x);
    expect(off(2).actions).toEqual([]); // nothing is being checked
  });

  test("a pass void after the limit leaves the proposal expired: held by a halt till then, it is dropped at once", () => {
    const { r, x, at } = start();
    r.check(x, 1);
    r.check(x, 2);
    r.send("Halted", { reason: "owner", note: null });
    expect(r.sendAt(at + LIMIT_MS, "FixStep", { proposal: x })).toMatchObject(refused);
    r.send("RunnerDisabled", { runner: 2 });
    expect(r.step1(x).actions).toEqual(["Door.Drop"]);
    expect(r.proposal(x)).toMatchObject({ state: "dropped", reason: "timeout" });
  });

  test("a new key for a disabled runner is another runner: it has passed nothing", () => {
    const { r, x, at } = start();
    r.check(x, 1);
    r.check(x, 2);
    r.send("RunnerDisabled", { runner: 2 });
    r.send("RunnerRegistered", { name: "r2-again", token_hash: "f".repeat(64) });
    expect(r.sendAt(at + WINDOW_MS, "FixStep", { proposal: x })).toMatchObject(refused);
    r.check(x, r.state.next.runner - 1);
    expect(r.step1(x).actions).toEqual(["Door.ApproveFix"]);
  });

  test("a veto of a runner disabled since still stands", () => {
    const { r, x } = start();
    for (const runner of [1, 3]) r.check(x, runner);
    r.check(x, 2, { within_ask: false });
    r.send("RunnerDisabled", { runner: 2 });
    expect(r.step1(x).actions).toEqual(["Door.Drop"]);
  });
});

test("only the doctor's key proposes, and the text is bounded", () => {
  const r = new DoorRun();
  const parent = r.parked();
  const park = r.ticket(parent).phase_seq;
  const send = (over: object) => r.send("FixProposed", { runner: DOCTOR, parent, park, ...fixOf(), ...over } as never);
  for (const runner of [1, OUTSIDE]) expect(send({ runner })).toMatchObject(refused);
  for (const bad of [{ title: "" }, { title: "a\nb" }, { title: "a\x1bb" }, { body: "a\0b" }, { title: "x".repeat(TITLE_MAX + 1) }, { body: " " }, { body: "x".repeat(BODY_MAX + 1) }, { then: "redo" }, { parent: 99 }, { runner: 99 }]) {
    expect(send(bad).rejected, JSON.stringify(bad).slice(0, 40)).toBe("invalid");
  }
  expect(send({ title: "x".repeat(TITLE_MAX), body: "x".repeat(BODY_MAX) }).rejected).toBeNull();
  // Nothing else is wrong with this one: a second key like the doctor's may propose it, and the disabled key may not.
  const next = r.parked();
  const again = { parent: next, park: r.ticket(next).phase_seq };
  r.send("RunnerDisabled", { runner: DOCTOR });
  expect(r.refusal(next)).toBeNull();
  expect(send(again)).toMatchObject(refused);
  r.send("RunnerRegistered", { name: "doctor-2", token_hash: "e".repeat(64), can: ["propose"] });
  expect(send({ ...again, runner: r.state.next.runner - 1 }).rejected).toBeNull();
});

test("each event is taken only from its own sender, whatever its payload says", () => {
  const r = new DoorRun();
  const parent = r.parked();
  const invalid = { rejected: "invalid", actions: [] };
  const proposal = { runner: DOCTOR, parent, park: r.ticket(parent).phase_seq, ...fixOf() };
  for (const actor of ["owner:leo", "runner:1", "timer", "server"] as const) expect(r.send("FixProposed", proposal, null, actor), actor).toMatchObject(invalid);
  expect(r.send("FixProposed", proposal, null, `runner:${DOCTOR}`).rejected).toBeNull();
  const x = r.proposal().id;
  for (const actor of ["owner:leo", "runner:2", "timer", "server"] as const) expect(r.send("FixChecked", { proposal: x, runner: 1, ...YES }, null, actor), actor).toMatchObject(invalid);
  r.check(x, 1);
  r.check(x, 2);
  r.ts += WINDOW_MS;
  for (const actor of ["owner:leo", "runner:1", "github", "server"] as const) expect(r.send("FixStep", { proposal: x }, null, actor), actor).toMatchObject(invalid);
  expect(r.step1(x).actions).toEqual(["Door.ApproveFix"]);
  for (const actor of [`runner:${DOCTOR}`, "timer", "github", "server"] as const) expect(r.send("DoorSet", { open: false }, null, actor), actor).toMatchObject(invalid);
  expect(r.send("DoorSet", { open: false }).rejected).toBeNull();
});

test("three proposals in any 24 hours: the fourth waits for the first to be a day old, to the millisecond", () => {
  const r = new DoorRun();
  const [a, b, c, d, e] = [1, 2, 3, 4, 5].map(() => r.parked()) as [number, number, number, number, number];
  r.propose(a);
  const first = r.proposal().proposed_at;
  r.sendAt(first + DAY_MS / 2, "FixProposed", { runner: DOCTOR, parent: b, park: r.ticket(b).phase_seq, ...fixOf() });
  r.sendAt(first + DAY_MS - 60_000, "FixProposed", { runner: DOCTOR, parent: c, park: r.ticket(c).phase_seq, ...fixOf() }); // the calendar may turn: it does not matter
  const fourth = { runner: DOCTOR, parent: d, park: r.ticket(d).phase_seq, ...fixOf() };
  expect(r.refusal(d, "retry", first + DAY_MS - 1)).toBe("cap");
  expect(r.sendAt(first + DAY_MS - 1, "FixProposed", fourth)).toMatchObject(refused);
  expect(r.sendAt(first + DAY_MS + 1, "FixProposed", fourth).rejected).toBeNull();
  expect(r.refusal(e)).toBe("cap"); // b, c and d
});

// The owner's number of proposals a day (T327): it counts the proposals already made in the last 24 hours, and
// changes nothing else.
describe("the owner sets how many proposals a day the doctor may make", () => {
  const fourth = (r: DoorRun, p: TicketId) => ({ runner: DOCTOR, parent: p, park: r.ticket(p).phase_seq, ...fixOf() });
  const setCap = { rejected: null, actions: ["Door.SetCap"] };

  test("set to 1 after three: the three stand and one goes on to be approved; a fourth waits until fewer than one is left", () => {
    const r = new DoorRun();
    const [a, b, c, d, e] = [1, 2, 3, 4, 5].map(() => r.parked()) as [number, number, number, number, number];
    const first = r.propose(a);
    const at = r.proposal(first).proposed_at;
    r.check(first, 1);
    r.check(first, 2);
    r.sendAt(at + 60_000, "FixProposed", fourth(r, b));
    const third = r.state.next.proposal;
    r.sendAt(at + 120_000, "FixProposed", fourth(r, c));
    const last = r.proposal(third).proposed_at;
    expect(r.state.factory.proposals_a_day).toBe(3);
    expect(r.send("DoorSet", { proposals_a_day: 1 })).toMatchObject(setCap);
    expect(r.state.factory.proposals_a_day).toBe(1);
    expect(Object.values(r.state.proposals).map((x) => x.state)).toEqual(["open", "open", "open"]);
    expect(r.sendAt(at + WINDOW_MS, "FixStep", { proposal: first })).toMatchObject({ rejected: null, actions: ["Door.ApproveFix"] });
    expect(r.refusal(d)).toBe("cap");
    expect(r.sendAt(at + DAY_MS + 1, "FixProposed", fourth(r, d))).toMatchObject(refused); // two left of the three
    expect(r.sendAt(last + DAY_MS - 1, "FixProposed", fourth(r, d))).toMatchObject(refused); // one left
    expect(r.sendAt(last + DAY_MS, "FixProposed", fourth(r, d))).toMatchObject({ rejected: null, actions: ["Door.Propose"] });
    expect(r.refusal(e)).toBe("cap");
  });

  test("raised to 4 after three: a fourth at once, and no fifth", () => {
    const r = new DoorRun();
    const [a, b, c, d, e] = [1, 2, 3, 4, 5].map(() => r.parked()) as [number, number, number, number, number];
    for (const p of [a, b, c]) r.propose(p);
    expect(r.refusal(d)).toBe("cap");
    expect(r.send("DoorSet", { proposals_a_day: 4 })).toMatchObject(setCap);
    expect(r.refusal(d)).toBeNull();
    expect(r.send("FixProposed", fourth(r, d))).toMatchObject({ rejected: null, actions: ["Door.Propose"] });
    expect(r.refusal(e)).toBe("cap");
    expect(r.send("FixProposed", fourth(r, e))).toMatchObject(refused);
  });

  test("the number it has is already; another number, the switch with it, or another sender than the owner, invalid", () => {
    const r = new DoorRun();
    const invalid = { rejected: "invalid", actions: [] };
    const set = (payload: unknown, actor?: Parameters<DoorRun["send"]>[3]) => r.send("DoorSet", payload as EventPayloads["DoorSet"], null, actor);
    expect(set({ proposals_a_day: 3 })).toMatchObject(refused);
    expect(ownerRefusal({ kind: "DoorSet", payload: { proposals_a_day: 3 } }, null, new Set())).toBe("already");
    for (const n of [0, 13, -1, 2.5, "4", null, true]) expect(set({ proposals_a_day: n }), String(n)).toMatchObject(invalid);
    for (const open of [true, false]) expect(set({ open, proposals_a_day: 4 }), String(open)).toMatchObject(invalid);
    for (const actor of ["owner:leo", "owner:cli"] as const) expect(set({ proposals_a_day: 4, open: true }, actor)).toMatchObject(invalid);
    for (const actor of [`runner:${DOCTOR}`, "runner:1", "timer", "github", "server"] as const) expect(set({ proposals_a_day: 4 }, actor), actor).toMatchObject(invalid);
    expect(r.state.factory).toMatchObject({ door: "open", proposals_a_day: 3 });
    for (const n of [12, 1]) expect(set({ proposals_a_day: n }), String(n)).toMatchObject(setCap);
    expect(r.state.factory.proposals_a_day).toBe(1);
  });

  test("set while the door is shut, it stays shut, and the number holds once it opens", () => {
    const r = new DoorRun(false);
    const [a, b] = [r.parked(), r.parked()];
    expect(r.send("DoorSet", { proposals_a_day: 1 })).toMatchObject(setCap);
    expect(r.state.factory).toMatchObject({ door: "owner", proposals_a_day: 1 });
    expect(r.refusal(a)).toBe("door-closed");
    r.send("DoorSet", { open: true });
    r.propose(a);
    expect(r.refusal(b)).toBe("cap");
  });

  test("set with the breaker tripped, the breaker stays, its fault with it", () => {
    const r = new DoorRun();
    trip(r);
    const alarm = fault(r, "door")!;
    const p = r.parked();
    expect(r.send("DoorSet", { proposals_a_day: 2 })).toMatchObject(setCap);
    expect(r.state.factory).toMatchObject({ door: "breaker", door_streak: 2, proposals_a_day: 2 });
    expect(r.state.faults[alarm.id]!.resolved_seq).toBeNull();
    expect(r.refusal(p)).toBe("breaker");
    r.send("DoorSet", { open: true });
    expect(r.refusal(p)).toBe("cap"); // the two fixes that tripped it
    expect(r.send("DoorSet", { proposals_a_day: 3 })).toMatchObject(setCap);
    expect(r.refusal(p)).toBeNull();
  });
});

// A fix that parks. The parent is another ticket each time.
function failedFix(r: DoorRun): TicketId {
  const { fix } = r.approved(r.parked());
  r.exhaust(fix);
  return fix;
}
function trip(r: DoorRun): TicketId {
  failedFix(r);
  return failedFix(r);
}

describe("the breaker", () => {
  test("the second fix in a row that parks shuts the door in its own event, and raises the fault with it", () => {
    const r = new DoorRun();
    failedFix(r);
    expect(r.state.factory).toMatchObject({ door: "open", door_streak: 1 });
    expect(fault(r, "door")).toBeUndefined();
    const parent = r.parked();
    const { fix } = r.approved(parent);
    r.exhaust(fix);
    expect(r.last!.actions).toEqual(["Deliver", "BuildFail", "Door.Park"]);
    expect(r.state.factory).toMatchObject({ door: "breaker", door_streak: 2 });
    expect(fault(r, "door")).toMatchObject({ detail: { reason: "breaker", ticket: fix, parent }, raised_seq: r.seq });
  });

  test("it drops what was waiting; only the owner opens the door again, and then two more must fail", () => {
    const r = new DoorRun();
    const waiting = r.propose(r.parked());
    r.check(waiting, 1);
    r.check(waiting, 2);
    trip(r);
    expect(r.step1(waiting).actions).toEqual(["Door.Drop"]);
    expect(r.proposal(waiting)).toMatchObject({ state: "dropped", reason: "door-closed" });
    r.ts += DAY_MS;
    const p = r.parked();
    expect(r.refusal(p)).toBe("breaker");
    r.send("DoorSet", { open: true });
    expect(r.state.factory).toMatchObject({ door: "open", door_streak: 0 });
    expect(r.refusal(p)).toBeNull();
    failedFix(r);
    expect(r.state.factory.door).toBe("open");
    const old = fault(r, "door")!;
    failedFix(r);
    expect(r.state.factory.door).toBe("breaker");
    // Its alarm is a new one, though the last was still open: the owner is told again.
    expect(r.state.faults[old.id]!.resolved_seq).toBe(r.seq);
    expect(fault(r, "door")!.id).not.toBe(old.id);
  });

  test("a merged fix starts the count again, and never opens a shut door", () => {
    const r = new DoorRun();
    failedFix(r);
    const { fix } = r.approved(r.parked());
    r.send("DoorSet", { open: false });
    r.merge(fix);
    expect(r.state.factory).toMatchObject({ door: "owner", door_streak: 0 });
  });

  test("a merged fix's step waits behind a shut door, and is taken once it opens", () => {
    const r = new DoorRun();
    const { parent, proposal } = r.landed();
    r.send("DoorSet", { open: false });
    expect(r.step1(proposal)).toMatchObject(refused);
    r.send("DoorSet", { open: true });
    r.step1(proposal);
    expect(r.ticket(parent).phase).toBe("build");
  });
});

test.each([
  ["the factory is halted", (r: DoorRun) => r.send("Halted", { reason: "owner", note: null }), (r: DoorRun) => r.send("Resumed", {})],
  ["main is red", (r: DoorRun) => { r.send("MainObserved", { main_sha: sha("m0"), ci: "fail" }); return r.send("Resumed", {}); }, (r: DoorRun) => r.send("MainObserved", { main_sha: sha("m0"), ci: "pass" })],
  ["builds fail everywhere", (r: DoorRun) => r.send("FaultRaised", { class: "builds-failing", subject: "R1", detail: { runner: 1 } }), (r: DoorRun) => r.send("FaultResolved", { fault: r.state.next.fault - 1 })],
] as const)("while %s nothing is proposed, born or retried, and what is due waits", (_, begin, end) => {
  const r = new DoorRun();
  const { proposal } = r.landed();
  const x = r.propose(r.parked());
  r.check(x, 1);
  r.check(x, 2);
  const p = r.parked();
  begin(r);
  expect(r.refusal(p)).toBe("systemic");
  expect(r.step1(proposal)).toMatchObject(refused);
  expect(r.sendAt(r.proposal(x).proposed_at + WINDOW_MS, "FixStep", { proposal: x })).toMatchObject(refused);
  end(r);
  expect(r.step1(proposal).actions).toEqual(["Door.AfterFix", "MachineRetry"]);
  expect(r.step1(x).actions).toEqual(["Door.ApproveFix"]);
});

test("an export with proposals and fixes restores, and imports into an empty factory, row for row; and ids go on after a fresh start", async () => {
  const r = new DoorRun();
  r.step1(r.landed().proposal); // retried
  const { fix } = r.approved(r.parked()); // being built: the ticket and its job name each other
  r.propose(r.parked()); // being checked
  const env = envOf(r.state);
  const bucket = new MemoryBucket();
  await exportSnapshot(r.db, bucket, r.ts, 3);
  const m = JSON.parse(bucket.objects.get(MANIFEST_KEY)!) as Manifest;
  expect(m.rows.proposals).toBe(3);
  const restored = memory();
  await restoreSnapshot(bucket, restored, SCHEMA);
  expect(dumpAll(restored)).toBe(dumpAll(r.db));

  const empty = memory();
  init(empty, SCHEMA, initial().factory);
  const ctx = { recovery: { factoryRefs: async () => [], openAlerts: async () => [] }, db: empty, env, schema: SCHEMA, config_hash: r.state.factory.config_hash, bucket };
  await importHistory(ctx, "owner:cli", "", importPhrase(env.config.repo.name, "", m), r.ts);
  expect(dump(empty, ["tickets", "jobs", "proposals"])).toBe(dump(r.db, ["tickets", "jobs", "proposals"]));
  expect(row<TicketRow>(empty, "tickets", fix)).toEqual(r.ticket(fix));

  empty.exec("UPDATE runners SET token_hash = printf('%064d', id)"); // the fixture's are no hashes
  startAfresh(empty, env, SCHEMA, { ts: r.ts, actor: "owner:cli", archive: "a/", export_prefix: "h/", expect: historyCount(empty) });
  const s = load(empty, env);
  expect(s.factory).toMatchObject({ door: "owner", door_streak: 0 }); // it was open
  expect([s.proposals, s.next.proposal]).toEqual([{}, 4]);
});
