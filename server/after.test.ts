// T342: a build that waits for other tickets says for whom on its row, and the alarm `after` speaks when one of them
// stands still, when main does not show one's merge, or when it waits too long. Mostly on a chain of three: T2 comes
// after T1 and T3 after T2. The fake GitHub's `main` is set when main moves: each alarm reads it.
import { beforeAll, describe, expect, test } from "vitest";
import { WINDOW_MS } from "../core/door.ts";
import type { Waiting } from "../core/step.ts";
import { sha } from "../core/test/fixture.ts";
import type { FaultRow, TicketId, Ts } from "../core/types.ts";
import { AFTER_LONG_MS, BLOCKED_MS, UNSEEN_MS, faultAction } from "./faults.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import { readWaits, ticketsWaiting } from "./pause.ts";
import { OWNER_TOKEN, ownerAuth } from "./test/access.ts";
import { YES, fixOf } from "./test/door.ts";
import { World } from "./test/world.ts";

let auth: OwnerAuth;
beforeAll(async () => {
  auth = await ownerAuth(async () => []);
});

const MIN = 60_000;
const HOUR = 60 * MIN;

// Tickets that each come after those given, in turn.
async function filed(w: World, ...lists: (readonly TicketId[])[]): Promise<TicketId[]> {
  const out: TicketId[] = [];
  for (const after of lists) {
    expect((await w.send("TicketCreated", { title: `t${w.state.next.ticket}`, body: "b", after })).rejected).toBeNull();
    out.push(w.state.next.ticket - 1);
  }
  return out;
}

// A chain of three, none approved.
async function chain(w?: World): Promise<{ w: World; t1: TicketId; t2: TicketId; t3: TicketId }> {
  w ??= await new World().start();
  const [t1, t2, t3] = await filed(w, [], [], []);
  await w.send("TicketEdited", { ticket: t2!, version: w.ticket(t2!).version, title: "t2", body: "b", after: [t1!] });
  await w.send("TicketEdited", { ticket: t3!, version: w.ticket(t3!).version, title: "t3", body: "b", after: [t2!] });
  expect([w.ticket(t2!).after, w.ticket(t3!).after]).toEqual([[t1], [t2]]);
  return { w, t1: t1!, t2: t2!, t3: t3! };
}

// Each ticket's wait as GET /tickets gives it, by id.
async function rows(w: World): Promise<Record<TicketId, Waiting>> {
  const res = await owner(w.factory, auth, new Request("http://factory/tickets", { headers: { authorization: `Bearer ${OWNER_TOKEN}` } }));
  expect(res.status).toBe(200);
  const body = await res.json() as { tickets: { id: TicketId; waiting: Waiting }[] };
  return Object.fromEntries(body.tickets.map((t) => [t.id, t.waiting]));
}

async function row(w: World, id: TicketId): Promise<Waiting> {
  const res = await owner(w.factory, auth, new Request(`http://factory/tickets/${id}`, { headers: { authorization: `Bearer ${OWNER_TOKEN}` } }));
  return (await res.json() as { ticket: { waiting: Waiting } }).ticket.waiting;
}

const tsOf = (w: World, seq: number): Ts => w.events().find((e) => e.seq === seq)!.ts;
const open = (w: World, cls: string): FaultRow[] => Object.values(w.state.faults).filter((f) => f.class === cls && f.resolved_seq === null);
const after = (w: World) => open(w, "after").map((f) => [f.subject, f.detail]);
const raised = (w: World) => w.events("FaultRaised").filter((e) => e.payload.class === "after").map((e) => [e.payload.subject, e.payload.detail.kind]);

// An alarm at this time.
async function at(w: World, t: Ts): Promise<void> {
  w.clock.t = t;
  await w.alarm();
}

// Main moves to this commit, and is read; then the sweep after the reading.
async function mainTo(w: World, name: string): Promise<void> {
  w.github.main = { main_sha: sha(name), ci: "pass" };
  await at(w, w.clock.now() + MIN);
  expect(w.state.factory.main_sha).toBe(sha(name));
  await w.alarm();
}

// From its approval to the merge; main as GitHub gives it is not moved.
async function merged(w: World, id: TicketId): Promise<Ts> {
  await w.toMerging(id);
  await w.alarm();
  expect(w.ticket(id).phase).toBe("merged");
  return tsOf(w, w.ticket(id).phase_seq);
}

