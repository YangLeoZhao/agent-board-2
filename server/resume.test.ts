// The factory's own resume (server/resume.ts, core/halt.ts Go): a halt because main is red ends once the factory has read
// main green on the newest commit it has seen, from a reading of main itself and never a pull request's. Time passes by
// one alarm a minute, not by the times the factory asks for.
import { describe, expect, test, vi } from "vitest";
import { sha } from "../core/test/fixture.ts";
import type { EventPayloads, TicketId } from "../core/types.ts";
import type { Factory } from "./do.ts";
import { faultAction } from "./faults.ts";
import { factoryRow, init, rebuild } from "./store.ts";
import { SCHEMA, dump, memory } from "./test/harness.ts";
import { ENV, World, gate } from "./test/world.ts";

const MIN = 60_000;
const WORDS = "Main is red, so nothing new starts. Fix main: the factory resumes by itself once the required checks pass on main's newest commit, " +
  "and this alarm ends. `scripts/factory resume` resumes it now; `scripts/factory halt` keeps it halted until you resume it.";
type Main = EventPayloads["MainObserved"];
const main = (at: string, ci: Main["ci"]): Main => ({ main_sha: sha(at), ci });

// `n` alarms, a minute apart, each with the work it started.
async function minutes(w: World, n = 1): Promise<void> {
  for (let i = 0; i < n; i++) {
    w.clock.advance(MIN);
    await w.alarm();
  }
}

// Main on GitHub is `m`, a push to it told of by a webhook, and the next alarm reads it.
async function pushed(w: World, m: Main): Promise<void> {
  w.github.main = m;
  w.factory.mainMoved();
  await minutes(w);
}

// The next `n` readings of main wait until `open` is called, then each gives `verdict`, not main's of that moment.
function hold(w: World, n: number, verdict: Main): () => void {
  const g = gate();
  const real = w.github.observeMain.bind(w.github);
  let left = n;
  w.github.observeMain = async () => {
    if (left === 0) return real();
    left -= 1;
    w.github.calls.push({ method: "observeMain", arg: null });
    await g.promise;
    return { ...verdict };
  };
  return () => g.open();
}

const resumes = (w: World) => w.events("Resumed").filter((e) => e.rejected === null && e.actor === "timer");
const halted = (w: World) => w.state.factory.halted;
const faults = (w: World, cls: string) => Object.values(w.state.faults).filter((f) => f.class === cls);

// A ticket whose pull request is open, in `ci`, its CI pending on a run seen: busy, and read each sweep.
async function busy(w: World): Promise<TicketId> {
  const t = await w.create();
  await w.approve(t);
  await w.lease(t);
  await w.push(t, sha(`head-${t}`), { ci: { sha: sha(`head-${t}`), state: "pending", runs: [1] } });
  expect(w.ticket(t).phase).toBe("ci");
  return t;
}

// A pull request's reading that names main at `at`, taken through `submit`. Its PR on GitHub names it from now on.
const prNames = (w: World, t: TicketId, at: string) => w.send("PrObserved", w.sync(t, { main_sha: sha(at) }), "github");

// A ticket whose CI failed twice while main's state was unknown: its ProbeMain is pending, on main at m0.
async function probing(w: World): Promise<TicketId> {
  w.github.main = main("m0", "pending");
  await w.send("MainObserved", w.github.main, "github");
  const t = await busy(w);
  const head = w.ticket(t).head_sha!;
  await w.send("PrObserved", w.sync(t, { ci: { sha: head, state: "fail", runs: [1] } }), "github");
  await w.alarm(); // the rerun is sent
  await w.send("PrObserved", w.sync(t, { ci: { sha: head, state: "fail", runs: [2] } }), "github");
  expect(w.state.factory).toMatchObject({ baseline: "probing", baseline_sha: sha("m0") });
  expect(w.effect("ProbeMain").map((e) => e.state)).toEqual(["pending"]);
  return t;
}

