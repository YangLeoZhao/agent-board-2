// The way back (T313): POST /factory/recovery puts the database back to a bookmark of the platform's history, at the
// restart that follows its answer, and answers the point that undoes it. It takes only a point the server gave (T332).
// On the stand-in for the platform (server/test/platform.ts), and in workerd, which keeps bookmarks but cannot restore one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { JsonWebKey } from "./auth.ts";
import { ALARM_MS, EXPORT_INTERVAL_MS, RESTART_MS } from "./do.ts";
import { EXPORT_REFUSALS, MANIFEST_KEY, PLACE, PLACE_KEY, restoreSnapshot, under } from "./export.ts";
import { faultAction } from "./faults.ts";
import { Refused, stamp } from "./fresh.ts";
import { LATEST_MIGRATION } from "./migrations.ts";
import type { OwnerAuth } from "./owner.ts";
import { NOT_PROVEN, RECOVERY, RESTORING, pointOf, recoveryPhrase, type RecoveryPoint } from "./recovery.ts";
import { OWNER_TOKEN, keyPair, ownerAuth } from "./test/access.ts";
import { MemoryBucket } from "./test/bucket.ts";
import { SCHEMA, memory } from "./test/harness.ts";
import { NEWER_MIGRATION, Platform } from "./test/platform.ts";
import { WORKERD_SECRET, startWorker } from "./test/workerd.ts";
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

// The command to go back to a point, with the phrase for its seq.
const back = (p: Platform, point: RecoveryPoint, confirm = recoveryPhrase(point.seq)): Promise<Answer> => post(p, RECOVERY, { point, confirm });

// The object restarts RESTART_MS after the answer: it is gone until the next request.
const restarted = (p: Platform) => expect.poll(() => p.running(), { timeout: RESTART_MS * 5, interval: 50 }).toBeNull();

const migration = (p: Platform) => p.rows("SELECT MAX(version) AS v FROM schema_migrations")[0]!.v;
const count = (p: Platform, table: string) => p.rows(`SELECT COUNT(*) AS n FROM ${table}`)[0]!.n;

// An older build, halted: what the owner reads before a rollout, the point of that moment among it.
async function halted(p: Platform): Promise<any> {
  expect((await post(p, "/factory/halt")).status).toBe(200);
  const { status, body } = await get(p);
  expect(status).toBe(200);
  expect(body).toMatchObject({ commit: OLD, halted: true, too_new: false, refusals: [], confirm: recoveryPhrase(body.last_seq) });
  expect(body.point).toEqual(pointOf(p.secret, body.last_seq, body.point.bookmark));
  return body;
}

