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
import { ENV } from "./test/world.ts";
import { SCHEMA } from "./test/harness.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const TOML = readFileSync(join(ROOT, "wrangler.toml"), "utf8");
// A key's value, in the first table at or after `section`.
const toml = (key: string, section = ""): unknown =>
  JSON.parse(TOML.slice(TOML.indexOf(section)).match(new RegExp(`^${key} = (.*?)( #.*)?$`, "m"))![1]!);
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
import { factoryObject } from "./server/do.ts";
import { ConstraintError } from "./server/sql.ts";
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
export class ${CLASS} extends factoryObject(wire) {
  constructor(ctx, env) { super(ctx, env); this.ctx = ctx; }
  async fetch(request) {
    const q = await request.json();
    const db = this.factory.x.db;
    const run = (fn) => { try { return { rows: fn() }; } catch (e) { return { error: { constraint: e instanceof ConstraintError, message: e.message } }; } };
    switch (q.op) {
      case "exec": return Response.json(run(() => db.exec(q.query, q.params)));
      case "rollback": return Response.json(run(() => db.transaction(() => { db.exec(q.query); throw new Error("boom"); })));
      case "submit": now += 1000; return Response.json(await this.factory.submit({ ts: now, ...q.event }));
      case "alarm":
        try { await this.alarm(); } catch (e) { return Response.json({ error: e.message, alarm: await this.ctx.storage.getAlarm() }); }
        return Response.json({ sent, alarm: await this.ctx.storage.getAlarm(), now });
      case "tick": now += q.ms; return Response.json(now);
      case "getAlarm": return Response.json(await this.ctx.storage.getAlarm());
    }
  }
}
export default { fetch: (request, env) => env.FACTORY.get(env.FACTORY.idFromName("factory")).fetch(request) };
`;

let mf: Miniflare;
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
      modules: [
        { type: "ESModule", path: join(ROOT, "entry.js"), contents: ENTRY },
        ...[...modules("server/do.ts")].map(([path, contents]) => ({ type: "ESModule" as const, path: join(ROOT, path), contents })),
      ],
      modulesRoot: ROOT,
      compatibilityDate: toml("compatibility_date") as string,
      compatibilityFlags: toml("compatibility_flags") as string[],
      durableObjects: { [toml("name", BINDINGS) as string]: { className: CLASS, useSQLite: true } },
      bindings: { CONFIG: ENV.config, PROMPTS: ENV.prompts, SCHEMA },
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

  test("a CHECK", () => refused("UPDATE factory SET baseline = 'blue' WHERE id = 1", "CHECK constraint failed"));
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

  test("an alarm whose work throws rejects, after setting its next alarm", async () => {
    await exec("ALTER TABLE runners RENAME TO runners_gone"); // the fault conditions read runners: that step throws
    const now = await call({ op: "tick", ms: 1000 });
    const r = await call({ op: "alarm" });
    await exec("ALTER TABLE runners_gone RENAME TO runners");
    expect(r).toEqual({ error: "factory: work failed", alarm: now + 15_000 });
  });

  test("an alarm whose alert call never settles returns, with the next alarm set and tick_at written", async () => {
    await call({ op: "submit", event: { actor: "timer", ticket_id: null, dedup: null, kind: "FaultRaised", payload: { class: "effect-failed", subject: "effect:hang", detail: {} } } });
    const now = await call({ op: "tick", ms: 1000 });
    const r = await call({ op: "alarm" });
    expect((await exec("SELECT state FROM effects ORDER BY id DESC LIMIT 1")).rows).toEqual([{ state: "running" }]);
    expect((await exec("SELECT tick_at FROM factory")).rows).toEqual([{ tick_at: now }]);
    expect(r.alarm).toBe(now + 15_000);
  });
});
