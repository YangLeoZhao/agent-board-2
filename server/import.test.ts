// An import (issue #211): an export loaded into an empty factory. Each refusal leaves it as it
// was; a restart at each piece leaves it empty; no event and no alarm work until it ends; the
// Halted event comes with the rows; and the export afterwards never writes over a newer backup.
import { beforeAll, describe, expect, test } from "vitest";
import { ALARM_MS, type Factory } from "./do.ts";
import { EXPORT_REFUSALS, MANIFEST_KEY, PLACE_KEY, dumpAll, exportSnapshot, moveOn, readManifest, restoreSnapshot, under, type Manifest } from "./export.ts";
import { importPlan, restoredNote } from "./import.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import { apply, init, factoryRow } from "./store.ts";
import { MemoryBucket } from "./test/bucket.ts";
import { OWNER_TOKEN, ownerAuth } from "./test/access.ts";
import { SCHEMA, memory } from "./test/harness.ts";
import { ENV, World, gate } from "./test/world.ts";

let auth: OwnerAuth;
beforeAll(async () => {
  auth = await ownerAuth(async () => []);
});

// A factory as deployed, with the export bucket: a new object on the same database.
const wired = (w: World, bucket: MemoryBucket): Factory => w.restart(w.db, bucket);

// The history lost: T1 with its merge call out (running) when the object went, T2 built; exported to the root.
async function lost(bucket = new MemoryBucket()): Promise<[World, MemoryBucket]> {
  const w = await new World().start();
  const t1 = await w.create();
  await w.toMerging(t1);
  const t2 = await w.create();
  await w.approve(t2);
  await w.lease(t2);
  await w.push(t2);
  w.db.exec("UPDATE effects SET state = 'running' WHERE kind = 'MergePr'");
  await exportSnapshot(w.db, bucket, w.clock.now(), 3);
  return [w, bucket];
}

// The redeployed, empty factory on the same bucket.
async function empty(bucket: MemoryBucket): Promise<World> {
  const w = new World();
  wired(w, bucket);
  await w.factory.start();
  return w;
}

const load = async (w: World, prefix = "", fail?: (at: number) => void) =>
  w.factory.importHistory("owner:cli", prefix, (await w.factory.importPlan(prefix)).confirm, fail);
const refusals = async (f: () => Promise<unknown>): Promise<string[]> => f().then(() => [], (err) => (err as { refusals: string[] }).refusals);
const copies = (w: World) => w.db.exec("SELECT name FROM sqlite_master WHERE name GLOB 'import_*'");

// What the import must give: the snapshot restored, its running effects pending, and Halted through `step`.
async function expected(bucket: MemoryBucket, prefix: string, at: number): Promise<string> {
  const db = memory();
  const m = await restoreSnapshot(under(bucket, prefix), db, SCHEMA);
  db.exec("UPDATE effects SET state = 'pending' WHERE state = 'running'");
  apply(db, ENV, { ts: at, actor: "owner:cli", ticket_id: null, dedup: null, kind: "Halted", payload: { reason: "owner", note: restoredNote(prefix, m) } });
  return dumpAll(db);
}