test("the night of the 29th: halted at rest by a red main, it reads main for an hour and more, and runs once main's newest commit is green", async () => {
  const w = await new World().start();
  const first = factoryRow(w.db);
  await pushed(w, main("m1", "fail"));
  expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline", door: "owner", main_red: true });
  const before = w.github.count("observeMain");
  await minutes(w, 60); // nothing busy, the door shut, and no push for an hour
  expect(w.github.count("observeMain") - before).toBe(60);
  expect(halted(w)).toBe(true);
  const [f] = faults(w, "halted");
  expect(f).toMatchObject({ detail: { reason: "baseline" }, resolved_seq: null });
  expect(faultAction(f!)).toBe(WORDS);
  expect(w.alerts.sent.map((a) => a.fault.class)).toContain("halted");
  w.github.main = main("m2", "pending"); // a new commit, its checks running
  await minutes(w, 3);
  expect(halted(w)).toBe(true);
  w.github.main = main("m2", "pass");
  await minutes(w);
  expect(w.state.factory).toMatchObject({ halted: false, halt_reason: null, main_sha: sha("m2"), baseline: "green" });
  const halt = w.events("MainObserved").find((e) => e.payload.ci === "fail")!.seq; // the reading that halted it: its halt_seq
  expect(resumes(w).map((e) => [e.payload, e.dedup])).toEqual([[{ main: sha("m2") }, `resume:${halt}`]]);
  await minutes(w);
  expect(faults(w, "halted").map((x) => x.resolved_seq !== null)).toEqual([true]);
  const into = memory();
  init(into, SCHEMA, first);
  rebuild(w.db, into, ENV);
  expect(dump(into)).toBe(dump(w.db));
});

test("halted by the owner over a red main at rest, a new Factory, a new commit whose checks run: the resume unless main is red hands the halt to the red main, which alarms and ends by itself once main is green (T416)", async () => {
  const w = await new World().start();
  const first = factoryRow(w.db);
  await pushed(w, main("m1", "fail"));
  await minutes(w);
  expect(faults(w, "halted").map((f) => f.resolved_seq)).toEqual([null]);
  await w.send("Halted", { reason: "owner", note: "rollout" });
  await minutes(w);
  expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "owner", main_red: true });
  expect(faults(w, "halted").map((f) => f.resolved_seq !== null)).toEqual([true]);
  await w.restart().start();
  w.github.main = main("m2", "pending");
  await w.send("MainObserved", w.github.main, "github"); // as if read while a ticket was busy
  expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "owner", baseline: "unknown", main_sha: sha("m2"), main_red: true });
  const alerts = w.alerts.sent.length;
  const r = await w.send("Resumed", { unless_red: true });
  expect([r.rejected, r.actions]).toEqual([null, []]);
  expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline", halt_seq: r.seq });
  await minutes(w);
  const open = faults(w, "halted").filter((f) => f.resolved_seq === null);
  expect(open).toHaveLength(1);
  expect(open[0]!.detail).toEqual({ reason: "baseline" });
  expect(faultAction(open[0]!)).toBe(WORDS);
  expect(w.alerts.sent.slice(alerts).map((a) => a.fault.class)).toContain("halted");
  await minutes(w, 3); // read each minute, its checks still running
  expect(halted(w)).toBe(true);
  expect(resumes(w)).toEqual([]);
  w.github.main = main("m2", "pass"); // no push tells of it
  await minutes(w);
  expect(w.state.factory).toMatchObject({ halted: false, halt_reason: null, baseline: "green", main_red: false });
  expect(resumes(w).map((e) => [e.payload, e.dedup])).toEqual([[{ main: sha("m2") }, `resume:${r.seq}`]]);
  await minutes(w);
  expect(faults(w, "halted").map((f) => f.resolved_seq !== null)).toEqual([true, true]);
  const into = memory();
  init(into, SCHEMA, first);
  rebuild(w.db, into, ENV);
  expect(dump(into)).toBe(dump(w.db));
});

