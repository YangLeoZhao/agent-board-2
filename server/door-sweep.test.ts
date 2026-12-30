// The doctor's door on the server's clock (#406): nothing here sends a FixStep. The sweep in server/do.ts must send
// each when it is due, and only then; and what the owner is told, asks and switches.
import { beforeAll, describe, expect, test, vi } from "vitest";
import { LIMIT_MS, WINDOW_MS } from "../core/door.ts";
import { sha } from "../core/test/fixture.ts";
import type { FaultRow, TicketId } from "../core/types.ts";
import { failedBuildAttempts } from "./diagnose.ts";
import { ALARM_MS } from "./do.ts";
import { DoorApi } from "./door-api.ts";
import { faultAction } from "./faults.ts";
import { formatFaultBody } from "./github/alerts.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import { apply } from "./store.ts";
import { OWNER_TOKEN, ownerAuth } from "./test/access.ts";
import { YES, fixOf } from "./test/door.ts";
import { ENV, World, credential, credentialHash } from "./test/world.ts";

let auth: OwnerAuth;
beforeAll(async () => {
  auth = await ownerAuth(async () => []);
});

class DoorWorld extends World {
  // Runners 1 to 3 build and review, 4 is the doctor, 5 checks from outside.
  static async open(): Promise<DoorWorld> {
    const w = await new DoorWorld().start(3) as DoorWorld;
    await w.send("RunnerRegistered", { name: "doctor", token_hash: "d".repeat(64), can: ["propose"] });
    await w.send("RunnerRegistered", { name: "outside", token_hash: "e".repeat(64), can: ["check"] });
    await w.send("DoorSet", { open: true });
    return w;
  }

  // Each parks on another runner, or two in a row would pause it (`builds-failing`).
  private runner = 0;
  async parked(): Promise<TicketId> {
    const id = await this.create();
    await this.approve(id);
    await this.exhaust(id, 1 + (this.runner++ % 3));
    return id;
  }

  async propose(parent: TicketId, then: "retry" | "supersede" = "retry"): Promise<number> {
    const a = await this.send("FixProposed", { runner: 4, parent, park: this.ticket(parent).phase_seq, ...fixOf(`Fix T${parent}`, then) }, "runner:4");
    expect(a.rejected).toBeNull();
    return this.state.next.proposal - 1;
  }

  async check(proposal: number, runner: number, yes = true): Promise<void> {
    expect((await this.send("FixChecked", { proposal, runner, ...YES, within_ask: yes }, `runner:${runner}`)).rejected).toBeNull();
  }

  proposal(id: number) {
    return this.state.proposals[id]!;
  }

  // Time goes on to the next alarm the object set for itself, or to `at` through all of them.
  async until(at: number): Promise<void> {
    while (this.clock.t < at) {
      this.clock.t = Math.min(at, Math.max(this.clock.t + 1, this.factory.nextAlarm()));
      await this.alarm();
    }
  }

  async approved(parent: TicketId, then: "retry" | "supersede" = "retry"): Promise<{ proposal: number; fix: TicketId }> {
    const proposal = await this.propose(parent, then);
    await this.check(proposal, 1);
    await this.check(proposal, 2);
    this.clock.t = this.proposal(proposal).proposed_at + WINDOW_MS;
    await this.alarm();
    return { proposal, fix: this.proposal(proposal).ticket! };
  }

  // A fix from its build to just before its merge is answered.
  async toMerged(id: TicketId): Promise<void> {
    await this.lease(id);
    await this.push(id);
    await this.ciPass(id);
    await this.lease(id);
    await this.review(id);
    await this.send("PrObserved", this.sync(id), "github");
    await this.alarm();
    expect(this.ticket(id).phase).toBe("merged");
  }

  // The fix merged while the machine may start nothing: its step is due, and waits.
  async due(): Promise<{ parent: TicketId; proposal: number }> {
    const parent = await this.parked();
    const { proposal, fix } = await this.approved(parent);
    await this.lease(fix);
    await this.push(fix);
    await this.ciPass(fix);
    await this.lease(fix);
    await this.review(fix);
    const e = (kind: string, payload: object) => apply(this.db, ENV, { ts: this.clock.now(), actor: "github", ticket_id: null, dedup: null, kind, payload } as never);
    e("PrObserved", this.sync(fix));
    // As a restart leaves it: the merge was answered, and the object stopped before its sweep.
    expect(e("MergeAnswered", { ticket: fix, outcome: "merged", merge_sha: sha("m"), observation: null }).actions).toEqual(["MergeOk", "Door.Merge"]);
    this.db.exec("UPDATE effects SET state = 'done' WHERE kind = 'MergePr'");
    expect(this.ticket(parent).phase).toBe("parked");
    return { parent, proposal };
  }