describe("the row", () => {
  test("names each ticket only the owner moves, next and further back, before the tickets it waits for", async () => {
    const { w, t1, t2, t3 } = await chain();
    await w.approve(t2);
    await w.approve(t3);
    expect(await row(w, t2)).toEqual({ on: "ticket:blocked", detail: `T${t1} not approved` });
    expect(await row(w, t3)).toEqual({ on: "ticket:blocked", detail: `T${t1} not approved` });
    await w.send("TicketArchived", { ticket: t1 });
    expect((await rows(w))[t3]).toEqual({ on: "ticket:blocked", detail: `T${t1} archived` });

    const c = await chain();
    await c.w.approve(c.t2);
    await c.w.approve(c.t3);
    await c.w.approve(c.t1);
    expect(await rows(c.w)).toMatchObject({ [c.t2]: { on: "ticket:after", detail: `T${c.t1}` }, [c.t3]: { on: "ticket:after", detail: `T${c.t2}` } });
    await c.w.send("Stopped", { ticket: c.t1 });
    expect(await rows(c.w)).toMatchObject({ [c.t2]: { on: "ticket:blocked", detail: `T${c.t1} on hold` }, [c.t3]: { on: "ticket:blocked", detail: `T${c.t1} on hold` } });
    await c.w.approve(c.t1);
    await c.w.exhaust(c.t1);
    expect(await rows(c.w)).toMatchObject({ [c.t2]: { on: "ticket:blocked", detail: `T${c.t1} parked` }, [c.t3]: { on: "ticket:blocked", detail: `T${c.t1} parked` } });
    // Two that only the owner moves, one next and one further back.
    await c.w.send("Stopped", { ticket: c.t2 });
    const [t4] = await filed(c.w, [c.t2, c.t3]);
    await c.w.approve(t4!);
    expect(await row(c.w, t4!)).toEqual({ on: "ticket:blocked", detail: `T${c.t1} parked, T${c.t2} on hold` });
  });

  test("further back through a ticket in between that is idle or archived, on the row and in `blocks`", async () => {
    const { w, t1, t2, t3 } = await chain();
    await w.approve(t1);
    await w.exhaust(t1);
    await w.approve(t3);
    expect(await row(w, t3)).toEqual({ on: "ticket:blocked", detail: `T${t1} parked, T${t2} not approved` });
    await at(w, tsOf(w, w.ticket(t3).phase_seq) + BLOCKED_MS);
    expect(after(w)).toEqual([
      [`T${t1}`, { kind: "blocks", ticket: t1, stands: "parked", waiting: [t3] }],
      [`T${t2}`, { kind: "blocks", ticket: t2, stands: "idle", waiting: [t3] }],
    ]);
    await w.send("TicketArchived", { ticket: t2 });
    expect(await row(w, t3)).toEqual({ on: "ticket:blocked", detail: `T${t1} parked, T${t2} archived` });
  });

  test("a halted factory is told of first; a paused runner only for the ticket that waits on it", async () => {
    const { w, t1, t2, t3 } = await chain();
    await w.approve(t1);
    await w.approve(t2);
    await w.approve(t3);
    await w.send("PauseSet", { runner: 1, paused: true });
    const paused = await rows(w);
    expect(paused[t1]!.on).toBe("runner:paused");
    expect(paused[t2]).toEqual({ on: "ticket:after", detail: `T${t1}` });
    expect(paused[t3]).toEqual({ on: "ticket:after", detail: `T${t2}` });
    expect(ticketsWaiting(readWaits(w.db), [1])).toBe(1);
    await w.send("Halted", { reason: "owner", note: null });
    expect(Object.values(await rows(w)).map((x) => x.on)).toEqual(["owner:resume", "owner:resume", "owner:resume"]);
  });

  test("after the merge, until main has been read since", async () => {
    const { w, t1, t2, t3 } = await chain();
    await w.approve(t2);
    await w.approve(t3);
    await merged(w, t1);
    expect(await rows(w)).toMatchObject({ [t2]: { on: "ticket:after", detail: `T${t1} merged, main not read since` }, [t3]: { on: "ticket:after", detail: `T${t2}` } });
    await mainTo(w, "m1");
    const now = await rows(w);
    expect(now[t2]!.on).toMatch(/^runner:/);
    expect(now[t3]).toEqual({ on: "ticket:after", detail: `T${t2}` });
  });
});

