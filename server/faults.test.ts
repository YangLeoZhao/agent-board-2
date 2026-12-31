// Faults (design §3.12). Each class through the alarm: raised when its condition
// starts, alerted at 0, 15 and 60 minutes, stopped by an acknowledgement, and
// resolved when its condition ends. Then the rules of server/faults.ts one by one.
import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { fp, sha } from "../core/test/fixture.ts";
import { FAULT_CLASSES, type FaultClass, type FaultRow, type RunnerRow, type TicketId, type TicketRow, type Ts } from "../core/types.ts";
import { MODEL_ACCOUNT_NOTE_MAX, OUTSIDE_WAIT_MS, alertDue, boundAccountNote, faultAction, faultEvents, type Tables } from "./faults.ts";
import { ALERT_RETRY_MS, Factory } from "./do.ts";
import { rebuild } from "./store.ts";
import { SCHEMA, dump, memory } from "./test/harness.ts";
import { ENV, World, credentialHash, gate } from "./test/world.ts";

const MIN = 60_000;
const timers = ENV.config.timers;

interface Case {
  readonly cls: FaultClass;
  // Brings the condition about. Returns when it began, if it must last before the fault is raised.
  readonly setup: (w: World) => Promise<Ts | null>;
  readonly after: number; // how long it must last
  readonly subject: string;
  readonly detail: (w: World) => object;
  readonly end: ((w: World) => Promise<void>) | "ack";
}

// T1 waits on the owner's review on GitHub.
async function owner(w: World): Promise<Ts> {
  await w.approve(1);
  await w.lease(1);
  await w.push(1, sha("head-1"), { owner_lane: true });
  await w.ciPass(1);
  await w.lease(1);
  await w.review(1);
  expect(w.ticket(1).phase).toBe("owner");
  return w.clock.now();
}

async function pushed(w: World): Promise<void> {
  await w.approve(1);
  await w.lease(1);
  await w.push(1);
}

const CASES: readonly Case[] = [
  {
    cls: "parked", after: 0, subject: "T1",
    setup: async (w) => (await pushed(w), await w.send("PrObserved", w.sync(1, { state: "closed" }), "github"), null),
    detail: () => ({ ticket: 1, reason: "pr-closed" }),
    end: async (w) => void (await w.approve(1)),
  },
  {
    cls: "halted", after: 0, subject: "factory",
    setup: async (w) => (w.github.main = { main_sha: sha("m0"), ci: "fail" }, await w.send("MainObserved", w.github.main, "github"), null),
    detail: () => ({ reason: "baseline" }),
    end: async (w) => void (await w.send("Resumed", {})),
  },
  {
    cls: "invariant", after: 0, subject: "factory",
    setup: async (w) => (await w.send("InvariantViolated", { invariant: "OneJob", ticket: 1, event: 2 }, "server"), null),
    detail: () => ({ invariant: "OneJob", ticket: 1, event: 2 }),
    end: async (w) => void (await w.send("Resumed", {})),
  },
  {
    cls: "wait-owner", after: timers.wait_owner_s * 1000, subject: "T1", setup: owner,
    detail: () => ({ ticket: 1 }),
    end: async (w) => {
      await w.send("PrObserved", w.sync(1, { owner_review: { state: "approved", id: "1", present: "1", on_head: true } }), "github");
    },
  },
  {
    cls: "wait-approve", after: timers.wait_approve_s * 1000, subject: "T1",
    setup: async (w) => (await w.approve(1), await w.send("Stopped", { ticket: 1 }), w.clock.now()),
    detail: () => ({ ticket: 1 }),
    end: async (w) => void (await w.approve(1)),
  },
  {
    cls: "no-runner", after: timers.no_runner_s * 1000, subject: "factory",
    setup: async (w) => (await w.approve(1), w.clock.now()),
    detail: () => ({ job: 1, needs: "build:factory" }),
    end: async (w) => w.factory.seen(1),
  },
  {
    cls: "model-account", after: 0, subject: "R1",
    setup: async (w) => (await w.send("RunnerLimited", { runner: 1 }, "runner:1"), null),
    detail: () => ({ runner: 1 }),
    end: async (w) => void (await w.send("RunnerRecovered", { runner: 1 }, "runner:1")),
  },
  {
    cls: "effect-failed", after: 0, subject: "effect:1",
    setup: async (w) => {
      w.github.failures.postStatus = 100;
      await pushed(w);
      for (const wait of [0, 5, 15, 60, 300]) (w.clock.advance(wait * 1000), await w.alarm());
      return null;
    },
    detail: () => ({ effect: 1, kind: "PostStatus", code: "call-failed" }),
    end: "ack",
  },
  {
    cls: "merged-outside", after: 0, subject: "T1",
    setup: async (w) => {
      await pushed(w);
      await w.send("PrObserved", w.sync(1, { state: "closed", merged: true, merge_sha: sha("outside") }), "github");
      return null;
    },
    detail: () => ({ ticket: 1, pr: 51, merge_sha: sha("outside") }),
    end: "ack",
  },
  {
    cls: "stuck", after: timers.stuck_s * 1000, subject: "T1",
    setup: async (w) => (await w.approve(1), w.clock.now()),
    detail: () => ({ ticket: 1, phase: "build" }),
    end: async (w) => void (await w.lease(1)),
  },
];

describe.each(CASES)("$cls", (c) => {
  test("raised, alerted at 0, 15 and 60 minutes, stopped by an acknowledgement, and resolved when it ends", async () => {
    const w = await new World().start();
    await w.create();
    const since = await c.setup(w);
    const raised = () => w.events("FaultRaised").filter((e) => e.payload.class === c.cls);
    if (since !== null) {
      w.clock.t = since + c.after - 1;
      await w.alarm();
      expect(raised()).toEqual([]);
      w.clock.t = since + c.after;
    }
    await w.alarm();
    expect(raised().map((e) => e.payload)).toEqual([{ class: c.cls, subject: c.subject, detail: c.detail(w) }]);
    const f = Object.values(w.state.faults).find((x) => x.class === c.cls)!;
    const t0 = raised()[0]!.ts;
    // The alerts of the open fault; the one its resolution sends is checked below.
    const alerts = () => w.alerts.sent.filter((a) => a.fault.id === f.id && a.fault.resolved_seq === null).map((a) => (a.at - t0) / MIN);

    await w.alarm(); // the raise's Notify
    expect(alerts()).toEqual([0]);
    const issue = w.state.faults[f.id]!.issue_number;
    expect(issue).not.toBe(null);
    for (const [at, sent] of [[15, [0]], [60, [0, 15]], [120, [0, 15, 60]]] as const) {
      w.clock.t = t0 + at * MIN - 1;
      await w.alarm();
      expect(alerts()).toEqual(sent);
      w.clock.t = t0 + at * MIN;
      await w.alarm();
      expect(alerts()).toEqual([...sent, at]);
    }
    expect(w.state.faults[f.id]).toMatchObject({ notify_count: 4, notified_at: t0 + 120 * MIN, issue_number: issue });

    await w.send("FaultAcked", { fault: f.id });
    w.clock.t = t0 + 180 * MIN;
    await w.alarm();
    expect(alerts()).toEqual([0, 15, 60, 120]);
    if (c.end !== "ack") {
      expect(w.state.faults[f.id]!.resolved_seq).toBe(null);
      await c.end(w);
      await w.alarm();
    }
    const resolved = w.events("FaultResolved").filter((e) => e.payload.fault === f.id);
    expect(resolved).toHaveLength(1);
    expect(w.state.faults[f.id]!.resolved_seq).toBe(resolved[0]!.seq);
    await w.alarm(); // the resolution's Notify closes the issue
    expect(w.alerts.sent.filter((a) => a.fault.id === f.id).at(-1)!.fault).toMatchObject({ id: f.id, resolved_seq: resolved[0]!.seq, issue_number: issue });
    expect(raised()).toHaveLength(1);
  });
});

test("an alert channel that is down: the Notify failures raise one fault, not a chain", async () => {
  const w = await new World().start();
  w.alerts.failures = 1000;
  await w.send("FaultRaised", { class: "effect-failed", subject: "effect:99", detail: {} }, "timer");
  for (let i = 0; i < 20; i++) (w.clock.advance(5 * MIN), await w.alarm());
  expect(w.effect("Notify").map((e) => e.state)).toEqual(["failed", "failed"]);
  expect(Object.values(w.state.faults).map((f) => [f.class, f.subject])).toEqual([["effect-failed", "effect:99"], ["effect-failed", "effect:Notify"]]);
  expect(w.alarms.at(-1)).toBeGreaterThan(w.clock.now()); // the repeat alerts that fail are not retried at once
});

test("wait-approve: an archived ticket in hold raises nothing, archiving resolves an open fault, and an unarchived one still raises (#238)", async () => {
  const w = await new World().start();
  const archived = await w.create();
  await w.approve(archived);
  await w.send("Stopped", { ticket: archived });
  await w.send("TicketArchived", { ticket: archived });
  expect(w.ticket(archived)).toMatchObject({ phase: "hold", archived: true });

  const open = await w.create();
  await w.approve(open);
  await w.send("Stopped", { ticket: open });
  expect(w.ticket(open)).toMatchObject({ phase: "hold", archived: false });

  w.clock.advance(ENV.config.timers.wait_approve_s * 1000);
  await w.alarm();
  expect(Object.values(w.state.faults).map((f) => [f.class, f.subject, f.resolved_seq === null]))
    .toEqual([["wait-approve", `T${open}`, true]]);

  await w.send("TicketArchived", { ticket: open });
  await w.alarm();
  const f = Object.values(w.state.faults).find((x) => x.class === "wait-approve" && x.subject === `T${open}`)!;
  expect(f.resolved_seq).not.toBeNull();
});

test("wait-approve: tickets waiting in idle for their approval raise nothing, however long they wait; one stopped in hold still raises", async () => {
  const w = await new World().start();
  const first = await w.create();
  const edited = await w.create();
  await w.send("TicketEdited", { ticket: edited, version: 1, title: "Edited", body: "new words" });
  expect(w.ticket(edited)).toMatchObject({ title: "Edited", version: 2 });

  for (let day = 0; day < 30; day++) (w.clock.advance(1440 * MIN), await w.alarm());
  expect([w.ticket(first).phase, w.ticket(edited).phase]).toEqual(["idle", "idle"]);
  expect(w.events("FaultRaised")).toEqual([]);
  expect(w.effect("Notify")).toEqual([]);

  // The same alarms do raise, once the wait is in `hold`.
  await w.approve(first);
  await w.send("Stopped", { ticket: first });
  w.clock.advance(timers.wait_approve_s * 1000);
  await w.alarm();
  const raised = w.events("FaultRaised").map((e) => e.payload as { class: string; subject: string });
  expect(raised).toContainEqual(expect.objectContaining({ class: "wait-approve", subject: `T${first}` }));
  expect(raised.filter((p) => p.subject === `T${edited}`)).toEqual([]);
});

