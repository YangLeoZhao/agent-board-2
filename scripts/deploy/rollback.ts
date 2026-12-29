import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { FactoryRow, Phase, PrState, RunnerRow, Seq, TicketId, Ts } from "../../core/types.ts";
import type { RecoveryStatus } from "../../server/recovery.ts";
import { call, COMMIT, points, pointsDir, readPoint, recovery, silent, type Point } from "./point.ts";

const USAGE = "scripts/deploy/deploy.sh rollback [--point <file>] [--install-by-hand] [--database] [--without-undo] | rollback --undo [--install-by-hand]";
const RECOVERY = "/factory/recovery";
const WRANGLER = ["--yes", "wrangler@4.116.0"];

export interface Undo extends Pick<Point, "commit" | "migration" | "seq" | "ts" | "to"> {
  readonly point: Point["point"] | null;
  readonly saved_at: Ts;
  readonly base: Seq;
  readonly database: boolean;
  // Of the status read at `base` just before the database went back: each ticket with an event since, and the keys.
  // null: the undo was saved by a release that did not keep them.
  readonly tickets: readonly TicketId[] | null;
  readonly runners: RecoveryStatus["runners"] | null;
}

export const undoFile = (file: string): string => file.endsWith(".json") ? file.slice(0, -5) + ".undo" : file + ".undo";

export function readUndo(file: string): Undo | null {
  try {
    const u = JSON.parse(readFileSync(file, "utf8")) as Undo;
    const seq = (n: unknown): boolean => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
    if (u === null || typeof u !== "object" || (u.commit !== null && (typeof u.commit !== "string" || !COMMIT.test(u.commit)))
      || typeof u.to !== "string" || !COMMIT.test(u.to) || !seq(u.migration) || !seq(u.seq) || !seq(u.base) || u.base > u.seq
      || (u.ts !== null && !Number.isFinite(u.ts)) || !Number.isFinite(u.saved_at) || typeof u.database !== "boolean"
      || (u.point !== null && (u.point?.seq !== u.seq || typeof u.point.bookmark !== "string"
        || typeof u.point.proof !== "string" || !/^[0-9a-f]{64}$/.test(u.point.proof)))
      || (u.tickets === undefined) !== (u.runners === undefined)) return null;
    // An undo of the release before has neither: it is still a way back, of which the list names no ticket or key.
    if (u.tickets === undefined) return { ...u, tickets: null, runners: null };
    if (!Array.isArray(u.tickets) || !u.tickets.every(seq) || !Array.isArray(u.runners)
      || !u.runners.every((r) => typeof r === "object" && r !== null && seq(r.id) && typeof r.name === "string" && typeof r.enabled === "boolean")) return null;
    return u;
  } catch {
    return null;
  }
}

export class Stop extends Error {}

export interface Hands {
  confirm(phrase: string, current: string | null, older: string): Promise<boolean>;
  deployed(): string | null; // the commit Wrangler names as deployed, or null
  deploy(commit: string): Promise<void>;
  // `idle`: halts the factory if it runs, and throws if a job is leased (an install would end it); asked before each install.
  runners(commit: string, behind: readonly string[], idle: () => Promise<void>): Promise<void>;
  merged(since: Ts): TicketId[] | null; // the tickets merged on main since, by the titles of its commits; null: git cannot say
}

function time(name: string, seconds: number): number {
  const value = process.env[name];
  if (!value) return seconds * 1000;
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) || !Number.isSafeInteger(Math.round(Number(value) * 1000))) {
    throw new Stop(`set ${name} to a non-negative number of seconds`);
  }
  return Number(value) * 1000;
}

export async function until<T>(ms: number, want: () => Promise<T | null>): Promise<T | null> {
  const poll = Math.max(10, time("ROLLOUT_POLL_S", 5));
  const deadline = performance.now() + ms;
  for (;;) {
    const result = await want();
    if (result !== null) return result;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return null;
    await setTimeout(Math.min(poll, remaining));
  }
}

// A read made again until it succeeds, for `ms`: what it read, or the last error's message.
async function reread<T extends object>(ms: number, read: () => Promise<T>): Promise<T | string> {
  let last = "no answer";
  const value = await until(ms, async () => {
    try {
      return await read();
    } catch (err) {
      last = (err as Error).message;
      return null;
    }
  });
  return value ?? last;
}

async function status(seq?: Seq): Promise<RecoveryStatus> {
  const s = await recovery(seq);
  if (typeof s === "string") throw new Stop(`${s}; check FACTORY_URL, the owner token and that the Worker answers`);
  return s;
}

