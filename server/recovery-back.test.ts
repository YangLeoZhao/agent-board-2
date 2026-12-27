// The way back (T313): POST /factory/recovery puts the database back to a bookmark of the platform's history, at the
// restart that follows its answer, and answers the bookmark that undoes it. On the stand-in for the platform
// (server/test/platform.ts), and in workerd, which keeps bookmarks but cannot restore one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { JsonWebKey } from "./auth.ts";
import { ALARM_MS, RESTART_MS } from "./do.ts";
import { Refused } from "./fresh.ts";
import { LATEST_MIGRATION } from "./migrations.ts";
import type { OwnerAuth } from "./owner.ts";
import { RECOVERY, RESTORING, recoveryPhrase } from "./recovery.ts";
import { OWNER_TOKEN, keyPair, ownerAuth } from "./test/access.ts";
import { MemoryBucket } from "./test/bucket.ts";
import { NEWER_MIGRATION, Platform } from "./test/platform.ts";
import { startWorker } from "./test/workerd.ts";
import { World, gate } from "./test/world.ts";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const BEARER = { authorization: `Bearer ${OWNER_TOKEN}` };
let key = 0;

type Answer = { status: number; body: any };

const opened: Platform[] = [];
afterEach(() => {
  for (const p of opened.splice(0)) p.close();
});

function platform(...a: ConstructorParameters<typeof Platform>): Platform {
  const p = new Platform(...a);
  opened.push(p);
  return p;
}

async function answer(res: Response): Promise<Answer> {
  return { status: res.status, body: await res.json() };
}

const get = async (p: Platform, path = RECOVERY): Promise<Answer> => answer(await p.fetch(new Request(`http://factory${path}`, { headers: BEARER })));

const post = async (p: Platform, path: string, body: unknown = {}): Promise<Answer> =>
  answer(await p.fetch(new Request(`http://factory${path}`, {
    method: "POST", headers: { ...BEARER, "idempotency-key": `k${++key}`, "content-type": "application/json" }, body: JSON.stringify(body),
  })));

// The command to go back to what `GET /factory/recovery` answered.
const back = (p: Platform, s: { last_seq: number; bookmark: string }, bookmark = s.bookmark): Promise<Answer> =>
  post(p, RECOVERY, { seq: s.last_seq, bookmark, confirm: recoveryPhrase(s.last_seq) });

// The object restarts RESTART_MS after the answer: it is gone until the next request.
const restarted = (p: Platform) => expect.poll(() => p.running(), { timeout: RESTART_MS * 5, interval: 50 }).toBeNull();

const migration = (p: Platform) => p.rows("SELECT MAX(version) AS v FROM schema_migrations")[0]!.v;
const count = (p: Platform, table: string) => p.rows(`SELECT COUNT(*) AS n FROM ${table}`)[0]!.n;

// An older build, halted: what the owner reads before a rollout, the bookmark of that moment among it.
async function halted(p: Platform): Promise<any> {
  expect((await post(p, "/factory/halt")).status).toBe(200);
  const { status, body } = await get(p);
  expect(status).toBe(200);
  expect(body).toMatchObject({ commit: OLD, halted: true, too_new: false, refusals: [], confirm: recoveryPhrase(body.last_seq) });
  expect(body.bookmark).toEqual(expect.any(String));
  return body;
}