test("red, green, red, green: two resumes with two keys, two alarms, both ended; no limit", async () => {
  const w = await new World().start();
  for (const at of ["m1", "m2"]) {
    await pushed(w, main(at, "fail"));
    expect(halted(w)).toBe(true);
    await minutes(w);
    await pushed(w, main(at, "pass"));
    expect(halted(w)).toBe(false);
    await minutes(w);
  }
  const halts = w.events("MainObserved").filter((e) => e.payload.ci === "fail").map((e) => e.seq);
  expect(resumes(w).map((e) => [e.payload.main, e.dedup])).toEqual([[sha("m1"), `resume:${halts[0]}`], [sha("m2"), `resume:${halts[1]}`]]);
  expect(faults(w, "halted").map((f) => [f.detail.reason, f.resolved_seq !== null])).toEqual([["baseline", true], ["baseline", true]]);
});

describe.each([
  ["the owner", (w: World) => w.send("Halted", { reason: "owner", note: null }), "owner", []],
  ["an invariant", (w: World) => w.send("InvariantViolated", { invariant: "OneJob", ticket: null, event: 1 }, "server"), "invariant", ["invariant"]],
] as const)("halted by %s during a red-main halt", (_, take, reason, open) => {
  test("still halted ten minutes after main is green, the red main's alarm ended at the next alarm, and the owner's resume taken", async () => {
    const w = await new World().start();
    await pushed(w, main("m1", "fail"));
    await minutes(w);
    expect(faults(w, "halted").map((f) => f.resolved_seq)).toEqual([null]);
    await take(w);
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: reason });
    await minutes(w);
    expect(faults(w, "halted").map((f) => f.resolved_seq !== null)).toEqual([true]);
    expect(Object.values(w.state.faults).filter((f) => f.resolved_seq === null).map((f) => f.class)).toEqual(open);
    await pushed(w, main("m1", "pass"));
    await minutes(w, 10);
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: reason });
    expect(resumes(w)).toEqual([]);
    expect((await w.send("Resumed", {})).rejected).toBeNull();
    expect(halted(w)).toBe(false);
  });
});

test("a green reading in the tables and no resume after it: a new Factory on them resumes at its next reading, which is not logged", async () => {
  const w = await new World().start();
  await w.send("MainObserved", main("m1", "fail"), "github");
  await w.send("MainObserved", main("m2", "pass"), "github"); // as if the factory stopped before its resume
  expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline", baseline: "green", baseline_sha: sha("m2"), main_sha: sha("m2") });
  expect(resumes(w)).toEqual([]);
  await w.restart().start();
  w.github.main = main("m2", "pass");
  const logged = w.events("MainObserved").length;
  await minutes(w);
  expect(w.events("MainObserved")).toHaveLength(logged);
  expect(resumes(w).map((e) => e.payload)).toEqual([{ main: sha("m2") }]);
  expect(halted(w)).toBe(false);
});

