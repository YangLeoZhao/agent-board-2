// The flaky-test alarm (T443): a file in which CI failed and then passed on the same commit of a pull request.
// Nothing raises it yet; these give the sweep its list by hand.
import { describe, expect, test } from "vitest";
import { sha } from "../core/test/fixture.ts";
import type { FaultRow, Json } from "../core/types.ts";
import { faultAction, faultEvents, type FlakyFile, type Tables } from "./faults.ts";
import { formatFaultBody } from "./github/alerts.ts";
import { ENV, World } from "./test/world.ts";

const timers = ENV.config.timers;
const FILE = "scripts/deploy/rollback.test.ts";
const OTHER = "server/do.test.ts";

const w0 = async () => {
  const w = await new World().start();
  await w.create();
  return w;
};
const tables = (w: World, over: Partial<Tables> = {}): Tables => ({
  factory: w.state.factory, tickets: Object.values(w.state.tickets), jobs: [], holders: [], runners: Object.values(w.state.runners),
  faults: [], effects: [], ts: (seq) => seq * 1000, lastEvent: () => ({ seq: 2, ts: 2000 }), resumed: () => null, invariant: () => ({ invariant: "OneJob", ticket: null, event: 1 }), accountNote: () => null, unverifiedSince: () => null, ...over,
});
const flaky = (file: string, over: Partial<FlakyFile> = {}): FlakyFile => ({ file, ticket: 7, sha: sha(file), failed: 20, passed: 21, ...over });
const detail = (k: FlakyFile): { [key: string]: Json } => ({ file: k.file, ticket: k.ticket, sha: k.sha, failed: k.failed, passed: k.passed });
const fault = (over: Partial<FaultRow>): FaultRow => ({
  id: 1, class: "flaky-test", subject: FILE, detail: detail(flaky(FILE)), raised_seq: 30, acked_seq: null, resolved_seq: null,
  notified_at: null, notify_count: 0, issue_number: null, ...over,
});
const raised = (k: FlakyFile) => ({ kind: "FaultRaised", payload: { class: "flaky-test", subject: k.file, detail: detail(k) } });
const ofClass = (w: World, v: Partial<Tables>) => faultEvents(tables(w, v), 0, timers)
  .filter((e) => e.kind === "FaultResolved" || e.payload.class === "flaky-test");

describe("flaky-test in faultEvents", () => {
  test("each listed file raises one alarm, in the list's order, with its file as subject and the five fields; no list and an empty list raise nothing", async () => {
    const w = await w0();
    const list = [flaky(FILE), flaky(OTHER, { ticket: 8, failed: 40, passed: 44 })];
    expect(ofClass(w, { flaky: list })).toEqual(list.map(raised));
    expect(ofClass(w, {})).toEqual([]);
    expect(ofClass(w, { flaky: [] })).toEqual([]);
  });

  test("a file with an open alarm, acknowledged or not, raises none though another commit is listed for it; another file beside it is raised", async () => {
    const w = await w0();
    const list = [flaky(FILE, { sha: sha("another"), failed: 50, passed: 51 }), flaky(OTHER)];
    expect(ofClass(w, { flaky: list, faults: [fault({})] })).toEqual([raised(list[1]!)]);
    expect(ofClass(w, { flaky: list, faults: [fault({ acked_seq: 31 })] })).toEqual([raised(list[1]!)]);
  });

  test("an acknowledged alarm whose file is listed stays; it ends when its file is not listed, with an empty list, and with no list", async () => {
    const w = await w0();
    const acked = fault({ acked_seq: 31 });
    expect(ofClass(w, { flaky: [flaky(FILE)], faults: [acked] })).toEqual([]);
    const resolved = { kind: "FaultResolved", payload: { fault: 1 } };
    expect(ofClass(w, { flaky: [flaky(OTHER)], faults: [acked] })).toEqual([resolved, raised(flaky(OTHER))]);
    expect(ofClass(w, { flaky: [], faults: [acked] })).toEqual([resolved]);
    expect(ofClass(w, { faults: [acked] })).toEqual([resolved]);
  });

  test("a file listed again after its alarm was resolved raises a new one, also for events older than the old alarm", async () => {
    const w = await w0();
    const done = fault({ acked_seq: 31, resolved_seq: 32 });
    const again = flaky(FILE, { sha: sha("again"), failed: 60, passed: 61 });
    expect(ofClass(w, { flaky: [again], faults: [done] })).toEqual([raised(again)]);
    const older = flaky(FILE, { failed: 10, passed: 11 });
    expect(older.failed).toBeLessThan(done.raised_seq);
    expect(ofClass(w, { flaky: [older], faults: [done] })).toEqual([raised(older)]);
  });
});

describe("flaky-test sentence", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const full = (id: string) =>
    `CI failed in ${FILE} on commit 0123456789 of T7, and passed on the same commit when the failed jobs ran again: the test that failed there fails at random. ` +
    "Two such failures in a row cost a ticket an attempt, and on main they halt the factory. Create a ticket to fix it. " +
    `This alarm ends by itself a week after the last such commit; \`scripts/factory ack ${id}\` stops the reminders.`;
  const d = { file: FILE, ticket: 7, sha: commit, failed: 20, passed: 21 };

  test("names the file, the commit's first 10 characters, the ticket and the fault to acknowledge", () => {
    expect(faultAction({ class: "flaky-test", detail: d, id: 12 })).toBe(full("12"));
    expect(faultAction({ class: "flaky-test", detail: d })).toBe(full("<fault>"));
  });

  test("a file, sha or ticket of another shape is not written", () => {
    const sha = `${"a".repeat(39)}Z`;
    for (const file of ["../etc/passwd.ts", "a file with words.ts", "server/a.md", 7, null]) {
      const text = faultAction({ class: "flaky-test", detail: { ...d, file, ticket: "7; and more", sha }, id: 12 })!;
      expect(text).toContain("CI failed in a file on commit ? of T?, and passed");
      for (const bad of [String(file), "7; and more", "a".repeat(39)]) expect(text).not.toContain(bad);
    }
  });

  test("the alert's body holds the sentence", () => {
    expect(formatFaultBody(fault({ id: 12, detail: d }), "")).toContain(full("12"));
  });
});

test("a FaultRaised of the class is kept with its detail, a second for the file is refused, and the next alarm alerts and resolves it", async () => {
  const w = await new World().start(1);
  const d = detail(flaky(FILE));
  expect(await w.send("FaultRaised", { class: "flaky-test", subject: FILE, detail: d })).toMatchObject({ rejected: null });
  const ofFile = () => Object.values(w.state.faults).filter((f) => f.class === "flaky-test" && f.subject === FILE);
  expect(ofFile()).toMatchObject([{ detail: d, resolved_seq: null }]);
  expect((await w.send("FaultRaised", { class: "flaky-test", subject: FILE, detail: d })).rejected).not.toBeNull();
  expect(ofFile()).toHaveLength(1);
  await w.alarm();
  expect(w.alerts.issues.get(`ALERT: flaky-test ${FILE}`)).toBeDefined();
  expect(ofFile()).toHaveLength(1);
  expect(ofFile()[0]!.resolved_seq).not.toBeNull();
});
