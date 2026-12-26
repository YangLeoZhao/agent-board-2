// The restore drill (issue #192): the owner's command, run as the owner runs it, on an export
// the factory wrote to a bucket (here a directory holding a copy of it). And what it must not
// reach: core/step.ts, so that it runs no rules.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, expect, test } from "vitest";
import { MANIFEST_KEY, dumpAll, exportSnapshot, type Manifest } from "../server/export.ts";
import { verifySchema } from "../server/migrations.ts";
import { nodeSql } from "../server/sql.ts";
import { MemoryBucket } from "../server/test/bucket.ts";
import { SCHEMA } from "../server/test/harness.ts";
import { World } from "../server/test/world.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "restore-drill-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const restore = (from: string, file: string, cwd = dir): { status: number; out: string; err: string } => {
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/restore.ts"), from, file], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return { status: r.status!, out: r.stdout + r.stderr, err: r.stderr };
};

const copyOut = (b: MemoryBucket, to: string): string => {
  for (const [k, v] of b.objects) {
    mkdirSync(dirname(join(to, k)), { recursive: true });
    writeFileSync(join(to, k), v);
  }
  return to;
};

test("the drill: an export restores into a new SQLite file with every table, checked, and says what it holds", async () => {
  const w = await new World().start();
  const t = await w.create();
  await w.approve(t);
  await w.lease(t);
  await w.push(t);
  await w.alarm();
  const bucket = new MemoryBucket();
  await exportSnapshot(w.db, bucket, w.clock.now(), 3);
  const m = JSON.parse(bucket.objects.get(MANIFEST_KEY)!) as Manifest;
  const from = copyOut(bucket, join(dir, "export"));
  const file = join(dir, "restored.sqlite");

  const r = restore(from, file);
  expect(r.status, r.out).toBe(0);
  const keys = [MANIFEST_KEY, ...m.chunks.map((c) => `chunks/${c.sha256}.ndjson`)];
  expect(r.err.split("\n").filter((l) => l.startsWith("restore: "))).toEqual(keys.map((k, i) => `restore: reading object ${i + 1}: ${k}`));
  expect(r.out).toContain(`restored seq ${m.seq} at migration ${m.migration}`);
  expect(r.out).toMatch(/factory: running\ntickets: 1 /);
  expect(r.out).toContain("must first log Halted");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const db = nodeSql(new DatabaseSync(file));
  expect(dumpAll(db)).toBe(dumpAll(w.db));
  verifySchema(db, SCHEMA);

  // A name SQLite would read as a URI is a file name like any other.
  expect(restore(from, "file:named.sqlite").status).toBe(0);
  expect(dumpAll(nodeSql(new DatabaseSync(join(dir, "file:named.sqlite"))))).toBe(dumpAll(w.db));
  expect(existsSync(join(dir, "named.sqlite"))).toBe(false);

  // The same export through the import (server/import.ts), into an empty factory: the file's rows, then Halted.
  const into = new World();
  await into.restart(into.db, bucket).start();
  const done = await into.factory.importHistory("owner:cli", "", (await into.factory.importPlan("")).confirm);
  expect(done).toMatchObject({ seq: m.seq + 1, restored: m.seq });
  const rows = (d: typeof db) => new Map(JSON.parse(dumpAll(d)).slice(0, -1) as [string, unknown[]][]);
  const [got, want] = [rows(into.db), rows(db)];
  expect(got.get("events")!.slice(0, -1)).toEqual(want.get("events"));
  for (const t of want.keys()) if (t !== "events" && t !== "factory") expect(got.get(t)).toEqual(want.get(t));

  // Nothing is overwritten; a bad export writes no file.
  expect(restore(from, file)).toMatchObject({ status: 1, out: expect.stringContaining("exists: name a new file") });
  const chunk = join(from, `chunks/${m.chunks.find((c) => c.table === "tickets")!.sha256}.ndjson`);
  writeFileSync(chunk, readFileSync(chunk, "utf8").replace("open", "shut"));
  const bad = join(dir, "bad.sqlite");
  expect(restore(from, bad)).toMatchObject({ status: 1, out: expect.stringContaining("restore refused, nothing written: chunk") });
  expect(existsSync(bad)).toBe(false);
});

