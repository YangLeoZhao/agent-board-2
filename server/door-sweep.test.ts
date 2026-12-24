// The doctor's door on the server's clock (#406): nothing here sends a FixStep. The sweep in server/do.ts must send
// each when it is due, and only then; and what the owner is told, asks and switches.
import { beforeAll, describe, expect, test } from "vitest";
import { LIMIT_MS, WINDOW_MS } from "../core/door.ts";
import { sha } from "../core/test/fixture.ts";
import type { FaultRow, TicketId } from "../core/types.ts";
import { failedBuildAttempts } from "./diagnose.ts";
import { ALARM_MS } from "./do.ts";
import { faultAction } from "./faults.ts";
import { formatFaultBody } from "./github/alerts.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import { apply } from "./store.ts";
import { OWNER_TOKEN, ownerAuth } from "./test/access.ts";
import { YES, fixOf } from "./test/door.ts";
import { ENV, World } from "./test/world.ts";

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
});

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