  async http(method: string, path: string, body?: object): Promise<{ status: number; body: any }> {
    const headers = { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": `k${Math.random()}` };
    const res = await owner(this.factory, auth, new Request(`http://factory${path}`, { method, headers, body: body === undefined ? null : JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  }

  fault(cls: string, subject: string): FaultRow | undefined {
    return Object.values(this.state.faults).findLast((f) => f.class === cls && f.subject === subject);
  }
}

test("the window closes at the alarm set for it, the fix is built and merged, and the parent builds again: no one sends a step", async () => {
  const w = await DoorWorld.open();
  const parent = await w.parked();
  const p = await w.propose(parent);
  const at = w.proposal(p).proposed_at;
  await w.check(p, 1);
  await w.check(p, 2);
  await w.until(at + WINDOW_MS - 1);
  expect(w.proposal(p).state).toBe("open");
  expect(w.factory.nextAlarm()).toBe(at + WINDOW_MS);
  const quiet = w.events("FixStep").length;
  expect(quiet).toBe(0); // none is logged before it is due
  await w.until(at + WINDOW_MS);
  const fix = w.proposal(p).ticket!;
  expect(w.ticket(fix)).toMatchObject({ phase: "build", title: `Fix T${parent}` });
  await w.toMerged(fix);
  expect(w.ticket(parent)).toMatchObject({ phase: "build", approval_no: 1 });
  expect(w.events("FixStep").map((e) => [e.actor, e.ticket_id, e.actions])).toEqual([["timer", fix, ["Door.ApproveFix"]], ["timer", parent, ["Door.AfterFix", "MachineRetry"]]]);
  // What reads the log: the fix has its title and the parent's failures before the retry are not its new attempts'.
  const { body } = await w.http("GET", "/metrics");
  expect(body.tickets.map((t: { id: number; title: string }) => [t.id, t.title])).toEqual([[parent, "t1"], [fix, `Fix T${parent}`]]);
  expect(failedBuildAttempts(w.db, parent)).toEqual([]);
});

test("without both passes it is dropped at the alarm set for the limit, and a fresh alert says so", async () => {
  const w = await DoorWorld.open();
  const parent = await w.parked();
  await w.alarm();
  const first = w.fault("parked", `T${parent}`)!;
  expect(first.detail.doctor).toBeUndefined();
  const p = await w.propose(parent);
  const at = w.proposal(p).proposed_at;
  await w.check(p, 1);
  await w.until(at + LIMIT_MS - 1);
  expect(w.proposal(p).state).toBe("open");
  expect(w.factory.nextAlarm()).toBe(at + LIMIT_MS);
  await w.until(at + LIMIT_MS);
  expect(w.proposal(p)).toMatchObject({ state: "dropped", reason: "timeout" });
  await w.until(at + LIMIT_MS + 2 * ALARM_MS);
  const now = w.fault("parked", `T${parent}`)!;
  expect(w.state.faults[first.id]!.resolved_seq).not.toBeNull();
  expect(now).toMatchObject({ resolved_seq: null, detail: { ticket: parent, reason: "budget-work", doctor: "timed-out" } });
  expect(faultAction(now)).toContain("did not get its two passes within 2 hours");
  expect(formatFaultBody(now, "leo")).toContain("- doctor: `timed-out`");
}, 60_000); // two hours of alarms: some 500, slow on a busy machine

test("a veto drops it in the checker's own request, and a fresh alert says so; the parent's alert is raised once more, not for ever", async () => {
  const w = await DoorWorld.open();
  const parent = await w.parked();
  await w.alarm();
  const p = await w.propose(parent);
  await w.check(p, 5, false);
  expect(w.proposal(p)).toMatchObject({ state: "dropped", reason: "veto" });
  for (let i = 0; i < 5; i++) (w.clock.advance(ALARM_MS), await w.alarm());
  expect(Object.values(w.state.faults).filter((f) => f.class === "parked").map((f) => [f.detail.doctor, f.resolved_seq === null])).toEqual([[undefined, false], ["vetoed", true]]);
  expect(faultAction(w.fault("parked", `T${parent}`)!)).toContain("refused by a checker");
});

test("the owner's act on the parent drops what waits for it in the same request", async () => {
  const w = await DoorWorld.open();
  const parent = await w.parked();
  const p = await w.propose(parent);
  await w.approve(parent);
  expect(w.proposal(p)).toMatchObject({ state: "dropped", reason: "park-over" });
  await w.exhaust(parent);
  await w.alarm();
  expect(w.fault("parked", `T${parent}`)!.detail.doctor).toBeUndefined(); // that was another park's
});

describe("a merged fix's step that had to wait is taken", () => {
  test("after a restart between the merge and the step, at the next alarm", async () => {
    const w = await DoorWorld.open();
    const { parent, proposal } = await w.due();
    w.restart();
    await w.factory.start();
    expect(w.alarms.at(-1)! - w.clock.t).toBeLessThanOrEqual(ALARM_MS);
    await w.alarm();
    expect(w.proposal(proposal).state).toBe("retried");
    expect(w.ticket(parent).phase).toBe("build");
  });

  test("in the owner's request that resumes the factory", async () => {
    const w = await DoorWorld.open();
    const { parent } = await w.due();
    await w.send("Halted", { reason: "owner", note: null });
    await w.alarm();
    expect(w.ticket(parent).phase).toBe("parked");
    await w.send("Resumed", {});
    expect(w.ticket(parent).phase).toBe("build");
  });

  test("in the owner's request that opens the door", async () => {
    const w = await DoorWorld.open();
    const { parent } = await w.due();
    await w.send("DoorSet", { open: false });
    await w.alarm();
    expect(w.ticket(parent).phase).toBe("parked");
    await w.send("DoorSet", { open: true });
    expect(w.ticket(parent).phase).toBe("build");
  });

  test("in the alarm whose fault sweep ends `builds-failing`", async () => {
    const w = await DoorWorld.open();
    const { parent } = await w.due();
    await w.send("FaultRaised", { class: "builds-failing", subject: "R1", detail: { runner: 1 } }, "timer");
    await w.alarm();
    await w.send("FaultAcked", { fault: w.fault("builds-failing", "R1")!.id });
    expect(w.ticket(parent).phase).toBe("parked"); // acknowledged, not over
    await w.alarm();
    expect(w.fault("builds-failing", "R1")!.resolved_seq).not.toBeNull();
    expect(w.ticket(parent).phase).toBe("build");
  });

  test("when a reading of main in the background finds it green, with no other event", async () => {
    const w = await DoorWorld.open();
    const { parent } = await w.due();
    w.github.main = { ...w.github.main, ci: "fail" };
    await w.send("MainObserved", w.github.main, "github");
    await w.send("Resumed", {});
    expect([w.state.factory.halted, w.state.factory.baseline]).toEqual([false, "red"]);
    expect(w.ticket(parent).phase).toBe("parked");
    w.github.main = { ...w.github.main, ci: "pass" };
    const busy = await w.create(); // main is read while a ticket is busy
    await w.approve(busy);
    for (let i = 0; i < 20 && w.state.factory.baseline === "red"; i++) {
      w.clock.advance(ALARM_MS);
      await w.factory.alarm();
      expect(w.ticket(parent).phase).toBe("parked"); // the alarm's own sweep ran before the reading came
      await w.factory.settled();
    }
    expect(w.state.factory.baseline).toBe("green");
    expect(w.ticket(parent).phase).toBe("build");
  });
});

test("the breaker's alarm names the fix and its ticket, and ends once the owner opens the door", async () => {
  const w = await DoorWorld.open();
  let last = { parent: 0, fix: 0 };
  for (let i = 0; i < 2; i++) {
    const parent = await w.parked();
    const { fix } = await w.approved(parent);
    await w.exhaust(fix, i === 0 ? 3 : 1); // the fourth park of three runners trips the wire too, after the breaker
    last = { parent, fix };
  }
  expect(w.state.factory.door).toBe("breaker");
  await w.alarm();
  const f = w.fault("doctor", "door")!;
  expect(f).toMatchObject({ resolved_seq: null, detail: { reason: "breaker", ticket: last.fix, parent: last.parent } });
  expect(faultAction(f)).toMatch(new RegExp(`T${last.fix}, for T${last.parent}\\b.*scripts/factory door open`));
  expect(w.alerts.issues.get("ALERT: doctor door")).toMatchObject({ open: true });
  await w.send("FaultAcked", { fault: f.id });
  await w.alarm();
  expect(w.state.faults[f.id]!.resolved_seq).toBeNull(); // the door is still shut
  await w.send("DoorSet", { open: true });
  await w.alarm();
  expect(w.state.faults[f.id]!.resolved_seq).not.toBeNull();
  expect(w.alerts.issues.get("ALERT: doctor door")).toMatchObject({ open: false });
});

test("a superseded ticket's alarm names both tickets, stays until acknowledged, and its `parked` one ends", async () => {
  const w = await DoorWorld.open();
  const parent = await w.parked();
  await w.alarm();
  const { fix } = await w.approved(parent, "supersede");
  await w.toMerged(fix);
  expect(w.ticket(parent).archived).toBe(true);
  await w.alarm();
  const f = w.fault("doctor", `T${parent}`)!;
  expect(f).toMatchObject({ resolved_seq: null, detail: { reason: "superseded", ticket: parent, fix } });
  expect(faultAction(f)).toContain(`fix T${fix} merged, and closed T${parent}`);
  expect(formatFaultBody(f, "leo")).toContain(`- fix: \`${fix}\``);
  expect(w.fault("parked", `T${parent}`)!.resolved_seq).not.toBeNull();
  await w.send("FaultAcked", { fault: f.id });
  await w.alarm();
  expect(w.state.faults[f.id]!.resolved_seq).not.toBeNull();
});

test("a factory with no proposal is asked one question an event, and logs no step", async () => {
  const w = await new World().start();
  const id = await w.create();
  await w.toMerge(id);
  await w.alarm();
  expect(w.events("FixStep")).toEqual([]);
  expect(w.events().flatMap((e) => e.actions).filter((a) => a.startsWith("Door."))).toEqual([]);
});

describe("the owner's switch and reads", () => {
  test("the door ships shut; POST /factory/door opens and shuts it, and says when it was so already", async () => {
    const w = await new DoorWorld().start() as DoorWorld;
    expect((await w.http("GET", "/factory")).body.factory).toMatchObject({ door: "owner", door_streak: 0 });
    expect(await w.http("POST", "/factory/door", { open: false })).toMatchObject({ status: 409, body: { rejected: "not-enabled", why: "already" } });
    expect((await w.http("POST", "/factory/door", { open: true })).status).toBe(200);
    expect((await w.http("GET", "/factory")).body.factory.door).toBe("open");
    expect((await w.http("POST", "/factory/door", { open: true })).body.why).toBe("already");
    expect((await w.http("POST", "/factory/door", { open: false })).status).toBe(200);
    for (const body of [{}, { open: "yes" }, { open: true, more: 1 }]) expect((await w.http("POST", "/factory/door", body)).status).toBe(400);
    expect(w.events("DoorSet").at(-1)!.actor).toBe("owner:cli");
  });

  // T328: the same command sets how many proposals the doctor may make in 24 hours, and both reads count from it.
  test("POST /factory/door sets the proposals a day: the reads count from it, never below 0, and a bad number is a 400 not logged", async () => {
    const w = await DoorWorld.open();
    await w.propose(await w.parked());
    await w.propose(await w.parked());
    await w.send("RunnerRegistered", { name: "doctor2", token_hash: credentialHash(6), can: ["propose"] });
    const reads = async () => {
      const f = (await w.http("GET", "/factory")).body;
      const doctor = await new DoorApi(w.factory).handle(new Request("http://factory/doctor/parked", { headers: { authorization: `Bearer ${credential(6)}` } }));
      expect(doctor.status).toBe(200);
      return { door: f.door, limits: f.limits as object, doctor: ((await doctor.json()) as { door: object }).door };
    };
    const left = async () => {
      const r = await reads();
      expect(r.doctor).toEqual(r.door);
      expect(r.limits).not.toHaveProperty("proposals_a_day"); // the number is the door's alone
      return [r.door.proposals_a_day, r.door.proposals_left];
    };
    expect(await left()).toEqual([3, 1]);
    expect((await w.http("POST", "/factory/door", { proposals_a_day: 6 })).status).toBe(200);
    const e = w.events("DoorSet").at(-1)!;
    expect([e.actor, e.actions, e.payload]).toEqual(["owner:cli", ["Door.SetCap"], { proposals_a_day: 6 }]);
    expect(w.state.factory.proposals_a_day).toBe(6);
    expect(await left()).toEqual([6, 4]);
    expect((await w.http("POST", "/factory/door", { proposals_a_day: 1 })).status).toBe(200);
    expect(await left()).toEqual([1, 0]);
    expect(await w.http("POST", "/factory/door", { proposals_a_day: 1 })).toMatchObject({ status: 409, body: { rejected: "not-enabled", why: "already" } });
    const logged = w.events().length;
    for (const n of [0, 13]) {
      expect(await w.http("POST", "/factory/door", { proposals_a_day: n })).toEqual({ status: 400, body: { error: "proposals_a_day: a whole number from 1 to 12" } });
    }
    for (const body of [{ proposals_a_day: 1.5 }, { proposals_a_day: "6" }, { proposals_a_day: null }, { open: true, proposals_a_day: 6 }]) {
      expect(await w.http("POST", "/factory/door", body), JSON.stringify(body)).toEqual({ status: 400, body: { error: "body does not have this command's fields" } });
    }
    expect(w.events()).toHaveLength(logged);
    expect([w.state.factory.proposals_a_day, w.state.factory.door]).toEqual([1, "open"]);
    // The door shut, the number is still the owner's to set, and the switch stays as it was.
    expect((await w.http("POST", "/factory/door", { open: false })).status).toBe(200);
    expect((await w.http("POST", "/factory/door", { proposals_a_day: 12 })).status).toBe(200);
    expect([w.state.factory.proposals_a_day, w.state.factory.door]).toEqual([12, "owner"]);
    expect((await reads()).door).toMatchObject({ open: false, why: "door-closed", proposals_a_day: 12, proposals_left: 10 });
  });

  test("GET /proposals gives the latest, newest first, with every answer", async () => {
    const w = await DoorWorld.open();
    expect((await w.http("GET", "/proposals")).body).toEqual({ proposals: [] });
    const a = await w.propose(await w.parked());
    const b = await w.propose(await w.parked());
    await w.check(a, 1);
    const { body } = await w.http("GET", "/proposals");
    expect(body.proposals.map((x: { id: number }) => x.id)).toEqual([b, a]);
    expect(body.proposals[1]).toEqual({ ...w.proposal(a), answers: [{ runner: 1, ...YES }] });
  });

  test("the approval of an archived fix is refused with its reason", async () => {
    const w = await DoorWorld.open();
    const { fix } = await w.approved(await w.parked());
    await w.exhaust(fix, 3);
    await w.send("TicketArchived", { ticket: fix });
    expect(await w.http("POST", `/tickets/${fix}/approve`, { spec_hash: w.ticket(fix).spec_hash })).toMatchObject({ status: 409, body: { why: "archived" } });
  });
});

// The owner has read the ticket's `parked` alert: whatever becomes of it now must raise a fresh one.
async function acked(w: DoorWorld, id: TicketId): Promise<FaultRow> {
  await w.alarm();
  const f = w.fault("parked", `T${id}`)!;
  await w.send("FaultAcked", { fault: f.id });
  return f;
}
const alarms = async (w: DoorWorld, n: number) => {
  for (let i = 0; i < n; i++) (w.clock.advance(ALARM_MS), await w.alarm());
};
const titles = (w: DoorWorld, from: number) => w.alerts.sent.slice(from).filter((s) => s.fault.resolved_seq === null).map((s) => `${s.fault.class} ${s.fault.subject}`);

describe("a proposal dropped because the door shut raises a fresh alert, though the parent's was acknowledged", () => {
  const told = (w: DoorWorld, parent: TicketId, old: FaultRow) => {
    const f = w.fault("parked", `T${parent}`)!;
    expect(f.id).not.toBe(old.id);
    expect(f).toMatchObject({ acked_seq: null, resolved_seq: null, detail: { doctor: "door-shut" } });
    expect(w.alerts.sent.some((s) => s.fault.id === f.id)).toBe(true);
    expect(faultAction(f)).toContain("was dropped because the doctor's door shut");
  };

  test("by the owner", async () => {
    const w = await DoorWorld.open();
    const parent = await w.parked();
    const old = await acked(w, parent);
    const p = await w.propose(parent);
    await w.send("DoorSet", { open: false });
    expect(w.proposal(p)).toMatchObject({ state: "dropped", reason: "door-closed" });
    await alarms(w, 3);
    told(w, parent, old);
  });

  test("by the breaker, on another ticket's fix", async () => {
    const w = await DoorWorld.open();
    const first = await w.approved(await w.parked()); // T1 on R1
    await w.exhaust(first.fix, 3);
    const second = await w.approved(await w.parked()); // on R2
    const parent = await w.create();
    await w.approve(parent);
    await w.exhaust(parent, 1);
    await w.alarm(); // R1 has parked two in a row: its owner looks at that first
    await w.send("FaultAcked", { fault: w.fault("builds-failing", "R1")!.id });
    const old = await acked(w, parent);
    await w.alarm();
    const p = await w.propose(parent);
    await w.exhaust(second.fix, 2);
    expect(w.state.factory.door).toBe("breaker");
    expect(w.proposal(p)).toMatchObject({ state: "dropped", reason: "door-closed" });
    await alarms(w, 3);
    told(w, parent, old);
  });
});

test("a fresh alert never adopts the issue an earlier one's resolution is still to close (server/effects.ts)", async () => {
  const w = await DoorWorld.open();
  const parent = await w.parked();
  await w.alarm();
  const old = w.fault("parked", `T${parent}`)!;
  expect(old.issue_number).not.toBeNull();
  await w.check(await w.propose(parent), 5, false);
  w.alerts.failures = 2; // the resolution fails twice, and waits 15 s for its third attempt when the new alert is raised
  await alarms(w, 1);
  expect(w.state.faults[old.id]!.resolved_seq).not.toBeNull();
  await w.until(w.clock.t + 10 * ALARM_MS);
  const now = w.fault("parked", `T${parent}`)!;
  expect(now).toMatchObject({ acked_seq: null, resolved_seq: null, detail: { doctor: "vetoed" } });
  expect(now.issue_number).not.toBeNull();
  expect(now.issue_number).not.toBe(old.issue_number);
  expect(await w.alerts.isClosed(now.issue_number!)).toBe(false);
});

describe("a step that is due but held is told once for each cause, though the parent's alert was acknowledged", () => {
  test("both passes in, on a main that stays red after a resume", async () => {
    const w = await DoorWorld.open();
    const parent = await w.parked();
    await acked(w, parent);
    const p = await w.propose(parent);
    await w.check(p, 1);
    w.github.main = { ...w.github.main, ci: "fail" };
    await w.send("MainObserved", w.github.main, "github");
    await w.send("Resumed", {});
    const from = w.alerts.sent.length;
    await w.until(w.proposal(p).proposed_at + WINDOW_MS + 2 * ALARM_MS);
    expect(w.fault("doctor", `P${p}`)).toBeUndefined(); // it still lacks a pass: the fault is not what holds it
    await w.check(p, 2);
    await alarms(w, 4);
    const f = w.fault("doctor", `P${p}`)!;
    expect(f).toMatchObject({ resolved_seq: null, detail: { reason: "held", cause: "main-red", proposal: p, ticket: parent } });
    expect(faultAction(f)).toMatch(new RegExp(`fix for T${parent} has its two passes.*main is red`));
    expect(formatFaultBody(f, "leo")).toContain("- cause: `main-red`");
    expect(formatFaultBody(f, "leo")).toContain(`- proposal: \`${p}\``);
    await w.send("FaultAcked", { fault: f.id });
    await alarms(w, 4);
    expect(w.state.faults[f.id]!.resolved_seq).toBeNull(); // read, not over: ended now, it would be raised again
    expect(titles(w, from)).toEqual([`doctor P${p}`]);
    w.github.main = { ...w.github.main, ci: "pass" };
    await w.send("MainObserved", w.github.main, "github");
    expect(w.proposal(p).state).toBe("approved");
    await alarms(w, 2);
    expect(w.state.faults[f.id]!.resolved_seq).not.toBeNull();
    expect(titles(w, from)).toEqual([`doctor P${p}`]); // and the parent's own alert is not raised again
  });

  test.each([
    ["door-shut", "scripts/factory door open", { kind: "DoorSet", payload: { open: false } }, (w: DoorWorld) => w.send("DoorSet", { open: true })],
    ["halted", "scripts/factory resume", { kind: "InvariantViolated", payload: { invariant: "OneJob", ticket: null, event: 1 } }, (w: DoorWorld) => w.send("Resumed", {})],
  ] as const)("a merged fix's retry, held: %s", async (cause, command, begin, end) => {
    const w = await DoorWorld.open();
    const { parent, proposal } = await w.due();
    const fix = w.proposal(proposal).ticket!;
    // In place of the sweep `due` left out: the hold begins before any.
    expect(apply(w.db, ENV, { ts: w.clock.now(), actor: "owner:leo", ticket_id: null, dedup: null, ...begin } as never).rejected).toBeNull();
    await acked(w, parent);
    await alarms(w, 3);
    const f = w.fault("doctor", `P${proposal}`)!;
    expect(f).toMatchObject({ resolved_seq: null, detail: { reason: "held", cause, ticket: parent, fix } });
    expect(faultAction(f)).toContain(`fix T${fix} for T${parent} has merged`);
    expect(faultAction(f)).toContain(command);
    await end(w);
    expect(w.ticket(parent).phase).toBe("build");
    await alarms(w, 1);
    expect(Object.values(w.state.faults).filter((x) => x.subject === `P${proposal}`).map((x) => x.resolved_seq === null)).toEqual([false]); // one, ended
  });

  test("a main that was red and is pending still holds it, and the alert says so: the baseline is unknown by then", async () => {
    const w = await DoorWorld.open();
    const parent = await w.parked();
    await acked(w, parent);
    const p = await w.propose(parent);
    await w.check(p, 1);
    await w.check(p, 2);
    for (const ci of ["fail", "pending"] as const) {
      w.github.main = { ...w.github.main, ci };
      await w.send("MainObserved", w.github.main, "github");
    }
    await w.send("Resumed", {});
    await w.until(w.proposal(p).proposed_at + WINDOW_MS + 2 * ALARM_MS);
    expect(w.state.factory).toMatchObject({ halted: false, baseline: "unknown", main_red: true });
    const f = w.fault("doctor", `P${p}`)!;
    expect(f).toMatchObject({ resolved_seq: null, detail: { reason: "held", cause: "main-red", proposal: p, ticket: parent } });
    expect(faultAction(f)).toContain("main is red");
  });

  test("each cause in its turn: a red main halts the factory, and the owner resumes it with main still red", async () => {
    const w = await DoorWorld.open();
    const parent = await w.parked();
    await acked(w, parent);
    const p = await w.propose(parent);
    await w.check(p, 1);
    await w.check(p, 2);
    w.github.main = { ...w.github.main, ci: "fail" };
    await w.send("MainObserved", w.github.main, "github");
    await w.until(w.proposal(p).proposed_at + WINDOW_MS + 2 * ALARM_MS);
    const cause = () => {
      const open = Object.values(w.state.faults).filter((f) => f.subject === `P${p}` && f.resolved_seq === null);
      expect(open).toHaveLength(1);
      return [open[0]!.detail.cause, faultAction(open[0]!)!.includes("scripts/factory resume")];
    };
    expect(cause()).toEqual(["halted", true]);
    await w.send("Resumed", {});
    await alarms(w, 3);
    expect(cause()).toEqual(["main-red", false]);
    await alarms(w, 3);
    expect(Object.values(w.state.faults).filter((f) => f.subject === `P${p}`)).toHaveLength(2);
  }, 60_000);

  test("the owner's own halt raises none, as at every deploy; a fault or a shut door under it still does", async () => {
    const w = await DoorWorld.open();
    const parent = await w.parked();
    await acked(w, parent);
    const p = await w.propose(parent);
    await w.check(p, 1);
    await w.check(p, 2);
    await w.send("Halted", { reason: "owner", note: "deploy" });
    await w.until(w.proposal(p).proposed_at + WINDOW_MS + 3 * ALARM_MS);
    expect(w.proposal(p).state).toBe("open"); // held
    expect(w.fault("doctor", `P${p}`)).toBeUndefined();
    await w.send("FaultRaised", { class: "builds-failing", subject: "R1", detail: { runner: 1 } }, "timer");
    await alarms(w, 1);
    expect(w.fault("doctor", `P${p}`)!.detail.cause).toBe("builds-failing");
    await w.send("FaultAcked", { fault: w.fault("builds-failing", "R1")!.id });
    await alarms(w, 3);
    expect(w.fault("doctor", `P${p}`)!.resolved_seq).not.toBeNull(); // the owner's halt is left, and is silent
    await w.send("Resumed", {});
    expect(w.proposal(p).state).toBe("approved");
  }, 60_000);

  test.each(["owner", "breaker"] as const)("a merged fix's retry behind a door shut by the %s is told under the owner's halt too", async (door) => {
    const w = await DoorWorld.open();
    const { parent, proposal } = await w.due();
    w.db.exec("UPDATE factory SET door = ? WHERE id = 1", [door]);
    await w.send("Halted", { reason: "owner", note: null });
    await acked(w, parent);
    await alarms(w, 2);
    expect(w.fault("doctor", `P${proposal}`)).toMatchObject({ resolved_seq: null, detail: { cause: "door-shut" } });
  });

  test("a merged fix whose parent its owner has taken back holds nothing worth telling", async () => {
    const w = await DoorWorld.open();
    const { parent, proposal } = await w.due();
    apply(w.db, ENV, { ts: w.clock.now(), actor: "owner:leo", ticket_id: null, dedup: null, kind: "DoorSet", payload: { open: false } });
    await w.send("TicketEdited", { ticket: parent, version: 1, title: "Mine", body: "now" });
    await alarms(w, 3);
    expect(w.proposal(proposal).state).toBe("approved");
    expect(w.fault("doctor", `P${proposal}`)).toBeUndefined();
  });
});

test("a parked fix's alert names the ticket it is for; the breaker's body does too", async () => {
  const w = await DoorWorld.open();
  const parent = await w.parked();
  const { fix } = await w.approved(parent);
  await w.exhaust(fix, 3);
  await w.alarm();
  const f = w.fault("parked", `T${fix}`)!;
  expect(f.detail).toMatchObject({ ticket: fix, reason: "budget-work", parent });
  expect(formatFaultBody(f, "leo")).toContain(`- parent: \`${parent}\``);
  expect(faultAction(f)).toBe(`T${fix} is the doctor's fix for T${parent}: no other fix is tried for T${parent} until T${fix} merges or is archived.`); // true also once T1 builds again
  expect(w.fault("parked", `T${parent}`)!.detail.parent).toBeUndefined();
  expect(formatFaultBody({ ...f, class: "doctor", subject: "door", detail: { reason: "breaker", ticket: fix, parent } }, "leo")).toContain(`- parent: \`${parent}\``);
});

test("one proposal whose step fails stops no other in the sweep, and the alarm reports it", async () => {
  const w = await DoorWorld.open();
  const ps: number[] = [];
  for (let i = 0; i < 3; i++) ps.push(await w.propose(await w.parked()));
  for (const p of ps) for (const r of [1, 2]) await w.check(p, r);
  const { db } = w.factory.x;
  const real = db.exec.bind(db);
  const spy = vi.spyOn(db, "exec").mockImplementation((q, p = []) => {
    if (/^INSERT INTO events/.test(q) && p.includes("FixStep") && p.includes(JSON.stringify({ proposal: ps[0] }))) throw new Error("this step fails");
    return real(q, p);
  });
  w.clock.t = w.proposal(ps[2]!).proposed_at + WINDOW_MS;
  await expect(w.alarm()).rejects.toThrow(AggregateError);
  expect(ps.map((p) => w.proposal(p).state)).toEqual(["open", "approved", "approved"]);
  spy.mockRestore();
  await w.factory.settled().catch(() => undefined); // what the failing sweep left to report
  await alarms(w, 1);
  expect(w.proposal(ps[0]!).state).toBe("approved");
});

test("no step is taken while an import runs", async () => {
  const w = await DoorWorld.open();
  const { parent } = await w.due();
  const f = w.factory as unknown as { importing: boolean; spawn(work: () => Promise<unknown>): void };
  const events = w.events().length;
  f.importing = true;
  f.spawn(async () => undefined); // background work that ends meanwhile sweeps
  await w.factory.settled();
  expect(w.events()).toHaveLength(events);
  f.importing = false;
  f.spawn(async () => undefined);
  await w.factory.settled();
  expect(w.ticket(parent).phase).toBe("build");
});