describe("POST /factory/recovery", () => {
  test("the newer build records a ticket, the older finds the database too new and goes back, halted; the undo gives the newer database again", { timeout: 20_000 }, async () => {
    const p = platform({ commit: OLD });
    const before = await halted(p);

    p.deploy({ commit: NEW, newer: true });
    expect((await post(p, "/factory/resume")).status).toBe(200);
    expect((await post(p, "/tickets", { title: "new", body: "b" })).status).toBe(200);
    expect(migration(p)).toBe(NEWER_MIGRATION.version);

    p.deploy({ commit: OLD });
    const newer = (await get(p)).body;
    expect(newer).toMatchObject({ too_new: true, halted: false, migration: NEWER_MIGRATION.version, refusals: [] });
    expect((await get(p, "/factory")).status).toBe(503);
    const r = await back(p, before); // the phrase names the seq the bookmark is of
    expect(r).toEqual({ status: 200, body: { undo: expect.any(String) } });
    expect(r.body.undo).not.toBe(before.bookmark);
    await restarted(p);
    expect((await get(p)).body).toMatchObject({ commit: OLD, too_new: false, halted: true, migration: LATEST_MIGRATION, last_seq: before.last_seq, refusals: [] });
    expect(count(p, "tickets")).toBe(0);
    expect((await get(p, "/factory")).status).toBe(200);

    // The undo, from the older build: the newer database again, which only the newer build runs.
    const old = (await get(p)).body;
    expect((await post(p, RECOVERY, { seq: newer.last_seq, bookmark: r.body.undo, confirm: recoveryPhrase(newer.last_seq) })).status).toBe(200);
    await restarted(p);
    expect((await get(p)).body).toMatchObject({ too_new: true, migration: NEWER_MIGRATION.version, last_seq: newer.last_seq });
    p.deploy({ commit: NEW, newer: true });
    expect((await get(p)).body).toMatchObject({ commit: NEW, too_new: false, halted: false, last_seq: newer.last_seq });
    expect(p.rows("SELECT title FROM tickets")).toEqual([{ title: "new" }]);
    expect(old.last_seq).toBe(before.last_seq);
  });

  test("refuses unless halted and idle, with the phrase for its seq; then the factory goes on as it was", async () => {
    const bucket = new MemoryBucket();
    const p = platform({ commit: OLD }, bucket);
    const s = (await get(p)).body;
    expect((await post(p, RECOVERY, { seq: s.last_seq, bookmark: s.bookmark, confirm: recoveryPhrase(s.last_seq + 1) }))).toEqual({
      status: 409, body: { refused: [`type the confirmation exactly: ${recoveryPhrase(s.last_seq)}`, "the factory is not halted: halt it first (POST /factory/halt)"] },
    });
    await halted(p);

    // An export that runs, a call that is out: its writes wait, and would be written after the bookmark.
    const writes = gate();
    const put = bucket.put.bind(bucket);
    bucket.put = async (k, v) => {
      await writes.promise;
      return put(k, v);
    };
    await p.alarm(); // the first alarm after a start exports
    const e = (await get(p)).body;
    const exporting = ["an export is running: run it again in a minute", "1 calls to GitHub or the alert channel are out: run it again in a minute"];
    expect(e.refusals).toEqual(exporting.slice(0, 1));
    expect(await back(p, e)).toEqual({ status: 409, body: { refused: exporting } });
    writes.open();
    await p.running()!.settled();
    expect((await get(p)).body.refusals).toEqual([]);
    expect(bucket.puts.length).toBeGreaterThan(0);

    expect((await post(p, "/factory/resume")).status).toBe(200); // the refusals took nothing from it
    expect(p.aborts).toEqual([]);
  });

  test("a body without its fields is a 400; without a key, too", async () => {
    const p = platform({ commit: OLD });
    const s = await halted(p);
    expect(await post(p, RECOVERY, { seq: -1, bookmark: s.bookmark, confirm: s.confirm })).toEqual({ status: 400, body: { error: "seq: a seq" } });
    expect(await post(p, RECOVERY, { seq: "1", bookmark: s.bookmark, confirm: s.confirm })).toEqual({ status: 400, body: { error: "seq: a seq" } });
    expect(await post(p, RECOVERY, { seq: s.last_seq, bookmark: "", confirm: s.confirm })).toEqual({ status: 400, body: { error: "bookmark: a bookmark" } });
    const res = await p.fetch(new Request(`http://factory${RECOVERY}`, { method: "POST", headers: { ...BEARER, "content-type": "application/json" }, body: "{}" }));
    expect(res.status).toBe(400);
    expect(p.aborts).toEqual([]);
  });

  test("from its answer to the restart, no event is taken and the alarm does nothing", async () => {
    const p = platform({ commit: OLD });
    const s = await halted(p);
    const f = p.running()!;
    const events = count(p, "events");
    const tick = p.rows("SELECT tick_at FROM factory")[0]!.tick_at;
    const alarm = p.alarmAt;
    expect((await back(p, s)).status).toBe(200);

    expect(await post(p, "/factory/resume")).toEqual({ status: 503, body: { error: RESTORING } });
    await expect(f.submit({ ts: p.clock.now(), actor: "timer", ticket_id: null, dedup: null, kind: "Resumed", payload: {} } as never)).rejects.toEqual(new Refused([RESTORING]));
    p.clock.advance(ALARM_MS);
    await p.alarm();
    expect(count(p, "events")).toBe(events);
    expect(p.rows("SELECT tick_at FROM factory")[0]!.tick_at).toBe(tick);
    expect(p.alarmAt).toBe(alarm);
    expect((await get(p)).body.refusals).toEqual([RESTORING]);
    expect(await back(p, s)).toEqual({ status: 409, body: { refused: [RESTORING] } });

    await restarted(p);
    expect(p.aborts).toHaveLength(1);
    expect((await post(p, "/factory/resume")).status).toBe(200);
  });

  test("a bookmark the platform refuses, or its history out of reach: a 409, and the factory goes on as it was", async () => {
    const p = platform({ commit: OLD });
    const s = await halted(p);
    const f = p.running()!;
    p.refuseBookmarks = true;
    expect(await back(p, s)).toEqual({ status: 409, body: { refused: [`the platform does not take bookmark ${s.bookmark}: no such bookmark: ${s.bookmark}`] } });
    p.refuseBookmarks = false;
    expect(await back(p, s, "made-up")).toEqual({ status: 409, body: { refused: ["the platform does not take bookmark made-up: no such bookmark: made-up"] } });
    p.down = true; // its history out of reach: no bookmark of this moment, and none taken
    expect((await get(p)).body).toMatchObject({ bookmark: null, refusals: [] });
    expect(await back(p, s)).toEqual({ status: 409, body: { refused: [`the platform does not take bookmark ${s.bookmark}: the history cannot be reached`] } });
    p.down = false;

    const tick = p.rows("SELECT tick_at FROM factory")[0]!.tick_at;
    p.clock.advance(ALARM_MS);
    await p.alarm();
    expect(p.rows("SELECT tick_at FROM factory")[0]!.tick_at).toBe(p.clock.now());
    expect(p.rows("SELECT tick_at FROM factory")[0]!.tick_at).not.toBe(tick);
    expect((await post(p, "/factory/resume")).status).toBe(200);
    expect((await get(p)).body.refusals).toEqual(["the factory is not halted: halt it first (POST /factory/halt)"]);
    await new Promise((r) => setTimeout(r, RESTART_MS * 1.5));
    expect(p.running()).toBe(f);
    expect(p.aborts).toEqual([]);
  });

});

