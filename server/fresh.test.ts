// A fresh start of the history (issue #192): each refusal, what is kept and what is not,
// ids that go on, the archive, a restart at each point, and the new history replaying and
// restoring to the same tables.
import { beforeEach, describe, expect, test } from "vitest";
import { Factory } from "./do.ts";
import { MANIFEST_KEY, dumpAll, exportSnapshot, historyBucket, restoreSnapshot, under, type Manifest, type ObjectBucket } from "./export.ts";
import { freshStart, stamp } from "./fresh.ts";
import { LATEST_MIGRATION, MIGRATIONS, verifySchema } from "./migrations.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import { init, rebuild } from "./store.ts";
import { OWNER_TOKEN, ownerAuth } from "./test/access.ts";
import { SCHEMA, dump, memory } from "./test/harness.ts";
import { ENV, World, credentialHash, gate } from "./test/world.ts";
import { replays, snapshotOf } from "../scripts/e2e/replay.ts";
import type { Owner } from "../scripts/e2e/owner.ts";

class Bucket implements ObjectBucket {
  readonly objects = new Map<string, string>();
  failPut: ((key: string) => boolean) | null = null;
  hold: Promise<void> | null = null;
  reached: (() => void) | null = null; // called when a put starts to wait on `hold`
  async get(key: string) {
    return this.objects.get(key) ?? null;
  }
  async put(key: string, body: string) {
    if (this.hold !== null) this.reached?.();
    await this.hold;
    if (this.failPut?.(key)) throw new Error(`put ${key} failed`);
    this.objects.set(key, body);
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
  async list(prefix: string) {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  under(prefix: string): Record<string, string> {
    return Object.fromEntries([...this.objects].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]));
  }
  root(): Record<string, string> {
    return Object.fromEntries([...this.objects].filter(([k]) => !/^(archive|history)\//.test(k)));
  }
}

let auth: OwnerAuth;
beforeEach(async () => {
  auth = await ownerAuth(async () => []);
});

// A factory with an export bucket, as deployed. `restart` gives a new object on the same database.
function wired(w: World, bucket: Bucket | null): Factory {
  w.factory = new Factory(w.db, {
    github: w.github, alerts: w.alerts, clock: w.clock, env: ENV, schema: SCHEMA, config_hash: "c".repeat(64),
    ...(bucket === null ? {} : { export: { bucket } }),
  }, async (at) => void w.alarms.push(at));
  return w.factory;
}

// The rehearsal's history, with two runners: T1 merged, T2 built and stopped, then the factory halted and exported.
async function history(bucket: Bucket | null = new Bucket()): Promise<[World, Bucket]> {
  const w = new World();
  wired(w, bucket);
  await w.start(2);
  w.factory.seen(1);
  const t1 = await w.create();
  await w.toMerging(t1);
  await w.alarm();
  expect(w.ticket(t1).phase).toBe("merged");
  const t2 = await w.create();
  await w.approve(t2);
  await w.lease(t2);
  await w.push(t2);
  await w.send("Stopped", { ticket: t2 });
  await w.alarm();
  await w.send("Halted", { reason: "owner", note: null });
  await w.alarm();
  return [w, bucket ?? new Bucket()];
}

const confirm = async (w: World) => (await w.factory.freshPlan()).confirm;
const fresh = async (w: World, fail?: Parameters<Factory["freshStart"]>[2]) => w.factory.freshStart("owner:cli", await confirm(w), fail);
const refusals = async (w: World, phrase?: string) => {
  try {
    await w.factory.freshStart("owner:cli", phrase ?? (await confirm(w)));
  } catch (err) {
    return (err as { refusals?: string[] }).refusals ?? [(err as Error).message];
  }
  return [];
};

async function http(w: World, method: string, body?: unknown, token = OWNER_TOKEN): Promise<{ status: number; body: any }> {
  const res = await owner(w.factory, auth, new Request("http://factory/factory/fresh-start", {
    method, headers: { authorization: `Bearer ${token}`, "idempotency-key": "fresh", "content-type": "application/json" }, body: method === "GET" || body === undefined ? null : JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
}

describe("it refuses unless the factory is halted and idle, and the owner typed the phrase", () => {
  // Each case starts from the halted, idle history and breaks one condition; nothing changes.
  const cases: [string, (w: World, b: Bucket) => Promise<void>, RegExp][] = [
    ["not halted", async (w) => void (await w.send("Resumed", {})), /not halted/],
    ["a job queued", async (w) => {
      await w.send("Resumed", {});
      await w.approve(2);
      await w.send("Halted", { reason: "owner", note: null });
    }, /job \d+ \(T2, build\) is queued/],
    ["a job leased", async (w) => {
      await w.send("Resumed", {});
      await w.approve(2);
      await w.lease(2);
      await w.send("Halted", { reason: "owner", note: null });
    }, /job \d+ \(T2, build\) is leased/],
    ["an effect pending", async (w) => {
      w.db.exec("UPDATE effects SET state = 'pending' WHERE id = (SELECT MAX(id) FROM effects)");
    }, /effect \d+ \(\w+\) is pending/],
    ["an effect running", async (w) => {
      w.db.exec("UPDATE effects SET state = 'running' WHERE id = (SELECT MAX(id) FROM effects)");
    }, /effect \d+ \(\w+\) is running/],
    ["a merge call out, the slot held", async (w) => {
      w.db.exec("UPDATE tickets SET phase = 'merging', slot = 1, slot_seq = 1, merge_rec = NULL, merge_sha = NULL WHERE id = 1");
    }, /T1 has a merge call out.*T1 holds the merge slot|T1 holds the merge slot/s],
    ["an open fault", async (w) => {
      await w.send("FaultRaised", { class: "stuck", subject: "T2", detail: {} }, "timer");
    }, /fault \d+ \(stuck T2\) is open/],
    ["an alert issue open on GitHub", async (w) => {
      await w.send("FaultRaised", { class: "stuck", subject: "T2", detail: {} }, "timer");
      await w.alarm(); // its first alert opens an issue
      const f = w.db.exec("SELECT id FROM faults")[0]!.id as number;
      await w.send("FaultAcked", { fault: f });
      w.alerts.issues.set("ALERT: stuck T2", { number: 100, open: true }); // acknowledged, then opened again
    }, /alert issue #100 \(fault \d+\) is open on GitHub/],
  ];

  test.each(cases)("%s", async (_, breakIt, why) => {
    const [w, b] = await history();
    await breakIt(w, b);
    const before = dump(w.db);
    const objects = JSON.stringify([...b.objects]);
    expect((await refusals(w)).join("\n")).toMatch(why);
    expect(dump(w.db)).toBe(before);
    expect(JSON.stringify([...b.objects])).toBe(objects); // not even the final export
  });

  test("an alert issue that cannot be read from GitHub", async () => {
    const [w, b] = await history();
    await w.send("FaultRaised", { class: "stuck", subject: "T2", detail: {} }, "timer");
    await w.alarm(); // its first alert opens an issue
    await w.send("FaultAcked", { fault: w.db.exec("SELECT id FROM faults")[0]!.id as number });
    w.alerts.issues.get("ALERT: stuck T2")!.open = false;
    w.alerts.isClosed = async () => { throw new Error("GitHub is down"); };
    const before = dump(w.db);
    const objects = JSON.stringify([...b.objects]);
    const why = await refusals(w);
    expect(why).toHaveLength(1);
    expect(why[0]).toMatch(/^alert issue #\d+ \(fault \d+\) could not be read: try again$/);
    expect(dump(w.db)).toBe(before);
    expect(JSON.stringify([...b.objects])).toBe(objects);
  });

  test("an archive place that already holds objects; once emptied, it goes ahead", async () => {
    const [w, b] = await history();
    const { last_seq } = await w.factory.freshPlan();
    const prefix = `archive/${stamp(w.clock.now())}-seq${last_seq}/`;
    b.objects.set(`${prefix}x`, "there already");
    const before = dump(w.db);
    expect(await refusals(w)).toEqual([`${prefix} already holds objects: wait a second and run it again`]);
    expect(dump(w.db)).toBe(before);
    b.objects.delete(`${prefix}x`);
    expect(await fresh(w)).toMatchObject({ archive: prefix });
  });

  test("without an export bucket: nothing could be archived", async () => {
    const [w] = await history(null);
    expect(await refusals(w)).toEqual(["no export bucket is bound: the old history could not be archived"]);
  });

  test("without the phrase, or with another, through the owner's door; a stranger is not let in", async () => {
    const [w, b] = await history();
    const before = dump(w.db);
    const plan = await http(w, "GET");
    expect(plan).toMatchObject({ status: 200, body: { factory: ENV.config.repo.name, tickets: 2, refusals: [] } });
    expect(plan.body.confirm).toBe(`discard ${plan.body.events} events and 2 tickets of ${ENV.config.repo.name}`);
    for (const body of [{}, { confirm: "yes" }, { confirm: plan.body.confirm.replace("2 tickets", "1 tickets") }]) {
      const r = await http(w, "POST", body);
      expect(r.status).toBe(409);
      expect(r.body.refused[0]).toBe(`type the confirmation exactly: ${plan.body.confirm}`);
    }
    for (const m of ["GET", "POST"]) expect((await http(w, m, { confirm: plan.body.confirm }, "not-the-owner")).status).toBe(401);
    expect(dump(w.db)).toBe(before);
    expect(b.objects.size).toBeGreaterThan(0);
    expect(Object.keys(b.under("archive/"))).toEqual([]);
  });
});

describe("a fresh start", () => {
  test("archives the old export, keeps what outlives a history, and starts the log with HistoryStarted", async () => {
    const [w, b] = await history();
    const old = w.state;
    w.db.exec("UPDATE runners SET asked_at = ? WHERE id = 1", [w.clock.now() - 5_000]); // as an outside reviewer's ask would (T196)
    const runners = w.db.exec("SELECT * FROM runners");
    expect(runners.map((x) => x.asked_at)).toEqual([w.clock.now() - 5_000, null]);
    const factory = w.db.exec("SELECT tick_at, config_hash, next_token FROM factory")[0]!;
    const last = w.db.exec("SELECT MAX(seq) AS n FROM events")[0]!.n as number;
    const whole = dumpAll(w.db);
    const rootBefore = b.root();
    w.clock.t = Date.UTC(2026, 11, 14, 2, 3, 4);
    const r = await http(w, "POST", { confirm: await confirm(w) });
    expect(r).toEqual({
      status: 200,
      body: { seq: 1, discarded: { last_seq: last, events: last, tickets: 2 }, archive: `archive/2026-12-14T02-03-04Z-seq${last}/`, export_prefix: "history/2026-12-14T02-03-04Z/" },
    });

    // The archive: the whole old history, restoring to every row as it was; the old export left where it was.
    const archived = memory();
    expect(await restoreSnapshot(under(b, r.body.archive), archived, SCHEMA)).toMatchObject({ seq: last });
    expect(dumpAll(archived)).toBe(whole);
    expect(b.root()).toEqual(rootBefore);
    expect(b.under(r.body.export_prefix)).toEqual({});

    // The new log: one event, by the owner, naming the archive and where each count goes on.
    const events = w.events();
    expect(events).toEqual([expect.objectContaining({
      seq: 1, kind: "HistoryStarted", actor: "owner:cli", actions: ["Halt"], rejected: null,
      payload: {
        archive: r.body.archive, export_prefix: r.body.export_prefix, previous: { last_seq: last, tickets: 2 },
        next: { ticket: 3, job: old.next.job, effect: old.next.effect, fault: old.next.fault, token: factory.next_token, proposal: old.next.proposal },
        runners: [1, 2].map((id) => ({ id, name: `r${id}`, token_hash: credentialHash(id), enabled: true, limited: false, limited_since: null, paused_since: null, can: ["build:factory", "review"] })),
        seats: ["claude"],
      },
    })]);
    // Kept: the runners with their ids, credentials, last sightings and last asks; tick_at, config_hash and the token count.
    expect(w.db.exec("SELECT * FROM runners")).toEqual(runners);
    expect(w.db.exec("SELECT halted, halt_reason, halt_seq, tick_at, config_hash, next_token, main_sha, baseline FROM factory")).toEqual([
      { halted: 1, halt_reason: "owner", halt_seq: 1, ...factory, main_sha: null, baseline: "unknown" },
    ]);
    // Reset: every other table empty; the schema is schema.sql's, stamped at the latest migration.
    for (const t of ["tickets", "jobs", "effects", "faults", "proposals"]) expect(w.db.exec(`SELECT COUNT(*) AS n FROM ${t}`)).toEqual([{ n: 0 }]);
    expect(() => verifySchema(w.db, SCHEMA)).not.toThrow();
    expect(w.db.exec("SELECT version FROM schema_migrations ORDER BY version").map((x) => x.version)).toEqual(MIGRATIONS.map((m) => m.version));
    expect(LATEST_MIGRATION).toBeGreaterThanOrEqual(1);
  });

  test("then ids go on past the old history's, the runner is seen, and the new history replays and restores to the same tables", async () => {
    const [w, b] = await history();
    const old = w.state;
    const oldBranches = Object.values(old.tickets).map((t) => t.branch);
    await fresh(w);
    const done = w.events()[0]!.payload;

    // A restart, as the deploy that follows gives: the stamped database starts. The rehearsal's
    // replay check takes its snapshot through the owner's door.
    wired(w, b);
    await w.factory.start();
    let replayKey = 0;
    const o = {
      call: async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
        const res = await owner(w.factory, auth, new Request(`http://factory${path}`, {
          method, headers: { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": `replay-${++replayKey}`, "content-type": "application/json" }, body: body === undefined ? null : JSON.stringify(body),
        }));
        return { status: res.status, body: await res.json() };
      },
    } as unknown as Owner;
    const start = await snapshotOf(o);
    w.factory.seen(1);
    await w.send("Resumed", {});
    const t = await w.create();
    expect(t).toBe(3);
    await w.approve(t);
    expect(w.ticket(t).job_id).toBe(old.next.job);
    await w.lease(t);
    expect(w.state.jobs[old.next.job]!.token).toBe(old.factory.next_token);
    await w.push(t);
    expect(oldBranches).not.toContain(w.ticket(t).branch);
    await w.send("FaultRaised", { class: "stuck", subject: "T3", detail: {} }, "timer");
    expect(w.db.exec("SELECT MIN(id) AS id FROM faults")[0]!.id).toBe(old.next.fault);
    expect(w.db.exec("SELECT MIN(id) AS id FROM effects")[0]!.id).toBe(old.next.effect);
    await w.alarm();

    // The export goes to the new place; the old objects are not touched.
    const rootBefore = JSON.stringify(b.root());
    await exportSnapshot(w.db, historyBucket(b, w.db), w.clock.now());
    expect(JSON.stringify(b.root())).toBe(rootBefore);
    const at = under(b, done.export_prefix);
    expect((JSON.parse((await at.get(MANIFEST_KEY))!) as Manifest).seq).toBe(w.db.exec("SELECT MAX(seq) AS n FROM events")[0]!.n);

    // A restore from the new export gives every table.
    const into = memory();
    await restoreSnapshot(at, into, SCHEMA);
    expect(dumpAll(into)).toBe(dumpAll(w.db));

    // scripts/e2e/replay.ts on the new history: its events since the snapshot after the restart.
    expect(replays(ENV, start, await snapshotOf(o))).toEqual({ events: w.events().length - 1, tickets: 1 });
  });

  test("keeps the seats the owner required, and its log rebuilds them (T204)", async () => {
    const [w] = await history();
    expect(await w.send("RunnerRegistered", { name: "instinct", token_hash: "e".repeat(64), can: ["review:instinct"] })).toMatchObject({ rejected: null });
    expect(await w.send("SeatsSet", { seats: ["claude", "instinct"] })).toMatchObject({ rejected: null });
    expect(w.state.factory.seats).toEqual(["claude", "instinct"]);
    await fresh(w);
    expect(w.events()[0]).toMatchObject({ kind: "HistoryStarted", rejected: null, payload: { seats: ["claude", "instinct"] } });
    expect(w.state.factory.seats).toEqual(["claude", "instinct"]);
    expect(w.db.exec("SELECT seats FROM factory")).toEqual([{ seats: '["claude","instinct"]' }]);

    // A replay of the new log, into a factory as a new one is made, gives the same rows.
    const into = memory();
    init(into, SCHEMA, { ...w.state.factory, halted: false, halt_reason: null, halt_seq: null, next_token: 1, seats: ["claude"] });
    rebuild(w.db, into, ENV);
    expect(into.exec("SELECT seats FROM factory")).toEqual([{ seats: '["claude","instinct"]' }]);
    expect(dump(into)).toBe(dump(w.db));
  });

  test("keeps the pause the owner set on a runner, and its log rebuilds it (T282)", async () => {
    const [w] = await history();
    expect(await w.send("PauseSet", { runner: 1, paused: true })).toMatchObject({ actions: [], rejected: null });
    const since = w.state.runners[1]!.paused_since;
    expect(since).not.toBeNull();
    await fresh(w);
    expect(w.events()[0]).toMatchObject({
      kind: "HistoryStarted", rejected: null, payload: { runners: [{ id: 1, paused_since: since }, { id: 2, paused_since: null }] },
    });
    expect(w.db.exec("SELECT id, paused_since FROM runners ORDER BY id")).toEqual([{ id: 1, paused_since: since }, { id: 2, paused_since: null }]);

    // A replay of the new log, into a factory as a new one is made, gives the same rows.
    const into = memory();
    init(into, SCHEMA, { ...w.state.factory, halted: false, halt_reason: null, halt_seq: null, next_token: 1, seats: ["claude"] });
    rebuild(w.db, into, ENV);
    expect(into.exec("SELECT id, paused_since FROM runners ORDER BY id")).toEqual([{ id: 1, paused_since: since }, { id: 2, paused_since: null }]);
    expect(dump(into)).toBe(dump(w.db));

    // Still paused: it is refused a job, and the runner beside it takes one.
    await w.send("Resumed", {});
    const t = await w.create();
    await w.approve(t);
    const grant = (runner: number) => w.send("LeaseGranted", { job: w.ticket(t).job_id!, runner, token: w.state.factory.next_token, head_at_lease: null, main_sha: w.state.factory.main_sha }, `runner:${runner}`);
    expect(await grant(1)).toMatchObject({ rejected: "not-enabled" });
    expect(await grant(2)).toMatchObject({ rejected: null });
  });

  test("puts the doctor's proposals a day back to 3, as in a new factory (T328)", async () => {
    const [w] = await history();
    expect(w.state.factory.proposals_a_day).toBe(3); // a new factory's number
    const res = await owner(w.factory, auth, new Request("http://factory/factory/door", {
      method: "POST", headers: { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": "cap", "content-type": "application/json" }, body: JSON.stringify({ proposals_a_day: 6 }),
    }));
    expect(res.status).toBe(200);
    expect(w.state.factory.proposals_a_day).toBe(6);
    await fresh(w);
    expect(w.events()[0]).toMatchObject({ kind: "HistoryStarted", rejected: null });
    expect(w.state.factory.proposals_a_day).toBe(3);
    expect(w.db.exec("SELECT proposals_a_day FROM factory")).toEqual([{ proposals_a_day: 3 }]);
  });

  test("a second fresh start archives the first one's history from its own place", async () => {
    const [w, b] = await history();
    await fresh(w);
    w.clock.advance(1000);
    await w.factory.freshStart("owner:cli", await confirm(w));
    const again = w.events()[0]!.payload;
    expect(again.previous).toEqual({ last_seq: 1, tickets: 0 });
    expect(again.next.ticket).toBe(3);
    const archived = memory();
    expect(await restoreSnapshot(under(b, again.archive), archived, SCHEMA)).toMatchObject({ seq: 1 });
    expect(archived.exec("SELECT kind FROM events")).toEqual([{ kind: "HistoryStarted" }]);
  });

  test("HistoryStarted is refused anywhere but as the first event", async () => {
    const [w] = await history();
    const payload = { archive: "a/", export_prefix: "h/", previous: { last_seq: 0, tickets: 0 }, next: { ticket: 1, job: 1, effect: 1, fault: 1, token: 1 }, runners: [] };
    expect(await w.send("HistoryStarted", payload)).toMatchObject({ actions: [], rejected: "invalid" });
  });

  test("stamp writes a time as the ISO date, for keys", () => {
    expect(stamp(0)).toBe("1970-01-01T00-00-00Z");
    expect(stamp(951_782_400_000)).toBe("2000-02-29T00-00-00Z");
    expect(stamp(1_797_216_184_567)).toBe("2026-12-14T02-43-04Z");
    expect(stamp(4_102_444_799_999)).toBe("2099-12-31T23-59-59Z");
  });
});

describe("nothing is lost, and nothing is half done", () => {
  test("a failed write of the archive, a chunk or its manifest, changes no row", async () => {
    for (const bad of [(k: string) => k.startsWith("archive/") && k.includes("/chunks/"), (k: string) => k.startsWith("archive/") && k.endsWith(MANIFEST_KEY)]) {
      const [w, b] = await history();
      const before = dump(w.db);
      b.failPut = bad;
      await expect(fresh(w)).rejects.toThrow(/failed/);
      expect(dump(w.db)).toBe(before);
      b.failPut = null;
      w.clock.advance(1000);
      await fresh(w);
      expect(w.events()[0]!.kind).toBe("HistoryStarted");
    }
  });

  test("an archive chunk lost, or changed, once written: refused, and nothing changed", async () => {
    for (const change of [() => undefined, (v: string) => v.replace('"owner:leo"', '"owner:mallory"')]) {
      const [w, b] = await history();
      const before = dump(w.db);
      const put = b.put.bind(b);
      let first = true;
      b.put = async (k, v) => {
        if (!(k.startsWith("archive/") && k.includes("/chunks/") && v.includes('"owner:leo"') && first)) return put(k, v);
        first = false;
        const now = change(v);
        if (now !== undefined) await put(k, now);
      };
      expect((await refusals(w)).join()).toMatch(/the archive cannot be trusted: chunk [0-9a-f]{64} \(\w+ from \d+\) (is missing|does not match its hash).*; nothing was changed$/);
      expect(dump(w.db)).toBe(before);
    }
  });

  test("an archive manifest read back without a table's chunk: refused, and nothing changed", async () => {
    const [w, b] = await history();
    const before = dump(w.db);
    const put = b.put.bind(b);
    b.put = async (k, v) => {
      if (!(k.startsWith("archive/") && k.endsWith(MANIFEST_KEY))) return put(k, v);
      const m = JSON.parse(v) as Manifest;
      return put(k, JSON.stringify({ ...m, chunks: m.chunks.filter((c) => c.table !== "tickets") }));
    };
    expect((await refusals(w)).join()).toMatch(/the archive cannot be trusted: (its manifest is not the one written|manifest\.json counts \d+ rows of tickets, its chunks hold 0)/);
    expect(dump(w.db)).toBe(before);
  });

  test("an archive manifest read back with a mismatched seq: refused, and nothing changed", async () => {
    const [w, b] = await history();
    const before = dump(w.db);
    const put = b.put.bind(b);
    b.put = async (k, v) => {
      if (!(k.startsWith("archive/") && k.endsWith(MANIFEST_KEY))) return put(k, v);
      const m = JSON.parse(v) as Manifest;
      return put(k, JSON.stringify({ ...m, seq: m.seq + 1 }));
    };
    expect((await refusals(w)).join()).toMatch(/the archive cannot be trusted: .*seq.*; nothing was changed$/);
    expect(dump(w.db)).toBe(before);
  });

  test("the history's own export lost a chunk: the archive, written from the database, restores whole", async () => {
    const [w, b] = await history();
    await exportSnapshot(w.db, b, w.clock.now(), 5);
    const lost = (JSON.parse(b.objects.get(MANIFEST_KEY)!) as Manifest).chunks.find((c) => c.table === "events" && c.first === 6)!;
    expect(b.objects.delete(`chunks/${lost.sha256}.ndjson`)).toBe(true);
    await expect(restoreSnapshot(b, memory(), SCHEMA)).rejects.toThrow("is missing");
    const old = dumpAll(w.db);
    const done = await fresh(w);
    const into = memory();
    await restoreSnapshot(under(b, done.archive), into, SCHEMA);
    expect(dumpAll(into)).toBe(old);
  });

  test("while one runs, its plan says so and a second is refused; after it ends, running is false again", async () => {
    const [w, b] = await history();
    const hold = gate();
    const reached = gate();
    b.hold = hold.promise;
    b.reached = () => reached.open();
    const going = fresh(w);
    await reached.promise;
    const p = await w.factory.freshPlan();
    expect(p.running).toBe(true);
    expect(p.refusals[0]).toBe("a fresh start is running: wait for it to end");
    expect(await refusals(w, p.confirm)).toEqual(["a fresh start is running: wait for it to end"]);
    b.hold = null;
    hold.open();
    await going;
    expect((await w.factory.freshPlan()).running).toBe(false);
    expect(w.events().map((e) => e.kind)).toEqual(["HistoryStarted"]);
  });

  test("an alert issue opened again on GitHub while the archive is written: refused, and nothing changed", async () => {
    const [w, b] = await history();
    await w.send("FaultRaised", { class: "stuck", subject: "T2", detail: {} }, "timer");
    await w.alarm(); // its first alert opens an issue
    await w.send("FaultAcked", { fault: w.db.exec("SELECT id FROM faults")[0]!.id as number });
    const issue = w.alerts.issues.get("ALERT: stuck T2")!;
    issue.open = false; // closed on GitHub: the plan lets it go ahead
    expect((await w.factory.freshPlan()).refusals).toEqual([]);
    const hold = gate();
    const reached = gate();
    b.hold = hold.promise;
    b.reached = () => reached.open();
    const going = refusalsOf(fresh(w));
    await reached.promise;
    issue.open = true; // reopened while the archive is written
    b.hold = null;
    const before = dump(w.db);
    hold.open();
    expect(await going).toEqual([expect.stringMatching(/alert issue #\d+ \(fault \d+\) is open on GitHub: close it/)]);
    expect(dump(w.db)).toBe(before);
  });

  test("an event that comes while the archive is written: refused, and the history kept", async () => {
    const [w, b] = await history();
    const hold = gate();
    const reached = gate();
    b.hold = hold.promise;
    b.reached = () => reached.open();
    const going = refusalsOf(fresh(w));
    await reached.promise; // the archive is being written
    b.hold = null;
    await w.send("TicketCreated", { title: "late", body: "b" });
    const before = dump(w.db);
    hold.open();
    expect((await going).join()).toMatch(/history moved/);
    expect(dump(w.db)).toBe(before);
    expect(w.ticket(3).title).toBe("late");
  });

  test("a call of the object's own still out after the archive is written: refused, and nothing changed", async () => {
    const [w, b] = await history();
    const phrase = await confirm(w);
    const before = dump(w.db);
    const line = "1 calls to GitHub or the alert channel are out: run it again in a minute";
    let calls = 0;
    const ctx = (busy: () => string[]) => ({ db: w.db, env: ENV, alerts: w.alerts, schema: SCHEMA, migrations: MIGRATIONS, bucket: b, busy });
    expect(await refusalsOf(freshStart(ctx(() => (calls++, [line])), "owner:cli", phrase, w.clock.now()))).toEqual([line]);
    expect(calls).toBe(1);
    expect(dump(w.db)).toBe(before);
    const done = await freshStart(ctx(() => []), "owner:cli", phrase, w.clock.now() + 1000); // the first archive's place is taken
    expect(done.seq).toBe(1);
  });

  // A restart is the object dying at that point: what it wrote stays, the rest never happens.
  test.each(["exported", "archived", "dropped", "created", "event", "unlogged"] as const)("a restart after %s leaves the old history whole, and running it again completes", async (point) => {
    const [w, b] = await history();
    const before = dump(w.db);
    await expect(fresh(w, (at) => { if (at === point) throw new Error(`restart at ${at}`); })).rejects.toThrow(`restart at ${point}`);
    wired(w, b);
    await w.factory.start();
    expect(dump(w.db)).toBe(before);
    expect(() => verifySchema(w.db, SCHEMA)).not.toThrow();
    w.clock.advance(1000);
    await fresh(w);
    expect(w.events().map((e) => e.kind)).toEqual(["HistoryStarted"]);
    expect(w.db.exec("SELECT MAX(version) AS v FROM schema_migrations")).toEqual([{ v: LATEST_MIGRATION }]);
  });
});

async function refusalsOf(p: Promise<unknown>): Promise<string[]> {
  try {
    await p;
  } catch (err) {
    return (err as { refusals?: string[] }).refusals ?? [(err as Error).message];
  }
  return [];
}