// The status, or null: the Worker is dead. A read with no answer, or a 5xx, is made again for `ms`, and at least twice;
// any other answer stops, as `status` does.
async function alive(ms: number): Promise<RecoveryStatus | null> {
  let reads = 0;
  let last = "";
  const read = async (): Promise<RecoveryStatus | null> => {
    const s = await recovery();
    reads++;
    if (typeof s !== "string") return s;
    if (!silent(s)) throw new Stop(`${s}; check FACTORY_URL, the owner token and that the Worker answers`);
    last = s;
    return null;
  };
  const s = await until(ms, read) ?? (reads < 2 ? await read() : null);
  if (s === null) console.log(`The Worker answered none of ${reads} reads in ${ms / 1000} s (the last: ${last}): nobody can say whether the factory is halted.`);
  return s;
}

function ready(s: RecoveryStatus, point?: Pick<Point, "migration">): void {
  const reasons = [...s.refusals];
  if (point !== undefined && (s.migration !== point.migration || s.too_new)) {
    reasons.push(`the database is at migration ${s.migration}, not the point's ${point.migration} with a Worker that knows it`);
  }
  if (!s.halted && !s.refusals.some((r) => r.startsWith("the factory is not halted"))) {
    reasons.push("the factory is not halted: halt it yourself before rollback");
  }
  if (reasons.length) throw new Stop(reasons.join("\n"));
}

type Destination = Pick<Undo, "migration" | "seq" | "ts" | "point">;
type Options = { database?: boolean; withoutUndo?: boolean };

function isAt(to: Destination, since: Ts): (s: RecoveryStatus) => boolean {
  return (s) => s.migration === to.migration && s.after.seq === to.seq && s.after.ts === to.ts
    && s.last_seq >= to.seq && (s.after.next_ts === null || s.after.next_ts >= since);
}

async function loss(to: Destination, base: Seq, ts: Ts | null, read: (seq: Seq) => Promise<RecoveryStatus>) {
  let s = await read(base);
  if (s.after.ts !== ts) {
    base = 0;
    s = await read(base);
  }
  return { s, base, phrase: `go back to seq ${to.seq}` };
}
type Loss = Awaited<ReturnType<typeof loss>>;

function showLoss(s: RecoveryStatus): void {
  console.log(`${s.after.events} events will be forgotten (${s.after.tickets.length ? s.after.tickets.map((t) => `T${t}`).join(", ") : "no tickets"}).`);
}

type Key = RecoveryStatus["runners"][number];
// A key is the same only by its id and its name: an id of a key that is gone is given again to the next one made.
const sameKey = (a: Pick<Key, "id" | "name">, b: Pick<Key, "id" | "name">): boolean => a.id === b.id && a.name === b.name;