test("where the platform keeps no history, there is no bookmark and nothing to go back to", async () => {
  const w = await new World().start(1);
  await w.send("Halted", { reason: "owner", note: null });
  const s = await w.factory.recoveryStatus();
  expect(s).toMatchObject({ bookmark: null, refusals: [] });
  await expect(w.factory.goBack(s.last_seq, "bookmark-1", recoveryPhrase(s.last_seq)))
    .rejects.toEqual(new Refused(["the platform keeps no history of this database: there is nothing to go back to"]));
});

describe("in workerd", () => {
  let auth: OwnerAuth;
  let keys: JsonWebKey[];
  beforeAll(async () => {
    keys = [(await keyPair("k1")).jwk];
    auth = await ownerAuth(async () => keys);
  });

  test("the bookmark is the platform's; it cannot restore one here, so going back is refused and the factory goes on", { timeout: 60_000 }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), "recovery-back-test-"));
    try {
      const mf = startWorker({ now: 4_102_444_800_000, auth, keys, tmp, commit: OLD });
      const send = async (method: string, path: string, body?: unknown): Promise<Answer> => {
        const headers = { ...BEARER, ...(body === undefined ? {} : { "idempotency-key": `k${++key}`, "content-type": "application/json" }) };
        return answer(await mf.dispatchFetch(`http://factory${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }) as unknown as Response);
      };
      expect((await send("POST", "/factory/halt", {})).status).toBe(200);
      const s = (await send("GET", RECOVERY)).body;
      expect(s).toMatchObject({ halted: true, refusals: [], confirm: recoveryPhrase(s.last_seq) });
      expect(s.bookmark).toMatch(/^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}$/);
      const r = await send("POST", RECOVERY, { seq: s.last_seq, bookmark: s.bookmark, confirm: s.confirm });
      expect(r.status).toBe(409);
      expect(r.body.refused).toHaveLength(1);
      expect(r.body.refused[0]).toMatch(new RegExp(`^the platform does not take bookmark ${s.bookmark}: `));
      expect((await send("POST", "/factory/resume", {})).status).toBe(200);
      expect((await send("GET", RECOVERY)).body).toMatchObject({ halted: false, last_seq: s.last_seq + 1 });
      await mf.dispose();
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