describe("blocks", () => {
  test("at 5 minutes and not a millisecond before, one alarm for two that wait, its end and its new starts", async () => {
    const { w, t1, t2, t3 } = await chain();
    await w.approve(t2);
    await w.approve(t3);
    const since = tsOf(w, w.ticket(t2).phase_seq);
    await at(w, since + BLOCKED_MS - 1);
    expect(after(w)).toEqual([]);
    await at(w, since + BLOCKED_MS);
    expect(after(w)).toEqual([[`T${t1}`, { kind: "blocks", ticket: t1, stands: "idle", waiting: [t2, t3] }]]);
    // It ends when none waits for it so, and is raised anew when it stands for another reason.
    await w.send("TicketArchived", { ticket: t1 });
    await w.alarm();
    expect(after(w)).toEqual([]);
    await w.alarm();
    expect(after(w)).toEqual([[`T${t1}`, { kind: "blocks", ticket: t1, stands: "archived", waiting: [t2, t3] }]]);
    await w.send("Stopped", { ticket: t2 });
    await w.send("Stopped", { ticket: t3 });
    await w.alarm();
    expect(after(w)).toEqual([]);
    expect(raised(w)).toEqual([[`T${t1}`, "blocks"], [`T${t1}`, "blocks"]]);
  });

  test("raised anew when one more waits; ended when it moves", async () => {
    const { w, t1, t2, t3 } = await chain();
    await w.approve(t2);
    await at(w, w.clock.now() + BLOCKED_MS);
    expect(after(w)).toEqual([[`T${t1}`, { kind: "blocks", ticket: t1, stands: "idle", waiting: [t2] }]]);
    await w.approve(t3);
    await w.alarm();
    expect(after(w)).toEqual([]);
    await w.alarm();
    expect(after(w)).toEqual([[`T${t1}`, { kind: "blocks", ticket: t1, stands: "idle", waiting: [t2, t3] }]]);
    await w.approve(t1);
    await w.alarm();
    expect(after(w)).toEqual([]);
  });

  test("none after a quick edit and approval of the ticket waited for", async () => {
    const { w, t1, t2 } = await chain();
    await w.approve(t1);
    await w.approve(t2);
    await at(w, w.clock.now() + 10 * MIN);
    await w.send("TicketEdited", { ticket: t1, version: w.ticket(t1).version, title: "t1 again", body: "b" });
    expect(w.ticket(t1).phase).toBe("hold");
    await at(w, w.clock.now() + 4 * MIN);
    await w.approve(t1);
    for (let i = 0; i < 10; i++) await at(w, w.clock.now() + MIN);
    expect(raised(w)).toEqual([]);
  });

  test("beside `parked` for a parked ticket", async () => {
    const { w, t1, t2 } = await chain();
    await w.approve(t1);
    await w.approve(t2);
    await w.exhaust(t1);
    await at(w, w.clock.now() + BLOCKED_MS);
    expect(open(w, "parked").map((f) => f.subject)).toEqual([`T${t1}`]);
    expect(after(w)).toEqual([[`T${t1}`, { kind: "blocks", ticket: t1, stands: "parked", waiting: [t2] }]]);
  });
});

