// The way back (T312): GET /factory/recovery, and an older Worker on a newer database, which stays up, answers
// that read alone and writes nothing.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { JsonWebKey } from "./auth.ts";
import { ALARM_MS, HARD_LIMIT_GRACE_MS } from "./do.ts";
import { LATEST_MIGRATION } from "./migrations.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import { RECOVERY, pointOf, tooNewText } from "./recovery.ts";
import type { Sql } from "./sql.ts";
import { OWNER_TOKEN, keyPair, ownerAuth } from "./test/access.ts";
import { ENV, World, gate } from "./test/world.ts";
import { WORKERD_SECRET, startWorker } from "./test/workerd.ts";

const COMMIT = "a".repeat(40);
const BEARER = { authorization: `Bearer ${OWNER_TOKEN}` };
const NEWER = LATEST_MIGRATION + 1;
const TOO_NEW = tooNewText(NEWER, LATEST_MIGRATION);

let auth: OwnerAuth;
let keys: JsonWebKey[];
beforeAll(async () => {
  keys = [(await keyPair("k1")).jwk];
  auth = await ownerAuth(async () => keys);
});

afterEach(() => vi.restoreAllMocks());

async function get(w: World, query = "", headers: Record<string, string> = BEARER): Promise<{ status: number; body: any }> {
  const res = await owner(w.factory, auth, new Request(`http://factory${RECOVERY}${query}`, { headers }));
  return { status: res.status, body: await res.json() };
}

