// The alarm's fault read (server/do.ts `tables`) and its invariant lookup touch only
// live rows, however long the history is. Each table is reached by a key, or through a
// partial index whose rows are live ones; none is scanned. And the rows read are the
// live ones (as server/store.test.ts checks of `loadForEvent`).
import { expect, test } from "vitest";
import { initial, sha } from "../core/test/fixture.ts";
import { RUNNER_PROTOCOL, type TicketId } from "../core/types.ts";
import type { Tables } from "./faults.ts";
import type { Sql, SqlRow, SqlValue } from "./sql.ts";
import { unverifiedSince } from "./observer.ts";
import { init, rebuild } from "./store.ts";
import { MemoryBucket } from "./test/bucket.ts";
import { SCHEMA, dump, memory } from "./test/harness.ts";
import { owner } from "./owner.ts";
import { RunnerApi, leasedMain } from "./runner-api.ts";
import { OWNER_TOKEN, ownerAuth } from "./test/access.ts";
import { ENV, World, credential } from "./test/world.ts";

// A database that keeps each statement it is given.
class Recorder implements Sql {
  readonly db = memory();
  log: [string, readonly SqlValue[]][] = [];
  exec(query: string, params: readonly SqlValue[] = []): SqlRow[] {
    this.log.push([query, params]);
    return this.db.exec(query, params);
  }
  iterate(query: string, params: readonly SqlValue[] = []): Iterable<SqlRow> {
    this.log.push([query, params]);
    return this.db.iterate(query, params);
  }
  transaction<R>(fn: () => R): R {
    return this.db.transaction(fn);
  }
}

// The partial indexes of live rows. `runners` holds machines, not history.
const LIVE = /^SCAN \w+ USING (COVERING )?INDEX (unsettled|open_fault|waiting_jobs|expiring|unraised|violations|live_fix)$|^SCAN runners$/;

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
    v.resumed(1, [1]);
    v.ts(1);
  })).toEqual([]);
  expect(v!.tickets.map((t) => t.id)).toEqual([again, live]);
  expect(v!.jobs.map((j) => j.id)).toEqual([w.ticket(again).job_id, w.ticket(live).job_id]);
  expect(v!.faults.map((f) => [f.class, f.subject])).toEqual([["stuck", `T${live}`]]);
  expect(v!.holders).toEqual([]);
  expect(v!.effects).toEqual([]);
  expect(["unsettled", "waiting_jobs", "expiring", "open_fault", "unraised"].map((i) => entries(r, i))).toEqual([2, 2, 0, 1, 0]);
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