describe("only a reading of main resumes", () => {
  test("main read green at A, red at B; pull requests' readings name A, B, A: halted, also after a restart", async () => {
    const w = await new World().start();
    const t = await busy(w);
    await w.send("MainObserved", main("A", "pass"), "github");
    await w.send("MainObserved", main("B", "fail"), "github");
    for (const at of ["A", "B", "A"]) await prNames(w, t, at);
    expect(w.state.factory).toMatchObject({ halted: true, main_sha: sha("A") });
    w.github.main = main("B", "fail");
    w.sync(t, { main_sha: sha("B") });
    await w.restart().start();
    await minutes(w, 2);
    expect(halted(w)).toBe(true);
    expect(resumes(w)).toEqual([]);
  });

  test("red at B, green at C with no resume, then readings name D and the older C: halted, though the row alone allows it, until D is read green", async () => {
    const w = await new World().start();
    const t = await busy(w);
    await w.send("MainObserved", main("B", "fail"), "github");
    await w.send("MainObserved", main("C", "pass"), "github"); // as if the factory stopped before its resume
    await prNames(w, t, "D");
    await prNames(w, t, "C");
    const f = w.state.factory;
    expect(f).toMatchObject({ halted: true, halt_reason: "baseline", main_sha: sha("C"), baseline: "green", baseline_sha: sha("C") });
    expect(resumes(w)).toEqual([]);
    w.github.main = main("D", "pending");
    w.sync(t, { main_sha: sha("D") });
    await minutes(w, 3);
    expect(halted(w)).toBe(true);
    expect(resumes(w)).toEqual([]);
    w.github.main = main("D", "pass");
    await minutes(w);
    expect(halted(w)).toBe(false);
    expect(resumes(w).map((e) => e.payload)).toEqual([{ main: sha("D") }]);
  });

  test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])("a reading of main green at C and a pull request's naming D, %i microtasks apart: a later reading naming C sends no resume", async (apart) => {
    const w = await new World().start();
    const t = await busy(w);
    await w.send("MainObserved", main("B", "fail"), "github");
    expect(halted(w)).toBe(true);
    w.github.main = main("C", "pass");
    const alarm = w.factory.alarm(); // the sweep reads main
    for (let i = 0; i < apart; i++) await Promise.resolve();
    const pr = prNames(w, t, "D");
    await Promise.all([alarm, pr]);
    await w.factory.settled();
    // The reading and its resume are applied in one turn: both, or the reading dropped and neither.
    const read = w.events("MainObserved").some((e) => e.payload.main_sha === sha("C"));
    expect(resumes(w).map((e) => e.payload)).toEqual(read ? [{ main: sha("C") }] : []);
    expect(halted(w)).toBe(!read);
    await prNames(w, t, "C");
    expect(resumes(w)).toHaveLength(read ? 1 : 0);
    expect(halted(w)).toBe(!read);
  });

  test("a ProbeMain that reads green resumes at once, while the sweep's own reading is still out", async () => {
    const w = await new World().start();
    await probing(w);
    await w.send("Halted", { reason: "baseline", note: null }, "server"); // halted for main while it is probed
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline", baseline: "probing" });
    const open = hold(w, 1, main("m0", "pass")); // the sweep's
    w.github.main = main("m0", "pass"); // the probe's
    const calls = w.github.count("observeMain");
    w.clock.advance(MIN);
    await w.factory.alarm();
    await vi.waitFor(() => expect(w.effect("ProbeMain").map((e) => e.state)).toEqual(["done"]));
    expect(w.github.count("observeMain") - calls).toBe(2);
    expect(resumes(w).map((e) => e.payload)).toEqual([{ main: sha("m0") }]);
    expect(halted(w)).toBe(false);
    open();
    await w.factory.settled();
    expect(resumes(w)).toHaveLength(1);
  });

  test("red at B, green at C with no resume: the sweep's reading of a pull request naming C, and the alarm's Notify, send none; main's own reading does", async () => {
    const w = await new World().start();
    const t = await busy(w);
    await w.send("MainObserved", main("B", "fail"), "github");
    await w.send("MainObserved", main("C", "pass"), "github"); // as if the factory stopped before its resume
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline", main_sha: sha("C"), baseline: "green" });
    w.github.main = main("C", "pass");
    const head = w.ticket(t).head_sha!;
    w.sync(t, { main_sha: sha("C"), ci: { sha: head, state: "pass", runs: [1] } }); // its CI passed: a reading that is applied
    const open = hold(w, 1, main("C", "pass"));
    const read = w.github.count("observePr");
    const prs = w.events("PrObserved").length;
    w.clock.advance(MIN);
    await w.factory.alarm();
    await vi.waitFor(() => {
      expect(w.github.count("observePr") - read).toBe(1);
      expect(w.effect("Notify").map((e) => e.state)).toEqual(["done"]);
      expect(w.events("PrObserved").slice(prs).map((e) => [e.actor, e.rejected])).toEqual([["github", null]]);
    });
    expect(resumes(w)).toEqual([]);
    expect(halted(w)).toBe(true);
    open();
    await w.factory.settled();
    expect(resumes(w).map((e) => e.payload)).toEqual([{ main: sha("C") }]);
    expect(halted(w)).toBe(false);
  });
});

