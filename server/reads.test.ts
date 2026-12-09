// The alarm's fault read (server/do.ts `tables`) and its invariant lookup touch only
// live rows, however long the history is. Each table is reached by a key, or through a
// partial index whose rows are live ones; none is scanned. And the rows read are the
// live ones (as server/store.test.ts checks of `loadForEvent`).
import { expect, test } from "vitest";
import { sha } from "../core/test/fixture.ts";
import type { TicketId } from "../core/types.ts";
import type { Tables } from "./faults.ts";
import type { Sql, SqlRow, SqlValue } from "./sql.ts";
import { init, rebuild } from "./store.ts";
import { SCHEMA, dump, memory } from "./test/harness.ts";
import { ENV, World } from "./test/world.ts";

// A database that keeps each statement it is given.
class Recorder implements Sql {
  readonly db = memory();
  log: [string, readonly SqlValue[]][] = [];
  exec(query: string, params: readonly SqlValue[] = []): SqlRow[] {
    this.log.push([query, params]);
    return this.db.exec(query, params);
  }
  transaction<R>(fn: () => R): R {
    return this.db.transaction(fn);
  }
}

// The partial indexes of live rows. `runners` holds machines, not history.
const LIVE = /^SCAN \w+ USING (COVERING )?INDEX (unsettled|open_fault|waiting_jobs|unraised|violations)$|^SCAN runners$/;

// The steps of the query plans of the statements `run` gives, that scan a table other than through a live index.
function scans(r: Recorder, run: () => void): string[] {
  r.log = [];
  run();
  return r.log.flatMap(([q, p]) => r.db.exec(`EXPLAIN QUERY PLAN ${q}`, p).map((x) => x.detail as string))
    .filter((d) => d.startsWith("SCAN ") && !LIVE.test(d));
}

const tables = (w: World): Tables => (w.factory as unknown as { tables(): Tables }).tables();

// Five alarms over the backoff: an effect whose call always fails is failed by the last.
async function backoff(w: World): Promise<void> {
  for (const s of [0, 5, 15, 60, 300]) (w.clock.advance(s * 1000), await w.alarm());
}

async function ackAll(w: World): Promise<void> {
  for (const f of Object.values(w.state.faults)) if (f.resolved_seq === null && f.acked_seq === null) await w.send("FaultAcked", { fault: f.id });
}

// A ticket the owner has put away: its PR closed, so it parked; its status posts failed;
// each fault was raised and acknowledged, the ticket archived, and every fault resolved.
async function shelved(w: World): Promise<void> {
  const t = await w.create();
  await w.approve(t);
  await w.lease(t);
  await w.push(t);
  await w.send("PrObserved", w.sync(t, { state: "closed" }), "github");
  await backoff(w);
  await w.alarm();
  await w.send("TicketArchived", { ticket: t });
  await ackAll(w);
  await w.alarm();
}

// A merged ticket, two shelved ones, failed status posts and a failed alert, every fault
// resolved; and a ticket merged outside, its fault acknowledged, then approved again: live.
async function history(): Promise<[World, Recorder, TicketId]> {
  const r = new Recorder();
  const w = await new World(r).start();
  const merged = await w.create();
  await w.toMerging(merged);
  await w.alarm();
  expect(w.ticket(merged).phase).toBe("merged");
  const again = await w.create();
  await w.approve(again);
  await w.lease(again);
  await w.push(again);
  await w.send("PrObserved", w.sync(again, { state: "closed", merged: true, merge_sha: sha("outside") }), "github");
  await w.alarm();
  await ackAll(w);
  await w.alarm();
  w.github.failures.postStatus = Infinity;
  w.alerts.failures = 5; // the next alert fails for good
  await shelved(w);
  await shelved(w);
  await w.approve(again);
  await w.alarm();
  expect(w.effects().filter((e) => e.state === "failed").map((e) => e.kind)).toEqual(expect.arrayContaining(["Notify", "PostStatus"]));
  expect(Object.values(w.state.faults).filter((f) => f.class === "merged-outside" && f.resolved_seq !== null)).toHaveLength(1);
  expect(Object.values(w.state.faults).filter((f) => f.resolved_seq === null)).toEqual([]);
  return [w, r, again];
}