// `at`: the status read at its `base` (by `loss`): a read with no seq is of the log's end and names no ticket. With an
// earlier undo kept, its tickets and keys are joined to those of now: a database that already came back knows nothing
// of what it forgot. A key is disabled if either says so. A kept undo of the release before keeps none.
function saveUndo(file: string, s: RecoveryStatus, at: Loss, commit: string | null, to: string, database: boolean,
  provable = true, keep: Undo | null = null): Undo {
  const { base } = at;
  const now = { tickets: at.s.after.tickets, runners: at.s.runners };
  const kept = keep?.runners;
  const since = keep === null ? now : keep.tickets === null || !kept ? { tickets: null, runners: null } : {
    tickets: [...new Set([...keep.tickets, ...now.tickets])].sort((a, b) => a - b),
    runners: [
      ...kept.map((k) => ({ ...k, enabled: k.enabled && (now.runners.find((r) => sameKey(r, k))?.enabled ?? true) })),
      ...now.runners.filter((r) => !kept.some((k) => sameKey(r, k))),
    ],
  };
  const u: Undo = keep !== null ? { ...keep, ...since, saved_at: s.now, database: keep.database || database }
    : { commit, to, base, database, migration: s.migration, seq: s.last_seq, ts: s.after.ts,
    saved_at: s.now, point: provable && s.point?.seq === s.last_seq && s.point.proof !== null ? s.point : null, ...since };
  const path = undoFile(file);
  const temporary = `${path}.${crypto.randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(u, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return u;
}

async function putBack(to: Destination, commit: string, phrase: string, read: (seq?: Seq) => Promise<RecoveryStatus>,
  prepare: () => Promise<Ts>): Promise<RecoveryStatus> {
  if (to.point === null) throw new Stop("the server gave no point: this way back could not be undone");
  let refusals: readonly string[] = [];
  const idle = await until(time("ROLLBACK_LEASE_S", 180), async () => {
    const s = await read();
    if (s.commit !== commit) throw new Stop("the Worker changed before the database could go back");
    refusals = s.refusals;
    return refusals.length === 0 ? s : null;
  });
  if (idle === null) throw new Stop(`timed out waiting to put back the database: ${refusals.join("; ")}`);
  const since = await prepare();
  let last = "not yet at the recovery point";
  let answer: Awaited<ReturnType<typeof call>> | undefined;
  try {
    answer = await call("POST", RECOVERY, { point: to.point, confirm: phrase });
  } catch (err) {
    last = (err as Error).message;
  }
  if (answer !== undefined) {
    if (answer.status === 200) {
      const backups = (answer.body as { backups_to?: string | null } | null)?.backups_to;
      if (backups) console.log(`The next backups go to ${backups}.`);
    } else {
      last = `POST ${RECOVERY} answered HTTP ${answer.status}`;
      if (answer.status < 500) {
        const reasons = (answer.body as { refused?: string[] } | null)?.refused;
        throw new Stop(`${last}${reasons?.length ? `: ${reasons.join("; ")}` : ""}`);
      }
    }
  }
  const at = isAt(to, since);
  const restored = await until(time("ROLLBACK_DATABASE_S", 300), async () => {
    const s = await recovery(to.seq);
    return typeof s !== "string" && s.commit === commit && s.refusals.length === 0 && at(s) ? s : null;
  });
  if (restored === null) throw new Stop(`timed out waiting for the database to go back to seq ${to.seq} (${last})`);
  return restored;
}

async function request(method: string, path: string, body?: unknown): Promise<unknown> {
  const r = await call(method, path, body);
  if (r.status !== 200) throw new Stop(`${method} ${path} answered HTTP ${r.status}`);
  return r.body;
}

type Runner = Pick<RunnerRow, "id" | "name" | "enabled" | "version" | "last_seen_at"> & { can?: RunnerRow["can"] };
interface Factory {
  commit: string | null;
  factory: Pick<FactoryRow, "config_hash">;
  runners: Runner[];
}

async function factory(): Promise<Factory> {
  const f = await request("GET", "/factory") as Factory | null;
  if (typeof f?.factory?.config_hash !== "string" || !Array.isArray(f.runners)
    || f.runners.some((r) => typeof r?.enabled !== "boolean" || typeof r.name !== "string" || typeof r.id !== "number")) {
    throw new Stop("GET /factory did not say what config and runners it has");
  }
  return f;
}

const takesJobs = (r: Runner): boolean => r.enabled && (r.can ?? ["review"]).some((c) => c === "review" || c.startsWith("build:"));
const names = (runners: readonly Runner[]): string[] => runners.map((r) => `${r.name}(${r.version ?? "no version"})`);

// The runners whose last poll the server refused (a config or protocol mismatch): their version and time are recorded
// before the refusal, so only the open `config-mismatch` fault (server/runner-api.ts) says they lease nothing.
async function refused(): Promise<Set<string>> {
  const r = await request("GET", "/faults?open=1") as { faults: { class: string; subject: string }[] } | null;
  if (!Array.isArray(r?.faults)) throw new Stop("GET /faults did not give the open faults");
  return new Set(r.faults.filter((f) => f.class === "config-mismatch").map((f) => f.subject));
}

// On a database too new nothing runs, and the older Worker would refuse the halt: none is sent.
async function stillHalted(): Promise<RecoveryStatus> {
  let s = await status();
  if (!s.halted && !s.too_new) {
    await request("POST", "/factory/halt", { note: "rollback: the factory was resumed during rollback" });
    s = await status();
    if (!s.halted) throw new Stop("the factory did not stay halted; halt it yourself");
  }
  return s;
}

async function stranded(hash: string): Promise<void> {
  const result = await request("POST", "/factory/sql", {
    sql: "SELECT j.id, j.ticket_id, t.spec_hash FROM jobs j LEFT JOIN tickets t ON t.id = j.ticket_id WHERE j.state = 'queued' AND json_extract(j.inputs, '$.config_hash') != ? ORDER BY j.id",
    params: [hash],
  }) as { rows: { id: number; ticket_id: number; spec_hash: string | null }[] } | null;
  if (!Array.isArray(result?.rows)) throw new Stop("POST /factory/sql did not give the queued jobs");
  if (!result.rows.length) return;
  const jobs = result.rows.map((j) => `J${j.id}(T${j.ticket_id})`).join(", ");
  const tickets = new Map(result.rows.map((j) => [j.ticket_id, j.spec_hash]));
  throw new Stop([
    `jobs queued under the other config: ${jobs}; stop and approve each ticket again:`,
    ...Array.from(tickets, ([id, spec]) => `  scripts/factory stop ${id}\n  scripts/factory approve ${id} ${spec ?? "<spec_hash>"}`),
  ].join("\n"));
}

export async function goBack(file: string, point: Point, hands: Hands, options: Options = {}): Promise<void> {
  const back = await rollback(file, point, hands, options, null);
  if (back === null) return;
  // The rollback is done: a list that cannot be made does not make it read as stopped.
  let list: string[];
  try {
    list = await byHand(point, back, hands);
  } catch (err) {
    list = [`The list of what to do by hand before you resume could not be made (${(err as Error).message}); the rollback itself is complete: run rollback again to see the list.`];
  }
  console.log(list.join("\n"));
}

const AT_REST: ReadonlySet<Phase> = new Set(["idle", "hold", "parked"]);
const ticketList = (ids: readonly TicketId[]): string => ids.map((id) => `T${id}`).join(", ");

// What the owner must do before resuming, of a database that went back to `point`: what it does not know of happened since.
// A ticket made after the point was made after the way back: a number given again; nothing is said of it.
export async function byHand(point: Pick<Point, "ts" | "seq">, undo: Undo, hands: Pick<Hands, "merged">): Promise<string[]> {
  const since = point.ts ?? 0;
  const merged = hands.merged(since);
  // A Worker just deployed may not answer at once: each read is made again, as the rollback's are.
  const readMs = Math.min(60_000, time("DEPLOY_WAIT_S", 600));
  const read = await reread(readMs, async () => {
    const r = await request("POST", "/factory/sql", { sql: "SELECT id, phase, pr, archived, created_seq FROM tickets ORDER BY id", params: [] }) as
      { rows: { id: TicketId; phase: Phase; pr: PrState; archived: number; created_seq: Seq }[] } | null;
    if (!Array.isArray(r?.rows)) throw new Stop("POST /factory/sql did not give the tickets");
    return r;
  });
  if (typeof read === "string") throw new Stop(read);
  const live = await reread(readMs, () => status());
  if (typeof live === "string") throw new Stop(live);
  const tickets = new Map(read.rows.map((t) => [t.id, t]));
  const isMerged = new Set(merged ?? []);
  const moved = new Set(undo.tickets ?? []);
  const lines = ["Before you resume:"];
  if (merged === null) lines.push(`- git cannot say what was merged on main since ${new Date(since).toISOString()}: this list takes no ticket as merged; look at main yourself`);
  if (undo.tickets === null || undo.runners === null) lines.push("- the undo was saved by an older release, which kept no tickets or keys of before: this list names no ticket built again or gone, and no key; look at them yourself");
  for (const id of [...isMerged].sort((a, b) => a - b)) {
    const t = tickets.get(id);
    if (t === undefined || t.created_seq > point.seq || t.archived || t.phase === "merged") continue;
    const archive = `scripts/factory archive ${id}`;
    // The factory reads no pull request at rest; of an open one, it sees the merge by itself.
    lines.push(`- T${id} was merged on main since: ${AT_REST.has(t.phase) ? archive
      : t.pr === "open" ? "nothing to do, the factory sees its pull request by itself" : `scripts/factory stop ${id} && ${archive}`}`);
  }
  // Of a pull request open at the point, the factory knows: it is not built again, and a closed one would park it.
  for (const t of read.rows) {
    if (!moved.has(t.id) || t.created_seq > point.seq || isMerged.has(t.id) || t.archived || t.phase !== "build" || t.pr === "open") continue;
    lines.push(`- T${t.id} moved on since and is built again from the start: first close its open pull request and delete its branches (factory/T${t.id}-*), or scripts/factory stop ${t.id}`);
  }
  const gone = (undo.tickets ?? []).filter((id) => !tickets.has(id));
  if (gone.length) {
    const their = gone.length === 1 ? "its" : "their";
    lines.push(`- ${ticketList(gone)} ${gone.length === 1 ? "is" : "are"} gone; already merged: ${merged === null ? "git cannot say"
      : ticketList(gone.filter((id) => isMerged.has(id))) || "none"}; to file again: ${merged === null ? "those not merged"
      : ticketList(gone.filter((id) => !isMerged.has(id))) || "none"}; close ${their} open pull requests and delete ${their} branches (${gone.map((id) => `factory/T${id}-*`).join(", ")}): ${their} numbers will be given again`);
  }
  for (const r of undo.runners ?? []) {
    const now = live.runners.find((k) => sameKey(k, r));
    if (now === undefined) lines.push(`- key R${r.id} (${r.name}) was added since and no longer works`);
    else if (now.enabled && !r.enabled) lines.push(`- key R${r.id} (${r.name}) was disabled since and works again: scripts/factory runner-disable ${r.id}`);
  }
  lines.push("- approvals, edits, pauses, the door and the review seats are as they were at the point: make again those made since");
  return lines;
}

// The undo, when the database came back (now or in an earlier run); null otherwise, or for an undo.
async function rollback(file: string, point: Point, hands: Hands, options: Options, undo: Undo | null): Promise<Undo | null> {
  const to = undo ?? point;
  const commit = to.commit;
  if (commit === null || !COMMIT.test(commit)) throw new Stop(`this point does not name the ${undo === null ? "older" : "newer"} commit; select another point with --point`);
  const deployMs = time("DEPLOY_WAIT_S", 600);
  const runnerMs = time("ROLLOUT_RUNNER_WAIT_S", 600);
  const readMs = Math.min(60_000, deployMs);
  const read = async (seq?: Seq): Promise<RecoveryStatus> => {
    const s = await reread(readMs, () => status(seq));
    if (typeof s === "string") throw new Stop(s);
    return s;
  };
  const halt = async (): Promise<RecoveryStatus> => {
    const s = await reread(readMs, stillHalted);
    if (typeof s === "string") throw new Stop(`the older Worker does not say whether the factory is halted: nothing was installed (${s})`);
    return s;
  };
  let saved = undo ?? readUndo(undoFile(file));
  const kept = async (readAt: (seq: Seq) => Promise<RecoveryStatus>): Promise<Undo | null> =>
    undo === null && saved?.database === true && saved.point !== null && (await readAt(saved.seq)).after.ts !== saved.ts ? saved : null;
  const showKept = async (s: RecoveryStatus, readAt: (seq: Seq) => Promise<RecoveryStatus>): Promise<void> => {
    const keep = await kept(readAt);
    if (keep === null) return;
    const events = s.after.events;
    console.log(`The undo saved before stays: rollback --undo goes to seq ${keep.seq}.`
      + (events === 0 ? "" : ` The ${events} events forgotten now are in no undo.`));
  };
  const base = undo?.base ?? point.seq;
  const baseTs = base === 0 ? null : point.ts;
  const database = (s: RecoveryStatus): boolean => undo?.database
    ?? (options.database === true || saved?.database === true || s.migration !== point.migration || s.too_new);
  const at = async (s: RecoveryStatus, readAt: (seq: Seq) => Promise<RecoveryStatus>): Promise<boolean> =>
    saved?.database === true && s.migration === to.migration
    && (undo !== null || s.commit === commit) && isAt(to, saved.saved_at)(await readAt(to.seq));
  const mayForget = (s: RecoveryStatus): void => {
    const provable = s.halted && s.point?.seq === s.last_seq && s.point.proof !== null && saved?.point !== null;
    if (undo === null && !provable) {
      const why = "this way back could not be undone: the server gave no point of the database to return to";
      if (!options.withoutUndo) throw new Stop(`${why}; to go on, run rollback with --without-undo`);
      console.log(why);
    }
  };
  const check = (s: RecoveryStatus): void => {
    if (undo?.database === false) return ready(s, undo);
    if (s.too_new && (s.commit === point.commit || undo !== null)) return;
    ready(s);
  };
  let before = await alive(time("ROLLBACK_DEAD_S", 60));
  if (before?.refusals.some((r) => r.startsWith("the database is being put back"))) {
    before = await until(time("ROLLBACK_DATABASE_S", 300), async () => {
      const s = await recovery();
      return typeof s !== "string" && !s.refusals.some((r) => r.startsWith("the database is being put back")) ? s : null;
    });
    if (before === null) throw new Stop("timed out waiting for the database to finish being put back");
  }
  if (before !== null) check(before);
  else if (undo?.database === false) {
    throw new Stop("cannot check the database for this code-only undo while the Worker is dead; run rollback first: it deploys the older Worker again, and this undo stays");
  }
  const restored = before !== null && await at(before, status);
  const back = before !== null && database(before) && !restored;
  if (undo?.database && undo.point === null) throw new Stop("this way back could not be undone: the server gave no point");
  let disclosed = back ? await loss(to, base, baseTs, status) : null;
  if (disclosed !== null) {
    showLoss(disclosed.s);
    await showKept(disclosed.s, status);
  }
  // Of a dead Worker, Wrangler is asked before the question: after it, nothing comes between the last look and the deploy.
  let replaced = point.to;
  if (before === null && undo === null) {
    const named = hands.deployed();
    if (named !== null && named !== commit) replaced = named;
    else {
      replaced = saved?.commit ?? point.to;
      console.log(`Wrangler does not name the commit that is replaced: rollback --undo will deploy ${replaced}.`);
    }
  }
  const phrase = disclosed?.phrase ?? `${before === null ? "the Worker is dead, " : ""}go back to commit ${commit.slice(0, 7)}`;
  if (!await hands.confirm(phrase, before?.commit ?? null, commit)) {
    throw new Stop("confirmation did not match; nothing changed");
  }
  let live: RecoveryStatus | null = null;
  if (before === null) {
    const s = await recovery();
    if (typeof s !== "string" || !silent(s)) {
      throw new Stop(`the Worker answers again (${typeof s === "string" ? s : `commit ${s.commit ?? "unknown"}`}): nothing changed; run rollback again to read it`);
    }
  } else {
    live = await status();
    check(live);
    if (live.commit !== before.commit) throw new Stop("the Worker changed during confirmation; check its commit before trying again");
    if (database(live) !== database(before)) throw new Stop("the database changed during confirmation; run rollback again");
    if (undo === null && (live.commit !== commit || (saved === null && back))) {
      if (back) mayForget(live);
      saved = saveUndo(file, live, disclosed ?? await loss(to, base, baseTs, status), live.commit === commit ? point.to : live.commit, commit, back, true, await kept(status));
    }
  }

  let fresh = false;
  try {
    if (live === null || live.commit !== commit) {
      await hands.deploy(commit);
      let last = "not yet seen";
      const arrived = await until(deployMs, async () => {
        const s = await recovery();
        last = typeof s === "string" ? s : s.commit ?? "unknown commit";
        return typeof s !== "string" && s.commit === commit ? s : null;
      });
      if (arrived === null) throw new Stop(`the Worker at ${commit} did not arrive (last answer: ${last}); check the Wrangler deployment`);
      live = arrived;
    }
    const arrived = await read();
    if (arrived.commit !== commit) throw new Stop("the Worker changed after the deploy");
    const replacing = (before === null ? database(arrived) && !await at(arrived, read) : back);
    let since = live.now;
    if (replacing) {
      const halted = await halt();
      if (undo === null && saved === null) {
        const preview = await loss(to, base, baseTs, read);
        saved = saveUndo(file, halted, preview, replaced, commit, true, before !== null || arrived.halted);
      }
      if (disclosed === null) {
        disclosed = await loss(to, base, baseTs, read);
        showLoss(disclosed.s);
        await showKept(disclosed.s, read);
        if (!await hands.confirm(disclosed.phrase, before?.commit ?? null, commit)) {
          throw new Stop("confirmation did not match; the database was not changed");
        }
      }
      mayForget(halted);
      const confirmed = disclosed;
      const result = await putBack(to, commit, confirmed.phrase, read, async () => {
        const current = await loss(to, base, baseTs, read);
        const s = current.s;
        if (s.commit !== commit || s.refusals.length || (!s.too_new && !s.halted)) {
          throw new Stop(`the Worker is not ready to put back the database: ${s.refusals.join("; ")}`);
        }
        if (current.base !== confirmed.base || JSON.stringify(s.after) !== JSON.stringify(confirmed.s.after)) {
          throw new Stop("the log changed after the loss was shown; run rollback again to see what would be forgotten");
        }
        if (undo === null) {
          const end = await read();
          if (end.last_seq !== s.last_seq || end.migration !== s.migration || end.commit !== commit || end.refusals.length) {
            throw new Stop("the database changed before its undo was saved; run rollback again");
          }
          mayForget(end);
          saved = saveUndo(file, end, current, saved === null ? replaced : saved.commit, commit, true, saved?.point !== null, await kept(read));
        }
        return s.now;
      });
      since = result.now;
    }
    const halted = await halt();
    if (undo === null && saved === null) {
      saved = saveUndo(file, halted, await loss(to, base, baseTs, read), replaced, commit, false);
    }
    ready(halted, to);
    fresh = replacing || restored;
    // A key disabled since works again on the database that came back: its runner may be gone, and is not waited for.
    const off = fresh && undo === null ? (saved!.runners ?? []).filter((r) => !r.enabled) : [];
    const takes = (r: Runner): boolean => takesJobs(r) && !off.some((k) => sameKey(k, r));
    const behindAt = (f: Factory) => f.runners.filter((r) => takes(r) &&
      (r.version !== commit || (fresh && (typeof r.last_seen_at !== "number" || r.last_seen_at <= since))));
    const f = fresh ? await until(time("ROLLBACK_RUNNER_S", 60), async () => {
      const current = await reread(readMs, factory);
      if (typeof current === "string") return null;
      return current.runners.some((r) => takes(r) && (typeof r.last_seen_at !== "number" || r.last_seen_at <= since)) ? null : current;
    }) ?? await reread(readMs, factory) : await reread(readMs, factory);
    if (typeof f === "string") throw new Stop(`${f}; no runner was installed`);
    const behind = behindAt(f);
    // Someone may resume it during an install, which ends the job of its runner: it is looked at before each.
    if (behind.length) await hands.runners(commit, names(behind), async () => {
      const halted = await reread(readMs, stillHalted);
      if (typeof halted === "string") throw new Stop(`the older Worker does not say whether the factory is halted: no further runner was installed (${halted})`);
      ready(halted, to);
    });
    let waiting = "unknown";
    const verified = await until(runnerMs, async () => {
      let current: Factory;
      try {
        current = await factory();
      } catch (err) {
        waiting = (err as Error).message;
        return null;
      }
      const missing = current.runners.filter((r) => takes(r) &&
        (r.version !== commit || typeof r.last_seen_at !== "number" || r.last_seen_at <= since));
      waiting = names(missing).join(", ");
      if (current.commit !== commit || missing.length) return null;
      let mismatched: Runner[];
      try {
        const subjects = await refused();
        mismatched = current.runners.filter((r) => takes(r) && subjects.has(`R${r.id}`));
      } catch (err) {
        waiting = (err as Error).message;
        return null;
      }
      waiting = mismatched.map((r) => `${r.name}(config mismatch: its runner.json names another config)`).join(", ");
      return mismatched.length ? null : current;
    });
    if (verified === null) throw new Stop(`timed out waiting for the Worker and fresh runner reports at ${commit} (${waiting || "Worker changed"}); check the Worker and the named runner services`);
    await stranded(verified.factory.config_hash);
  } catch (err) {
    try {
      await halt();
    } catch (halt) {
      throw new Stop(`${(err as Error).message}\nCould not verify or restore the halt: ${(halt as Error).message}; check that the factory is halted yourself`);
    }
    throw err;
  }
  const last = await halt();
  ready(last, to);
  if (last.commit !== commit) throw new Stop(`the Worker changed to ${last.commit ?? "unknown"}; check the Wrangler deployment`);
  if (undo !== null) rmSync(undoFile(file));
  return fresh && undo === null ? saved : null;
}

function wranglerJSON<T>(...args: string[]): T | null {
  const child = spawnSync("npx", [...WRANGLER, ...args, "--json"], { encoding: "utf8", timeout: 60_000 });
  if (child.status !== 0) return null;
  try {
    return JSON.parse(child.stdout) as T;
  } catch {
    return null;
  }
}

// The commit Wrangler names as deployed, or null. `ask` runs a Wrangler command with --json and gives its JSON, or null:
// scripts/deploy/drill.ts asks of its own Worker, in a directory of its own.
export function deployedBy(ask: (...args: string[]) => unknown): string | null {
  const deployment = ask("deployments", "status") as { versions?: { version_id?: string; percentage?: number }[] } | null;
  const versions = deployment?.versions;
  if (Array.isArray(versions) && versions.length === 1 && versions[0]?.percentage === 100) {
    const id = versions[0].version_id;
    if (typeof id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) {
      const version = ask("versions", "view", id) as { resources?: { bindings?: { type?: string; name?: string; text?: string }[] } } | null;
      const bindings = version?.resources?.bindings;
      const commit = Array.isArray(bindings) ? bindings.find((b) => b?.type === "plain_text" && b.name === "BUILD_COMMIT")?.text : null;
      if (typeof commit === "string" && COMMIT.test(commit)) return commit;
    }
  }
  return null;
}

const deployed = (): string | null => deployedBy(wranglerJSON);

function run(command: string, args: readonly string[], cwd?: string): void {
  const child = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (child.status !== 0) throw new Stop(`${[command, ...args].join(" ")} failed (${child.error?.message ?? child.signal ?? `exit ${child.status}`}); fix that command`);
}

const INSTALL = "scripts/runner-service/install.sh";
function services(): string[][] {
  const dir = process.env.ROLLOUT_LAUNCHD_DIR || "/Library/LaunchDaemons";
  const devin = process.env.ROLLOUT_DEVIN_PLIST || "/Library/LaunchDaemons/com.agentboard2.devin.plist";
  const installed: string[][] = [];
  if (existsSync(join(dir, "com.agentboard2.runner.plist"))) installed.push([]);
  if (existsSync(devin)) installed.push(["--devin"]);
  if (existsSync(dir)) {
    for (const file of readdirSync(dir).sort()) {
      const named = /^com\.agentboard2\.runner-([a-z][a-z0-9-]{0,31})\.plist$/.exec(file);
      if (named && statSync(join(dir, file), { throwIfNoEntry: false })?.isFile()) installed.push(["--name", named[1]!]);
    }
  }
  return installed;
}

const quote = (s: string): string => /^[\w./-]+$/.test(s) ? s : "'" + s.replaceAll("'", "'\\''") + "'";

async function main(args: readonly string[]): Promise<void> {
  let file: string | undefined;
  let undoing = false;
  const options: Options = {};
  let manual = !process.stdin.isTTY || !process.stdout.isTTY;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--install-by-hand") manual = true;
    else if (args[i] === "--undo" && !undoing) undoing = true;
    else if (args[i] === "--database" && !options.database) options.database = true;
    else if (args[i] === "--without-undo" && !options.withoutUndo) options.withoutUndo = true;
    else if (args[i] === "--point" && file === undefined && args[i + 1] && !args[i + 1]!.startsWith("--")) file = args[++i];
    else throw new Stop(`unknown or incomplete option ${args[i]}; usage: ${USAGE}`);
  }
  if (undoing && (file !== undefined || options.database || options.withoutUndo)) throw new Stop(`usage: ${USAGE}`);
  const latestUndo = undoing ? points().flatMap((saved) => {
    const undo = readUndo(undoFile(saved.file));
    return undo === null ? [] : [{ ...saved, undo }];
  }).sort((a, b) => a.undo.saved_at - b.undo.saved_at).at(-1) : undefined;
  if (undoing && latestUndo === undefined) throw new Stop(`no rollback to undo in ${pointsDir()}`);
  const undo = latestUndo?.undo ?? null;
  const saved = latestUndo ?? (file === undefined ? points().at(-1) : { file, point: readPoint(file) });
  if (saved === undefined) throw new Stop(`no recovery point in ${pointsDir()}; select a saved point with --point`);
  const point = saved.point;
  if (typeof point === "string") throw new Stop(`${point}; select a valid recovery point with --point`);
  const commit = (undo ?? point).commit;
  if (commit !== null) {
    const find = spawnSync("git", ["cat-file", "-e", `${commit}^{commit}`], { stdio: "ignore" });
    if (find.status !== 0) throw new Stop(`commit ${commit} is not in this checkout; fetch it first`);
  }

  let root: string | undefined;
  let checkout: string | undefined;
  function worktree(older: string): string {
    if (checkout === undefined) {
      root = mkdtempSync(join(tmpdir(), "factory-rollback-"));
      const dir = join(root, "checkout");
      run("git", ["worktree", "add", "--detach", dir, older]);
      checkout = dir;
    }
    return checkout;
  }
  const lines = createInterface({ input: process.stdin, terminal: false });
  const input = lines[Symbol.asyncIterator]();
  try {
    const hands: Hands = {
      async confirm(phrase, current, older) {
        console.log(`Recovery point: ${saved.file}\nCurrent Worker: ${current ?? "unknown"}\n${undoing ? "Newer" : "Older"} commit: ${older}\nType "${phrase}" to confirm:`);
        return (await input.next()).value === phrase;
      },
      deployed,
      async deploy(older) {
        run("npx", [...WRANGLER, "deploy", "--var", `BUILD_COMMIT:${older}`], worktree(older));
      },
      async runners(older, behind, idle) {
        const commands = services().map((flags) => ["sudo", INSTALL, ...flags]);
        if (!manual && commands.length) {
          // The password first, so that no install waits for it after the factory was looked at.
          run("sudo", ["-v"]);
          for (const [, ...args] of commands) {
            await idle();
            run("sudo", args, worktree(older));
          }
          return;
        }
        console.log([
          `Runners behind: ${behind.join(", ")}. ${commands.length ? "" : "No runner service is installed on this host. "}From a checkout of this repository on the runner Mac, run:`,
          '( from=$PWD; dir=$(mktemp -d) &&',
          `  git worktree add --detach "$dir/checkout" ${older} &&`,
          `  trap 'git -C "$from" worktree remove "$dir/checkout" && rmdir "$dir"' EXIT &&`,
          '  cd "$dir/checkout" &&',
          (commands.length ? commands : [["sudo", INSTALL, "[--devin | --name N]"]]).map((c) => `  ${c.join(" ")}`).join(" &&\n"),
          ')',
          "On other runner Macs, use the same older commit and include the install commands for the services there: none where com.agentboard2.runner.plist is installed, --devin where com.agentboard2.devin.plist is, --name N where com.agentboard2.runner-N.plist is.",
        ].join("\n"));
      },
      merged(since) {
        const git = (...args: string[]) => spawnSync("git", args, { encoding: "utf8", timeout: 60_000 });
        if (git("fetch", "--quiet", "origin", "main").status !== 0) return null;
        const log = git("log", "--first-parent", `--since=${new Date(since).toISOString()}`, "--format=%s", "origin/main");
        if (log.status !== 0) return null;
        return [...new Set(log.stdout.split("\n").flatMap((s) => /^T(\d+):/.exec(s)?.[1] ?? []).map(Number))];
      },
    };
    if (undo === null) await goBack(saved.file, point, hands, options);
    else await rollback(saved.file, point, hands, options, undo);
  } finally {
    lines.close();
    // A checkout left behind must not hide why the rollback stopped, or that it is complete.
    if (checkout !== undefined && spawnSync("git", ["worktree", "remove", "--force", checkout], { stdio: "inherit" }).status !== 0) {
      console.error(`deploy.sh: the temporary checkout is still there: git worktree remove --force ${quote(checkout)}`);
      root = undefined;
    }
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
  console.log(`${undoing ? "Undo" : "Rollback"} complete: ${commit}; the factory is halted. Leave it halted until ready to resume.`);
}

function started(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (started()) {
  const args = process.argv.slice(2);
  try {
    await main(args);
  } catch (err) {
    console.error(`deploy.sh: rollback stopped: ${(err as Error).message}\nAfter addressing this, run ${["scripts/deploy/deploy.sh", "rollback", ...args].map(quote).join(" ")} again.`);
    process.exitCode = 1;
  }
}
