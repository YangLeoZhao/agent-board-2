// The Durable Object in workerd itself, through miniflare: server/do.ts and every
// module it imports, with wrangler.toml's date, flags and class name. Node's
// SQLite is a stand-in elsewhere in these tests; here `durableSql` meets the real
// `ctx.storage`: each refused constraint must be a ConstraintError, foreign keys
// must be enforced, and `transactionSync` must roll back.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ENV, World } from "./test/world.ts";
import { MANIFEST_KEY, dumpAll, exportSnapshot, restoreSnapshot, type Manifest } from "./export.ts";
import { restoredNote } from "./import.ts";
import { runSeed } from "./sim/world.ts";
import { apply } from "./store.ts";
import { MemoryBucket } from "./test/bucket.ts";
import { SCHEMA, memory } from "./test/harness.ts";
import { stdio, toml } from "./test/workerd.ts";
import { LATEST_MIGRATION } from "./migrations.ts";

const OLD_TICKET_PARK = "('budget-work', 'budget-env', 'pr-closed', 'merged-outside', 'workflow-change', 'token-leak')";
const NEW_TICKET_PARK = "('budget-work', 'budget-env', 'pr-closed', 'merged-outside', 'workflow-change', 'token-leak', 'superseded')";
const OLD_EVENT_KIND =
  "('TicketCreated', 'TicketEdited', 'Approved', 'Stopped', 'Halted', 'Resumed', 'TicketArchived', 'FaultAcked', 'RunnerRegistered', 'RunnerDisabled', 'LeaseGranted', 'RunnerLimited', 'RunnerRecovered', 'JobReported', 'LeaseExpired', 'CiTimedOut', 'FaultRaised', 'FaultResolved', 'PrObserved', 'MainObserved', 'BranchAnswered', 'MergeAnswered', 'EffectFailed', 'InvariantViolated', 'HistoryStarted', 'FixProposed', 'FixChecked', 'FixStep', 'DoorSet', 'OutsideReviewed', 'SeatsSet', 'SeatReported', 'PauseSet')";
const NEW_EVENT_KIND = OLD_EVENT_KIND.replace(")", ", 'TicketSuperseded')");
const NEXT_SCHEMA = SCHEMA.replaceAll(OLD_TICKET_PARK, NEW_TICKET_PARK).replace(OLD_EVENT_KIND, NEW_EVENT_KIND);

const ROOT = new URL("..", import.meta.url).pathname;
const BINDINGS = "[[durable_objects.bindings]]";
const CLASS = toml("class_name", BINDINGS) as string;
const NOW = 4_102_444_800_000; // 2100: an alarm set from the virtual clock never fires during the test

// The module and everything it imports, as workerd modules with their types stripped.
function modules(path: string, out = new Map<string, string>()): Map<string, string> {
  const js = stripTypeScriptTypes(readFileSync(join(ROOT, path), "utf8"));
  out.set(path, js);
  for (const [, spec] of js.matchAll(/from "(\.{1,2}\/[^"]+)"/g)) {
    const dep = relative(ROOT, join(ROOT, dirname(path), spec!));
    if (!out.has(dep)) modules(dep, out);
  }
  return out;
}