describe("POST /factory/recovery", () => {
  test("of a factory that ran: the newer build records a ticket, the older finds the database too new and goes back, halted; its undo is refused", { timeout: 20_000 }, async () => {
    const p = platform({ commit: OLD });
    const before = await halted(p);

    p.deploy({ commit: NEW, newer: true });
    expect((await post(p, "/factory/resume")).status).toBe(200);
    expect((await post(p, "/tickets", { title: "new", body: "b" })).status).toBe(200);
    expect(migration(p)).toBe(NEWER_MIGRATION.version);

    p.deploy({ commit: OLD });
    const newer = (await get(p)).body;
    expect(newer).toMatchObject({ too_new: true, halted: false, migration: NEWER_MIGRATION.version, refusals: [], point: null }); // it runs
    expect((await get(p, "/factory")).status).toBe(503);
    const r = await back(p, before.point); // the phrase names the seq the point is of
    // The undo would start the factory: it is given, unproven.
    expect(r).toEqual({ status: 200, body: { undo: { seq: newer.last_seq, bookmark: expect.any(String), proof: null }, backups_to: null } });
    expect(r.body.undo.bookmark).not.toBe(before.point.bookmark);
    await restarted(p);
    expect((await get(p)).body).toMatchObject({ commit: OLD, too_new: false, halted: true, migration: LATEST_MIGRATION, last_seq: before.last_seq, refusals: [] });
    expect(count(p, "tickets")).toBe(0);
    expect((await get(p, "/factory")).status).toBe(200);

    expect(await back(p, r.body.undo)).toEqual({ status: 409, body: { refused: [NOT_PROVEN] } });
    await new Promise((res) => setTimeout(res, RESTART_MS * 1.5));
    expect(p.aborts).toHaveLength(1);
    expect((await get(p)).body).toMatchObject({ too_new: false, migration: LATEST_MIGRATION, last_seq: before.last_seq });
  });

  test("of a factory halted: the undo is a point, and gives the later database again", { timeout: 20_000 }, async () => {
    const p = platform({ commit: OLD });
    const before = await halted(p);
    expect((await post(p, "/factory/resume")).status).toBe(200);
    expect((await post(p, "/tickets", { title: "later", body: "b" })).status).toBe(200);
    const later = await halted(p);
    const r = await back(p, before.point);
    expect(r).toEqual({ status: 200, body: { undo: pointOf(p.secret, later.last_seq, r.body.undo.bookmark), backups_to: null } });
    await restarted(p);
    expect((await get(p)).body).toMatchObject({ halted: true, last_seq: before.last_seq });
    expect(count(p, "tickets")).toBe(0);

    expect((await back(p, r.body.undo)).status).toBe(200);
    await restarted(p);
    expect((await get(p)).body).toMatchObject({ halted: true, last_seq: later.last_seq, refusals: [] });
    expect(p.rows("SELECT title FROM tickets")).toEqual([{ title: "later" }]);
  });

  test("refuses unless halted and idle, with the phrase for its seq; then the factory goes on as it was", async () => {
    const bucket = new MemoryBucket();
    const p = platform({ commit: OLD }, bucket);
    const { point } = await halted(p);
    expect((await post(p, "/factory/resume")).status).toBe(200);
    expect(await back(p, point, recoveryPhrase(point.seq + 1))).toEqual({
      status: 409, body: { refused: [`type the confirmation exactly: ${recoveryPhrase(point.seq)}`, "the factory is not halted: halt it first (POST /factory/halt)"] },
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
    expect(await back(p, e.point)).toEqual({ status: 409, body: { refused: exporting } });
    writes.open();
    await p.running()!.settled();
    expect((await get(p)).body.refusals).toEqual([]);
    expect(bucket.puts.length).toBeGreaterThan(0);

    expect((await post(p, "/factory/resume")).status).toBe(200); // the refusals took nothing from it
    expect(p.aborts).toEqual([]);
  });

  test("a point without its three fields, or a body without its own, is a 400", async () => {
    const p = platform({ commit: OLD });
    const { point, confirm } = await halted(p);
    const { seq, bookmark, proof } = point;
    const fields = { error: "body does not have this command's fields" };
    for (const body of [
      { point: { bookmark, proof }, confirm }, { point: { seq, proof }, confirm }, { point: { seq, bookmark }, confirm },
      { point: { seq: -1, bookmark, proof }, confirm }, { point: { seq: String(seq), bookmark, proof }, confirm }, { point: { seq, bookmark: 1, proof }, confirm },
      { point: { seq, bookmark, proof: 1 }, confirm }, { point: { seq, bookmark, proof, more: 1 }, confirm }, { point: null, confirm }, { point },
      { seq, bookmark, confirm }, { point, confirm, more: 1 },
    ]) {
      expect([body, await post(p, RECOVERY, body)]).toEqual([body, { status: 400, body: fields }]);
    }
    expect(p.aborts).toEqual([]);
  });

  test("without the owner's token, a 401; without an Idempotency-Key, a 400; and nothing goes back", async () => {
    const p = platform({ commit: OLD });
    const { point, confirm } = await halted(p);
    const body = JSON.stringify({ point, confirm });
    const send = async (headers: Record<string, string>) => (await p.fetch(new Request(`http://factory${RECOVERY}`, { method: "POST", headers, body }))).status;
    expect(await send({ "idempotency-key": `k${++key}`, "content-type": "application/json" })).toBe(401);
    expect(await send({ authorization: "Bearer not-the-owner-token", "idempotency-key": `k${++key}`, "content-type": "application/json" })).toBe(401);
    expect(await send({ ...BEARER, "content-type": "application/json" })).toBe(400);
    await new Promise((res) => setTimeout(res, RESTART_MS * 1.5));
    expect(p.aborts).toEqual([]);
    expect((await back(p, point)).status).toBe(200); // the same point, with the token and a key
  });

  test("from its answer to the restart, no event is taken and the alarm does nothing", async () => {
    const p = platform({ commit: OLD });
    const s = await halted(p);
    const f = p.running()!;
    const events = count(p, "events");
    const tick = p.rows("SELECT tick_at FROM factory")[0]!.tick_at;
    const alarm = p.alarmAt;
    expect((await back(p, s.point)).status).toBe(200);

    expect(await post(p, "/factory/resume")).toEqual({ status: 503, body: { error: RESTORING } });
    await expect(f.submit({ ts: p.clock.now(), actor: "timer", ticket_id: null, dedup: null, kind: "Resumed", payload: {} } as never)).rejects.toEqual(new Refused([RESTORING]));
    p.clock.advance(ALARM_MS);
    await p.alarm();
    expect(count(p, "events")).toBe(events);
    expect(p.rows("SELECT tick_at FROM factory")[0]!.tick_at).toBe(tick);
    expect(p.alarmAt).toBe(alarm);
    expect((await get(p)).body.refusals).toEqual([RESTORING]);
    expect(await back(p, s.point)).toEqual({ status: 409, body: { refused: [RESTORING] } });

    await restarted(p);
    expect(p.aborts).toHaveLength(1);
    expect((await post(p, "/factory/resume")).status).toBe(200);
  });

  test("a bookmark the platform refuses, or its history out of reach: a 409, the alarm set again, and the factory goes on as it was", async () => {
    const p = platform({ commit: OLD });
    const s = await halted(p);
    const { bookmark } = s.point;
    const f = p.running()!;
    p.refuseBookmarks = true;
    p.alarmAt = null;
    expect(await back(p, s.point)).toEqual({ status: 409, body: { refused: [`the platform does not take bookmark ${bookmark}: no such bookmark: ${bookmark}`] } });
    expect(p.alarmAt).toEqual(expect.any(Number)); // an alarm while it waited set none
    p.refuseBookmarks = false;
    const unknown = pointOf(p.secret, s.last_seq, "made-up"); // proven, but no bookmark of the platform's
    expect(await back(p, unknown)).toEqual({ status: 409, body: { refused: ["the platform does not take bookmark made-up: no such bookmark: made-up"] } });
    p.down = true; // its history out of reach: no bookmark of this moment, and none taken
    expect((await get(p)).body).toMatchObject({ point: null, refusals: [] });
    p.alarmAt = null;
    expect(await back(p, s.point)).toEqual({ status: 409, body: { refused: [`the platform does not take bookmark ${bookmark}: the history cannot be reached`] } });
    expect(p.alarmAt).toEqual(expect.any(Number));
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

// A point is the server's own: this event, this bookmark, the factory halted then (server/recovery.ts). Nothing is stored.
describe("a point", () => {
  // Two points of one event, each with its own bookmark.
  async function two(p: Platform): Promise<[RecoveryPoint, RecoveryPoint]> {
    const a = (await halted(p)).point;
    const b = (await get(p)).body.point;
    expect([b.seq, b.bookmark === a.bookmark]).toEqual([a.seq, false]);
    return [a, b];
  }

  test.each<[string, (a: RecoveryPoint, b: RecoveryPoint, other: RecoveryPoint) => RecoveryPoint]>([
    ["another seq", (a) => ({ ...a, seq: a.seq - 1 })],
    ["another bookmark", (a, b) => ({ ...a, bookmark: b.bookmark })],
    ["another proof", (a) => ({ ...a, proof: `${a.proof}0` })],
    ["another factory's", (_a, _b, other) => other],
    ["no proof", (a) => ({ ...a, proof: null })],
    ["a proof in capitals", (a) => ({ ...a, proof: a.proof!.toUpperCase() })],
  ])("made up, or put together: %s", async (_, made) => {
    const p = platform({ commit: OLD });
    const q = platform({ commit: OLD });
    const [a, b] = await two(p);
    const other = (await halted(q)).point;
    expect([other.seq, other.bookmark]).toEqual([a.seq, a.bookmark]); // only the secret tells them apart
    const point = made(a, b, other);
    expect(await back(p, point)).toEqual({ status: 409, body: { refused: [NOT_PROVEN] } });
    await new Promise((res) => setTimeout(res, RESTART_MS * 1.5));
    expect(p.aborts).toEqual([]);
    expect((await back(p, a)).status).toBe(200); // the point as it was given
  });

  test("the phrase is the one for its seq", async () => {
    const p = platform({ commit: OLD });
    const { point } = await halted(p);
    expect(await back(p, point, recoveryPhrase(point.seq - 1))).toEqual({ status: 409, body: { refused: [`type the confirmation exactly: ${recoveryPhrase(point.seq)}`] } });
  });

  test("is given only while the factory is halted, and not when an event comes while the platform names the moment", async () => {
    const p = platform({ commit: OLD });
    expect((await get(p)).body).toMatchObject({ halted: false, point: null });
    const { point } = await halted(p);
    p.naming = () => {
      p.naming = null;
      return post(p, "/factory/halt"); // logged, though it changes nothing
    };
    const s = (await get(p)).body;
    expect(s).toMatchObject({ halted: true, last_seq: point.seq + 1, point: null });
    const next = (await get(p)).body.point; // asked again, with nothing coming in between
    expect(next).toEqual(pointOf(p.secret, point.seq + 1, next.bookmark));
  });

  test("a new secret voids the points given before it", async () => {
    const p = platform({ commit: OLD });
    const { point } = await halted(p);
    const old = p.secret;
    p.secret = "another secret";
    const r = await back(p, point);
    expect(r).toEqual({ status: 409, body: { refused: [NOT_PROVEN] } });
    expect(r.body.refused[0]).toContain("given before the webhook secret was changed (the old secret makes it valid again)");
    const now = (await get(p)).body.point;
    expect(now).toEqual(pointOf("another secret", point.seq, now.bookmark));
    p.secret = old; // the old secret back: the point given under it is taken
    expect((await back(p, point)).status).toBe(200);
    await restarted(p);
    expect(p.aborts).toHaveLength(1);
  });

  test("two at once: one goes back", async () => {
    const p = platform({ commit: OLD });
    const { point, confirm } = await halted(p);
    const f = p.running()!;
    const settle = (x: Promise<unknown>) => x.then((taken) => ({ taken }), (refused: unknown) => ({ refused }));
    const [first, second] = await Promise.all([settle(f.goBack(point, confirm)), settle(f.goBack(point, confirm))]);
    expect(first).toEqual({ taken: { undo: expect.objectContaining({ seq: point.seq, proof: expect.any(String) }), backups_to: null } });
    expect(second).toEqual({ refused: new Refused([RESTORING]) });
    await restarted(p);
    await new Promise((res) => setTimeout(res, RESTART_MS * 1.5));
    expect(p.aborts).toHaveLength(1);
  });

  test("the proof of one fixed point, digit by digit", () => {
    // HMAC-SHA-256 of [12,"bookmark-3"] under the HMAC of "factory recovery point 1: key" under the secret (openssl).
    expect(pointOf("a fixed secret", 12, "bookmark-3")).toEqual({ seq: 12, bookmark: "bookmark-3", proof: "9b17b9bf615160a21887df092273f8dff5629c5a258cebcf0b8cd5e08b24c809" });
  });
});

// The backups (server/export.ts) know the events the database forgets when it goes back: they are left where they are,
// and `place.json` names a new place for the next ones, in one call to the bucket however long the log.
describe("POST /factory/recovery and the backups", () => {
  const exportFailed = (p: Platform) => p.rows("SELECT id, detail FROM faults WHERE class = 'export-failed'");
  const lastSeq = (p: Platform) => p.rows("SELECT MAX(seq) AS n FROM events")[0]!.n;
  const manifestAt = (b: MemoryBucket, prefix: string) => JSON.parse(b.objects.get(`${prefix}${MANIFEST_KEY}`)!);
  const placeNow = (p: Platform) => `${PLACE}${stamp(p.clock.now())}/`;
  const exported = async (p: Platform) => {
    await p.alarm();
    await p.running()!.settled();
  };
  // Every object of the bucket now: those that are still there later are compared with it, body for body.
  const snapshot = (b: MemoryBucket) => new Map(b.objects);
  const kept = (b: MemoryBucket, before: Map<string, string>) => [...before].filter(([k, v]) => b.objects.get(k) !== v).map(([k]) => k);

  async function freshStart(p: Platform): Promise<string> {
    const done = await post(p, "/factory/fresh-start", { confirm: (await get(p, "/factory/fresh-start")).body.confirm });
    expect(done.status).toBe(200);
    return done.body.export_prefix;
  }

  // A bookmark, then a ticket recorded and halted again, and a backup of it: the backup is ahead of the bookmark.
  async function ahead(p: Platform, bucket: MemoryBucket, prefix: string): Promise<any> {
    const s = await halted(p);
    expect((await post(p, "/factory/resume")).status).toBe(200);
    expect((await post(p, "/tickets", { title: "forgotten", body: "b" })).status).toBe(200);
    expect((await post(p, "/factory/halt")).status).toBe(200);
    await exported(p);
    expect(manifestAt(bucket, prefix).seq).toBeGreaterThan(s.last_seq);
    return s;
  }

  // Back to `s`, then the next start and two backups, an hour apart, under `to`: neither refused.
  async function backAndOn(p: Platform, bucket: MemoryBucket, s: any, to: string): Promise<void> {
    const r = await back(p, s.point);
    expect(r).toEqual({ status: 200, body: { undo: expect.objectContaining({ proof: expect.any(String) }), backups_to: placeNow(p) } });
    expect(bucket.objects.get(PLACE_KEY)).toBe(JSON.stringify({ prefix: r.body.backups_to }));
    await restarted(p);
    expect((await get(p)).body).toMatchObject({ last_seq: s.last_seq, refusals: [] }); // the next start puts it back
    const puts = bucket.puts.length;
    await exported(p);
    p.clock.advance(EXPORT_INTERVAL_MS);
    await exported(p);
    expect(bucket.puts.slice(puts).filter((k) => k.endsWith(MANIFEST_KEY))).toEqual([`${to}${MANIFEST_KEY}`, `${to}${MANIFEST_KEY}`]);
    expect(manifestAt(bucket, to)).toMatchObject({ seq: lastSeq(p), exported_at: p.clock.now() });
    expect(exportFailed(p)).toEqual([]);
  }

  test.each([
    ["at the bucket's root", false],
    ["under a fresh start's prefix", true],
  ])("left as it was, %s: the next backups go to the new place, and the older one restores the ticket that was forgotten", { timeout: 20_000 }, async (_, fresh) => {
    const bucket = new MemoryBucket();
    const p = platform({ commit: OLD }, bucket);
    let prefix = "";
    if (fresh) {
      expect((await post(p, "/factory/halt")).status).toBe(200);
      prefix = await freshStart(p);
      expect(prefix).toMatch(/^history\//);
    }
    const s = await ahead(p, bucket, prefix);
    const before = snapshot(bucket);
    const to = placeNow(p);
    await backAndOn(p, bucket, s, `${to}${prefix}`);
    expect(kept(bucket, before)).toEqual([]);
    expect(bucket.deletes.filter((k) => !k.startsWith(to))).toEqual([]);

    const into = memory();
    await restoreSnapshot(under(bucket, prefix), into, SCHEMA);
    expect(into.exec("SELECT title FROM tickets")).toEqual([{ title: "forgotten" }]);
    expect(count(p, "tickets")).toBe(0);
  });

  test("to before a fresh start, then a fresh start, then back once more: the backups go on, and the answers give the whole path", { timeout: 30_000 }, async () => {
    const bucket = new MemoryBucket();
    const p = platform({ commit: OLD }, bucket);
    const s = await ahead(p, bucket, ""); // the older history's own backup, ahead of the point
    p.clock.advance(1000);
    const first = await freshStart(p);
    await exported(p);
    expect(manifestAt(bucket, first).seq).toBe(lastSeq(p));

    p.clock.advance(1000);
    const one = placeNow(p);
    await backAndOn(p, bucket, s, one); // the older history again: its own backup at the root is ahead of it, and not read

    p.clock.advance(1000);
    const history = `history/${stamp(p.clock.now())}/`;
    expect(await freshStart(p)).toBe(`${one}${history}`);
    expect(JSON.parse(p.rows("SELECT payload FROM events WHERE seq = 1")[0]!.payload as string)).toMatchObject({ export_prefix: history });
    const t = await ahead(p, bucket, `${one}${history}`);

    p.clock.advance(1000);
    await backAndOn(p, bucket, t, `${placeNow(p)}${history}`);
    expect(manifestAt(bucket, "").seq).toBeGreaterThan(s.last_seq); // the first backup, never moved
    expect(manifestAt(bucket, first).seq).toBeGreaterThan(0);
  });

  test("3,000 more chunks, and one call to the bucket", { timeout: 20_000 }, async () => {
    const bucket = new MemoryBucket();
    const p = platform({ commit: OLD }, bucket);
    const s = await ahead(p, bucket, "");
    for (let i = 0; i < 3000; i++) bucket.objects.set(`chunks/${String(i).padStart(64, "0")}.ndjson`, `${i}\n`);
    const calls: string[] = [];
    const real = { get: bucket.get, put: bucket.put, delete: bucket.delete, list: bucket.list };
    bucket.get = async (k) => (calls.push(`get ${k}`), real.get.call(bucket, k));
    bucket.put = async (k, v) => (calls.push(`put ${k}`), real.put.call(bucket, k, v));
    bucket.delete = async (k) => (calls.push(`delete ${k}`), real.delete.call(bucket, k));
    bucket.list = async (k) => (calls.push(`list ${k}`), real.list.call(bucket, k));
    expect((await back(p, s.point)).status).toBe(200);
    expect(calls).toEqual([`put ${PLACE_KEY}`]);
  });

  test.each([
    ["not taken", false],
    ["taken, with its answer lost", true],
  ])("the write of the new place %s: nothing goes back, the 409 says the backups are untouched, and the next alarm writes one", async (_, taken) => {
    const bucket = new MemoryBucket();
    const p = platform({ commit: OLD }, bucket);
    const s = await ahead(p, bucket, "");
    const before = snapshot(bucket);
    const f = p.running()!;
    const put = bucket.put.bind(bucket);
    bucket.put = async (k, v) => {
      if (k !== PLACE_KEY) return put(k, v);
      if (taken) await put(k, v);
      throw new Error("the answer was lost");
    };
    const to = placeNow(p);
    p.alarmAt = null;
    expect(await back(p, s.point)).toEqual({ status: 409, body: { refused: [
      `the new place of the backups, ${to}, could not be written, so nothing goes back; the backups so far are untouched. ` +
        "It may have been written and only its answer lost: either is right, and the next alarm writes a backup: the answer was lost",
    ] } });
    bucket.put = put;
    expect(p.alarmAt).toEqual(expect.any(Number));
    expect(kept(bucket, before)).toEqual([]);

    await new Promise((res) => setTimeout(res, RESTART_MS * 1.5));
    expect(p.running()).toBe(f);
    expect(p.aborts).toEqual([]);
    p.clock.advance(ALARM_MS);
    await exported(p);
    expect(exportFailed(p)).toEqual([]);
    expect(manifestAt(bucket, taken ? to : "")).toMatchObject({ seq: lastSeq(p), exported_at: p.clock.now() });
    if (taken) expect(kept(bucket, before)).toEqual([]);
  });

  test("a refused bookmark: the 409 says where the next backups go, and the next alarm writes one there", async () => {
    const bucket = new MemoryBucket();
    const p = platform({ commit: OLD }, bucket);
    const s = await ahead(p, bucket, "");
    const before = snapshot(bucket);
    const to = placeNow(p);
    p.refuseBookmarks = true;
    expect(await back(p, s.point)).toEqual({ status: 409, body: { refused: [
      `the platform does not take bookmark ${s.point.bookmark}: no such bookmark: ${s.point.bookmark}; the next backups go to ${to}, and the next alarm writes one there`,
    ] } });

    p.clock.advance(ALARM_MS);
    await exported(p);
    expect(manifestAt(bucket, to)).toMatchObject({ seq: lastSeq(p), exported_at: p.clock.now() });
    expect(kept(bucket, before)).toEqual([]);
    expect(exportFailed(p)).toEqual([]);
  });

  test.each([
    ["not JSON", "{"],
    ["not an object", "null"],
    ["without a prefix", "{}"],
    ["naming the root", JSON.stringify({ prefix: "" })],
    ["naming a history, not a place", JSON.stringify({ prefix: "history/2026-12-15T21-47-23Z/" })],
  ])("a place that cannot be read, %s: the exports stop with export-failed and what to do, and never go to the root", async (_, body) => {
    const bucket = new MemoryBucket();
    const p = platform({ commit: OLD }, bucket);
    await ahead(p, bucket, "");
    bucket.objects.set(PLACE_KEY, body);
    const before = snapshot(bucket);
    const puts = bucket.puts.length;
    p.clock.advance(EXPORT_INTERVAL_MS);
    await exported(p);
    expect(bucket.puts.length).toBe(puts);
    expect(bucket.objects).toEqual(before);
    expect(exportFailed(p)).toEqual([{ id: expect.any(Number), detail: JSON.stringify({ error: "BadPlace" }) }]);
    expect(faultAction({ class: "export-failed", detail: { error: "BadPlace" } })).toBe(EXPORT_REFUSALS.BadPlace);
    expect(p.running()!.exportStatus()).toMatchObject({ last_error: "BadPlace" });
  });

  test("no bucket: nothing is written, and the answer says so", async () => {
    const p = platform({ commit: OLD });
    const s = await halted(p);
    expect(await back(p, s.point)).toEqual({ status: 200, body: { undo: expect.objectContaining({ proof: expect.any(String) }), backups_to: null } });
  });
});

test("where the platform keeps no history, and there is no secret, there is no point and nothing to go back to", async () => {
  const w = await new World().start(1);
  await w.send("Halted", { reason: "owner", note: null });
  const s = await w.factory.recoveryStatus();
  expect(s).toMatchObject({ point: null, refusals: [] });
  await expect(w.factory.goBack({ seq: s.last_seq, bookmark: "bookmark-1", proof: "0".repeat(64) }, recoveryPhrase(s.last_seq)))
    .rejects.toEqual(new Refused([NOT_PROVEN, "the platform keeps no history of this database: there is nothing to go back to"]));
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
      expect(s.point.bookmark).toMatch(/^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}$/);
      expect(s.point).toEqual(pointOf(WORKERD_SECRET, s.last_seq, s.point.bookmark));
      const r = await send("POST", RECOVERY, { point: s.point, confirm: s.confirm });
      expect(r.status).toBe(409);
      expect(r.body.refused).toHaveLength(1);
      expect(r.body.refused[0]).toMatch(new RegExp(`^the platform does not take bookmark ${s.point.bookmark}: `));
      expect((await send("POST", "/factory/resume", {})).status).toBe(200);
      expect((await send("GET", RECOVERY)).body).toMatchObject({ halted: false, last_seq: s.last_seq + 1 });
      await mf.dispose();
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
