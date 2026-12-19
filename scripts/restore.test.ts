// The restore drill (issue #192): the owner's command, run as the owner runs it, on an export
// the factory wrote to a bucket (here a directory holding a copy of it). And what it must not
// reach: core/step.ts, so that it runs no rules.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

const restore = (from: string, file: string, cwd = dir): { status: number; out: string } => {
  try {
    return { status: 0, out: execFileSync(process.execPath, [join(ROOT, "scripts/restore.ts"), from, file], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (err) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { status: e.status, out: e.stdout + e.stderr };
  }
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