// The object, wired to an alert channel that records and a GitHub that is never
// called here, plus a `fetch` through which the test drives it.
const ENTRY = `
import { Factory, factoryObject } from "./server/do.ts";
import { LATEST_MIGRATION, MIGRATIONS, currentVersion } from "./server/migrations.ts";
import { ConstraintError, durableSql } from "./server/sql.ts";
import { init } from "./server/store.ts";
import { dumpAll, restoreSnapshot } from "./server/export.ts";
const sent = [];
let now = ${NOW};
const unused = () => Promise.reject(new Error("GitHub is not called here"));
const wire = (env) => ({
  github: { observePr: unused, observeMain: unused, mergePr: unused, updateBranch: unused, rerunCi: unused, postStatus: unused, changedLines: unused, mintToken: unused },
  alerts: { notify: (fault) => fault.subject === "effect:hang" ? new Promise(() => {}) : (sent.push(fault), Promise.resolve({ issue_number: 7 })) },
  clock: { now: () => now },
  env: { config: env.CONFIG, prompts: env.PROMPTS },
  schema: env.SCHEMA,
  config_hash: "c".repeat(64),
});
const brokenMigrations = [
  ...MIGRATIONS,
  {
    version: LATEST_MIGRATION + 1,
    description: "partial write then failure in workerd",
    statements: [
      "CREATE TABLE should_not_persist (id INTEGER PRIMARY KEY)",
      "THIS IS NOT VALID SQL",
    ],
  },
];
export class ${CLASS} extends factoryObject(wire) {
  constructor(ctx, env) { super(ctx, env); this.ctx = ctx; this.env = env; }
  async fetch(request) {
    const q = await request.json();
    const db = this.factory.x.db;
    const run = (fn) => { try { return { rows: fn() }; } catch (e) { return { error: { constraint: e instanceof ConstraintError, message: e.message } }; } };
    switch (q.op) {
      case "exec": return Response.json(run(() => db.exec(q.query, q.params)));
      case "calls": return Response.json(this.factory.dbCalls());
      case "rollback": return Response.json(run(() => db.transaction(() => { db.exec(q.query); throw new Error("boom"); })));
      case "submit": now += 1000; return Response.json(await this.factory.submit({ ts: now, ...q.event }));
      case "alarm":
        try { await this.alarm(); } catch (e) { return Response.json({ error: e.message, alarm: await this.ctx.storage.getAlarm() }); }
        return Response.json({ sent, alarm: await this.ctx.storage.getAlarm(), now });
      case "tick": now += q.ms; return Response.json(now);
      case "getAlarm": return Response.json(await this.ctx.storage.getAlarm());
      case "brokenStart": {
        const f = new Factory(db, { ...wire(this.env), migrations: brokenMigrations }, (at) => this.ctx.storage.setAlarm(at));
        let error = null;
        try { await f.start(); } catch (e) { error = e.message; }
        return Response.json({
          error,
          version: currentVersion(db),
          leaked: db.exec("SELECT name FROM sqlite_master WHERE name = 'should_not_persist'"),
        });
      }
    }
  }
}
const enumUpgradeMigrations = [
  ...MIGRATIONS,
  {
    version: LATEST_MIGRATION + 1,
    description: "extend tickets.park_reason and events.kind triggers in workerd (#166)",
    statements: [
      "DROP TRIGGER tickets_park_reason_insert",
      "CREATE TRIGGER tickets_park_reason_insert BEFORE INSERT ON tickets WHEN NEW.park_reason IS NOT NULL AND NEW.park_reason NOT IN ${NEW_TICKET_PARK} BEGIN SELECT RAISE(ABORT, 'invalid tickets.park_reason'); END",
      "DROP TRIGGER tickets_park_reason_update",
      "CREATE TRIGGER tickets_park_reason_update BEFORE UPDATE OF park_reason ON tickets WHEN NEW.park_reason IS NOT NULL AND NEW.park_reason NOT IN ${NEW_TICKET_PARK} BEGIN SELECT RAISE(ABORT, 'invalid tickets.park_reason'); END",
      "DROP TRIGGER events_kind_insert",
      "CREATE TRIGGER events_kind_insert BEFORE INSERT ON events WHEN NEW.kind NOT IN ${NEW_EVENT_KIND} BEGIN SELECT RAISE(ABORT, 'invalid events.kind'); END",
    ],
  },
];
export class EnumUpgradeFactory extends factoryObject((env) => ({ ...wire(env), schema: env.NEXT_SCHEMA, migrations: enumUpgradeMigrations })) {
  constructor(ctx, env) {
    const db = durableSql(ctx.storage);
    let refusedBefore = { ticket: null, event: null };
    if (db.exec("SELECT name FROM sqlite_master WHERE name = 'factory'").length === 0) {
      init(db, env.SCHEMA, {
        id: 1, halted: false, halt_reason: null, halt_seq: null, main_sha: null, main_seen_at: null,
        baseline_sha: null, baseline: "unknown", next_token: 1, config_hash: "c".repeat(64), tick_at: 1000,
      });
      db.exec("INSERT INTO runners (name, token_hash) VALUES ('r1', ?)", ["a".repeat(64)]);
      db.exec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1000, 'TicketCreated', 'owner:leo', '{}', ?)", ["c".repeat(64)]);
      db.exec("INSERT INTO tickets (title, body, spec_hash, created_seq, phase_seq) VALUES ('T1', 'body', ?, 1, 1)", ["s".repeat(64)]);
      db.exec("INSERT INTO jobs (ticket_id, kind, approval_no, cause, inputs, state, outcome, max_gen, created_seq) VALUES (1, 'build', 1, 'approve', '{}', 'succeeded', 'pushed', 1, 1)");
      db.exec("INSERT INTO effects (kind, ticket_id, payload, due, created_seq) VALUES ('Notify', 1, '{}', 2000, 1)");
      db.exec("UPDATE tickets SET effect_id = 1 WHERE id = 1");
      try { db.exec("UPDATE tickets SET phase = 'parked', park_reason = 'superseded' WHERE id = 1"); } catch (e) { refusedBefore.ticket = { constraint: e instanceof ConstraintError, message: e.message }; }
      try { db.exec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1001, 'TicketSuperseded', 'owner:leo', '{}', ?)", ["c".repeat(64)]); } catch (e) { refusedBefore.event = { constraint: e instanceof ConstraintError, message: e.message }; }
    }
    super(ctx, env);
    this.refusedBefore = refusedBefore;
  }
  async fetch() {
    const db = this.factory.x.db;
    const tryExec = (q, p = []) => { try { db.exec(q, p); return { ok: true }; } catch (e) { return { ok: false, constraint: e instanceof ConstraintError, message: e.message }; } };
    const beforeCounts = {
      tickets: db.exec("SELECT id, title, phase, park_reason, effect_id FROM tickets ORDER BY id"),
      jobs: db.exec("SELECT id, ticket_id, kind, state FROM jobs ORDER BY id"),
      events: db.exec("SELECT seq, kind, actor FROM events ORDER BY seq"),
    };
    const updateExistingTicket = tryExec("UPDATE tickets SET phase = 'parked', park_reason = 'superseded' WHERE id = 1");
    const insertNewTicket = tryExec("INSERT INTO tickets (title, body, spec_hash, created_seq, phase, phase_seq, park_reason) VALUES ('T2', 'b', ?, 1, 'parked', 1, 'superseded')", ["s".repeat(64)]);
    const badTicket = tryExec("UPDATE tickets SET park_reason = 'bogus' WHERE id = 1");
    const insertNewEvent = tryExec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1002, 'TicketSuperseded', 'owner:leo', '{}', ?)", ["c".repeat(64)]);
    const badEvent = tryExec("INSERT INTO events (ts, kind, actor, payload, config_hash) VALUES (1003, 'BogusKind', 'owner:leo', '{}', ?)", ["c".repeat(64)]);
    const appendOnlyUpdate = tryExec("UPDATE events SET actor = 'x' WHERE seq = 1");
    const appendOnlyDelete = tryExec("DELETE FROM events WHERE seq = 1");
    return Response.json({
      version: currentVersion(db),
      refusedBefore: this.refusedBefore,
      beforeCounts,
      updateExistingTicket,
      insertNewTicket,
      badTicket,
      insertNewEvent,
      badEvent,
      appendOnlyUpdate,
      appendOnlyDelete,
      alarm: await this.ctx.storage.getAlarm(),
    });
  }
}
export class BrokenFactory extends factoryObject((env) => ({ ...wire(env), migrations: brokenMigrations })) {
  constructor(ctx, env) {
    const db = durableSql(ctx.storage);
    if (db.exec("SELECT name FROM sqlite_master WHERE name = 'factory'").length === 0) {
      init(db, env.SCHEMA, {
        id: 1, halted: false, halt_reason: null, halt_seq: null, main_sha: null, main_seen_at: null,
        baseline_sha: null, baseline: "unknown", next_token: 1, config_hash: "c".repeat(64), tick_at: 1000,
      });
    }
    super(ctx, env);
  }
  async fetch() { return Response.json({ ok: true }); }
}
// A fresh start (server/fresh.ts) on the real storage, its R2 export a map. "restart" is a
// new Factory on the same storage, as a restart of the object gives.
const objects = new Map();
const bucket = { get: async (k) => objects.get(k) ?? null, put: async (k, v) => void objects.set(k, v), delete: async (k) => void objects.delete(k), list: async (p) => [...objects.keys()].filter((k) => k.startsWith(p)).sort() };
const freshWire = (env) => ({ ...wire(env), alerts: { notify: unused, isClosed: async () => true }, export: { bucket } });
export class FreshFactory extends factoryObject(freshWire) {
  constructor(ctx, env) { super(ctx, env); this.ctx = ctx; this.env = env; }
  async fetch(request) {
    const q = await request.json();
    const db = this.factory.x.db;
    const ev = (kind, payload) => this.factory.submit({ ts: (now += 1000), actor: "owner:leo", ticket_id: null, dedup: null, kind, payload });
    switch (q.op) {
      case "seed":
        await ev("RunnerRegistered", { name: "r1", token_hash: "a".repeat(64) });
        await ev("TicketCreated", { title: "t1", body: "b" });
        await ev("TicketCreated", { title: "t2", body: "b" });
        await ev("Halted", { reason: "owner", note: null });
        return Response.json({ ok: true });
      case "fresh": {
        now += 1000;
        const plan = await this.factory.freshPlan();
        const fail = (at) => { if (at === q.crashAt) throw new Error("restart at " + at); };
        try { return Response.json({ done: await this.factory.freshStart("owner:leo", plan.confirm, fail) }); } catch (e) { return Response.json({ error: e.message }); }
      }
      case "restart":
        this.factory = new Factory(db, freshWire(this.env), (at) => this.ctx.storage.setAlarm(at));
        await this.factory.start();
        return Response.json({ ok: true });
      case "state":
        return Response.json({
          events: db.exec("SELECT seq, kind FROM events ORDER BY seq"),
          tickets: db.exec("SELECT id FROM tickets ORDER BY id"),
          runners: db.exec("SELECT id, name FROM runners"),
          version: currentVersion(db),
          tables: db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*' ORDER BY name").map((r) => r.name),
          archives: [...objects.keys()].filter((k) => k.startsWith("archive/") && k.endsWith("manifest.json")).length,
        });
    }
  }
}
// A restore (server/export.ts) into a new object's storage: an export made elsewhere, loaded as
// data, then the factory started on it, as a start after the restore would.
export class RestoredFactory {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async alarm() {}
  async fetch(request) {
    const objects = new Map(Object.entries(await request.json()));
    const db = durableSql(this.ctx.storage);
    try {
      const m = await restoreSnapshot({ get: async (k) => objects.get(k) ?? null }, db, this.env.SCHEMA);
      const tables = dumpAll(db);
      await new Factory(db, wire(this.env), (at) => this.ctx.storage.setAlarm(at)).start();
      return Response.json({ seq: m.seq, tables });
    } catch (e) { return Response.json({ error: e.message }); }
  }
}
// An import (server/import.ts) into an empty object on the real storage, from an export in a map.
// "restart" is a new Factory on the same storage.
const exported = new Map();
const importWire = (env) => ({ ...wire(env), recovery: { factoryRefs: async () => [], openAlerts: async () => [] }, export: { bucket: { get: async (k) => exported.get(k) ?? null, put: async () => {}, delete: async () => {}, list: async () => [] } } });
export class ImportFactory extends factoryObject(importWire) {
  constructor(ctx, env) { super(ctx, env); this.ctx = ctx; this.env = env; }
  async fetch(request) {
    const q = await request.json();
    const db = this.factory.x.db;
    switch (q.op) {
      case "put": for (const [k, v] of Object.entries(q.objects)) exported.set(k, v); return Response.json({ ok: true });
      case "import": {
        now += 1000;
        const plan = await this.factory.importPlan("");
        const fail = (at) => { if (at === q.crashAt) throw new Error("restart at " + at); };
        try { return Response.json({ done: await this.factory.importHistory("owner:cli", "", plan.confirm, fail) }); } catch (e) { return Response.json({ error: e.message, refused: e.refusals ?? null }); }
      }
      case "restart":
        this.factory = new Factory(db, importWire(this.env), (at) => this.ctx.storage.setAlarm(at));
        await this.factory.start();
        return Response.json({ ok: true });
      case "state": return Response.json({ tables: dumpAll(db), copies: db.exec("SELECT name FROM sqlite_master WHERE name GLOB 'import_*'").length });
    }
  }
}
export default {
  fetch: (request, env) => {
    const path = new URL(request.url).pathname;
    if (path === "/import") return env.IMPORT_FACTORY.get(env.IMPORT_FACTORY.idFromName("import")).fetch(request);
    if (path.startsWith("/restore/")) return env.RESTORED_FACTORY.get(env.RESTORED_FACTORY.idFromName(path)).fetch(request);
    if (path === "/fresh") return env.FRESH_FACTORY.get(env.FRESH_FACTORY.idFromName("fresh")).fetch(request);
    if (path === "/enum-upgrade") return env.ENUM_UPGRADE_FACTORY.get(env.ENUM_UPGRADE_FACTORY.idFromName("enum-upgrade")).fetch(request);
    if (path === "/broken") return env.BROKEN_FACTORY.get(env.BROKEN_FACTORY.idFromName("broken")).fetch(request);
    return env.FACTORY.get(env.FACTORY.idFromName("factory")).fetch(request);
  },
};
`;