// Every table, and the schema itself, as SQLite holds them.
const everything = (db: Sql): string =>
  JSON.stringify(db.exec("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .map((t) => [t.name, db.exec(`SELECT * FROM "${t.name as string}" ORDER BY rowid`)])
    .concat([["sqlite_master", db.exec("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")]]));

// Ticket 1 waits on its merge call, which GitHub never answers; ticket 2's build is leased to runner 1.
async function busy(): Promise<{ w: World; job: number; call: number }> {
  const w = await new World(undefined, COMMIT).start(1);
  w.github.gates.mergePr = gate().promise;
  const one = await w.create();
  const two = await w.create();
  await w.toMerging(one);
  await w.factory.alarm(); // starts the merge call: not settled, for it never ends
  await w.approve(two);
  await w.lease(two);
  const call = w.effect("MergePr").at(-1)!;
  expect(call.state).toBe("running");
  return { w, job: w.ticket(two).job_id!, call: call.id };
}

// The database marked one migration ahead of the code, and the object started again on it.
async function newer(w: World): Promise<void> {
  w.db.exec("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [NEWER, w.clock.now()]);
  w.restart();
  await w.factory.start();
}

describe("GET /factory/recovery", () => {
  test("every field after a few events", async () => {
    const w = await new World(undefined, COMMIT).start(1);
    await w.create();
    await w.create();
    await w.approve(1);
    await w.send("Halted", { reason: "owner", note: null });
    const e = w.events();
    const last = e.at(-1)!.seq;
    expect(last).toBeGreaterThanOrEqual(5);
    const { status, body } = await get(w, "?seq=2");
    expect(status).toBe(200);
    expect(body).toEqual({
      commit: COMMIT, code_migration: LATEST_MIGRATION, migration: LATEST_MIGRATION, too_new: false, halted: true, now: w.clock.now(), last_seq: last,
      after: { seq: 2, ts: e[1]!.ts, next_ts: e[2]!.ts, events: last - 2, tickets: [1, 2] },
      runners: [{ id: 1, name: "r1", enabled: true }],
      refusals: [],
      point: null, // no platform keeps this database's history
      confirm: "go back to seq 2",
    });
  });

  test("with no seq it speaks of the log's end; an event the log does not have has no time", async () => {
    const w = await new World().start(1);
    await w.create();
    const end = w.events().at(-1)!;
    expect((await get(w)).body).toMatchObject({ after: { seq: end.seq, ts: end.ts, next_ts: null, events: 0, tickets: [] }, confirm: `go back to seq ${end.seq}` });
    expect((await get(w, `?seq=${end.seq + 10}`)).body.after).toEqual({ seq: end.seq + 10, ts: null, next_ts: null, events: 0, tickets: [] });
  });

  test.each(["", "x", "-1", "1.5"])("refuses seq=%j", async (seq) => {
    const w = await new World().start(1);
    expect(await get(w, `?seq=${seq}`)).toEqual({ status: 400, body: { error: "seq: a seq" } });
  });

  test("another token is a 401", async () => {
    const w = await new World().start(1);
    expect((await get(w, "", { authorization: "Bearer not-the-owner-token" })).status).toBe(401);
    expect((await get(w, "", {})).status).toBe(401);
  });

  test("names what stands against going back: not halted, a job with a runner, a call that is out", async () => {
    const { w, job, call } = await busy();
    expect((await get(w)).body.refusals).toEqual([
      "the factory is not halted: halt it first (POST /factory/halt)",
      `job ${job} of ticket 2 is leased to runner 1: stop the ticket, or wait for the lease to end`,
      `effect ${call} (MergePr) of ticket 1 is a call that is out: wait for its answer`,
    ]);
    await w.send("Halted", { reason: "owner", note: null });
    expect((await get(w)).body.refusals).toEqual([
      `job ${job} of ticket 2 is leased to runner 1: stop the ticket, or wait for the lease to end`,
      `effect ${call} (MergePr) of ticket 1 is a call that is out: wait for its answer`,
    ]);
    w.db.exec("UPDATE effects SET state = 'failed' WHERE id = ?", [call]); // its answer came
    await w.send("Stopped", { ticket: 2 });
    expect((await get(w)).body).toMatchObject({ halted: true, refusals: [] });
  });

  test("on a newer database nothing runs, so it need not be halted, and only a lease with time left counts", async () => {
    const { w, job } = await busy();
    await newer(w);
    const lease = `job ${job} of ticket 2 is leased to runner 1: stop the ticket, or wait for the lease to end`;
    expect((await get(w)).body).toMatchObject({ too_new: true, halted: false, migration: NEWER, code_migration: LATEST_MIGRATION, refusals: [lease] });
    w.clock.advance(ENV.config.timers.lease_ttl_s * 1000);
    expect((await get(w)).body.refusals).toEqual([]);
  });
});

describe("an older Worker on a newer database", () => {
  test("the start and an alarm leave every table as it was, set no alarm, and print one line", async () => {
    const { w } = await busy();
    w.db.exec("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [NEWER, w.clock.now()]);
    const before = everything(w.db);
    const alarms = w.alarms.length;
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = w.restart();
    await f.start();
    expect(f.tooNew).toBe(TOO_NEW);
    expect(printed.mock.calls).toEqual([[`start: Error: ${TOO_NEW}`]]);
    w.clock.advance(HARD_LIMIT_GRACE_MS + ENV.config.limits.build.wall_s * 1000 + ALARM_MS); // the lease's end is past
    await f.alarm();
    await f.settled();
    expect(everything(w.db)).toBe(before);
    expect(w.alarms.length).toBe(alarms);
  });
});

describe("in workerd", () => {
  test("halt, stop, add a migration to the file, start again: only /factory/recovery answers", { timeout: 60_000 }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), "recovery-test-"));
    const persist = join(tmp, "objects");
    const now = 4_102_444_800_000; // 2100: an alarm set from the virtual clock never fires during the test
    let printed = "";
    try {
      let mf = startWorker({ now, auth, keys, tmp, commit: COMMIT, persist });
      const send = async (method: string, path: string, headers: Record<string, string> = BEARER, body?: string) => {
        const res = await mf.dispatchFetch(`http://factory${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
        return { status: res.status, body: (await res.json()) as any };
      };
      expect((await send("POST", "/factory/halt", { ...BEARER, "idempotency-key": "k-halt", "content-type": "application/json" }, "{}")).status).toBe(200);
      await mf.dispose();

      // The object's own database, beside miniflare's metadata.sqlite.
      const files = readdirSync(persist, { recursive: true, encoding: "utf8" }).filter((p) => /\/[0-9a-f]{64}\.sqlite$/.test(p));
      expect(files).toHaveLength(1);
      const file = new DatabaseSync(join(persist, files[0]!));
      file.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(NEWER, now);
      file.close();

      mf = startWorker({ now, auth, keys, tmp, commit: COMMIT, persist, stderr: (t) => void (printed += t) });
      const refused = [
        ["GET", "/healthz", {}],
        ["GET", "/factory", BEARER],
        ["POST", "/runner/lease", { authorization: "Bearer runner-1-test-credential", "content-type": "application/json" }],
        ["GET", "/doctor/parked", { authorization: "Bearer runner-1-test-credential" }],
        ["POST", "/github/webhook", { "x-github-event": "ping", "content-type": "application/json" }],
      ] as const;
      for (const [method, path, headers] of refused) {
        expect([path, await send(method, path, headers, method === "POST" ? "{}" : undefined)]).toEqual([path, { status: 503, body: { error: TOO_NEW } }]);
      }
      // The way back answers too (server/recovery-back.test.ts): here, that it needs a key.
      expect((await send("POST", RECOVERY, { ...BEARER, "content-type": "application/json" }, "{}")).status).toBe(400);
      const r = await send("GET", RECOVERY);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ commit: COMMIT, too_new: true, halted: true, migration: NEWER, code_migration: LATEST_MIGRATION, refusals: [], confirm: `go back to seq ${r.body.last_seq}` });
      expect(r.body.point).toEqual(pointOf(WORKERD_SECRET, r.body.last_seq, r.body.point.bookmark)); // halted, so a point is given
      expect(r.body.point.bookmark).toEqual(expect.any(String));
      await expect.poll(() => printed).toContain(TOO_NEW);
      expect(printed.split(TOO_NEW)).toHaveLength(2);
      await mf.dispose();
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