// The entries of an index: the rows a read through it visits.
const entries = (r: Recorder, index: string): number =>
  r.db.exec("SELECT COALESCE(SUM(ncell), 0) AS n FROM dbstat WHERE name = ?", [index])[0]!.n as number;

test("the fault read reaches tickets, jobs, faults and failed effects only through live rows, and reads only those", async () => {
  const [w, r, again] = await history();
  const live = await w.create();
  await w.approve(live); // its build job waits for a runner, as again's does
  await w.send("FaultRaised", { class: "stuck", subject: `T${live}`, detail: {} }, "timer");
  let v: Tables | undefined;
  expect(scans(r, () => {
    v = tables(w);
    v.lastEvent(live);
    v.ts(1);
  })).toEqual([]);
  expect(v!.tickets.map((t) => t.id)).toEqual([again, live]);
  expect(v!.jobs.map((j) => j.id)).toEqual([w.ticket(again).job_id, w.ticket(live).job_id]);
  expect(v!.faults.map((f) => [f.class, f.subject])).toEqual([["stuck", `T${live}`]]);
  expect(v!.effects).toEqual([]);
  expect(["unsettled", "waiting_jobs", "open_fault", "unraised"].map((i) => entries(r, i))).toEqual([2, 2, 1, 0]);
  // What the read marked is written outside `step`, and rebuilt from the source.
  const into = memory();
  init(into, SCHEMA, { ...w.state.factory, tick_at: 0, halted: false, halt_reason: null, halt_seq: null, main_sha: null, main_seen_at: null, baseline_sha: null, baseline: "unknown", next_token: 1 });
  rebuild(r.db, into, ENV);
  expect(dump(into)).toBe(dump(r.db));
});

test("a failed effect is read until its fault is raised; then the read marks it with that fault, once, and leaves it", async () => {
  const r = new Recorder();
  const w = await new World(r).start();
  const t = await w.create();
  w.github.failures.postStatus = Infinity;
  await w.approve(t);
  await w.lease(t);
  await w.push(t);
  await backoff(w);
  const failed = w.effects().filter((e) => e.state === "failed").map((e) => e.id);
  expect(failed).not.toEqual([]);
  const writes = () => r.log.filter(([q]) => !q.startsWith("SELECT")).map(([, p]) => p);
  r.log = [];
  expect(tables(w).effects.map((e) => e.id)).toEqual(failed);
  expect(writes()).toEqual([]);
  await w.alarm(); // their faults are raised
  const faults = Object.values(w.state.faults).filter((f) => f.class === "effect-failed").map((f) => f.id);
  r.log = [];
  expect(tables(w).effects).toEqual([]);
  expect(writes()).toEqual(failed.map((id, i) => [faults[i], id]));
  r.log = [];
  tables(w);
  expect(writes()).toEqual([]);
});

test("the invariant lookup reaches the last InvariantViolated through its index, however many events came before or since", async () => {
  const [w, r] = await history();
  await w.send("InvariantViolated", { invariant: "OneJob", ticket: 1, event: 2 }, "server");
  await w.send("InvariantViolated", { invariant: "SlotShape", ticket: 2, event: 3 }, "server");
  for (let i = 0; i < 5; i++) await w.create();
  const v = tables(w);
  let found: unknown;
  expect(scans(r, () => void (found = v.invariant()))).toEqual([]);
  expect(found).toEqual({ invariant: "SlotShape", ticket: 2, event: 3 });
});

test("the CI timeout finds a ticket's reruns by key, not by scanning the effects", async () => {
  const [w, r] = await history();
  const t = await w.create();
  await w.approve(t);
  await w.lease(t);
  await w.push(t);
  await w.send("PrObserved", w.sync(t, { ci: { sha: w.ticket(t).head_sha!, state: "fail", runs: [1] } }), "github"); // a rerun
  r.log = [];
  w.factory.nextAlarm();
  const reruns = r.log.filter(([q]) => q.includes("kind = 'RerunCi'"));
  expect(reruns.map(([, p]) => p[0])).toContain(t);
  expect(new Set(reruns.flatMap(([q, p]) => r.db.exec(`EXPLAIN QUERY PLAN ${q}`, p).map((x) => x.detail)))).toEqual(new Set(["SEARCH effects USING INDEX reruns (ticket_id=?)"]));
});