let mf: Miniflare;
let stderr = ""; // what workerd printed there (server/log.ts)
const call = async (q: object) => { const t = await (await mf.dispatchFetch("http://factory/", { method: "POST", body: JSON.stringify(q) })).text(); try { return JSON.parse(t); } catch { throw new Error(t); } };
const exec = (query: string, params: unknown[] = []) => call({ op: "exec", query, params });

// Miniflare makes its own directory under the temporary directory and, on dispose, removes it without
// waiting, so the worker can exit first. It is made in one of ours, which afterAll removes.
const tmp = mkdtempSync(join(tmpdir(), "workerd-test-"));

beforeAll(async () => {
  const outer = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    mf = new Miniflare({
      ...stdio((t) => void (stderr += t)),
      modules: [
        { type: "ESModule", path: join(ROOT, "entry.js"), contents: ENTRY },
        ...[...modules("server/do.ts")].map(([path, contents]) => ({ type: "ESModule" as const, path: join(ROOT, path), contents })),
      ],
      modulesRoot: ROOT,
      compatibilityDate: toml("compatibility_date") as string,
      compatibilityFlags: toml("compatibility_flags") as string[],
      durableObjects: {
        [toml("name", BINDINGS) as string]: { className: CLASS, useSQLite: true },
        ENUM_UPGRADE_FACTORY: { className: "EnumUpgradeFactory", useSQLite: true },
        BROKEN_FACTORY: { className: "BrokenFactory", useSQLite: true },
        FRESH_FACTORY: { className: "FreshFactory", useSQLite: true },
        RESTORED_FACTORY: { className: "RestoredFactory", useSQLite: true },
        IMPORT_FACTORY: { className: "ImportFactory", useSQLite: true },
      },
      bindings: { CONFIG: ENV.config, PROMPTS: ENV.prompts, SCHEMA, NEXT_SCHEMA },
    });
  } finally {
    if (outer === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = outer;
  }
  await call({ op: "submit", event: { actor: "owner:leo", ticket_id: null, dedup: null, kind: "RunnerRegistered", payload: { name: "r1", token_hash: "a".repeat(64) } } });
});