test("alarm() and nextAlarm() touch only live rows even with many merged tickets, done effects, done jobs, and resolved faults (#113)", async () => {
  const r = new Recorder();
  const w = await new World(r).start();

  // Seed one live CI-pending ticket and one live fault with a pending Notify effect.
  const live = await w.create();
  await w.approve(live);
  await w.lease(live);
  await w.push(live);
  await w.send("FaultRaised", { class: "stuck", subject: `T${live}`, detail: {} }, "timer");

  // Seed 200 dead rows of every kind: merged tickets (which keep pr = 'open'!), done Notify effects, done jobs, resolved faults.
  const DEAD = 200;
  r.db.transaction(() => {
    for (let i = 1; i <= DEAD; i++) {
      const pr = 10_000 + i;
      r.db.exec(
        "INSERT INTO tickets (title, body, spec_hash, version, created_seq, phase, phase_seq, pr, pr_number, head_sha, ci, merge_sha, merge_rec, archived) VALUES (?, '', 'h', 1, 1, 'merged', 1, 'open', ?, ?, 'pass', ?, ?, 1)",
        [`merged-${i}`, pr, sha(`m${i}`), sha(`mm${i}`), JSON.stringify({ pr, head_sha: sha(`m${i}`), merge_sha: sha(`mm${i}`), main_sha: sha(`b${i}`), at: 1 })],
      );
      r.db.exec(
        "INSERT INTO effects (kind, payload, created_seq, due, state, attempts) VALUES ('Notify', '{\"fault\":1}', 1, 0, 'done', 1)",
      );
      r.db.exec(
        "INSERT INTO jobs (ticket_id, approval_no, kind, cause, inputs, state, max_gen, outcome, created_seq, settled_seq) VALUES (1, 1, 'build', 'approve', '{}', 'succeeded', 1, 'pushed', 1, 2)",
      );
      r.db.exec(
        "INSERT INTO faults (class, subject, detail, raised_seq, resolved_seq) VALUES ('stuck', ?, '{}', 1, 2)",
        [`T${10_000 + i}`],
      );
    }
  });

  // Hold the alert port so the Notify stays running while we inspect alarm/nextAlarm plans.
  let release!: () => void;
  w.alerts.gate = new Promise<void>((res) => { release = res; });

  r.log = [];
  await w.factory.alarm();
  w.factory.nextAlarm();
  const stmts = [...r.log];
  release();
  await w.factory.settled();

  // Every SELECT plan in alarm()/nextAlarm() must visit only O(live) rows:
  // 1. Never do a full table SCAN (except `runners` and `factory`).
  // 2. Never do an unbounded INTEGER PRIMARY KEY range scan like `(rowid<?)` (which dueEffects' IN_ORDER did before `live_notify`).
  // 3. Never SCAN an index whose entry count grew with the DEAD rows.
  // 4. Never SEARCH `pr_of` by `pr=?` alone (merged tickets keep `pr = 'open'`, so `pr_of` holds every merged ticket).
  const badPlans: string[] = [];
  for (const [q, p] of stmts) {
    if (!q.trimStart().toUpperCase().startsWith("SELECT")) continue;
    for (const row of r.db.exec(`EXPLAIN QUERY PLAN ${q}`, p)) {
      const d = row.detail as string;
      if (/^SCAN (?!runners\b|factory\b)\w+$/.test(d)) {
        badPlans.push(`${d}  <--  ${q}`);
        continue;
      }
      if (/INTEGER PRIMARY KEY \(rowid[<>]/.test(d)) {
        badPlans.push(`${d}  <--  ${q}`);
        continue;
      }
      if (/USING (?:COVERING )?INDEX pr_of \(pr=\?\)/.test(d)) {
        badPlans.push(`${d} [pr_of holds all ${entries(r, "pr_of")} merged tickets]  <--  ${q}`);
        continue;
      }
      const scanIdx = /^SCAN \w+ USING (?:COVERING )?INDEX (\w+)/.exec(d)?.[1];
      if (scanIdx !== undefined && entries(r, scanIdx) >= DEAD) {
        badPlans.push(`${d} [index ${scanIdx} has ${entries(r, scanIdx)} entries]  <--  ${q}`);
      }
    }
  }
  expect(badPlans).toEqual([]);
  // Specifically verify live_notify and unsettled are small (bounded by live rows, not DEAD).
  expect(entries(r, "unsettled")).toBeLessThan(10);
  expect(entries(r, "live_notify")).toBeLessThan(10);
  // Verify notifying() reads from the table (via live_notify), not an in-memory map:
  // a running Notify row inserted directly into `effects` suppresses repeat alerts for its fault.
  const faultId = Object.values(w.state.faults).find((f) => f.resolved_seq === null)!.id;
  r.db.exec(
    "INSERT INTO effects (kind, payload, created_seq, due, state, attempts) VALUES ('Notify', ?, 1, 0, 'running', 1)",
    [JSON.stringify({ fault: faultId })],
  );
  const notifying = (w.factory as unknown as { notifying(): Set<number> }).notifying();
  expect(notifying.has(faultId)).toBe(true);
});

test("scheduled export runs outside the 60s alarm hot path and pages its reads by primary key (#145)", async () => {
  const { Factory } = await import("./do.ts");
  const r = new Recorder();
  const w = await new World(r).start();
  const bucket = new MemoryBucket();
  const f = new Factory(
    r,
    {
      github: w.github,
      alerts: w.alerts,
      clock: w.clock,
      env: w.factory.x.env,
      schema: SCHEMA,
      config_hash: w.factory.config_hash,
      export: { bucket, interval_ms: 3_600_000 },
    },
    async () => {},
  );
  await w.create();

  // First alarm triggers the initial export: every table is read in chunks by rowid, a range
  // of the primary key (export.ts), the hourly snapshot.
  const chunkRead = /^SELECT \* FROM (\w+) WHERE rowid BETWEEN \? AND \? ORDER BY rowid$/;
  r.log = [];
  await f.alarm();
  await f.settled();
  const read = new Set(r.log.map(([q]) => chunkRead.exec(q)?.[1]).filter((t) => t !== undefined));
  expect([...read].sort()).toEqual(["events", "factory", "runners", "schema_migrations", "tickets"]); // every table with rows

  // Subsequent 60s alarms between hourly exports execute ZERO export or readUnlogged queries.
  r.log = [];
  w.clock.advance(60_000);
  await f.alarm();
  await f.settled();
  expect(r.log.filter(([q]) => chunkRead.test(q) || q.includes("rowid - 1"))).toEqual([]);
});

// One load per reading (#217): an applied reading loads the working set once, where a preview
// loaded it first; and a limited runner's poll with its flag unchanged loads it not at all.
test("an alarm loads the working set once per event it writes, and a repeated limited poll none", async () => {
  const r = new Recorder();
  const w = await new World(r).start();
  await w.send("MainObserved", w.github.main, "github");
  const t = await w.create();
  await w.toMerge(t);
  const loads = () => r.log.filter(([q]) => q.includes("pr = 'open' AND pr_number = ?")).length; // loadForEvent's ticket read
  const written = w.events().length;
  r.log = [];
  await w.alarm();
  const kinds = w.events().slice(written).map((e) => e.kind);
  expect(kinds).toContain("PrObserved");
  expect(loads()).toBe(kinds.length + 1); // and the reading of main, which changed nothing and was not written
  const api = new RunnerApi(w.factory);
  const poll = async () => (await api.handle(new Request("http://factory/runner/lease", {
    method: "POST", headers: { authorization: `Bearer ${credential(1)}` },
    body: JSON.stringify({ limited: true, config_hash: w.factory.config_hash, protocol: RUNNER_PROTOCOL }),
  }))).status;
  expect(await poll()).toBe(204);
  r.log = [];
  expect(await poll()).toBe(204);
  expect(loads()).toBe(0);
});

// A long history of other tickets and jobs, and of the ticket's own verified readings (#217).
test("the lease lookup reads only its ticket's events, and the fingerprint history stops at the first verified reading", () => {
  const r = new Recorder();
  init(r.db, SCHEMA, initial().factory);
  const many = (n: number) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n})`;
  r.db.exec(`${many(5000)} INSERT INTO events (seq, ts, kind, actor, ticket_id, job_id, payload, actions, config_hash)
    SELECT i, i, 'LeaseGranted', 'runner:1', 1 + i % 50, i, json_object('token', i, 'main_sha', 'm'), '[]', 'c' FROM n`);
  r.db.exec(`${many(2000)} INSERT INTO events (seq, ts, kind, actor, ticket_id, payload, actions, config_hash)
    SELECT 5000 + i, 5000 + i, 'PrObserved', 'github', 7, json_object('diff_fp', CASE WHEN i > 1998 THEN NULL ELSE 'f' END), '[]', 'c' FROM n`);
  expect(scans(r, () => expect(leasedMain(r, 1 + 4321 % 50, 4321, 4321)).toBe("m"))).toEqual([]);
  // Rows SQLite hands back: every one a statement returns, and those an iteration takes.
  let rows = 0;
  const counted: Sql = {
    exec: (q, p) => { const out = r.db.exec(q, p); rows += out.length; return out; },
    *iterate(q, p) { for (const x of r.db.iterate(q, p)) (rows++, yield x); },
    transaction: (fn) => r.db.transaction(fn),
  };
  expect(unverifiedSince(counted, 7, 0)).toBe(6999);
  expect(rows).toBe(3);
});

// The page boundary of `GET /tickets/:id` (#100): a history that exactly fills the page has nothing older.
test("a ticket whose events exactly fill the page reports no older events", async () => {
  const w = await new World().start(1);
  const ticket = await w.create();
  const auth = await ownerAuth(async () => []);
  const read = async (n: number) => {
    const res = await owner(w.factory, auth, new Request(`http://factory/tickets/${ticket}?events=${n}`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: unknown[]; has_older_events: boolean };
    return [body.events.length, body.has_older_events];
  };
  expect(await read(1)).toEqual([1, false]);
  await w.send("TicketEdited", { ticket, version: 1, title: "x", body: "" });
  expect(await read(1)).toEqual([1, true]);
  expect(await read(2)).toEqual([2, false]);
});