test("wait-owner: an archived ticket in owner raises nothing, and archiving resolves an open fault (#238)", async () => {
  const w = await new World().start();
  await w.create();
  await owner(w);
  w.clock.advance(ENV.config.timers.wait_owner_s * 1000);
  await w.alarm();
  const f = Object.values(w.state.faults).find((x) => x.class === "wait-owner" && x.subject === "T1")!;
  expect(f.resolved_seq).toBeNull();

  await w.send("TicketArchived", { ticket: 1 });
  await w.alarm();
  expect(w.state.faults[f.id]!.resolved_seq).not.toBeNull();

  // Staying in `owner` while archived past the timer does not raise again.
  w.clock.advance(ENV.config.timers.wait_owner_s * 1000);
  await w.alarm();
  expect(Object.values(w.state.faults).filter((x) => x.class === "wait-owner")).toHaveLength(1);
});

test("a ticket merged outside and archived before the alarm saw it still raises merged-outside", async () => {
  const w = await new World().start();
  const t = await w.create();
  await w.approve(t);
  await w.lease(t);
  await w.push(t);
  await w.send("PrObserved", w.sync(t, { state: "closed", merged: true, merge_sha: sha("outside") }), "github");
  await w.send("TicketArchived", { ticket: t });
  await w.alarm();
  expect(w.events("FaultRaised").map((e) => [e.payload.class, e.payload.subject])).toEqual([["merged-outside", `T${t}`]]);
});

test("a fault resolved while its first alert is still opening the issue: the resolution waits, and closes it", async () => {
  const w = await new World().start();
  const open = gate();
  w.alerts.gate = open.promise;
  await w.send("FaultRaised", { class: "model-account", subject: "R1", detail: { runner: 1 } }, "timer");
  await w.factory.alarm(); // the raise's alert starts, and waits before it opens the issue
  await w.factory.alarm(); // runner 1 is not limited: resolved; its Notify must wait for the first
  expect(w.effect("Notify").map((e) => e.state)).toEqual(["running", "pending"]);
  expect(w.alarms.at(-1)).toBeGreaterThan(w.clock.now());
  w.alerts.gate = undefined;
  open.open();
  await w.factory.settled();
  expect(w.effect("Notify").map((e) => e.state)).toEqual(["done", "done"]);
  expect([...w.alerts.issues.values()]).toEqual([{ number: 100, open: false }]);
});

test("a fault raised and resolved before any alarm: both alerts go out, one after the other", async () => {
  const w = await new World().start();
  await w.send("FaultRaised", { class: "model-account", subject: "R1", detail: { runner: 1 } }, "timer");
  await w.send("FaultResolved", { fault: 1 }, "timer");
  await w.alarm();
  expect(w.effect("Notify").map((e) => e.state)).toEqual(["done", "done"]); // each reads the fault as it is: resolved
  expect(w.alerts.sent).toHaveLength(2);
  expect([...w.alerts.issues.values()]).toEqual([{ number: 100, open: false }]);
});

test("a repeat that falls due while the raise's alert is still out is not sent beside it", async () => {
  const w = await new World().start();
  w.alerts.gate = new Promise(() => undefined);
  await w.send("FaultRaised", { class: "effect-failed", subject: "effect:99", detail: {} }, "timer");
  const t0 = w.clock.now();
  await w.factory.alarm();
  await vi.waitFor(() => expect(w.alerts.calls).toBe(1));
  w.clock.t = t0 + 15 * MIN;
  await w.factory.alarm();
  expect(w.alerts.calls).toBe(1);
});

test("a repeat alert and a Notify for the same fault never overlap", async () => {
  const w = await new World().start();
  await w.send("FaultRaised", { class: "effect-failed", subject: "effect:99", detail: {} }, "timer");
  const t0 = w.clock.now();
  await w.alarm();
  const hold = gate();
  w.alerts.gate = hold.promise;
  w.clock.t = t0 + 15 * MIN;
  await w.factory.alarm(); // the repeat is out
  const fault = Object.values(w.state.faults)[0]!;
  await w.send("FaultAcked", { fault: fault.id });
  await w.factory.alarm(); // resolved on acknowledgement: its Notify waits for the repeat
  expect(w.effect("Notify").at(-1)!.state).toBe("pending");
  expect(w.alarms.at(-1)).toBeGreaterThan(w.clock.now());
  w.alerts.gate = undefined;
  hold.open();
  await w.factory.settled();
  expect(w.effect("Notify").at(-1)!.state).toBe("done");
});

test("an invariant halt raises the invariant fault alone, not halted as well: one cause, one alert", async () => {
  const w = await new World().start();
  await w.send("InvariantViolated", { invariant: "OneJob", ticket: 1, event: 2 }, "server");
  await w.alarm();
  await w.alarm();
  expect(w.events("FaultRaised").map((e) => e.payload.class)).toEqual(["invariant"]);
  expect(w.alerts.sent.map((a) => a.fault.class)).toEqual(["invariant"]);
});

test("a fault's first alert goes out in the alarm that raises it", async () => {
  const w = await new World().start();
  await w.send("MainObserved", { main_sha: sha("m0"), ci: "fail" }, "github");
  await w.alarm();
  expect(w.alerts.sent.map((a) => a.fault.class)).toEqual(["halted"]);
});

test("a Notify that failed while its subject's fault was open raises one once that fault is resolved, whatever other faults came since", async () => {
  const w = await new World().start();
  const t = await w.create();
  w.alerts.failures = 10; // the first Notify, then the alert of its own fault: five attempts each
  await w.send("FaultRaised", { class: "effect-failed", subject: "effect:99", detail: {} }, "timer");
  const back = async () => { for (const s of [0, 5, 15, 60, 300]) (w.clock.advance(s * 1000), await w.alarm()); };
  await back(); // N1 fails; effect:Notify is raised, and its Notify N2 starts failing
  await back(); // N2 fails while effect:Notify is open: nothing more
  const notify = () => Object.values(w.state.faults).filter((f) => f.subject === "effect:Notify");
  expect(notify()).toHaveLength(1);
  w.github.failures.postStatus = 100; // another effect fails since, and raises its own fault
  await w.approve(t);
  await w.lease(t);
  await w.push(t);
  await back();
  await w.alarm();
  expect(Object.values(w.state.faults).some((f) => f.subject.startsWith("effect:") && f.subject !== "effect:Notify" && f.subject !== "effect:99")).toBe(true);
  await w.send("FaultAcked", { fault: notify()[0]!.id });
  await w.alarm(); // resolved
  await w.alarm();
  expect(notify().map((f) => f.resolved_seq === null)).toEqual([false, true]);
});

test("a repeat alert that fails is tried again ALERT_RETRY_MS later, not at every alarm", async () => {
  const w = await new World().start();
  await w.send("FaultRaised", { class: "effect-failed", subject: "effect:99", detail: {} }, "timer");
  const t0 = w.clock.now();
  await w.alarm();
  w.alerts.failures = 1;
  w.clock.t = t0 + 15 * MIN;
  await w.alarm();
  expect(w.alerts.sent).toHaveLength(1);
  expect(ALERT_RETRY_MS).toBe(60_000);
  w.clock.advance(ALERT_RETRY_MS - 1);
  await w.alarm();
  expect(w.alerts.sent).toHaveLength(1);
  expect(w.alarms.at(-1)).toBe(t0 + 15 * MIN + ALERT_RETRY_MS);
  w.clock.advance(1);
  await w.alarm();
  expect(w.alerts.sent.map((a) => a.at)).toEqual([t0, w.clock.now()]);
});

test("a fault raised while the alert channel is down is alerted once it recovers", async () => {
  const w = await new World().start();
  w.alerts.failures = 1000;
  w.github.main = { main_sha: sha("m0"), ci: "fail" };
  await w.send("MainObserved", w.github.main, "github"); // halted: baseline
  for (let i = 0; i < 12; i++) (w.clock.advance(400_000), await w.alarm());
  const halted = Object.values(w.state.faults).find((f) => f.class === "halted")!;
  expect(halted.notified_at).toBe(null);
  w.alerts.failures = 0;
  for (let i = 0; i < 40; i++) (w.clock.advance(300_000), await w.alarm());
  expect(w.alerts.sent.filter((a) => a.fault.id === halted.id).length).toBeGreaterThan(1);
});

test("the alarm is set for the next repeat alert", async () => {
  const w = await new World().start();
  await w.send("FaultRaised", { class: "effect-failed", subject: "effect:99", detail: {} }, "timer");
  const t0 = w.clock.now();
  await w.alarm();
  w.clock.t = t0 + 15 * MIN - 10_000;
  await w.alarm();
  expect(w.alarms.at(-1)).toBe(t0 + 15 * MIN);
});

describe("alertDue", () => {
  const f = (over: Partial<FaultRow>): FaultRow => ({
    id: 1, class: "stuck", subject: "T1", detail: {}, raised_seq: 1, acked_seq: null, resolved_seq: null,
    notified_at: 0, notify_count: 1, issue_number: 1, ...over,
  });
  const due = (notified: number, repeat = [900, 3600]) => alertDue(f({ notified_at: notified * 1000 }), 0, repeat) as number / 1000;

  test("at each offset, then every last offset", () => {
    expect([0, 899, 900, 3599, 3600, 7199, 7200].map((s) => due(s))).toEqual([900, 900, 3600, 3600, 7200, 7200, 10800]);
    expect([0, 300, 600].map((s) => due(s, [300]))).toEqual([300, 600, 900]);
  });

  test("a fault never alerted is due at its first offset; none once it is acknowledged or resolved", () => {
    expect(alertDue(f({ notified_at: null }), 0, [900, 3600])).toBe(900_000);
    expect(alertDue(f({ acked_seq: 2 }), 0, [900])).toBe(null);
    expect(alertDue(f({ resolved_seq: 2 }), 0, [900])).toBe(null);
  });
});

