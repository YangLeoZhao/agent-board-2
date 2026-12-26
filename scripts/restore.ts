// The owner's restore (issue #192): an export, read from the bucket or from a local copy of it,
// restored into a new SQLite file as data, checked, and what it holds printed. It runs no rules
// (no `step`, no config, no prompts) and reads no secret: the bucket is read through wrangler,
// signed in as the owner (`npx wrangler@4.116.0 login`).
//
//   node scripts/restore.ts <export> <new-file.sqlite>
//
// <export> is a directory holding a copy of an export (manifest.json and chunks/), or
// r2:<bucket>/<prefix>, e.g. r2:agent-board-2-exports/history/2026-12-15T21-47-23Z/
// Exit 0 only if the file holds the whole snapshot the manifest names.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { loadSnapshot, readSnapshot, type Manifest, type Snapshot } from "../server/export.ts";
import { nodeSql, type Sql } from "../server/sql.ts";

const SCHEMA = readFileSync(new URL("../server/schema.sql", import.meta.url), "utf8");
const USAGE = `usage: node scripts/restore.ts <export-directory | r2:<bucket>/<prefix>> <new-file.sqlite>`;

export function source(from: string): { get(key: string): Promise<string | null> } {
  const r2 = /^r2:([^/]+)\/(.*)$/.exec(from);
  if (r2 === null) return { get: async (key) => (existsSync(join(from, key)) ? readFileSync(join(from, key), "utf8") : null) };
  const [, bucket, prefix] = r2;
  return {
    async get(key) {
      try {
        return execFileSync("npx", ["--yes", "wrangler@4.116.0", "r2", "object", "get", `${bucket}/${prefix}${key}`, "--remote", "--pipe"], {
          encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        if (/does not exist|not found/i.test(String((err as { stderr?: unknown }).stderr))) return null;
        throw new Error(`wrangler could not read ${bucket}/${prefix}${key}: is it signed in (npx wrangler@4.116.0 login)?`);
      }
    },
  };
}

const iso = (ts: unknown): string => (typeof ts === "number" ? new Date(ts).toISOString() : "never");

// What the restored database holds, and what a factory started on it would act on.
export function summary(db: Sql, m: Manifest): string[] {
  const count = (q: string): string => db.exec(q).map((r) => `${r.n} ${r.k}`).join(", ") || "none";
  const f = db.exec("SELECT halted, halt_reason, tick_at FROM factory WHERE id = 1")[0]!;
  const last = db.exec("SELECT seq, kind, ts FROM events ORDER BY seq DESC LIMIT 1")[0];
  return [
    `restored seq ${m.seq} at migration ${m.migration}, exported ${iso(m.exported_at)}: ${m.chunks.length} chunks, each checked against its hash`,
    `last event: ${last === undefined ? "none" : `${last.seq} ${last.kind} at ${iso(last.ts)}`}; last tick ${iso(f.tick_at)}`,
    `factory: ${f.halted === 1 ? `halted (${f.halt_reason})` : "running"}`,
    `tickets: ${count("SELECT phase AS k, COUNT(*) AS n FROM tickets GROUP BY phase ORDER BY phase")}`,
    `jobs queued or leased: ${count("SELECT state AS k, COUNT(*) AS n FROM jobs WHERE state IN ('queued', 'leased') GROUP BY state")}`,
    `effects pending or running: ${count("SELECT kind AS k, COUNT(*) AS n FROM effects WHERE state IN ('pending', 'running') GROUP BY kind")}`,
    `faults open: ${count("SELECT class AS k, COUNT(*) AS n FROM faults WHERE resolved_seq IS NULL GROUP BY class")}`,
  ];
}

const NEXT = `This file is the factory as it stood at that seq, up to an hour before it was lost; nothing runs on it.
A factory started on it must first log Halted (reason owner, a note naming the restore), so that no merge
call, branch update or CI rerun starts on an old belief; the owner resumes once the open pull requests
were read again. To put this export into a factory whose storage was lost, redeploy it and run
scripts/factory import <prefix>: it loads into the empty factory and logs that Halted in the same step.`;

export async function main(argv: readonly string[]): Promise<number> {
  if (argv.length !== 2) return (console.error(USAGE), 2);
  const [from, given] = argv as [string, string];
  const file = resolve(given); // a path, never a name SQLite reads as a URI ("file:…") or as ":memory:"
  if (existsSync(file)) return (console.error(`${file} exists: name a new file; nothing is overwritten`), 1);
  // Read in full before the file is made: from a bucket this takes most of the time, and a command stopped during it leaves nothing.
  const src = source(from);
  let n = 0;
  let s: Snapshot;
  try {
    s = await readSnapshot({ get: async (key) => (console.error(`restore: reading object ${++n}: ${key}`), src.get(key)) });
  } catch (err) {
    console.error(`restore refused, nothing written: ${(err as Error).message}`);
    return 1;
  }
  writeFileSync(file, "", { flag: "wx", mode: 0o600 }); // the factory's whole history: readable by the owner only
  const raw = new DatabaseSync(file);
  try {
    const db = nodeSql(raw);
    loadSnapshot(db, SCHEMA, s);
    for (const line of summary(db, s.manifest)) console.log(line);
    console.log(NEXT);
    return 0;
  } catch (err) {
    raw.close();
    rmSync(file, { force: true });
    console.error(`restore refused, nothing written: ${(err as Error).message}`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
