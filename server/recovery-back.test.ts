// The way back (T313): POST /factory/recovery puts the database back to a bookmark of the platform's history, at the
// restart that follows its answer, and answers the point that undoes it. It takes only a point the server gave (T332).
// On the stand-in for the platform (server/test/platform.ts), and in workerd, which keeps bookmarks but cannot restore one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { JsonWebKey } from "./auth.ts";
import { ALARM_MS, EXPORT_INTERVAL_MS, RESTART_MS } from "./do.ts";
import { MANIFEST_KEY, restoreSnapshot, under } from "./export.ts";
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
    expect(r).toEqual({ status: 200, body: { undo: { seq: newer.last_seq, bookmark: expect.any(String), proof: null }, backup: null } });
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
    expect(r).toEqual({ status: 200, body: { undo: pointOf(p.secret, later.last_seq, r.body.undo.bookmark), backup: null } });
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
    p.secret = "another secret";
    expect(await back(p, point)).toEqual({ status: 409, body: { refused: [NOT_PROVEN] } });
    const now = (await get(p)).body.point;
    expect(now).toEqual(pointOf("another secret", point.seq, now.bookmark));
    expect((await back(p, now)).status).toBe(200);
  });

  test("the proof of one fixed point, digit by digit", () => {
    // HMAC-SHA-256 of [12,"bookmark-3"] under the HMAC of "factory recovery point 1: key" under the secret (openssl).
    expect(pointOf("a fixed secret", 12, "bookmark-3")).toEqual({ seq: 12, bookmark: "bookmark-3", proof: "9b17b9bf615160a21887df092273f8dff5629c5a258cebcf0b8cd5e08b24c809" });
  });
});