describe("faultEvents", () => {
  const w0 = async () => {
    const w = await new World().start();
    await w.create();
    return w;
  };
  const tables = (w: World, over: Partial<Tables> = {}): Tables => ({
    factory: w.state.factory, tickets: Object.values(w.state.tickets), jobs: [], holders: [], runners: Object.values(w.state.runners),
    faults: [], effects: [], ts: (seq) => seq * 1000, lastEvent: () => ({ seq: 2, ts: 2000 }), resumed: () => null, invariant: () => ({ invariant: "OneJob", ticket: null, event: 1 }), accountNote: () => null, unverifiedSince: () => null, ...over,
  });
  const fault = (over: Partial<FaultRow>): FaultRow => ({
    id: 1, class: "parked", subject: "T1", detail: {}, raised_seq: 5, acked_seq: null, resolved_seq: null,
    notified_at: null, notify_count: 0, issue_number: null, ...over,
  });
  const ticket = (w: World, over: Partial<TicketRow>): TicketRow => ({ ...w.ticket(1), ...over });

  test("a condition that holds again after its fault was resolved raises a new one; an open one blocks it", async () => {
    const w = await w0();
    const parked = ticket(w, { phase: "parked", park_reason: "pr-closed", phase_seq: 9 });
    expect(faultEvents(tables(w, { tickets: [parked], faults: [fault({ resolved_seq: 6 })] }), 0, timers)).toEqual([
      { kind: "FaultRaised", payload: { class: "parked", subject: "T1", detail: { ticket: 1, reason: "pr-closed" } } },
    ]);
    expect(faultEvents(tables(w, { tickets: [parked], faults: [fault({})] }), 0, timers)).toEqual([]);
    expect(faultEvents(tables(w, { tickets: [{ ...parked, archived: true }], faults: [fault({})] }), 0, timers))
      .toEqual([{ kind: "FaultResolved", payload: { fault: 1 } }]);
  });

  test("an acknowledged fault that ends on acknowledgement is not raised again for the same start, but is for a new one", async () => {
    const w = await w0();
    const parked = ticket(w, { phase: "parked", park_reason: "merged-outside", phase_seq: 9 });
    const old = fault({ class: "merged-outside", raised_seq: 10, acked_seq: 11 });
    expect(faultEvents(tables(w, { tickets: [parked], faults: [old] }), 0, timers).map((e) => e.kind)).toEqual(["FaultResolved", "FaultRaised"]);
    const done = { ...old, resolved_seq: 12 };
    expect(faultEvents(tables(w, { tickets: [parked], faults: [done, fault({ id: 2 })] }), 0, timers)).toEqual([]);
    expect(faultEvents(tables(w, { tickets: [{ ...parked, phase_seq: 13 }], faults: [done, fault({ id: 2 })] }), 0, timers).map((e) => e.payload))
      .toEqual([{ class: "merged-outside", subject: "T1", detail: { ticket: 1, pr: null, merge_sha: null } }]);
  });

  test("a resolved fault early in the list does not stop a later one resolving", async () => {
    const w = await w0();
    const idle = [ticket(w, { id: 1 }), ticket(w, { id: 2 })];
    const faults = [fault({ id: 1, subject: "T1", resolved_seq: 6 }), fault({ id: 2, subject: "T2" })];
    expect(faultEvents(tables(w, { tickets: idle, faults }), 0, timers)).toEqual([{ kind: "FaultResolved", payload: { fault: 2 } }]);
  });

  test("an acknowledged merged-outside fault on one ticket does not hold back another ticket's", async () => {
    const w = await w0();
    const parked = (id: number) => ticket(w, { id, phase: "parked", park_reason: "merged-outside", phase_seq: 9 });
    const acked = fault({ id: 1, class: "merged-outside", subject: "T1", raised_seq: 10, acked_seq: 11, resolved_seq: 12 });
    const raised = faultEvents(tables(w, { tickets: [parked(1), parked(2)], faults: [acked] }), 0, timers)
      .map((e) => e.payload as { class: string; subject: string }).filter((p) => p.class === "merged-outside");
    expect(raised.map((p) => p.subject)).toEqual(["T2"]);
  });

  test("an archived parked ticket raises no parked fault", async () => {
    const w = await w0();
    const archived = ticket(w, { phase: "parked", park_reason: "pr-closed", phase_seq: 9, archived: true });
    expect(faultEvents(tables(w, { tickets: [archived] }), 0, timers)).toEqual([]);
  });

  test("a ticket parked for any other reason has no merged-outside fault", async () => {
    const w = await w0();
    const parked = ticket(w, { phase: "parked", park_reason: "budget-env", phase_seq: 9 });
    expect(faultEvents(tables(w, { tickets: [parked], faults: [fault({})] }), 0, timers)).toEqual([]);
  });

  test("a wait ends when the ticket leaves the phase, or leaves and comes back", async () => {
    const w = await w0();
    const f = fault({ class: "wait-owner", raised_seq: 5 });
    const resolves = (t: Partial<TicketRow>) => faultEvents(tables(w, { tickets: [ticket(w, t)], faults: [f] }), 0, timers).length;
    expect(resolves({ phase: "owner", phase_seq: 4 })).toBe(0);
    expect(resolves({ phase: "owner", phase_seq: 6 })).toBe(1);
    expect(resolves({ phase: "queued", phase_seq: 4 })).toBe(1);
  });

  test("a ticket in idle raises no wait-approve however long it waits; the same ticket in hold does", async () => {
    const w = await w0();
    const later = 1000 + 30 * 1440 * MIN;
    expect(faultEvents(tables(w, { tickets: [ticket(w, { phase: "idle", phase_seq: 1 })] }), later, timers)).toEqual([]);
    expect(faultEvents(tables(w, { tickets: [ticket(w, { phase: "hold", phase_seq: 1 })] }), later, timers)).toEqual([
      { kind: "FaultRaised", payload: { class: "wait-approve", subject: "T1", detail: { ticket: 1 } } },
    ]);
  });

  test("halted by the owner raises nothing", async () => {
    const w = await w0();
    const factory = { ...w.state.factory, halted: true, halt_reason: "owner" as const, halt_seq: 3 };
    expect(faultEvents(tables(w, { factory }), 0, timers)).toEqual([]);
  });

  test("no-runner: a runner seen inside the window prevents it, and one seen since the raise ends it", async () => {
    const w = await w0();
    const window = timers.no_runner_s * 1000;
    const now = 10 * window;
    const job = { ...w.state.jobs[1], id: 1, ticket_id: 1, kind: "build", state: "queued", created_seq: 1 } as never;
    const runner = (seen: number | null) => [{ ...w.state.runners[1]!, last_seen_at: seen }, { ...w.state.runners[1]!, id: 2, last_seen_at: null }];
    const raise = (seen: number | null) => faultEvents(tables(w, { jobs: [job], runners: runner(seen) }), now, timers).length;
    expect(raise(null)).toBe(1);
    expect(raise(now - window)).toBe(1);
    expect(raise(now - window + 1)).toBe(0);
    const young = { ...(job as object), created_seq: now / 1000 } as never;
    expect(faultEvents(tables(w, { jobs: [young] }), now + window - 1, timers)).toEqual([]);
    const f = fault({ class: "no-runner", subject: "factory", detail: { job: 1, needs: "build:factory" }, raised_seq: 50 });
    for (const jobs of [[job], []]) {
      const ends = (seen: number) => faultEvents(tables(w, { jobs, runners: runner(seen), faults: [f] }), now, timers).length;
      expect(ends(50_000 - 1)).toBe(0);
      expect(ends(50_000)).toBe(1);
    }
  });

  test("no-runner counts only a runner that may take the job, and names the capability missing (#337)", async () => {
    const w = await w0();
    const window = timers.no_runner_s * 1000;
    const now = 10 * window;
    const devin = { ...w.state.runners[1]!, id: 2, name: "devin", can: ["build:devin"], last_seen_at: now };
    const mac = { ...w.state.runners[1]!, last_seen_at: null };
    const build = { id: 1, ticket_id: 1, kind: "build", state: "queued", created_seq: 1 } as never;
    const review = { ...(build as object), id: 2, kind: "review", seat: "claude" } as never;
    const t = ticket(w, { lane: "devin" });
    const raised = (runners: RunnerRow[], tickets = [t]) => faultEvents(tables(w, { tickets, jobs: [build, review], runners }), now, timers)
      .map((e) => e.kind === "FaultRaised" && [e.payload.subject, e.payload.detail]);
    // Some runner is seen: one alert per capability missing.
    expect(raised([mac, devin])).toEqual([["review", { job: 2, needs: "review" }]]);
    expect(raised([mac, devin], [ticket(w, {})])).toEqual([["build:factory", { job: 1, needs: "build:factory" }], ["review", { job: 2, needs: "review" }]]);
    expect(raised([{ ...mac, last_seen_at: now }, devin])).toEqual([]);
    // None is seen: one alert for the factory, as before lanes.
    expect(raised([mac, { ...devin, last_seen_at: null }])).toEqual([["factory", { job: 1, needs: "build:devin" }]]);
    // A disabled runner may still poll: it neither holds an alert back nor ends one.
    expect(raised([mac, { ...devin, enabled: false }])).toEqual([["factory", { job: 1, needs: "build:devin" }]]);
    const ends = (f: FaultRow, runners: RunnerRow[]) =>
      faultEvents(tables(w, { tickets: [t], jobs: [build, review], runners, faults: [f] }), now, timers).filter((e) => e.kind === "FaultResolved").length;
    const outage = fault({ class: "no-runner", subject: "factory", detail: { job: 1, needs: "build:devin" }, raised_seq: 50 });
    expect(ends(outage, [mac, { ...devin, enabled: false }])).toBe(0);
    expect(ends(outage, [mac, devin])).toBe(1); // any enabled runner seen: the alerts per capability follow
    // A capability's alert ends only on a runner holding it.
    const reviews = fault({ class: "no-runner", subject: "review", detail: { job: 2, needs: "review" }, raised_seq: 50 });
    expect(ends(reviews, [mac, devin])).toBe(0);
    expect(ends(reviews, [{ ...mac, last_seen_at: now }, devin])).toBe(1);
  });

  test("no-runner: a capability's alert ends once no queued job needs it, even with no runner holding it (#337)", async () => {
    const w = await w0();
    const now = 10 * timers.no_runner_s * 1000;
    const mac = { ...w.state.runners[1]!, last_seen_at: now };
    const devinOff = { ...w.state.runners[1]!, id: 2, can: ["build:devin"], enabled: false, last_seen_at: now };
    const f = fault({ class: "no-runner", subject: "build:devin", detail: { job: 1, needs: "build:devin" }, raised_seq: 50 });
    const devinJob = { id: 1, ticket_id: 1, kind: "build", state: "queued", created_seq: 1 } as never;
    const ends = (jobs: never[], lane: string) =>
      faultEvents(tables(w, { tickets: [ticket(w, { lane })], jobs, runners: [mac, devinOff], faults: [f] }), now, timers).filter((e) => e.kind === "FaultResolved").length;
    expect(ends([devinJob], "devin")).toBe(0); // still needed, nobody to take it
    expect(ends([], "devin")).toBe(1); // its ticket stopped: the job is gone
    expect(ends([devinJob], "factory")).toBe(1); // its ticket moved to lane factory
  });

  test("no-runner: a capability's alert stays open while another queued job needs it, after the job it names leaves (T119)", async () => {
    const w = await w0();
    const now = 10 * timers.no_runner_s * 1000;
    const mac = { ...w.state.runners[1]!, last_seen_at: now };
    const f = fault({ class: "no-runner", subject: "build:devin", detail: { job: 1, needs: "build:devin" }, raised_seq: 50 });
    const jobA = { id: 1, ticket_id: 1, kind: "build", state: "queued", created_seq: 1 } as never;
    const jobB = { id: 2, ticket_id: 2, kind: "build", state: "queued", created_seq: 1 } as never;
    const tickets = [ticket(w, { lane: "devin" }), ticket(w, { id: 2, lane: "devin" })];
    const ends = (jobs: never[]) =>
      faultEvents(tables(w, { tickets, jobs, runners: [mac], faults: [f] }), now, timers).filter((e) => e.kind === "FaultResolved").length;
    expect(ends([jobA, jobB])).toBe(0);
    expect(ends([jobB])).toBe(0); // job 1 left the queue; job 2 still needs build:devin
    expect(ends([])).toBe(1);
  });

  test("no-runner: an acknowledged alert for one capability does not hide another's outage (#337)", async () => {
    const w = await w0();
    const window = timers.no_runner_s * 1000;
    const now = 10 * window;
    const devin = { ...w.state.runners[1]!, id: 2, name: "devin", can: ["build:devin"], last_seen_at: null };
    const mac = { ...w.state.runners[1]!, last_seen_at: now };
    const build = { id: 1, ticket_id: 1, kind: "build", state: "queued", created_seq: 1 } as never;
    const review = { id: 2, ticket_id: 2, kind: "review", seat: "claude", state: "queued", created_seq: 1 } as never;
    const acked = fault({ class: "no-runner", subject: "build:devin", detail: { job: 1, needs: "build:devin" }, raised_seq: 50, acked_seq: 60 });
    const v = (macSeen: number | null) => tables(w, {
      tickets: [ticket(w, { lane: "devin" }), ticket(w, { id: 2 })], jobs: [build, review], runners: [{ ...mac, last_seen_at: macSeen }, devin], faults: [acked],
    });
    expect(faultEvents(v(now), now, timers)).toEqual([]); // the devin job is still blocked, its alert acknowledged
    expect(faultEvents(v(now - window), now, timers).map((e) => e.kind === "FaultRaised" && e.payload.subject)).toEqual(["factory"]);
    expect(faultEvents(v(now - window + 1), now, timers)).toEqual([]);
  });

  test("stuck: not while halted, and ended by any event of the ticket after the raise", async () => {
    const w = await w0();
    const busy = ticket(w, { phase: "ci" });
    const late = timers.stuck_s * 1000 + 2000;
    expect(faultEvents(tables(w, { tickets: [busy] }), late, timers)).toHaveLength(1);
    expect(faultEvents(tables(w, { tickets: [busy] }), late - 1, timers)).toHaveLength(0);
    expect(faultEvents(tables(w, { tickets: [ticket(w, { phase: "owner" })] }), late, timers)).toHaveLength(0);
    expect(faultEvents(tables(w, { tickets: [ticket(w, { phase: "queued" })] }), late, timers)).toHaveLength(1);
    const factory = { ...w.state.factory, halted: true, halt_reason: "owner" as const, halt_seq: 3 };
    expect(faultEvents(tables(w, { tickets: [busy], factory }), late, timers)).toHaveLength(0);
    const f = fault({ class: "stuck", raised_seq: 2 });
    expect(faultEvents(tables(w, { tickets: [busy], faults: [f] }), 0, timers)).toEqual([]);
    expect(faultEvents(tables(w, { tickets: [busy], faults: [f], lastEvent: () => ({ seq: 3, ts: 3000 }) }), 0, timers))
      .toEqual([{ kind: "FaultResolved", payload: { fault: 1 } }]);
  });

  test("stuck: a queued ticket's alarm ends when stopping another ticket gives it the merge slot", async () => {
    const w = await new World().start();
    const first = await w.create();
    const next = await w.create();
    await w.toMerge(first);
    await w.toMerge(next);
    expect(w.ticket(first).phase).toBe("merge");
    expect(w.ticket(next).phase).toBe("queued");

    w.clock.advance(timers.stuck_s * 1000);
    await w.send("FaultRaised", { class: "stuck", subject: `T${next}`, detail: { ticket: next, phase: "queued" } }, "timer");
    const fault = Object.values(w.state.faults).find((f) => f.class === "stuck" && f.subject === `T${next}`)!;
    expect(fault.resolved_seq).toBeNull();
    const stopped = await w.send("Stopped", { ticket: first });
    expect(w.ticket(next)).toMatchObject({ phase: "merge", phase_seq: stopped.seq });
    expect(w.events("Stopped").at(-1)).toMatchObject({ seq: stopped.seq, ticket_id: first });
    await w.alarm();
    expect(w.state.faults[fault.id]!.resolved_seq).not.toBeNull();
  });

  test("stuck: a ticket whose job waits in line while another job is leased is not stuck; with none leased it is (T86)", async () => {
    const w = await w0();
    const late = timers.stuck_s * 1000 + 2000;
    const busy = ticket(w, { phase: "build" });
    const job = (state: string) => ({ ...w.state.jobs[1], id: 1, ticket_id: 1, kind: "build", state, created_seq: 1 }) as never;
    const raised = (over: Partial<Tables>) => faultEvents(tables(w, { tickets: [busy], ...over }), late, timers)
      .filter((e) => e.kind === "FaultRaised" && e.payload.class === "stuck");
    expect(raised({ jobs: [job("queued")], holders: [1] })).toEqual([]);
    expect(raised({ jobs: [job("queued")], holders: [] })).toEqual([
      { kind: "FaultRaised", payload: { class: "stuck", subject: "T1", detail: { ticket: 1, phase: "build" } } },
    ]);
    // Another ticket's queued job does not hold back this one's; nor does its own job leased, or no job at all.
    expect(raised({ jobs: [{ ...(job("queued") as object), id: 2, ticket_id: 2 } as never], holders: [1] })).toHaveLength(1);
    expect(raised({ jobs: [], holders: [1] })).toHaveLength(1); // its own job leased (`jobs` holds the queued ones), no event for stuck_s
    expect(raised({ jobs: [], holders: [] })).toHaveLength(1);
    // An open stuck fault still ends on the ticket's next event, whatever the queue.
    const f = fault({ class: "stuck", raised_seq: 2 });
    expect(faultEvents(tables(w, { tickets: [busy], jobs: [job("queued")], holders: [1], faults: [f], lastEvent: () => ({ seq: 3, ts: 3000 }) }), 0, timers))
      .toEqual([{ kind: "FaultResolved", payload: { fault: 1 } }]);
  });

  test("stuck: only a lease held by a runner that may take the queued job counts as the queue moving (#337)", async () => {
    const w = await w0();
    const late = timers.stuck_s * 1000 + 2000;
    const busy = ticket(w, { phase: "build", lane: "devin" });
    const job = { id: 1, ticket_id: 1, kind: "build", state: "queued", created_seq: 1 } as never;
    const devin = { ...w.state.runners[1]!, id: 2, name: "devin", can: ["build:devin"] };
    const raised = (holders: number[]) => faultEvents(tables(w, { tickets: [busy], jobs: [job], runners: [w.state.runners[1]!, devin], holders }), late, timers)
      .filter((e) => e.kind === "FaultRaised" && e.payload.class === "stuck");
    expect(raised([1])).toHaveLength(1); // a factory runner's lease: nobody is taking the devin job
    expect(raised([2])).toEqual([]);
  });

  test("stuck: the hours of a halt do not count; the wait starts again at the latest resume, not a refused one (T264)", async () => {
    const w = await w0();
    await w.approve(1); // its build job waits for a runner
    const job = w.ticket(1).job_id;
    const stuck = () => w.events("FaultRaised").filter((e) => e.payload.class === "stuck");
    for (let i = 0; i < 2; i++) {
      await w.send("Halted", { reason: "owner", note: null });
      w.clock.advance(5 * 60 * MIN);
      await w.alarm();
      await w.send("Resumed", {});
      await w.alarm();
    }
    expect(w.ticket(1)).toMatchObject({ phase: "build", job_id: job });
    expect(stuck()).toEqual([]);
    const at = w.events("Resumed").at(-1)!.ts;
    w.clock.t = at + timers.stuck_s * 1000 - 6000;
    await w.send("Resumed", {}); // five seconds before: refused, the factory runs
    expect(w.events("Resumed").at(-1)).toMatchObject({ ts: at + timers.stuck_s * 1000 - 5000, rejected: expect.any(String) });
    w.clock.t = at + timers.stuck_s * 1000 - 1;
    await w.alarm();
    expect(stuck()).toEqual([]);
    w.clock.t = at + timers.stuck_s * 1000;
    await w.alarm();
    expect(stuck().map((e) => e.payload.subject)).toEqual(["T1"]);
  });

  test("no-runner: a paused runner is not seen, and a job only paused runners may take is the owner's wait (T283)", async () => {
    const w = await w0();
    const now = 10 * timers.no_runner_s * 1000;
    const build = { id: 1, ticket_id: 1, kind: "build", state: "queued", created_seq: 1 } as never;
    const mac = { ...w.state.runners[1]!, paused_since: 1000, last_seen_at: now };
    const silent = { ...w.state.runners[1]!, id: 2, name: "r2", last_seen_at: null };
    const raised = (runners: RunnerRow[], t = ticket(w, {})) => faultEvents(tables(w, { tickets: [t], jobs: [build], runners }), now, timers)
      .map((e) => e.kind === "FaultRaised" && e.payload.subject);
    expect(raised([mac])).toEqual([]); // paused and seen
    expect(raised([{ ...mac, last_seen_at: null }])).toEqual([]); // paused and silent
    expect(raised([mac, silent])).toEqual(["factory"]); // a silent runner beside a paused one is told of
    expect(raised([mac, { ...silent, enabled: false }])).toEqual([]);
    expect(raised([])).toEqual(["factory"]); // no runner at all
    // A lane: the factory runner seen takes no devin job; the paused devin runner is the owner's wait, a silent one beside it is not.
    const devin = { ...mac, id: 3, name: "devin", can: ["build:devin"] };
    const free = { ...w.state.runners[1]!, last_seen_at: now };
    expect(raised([free, devin], ticket(w, { lane: "devin" }))).toEqual([]);
    expect(raised([free, devin, { ...devin, id: 4, paused_since: null, last_seen_at: null }], ticket(w, { lane: "devin" }))).toEqual(["build:devin"]);
  });

  test("no-runner: an open alarm ends when its jobs become the owner's wait, and no paused runner seen ends it (T283)", async () => {
    const w = await w0();
    const now = 10 * timers.no_runner_s * 1000;
    const build = { id: 1, ticket_id: 1, kind: "build", state: "queued", created_seq: 1 } as never;
    const mac = { ...w.state.runners[1]!, paused_since: 1000, last_seen_at: now };
    const silent = { ...w.state.runners[1]!, id: 2, name: "r2", last_seen_at: null };
    const outage = fault({ class: "no-runner", subject: "factory", detail: { job: 1, needs: "build:factory" }, raised_seq: 50 });
    const ends = (f: FaultRow, runners: RunnerRow[], jobs: never[] = [build], tickets = [ticket(w, {})]) =>
      faultEvents(tables(w, { tickets, jobs, runners, faults: [f] }), now, timers).filter((e) => e.kind === "FaultResolved").length;
    expect(ends(outage, [mac])).toBe(1);
    expect(ends(outage, [mac, silent])).toBe(0);
    expect(ends(outage, [mac, { ...silent, enabled: false }])).toBe(1);
    expect(ends(outage, [mac, { ...silent, last_seen_at: now }])).toBe(1);
    expect(ends(outage, [])).toBe(0);
    expect(ends(outage, [mac], [])).toBe(0); // no job: a paused runner seen does not end it
    // A capability's.
    const lane = [ticket(w, { lane: "devin" })];
    const devin = { ...mac, id: 3, name: "devin", can: ["build:devin"] };
    const devinFree = { ...devin, id: 4, paused_since: null, last_seen_at: null };
    const free = { ...w.state.runners[1]!, last_seen_at: now };
    const devinOut = fault({ class: "no-runner", subject: "build:devin", detail: { job: 1, needs: "build:devin" }, raised_seq: 50 });
    expect(ends(devinOut, [free, devin], [build], lane)).toBe(1);
    expect(ends(devinOut, [free, devin, devinFree], [build], lane)).toBe(0); // the paused one seen does not end it
    expect(ends(devinOut, [free, devin, { ...devinFree, last_seen_at: now }], [build], lane)).toBe(1);
    // Of two reviews, one only the paused runner may take (the other built it), the other taken by a runner seen: it ends.
    const reviews = fault({ class: "no-runner", subject: "review", detail: { job: 1, needs: "review" }, raised_seq: 50 });
    const review = (id: number) => ({ id, ticket_id: id, kind: "review", seat: "claude", state: "queued", created_seq: 1 }) as never;
    const built = [ticket(w, { built_by: 2 }), ticket(w, { id: 2, built_by: 1 })];
    expect(ends(reviews, [mac, { ...silent, last_seen_at: now }], [review(1), review(2)], built)).toBe(1);
    expect(ends(reviews, [mac, silent], [review(1), review(2)], built)).toBe(0);
  });

  test("stuck: a ticket whose queued job only paused runners may take is not stuck (T283)", async () => {
    const w = await w0();
    const late = timers.stuck_s * 1000 + 2000;
    const busy = ticket(w, { phase: "build" });
    const job = { id: 1, ticket_id: 1, kind: "build", state: "queued", created_seq: 1 } as never;
    const paused = { ...w.state.runners[1]!, paused_since: 1000 };
    const free = { ...w.state.runners[1]!, id: 2, name: "r2" };
    const raised = (runners: RunnerRow[], jobs: never[] = [job]) => faultEvents(tables(w, { tickets: [busy], jobs, runners }), late, timers)
      .filter((e) => e.kind === "FaultRaised" && e.payload.class === "stuck").length;
    expect(raised([paused])).toBe(0);
    expect(raised([paused, free])).toBe(1);
    expect(raised([paused], [])).toBe(1); // no queued job
  });

  test("the hours of a pause raise no alarm; the wait for stuck starts again at the unpause (T283)", async () => {
    const w = await w0();
    await w.approve(1); // its build job waits for the only runner
    const raised = (cls: FaultClass) => w.events("FaultRaised").filter((e) => e.payload.class === cls);
    await w.send("PauseSet", { runner: 1, paused: true });
    w.clock.advance(5 * 60 * MIN);
    await w.alarm();
    expect(raised("stuck")).toEqual([]);
    expect(raised("no-runner")).toEqual([]);
    expect(await w.send("PauseSet", { runner: 1, paused: false })).toMatchObject({ rejected: null });
    const at = w.events("PauseSet").at(-1)!.ts;
    w.clock.t = at + timers.stuck_s * 1000 - 1;
    await w.alarm();
    expect(raised("stuck")).toEqual([]);
    w.clock.t = at + timers.stuck_s * 1000;
    await w.alarm();
    expect(raised("stuck").map((e) => e.payload.subject)).toEqual(["T1"]);
  });

  test("stuck: an open alarm ends at its runner's pause and comes back stuck_s after the unpause (T298)", async () => {
    const w = await w0();
    await w.approve(1); // its build job waits for the only runner, which takes nothing
    const stuck = () => Object.values(w.state.faults).filter((f) => f.class === "stuck");
    w.clock.advance(timers.stuck_s * 1000);
    await w.alarm();
    expect(stuck().map((f) => [f.subject, f.resolved_seq])).toEqual([["T1", null]]);
    await w.send("PauseSet", { runner: 1, paused: true });
    await w.alarm();
    expect(stuck().map((f) => f.resolved_seq)).toEqual([expect.any(Number)]);
    w.clock.advance(5 * 60 * MIN);
    await w.send("PauseSet", { runner: 1, paused: false });
    const at = w.events("PauseSet").at(-1)!.ts;
    w.clock.t = at + timers.stuck_s * 1000 - 1;
    await w.alarm();
    expect(stuck().filter((f) => f.resolved_seq === null)).toEqual([]);
    w.clock.t = at + timers.stuck_s * 1000;
    await w.alarm();
    expect(stuck().filter((f) => f.resolved_seq === null).map((f) => f.subject)).toEqual(["T1"]);
  });

  test("stuck: only an unpause of a runner that may take the job starts the hour again, and no pause does (T298)", async () => {
    const w = await new World().start(2); // two runners for the ticket's lane
    await w.send("RunnerRegistered", { name: "devin", token_hash: credentialHash(3), can: ["build:devin"] });
    const devin = Object.values(w.state.runners).find((r) => r.name === "devin")!.id;
    await w.send("PauseSet", { runner: devin, paused: true });
    await w.create();
    await w.approve(1); // its build job waits
    const since = w.clock.now();
    const open = () => Object.values(w.state.faults).filter((f) => f.class === "stuck" && f.resolved_seq === null).map((f) => f.subject);
    w.clock.advance(50 * MIN);
    await w.send("PauseSet", { runner: devin, paused: false });
    await w.send("PauseSet", { runner: 2, paused: true });
    w.clock.t = since + timers.stuck_s * 1000 - 1;
    await w.alarm();
    expect(open()).toEqual([]);
    w.clock.t = since + timers.stuck_s * 1000;
    await w.alarm();
    expect(open()).toEqual(["T1"]);
    w.clock.advance(MIN);
    await w.alarm();
    expect(open()).toEqual(["T1"]);
  });

  test("stuck: a paused runner that holds a job is no moving queue (T298)", async () => {
    const w = await w0();
    const late = timers.stuck_s * 1000 + 2000;
    const busy = ticket(w, { phase: "build" });
    const job = { id: 1, ticket_id: 1, kind: "build", state: "queued", created_seq: 1 } as never;
    const holder = { ...w.state.runners[1]! };
    const free = { ...w.state.runners[1]!, id: 2, name: "r2" };
    const raised = (runners: RunnerRow[]) => faultEvents(tables(w, { tickets: [busy], jobs: [job], runners, holders: [1] }), late, timers)
      .filter((e) => e.kind === "FaultRaised" && e.payload.class === "stuck").length;
    expect(raised([holder, free])).toBe(0);
    expect(raised([{ ...holder, paused_since: 1000 }, free])).toBe(1);
  });

  test("model-account ends when that runner is no longer limited", async () => {
    const w = await w0();
    const f = fault({ class: "model-account", subject: "R1" });
    const limited = (l: boolean) => [{ ...w.state.runners[1]!, limited: l }, { ...w.state.runners[1]!, id: 2, limited: true }];
    expect(faultEvents(tables(w, { runners: limited(true), faults: [f] }), 0, timers).map((e) => e.kind)).toEqual(["FaultRaised"]);
    expect(faultEvents(tables(w, { runners: limited(false), faults: [f] }), 0, timers).map((e) => e.kind)).toEqual(["FaultResolved", "FaultRaised"]);
  });

  test("a failed effect whose EffectFailed was not recorded is not raised again once its fault is resolved", async () => {
    const w = await w0();
    const e = { id: 1, kind: "PostStatus", state: "failed", ticket_id: null, payload: {}, attempts: 5, due: 0, error: "call-failed", created_seq: 4, result_seq: null } as never;
    const resolved = fault({ class: "effect-failed", subject: "effect:1", raised_seq: 8, acked_seq: 9, resolved_seq: 10 });
    expect(faultEvents(tables(w, { effects: [e], faults: [resolved] }), 0, timers)).toEqual([]);
    // A Notify, whose subject is shared: a fault resolved before this one failed does not cover it.
    const n = { ...(e as object), kind: "Notify", created_seq: 20 } as never;
    const older = fault({ class: "effect-failed", subject: "effect:Notify", raised_seq: 10, acked_seq: 11, resolved_seq: 12 });
    expect(faultEvents(tables(w, { effects: [n], faults: [older] }), 0, timers).map((x) => x.kind)).toEqual(["FaultRaised"]);
  });

  test("effect-failed: only failed effects; a failed Notify shares one subject", async () => {
    const w = await w0();
    const e = (id: number, kind: string, state: string) => ({ id, kind, state, ticket_id: null, payload: {}, attempts: 5, due: 0, error: "call-failed", created_seq: 1, result_seq: 9 }) as never;
    const subjects = (effects: never[], faults: FaultRow[] = []) =>
      faultEvents(tables(w, { effects, faults }), 0, timers).map((x) => (x.payload as { subject: string }).subject);
    expect(subjects([e(1, "PostStatus", "failed"), e(2, "Notify", "failed"), e(3, "Notify", "failed"), e(4, "RerunCi", "done")]))
      .toEqual(["effect:1", "effect:Notify"]);
    expect(subjects([e(2, "Notify", "failed")], [fault({ class: "effect-failed", subject: "effect:Notify", raised_seq: 10, acked_seq: 11, resolved_seq: 12 })])).toEqual([]);
  });

  test("model-account carries the runner's latest account note, bounds length, avoids duplicates, and rebuilds identically (#117)", async () => {
    const w = await new World().start(2);
    await w.send("MainObserved", w.github.main, "github");
    const t1 = await w.create();
    const t2 = await w.create();
    await w.approve(t1);
    await w.approve(t2);
    const tok1 = await w.lease(t1, 1);
    const tok2 = await w.lease(t2, 1);
    const note1 = "Usage limit reached. Your limit will reset at 7pm (UTC).";
    await w.send("JobReported", {
      job: w.ticket(t1).job_id!, token: tok1, runner: 1,
      result: { pushed: null, pr_number: null, failed_step: "account", note: note1, usage: null, leak: false },
      observation: null, diff: null,
    }, "runner:1");
    await w.send("RunnerLimited", { runner: 1 }, "runner:1");
    await w.alarm();

    const open1 = Object.values(w.state.faults).filter((f) => f.class === "model-account" && f.resolved_seq === null);
    expect(open1).toHaveLength(1);
    expect(open1[0]).toMatchObject({ class: "model-account", subject: "R1", detail: { runner: 1, note: note1 } });

    // A second accepted account result from the SAME runner while its fault is open leaves one fault with detail unchanged.
    await w.send("JobReported", {
      job: w.ticket(t2).job_id!, token: tok2, runner: 1,
      result: { pushed: null, pr_number: null, failed_step: "account", note: "second note from R1", usage: null, leak: false },
      observation: null, diff: null,
    }, "runner:1");
    await w.alarm();
    const afterSecond = Object.values(w.state.faults).filter((f) => f.class === "model-account" && f.subject === "R1");
    expect(afterSecond).toHaveLength(1);
    expect(afterSecond[0]!.detail).toEqual({ runner: 1, note: note1 });

    // After R1 recovers and hits a new account limit with a note over the bound, the new fault carries the truncated note.
    await w.send("RunnerRecovered", { runner: 1 }, "runner:1");
    await w.alarm();
    expect(w.state.faults[open1[0]!.id]!.resolved_seq).not.toBe(null);

    const t3 = await w.create();
    await w.approve(t3);
    const tok3 = await w.lease(t3, 1);
    const longNote = "x".repeat(MODEL_ACCOUNT_NOTE_MAX + 123);
    await w.send("JobReported", {
      job: w.ticket(t3).job_id!, token: tok3, runner: 1,
      result: { pushed: null, pr_number: null, failed_step: "account", note: longNote, usage: null, leak: false },
      observation: null, diff: null,
    }, "runner:1");
    await w.send("RunnerLimited", { runner: 1 }, "runner:1");
    await w.alarm();

    const open2 = Object.values(w.state.faults).filter((f) => f.class === "model-account" && f.subject === "R1" && f.resolved_seq === null);
    expect(open2).toHaveLength(1);
    expect(open2[0]!.detail).toEqual({ runner: 1, note: "x".repeat(MODEL_ACCOUNT_NOTE_MAX) });

    // Surrogate pair at the boundary is not split in half.
    const withPair = "a".repeat(MODEL_ACCOUNT_NOTE_MAX - 1) + "\u{1F600}tail";
    expect(boundAccountNote(withPair)).toBe("a".repeat(MODEL_ACCOUNT_NOTE_MAX - 1));

    // Rebuild from the event log produces the exact same fault rows.
    const fresh = memory();
    const fInit = new Factory(fresh, { schema: SCHEMA, env: ENV, github: w.github, alerts: w.alerts, clock: w.clock, config_hash: w.state.factory.config_hash }, () => Promise.resolve());
    await fInit.start();
    rebuild(w.db, fresh, ENV);
    expect(dump(fresh)).toBe(dump(w.db));
  });

  test("model-account note comes only from the current episode and accepted account reports of that runner (#137)", async () => {
    const w = await new World().start(2);
    await w.send("MainObserved", w.github.main, "github");

    // 1. Accepted account report in episode 1 -> fault carries note.
    const t1 = await w.create();
    await w.approve(t1);
    const tok1 = await w.lease(t1, 1);
    await w.send("JobReported", {
      job: w.ticket(t1).job_id!, token: tok1, runner: 1,
      result: { pushed: null, pr_number: null, failed_step: "account", note: "resets Monday 7pm", usage: null, leak: false },
      observation: null, diff: null,
    }, "runner:1");
    await w.send("RunnerLimited", { runner: 1 }, "runner:1");
    await w.alarm();
    const ep1 = Object.values(w.state.faults).find((f) => f.class === "model-account" && f.subject === "R1" && f.resolved_seq === null)!;
    expect(ep1.detail).toEqual({ runner: 1, note: "resets Monday 7pm" });

    // Recover, then hit a new limit episode with NO new accepted report -> must NOT reuse episode 1's note.
    await w.send("RunnerRecovered", { runner: 1 }, "runner:1");
    await w.alarm();
    expect(w.state.faults[ep1.id]!.resolved_seq).not.toBe(null);

    await w.send("RunnerLimited", { runner: 1 }, "runner:1");
    await w.alarm();
    const ep2 = Object.values(w.state.faults).find((f) => f.class === "model-account" && f.subject === "R1" && f.resolved_seq === null)!;
    expect(ep2.detail).toEqual({ runner: 1 });

    // 2. Refused (stale-token) account report in episode 3 must NOT populate the note.
    await w.send("RunnerRecovered", { runner: 1 }, "runner:1");
    await w.alarm();
    const t2 = await w.create();
    await w.approve(t2);
    const tok2 = await w.lease(t2, 1);
    const job2 = w.ticket(t2).job_id!;
    await w.send("JobReported", {
      job: job2, token: tok2 + 999, runner: 1,
      result: { pushed: null, pr_number: null, failed_step: "account", note: "stale-token note", usage: null, leak: false },
      observation: null, diff: null,
    }, "runner:1");
    await w.send("RunnerLimited", { runner: 1 }, "runner:1");
    await w.alarm();
    const ep3 = Object.values(w.state.faults).find((f) => f.class === "model-account" && f.subject === "R1" && f.resolved_seq === null)!;
    expect(ep3.detail).toEqual({ runner: 1 });

    // Finish job2 cleanly, recover R1.
    await w.send("JobReported", {
      job: job2, token: tok2, runner: 1,
      result: { pushed: null, pr_number: null, failed_step: "model", note: "non-account error", usage: null, leak: false },
      observation: null, diff: null,
    }, "runner:1");
    await w.send("RunnerRecovered", { runner: 1 }, "runner:1");
    await w.alarm();

    // 3. Another runner's (R2) accepted account report must NOT leak into R1's fault.
    const t3 = await w.create();
    await w.approve(t3);
    const tok3 = await w.lease(t3, 2);
    await w.send("JobReported", {
      job: w.ticket(t3).job_id!, token: tok3, runner: 2,
      result: { pushed: null, pr_number: null, failed_step: "account", note: "runner 2 reset time", usage: null, leak: false },
      observation: null, diff: null,
    }, "runner:2");
    await w.send("RunnerLimited", { runner: 1 }, "runner:1");
    await w.alarm();
    const ep4 = Object.values(w.state.faults).find((f) => f.class === "model-account" && f.subject === "R1" && f.resolved_seq === null)!;
    expect(ep4.detail).toEqual({ runner: 1 });

    // 4. Same runner: accepted account report followed by a later accepted non-account report in the same episode
    //    must still pick the account report's note (not the non-account report's note).
    await w.send("RunnerRecovered", { runner: 1 }, "runner:1");
    await w.alarm();
    const t4 = await w.create();
    await w.approve(t4);
    const tok4 = await w.lease(t4, 1);
    await w.send("JobReported", {
      job: w.ticket(t4).job_id!, token: tok4, runner: 1,
      result: { pushed: null, pr_number: null, failed_step: "account", note: "real episode 5 note", usage: null, leak: false },
      observation: null, diff: null,
    }, "runner:1");
    const tok5 = await w.lease(t4, 1);
    await w.send("JobReported", {
      job: w.ticket(t4).job_id!, token: tok5, runner: 1,
      result: { pushed: null, pr_number: null, failed_step: "model", note: "later non-account crash", usage: null, leak: false },
      observation: null, diff: null,
    }, "runner:1");
    await w.send("RunnerLimited", { runner: 1 }, "runner:1");
    await w.alarm();
    const ep5 = Object.values(w.state.faults).find((f) => f.class === "model-account" && f.subject === "R1" && f.resolved_seq === null)!;
    expect(ep5.detail).toEqual({ runner: 1, note: "real episode 5 note" });

    // 5. Another runner's (R2) accepted RunnerRecovered between R1's account report and R1's limit keeps R1's note (#168).
    await w.send("RunnerRecovered", { runner: 1 }, "runner:1");
    await w.alarm();
    await w.send("RunnerLimited", { runner: 2 }, "runner:2");
    const t5 = await w.create();
    await w.approve(t5);
    const tok6 = await w.lease(t5, 1);
    await w.send("JobReported", {
      job: w.ticket(t5).job_id!, token: tok6, runner: 1,
      result: { pushed: null, pr_number: null, failed_step: "account", note: "kept past R2 recovery", usage: null, leak: false },
      observation: null, diff: null,
    }, "runner:1");
    await w.send("RunnerRecovered", { runner: 2 }, "runner:2");
    await w.send("RunnerLimited", { runner: 1 }, "runner:1");
    await w.alarm();
    const ep6 = Object.values(w.state.faults).find((f) => f.class === "model-account" && f.subject === "R1" && f.resolved_seq === null)!;
    expect(ep6.detail).toEqual({ runner: 1, note: "kept past R2 recovery" });

    // 6. A refused RunnerRecovered on R1 between R1's account report and R1's limit keeps R1's note (#168).
    await w.send("RunnerRecovered", { runner: 1 }, "runner:1");
    await w.alarm();
    const t6 = await w.create();
    await w.approve(t6);
    const tok7 = await w.lease(t6, 1);
    await w.send("JobReported", {
      job: w.ticket(t6).job_id!, token: tok7, runner: 1,
      result: { pushed: null, pr_number: null, failed_step: "account", note: "kept past refused recovery", usage: null, leak: false },
      observation: null, diff: null,
    }, "runner:1");
    // R1 is not limited yet, so RunnerRecovered is rejected.
    const refused = await w.send("RunnerRecovered", { runner: 1 }, "runner:1");
    expect(refused.rejected).not.toBeNull();
    await w.send("RunnerLimited", { runner: 1 }, "runner:1");
    await w.alarm();
    const ep7 = Object.values(w.state.faults).find((f) => f.class === "model-account" && f.subject === "R1" && f.resolved_seq === null)!;
    expect(ep7.detail).toEqual({ runner: 1, note: "kept past refused recovery" });
  });

  test("design §3.12 fault-class table matches FAULT_CLASSES (#177)", () => {
    const doc = readFileSync(new URL("../research/v2-tech-design.md", import.meta.url), "utf8");
    const start = doc.indexOf("\n### 3.12 Fault");
    const end = doc.indexOf("\n### 3.13 ", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const section = doc.slice(start, end);
    const tableMatch = /\| Class \| Raised when \| Resolved when \|\n\|---\|---\|---\|\n((?:\|.*\n)+)/.exec(section);
    expect(tableMatch).not.toBeNull();
    const docClasses = tableMatch![1]!.trim().split("\n").map((line) => {
      const m = /^\|\s*`([^`]+)`\s*\|/.exec(line);
      if (!m) throw new Error(`unexpected §3.12 fault table row: ${line}`);
      return m[1]!;
    });
    // The document gains nothing since the owner's rule of 2026-12-24 (#406): a class added after it is named here, and
    // its meaning is the comment beside its condition in server/faults.ts.
    const since = ["doctor", "no-review", "after", "flaky-test"];
    expect([...docClasses, ...since]).toEqual([...FAULT_CLASSES]);
  });

});

test("the after alarm is not raised and ends at the next sweep", async () => {
  const w = await new World().start(1);
  const raised = () => w.events("FaultRaised").filter((e) => e.payload.class === "after");
  const open = () => Object.values(w.state.faults).filter((f) => f.class === "after" && f.resolved_seq === null);
  const first = await w.create();
  const { rejected } = await w.send("TicketCreated", { title: "dependent", body: "b", after: [first] });
  expect(rejected).toBeNull();
  await w.approve(first + 1);
  await w.alarm();
  expect(raised()).toEqual([]);
  await w.send("FaultRaised", { class: "after", subject: `T${first + 1}`, detail: {} });
  expect(open()).toHaveLength(1);
  await w.alarm();
  expect(open()).toEqual([]);
  expect(raised()).toHaveLength(1);
});

// T206: a seat outside's job is the reviewer's to answer, not a runner's. No runner takes it, so `no-runner` and `stuck`
// pass over it; `no-review` alone speaks for it once it has waited OUTSIDE_WAIT_MS.
describe("no-review", () => {
  // `n` tickets in review, each for `seats`, the seat outside keyed; the jobs of the seat outside made a minute apart.
  async function waiting(n: number, seats: ("claude" | "instinct")[] = ["instinct"]): Promise<{ w: World; at: Ts[] }> {
    const w = await new World().start();
    expect((await w.send("RunnerRegistered", { name: "instinct", token_hash: "e".repeat(64), can: ["review:instinct"] })).rejected).toBeNull();
    if (seats.join() !== w.state.factory.seats.join()) expect((await w.send("SeatsSet", { seats })).rejected).toBeNull();
    const at: Ts[] = [];
    for (let i = 0; i < n; i++) {
      const t = await w.create();
      await w.approve(t);
      await w.lease(t);
      await w.push(t);
      await w.ciPass(t);
      expect(w.ticket(t)).toMatchObject({ phase: "review", rev_open: seats });
      at.push(w.clock.now());
      w.clock.advance(MIN);
    }
    return { w, at };
  }
  const key = (w: World) => Object.values(w.state.runners).find((r) => r.name === "instinct")!.id;
  const outsideJobs = (w: World) => Object.values(w.state.jobs).filter((j) => j.seat === "instinct" && j.state === "queued");
  const open = (w: World, cls: FaultClass) => Object.values(w.state.faults).filter((f) => f.class === cls && f.resolved_seq === null);
  const raised = (w: World, cls: FaultClass) => w.events("FaultRaised").filter((e) => e.payload.class === cls);
  async function answer(w: World, ticket: TicketId): Promise<void> {
    const j = outsideJobs(w).find((x) => x.ticket_id === ticket)!;
    const r = await w.send("SeatReported", { runner: key(w), job: j.id, head: w.ticket(ticket).head_sha!, verdict: "approve", findings: [], diff: null }, `runner:${key(w)}`);
    expect(r.rejected).toBeNull();
  }

  test("at 19:59 nothing, at 20 minutes one alarm for the seat, however many tickets wait", async () => {
    expect(OUTSIDE_WAIT_MS).toBe(20 * MIN);
    const { w, at } = await waiting(3);
    const [first] = outsideJobs(w);
    w.clock.t = at[0]! + OUTSIDE_WAIT_MS - 1;
    await w.alarm();
    expect(raised(w, "no-review")).toEqual([]);
    w.clock.t = at[0]! + OUTSIDE_WAIT_MS;
    await w.alarm();
    expect(raised(w, "no-review").map((e) => e.payload)).toEqual([
      { class: "no-review", subject: "review:instinct", detail: { seat: "instinct", job: first!.id, ticket: 1, waiting: 1 } },
    ]);
    // The others come to wait as long: the same alarm, still one.
    w.clock.t = at[2]! + OUTSIDE_WAIT_MS;
    await w.alarm();
    expect(raised(w, "no-review")).toHaveLength(1);
    expect(open(w, "no-review")).toHaveLength(1);
    // Nothing parks and nothing is tried again: the tickets wait in review.
    expect([1, 2, 3].map((t) => w.ticket(t).phase)).toEqual(["review", "review", "review"]);
    expect(outsideJobs(w)).toHaveLength(3);
  });

  test("the last key of a required outside seat can be disabled, and its job still raises no-review", async () => {
    const { w, at } = await waiting(1, ["claude", "instinct"]);
    await leaseClaude(w, 1);
    await w.review(1);
    expect(w.ticket(1)).toMatchObject({ phase: "review", rev_yes: ["claude"], rev_open: ["instinct"] });
    const [job] = outsideJobs(w);
    const runner = key(w);

    expect((await w.send("RunnerDisabled", { runner })).rejected).toBeNull();
    expect(w.state.runners[runner]!.enabled).toBe(false);
    expect(w.state.factory.seats).toEqual(["claude", "instinct"]);

    w.clock.t = at[0]! + OUTSIDE_WAIT_MS - 1;
    await w.alarm();
    expect(raised(w, "no-review")).toEqual([]);
    w.clock.t = at[0]! + OUTSIDE_WAIT_MS;
    await w.alarm();
    expect(raised(w, "no-review").map((e) => e.payload)).toEqual([
      { class: "no-review", subject: "review:instinct", detail: { seat: "instinct", job: job!.id, ticket: 1, waiting: 1 } },
    ]);
    expect(w.ticket(1)).toMatchObject({ phase: "review", job_id: job!.id, rev_open: ["instinct"] });

    expect((await w.send("SeatsSet", { seats: ["claude"] })).rejected).toBeNull();
    expect(w.ticket(1).phase).toBe("merge");
  });

  test("three tickets waiting at once: one alarm, with the oldest job's ticket and the three", async () => {
    const { w, at } = await waiting(3);
    const [first] = outsideJobs(w);
    w.clock.t = at[2]! + OUTSIDE_WAIT_MS;
    await w.alarm();
    expect(raised(w, "no-review").map((e) => e.payload)).toEqual([
      { class: "no-review", subject: "review:instinct", detail: { seat: "instinct", job: first!.id, ticket: 1, waiting: 3 } },
    ]);
  });

  test("it ends when every job that waited so long is answered", async () => {
    const { w, at } = await waiting(2);
    w.clock.t = at[1]! + OUTSIDE_WAIT_MS;
    await w.alarm();
    const [f] = open(w, "no-review");
    expect(f!.detail).toMatchObject({ ticket: 1, waiting: 2 });
    await answer(w, 1);
    await w.alarm();
    expect(w.state.faults[f!.id]!.resolved_seq).toBeNull(); // T2's job still waits
    await answer(w, 2);
    await w.alarm();
    expect(w.state.faults[f!.id]!.resolved_seq).not.toBeNull();
    expect(raised(w, "no-review")).toHaveLength(1);
  });

  test("it ends when the seat is turned off, which calls the jobs off", async () => {
    const { w, at } = await waiting(2);
    w.clock.t = at[0]! + OUTSIDE_WAIT_MS;
    await w.alarm();
    const [f] = open(w, "no-review");
    expect((await w.send("SeatsSet", { seats: ["claude"] })).rejected).toBeNull();
    expect(outsideJobs(w)).toEqual([]);
    await w.alarm();
    expect(w.state.faults[f!.id]!.resolved_seq).not.toBeNull();
  });

  test("it is not raised for a ticket that was stopped", async () => {
    const { w, at } = await waiting(1);
    expect((await w.send("Stopped", { ticket: 1 })).rejected).toBeNull();
    w.clock.t = at[0]! + OUTSIDE_WAIT_MS;
    await w.alarm();
    expect(raised(w, "no-review")).toEqual([]);
  });

  test("neither no-runner nor stuck beside it, after two hours too", async () => {
    const { w, at } = await waiting(2);
    for (const after of [timers.no_runner_s * 1000, OUTSIDE_WAIT_MS, timers.stuck_s * 1000, 2 * 60 * MIN]) {
      w.clock.t = at[1]! + after;
      await w.alarm();
    }
    expect(raised(w, "no-review")).toHaveLength(1);
    expect(raised(w, "no-runner")).toEqual([]);
    expect(raised(w, "stuck")).toEqual([]);
  });

  test("turning off the only outside seat moves both waiting tickets without raising stuck", async () => {
    const { w } = await waiting(2, ["claude", "instinct"]);
    for (const ticket of [1, 2]) {
      await leaseClaude(w, ticket);
      await w.review(ticket);
    }
    expect((await w.send("SeatsSet", { seats: ["instinct"] })).rejected).toBeNull();
    expect([w.ticket(1).rev_open, w.ticket(2).rev_open]).toEqual([["instinct"], ["instinct"]]);
    w.clock.advance(5 * 60 * MIN);
    const changed = await w.send("SeatsSet", { seats: ["claude"] });
    expect(changed.rejected).toBeNull();
    expect([w.ticket(1).phase_seq, w.ticket(2).phase_seq]).toEqual([changed.seq, changed.seq]);
    await w.alarm();
    expect(raised(w, "stuck")).toEqual([]);
  });

  test("adding Claude's seat starts a new stuck wait for both tickets without changing their phase", async () => {
    const { w } = await waiting(2);
    const phases = [w.ticket(1).phase_seq, w.ticket(2).phase_seq];
    w.clock.advance(5 * 60 * MIN);
    const changed = await w.send("SeatsSet", { seats: ["claude", "instinct"] });
    expect(changed.rejected).toBeNull();
    expect([w.ticket(1).phase_seq, w.ticket(2).phase_seq]).toEqual(phases);
    expect(Object.values(w.state.jobs).filter((j) => j.seat === "claude" && j.state === "queued")
      .map((j) => [j.ticket_id, j.created_seq])).toEqual([[1, changed.seq], [2, changed.seq]]);
    await w.alarm();
    expect(raised(w, "stuck")).toEqual([]);

    w.clock.advance(2 * 60 * MIN);
    await w.alarm();
    expect(open(w, "stuck").map((f) => f.subject)).toEqual(["T1", "T2"]);
  });

  test("beside the seat outside's job, Claude's that no runner takes still raises no-runner, and it names that job", async () => {
    const { w, at } = await waiting(1, ["claude", "instinct"]);
    const claude = Object.values(w.state.jobs).find((j) => j.seat === "claude" && j.state === "queued")!;
    w.clock.t = at[0]! + timers.no_runner_s * 1000;
    await w.alarm();
    expect(raised(w, "no-runner").map((e) => e.payload)).toEqual([
      { class: "no-runner", subject: "factory", detail: { job: claude.id, needs: "review" } },
    ]);
    w.clock.t = at[0]! + OUTSIDE_WAIT_MS;
    await w.alarm();
    expect(open(w, "no-review").map((f) => f.subject)).toEqual(["review:instinct"]);
  });

  // Claude's queued job of the ticket leased by runner 1: its verdict is taken only inside the lease.
  async function leaseClaude(w: World, ticket: TicketId): Promise<void> {
    const j = Object.values(w.state.jobs).find((x) => x.ticket_id === ticket && x.seat === "claude" && x.state === "queued")!;
    const runner = await w.reviewer(ticket);
    const lease = { job: j.id, runner, token: w.state.factory.next_token, head_at_lease: w.ticket(ticket).head_sha, main_sha: w.state.factory.main_sha };
    expect((await w.send("LeaseGranted", lease, `runner:${runner}`)).rejected).toBeNull();
  }
  async function otherPush(w: World, ticket: TicketId): Promise<void> {
    const head = sha("moved");
    await w.send("PrObserved", w.sync(ticket, { head_sha: head, diff_fp: fp("moved"), ci: { sha: head, state: "pending", runs: [] } }), "github");
  }

  test("a push while both reviews are open ends the wait for good; after Claude's verdict and CI, the new job is timed from its making", async () => {
    for (const pushAt of [OUTSIDE_WAIT_MS - MIN, OUTSIDE_WAIT_MS + MIN]) {
      const { w, at } = await waiting(1, ["claude", "instinct"]);
      const [stale] = outsideJobs(w);
      if (pushAt > OUTSIDE_WAIT_MS) {
        w.clock.t = at[0]! + OUTSIDE_WAIT_MS;
        await w.alarm();
        expect(open(w, "no-review")).toHaveLength(1);
      }
      w.clock.t = at[0]! + pushAt;
      await leaseClaude(w, 1);
      await otherPush(w, 1);
      // The seat outside's job stays queued, but no answer to it can be taken any more.
      expect(w.ticket(1)).toMatchObject({ phase: "review", rev_open: ["claude", "instinct"], rev_fresh: [] });
      expect(w.state.jobs[stale!.id]!.state).toBe("queued");
      for (const after of [0, MIN / 2]) { // inside the lease of Claude's job
        w.clock.t = Math.max(w.clock.now(), at[0]! + OUTSIDE_WAIT_MS + after);
        await w.alarm();
        expect(open(w, "no-review")).toEqual([]);
      }
      await w.review(1); // of the old head: back to CI, and the seat outside's job is called off
      expect(w.ticket(1).phase).toBe("ci");
      expect(outsideJobs(w)).toEqual([]);
      await w.ciPass(1);
      expect(w.ticket(1)).toMatchObject({ phase: "review", rev_fresh: ["claude", "instinct"] });
      const [fresh] = outsideJobs(w);
      const made = w.clock.now();
      w.clock.t = made + OUTSIDE_WAIT_MS - 1;
      await w.alarm();
      expect(open(w, "no-review")).toEqual([]);
      w.clock.t = made + OUTSIDE_WAIT_MS;
      await w.alarm();
      expect(open(w, "no-review").map((f) => f.detail)).toEqual([{ seat: "instinct", job: fresh!.id, ticket: 1, waiting: 1 }]);
    }
  });

  test("a seat turned on late in a review: 20 minutes from its job, not from the review", async () => {
    const { w, at } = await waiting(1, ["claude"]);
    w.clock.t = at[0]! + 30 * MIN;
    expect((await w.send("SeatsSet", { seats: ["claude", "instinct"] })).rejected).toBeNull();
    expect(w.ticket(1)).toMatchObject({ phase: "review", rev_open: ["claude", "instinct"] });
    const [job] = outsideJobs(w);
    const made = w.clock.now();
    w.clock.t = made + OUTSIDE_WAIT_MS - 1;
    await w.alarm();
    expect(open(w, "no-review")).toEqual([]);
    w.clock.t = made + OUTSIDE_WAIT_MS;
    await w.alarm();
    expect(open(w, "no-review").map((f) => f.detail)).toEqual([{ seat: "instinct", job: job!.id, ticket: 1, waiting: 1 }]);
  });

  test("stuck after two hours in review with claude alone in rev_open", async () => {
    const { w, at } = await waiting(1, ["claude", "instinct"]);
    await answer(w, 1);
    expect(w.ticket(1)).toMatchObject({ phase: "review", rev_open: ["claude"] });
    w.clock.t = at[0]! + 2 * 60 * MIN;
    await w.alarm();
    expect(open(w, "stuck").map((f) => f.subject)).toEqual(["T1"]);
  });

  test("stuck after two hours in review with claude beside instinct, and no-review beside it", async () => {
    const { w, at } = await waiting(1, ["claude", "instinct"]);
    w.clock.t = at[0]! + 2 * 60 * MIN;
    await w.alarm();
    expect(open(w, "stuck").map((f) => f.subject)).toEqual(["T1"]);
    expect(open(w, "no-review").map((f) => f.subject)).toEqual(["review:instinct"]);
  });

  test("an open no-runner for review:instinct ends, though the seat outside's job is queued", async () => {
    const { w } = await waiting(1);
    const [job] = outsideJobs(w);
    const r = await w.send("FaultRaised", { class: "no-runner", subject: "review:instinct", detail: { job: job!.id, needs: "review:instinct" } }, "timer");
    expect(r.rejected).toBeNull();
    const [f] = open(w, "no-runner");
    await w.alarm();
    expect(outsideJobs(w)).toHaveLength(1);
    expect(w.state.faults[f!.id]!.resolved_seq).not.toBeNull();
  });

  test("its advice: wait, ask the reviewer, or stop requiring the seat", () => {
    const action = faultAction({ class: "no-review", detail: { seat: "instinct", job: 4, ticket: 2, waiting: 1 } })!;
    expect(action).toContain("has not answered for 20 minutes. When this alarm was raised, 1 review waited, the oldest job J4 for T2. Nothing parks");
    for (const words of ["Wait", "ask the reviewer", "stop requiring the seat instinct, which lets the waiting tickets go on at once"]) expect(action).toContain(words);
  });
});

// #201: a ticket at the owner whose diff no reading could vouch for. Its readings are unverified (no fingerprint,
// the owner lane held), so no approval can match them: the owner is told, with the reason, once a grace has passed.
describe("a diff no reading could vouch for", () => {
  // T1 reviewed off the owner's paths, then read with no fingerprint: held at the owner.
  async function unverified(w: World, files: string[] = []): Promise<void> {
    await w.approve(1);
    await w.lease(1);
    await w.push(1, sha("head-1"));
    await w.ciPass(1);
    await w.lease(1);
    await w.review(1);
    await read(w, false, files);
    expect(w.ticket(1).phase).toBe("owner");
  }
  const read = (w: World, vouched: boolean, files: string[] = []) => {
    const t = w.ticket(1);
    return w.send("PrObserved", w.sync(1, vouched ? { owner_lane: false, diff_fp: t.diff_fp } : { owner_lane: true, diff_fp: null, owner_review: null, files }), "github");
  };
  const raised = (w: World) => w.events("FaultRaised").map((e) => [e.payload.class, e.payload.subject, e.payload.detail]);
  const grace = timers.wait_unverified_s * 1000; // each event in this world also moves the clock a second

  test("is not alerted when a reading vouches for the diff within the grace", async () => {
    const w = await new World().start();
    await w.create();
    await unverified(w);
    w.clock.advance(grace - 10_000);
    await read(w, false);
    await w.alarm();
    await read(w, true);
    expect(w.ticket(1).phase).not.toBe("owner");
    w.clock.advance(timers.wait_owner_s * 1000);
    await w.alarm();
    expect(raised(w).filter(([c]) => c === "wait-owner")).toEqual([]);
  });

  test("is alerted with its reason after the grace, and the alert ends when a reading vouches for the diff", async () => {
    const w = await new World().start();
    await w.create();
    await unverified(w);
    w.clock.advance(grace);
    await read(w, false);
    await w.alarm();
    expect(raised(w)).toEqual([["wait-owner", "T1", { ticket: 1, reason: "diff-unverified" }]]);
    const f = Object.values(w.state.faults)[0]!;
    expect(faultAction(f)).toMatch(/merge it by hand on GitHub or stop the ticket/);
    expect(w.alerts.sent).toHaveLength(1);
    // Still at the owner, now on a real owner path: the reason ends; the 4-hour rule applies from here.
    await w.send("PrObserved", w.sync(1, { owner_lane: true, diff_fp: w.ticket(1).diff_fp, owner_review: null }), "github");
    await w.alarm();
    expect(w.ticket(1).phase).toBe("owner");
    expect(Object.values(w.state.faults)[0]!.resolved_seq).not.toBeNull();
  });

  // Review of 422ce44: the observer logs only readings that change something. A lane held since the push sends
  // the ticket to the owner with the review, and a vouched reading of a real owner path changes nothing in step:
  // both are logged all the same, so the grace starts at the first unverified sweep and ends at the vouched one.
  test("through the alarm: a lane held since the push is alerted, and a vouched reading of a real owner path ends it", async () => {
    const w = await new World().start();
    await w.create();
    await w.approve(1);
    await w.lease(1);
    await w.push(1, sha("head-1"), { owner_lane: true, diff_fp: null, files: ["src/a.ts"] });
    await w.ciPass(1);
    await w.lease(1);
    await w.review(1);
    expect(w.ticket(1).phase).toBe("owner");
    const sweeps = async (n: number) => {
      for (let i = 0; i < n; i++) (w.clock.advance(timers.sweep_active_s * 1000), await w.alarm());
    };
    await sweeps(Math.ceil(timers.wait_unverified_s / timers.sweep_active_s) + 1);
    expect(raised(w)).toEqual([["wait-owner", "T1", { ticket: 1, reason: "diff-unverified" }]]);
    w.sync(1, { owner_lane: true, diff_fp: fp(sha("head-1")), owner_review: null });
    await sweeps(2);
    expect(w.ticket(1).phase).toBe("owner");
    expect(Object.values(w.state.faults).find((f) => f.class === "wait-owner")!.resolved_seq).not.toBeNull();
  });

  test("a truncated diff, which never verifies, waits the grace too and is then alerted with its reason", async () => {
    const w = await new World().start();
    await w.create();
    const cut = Array.from({ length: 300 }, (_, i) => `src/f${i}.ts`);
    await unverified(w, cut);
    w.clock.advance(grace - 10_000);
    await w.alarm();
    expect(raised(w)).toEqual([]);
    w.clock.advance(10_000);
    await read(w, false, cut);
    await w.alarm();
    expect(raised(w)).toEqual([["wait-owner", "T1", { ticket: 1, reason: "diff-unverified" }]]);
    expect(w.ticket(1).phase).toBe("owner");
  });

  // Follow-up on #201: a plain 4-hour wait already open when the diff becomes unverified ends after the grace, so
  // the reason is raised in its place; within the grace it stays open.
  test("an open plain wait gives way to the reason once the diff has been unverified for the grace", async () => {
    const w = await new World().start();
    await w.create();
    await w.approve(1);
    await w.lease(1);
    await w.push(1, sha("head-1"));
    await w.ciPass(1);
    await w.lease(1);
    await w.review(1);
    await w.send("PrObserved", w.sync(1, { owner_lane: true, diff_fp: w.ticket(1).diff_fp, owner_review: null }), "github");
    expect(w.ticket(1).phase).toBe("owner");
    w.clock.advance(timers.wait_owner_s * 1000);
    await w.alarm();
    expect(raised(w)).toEqual([["wait-owner", "T1", { ticket: 1 }]]);
    await w.send("PrObserved", w.sync(1, { owner_lane: true, diff_fp: null, owner_review: null, files: [] }), "github");
    await w.alarm();
    expect(raised(w)).toEqual([["wait-owner", "T1", { ticket: 1 }]]);
    expect(Object.values(w.state.faults).filter((f) => f.resolved_seq === null)).toHaveLength(1); // not closed within the grace
    w.clock.advance(grace);
    await w.alarm();
    await w.alarm();
    expect(raised(w)).toEqual([
      ["wait-owner", "T1", { ticket: 1 }],
      ["wait-owner", "T1", { ticket: 1, reason: "diff-unverified" }],
    ]);
    expect(w.ticket(1).phase).toBe("owner");
    expect(Object.values(w.state.faults).filter((f) => f.resolved_seq === null)).toHaveLength(1);
  });
});

// T280: a review is never leased to the runner that built its head. With no other reviewer seen, it waits, and
// `no-runner` says that the builder is the only one.
describe("no-runner: the builder is the only reviewer (T280)", () => {
  const open = (w: World) => Object.values(w.state.faults).filter((f) => f.class === "no-runner" && f.resolved_seq === null);
  const raised = (w: World) => w.events("FaultRaised").filter((e) => e.payload.class === "no-runner");

  test("raised once though the builder keeps asking, ended when another reviewer is seen", async () => {
    const w = await new World().start(2);
    const t = await w.create();
    await w.approve(t);
    await w.lease(t, 1);
    await w.push(t);
    await w.ciPass(t);
    expect(w.ticket(t)).toMatchObject({ phase: "review", built_by: 1 });
    const job = w.ticket(t).job_id!;
    // The builder asks for work every minute for half an hour, and is given none.
    for (let m = 0; m < 30; m++) {
      w.clock.advance(MIN);
      w.factory.seen(1);
      await w.alarm();
    }
    expect(w.state.jobs[job]).toMatchObject({ state: "queued" });
    expect(raised(w).map((e) => e.payload)).toEqual([{ class: "no-runner", subject: "review", detail: { job, needs: "review", builder: 1 } }]);
    const [f] = open(w);
    expect(faultAction(f!)).toBe(
      `Runner R1 built the change that job J${job} reviews, or was reviewing it when somebody pushed, and a runner never reviews what may be its own: it is the only reviewer seen, so the review waits. ` +
      "Start another runner that holds `review`.",
    );
    // Another reviewer is seen: the alarm ends, and the builder's asking raises no other.
    w.clock.advance(MIN);
    w.factory.seen(2);
    await w.alarm();
    expect(open(w)).toEqual([]);
    w.clock.advance(MIN);
    w.factory.seen(1);
    await w.alarm();
    expect(raised(w)).toHaveLength(1);
  });

  test("a reviewer seen that did not build the head: no alarm; and one with no builder named has no action", async () => {
    const w = await new World().start(2);
    const t = await w.create();
    await w.approve(t);
    await w.lease(t, 1);
    await w.push(t);
    await w.ciPass(t);
    const job = w.ticket(t).job_id!;
    for (let m = 0; m < 11; m++) {
      w.clock.advance(MIN);
      w.factory.seen(2);
      await w.alarm();
    }
    expect(raised(w)).toEqual([]); // runner 2 may take it
    expect(faultAction({ class: "no-runner", detail: { job, needs: "review" } })).toBeNull();
  });
});