describe("into an empty factory", () => {
  test("every table as exported, a running effect pending, and Halted through step in the same transaction; the halt holds the merge", async () => {
    const [src, bucket] = await lost();
    const w = await empty(bucket);
    const seq = src.db.exec("SELECT MAX(seq) AS n FROM events")[0]!.n as number;
    const plan = await w.factory.importPlan("");
    expect(plan).toMatchObject({ seq, events: seq, tickets: 2, refusals: [], running: false, confirm: `load seq ${seq}, ${seq} events and 2 tickets, from the bucket's root into ${ENV.config.repo.name}` });
    const done = await load(w);
    expect(done).toMatchObject({ seq: seq + 1, restored: seq, exports_to: "" });
    expect(dumpAll(w.db)).toBe(await expected(bucket, "", w.clock.now()));
    expect(w.events().at(-1)).toMatchObject({ seq: seq + 1, kind: "Halted", rejected: null, payload: { reason: "owner", note: done.note } });
    expect(factoryRow(w.db)).toMatchObject({ halted: true, halt_reason: "owner" });
    await w.alarm();
    expect(w.github.count("mergePr")).toBe(0);
    expect(w.effect("MergePr")[0]!.state).toBe("pending");
  });

  test("a restart after each chunk, and after Halted before its commit, leaves the factory empty; its start drops the copies; then it completes", async () => {
    const [, bucket] = await lost();
    const w = await empty(bucket);
    const before = dumpAll(w.db);
    const m = JSON.parse((await bucket.get(MANIFEST_KEY))!) as Manifest;
    expect(m.chunks.length).toBeGreaterThan(5);
    for (const at of [...m.chunks.keys(), -1]) {
      await expect(load(w, "", (i) => { if (i === at) throw new Error(`restart at ${i}`); })).rejects.toThrow();
      w.db.exec("CREATE TABLE import_events (seq)"); // what a real restart leaves: the failure's own cleanup never ran
      wired(w, bucket);
      await w.factory.start();
      expect(copies(w)).toEqual([]);
      expect(dumpAll(w.db)).toBe(before);
      expect((await w.factory.importPlan("")).refusals).toEqual([]);
    }
    await load(w);
    expect(dumpAll(w.db)).toBe(await expected(bucket, "", w.clock.now()));
  });

  test("a snapshot already halted: its Halted is taken and changes nothing, so the halt, its reason and halt_seq stay", async () => {
    const [src] = await lost();
    await src.send("Halted", { reason: "owner", note: "before the loss" });
    const haltSeq = factoryRow(src.db).halt_seq;
    const bucket = new MemoryBucket();
    await exportSnapshot(src.db, bucket, src.clock.now(), 3);
    const w = await empty(bucket);
    const done = await load(w);
    expect(w.events().at(-1)).toMatchObject({ seq: done.restored + 1, kind: "Halted", rejected: null, actions: [], payload: { reason: "owner", note: done.note } });
    expect(factoryRow(w.db)).toMatchObject({ halted: true, halt_reason: "owner", halt_seq: haltSeq });
    expect(dumpAll(w.db)).toBe(await expected(bucket, "", w.clock.now()));
  });

  test("a snapshot halted because main was red: the import's halt makes it the owner's, so it stays halted after main reads green and an alarm", async () => {
    const [src] = await lost();
    const main = "c0ffee".padEnd(40, "0");
    await src.send("MainObserved", { main_sha: main, ci: "fail" }, "github");
    expect(factoryRow(src.db)).toMatchObject({ halted: true, halt_reason: "baseline" });
    const bucket = new MemoryBucket();
    await exportSnapshot(src.db, bucket, src.clock.now(), 3);
    const w = await empty(bucket);
    const done = await load(w);
    expect(w.events().at(-1)).toMatchObject({ seq: done.seq, kind: "Halted", rejected: null, actions: [] });
    expect(factoryRow(w.db)).toMatchObject({ halted: true, halt_reason: "owner", halt_seq: done.seq });
    expect(dumpAll(w.db)).toBe(await expected(bucket, "", w.clock.now()));
    await w.send("MainObserved", { main_sha: main, ci: "pass" }, "github");
    expect(factoryRow(w.db)).toMatchObject({ baseline: "green", baseline_sha: main, main_sha: main });
    await w.alarm();
    expect(factoryRow(w.db)).toMatchObject({ halted: true, halt_reason: "owner", halt_seq: done.seq });
  });

  test("a history logged by older code, with a second halt refused (as it was before #211), imports whole: nothing decides it again", async () => {
    const [src] = await lost();
    await src.send("Halted", { reason: "owner", note: null });
    const seq = (src.db.exec("SELECT MAX(seq) AS n FROM events")[0]!.n as number) + 1;
    src.db.exec("INSERT INTO events (seq, ts, kind, actor, payload, actions, rejected, config_hash) VALUES (?, ?, 'Halted', 'owner:cli', ?, '[]', 'not-enabled', ?)",
      [seq, src.clock.now(), JSON.stringify({ reason: "owner", note: "again" }), "c".repeat(64)]);
    const bucket = new MemoryBucket();
    await exportSnapshot(src.db, bucket, src.clock.now(), 3);
    const w = await empty(bucket);
    const done = await load(w);
    expect(w.db.exec("SELECT rejected, actions FROM events WHERE seq = ?", [seq])).toEqual([{ rejected: "not-enabled", actions: "[]" }]);
    expect(w.events().at(-1)).toMatchObject({ seq: done.restored + 1, kind: "Halted", rejected: null, actions: [] });
    expect(dumpAll(w.db)).toBe(await expected(bucket, "", w.clock.now()));
  });

  test("no event is taken and the alarm does nothing until it ends", async () => {
    const [, bucket] = await lost();
    const w = await empty(bucket);
    const confirm = (await w.factory.importPlan("")).confirm;
    const hold = gate();
    const get = bucket.get.bind(bucket);
    let reached!: () => void;
    const waiting = new Promise<void>((r) => (reached = r));
    let once = true;
    bucket.get = async (k) => {
      if (k.startsWith("chunks/") && once) { once = false; reached(); await hold.promise; }
      return get(k);
    };
    const going = w.factory.importHistory("owner:cli", "", confirm);
    await waiting;
    await expect(w.send("TicketCreated", { title: "x", body: "b" })).rejects.toThrow(/an import is running/);
    const tick = factoryRow(w.db).tick_at;
    w.clock.advance(60_000);
    await w.alarm();
    expect(factoryRow(w.db).tick_at).toBe(tick);
    expect((await w.factory.importPlan("")).running).toBe(true);
    hold.open();
    await going;
    expect(w.events().at(-1)!.kind).toBe("Halted");
  });
});