// The owner's browser is signed in by a cookie, and only a command that is not a GET needs an
// `Idempotency-Key`; so no GET may change anything, even on a path that also takes a POST.
test("no GET of the owner's interface writes to the database", async () => {
  const w = await new World().start();
  const t = await w.create();
  await w.toMerge(t);
  const auth = await ownerAuth(async () => []);
  const state = (path: string) => ({ path, dump: dump(w.db), changes: w.db.exec("SELECT total_changes() AS n")[0]!.n });
  const reads = ["/healthz", "/factory", "/faults", "/faults?open=1", "/proposals", "/metrics", "/day", "/events", "/tickets",
    `/tickets/${t}`, `/tickets/${t}/diagnose`, "/jobs/1", "/factory/fresh-start", "/factory/import?prefix="];
  const commands = ["/factory/halt", "/factory/resume", "/factory/door", "/factory/seats", "/factory/sql", "/runners", "/runners/1",
    "/faults/1/ack", `/tickets/${t}/approve`, `/tickets/${t}/stop`, `/tickets/${t}/archive`];
  for (const [paths, status] of [[reads, 200], [commands, 404]] as const) {
    for (const path of paths) {
      const before = state(path);
      const res = await owner(w.factory, auth, new Request(`http://factory${path}`, {
        method: "GET",
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": "k", "content-type": "application/json" },
      }));
      expect({ path, status: res.status }).toEqual({ path, status });
      expect(state(path)).toEqual(before);
    }
  }
});
