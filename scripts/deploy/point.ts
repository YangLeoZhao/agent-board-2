// A recovery point (T315): the moment a rollout stands at before it deploys the Worker. The factory is halted, no
// job runs and the older Worker still answers: its database, its bookmark of the platform's history and the server's
// proof of both (`point` of GET /factory/recovery) are saved to a file of the owner's alone, with the commit that ran
// and the one that comes next. No key goes in it: the proof is the server's HMAC, which only the server can check.
//
//   node scripts/deploy/point.ts save <commit>   <commit>: the one the rollout deploys next
//
//   FACTORY_URL, FACTORY_TOKEN_FILE  the Worker and the owner's token, as for scripts/factory
//   FACTORY_RECOVERY_DIR             where the points go (~/.factory/recovery)
// Exit 0 when a point was saved, or when the Worker is older than recovery points (it answers 404 in its own words,
// server/owner.ts: {"error":"no such read"}): there is none.
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Seq, Ts } from "../../core/types.ts";
import type { RecoveryPoint, RecoveryStatus } from "../../server/recovery.ts";

// server/recovery.ts RECOVERY: its types alone are imported, so the rollout does not load the server's code to read it.
const RECOVERY = "/factory/recovery";

export interface Point {
  readonly commit: string | null; // the commit that ran, or null: the Worker did not say (deployed without BUILD_COMMIT)
  readonly migration: number; // the database's
  readonly seq: Seq; // the last event
  readonly ts: Ts | null; // its time
  readonly bookmark: string; // the platform's, of that moment
  readonly point: RecoveryPoint; // the server's proof for the two, as it gave it
  readonly to: string; // the commit that comes next
}

export const COMMIT = /^[0-9a-f]{40}$/;

// What `recovery` says of a Worker that answers 404 in its own words (server/owner.ts): one older than recovery points.
export const NO_RECOVERY = `the Worker that runs answers 404 to GET ${RECOVERY}: it is older than recovery points`;

const USAGE = "usage: node scripts/deploy/point.ts save <commit>";

export const pointsDir = (): string => process.env.FACTORY_RECOVERY_DIR || join(homedir(), ".factory", "recovery");

// As server/fresh.ts `stamp`: a time that sorts, and names a file.
const stamp = (ts: Ts): string => `${new Date(ts).toISOString().slice(0, 19).replaceAll(":", "-")}Z`;

// What `call` throws before any request: nothing was sent.
class Unsent extends Error {}

// As scripts/factory: fetch puts a header it refuses into its error, so a token that is not one is stopped here, unprinted.
const BEARER = /^[\x21-\x7e]+$/;