// The backup (server/export.ts) knows the events the database forgets when it goes back: it is moved aside first.
describe("POST /factory/recovery and the backup", () => {
  const objects = (b: MemoryBucket, prefix: string) => [...b.objects].filter(([k]) => k.startsWith(prefix)).sort();
  const exportFailed = (p: Platform) => p.rows("SELECT id FROM faults WHERE class = 'export-failed'");
  const lastSeq = (p: Platform) => p.rows("SELECT MAX(seq) AS n FROM events")[0]!.n;
  const exported = async (p: Platform) => {
    await p.alarm();
    await p.running()!.settled();
  };

  // A bookmark, then a ticket recorded and halted again, and a backup of it: the backup is ahead of the bookmark.
  async function ahead(p: Platform, bucket: MemoryBucket, prefix: string): Promise<{ s: any; manifest: string }> {
    const s = await halted(p);
    expect((await post(p, "/factory/resume")).status).toBe(200);
    expect((await post(p, "/tickets", { title: "forgotten", body: "b" })).status).toBe(200);
    expect((await post(p, "/factory/halt")).status).toBe(200);
    await exported(p);
    const manifest = bucket.objects.get(`${prefix}${MANIFEST_KEY}`)!;
    expect(JSON.parse(manifest).seq).toBeGreaterThan(s.last_seq);
    return { s, manifest };
  }

  test.each([
    ["at the bucket's root", false],
    ["under a fresh start's prefix", true],
  ])("moved aside whole, %s: the next backups start afresh and the copy restores the ticket that was forgotten", { timeout: 20_000 }, async (_, fresh) => {
    const bucket = new MemoryBucket();
    const p = platform({ commit: OLD }, bucket);
    let prefix = "";
    if (fresh) {
      expect((await post(p, "/factory/halt")).status).toBe(200);
      const done = await post(p, "/factory/fresh-start", { confirm: (await get(p, "/factory/fresh-start")).body.confirm });
      expect(done.status).toBe(200);
      prefix = done.body.export_prefix;
      expect(prefix).not.toBe("");
    }
    const { s, manifest } = await ahead(p, bucket, prefix);

    const r = await back(p, s.point);
    const backup = `before-rollback/${stamp(p.clock.now())}/`;
    expect(r).toEqual({ status: 200, body: { undo: expect.objectContaining({ proof: expect.any(String) }), backup } });
    expect(bucket.objects.has(`${prefix}${MANIFEST_KEY}`)).toBe(false);
    expect(bucket.objects.get(`${backup}${MANIFEST_KEY}`)).toBe(manifest);
    const copy = objects(bucket, backup);
    await restarted(p);
    expect((await get(p)).body).toMatchObject({ last_seq: s.last_seq, refusals: [] }); // the next start puts it back

    await exported(p);
    p.clock.advance(EXPORT_INTERVAL_MS);
    await exported(p);
    expect(bucket.puts.filter((k) => k === `${prefix}${MANIFEST_KEY}`)).toHaveLength(3);
    expect(JSON.parse(bucket.objects.get(`${prefix}${MANIFEST_KEY}`)!).seq).toBe(lastSeq(p));
    expect(exportFailed(p)).toEqual([]);
    expect(objects(bucket, backup)).toEqual(copy);

    const into = memory();
    await restoreSnapshot(under(bucket, backup), into, SCHEMA);
    expect(into.exec("SELECT title FROM tickets")).toEqual([{ title: "forgotten" }]);
    expect(count(p, "tickets")).toBe(0);
  });

  test("a copy cut short: the backup is where it was, nothing goes back, the 409 says so, and the backups go on", async () => {
    const bucket = new MemoryBucket();
    const p = platform({ commit: OLD }, bucket);
    const { s, manifest } = await ahead(p, bucket, "");
    const before = objects(bucket, "chunks/");
    const f = p.running()!;
    bucket.failAfter = bucket.puts.length + bucket.deletes.length + 1;
    const r = await back(p, s.point);
    expect(r.status).toBe(409);
    expect(r.body.refused).toHaveLength(1);
    expect(r.body.refused[0]).toMatch(/^the backup could not be moved aside, so nothing goes back; it is where it was: write of .* cut short$/);
    expect(bucket.objects.get(MANIFEST_KEY)).toBe(manifest);
    expect(objects(bucket, "chunks/")).toEqual(before);
    bucket.failAfter = Infinity;

    await new Promise((res) => setTimeout(res, RESTART_MS * 1.5));
    expect(p.running()).toBe(f);
    expect(p.aborts).toEqual([]);
    expect(lastSeq(p)).toBeGreaterThan(s.last_seq);
    p.clock.advance(EXPORT_INTERVAL_MS);
    await exported(p);
    expect(exportFailed(p)).toEqual([]);
    expect(JSON.parse(bucket.objects.get(MANIFEST_KEY)!).exported_at).toBe(p.clock.now());
  });

  test("a listed chunk that cannot be read: the move is refused before either manifest is written or deleted", async () => {
    const bucket = new MemoryBucket();
    const p = platform({ commit: OLD }, bucket);
    const { s, manifest } = await ahead(p, bucket, "");
    const before = objects(bucket, "chunks/");
    const lost = before[0]![0];
    const read = bucket.get.bind(bucket);
    bucket.get = async (k) => (k === lost ? null : read(k));
    const puts = bucket.puts.length;
    const r = await back(p, s.point);
    bucket.get = read;
    expect(r).toEqual({ status: 409, body: { refused: [`the backup could not be moved aside, so nothing goes back; it is where it was: chunk ${lost} is listed but could not be read`] } });
    expect(bucket.objects.get(MANIFEST_KEY)).toBe(manifest);
    expect(objects(bucket, "chunks/")).toEqual(before);
    expect(bucket.puts.slice(puts).filter((k) => k.endsWith(MANIFEST_KEY))).toEqual([]);
    expect(bucket.deletes).not.toContain(MANIFEST_KEY);
  });

  test("a bookmark refused after the backup was moved:the next alarm writes a new backup at once", async () => {
    const bucket = new MemoryBucket();
    const p = platform({ commit: OLD }, bucket);
    const { s, manifest } = await ahead(p, bucket, "");
    p.refuseBookmarks = true;
    expect(await back(p, s.point)).toEqual({ status: 409, body: { refused: [`the platform does not take bookmark ${s.point.bookmark}: no such bookmark: ${s.point.bookmark}`] } });
    expect(bucket.objects.has(MANIFEST_KEY)).toBe(false);
    expect(bucket.objects.get(`before-rollback/${stamp(p.clock.now())}/${MANIFEST_KEY}`)).toBe(manifest);

    p.clock.advance(ALARM_MS);
    await exported(p);
    expect(JSON.parse(bucket.objects.get(MANIFEST_KEY)!)).toMatchObject({ seq: lastSeq(p), exported_at: p.clock.now() });
    expect(exportFailed(p)).toEqual([]);
  });

  test("no backup yet: nothing is moved, and the answer says so", async () => {
    const bucket = new MemoryBucket();
    const p = platform({ commit: OLD }, bucket);
    const s = await halted(p);
    expect(await back(p, s.point)).toEqual({ status: 200, body: { undo: expect.objectContaining({ proof: expect.any(String) }), backup: null } });
    expect(bucket.puts).toEqual([]);
    expect(bucket.deletes).toEqual([]);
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