// The command, its source a bucket read through `npx` that the test supplies, stopped as Ctrl-C
// stops it once `npx` was started `at` times: the `at`-th read hangs, as wrangler does on a slow
// read, and the reads before it return the objects of `from`. Whether the file is there once it ended.
const stoppedAt = async (at: number, from: string, name: string): Promise<boolean> => {
  const bin = mkdtempSync(join(dir, "bin-"));
  const mark = join(bin, "started");
  const count = join(bin, "count");
  writeFileSync(join(bin, "npx"), `#!/bin/sh
n=$(( $(cat '${count}' 2>/dev/null || echo 0) + 1 )); echo $n > '${count}'
if [ $n -ge ${at} ]; then touch '${mark}'; exec sleep 60; fi
exec cat '${from}/'"\${6#bucket/prefix/}"
`);
  chmodSync(join(bin, "npx"), 0o755);
  const file = join(dir, name);
  const child = spawn(process.execPath, [join(ROOT, "scripts/restore.ts"), "r2:bucket/prefix/", file], {
    cwd: dir, detached: true, stdio: "ignore", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  const ended = new Promise<void>((done) => child.once("exit", () => done()));
  try {
    for (let i = 0; !existsSync(mark); i++) {
      if (i > 200) throw new Error(`the restore never started read ${at}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    process.kill(-child.pid!, "SIGINT");
    await ended;
    return existsSync(file);
  } finally {
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* the group has ended */ }
  }
};

const anExport = async (to: string): Promise<{ from: string; m: Manifest }> => {
  const w = await new World().start();
  await w.create();
  const bucket = new MemoryBucket();
  await exportSnapshot(w.db, bucket, w.clock.now(), 3);
  return { from: copyOut(bucket, join(dir, to)), m: JSON.parse(bucket.objects.get(MANIFEST_KEY)!) as Manifest };
};

test("a restore stopped while it reads a bucket leaves no file", async () => {
  expect(await stoppedAt(1, join(dir, "none"), "stopped.sqlite")).toBe(false);
}, 20_000);

test("a restore stopped at its third read, after the manifest and a chunk were read, leaves no file", async () => {
  const { from, m } = await anExport("export-stopped");
  expect(m.chunks.length).toBeGreaterThanOrEqual(2);
  expect(await stoppedAt(3, from, "stopped-third.sqlite")).toBe(false);
}, 20_000);

test("an export whose load fails, after every object was read and checked, leaves neither the file nor its journal", async () => {
  // The manifest leaves out the count of a table that has no rows: every chunk reads and checks, the load refuses.
  const { from, m } = await anExport("export-uncounted");
  const empty = Object.keys(m.rows).find((t) => m.rows[t] === 0)!;
  expect(empty).toBeDefined();
  const { [empty]: _, ...rows } = m.rows;
  writeFileSync(join(from, MANIFEST_KEY), JSON.stringify({ ...m, rows }));
  const file = join(dir, "uncounted.sqlite");
  const r = restore(from, file);
  expect(r).toMatchObject({ status: 1, out: expect.stringContaining(`restore refused, nothing written: the manifest does not count ${empty}`) });
  expect(r.err).toContain(`restore: reading object ${m.chunks.length + 1}: `);
  expect(existsSync(file)).toBe(false);
  expect(existsSync(`${file}-journal`)).toBe(false);
});

test("the restore's module graph does not reach core/step.ts: it runs no rules", () => {
  const seen = new Set<string>();
  const walk = (path: string): void => {
    if (seen.has(path)) return;
    seen.add(path);
    const js = stripTypeScriptTypes(readFileSync(join(ROOT, path), "utf8"));
    for (const [, spec] of js.matchAll(/(?:from|import\(?)\s*"(\.{1,2}\/[^"]+)"/g)) walk(relative(ROOT, join(ROOT, dirname(path), spec!)));
  };
  walk("scripts/restore.ts");
  expect(seen).toContain("server/export.ts");
  expect([...seen].filter((p) => p.startsWith("core/") || p === "server/store.ts").sort()).toEqual([]);
});