// One request to the Worker, as the owner. Throws when it does not answer within 15 s. A redirect is not followed: it
// is its own answer (a 3xx), which no caller takes for a 200.
export async function call(method: string, path: string, body?: unknown): Promise<{ readonly status: number; readonly body: unknown }> {
  const url = (process.env.FACTORY_URL ?? "").replace(/\/$/, "");
  const file = process.env.FACTORY_TOKEN_FILE;
  if (url === "" || file === undefined || file === "") throw new Unsent("set FACTORY_URL and FACTORY_TOKEN_FILE");
  let token: string;
  try {
    token = readFileSync(file, "utf8").trim();
  } catch (err) {
    // Not a Worker that answers nothing: no request went out.
    throw new Unsent(`FACTORY_TOKEN_FILE: ${(err as Error).message}`);
  }
  if (!BEARER.test(token)) throw new Unsent("FACTORY_TOKEN_FILE: not a bearer token (printable ASCII, no spaces)");
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    // "manual", not "error": with "error", Node 22 no longer ends an answer that stalls half way once the garbage
    // collector has run, and the time limit does nothing (the rollout would wait for ever, the factory halted).
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

const isSeq = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const isPoint = (x: unknown): x is RecoveryPoint => {
  const p = x as RecoveryPoint | null;
  return typeof p === "object" && p !== null && isSeq(p.seq) && typeof p.bookmark === "string" && (p.proof === null || typeof p.proof === "string");
};

// GET /factory/recovery (with `seq`, of what came after it): the status, or a text that says why there is none.
export async function recovery(seq?: Seq): Promise<RecoveryStatus | string> {
  const path = seq === undefined ? RECOVERY : `${RECOVERY}?seq=${seq}`;
  let r: { status: number; body: unknown };
  try {
    r = await call("GET", path);
  } catch (err) {
    if (err instanceof Unsent) return `GET ${RECOVERY} not sent: ${err.message}`;
    const { name, message, cause } = err as Error & { cause?: { code?: string; message?: string } };
    if (name === "TimeoutError" || cause?.code === "ECONNRESET" || cause?.code === "UND_ERR_SOCKET") {
      return `GET ${RECOVERY} did not answer (${message})`;
    }
    return `GET ${RECOVERY} did not reach a server (${cause?.code ?? cause?.message ?? message})`;
  }
  const error = (r.body as { error?: unknown } | null)?.error;
  // Any other 404 is not the Worker's: a route, a proxy, a page of the platform's.
  if (r.status === 404 && error === "no such read" && Object.keys(r.body as object).length === 1) return NO_RECOVERY;
  if (r.status !== 200) {
    return `GET ${RECOVERY} answered HTTP ${r.status}${typeof error === "string" ? `: ${error}` : ""}`;
  }
  const s = r.body as RecoveryStatus | null;
  const shaped = typeof s === "object" && s !== null && (s.commit === null || typeof s.commit === "string") && isSeq(s.migration)
    && isSeq(s.code_migration) && typeof s.too_new === "boolean" && typeof s.halted === "boolean" && typeof s.now === "number"
    && isSeq(s.last_seq) && typeof s.after === "object" && s.after !== null && isSeq(s.after.seq)
    && (s.after.ts === null || typeof s.after.ts === "number") && Array.isArray(s.refusals) && s.refusals.every((x) => typeof x === "string")
    && (s.point === null || isPoint(s.point));
  return shaped ? s : `GET ${RECOVERY} answered without the fields of its status`;
}

// Whether a text of `recovery` is silence: no answer, or a 5xx. Any other answer (a 401, a 404, a redirect, a 200
// without its fields) is a Worker's or a proxy's word. A request not sent or that did not reach a server is not silence.
const SILENT = new RegExp(`^GET ${RECOVERY} (?:did not answer|answered HTTP 5\\d\\d\\b)`);
export const silent = (why: string): boolean => SILENT.test(why);

// The point of this status to go on to `to`, or why there is none: it needs the status's `point`, of its `last_seq`,
// with its proof, the factory halted on a database the code knows, and nothing against going back. What it would save
// must be one `readPoint` reads back (`faultOf`): no file is saved that cannot be read.
export function pointOf(s: RecoveryStatus, to: string): Point | string {
  if (!COMMIT.test(to)) return `the commit that comes next is not a commit: ${JSON.stringify(to)}`;
  if (s.commit !== null && !COMMIT.test(s.commit)) return `the Worker says it runs ${JSON.stringify(s.commit)}, not a commit`;
  if (s.too_new) return `the database is at migration ${s.migration}, newer than the code's ${s.code_migration}: no point of it can be gone back to`;
  if (!s.halted) return "the factory is not halted";
  if (s.refusals.length > 0) return `against going back: ${s.refusals.join("; ")}`;
  if (s.point === null) return "the server gave no point (its history cannot be reached, or it keeps no secret)";
  if (s.point.seq !== s.last_seq) return `the point is of seq ${s.point.seq}, not of the log's end (${s.last_seq})`;
  if (s.point.proof === null) return "the server gave a point without its proof";
  if (s.after.seq !== s.last_seq) return `the status is of what came after seq ${s.after.seq}, not of the log's end (${s.last_seq})`;
  const p: Point = { commit: s.commit, migration: s.migration, seq: s.last_seq, ts: s.after.ts, bookmark: s.point.bookmark, point: s.point, to };
  const why = faultOf(p);
  return why === null ? p : `what the server gave is no point: ${why}`;
}

// Why this is no point, or null: it is one. The one rule of `pointOf`, before a file is saved, and of `readPoint`.
export function faultOf(x: unknown): string | null {
  const p = x as Point | null;
  return typeof p !== "object" || p === null ? "not an object"
    : p.commit !== null && (typeof p.commit !== "string" || !COMMIT.test(p.commit)) ? "no commit that ran"
    : typeof p.to !== "string" || !COMMIT.test(p.to) ? "no commit that comes next"
    : !isSeq(p.migration) ? "no migration"
    : !isSeq(p.seq) ? "no last event"
    : p.ts !== null && typeof p.ts !== "number" ? "no time of the last event"
    : typeof p.bookmark !== "string" || p.bookmark === "" ? "no bookmark"
    : !isPoint(p.point) || typeof p.point.proof !== "string" || !/^[0-9a-f]{64}$/.test(p.point.proof) ? "no proof"
    : p.point.seq !== p.seq || p.point.bookmark !== p.bookmark ? "its proof is of another seq or bookmark"
    : null;
}

// A new file, for its owner alone, in a directory of the owner's alone. Throws if the file is there. A write cut short
// (a full disk) removes the half it wrote: there is no file.
export function writePoint(file: string, point: Point): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(file, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(point, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    rmSync(file, { force: true });
    throw err;
  }
}

// The point a file holds, or why it holds none.
export function readPoint(file: string): Point | string {
  let p: Point;
  try {
    p = JSON.parse(readFileSync(file, "utf8")) as Point;
  } catch (err) {
    return `${file}: not a point (${(err as Error).message})`;
  }
  const why = faultOf(p);
  return why === null ? p : `${file}: not a point: ${why}`;
}

// Each file of the points' directory, oldest first (by its name, which begins with its time), with its point or why none.
export function points(): { readonly file: string; readonly point: Point | string }[] {
  const dir = pointsDir();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((n) => n.endsWith(".json")).sort().map((n) => ({ file: join(dir, n), point: readPoint(join(dir, n)) }));
}

export async function main(argv: readonly string[]): Promise<number> {
  if (argv.length !== 2 || argv[0] !== "save") return (console.error(USAGE), 2);
  const to = argv[1]!;
  const s = await recovery();
  if (s === NO_RECOVERY) return (console.log(`no recovery point: ${NO_RECOVERY}`), 0);
  if (typeof s === "string") return (console.error(`recovery point not saved: ${s}`), 1);
  const p = pointOf(s, to);
  if (typeof p === "string") return (console.error(`recovery point not saved: ${p}`), 1);
  const commit = p.commit === null ? "unknown" : p.commit.slice(0, 7);
  const file = join(pointsDir(), `${stamp(s.now)}-${commit}.json`);
  try {
    writePoint(file, p);
  } catch (err) {
    return (console.error(`recovery point not saved: ${file}: ${(err as Error).message}`), 1);
  }
  console.log(`recovery point saved: ${file} (commit ${commit}, migration ${p.migration}, seq ${p.seq})`);
  return 0;
}

// Run, not imported: started through a link, argv[1] is the link, and the module's path is the file it names.
const started = (): boolean => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
};
if (started()) process.exitCode = await main(process.argv.slice(2));
