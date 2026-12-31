// The flaky-test alarm (T443): a file in which CI failed and then passed on the same commit of a pull request.
// The alarm's conditions take their list by hand; the sweep reads it from the log (server/flaky.ts, T444).
import { describe, expect, test } from "vitest";
import { fp, sha } from "../core/test/fixture.ts";
import type { FaultRow, Json, Observation, Seq, Sha, TicketId, Ts } from "../core/types.ts";
import { faultAction, faultEvents, type FlakyFile, type Tables } from "./faults.ts";
import { CI_FAILED, FLAKY_MS, FLAKY_READINGS, flakyFiles } from "./flaky.ts";
import { formatFaultBody } from "./github/alerts.ts";
import type { Sql, SqlValue } from "./sql.ts";
import { SCHEMA, memory } from "./test/harness.ts";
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

// The sweep's list from the log (T444): a failed reading of a pull request names the files, and a later reading of the same ticket saw that commit pass.
let runId = 1000;
const pushed = async (w: World, head?: Sha): Promise<TicketId> => {
  const id = await w.create();
  await w.approve(id);
  await w.lease(id);
  await w.push(id, head ?? sha(`flaky-head-${id}`));
  return id;
};
const reads = (w: World, id: TicketId, state: "fail" | "pass" | "pending", files?: Json, over: Partial<Observation> = {}) => {
  const at = over.head_sha ?? w.ticket(id).head_sha!;
  const ci = { sha: at, state, runs: [runId++], ...(state === "fail" ? { failed: ["test"], ...(files === undefined ? {} : { failed_in: files }) } : {}) };
  return w.send("PrObserved", w.sync(id, { ...over, ci: ci as Observation["ci"] }), "github");
};
const tsOf = (w: World, seq: number): Ts => w.events().find((e) => e.seq === seq)!.ts;
const listed = (w: World, now: Ts = w.clock.now()) => flakyFiles(w.db, now);

describe("flakyFiles, with a World", () => {
  test("a failed reading that names a file lists nothing until a pass on the same commit, which lists it with the ticket, the commit and both events", async () => {
    const w = await w0();
    const id = await pushed(w);
    const f = await reads(w, id, "fail", [FILE]);
    expect([f.rejected, f.actions]).toEqual([null, ["CIDone", "CiRetry"]]);
    expect(listed(w)).toEqual([]);
    const p = await reads(w, id, "pass");
    expect(p.rejected).toBeNull();
    expect(listed(w)).toEqual([{ file: FILE, ticket: id, sha: w.ticket(id).head_sha, failed: f.seq, passed: p.seq }]);
  });

  test("a failed reading of two files lists both, sorted; one that names none lists nothing", async () => {
    const w = await w0();
    const a = await pushed(w);
    const f = await reads(w, a, "fail", [FILE, OTHER]);
    const p = await reads(w, a, "pass");
    const b = await pushed(w);
    await reads(w, b, "fail", []);
    await reads(w, b, "pass");
    const at = w.ticket(a).head_sha!;
    expect(listed(w)).toEqual([OTHER, FILE].sort().map((file) => ({ file, ticket: a, sha: at, failed: f.seq, passed: p.seq })));
  });

  test("not for a commit that failed twice, a pass on another commit, or a pass before the failure; a pass after the two failures lists the first", async () => {
    const w = await w0();
    const [one, two, three] = ["server/one.test.ts", "server/two.test.ts", "server/three.test.ts"];
    const a = await pushed(w);
    await reads(w, a, "fail", [one]);
    const second = await reads(w, a, "fail", [one]);
    expect(second.rejected).toBeNull();
    const b = await pushed(w);
    await reads(w, b, "fail", [two]);
    const moved = sha("flaky-moved");
    expect((await reads(w, b, "pass", undefined, { head_sha: moved, diff_fp: fp(moved) })).rejected).toBeNull();
    const c = await pushed(w);
    await reads(w, c, "pass");
    await reads(w, c, "fail", [three]);
    expect(listed(w)).toEqual([]);
    const p = await reads(w, a, "pass", undefined, { head_sha: sha(`flaky-head-${a}`) });
    expect(p.rejected).toBeNull();
    expect(listed(w)).toEqual([{ file: one, ticket: a, sha: sha(`flaky-head-${a}`), failed: second.seq, passed: p.seq }]);
  });

  test("of two tickets with such a commit of one file the newer is listed, with its first pass; a file only the older names keeps the older", async () => {
    const w = await w0();
    const a = await pushed(w);
    const fa = await reads(w, a, "fail", [FILE, OTHER]);
    const pa = await reads(w, a, "pass");
    const b = await pushed(w);
    const fb = await reads(w, b, "fail", [FILE]);
    const pb = await reads(w, b, "pass");
    await reads(w, b, "pass");
    expect(listed(w)).toEqual([
      { file: FILE, ticket: b, sha: w.ticket(b).head_sha, failed: fb.seq, passed: pb.seq },
      { file: OTHER, ticket: a, sha: w.ticket(a).head_sha, failed: fa.seq, passed: pa.seq },
    ]);
  });

  test("with the pass three days after the failure: listed at the failure's ts + FLAKY_MS, not one millisecond later", async () => {
    const w = await w0();
    const id = await pushed(w);
    const f = await reads(w, id, "fail", [FILE]);
    w.clock.advance(3 * 24 * 3_600_000);
    const p = await reads(w, id, "pass");
    const end = tsOf(w, f.seq) + FLAKY_MS;
    expect(listed(w, end)).toEqual([{ file: FILE, ticket: id, sha: w.ticket(id).head_sha, failed: f.seq, passed: p.seq }]);
    expect(listed(w, end + 1)).toEqual([]);
  });
});