describe("unseen", () => {
  test("at 5 minutes and not a millisecond before; alone for hours; the same while main's CI ends; its end when main moves", async () => {
    const { w, t1, t2 } = await chain();
    await w.approve(t2);
    const m = await merged(w, t1);
    expect(w.state.factory.main_seen_at!).toBeLessThanOrEqual(m);
    await at(w, m + UNSEEN_MS - 1);
    expect(after(w)).toEqual([]);
    await at(w, m + UNSEEN_MS);
    expect(after(w)).toEqual([[`T${t1}`, { kind: "unseen", ticket: t1, waiting: [t2] }]]);
    const first = open(w, "after")[0]!.id;
    // Main is read each minute, its CI ends, and nothing else is raised in 13 hours: no `stuck`, no `long`.
    w.github.main = { main_sha: sha("m0"), ci: "pending" };
    await at(w, w.clock.now() + MIN);
    w.github.main = { main_sha: sha("m0"), ci: "pass" };
    await at(w, w.clock.now() + MIN);
    expect(w.state.factory.main_seen_at).toBe(w.clock.now());
    for (let h = 0; h < 13; h++) await at(w, w.clock.now() + HOUR);
    expect(Object.values(w.state.faults).filter((f) => f.resolved_seq === null).map((f) => [f.id, f.class])).toEqual([[first, "after"]]);
    expect(raised(w)).toEqual([[`T${t1}`, "unseen"]]);
    await mainTo(w, "m1");
    expect(after(w)).toEqual([]);
    expect((await w.lease(t2), w.state.jobs[w.ticket(t2).job_id!]!.state)).toBe("leased");
  });

  test("counted from the last time main was seen to change, if later than the merge", async () => {
    const { w, t1, t2 } = await chain();
    await w.approve(t2);
    const m = await merged(w, t1);
    // Main moves, and one late reading of the old main, hours after the merge, is no news.
    await mainTo(w, "m1");
    w.clock.advance(3 * HOUR);
    await mainTo(w, "m0");
    const seen = w.state.factory.main_seen_at!;
    expect(seen).toBeGreaterThan(m);
    await at(w, seen + UNSEEN_MS - 1);
    expect(after(w)).toEqual([]);
    await at(w, seen + UNSEEN_MS);
    expect(after(w)).toEqual([[`T${t1}`, { kind: "unseen", ticket: t1, waiting: [t2] }]]);
  });

  test("ends when nobody waits for that ticket any more", async () => {
    const { w, t1, t2 } = await chain();
    await w.approve(t2);
    const m = await merged(w, t1);
    await at(w, m + UNSEEN_MS);
    expect(after(w)).toHaveLength(1);
    await w.send("Stopped", { ticket: t2 });
    await w.alarm();
    expect(after(w)).toEqual([]);
  });

  test("none when main is read within a minute", async () => {
    const { w, t1, t2 } = await chain();
    await w.approve(t2);
    await merged(w, t1);
    await mainTo(w, "m1");
    for (let i = 0; i < 20; i++) await at(w, w.clock.now() + MIN);
    expect(raised(w)).toEqual([]);
  });

  test("none for a build after a review, also when one late reading shows the old main", async () => {
    const { w, t1, t2 } = await chain();
    await w.approve(t2);
    await merged(w, t1);
    await mainTo(w, "m1");
    await w.lease(t2);
    await w.push(t2);
    await w.ciPass(t2);
    await w.lease(t2);
    await w.review(t2, "changes");
    expect(w.ticket(t2).phase).toBe("build");
    expect((await row(w, t2)).on).toMatch(/^runner:/);
    await mainTo(w, "m0");
    expect(await row(w, t2)).toEqual({ on: "ticket:after", detail: `T${t1} merged, main not read since` });
    await mainTo(w, "m1");
    for (let i = 0; i < 20; i++) await at(w, w.clock.now() + MIN);
    expect(raised(w)).toEqual([]);
    expect((await row(w, t2)).on).toMatch(/^runner:/);
  });
});