describe("it refuses, and changes nothing", () => {
  const cases: [string, (w: World, b: MemoryBucket) => Promise<string>, RegExp][] = [
    ["a factory with one event", async (w) => (await w.send("RunnerRegistered", { name: "r1", token_hash: "a".repeat(64) }), ""),
      /this factory is not empty \(1 events, 1 runners\): an import never writes over a history\. If this is the factory redeployed after a loss .*: change the object's name in server\/worker\.ts \(idFromName\("factory"\)\), deploy, and import into that new, empty factory; send it nothing before the import$/],
    ["no manifest under the prefix", async () => "elsewhere/", /no manifest\.json under elsewhere\//],
    ["a prefix that is not one", async () => "../x", /is not a prefix/],
    ["an export that holds no event", async (w, b) => {
      b.objects.clear();
      const bare = memory();
      init(bare, SCHEMA, factoryRow(w.db));
      await exportSnapshot(bare, b, 1);
      return "";
    }, /the export under the bucket's root holds no event: there is nothing to import/],
    ["a manifest that is not one", async (_, b) => (await b.put(MANIFEST_KEY, "{}"), ""), /manifest\.json under the bucket's root cannot be read: manifest\.json has format undefined, not 2$/],
    ["another migration", async (_, b) => {
      const m = JSON.parse((await b.get(MANIFEST_KEY))!) as Manifest;
      await b.put(MANIFEST_KEY, JSON.stringify({ ...m, migration: m.migration + 1 }));
      return "";
    }, /at migration \d+ and this factory at \d+: deploy a commit whose last migration in server\/migrations\.ts is \d+/],
    ["another migration, from a manifest that names its commit", async (_, b) => {
      const m = JSON.parse((await b.get(MANIFEST_KEY))!) as Manifest;
      await b.put(MANIFEST_KEY, JSON.stringify({ ...m, migration: m.migration + 1, commit: "f".repeat(40) }));
      return "";
    }, new RegExp(`at migration \\d+ and this factory at \\d+: deploy ${"f".repeat(40)}, the commit that wrote it, import`)],
  ];
  for (const [name, breakIt, why] of cases) {
    test(name, async () => {
      const [, bucket] = await lost();
      const w = await empty(bucket);
      const prefix = await breakIt(w, bucket);
      const before = dumpAll(w.db);
      const plan = await w.factory.importPlan(prefix);
      expect(plan.refusals.join("; ")).toMatch(why);
      expect((await refusals(() => w.factory.importHistory("owner:cli", prefix, plan.confirm))).join("; ")).toMatch(why);
      expect(dumpAll(w.db)).toBe(before);
    });
  }

  test("the confirmation not typed exactly", async () => {
    const [, bucket] = await lost();
    const w = await empty(bucket);
    const before = dumpAll(w.db);
    for (const typed of [undefined, "", "load seq 1"]) {
      expect(await refusals(() => w.factory.importHistory("owner:cli", "", typed))).toEqual([`type the confirmation exactly: ${(await w.factory.importPlan("")).confirm}`]);
    }
    expect(dumpAll(w.db)).toBe(before);
  });

  test("a chunk that does not match its hash: the factory stays empty, and the import can be run again once it is whole", async () => {
    const [, bucket] = await lost();
    const w = await empty(bucket);
    const before = dumpAll(w.db);
    const m = JSON.parse((await bucket.get(MANIFEST_KEY))!) as Manifest;
    const key = `chunks/${m.chunks.find((c) => c.table === "jobs")!.sha256}.ndjson`; // one the plan does not read
    const good = bucket.objects.get(key)!;
    bucket.objects.set(key, good.replace('"state":"', '"state":"x'));
    expect((await refusals(() => load(w))).join()).toMatch(/does not match its hash; the factory is still empty, run it again$/);
    expect(dumpAll(w.db)).toBe(before); // its copies dropped: a later export or archive never holds them
    bucket.objects.set(key, good);
    await load(w);
    expect(copies(w)).toEqual([]);
  });
});

describe("what GitHub holds that the backup does not know (the ids go on from the backup's)", () => {
  const repo = ENV.config.repo.name;
  const later: [string, Partial<World["found"]>, string][] = [
    ["a later branch", { refs: [{ branch: "factory/T3-1", pr: null }] },
      `branch factory/T3-1 is on GitHub, and T3 is not in the backup: a new T3 would push to it. Delete it: gh api -X DELETE repos/${repo}/git/refs/heads/factory/T3-1`],
    ["a later open pull request", { refs: [{ branch: "factory/T3-1", pr: 57 }] },
      `pull request #57 from factory/T3-1 is open, and T3 is not in the backup: a new T3 would adopt it. Close it: gh api -X PATCH repos/${repo}/pulls/57 -f state=closed`],
    ["an open alert issue no fault of the backup holds", { alerts: [{ number: 12, title: "ALERT: stuck T3" }] },
      `alert issue #12 (ALERT: stuck T3) is open, and no fault in the backup holds it: a new fault with that title would adopt it. Close it: gh api -X PATCH repos/${ENV.config.alerts.repo}/issues/12 -f state=closed`],
  ];
  for (const [name, found, why] of later) {
    test(`${name}: refused with the command that clears it, and allowed once cleared; a new ticket then takes the name`, async () => {
      const [, bucket] = await lost(); // T1 and T2
      const w = await empty(bucket);
      const own = [{ branch: "factory/T2-1", pr: null }, { branch: "factory/T2-1", pr: 52 }]; // the backup's own ticket: no collision
      w.found.refs = [...own, ...(found.refs ?? [])];
      w.found.alerts = [...(found.alerts ?? [])];
      const before = dumpAll(w.db);
      expect((await w.factory.importPlan("")).refusals).toEqual([why]);
      expect(await refusals(() => load(w))).toEqual([why]);
      expect(dumpAll(w.db)).toBe(before);
      w.found.refs = own;
      w.found.alerts = [];
      await load(w);
      await w.send("Resumed", {});
      const t = await w.create();
      await w.approve(t);
      expect([t, w.ticket(t).branch]).toEqual([3, "factory/T3-1"]); // the very name GitHub held: why the import refused
    });
  }

  test("an open alert issue a fault of the backup holds is no collision", async () => {
    const w0 = await new World().start();
    await w0.send("FaultRaised", { class: "export-failed", subject: "factory", detail: { error: "Error" } }, "timer");
    await w0.alarm(); // its alert issue opened
    const issue = w0.db.exec("SELECT issue_number AS n FROM faults")[0]!.n as number;
    expect(issue).toBeGreaterThan(0);
    const bucket = new MemoryBucket();
    await exportSnapshot(w0.db, bucket, w0.clock.now(), 3);
    const w = await empty(bucket);
    w.found.alerts = [{ number: issue, title: "ALERT: export-failed factory" }];
    expect((await w.factory.importPlan("")).refusals).toEqual([]);
    w.found.alerts.push({ number: issue + 1, title: "ALERT: stuck T1" });
    expect((await w.factory.importPlan("")).refusals).toEqual([expect.stringMatching(new RegExp(`^alert issue #${issue + 1} `))]);
  });

  test("a history begun by a fresh start: the ids go on from its HistoryStarted, and the factory takes this deploy's config hash", async () => {
    const src = new World();
    wired(src, new MemoryBucket());
    await src.start();
    await src.create(); // T1, left unapproved: the factory is idle
    await src.send("Halted", { reason: "owner", note: null });
    await src.alarm();
    await src.factory.freshStart("owner:cli", (await src.factory.freshPlan()).confirm);
    expect(src.events().map((e) => e.kind)).toEqual(["HistoryStarted"]);
    src.db.exec("UPDATE factory SET config_hash = ? WHERE id = 1", ["a".repeat(64)]);
    const bucket = new MemoryBucket();
    await exportSnapshot(src.db, bucket, src.clock.now(), 3);
    const w = await empty(bucket);
    w.found.refs = [{ branch: "factory/T1-1", pr: null }]; // below the floor: a discarded ticket's
    expect((await w.factory.importPlan("")).refusals).toEqual([]);
    w.found.refs = [{ branch: "factory/T2-1", pr: null }];
    expect((await w.factory.importPlan("")).refusals).toEqual([expect.stringMatching(/^branch factory\/T2-1 is on GitHub/)]);
    w.found.refs = [];
    await load(w);
    expect(factoryRow(w.db).config_hash).toBe("c".repeat(64));
  });

  test("only names the factory gives count, so no other branch text reaches a command", async () => {
    const [, bucket] = await lost();
    const w = await empty(bucket);
    w.found.refs = [{ branch: "factory/T3-1;touch$(id)", pr: null }, { branch: "factory/T3-1x", pr: 9 }, { branch: "factory/T3-1/$(id)", pr: 8 }];
    expect((await w.factory.importPlan("")).refusals).toEqual([]);
    // A branch under a given name would make that name's first push fail: refused, its name not repeated.
    w.found.refs.push({ branch: "factory/T3-1/$(id)", pr: null });
    expect((await w.factory.importPlan("")).refusals).toEqual([
      "a branch under factory/T3-1/ is on GitHub, and T3 is not in the backup: a new T3's first push to factory/T3-1 would fail. Delete it on GitHub (its name is not repeated here)",
    ]);
  });

  test("checked again just before the rows go in", async () => {
    const [, bucket] = await lost();
    const w = await empty(bucket);
    const before = dumpAll(w.db);
    const confirm = (await w.factory.importPlan("")).confirm;
    const get = bucket.get.bind(bucket);
    const jobs = (JSON.parse((await bucket.get(MANIFEST_KEY))!) as Manifest).chunks.find((c) => c.table === "jobs")!.sha256;
    bucket.get = async (k) => {
      if (k.includes(jobs)) w.found.refs = [{ branch: "factory/T9-1", pr: null }]; // pushed while the chunks load
      return get(k);
    };
    expect((await refusals(() => w.factory.importHistory("owner:cli", "", confirm))).join()).toMatch(/^branch factory\/T9-1 is on GitHub/);
    expect(dumpAll(w.db)).toBe(before);
  });

  test("GitHub not readable: refused", async () => {
    const [, bucket] = await lost();
    const w = await empty(bucket);
    Object.defineProperty(w.found, "refs", { get: () => { throw new Error("GitHub answered 503"); } });
    expect((await w.factory.importPlan("")).refusals.join()).toMatch(/^GitHub could not be read \(.*\): run it again$/);
  });

  test("no export bucket bound, or GitHub not readable here: refused", async () => {
    const w = await new World().start(0);
    const ctx = { recovery: null, db: w.db, env: ENV, schema: SCHEMA, config_hash: "c".repeat(64), bucket: null };
    expect((await importPlan(ctx, "")).refusals).toContain("no export bucket is bound");
    const src = await new World().start();
    await src.create();
    const bucket = new MemoryBucket();
    await exportSnapshot(src.db, bucket, src.clock.now(), 3);
    expect((await importPlan({ ...ctx, bucket }, "")).refusals).toEqual([
      "GitHub cannot be read here, so branches and alert issues made after the backup cannot be ruled out",
    ]);
  });
});

describe("the export afterwards", () => {
  test("from the latest backup: it goes on under the same prefix, and restores to the factory", async () => {
    const [, bucket] = await lost();
    const w = await empty(bucket);
    const { seq } = await load(w);
    await w.alarm();
    expect(w.factory.exportStatus()).toMatchObject({ last_error: null });
    const back = memory();
    const m = await restoreSnapshot(bucket, back, SCHEMA);
    expect(m.seq).toBeGreaterThanOrEqual(seq);
    // The export reads the place first, and the alarm's effects ran beside it, so the rows moved on: an event of the
    // same alarm may be in it, and its events are the factory's to its own seq.
    expect(back.exec("SELECT * FROM events ORDER BY seq")).toEqual(w.db.exec("SELECT * FROM events WHERE seq <= ? ORDER BY seq", [m.seq]));
  });

  test("from an older backup: it refuses, and the newer backup is neither written over nor deleted", async () => {
    const [src, bucket] = await lost();
    for (const [k, v] of [...bucket.objects]) bucket.objects.set(`old/${k}`, v); // the older backup, copied aside
    await src.send("Halted", { reason: "owner", note: null });
    await exportSnapshot(src.db, bucket, src.clock.now(), 3);
    await src.send("Resumed", {});
    await exportSnapshot(src.db, bucket, src.clock.now(), 3); // two exports on: the older one's chunks are gone from the root
    const newer = JSON.stringify([...bucket.objects].filter(([k]) => !k.startsWith("old/")));
    const w = await empty(bucket);
    expect((await load(w, "old/")).exports_to).toBe("");
    for (let i = 0; i < 3; i++) {
      await w.alarm();
      w.clock.advance(3_600_000);
    }
    expect(w.factory.exportStatus()!.last_error).toBe("ForeignHistory");
    expect(JSON.stringify([...bucket.objects].filter(([k]) => !k.startsWith("old/")))).toBe(newer);
    const back = memory();
    await restoreSnapshot(bucket, back, SCHEMA);
    expect(dumpAll(back)).toBe(dumpAll(src.db));
  });

  // The database put back (server/do.ts goBack): the backups since go under the place place.json names, the older ones stay.
  test("after a way back: an import from the root, a history or an older place is refused; from the new place it goes on there, and from the old one once place.json is gone", async () => {
    const [src, bucket] = await lost();
    const at = "after-rollback/2026-12-20T10-00-00Z/";
    await moveOn(bucket, at);
    await src.send("Halted", { reason: "owner", note: null });
    await exportSnapshot(src.db, under(bucket, at), src.clock.now(), 3); // the first backup since
    const w = await empty(bucket);
    const why = (prefix: string, right: string) =>
      `${PLACE_KEY} names ${at}: the backups since the database was last put back are there, and ${prefix} holds older ones, ` +
      `which would load the state from before it. Import from ${right}. To load the older backup all the same, delete ${PLACE_KEY} first: ` +
      "the backups then go on where they went before the database was put back";
    const h = "history/2026-12-01T00-00-00Z/";
    for (const [prefix, right] of [
      ["", at], [h, `${at}${h}`], ["after-rollback/2026-12-01T00-00-00Z/", at], [`after-rollback/2026-12-01T00-00-00Z/${h}`, `${at}${h}`],
      ["before-rollback/2026-12-01T00-00-00Z/", at], ["after-rollback/", at],
    ] as const) {
      expect((await w.factory.importPlan(prefix)).refusals).toContain(why(prefix === "" ? "the bucket's root" : prefix, right));
      expect(await refusals(() => load(w, prefix))).toContain(why(prefix === "" ? "the bucket's root" : prefix, right));
    }
    bucket.objects.set(PLACE_KEY, "{");
    expect((await w.factory.importPlan(at)).refusals).toEqual([
      `the place of the backups cannot be read: ${PLACE_KEY} is not JSON. ${EXPORT_REFUSALS.BadPlace}`,
    ]);
    await moveOn(bucket, at);
    expect(copies(w)).toEqual([]);
    expect(factoryRow(w.db).halted).toBe(false);

    const done = await load(w, at);
    expect(done.exports_to).toBe(at);
    w.clock.advance(1000);
    await w.alarm();
    expect(w.factory.exportStatus()).toMatchObject({ last_error: null });
    expect(await readManifest(under(bucket, at))).toMatchObject({ exported_at: w.clock.now() });

    const older = (await readManifest(bucket))!;
    bucket.objects.delete(PLACE_KEY);
    const v = await empty(bucket);
    expect((await load(v, "")).exports_to).toBe("");
    v.clock.advance(1000);
    await v.alarm();
    expect(v.factory.exportStatus()).toMatchObject({ last_error: null });
    expect(await readManifest(bucket)).toMatchObject({ exported_at: v.clock.now() });
    expect((await readManifest(bucket))!.seq).toBeGreaterThan(older.seq);
  });

  test("an empty factory writes no export, and a database with events never extends a manifest that holds none", async () => {
    const bucket = new MemoryBucket();
    const w = await empty(bucket);
    await w.alarm();
    expect(bucket.objects.size).toBe(0);
    expect(w.alarms.at(-1)).toBe(w.clock.now() + ALARM_MS); // and its alarm does not come again at once
    const bare = memory();
    init(bare, SCHEMA, factoryRow(w.db));
    await exportSnapshot(bare, bucket, 1);
    const kept = JSON.stringify([...bucket.objects]);
    const [src] = await lost(new MemoryBucket());
    await expect(exportSnapshot(src.db, bucket, 2)).rejects.toThrow(/the backup holds no event, so nothing shows that this database extends it/);
    expect(JSON.stringify([...bucket.objects])).toBe(kept);
  });
});

test("through the owner's door: the plan, a refusal as 409, and the import", async () => {
  const [, bucket] = await lost();
  const w = await empty(bucket);
  const http = async (method: string, path: string, body?: unknown) => {
    const res = await owner(w.factory, auth, new Request(`http://factory${path}`, {
      method, headers: { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": "import", "content-type": "application/json" }, body: body === undefined ? null : JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() as any };
  };
  const plan = await http("GET", "/factory/import?prefix=");
  expect(plan).toMatchObject({ status: 200, body: { refusals: [], running: false } });
  expect(await http("POST", "/factory/import", { prefix: "", confirm: "no" })).toMatchObject({ status: 409, body: { refused: [expect.stringMatching(/^type the confirmation exactly/)] } });
  expect(await http("POST", "/factory/import", { prefix: "", confirm: plan.body.confirm })).toMatchObject({ status: 200, body: { seq: plan.body.seq + 1 } });
  expect((await http("GET", "/factory/import?prefix=")).body.refusals[0]).toMatch(/this factory is not empty/);
  // The owner halting it again: taken, and the answer says it stays halted until he resumes it.
  const res = await owner(w.factory, auth, new Request("http://factory/factory/halt", {
    method: "POST", headers: { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": "again" }, body: "{}",
  }));
  expect([res.status, await res.json()]).toEqual([200, { seq: plan.body.seq + 2, already: "the factory was already halted: it stays halted until you resume it" }]);
});