describe("flakyFiles, on rows of events written by hand", () => {
  interface Reading { ticket: number | null; state: string; sha?: string; failed_in?: Json; rejected?: string }
  const write = (db: Sql, at: Ts, r: Reading): Seq => {
    const ci: { [k: string]: Json } = { state: r.state, runs: [] };
    if (r.sha !== undefined) ci.sha = r.sha;
    if (r.failed_in !== undefined) ci.failed_in = r.failed_in;
    db.exec("INSERT INTO events (ts, kind, actor, ticket_id, payload, rejected, config_hash) VALUES (?, 'PrObserved', 'github', ?, ?, ?, 'c')",
      [at, r.ticket, JSON.stringify({ ci }), r.rejected ?? null]);
    return db.exec("SELECT max(seq) AS seq FROM events")[0]!.seq as Seq;
  };
  const S = sha("by-hand");

  test("a refused failure, a pass refused or of another ticket, commit or state, and a reading with no ticket or no sha list nothing; a real pass lists the file", async () => {
    const w = await w0();
    const now = w.clock.now();
    const db = w.db;
    write(db, now, { ticket: 1, state: "fail", sha: S, failed_in: ["a.ts"], rejected: "invalid" });
    write(db, now, { ticket: 1, state: "pass", sha: S });
    const f = write(db, now, { ticket: 2, state: "fail", sha: S, failed_in: ["b.ts"] });
    write(db, now, { ticket: 2, state: "pass", sha: S, rejected: "invalid" });
    write(db, now, { ticket: 3, state: "pass", sha: S });
    write(db, now, { ticket: 2, state: "pass", sha: sha("another") });
    write(db, now, { ticket: 2, state: "pending", sha: S });
    write(db, now, { ticket: null, state: "fail", sha: S, failed_in: ["c.ts"] });
    write(db, now, { ticket: null, state: "pass", sha: S });
    write(db, now, { ticket: 4, state: "fail", failed_in: ["d.ts"] });
    write(db, now, { ticket: 4, state: "pass" });
    expect(flakyFiles(db, now)).toEqual([]);
    const p = write(db, now, { ticket: 2, state: "pass", sha: S });
    expect(flakyFiles(db, now)).toEqual([{ file: "b.ts", ticket: 2, sha: S, failed: f, passed: p }]);
  });

  test("failed_in counts only as an array, of its source files the first FAILED_IN_MAX", async () => {
    const w = await w0();
    const now = w.clock.now();
    const odd: Json[] = ["server/x.ts", { a: "server/x.ts" }, null, [7, null, ["server/x.ts"], "../x.ts", "a b.ts", "notes.md", "server//x.ts"]];
    odd.forEach((failed_in, i) => {
      write(w.db, now, { ticket: 10 + i, state: "fail", sha: S, failed_in });
      write(w.db, now, { ticket: 10 + i, state: "pass", sha: S });
    });
    expect(flakyFiles(w.db, now)).toEqual([]);
    const f = write(w.db, now, { ticket: 20, state: "fail", sha: S, failed_in: ["d.ts", "c.ts", "b.ts", "a.ts"] });
    const p = write(w.db, now, { ticket: 20, state: "pass", sha: S });
    expect(flakyFiles(w.db, now)).toEqual(["b.ts", "c.ts", "d.ts"].map((file) => ({ file, ticket: 20, sha: S, failed: f, passed: p })));
  });

  test(`at most the newest ${FLAKY_READINGS} failed readings, through ci_failures, a pass through ticket_events; a reading of files found already reads nothing more`, async () => {
    const inner = memory();
    const seen: [string, readonly SqlValue[]][] = [];
    let log = false;
    const db: Sql = { ...inner, exec: (q, p = []) => (log && seen.push([q, p]), inner.exec(q, p)) };
    const w = await new World(db).start(1);
    await w.create();
    const now = w.clock.now();
    const [A, B] = ["server/a.test.ts", "server/b.test.ts"];
    const commits = [[1, B], [2, A], [3, A]] as const;
    const fails = commits.map(([ticket, file]) => {
      const f = write(inner, now, { ticket, state: "fail", sha: sha(`c${ticket}`), failed_in: [file] });
      return { f, p: write(inner, now, { ticket, state: "pass", sha: sha(`c${ticket}`) }) };
    });
    for (let i = 0; i < FLAKY_READINGS - 3; i++) write(inner, now, { ticket: 9, state: "fail", sha: S, failed_in: [] });
    log = true;
    expect(flakyFiles(db, now)).toEqual([
      { file: A, ticket: 3, sha: sha("c3"), failed: fails[2]!.f, passed: fails[2]!.p },
      { file: B, ticket: 1, sha: sha("c1"), failed: fails[0]!.f, passed: fails[0]!.p },
    ]);
    log = false;
    expect(seen.map(([, p]) => p)).toEqual([[now - FLAKY_MS], [3, fails[2]!.f, sha("c3")], [1, fails[0]!.f, sha("c1")]]);
    expect(seen.map(([q, p]) => inner.exec(`EXPLAIN QUERY PLAN ${q}`, p).map((d) => d.detail as string))).toEqual([
      ["SEARCH events USING INDEX ci_failures (ts>?)"],
      ["SEARCH events USING INDEX ticket_events (ticket_id=? AND seq>?)"],
      ["SEARCH events USING INDEX ticket_events (ticket_id=? AND seq>?)"],
    ]);
    expect(SCHEMA).toContain(`CREATE INDEX ci_failures ON events (ts) WHERE ${CI_FAILED};`);
    write(inner, now, { ticket: 9, state: "fail", sha: S, failed_in: [] });
    expect(flakyFiles(db, now).map((k) => [k.file, k.ticket])).toEqual([[A, 3]]);
  });
});