describe("long", () => {
  test("12 hours after the first lease, not after the approval", async () => {
    const { w, t1, t2 } = await chain();
    await w.approve(t1);
    await w.approve(t2);
    const approved = w.clock.now();
    await at(w, approved + HOUR);
    await w.lease(t1);
    const leased = w.clock.now();
    await at(w, approved + AFTER_LONG_MS + MIN);
    expect(after(w)).toEqual([]);
    await at(w, leased + AFTER_LONG_MS);
    expect(after(w)).toEqual([[`T${t2}`, { kind: "long", ticket: t2, after: [t1] }]]);
    // It ends when the ticket waits no more.
    await w.send("Stopped", { ticket: t2 });
    await w.alarm();
    expect(after(w)).toEqual([]);
  });

  test("none while no runner has taken the ticket", async () => {
    const { w, t1, t2 } = await chain();
    await w.approve(t1);
    await w.approve(t2);
    await at(w, w.clock.now() + 2 * AFTER_LONG_MS);
    expect(raised(w)).toEqual([]);
  });

  test("not moved by a later lease of its review", async () => {
    const { w, t1, t2 } = await chain();
    await w.approve(t1);
    await w.approve(t2);
    await w.lease(t1);
    const leased = w.clock.now();
    await w.push(t1);
    await w.ciPass(t1);
    w.clock.t = leased + 11 * HOUR;
    await w.lease(t1);
    expect(w.state.jobs[w.ticket(t1).job_id!]!.kind).toBe("review");
    await at(w, leased + AFTER_LONG_MS);
    expect(after(w)).toEqual([[`T${t2}`, { kind: "long", ticket: t2, after: [t1] }]]);
  });

  test("of two tickets waited for, only the old one; none for a ticket approved just now", async () => {
    const w = await new World().start(2);
    const [t1, t2, t3] = await filed(w, [], [], []);
    await w.send("TicketEdited", { ticket: t3!, version: 1, title: "t3", body: "b", after: [t1!, t2!] });
    await w.approve(t1!);
    await w.approve(t2!);
    await w.lease(t1!);
    const leased = w.clock.now();
    w.clock.t = leased + HOUR;
    await w.lease(t2!, 2);
    w.clock.t = leased + AFTER_LONG_MS;
    await w.approve(t3!);
    await w.alarm();
    expect(after(w)).toEqual([]);
    await at(w, leased + 2 * AFTER_LONG_MS + MIN);
    expect(after(w)).toEqual([[`T${t3}`, { kind: "long", ticket: t3, after: [t1, t2] }]]);
  });

  test("of two tickets waited for, only the one first leased 12 hours ago", async () => {
    const w = await new World().start(2);
    const [t1, t2, t3] = await filed(w, [], [], []);
    await w.send("TicketEdited", { ticket: t3!, version: 1, title: "t3", body: "b", after: [t1!, t2!] });
    await w.approve(t1!);
    await w.approve(t2!);
    await w.approve(t3!);
    await w.lease(t1!);
    const leased = w.clock.now();
    w.clock.t = leased + 6 * HOUR;
    await w.lease(t2!, 2);
    await at(w, leased + AFTER_LONG_MS);
    expect(after(w)).toEqual([[`T${t3}`, { kind: "long", ticket: t3, after: [t1] }]]);
  });

  test("none beside `blocks`, nor for one further back", async () => {
    const w = await new World().start();
    const [t1, t2, t3, t4] = await filed(w, [], [], [], []);
    await w.send("TicketEdited", { ticket: t3!, version: 1, title: "t3", body: "b", after: [t1!, t2!] });
    await w.send("TicketEdited", { ticket: t4!, version: 1, title: "t4", body: "b", after: [t3!] });
    await w.approve(t1!);
    await w.approve(t3!);
    await w.approve(t4!);
    await w.lease(t1!);
    await at(w, w.clock.now() + AFTER_LONG_MS);
    expect(after(w).map(([s, d]) => [s, (d as { kind: string }).kind])).toEqual([[`T${t2}`, "blocks"]]);
    // T2 moves: T3 is next in turn, and T4 further back raises nothing.
    await w.approve(t2!);
    await w.lease(t2!);
    await w.alarm();
    expect(after(w)).toEqual([[`T${t3}`, { kind: "long", ticket: t3, after: [t1] }]]);
  });

  test("none for a ticket that has merged", async () => {
    const { w, t1, t2 } = await chain();
    await w.approve(t2);
    await merged(w, t1);
    await at(w, w.clock.now() + 2 * AFTER_LONG_MS);
    expect(raised(w)).toEqual([[`T${t1}`, "unseen"]]);
  });

  test("begun anew after the doctor's door starts the ticket again", async () => {
    const w = await new World().start(3);
    await w.send("RunnerRegistered", { name: "doctor", token_hash: "d".repeat(64), can: ["propose"] });
    await w.send("RunnerRegistered", { name: "outside", token_hash: "e".repeat(64), can: ["check"] });
    await w.send("DoorSet", { open: true });
    const { t1, t2 } = await chain(w);
    await w.approve(t1);
    await w.approve(t2);
    await w.exhaust(t1);
    expect(w.ticket(t1).phase).toBe("parked");
    // The doctor's fix, checked twice, born when its window ends, and merged.
    expect((await w.send("FixProposed", { runner: 4, parent: t1, park: w.ticket(t1).phase_seq, ...fixOf("Fix it") }, "runner:4")).rejected).toBeNull();
    const proposal = w.state.next.proposal - 1;
    for (const runner of [1, 2]) expect((await w.send("FixChecked", { proposal, runner, ...YES }, `runner:${runner}`)).rejected).toBeNull();
    await at(w, w.state.proposals[proposal]!.proposed_at + WINDOW_MS);
    const fix = w.state.proposals[proposal]!.ticket!;
    w.clock.advance(AFTER_LONG_MS);
    await w.lease(fix);
    await w.push(fix);
    await w.ciPass(fix);
    await w.lease(fix);
    await w.review(fix);
    await w.send("PrObserved", w.sync(fix), "github");
    await w.alarm();
    expect(w.ticket(fix).phase).toBe("merged");
    expect(w.ticket(t1).phase).toBe("build");
    await w.alarm();
    expect(after(w)).toEqual([]);
    await w.lease(t1);
    const leased = w.clock.now();
    await at(w, leased + AFTER_LONG_MS - MIN);
    expect(after(w)).toEqual([]);
    await at(w, leased + AFTER_LONG_MS);
    expect(after(w)).toEqual([[`T${t2}`, { kind: "long", ticket: t2, after: [t1] }]]);
  });
});