// Ours is removed in every case: also if Miniflare failed to start (mf unset) or to dispose.
afterAll(async () => {
  try {
    await mf?.dispose();
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("wrangler.toml binds the class it migrates to SQLite", () => {
  expect(toml("new_sqlite_classes", "[[migrations]]")).toEqual([CLASS]);
});

describe("durableSql in workerd", () => {
  const refused = async (query: string, kind: string) => {
    const r = await exec(query);
    expect(r.error).toMatchObject({ constraint: true });
    expect(r.error.message).toContain(kind);
  };

  test("a CHECK", () => refused("UPDATE factory SET halted = 2 WHERE id = 1", "CHECK constraint failed"));
  test("an enum trigger", () => refused("UPDATE factory SET baseline = 'blue' WHERE id = 1", "invalid factory.baseline"));
  test("a NOT NULL", () => refused("INSERT INTO runners (name, token_hash) VALUES (NULL, 'h')", "NOT NULL constraint failed"));
  test("a UNIQUE column", () => refused("INSERT INTO runners (name, token_hash) VALUES ('r1', 'h')", "UNIQUE constraint failed"));
  test("a unique index", async () => {
    await exec("INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('stuck', 'T9', '{}', 1)");
    await refused("INSERT INTO faults (class, subject, detail, raised_seq) VALUES ('stuck', 'T9', '{}', 2)", "UNIQUE constraint failed");
    await exec("DELETE FROM faults WHERE subject = 'T9'");
  });
  test("a FOREIGN KEY: foreign keys are enforced", () =>
    refused("INSERT INTO jobs (ticket_id, kind, approval_no, cause, inputs, max_gen, created_seq) VALUES (99, 'build', 1, 'approve', '{}', 1, 1)", "FOREIGN KEY constraint failed"));
  test("a trigger's RAISE", async () => {
    await refused("UPDATE events SET ts = 0", "events is append-only");
    await refused("DELETE FROM events", "events is append-only");
  });

  test("any other error is not a ConstraintError", async () => {
    expect((await exec("SELECT * FROM nowhere")).error).toMatchObject({ constraint: false, message: expect.stringContaining("no such table") });
  });

  test("transactionSync rolls back when fn throws", async () => {
    expect((await call({ op: "rollback", query: "INSERT INTO runners (name, token_hash) VALUES ('r2', 'h')" })).error.message).toBe("boom");
    expect((await exec("SELECT name FROM runners ORDER BY id")).rows).toEqual([{ name: "r1" }]);
  });

  // The clock check of #292: workerd counts the rows a statement read on its cursor, and timedSql
  // keeps them with the statement's text, its values not shown. Below SLOW_QUERY_ROWS, so no later alarm raises it.
  test("the rows a call read reach the record of the costliest calls (#292)", async () => {
    await exec("CREATE TABLE big (x INTEGER)");
    await exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40000) INSERT INTO big SELECT i FROM n");
    expect((await exec("SELECT count(*) AS c FROM big WHERE x > ?", [7])).rows).toEqual([{ c: 39993 }]);
    const calls = await call({ op: "calls" });
    expect(calls.slowest_rows_read).toBeGreaterThanOrEqual(40000);
    expect(["SELECT count(*) AS c FROM big WHERE x > ?", "WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i + ? FROM n WHERE i < ?) INSERT INTO big SELECT i FROM n"]).toContain(calls.rows_read_statement);
    expect(calls.slowest_ms).toBeGreaterThanOrEqual(0);
    await exec("DROP TABLE big");
  });

  test("INTEGER columns come back as numbers", async () => {
    expect((await exec("SELECT next_token, halted FROM factory")).rows).toEqual([{ next_token: 1, halted: 0 }]);
  });
});

describe("the object in workerd", () => {
  test("starts with the schema and its factory row, and sets an alarm", async () => {
    expect((await exec("SELECT config_hash, tick_at FROM factory")).rows).toEqual([{ config_hash: "c".repeat(64), tick_at: NOW }]);
    expect(await call({ op: "getAlarm" })).toBe(NOW + 1000 + 15_000); // 15 seconds after the last event
  });

  test("applies events, and its alarm carries out their effects", async () => {
    expect(await call({ op: "submit", event: { actor: "timer", ticket_id: null, dedup: null, kind: "FaultRaised", payload: { class: "effect-failed", subject: "effect:9", detail: {} } } }))
      .toMatchObject({ actions: [], rejected: null });
    const r = await call({ op: "alarm" });
    expect(r.sent).toMatchObject([{ class: "effect-failed", subject: "effect:9" }]);
    expect((await exec("SELECT state, attempts FROM effects")).rows).toEqual([{ state: "done", attempts: 1 }]);
    expect((await exec("SELECT notified_at, notify_count, issue_number FROM faults")).rows).toEqual([{ notified_at: r.now, notify_count: 1, issue_number: 7 }]);
    expect(r.alarm).toBe(r.now + 15_000);
  });

  test("an alarm whose work throws rejects, after setting its next alarm, and prints what it threw once", { timeout: 30_000 }, async () => {
    const before = stderr.length;
    await exec("ALTER TABLE runners RENAME TO runners_gone"); // the fault conditions read runners: that step throws
    const now = await call({ op: "tick", ms: 1000 });
    const r = await call({ op: "alarm" });
    await exec("ALTER TABLE runners_gone RENAME TO runners");
    expect(r).toEqual({ error: "factory: work failed", alarm: now + 15_000 });
    const printed = () => stderr.slice(before).split("no such table").length - 1;
    await expect.poll(printed, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(printed()).toBe(1);
  });

  test("an alarm whose alert call never settles returns, with the next alarm set and tick_at written", async () => {
    await call({ op: "submit", event: { actor: "timer", ticket_id: null, dedup: null, kind: "FaultRaised", payload: { class: "effect-failed", subject: "effect:hang", detail: {} } } });
    const now = await call({ op: "tick", ms: 1000 });
    const r = await call({ op: "alarm" });
    expect((await exec("SELECT state FROM effects ORDER BY id DESC LIMIT 1")).rows).toEqual([{ state: "running" }]);
    expect((await exec("SELECT tick_at FROM factory")).rows).toEqual([{ tick_at: now }]);
    expect(r.alarm).toBe(now + 15_000);
  });

  test("migrates an enumeration on tickets (FK parent) and events (append-only) on a database with rows (#166)", async () => {
    const res = await mf.dispatchFetch("http://factory/enum-upgrade");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      version: number;
      refusedBefore: {
        ticket: { constraint: boolean; message: string } | null;
        event: { constraint: boolean; message: string } | null;
      };
      beforeCounts: { tickets: unknown[]; jobs: unknown[]; events: unknown[] };
      updateExistingTicket: { ok: boolean };
      insertNewTicket: { ok: boolean };
      badTicket: { ok: boolean; constraint?: boolean; message?: string };
      insertNewEvent: { ok: boolean };
      badEvent: { ok: boolean; constraint?: boolean; message?: string };
      appendOnlyUpdate: { ok: boolean; constraint?: boolean; message?: string };
      appendOnlyDelete: { ok: boolean; constraint?: boolean; message?: string };
      alarm: number;
    };
    expect(body.version).toBe(LATEST_MIGRATION + 1);
    // Before migration, both new enum values were refused as ConstraintError.
    expect(body.refusedBefore.ticket).toMatchObject({ constraint: true, message: expect.stringContaining("invalid tickets.park_reason") });
    expect(body.refusedBefore.event).toMatchObject({ constraint: true, message: expect.stringContaining("invalid events.kind") });
    // Existing rows (including FK parent+child rows) survived migration intact.
    expect(body.beforeCounts.tickets).toEqual([{ id: 1, title: "T1", phase: "idle", park_reason: null, effect_id: 1 }]);
    expect(body.beforeCounts.jobs).toEqual([{ id: 1, ticket_id: 1, kind: "build", state: "succeeded" }]);
    expect(body.beforeCounts.events).toEqual([{ seq: 1, kind: "TicketCreated", actor: "owner:leo" }]);
    // After migration, both new enum values are accepted and unlisted values are still refused.
    expect(body.updateExistingTicket).toEqual({ ok: true });
    expect(body.insertNewTicket).toEqual({ ok: true });
    expect(body.badTicket).toMatchObject({ ok: false, constraint: true, message: expect.stringContaining("invalid tickets.park_reason") });
    expect(body.insertNewEvent).toEqual({ ok: true });
    expect(body.badEvent).toMatchObject({ ok: false, constraint: true, message: expect.stringContaining("invalid events.kind") });
    // Append-only triggers on events remain enforced.
    expect(body.appendOnlyUpdate).toMatchObject({ ok: false, constraint: true, message: expect.stringContaining("events is append-only") });
    expect(body.appendOnlyDelete).toMatchObject({ ok: false, constraint: true, message: expect.stringContaining("events is append-only") });
    expect(body.alarm).toBeGreaterThan(NOW);
  });

  test("refuses to start and rolls back cleanly on a failing migration (#165)", async () => {
    // 1. factoryObject startup fails when a migration throws inside blockConcurrencyWhile.
    const res = await mf.dispatchFetch("http://factory/broken");
    expect(res.status).toBe(500);

    // 2. Rollback verified on workerd's durableSql: partial table is gone and version is unchanged.
    const r = (await call({ op: "brokenStart" })) as { error: string | null; version: number; leaked: unknown[] };
    expect(r.error).toBeTruthy();
    expect(r.version).toBe(LATEST_MIGRATION);
    expect(r.leaked).toEqual([]);
  });
});

describe("a fresh start in workerd (#192)", () => {
  const fresh = async (q: object) => (await mf.dispatchFetch("http://factory/fresh", { method: "POST", body: JSON.stringify(q) })).json() as Promise<any>;

  test("a restart at each point leaves the old history whole; then it completes, stamped, with the runner kept", async () => {
    await fresh({ op: "seed" });
    const before = await fresh({ op: "state" });
    expect(before).toMatchObject({ tickets: [{ id: 1 }, { id: 2 }], runners: [{ id: 1, name: "r1" }], version: LATEST_MIGRATION });
    for (const crashAt of ["exported", "archived", "dropped", "created", "event", "unlogged"]) {
      expect(await fresh({ op: "fresh", crashAt })).toEqual({ error: `restart at ${crashAt}` });
      expect(await fresh({ op: "restart" })).toEqual({ ok: true });
      expect({ ...(await fresh({ op: "state" })), archives: 0 }).toEqual({ ...before, archives: 0 });
    }
    expect((await fresh({ op: "fresh" })).done).toMatchObject({ seq: 1, discarded: { tickets: 2, events: 4 } });
    expect(await fresh({ op: "restart" })).toEqual({ ok: true });
    expect(await fresh({ op: "state" })).toEqual({
      ...before, events: [{ seq: 1, kind: "HistoryStarted" }], tickets: [], archives: 7, // one from each run cut off (each after its archive was written), and the one that completed
    });
  });
});

describe("a restore in workerd (#192)", () => {
  test("an export loads as data into a new object's storage, foreign keys deferred, every table and the id counters as they were; it starts", async () => {
    const w = await new World().start();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    await w.alarm();
    w.db.exec("UPDATE sqlite_sequence SET seq = seq + 5 WHERE name = 'tickets'"); // a counter above the largest id left
    const bucket = new MemoryBucket();
    await exportSnapshot(w.db, bucket, w.clock.now(), 3);
    const restore = async (objects: Map<string, string>, name: string) =>
      (await mf.dispatchFetch(`http://factory/restore/${name}`, { method: "POST", body: JSON.stringify(Object.fromEntries(objects)) })).json() as Promise<any>;
    expect(await restore(bucket.objects, "one")).toEqual({ seq: w.db.exec("SELECT MAX(seq) AS n FROM events")[0]!.n, tables: dumpAll(w.db) });
    // Into a database that is not empty, it refuses.
    expect(await restore(bucket.objects, "one")).toEqual({ error: "the database to restore into is not empty" });
  });
});

describe("an import in workerd (#211)", () => {
  test("the simulation's end state, exported, goes into an empty object: a restart at each piece leaves it empty, then it completes with Halted, and it is not empty after", async () => {
    const bucket = new MemoryBucket();
    await runSeed(1, { steps: 40, onEnd: async (db) => void await exportSnapshot(db, bucket, 1_700_000_000_000, 60) });
    const m = JSON.parse((await bucket.get(MANIFEST_KEY))!) as Manifest;
    const go = async (q: object) => (await mf.dispatchFetch("http://factory/import", { method: "POST", body: JSON.stringify(q) })).json() as Promise<any>;
    expect(await go({ op: "put", objects: Object.fromEntries(bucket.objects) })).toEqual({ ok: true });
    const empty = await go({ op: "state" });
    expect(m.chunks.length).toBeGreaterThan(3);
    for (const crashAt of [...m.chunks.keys(), -1]) {
      expect(await go({ op: "import", crashAt })).toMatchObject({ error: expect.stringContaining(`restart at ${crashAt}`) });
      expect(await go({ op: "restart" })).toEqual({ ok: true });
      expect(await go({ op: "state" })).toEqual(empty);
    }
    const { done } = await go({ op: "import" });
    expect(done).toMatchObject({ seq: m.seq + 1, restored: m.seq });
    // The backup restored in node, its running effects pending, and the same Halted through step.
    const want = memory();
    await restoreSnapshot(bucket, want, SCHEMA);
    want.exec("UPDATE effects SET state = 'pending' WHERE state = 'running'");
    want.exec("UPDATE factory SET config_hash = ?", ["c".repeat(64)]);
    const ts = (JSON.parse((await go({ op: "state" })).tables) as [string, { ts: number }[]][]).find(([t]) => t === "events")![1].at(-1)!.ts;
    apply(want, ENV, { ts, actor: "owner:cli", ticket_id: null, dedup: null, kind: "Halted", payload: { reason: "owner", note: restoredNote("", m) } });
    expect(await go({ op: "state" })).toEqual({ tables: dumpAll(want), copies: 0 });
    expect((await go({ op: "import" })).refused[0]).toMatch(/this factory is not empty/);
  });
});