describe("flaky-test, raised and ended by the sweep", () => {
  test("raised after the pass, kept through an acknowledgement and another ticket's case, ended a week after the last, raised again by a new case; a restart keeps it", async () => {
    const w = await w0();
    const ofFile = () => Object.values(w.state.faults).filter((f) => f.class === "flaky-test" && f.subject === FILE);
    const flakySent = () => w.alerts.sent.filter((s) => s.fault.class === "flaky-test");
    const a = await pushed(w);
    const fa = await reads(w, a, "fail", [FILE]);
    await w.alarm();
    expect(ofFile()).toEqual([]);
    const pa = await reads(w, a, "pass");
    await w.alarm();
    const first = { file: FILE, ticket: a, sha: w.ticket(a).head_sha!, failed: fa.seq, passed: pa.seq };
    expect(ofFile()).toMatchObject([{ detail: first, resolved_seq: null }]);
    expect(w.alerts.issues.get(`ALERT: flaky-test ${FILE}`)).toBeDefined();

    w.clock.advance(2 * 24 * 3_600_000);
    await w.send("FaultAcked", { fault: ofFile()[0]!.id });
    const sent = flakySent().length;
    const b = await pushed(w);
    const fb = await reads(w, b, "fail", [FILE]);
    await reads(w, b, "pass");
    await w.alarm();
    expect(ofFile()).toMatchObject([{ detail: first, resolved_seq: null }]);

    w.clock.advance(tsOf(w, fb.seq) + FLAKY_MS - w.clock.now());
    await w.alarm();
    expect(ofFile()).toMatchObject([{ detail: first, resolved_seq: null }]);
    expect(flakySent()).toHaveLength(sent);
    w.clock.advance(1);
    await w.alarm();
    expect(ofFile()).toHaveLength(1);
    expect(ofFile()[0]!.resolved_seq).not.toBeNull();

    const c = await pushed(w);
    const fc = await reads(w, c, "fail", [FILE]);
    const pc = await reads(w, c, "pass");
    await w.alarm();
    const open = () => ofFile().filter((f) => f.resolved_seq === null);
    expect(open()).toMatchObject([{ detail: { file: FILE, ticket: c, sha: w.ticket(c).head_sha!, failed: fc.seq, passed: pc.seq } }]);
    const id = open()[0]!.id;
    w.restart();
    await w.factory.start();
    await w.alarm();
    expect(open().map((f) => f.id)).toEqual([id]);
    expect(ofFile()).toHaveLength(2);
  });
});