describe("stuck and no-runner", () => {
  test("none for a build that waits; `stuck` an hour after the merge it waited for", async () => {
    const { w, t1, t2 } = await chain();
    await w.approve(t2);
    const job = w.ticket(t2).job_id!;
    for (let h = 0; h < 3; h++) await at(w, w.clock.now() + HOUR);
    expect(open(w, "stuck")).toEqual([]);
    expect(open(w, "no-runner")).toEqual([]);
    const m = await merged(w, t1);
    await mainTo(w, "m1");
    // The merge's own ticket is long done; t2's job waits for a runner since the merge.
    expect(open(w, "stuck").map((f) => f.subject)).not.toContain(`T${t2}`);
    await at(w, m + HOUR - 1);
    expect(open(w, "stuck").map((f) => f.subject)).not.toContain(`T${t2}`);
    await at(w, m + HOUR);
    expect(open(w, "stuck").map((f) => f.subject)).toContain(`T${t2}`);
    expect(open(w, "no-runner").map((f) => f.detail.job)).toContain(job);
  });
});

describe("the words", () => {
  const words = (detail: FaultRow["detail"]) => faultAction({ class: "after", detail });
  test("for one that waits", () => {
    expect(words({ kind: "blocks", ticket: 3, stands: "parked", waiting: [5] })).toBe(
      "T3 is parked, and T5 waits for it: nothing starts it before T3 has merged. Get T3 going again, or change which tickets it comes after.");
    expect(words({ kind: "unseen", ticket: 3, waiting: [5] })).toBe(
      "T3 has merged, but main still reads as it did before, for more than 5 minutes. The factory reads it every minute. " +
      "T5 waits until it moves, so as not to be built without T3's change, and then starts without you. " +
      "Look on GitHub whether main has the change of T3. If it has, GitHub answers late or cannot be read. " +
      "If it has not, the merge was undone: change which tickets it comes after.");
    expect(words({ kind: "long", ticket: 5, after: [3] })).toBe(
      "T5 is approved and waits for T3, at work for more than 12 hours. It starts by itself once all have merged. " +
      "Look at why that takes so long, or change which tickets T5 comes after.");
    expect(words({})).toBeNull();
  });
  test("for more", () => {
    expect(words({ kind: "blocks", ticket: 3, stands: "parked", waiting: [5, 6] })).toBe(
      "T3 is parked, and T5 and T6 wait for it: nothing starts them before T3 has merged. Get T3 going again, or change which tickets they come after.");
    expect(words({ kind: "blocks", ticket: 3, stands: "hold", waiting: [4, 5, 6] })).toBe(
      "T3 is on hold, and T4, T5 and T6 wait for it: nothing starts them before T3 has merged. Get T3 going again, or change which tickets they come after.");
    expect(words({ kind: "unseen", ticket: 3, waiting: [5, 6] })).toBe(
      "T3 has merged, but main still reads as it did before, for more than 5 minutes. The factory reads it every minute. " +
      "T5 and T6 wait until it moves, so as not to be built without T3's change, and then start without you. " +
      "Look on GitHub whether main has the change of T3. If it has, GitHub answers late or cannot be read. " +
      "If it has not, the merge was undone: change which tickets they come after.");
    expect(words({ kind: "long", ticket: 5, after: [3, 4] })).toBe(
      "T5 is approved and waits for T3 and T4, at work for more than 12 hours. It starts by itself once all have merged. " +
      "Look at why that takes so long, or change which tickets T5 comes after.");
  });
});
