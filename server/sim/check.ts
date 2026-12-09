// The simulation's assertions. After every step: the invariants of design §13.4
// over every row, not only the rows a transition touched (store.ts INVARIANTS),
// and the ground truth the world keeps itself: what the fake GitHub merged, which
// diff a runner's accepted review approved, which lease a report came from, and
// how often an effect was tried. At the end of a run: every ticket at rest or the
// factory halted, and `rebuild` from the event log giving the same tables.
import type { State } from "../../core/step.ts";
import type { Phase, TicketRow } from "../../core/types.ts";
import { BACKOFF_S } from "../effects.ts";
import type { Sql } from "../sql.ts";
import { INVARIANTS, init, load, rebuild, type Env } from "../store.ts";
import { SCHEMA, TABLES, dump, memory } from "../test/harness.ts";
import type { Merge, SimGitHub } from "./github.ts";

// What the world knows that the factory does not have to tell it.
export interface Truth {
  readonly github: SimGitHub;
  readonly approvals: readonly { readonly job: number; readonly diff: string }[]; // accepted approving reviews, by runners
  current(ticket: number): boolean; // the owner's last word on the ticket was an approval of its text
  readonly interrupted: ReadonlyMap<number, number>; // effect -> its attempts a restart cut short: they did not fail
}

export class Checker {
  private readonly db: Sql;
  private readonly env: Env;
  private before: State;
  private seq = 0;
  private merges = 0;
  private breaches = 0;

  constructor(db: Sql, env: Env) {
    this.db = db;
    this.env = env;
    this.before = load(db, env);
  }

  // The failures since the last call, if anything was logged since.
  step(truth: Truth): string[] {
    const out: string[] = [];
    const gh = truth.github;
    out.push(...gh.breaches.slice(this.breaches).map((b) => `NoHaltBreach: ${b}`));
    this.breaches = gh.breaches.length;
    const last = (this.db.exec("SELECT COALESCE(MAX(seq), 0) AS n FROM events")[0]!.n as number);
    for (const m of gh.merges.slice(this.merges)) out.push(...this.merge(m, truth));
    this.merges = gh.merges.length;
    // Five failed attempts, then `failed` (effects.ts). MergePr and UpdateBranch always end in an answer instead.
    const tried = this.db.exec("SELECT id, kind, attempts FROM effects WHERE state = 'pending' AND kind NOT IN ('MergePr', 'UpdateBranch') AND attempts > ?", [BACKOFF_S.length + 1]);
    for (const e of tried) {
      const failed = (e.attempts as number) - (truth.interrupted.get(e.id as number) ?? 0);
      if (failed > BACKOFF_S.length + 1) out.push(`effect ${e.id} (${e.kind}) is pending after ${failed} failed attempts: retried without a limit`);
    }
    if (last === this.seq) return out;
    const after = load(this.db, this.env);
    // NoHaltBreach is checked where it happens, as the fake GitHub sees each call start.
    const x = { before: this.before, after, tickets: Object.values(after.tickets), jobs: Object.values(after.jobs), effects: [] };
    for (const [name, breach] of INVARIANTS) {
      const t = breach(x);
      if (t !== null) out.push(`${name} broken at T${t}`);
    }
    for (const r of this.db.exec("SELECT seq, payload FROM events WHERE kind = 'InvariantViolated' AND seq > ?", [this.seq])) {
      out.push(`the server rolled back an event: ${r.payload as string}`);
    }
    out.push(...this.reports());
    this.before = after;
    this.seq = last;
    return out;
  }

  // Every report the factory took came from the live lease: the last one granted for its job, not expired.
  private reports(): string[] {
    const out: string[] = [];
    const reports = this.db.exec(`SELECT seq, json_extract(payload, '$.job') AS job, json_extract(payload, '$.token') AS token FROM events
      WHERE kind = 'JobReported' AND rejected IS NULL AND seq > ?`, [this.seq]);
    for (const r of reports) {
      const granted = this.db.exec(`SELECT MAX(json_extract(payload, '$.token')) AS token FROM events WHERE kind = 'LeaseGranted'
        AND rejected IS NULL AND json_extract(payload, '$.job') = ? AND seq < ?`, [r.job!, r.seq!])[0]!.token;
      const ended = this.db.exec(`SELECT 1 FROM events WHERE kind IN ('LeaseExpired', 'JobReported') AND rejected IS NULL
        AND json_extract(payload, '$.job') = ? AND json_extract(payload, '$.token') = ? AND seq < ?`, [r.job!, r.token!, r.seq!]);
      if (granted !== r.token || ended.length > 0) out.push(`NoStaleAccept: event ${r.seq} took a report on J${r.job} under token ${r.token}, not its live lease`);
    }
    return out;
  }

  // A factory merge, by GitHub's own record: tested on the main it met, reviewed under this approval, the owner's paths approved.
  private merge(m: Merge, truth: Truth): string[] {
    if (m.by !== "factory") return [];
    const t = this.db.exec("SELECT id, approval_no FROM tickets WHERE pr_number = ?", [m.pr])[0];
    if (t === undefined) return [`GitHub merged PR ${m.pr} for the factory, and no ticket has it`];
    const out: string[] = [];
    const id = t.id as number;
    if (!m.testedOn.includes(m.main)) out.push(`MainGreen: T${id} merged ${m.head} onto ${m.main}; it passed CI only on [${m.testedOn.join(", ")}]`);
    const jobs = new Set(this.db.exec("SELECT id FROM jobs WHERE ticket_id = ? AND approval_no = ?", [id, t.approval_no!]).map((j) => j.id as number));
    if (!truth.approvals.some((a) => jobs.has(a.job) && a.diff === m.diff)) out.push(`ReviewedMerge: T${id} merged a diff no review approved under approval ${t.approval_no}`);
    if (m.ownerLane && !m.ownerApproved) out.push(`OwnerMerge: T${id} merged a diff on the owner's paths without the owner's approval`);
    if (!truth.current(id)) out.push(`ApprovedMerge: T${id} merged while its approval was not current`);
    if (m.halted) out.push(`NoHaltBreach: T${id} merged by a call started while halted`);
    return out;
  }
}

const REST: ReadonlySet<Phase> = new Set(["idle", "hold", "parked", "owner", "merged"]);

// Not settled: the tickets neither at rest nor waiting on a halted factory.
export function unsettled(db: Sql): Pick<TicketRow, "id" | "phase">[] {
  if ((db.exec("SELECT halted FROM factory")[0]!.halted as number) === 1) return [];
  const all = db.exec("SELECT id, phase FROM tickets ORDER BY id") as unknown as Pick<TicketRow, "id" | "phase">[];
  return all.filter((t) => !REST.has(t.phase));
}

// Replays the log into a new database from the same factory row: it must hold the same bytes.
export function rebuilt(db: Sql, env: Env, start: Parameters<typeof init>[2]): string[] {
  const into = memory();
  init(into, SCHEMA, start);
  try {
    rebuild(db, into, env);
  } catch (err) {
    return [`rebuild: ${(err as Error).message}`];
  }
  const out: string[] = [];
  for (const table of TABLES) if (dump(into, [table]) !== dump(db, [table])) out.push(`rebuild: table ${table} differs from the log's replay`);
  return out;
}