// Main's state is not known. The readings that begin at the next alarm are held back; a newer reading of the same commit
// is taken; then the held ones arrive, and are dropped: they neither end nor start a halt.
type Way = readonly [name: string, setup: (w: World) => Promise<void>, held: number];
const WAYS: readonly Way[] = [
  ["the sweep while a ticket is busy", async (w) => void (await busy(w)), 1],
  ["the sweep after a push a webhook told of", async (w) => w.factory.mainMoved(), 1],
  ["a ProbeMain, with the sweep's own reading out beside it", async (w) => void (await probing(w)), 2],
];
describe.each(WAYS)("late readings: %s", (_, setup, n) => {
  const late = async (w: World, held: Main, newer: Main, restart: boolean): Promise<void> => {
    w.github.main = main("m0", "pending");
    await setup(w);
    const open = hold(w, n, held);
    const out: Factory = w.factory;
    const calls = w.github.count("observeMain");
    w.clock.advance(MIN);
    await out.alarm();
    await vi.waitFor(() => expect(w.github.count("observeMain") - calls).toBe(n));
    if (restart) await w.restart().start();
    w.github.main = newer;
    await w.send("MainObserved", newer, "github");
    open();
    await out.settled();
    if (n === 2) expect(w.effect("ProbeMain").map((e) => [e.state, e.result_seq])).toEqual([["done", null]]);
  };

  test.each([false, true])("green after red: still halted after five minutes more of a red main, then read green anew, it runs (restart: %s)", async (restart) => {
    const w = await new World().start();
    await late(w, main("m0", "pass"), main("m0", "fail"), restart);
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline" });
    await minutes(w, 5);
    expect(halted(w)).toBe(true);
    expect(w.events("Resumed")).toEqual([]);
    w.github.main = main("m0", "pass");
    await minutes(w);
    expect(halted(w)).toBe(false);
    expect(resumes(w).map((e) => e.payload)).toEqual([{ main: sha("m0") }]);
  });

  test.each([false, true])("red after green: never halted, and no red reading in the log (restart: %s)", async (restart) => {
    const w = await new World().start();
    await late(w, main("m0", "fail"), main("m0", "pass"), restart);
    await minutes(w, 2);
    expect(w.state.factory).toMatchObject({ halted: false, halt_seq: null, baseline: "green" });
    expect(w.events("Halted")).toEqual([]);
    expect(w.events("MainObserved").filter((e) => e.payload.ci === "fail")).toEqual([]);
  });
});

test("halted, with a green reading out: a pull request's reading names a newer commit, then the green one arrives; halted until that commit is green", async () => {
  const w = await new World().start();
  const t = await busy(w);
  await w.send("MainObserved", main("B", "fail"), "github");
  w.github.main = main("B", "fail");
  const open = hold(w, 1, main("B", "pass"));
  w.clock.advance(MIN);
  await w.factory.alarm();
  await vi.waitFor(() => expect(w.github.count("observeMain")).toBe(1));
  await prNames(w, t, "C");
  open();
  await w.factory.settled();
  expect(w.state.factory).toMatchObject({ halted: true, main_sha: sha("C") });
  w.github.main = main("C", "pending");
  await minutes(w, 2);
  expect(halted(w)).toBe(true);
  w.github.main = main("C", "pass");
  await minutes(w);
  expect(halted(w)).toBe(false);
  expect(resumes(w).map((e) => e.payload)).toEqual([{ main: sha("C") }]);
});

test("halted, with a reading of main out: three webhooks and three alarms begin no other", async () => {
  const w = await new World().start();
  await pushed(w, main("m1", "fail"));
  expect(halted(w)).toBe(true);
  const calls = w.github.count("observeMain");
  const open = hold(w, 1, main("m1", "pass"));
  w.clock.advance(MIN);
  await w.factory.alarm();
  await vi.waitFor(() => expect(w.github.count("observeMain") - calls).toBe(1));
  for (let i = 0; i < 3; i++) {
    w.factory.mainMoved();
    w.clock.advance(MIN);
    await w.factory.alarm();
  }
  expect(w.github.count("observeMain") - calls).toBe(1);
  open();
  await w.factory.settled();
  expect(resumes(w).map((e) => e.payload)).toEqual([{ main: sha("m1") }]);
});
