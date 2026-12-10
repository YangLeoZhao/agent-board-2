// Runtime invariant checks (design §13.4), end-of-run assertions, and 36-action
// coverage accounting for the simulation harness (issue #17).
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type {
  FactoryRow, Phase, Sha, TicketId, TicketRow,
} from "../../core/types.ts";
import { BACKOFF_S } from "../effects.ts";
import type { Sql, SqlRow, SqlValue } from "../sql.ts";
import { byId, factoryRow, init, rebuild, type Env } from "../store.ts";
import type { SimGitHub } from "./github.ts";

// Statement-caching Sql adapter over node:sqlite for fast in-process simulation.
export function cachedSql(db: DatabaseSync): Sql {
  const cache = new Map<string, StatementSync>();
  let depth = 0;
  const run = (q: string, p: readonly SqlValue[] = []): SqlRow[] => {
    if (q.includes(";") && q.trim().indexOf(";") < q.trim().length - 1) {
      db.exec(q);
      return [];
    }
    let stmt = cache.get(q);
    if (stmt === undefined) {
      stmt = db.prepare(q);
      cache.set(q, stmt);
    }
    return /^\s*(SELECT|PRAGMA|WITH)\b/i.test(q) || /\bRETURNING\b/i.test(q)
      ? (stmt.all(...p) as SqlRow[])
      : (stmt.run(...p), []);
  };
  return {
    exec: run,
    transaction<V>(fn: () => V): V {
      const top = depth++ === 0;
      if (top) db.exec("BEGIN");
      try {
        const v = fn();
        if (top) db.exec("COMMIT");
        return v;
      } catch (e) {
        if (top) db.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
  };
}

// All 36 Ticket actions from spec/Ticket.tla (matching core/step.random.test.ts).
export const TICKET_ACTIONS = [
  "Approve", "Edit", "Stop", "Halt", "Resume", "OwnerApprove", "OwnerRevoke", "BuildPush", "BuildNoChange", "BuildFail",
  "BuildEnvFail", "ReviewApprove", "ReviewChanges", "ReviewEnvFail", "CIDone", "CiPass", "CiRetry", "CiBlame", "Baseline",
  "CiEnv", "CiAgain", "Unqueue", "NeedReview", "ToOwner", "FromOwner", "SlotGrant", "UpdateBranch", "UpdateError",
  "RequestMerge", "PrClosed", "MergeOk", "MergeRefused", "MergeError", "OtherPush", "MainAdvances", "OtherClose",
] as const;

export type TicketAction = (typeof TICKET_ACTIONS)[number];

export const REST_PHASES: ReadonlySet<Phase> = new Set([
  "idle", "owner", "hold", "parked", "merged",
]);

const WORK_PHASES: ReadonlySet<Phase> = new Set([
  "build", "ci", "review", "queued", "merge", "merging", "merged",
]);

const TABLES = ["factory", "tickets", "jobs", "runners", "events", "effects", "faults"] as const;

export function dumpTables(db: Sql): string {
  return JSON.stringify(TABLES.map((t) => db.exec(`SELECT * FROM ${t} ORDER BY rowid`)));
}

// Tracks monotonic / cross-step invariants across a single simulation run.
export class InvariantTracker {
  readonly merged = new Map<TicketId, Sha>();
  readonly leasedTokens = new Map<number, { token: number; head_at_lease: Sha | null }>();
  readonly interruptedEffects = new Map<number, number>();
  readonly attemptsSeen = new Map<number, { attempts: number; cut: number }>(); // effect -> as last checked
  lastCheckedEventSeq = 0;
}

export function fail(seed: number, step: number, invariant: string, detail: string): never {
  throw new Error(`sim seed=${seed} step=${step} violated ${invariant}: ${detail}`);
}

// Check every design §13.4 invariant plus runtime effect/log invariants after each step.
export function checkStep(
  seed: number,
  step: number,
  db: Sql,
  github: SimGitHub,
  tracker: InvariantTracker,
): void {
  const f = db.exec("SELECT halted, halt_reason, halt_seq FROM factory WHERE id = 1")[0]!;
  const tickets = db.exec(
    `SELECT id, phase, slot, slot_seq, queued_seq, job_id, approved, approved_hash,
            ci, up_to_date, head_sha, owner_lane, owner_ok, merge_sha, pr_number,
            merge_rec, work_used, max_work, env_used, max_env
       FROM tickets`,
  );
  const jobs = db.exec("SELECT id, ticket_id, kind, state, runner_id, token, leased_at, expires_at FROM jobs");
  const effects = db.exec("SELECT id, kind, attempts, state, error, payload, ticket_id FROM effects");

  if (github.unexpected.length > 0) fail(seed, step, "UnexpectedCall", github.unexpected[0]!);

  // EffectErrors: the server catches every error of an effect's attempt (effects.ts carryOut), so a bug
  // there would only look like GitHub failing. An attempt may fail only on a call the fake failed on
  // purpose, by its key (github.ts), and applying an answer never fails: after a restart's fence the
  // server cannot even record that it did. An attempt a restart cut short is not judged.
  for (const e of effects) {
    const id = e.id as number;
    const seen = tracker.attemptsSeen.get(id) ?? { attempts: 0, cut: 0 };
    const cut = tracker.interruptedEffects.get(id) ?? 0;
    tracker.attemptsSeen.set(id, { attempts: e.attempts as number, cut });
    if ((e.attempts as number) <= seen.attempts || e.error === null || cut !== seen.cut) continue;
    if (e.state !== "pending" && e.state !== "failed") continue;
    if (e.error === "answer-failed") fail(seed, step, "EffectErrors", `effect ${id} (${e.kind}): applying its answer threw`);
    const p = JSON.parse(e.payload as string) as Record<string, unknown>;
    const json = JSON.stringify(p);
    const pr = db.exec("SELECT pr_number FROM tickets WHERE id = ?", [e.ticket_id ?? -1])[0]?.pr_number;
    const keys: Record<string, string[]> = {
      MergePr: [`observePr:${p.pr}`, `mergePr:${json}`],
      UpdateBranch: [`updateBranch:${json}`, `observePr:${pr}`],
      RerunCi: [`rerunCi:${json}`],
      PostStatus: [`postStatus:${json}`],
      ProbeMain: ["observeMain"],
      Notify: [`notify:${p.fault}`],
    };
    if (!(keys[e.kind as string] ?? []).some((k) => github.injectedKeys.has(k))) {
      fail(seed, step, "EffectErrors", `effect ${id} (${e.kind}) attempt ${e.attempts} failed (${e.error}) on no failure the fake injected`);
    }
  }
  github.injectedKeys.clear();

  // NoHaltBreach: GitHub write calls must never fire while the factory is halted.
  if (github.haltedWriteCalls.length > 0) {
    const c = github.haltedWriteCalls[0]!;
    fail(seed, step, "NoHaltBreach", `${c.method} called while halted at ts=${c.ts}`);
  }

  // SlotShape & at most one slot holder across tickets.
  const slotHolders = tickets.filter((t) => t.slot === 1);
  if (slotHolders.length > 1) {
    fail(seed, step, "SlotShape", `multiple slot holders: ${slotHolders.map((t) => t.id).join(",")}`);
  }

  for (const t of tickets) {
    const id = t.id as TicketId;
    const phase = t.phase as Phase;
    const slot = t.slot === 1;
    const approved = t.approved === 1;
    const upToDate = t.up_to_date === 1;
    const ownerLane = t.owner_lane === 1;
    const ownerOk = t.owner_ok === 1;

    // WorkNeedsApproval: no ticket in work phases without approved + approved_hash.
    if (WORK_PHASES.has(phase) && (!approved || t.approved_hash === null)) {
      fail(seed, step, "WorkNeedsApproval", `ticket ${id} phase=${phase} approved=${approved}`);
    }

    // SlotShape per ticket (matches spec/Queue.tla and server/store.ts §13.4).
    if ((phase === "merge" || phase === "merging") && !slot) {
      fail(seed, step, "SlotShape", `ticket ${id} phase=${phase} without slot`);
    }
    if (slot && phase !== "merge" && phase !== "ci" && phase !== "merging") {
      fail(seed, step, "SlotShape", `ticket ${id} holds slot in phase=${phase}`);
    }
    if ((phase === "queued") !== (t.queued_seq !== null)) {
      fail(seed, step, "SlotShape", `ticket ${id} phase=${phase} queued_seq=${t.queued_seq}`);
    }
    if (slot !== (t.slot_seq !== null)) {
      fail(seed, step, "SlotShape", `ticket ${id} slot=${slot} slot_seq=${t.slot_seq}`);
    }

    // FrontTested: ticket at the front deciding or merging passed CI on its head.
    if (phase === "merge" && t.ci !== "pass") {
      fail(seed, step, "FrontTested", `ticket ${id} phase=merge with ci=${t.ci}`);
    }
    if (phase === "merging") {
      if (t.ci !== "pass" || !upToDate || t.head_sha === null || (ownerLane && !ownerOk)) {
        fail(
          seed,
          step,
          "FrontTested",
          `ticket ${id} merging with ci=${t.ci} up_to_date=${upToDate} owner=${ownerLane}/${ownerOk}`,
        );
      }
    }

    // MergeRecorded + MainGreen/ReviewedMerge/OwnerMerge/ApprovedMerge + MergedStays.
    if (phase === "merged") {
      if (t.merge_sha === null || t.pr_number === null || t.approved_hash === null || t.merge_rec === null) {
        fail(seed, step, "MergeRecorded", `ticket ${id} merged with missing fields`);
      }
      const rec = JSON.parse(t.merge_rec as string) as { tested: boolean; reviewed: boolean; owner: boolean; approved: boolean };
      if (!rec.tested) fail(seed, step, "MainGreen", `ticket ${id} merge_rec.tested=false`);
      if (!rec.reviewed) fail(seed, step, "ReviewedMerge", `ticket ${id} merge_rec.reviewed=false`);
      if (!rec.owner) fail(seed, step, "OwnerMerge", `ticket ${id} merge_rec.owner=false`);
      if (!rec.approved) fail(seed, step, "ApprovedMerge", `ticket ${id} merge_rec.approved=false`);

      const prev = tracker.merged.get(id);
      if (prev !== undefined && prev !== t.merge_sha) {
        fail(seed, step, "MergedStays", `ticket ${id} merge_sha changed ${prev} -> ${t.merge_sha}`);
      }
      tracker.merged.set(id, t.merge_sha as Sha);
    } else if (tracker.merged.has(id)) {
      fail(seed, step, "MergedStays", `ticket ${id} left merged for phase=${phase}`);
    }

    // Budgets never exceed max.
    if ((t.work_used as number) > (t.max_work as number) || (t.env_used as number) > (t.max_env as number)) {
      fail(seed, step, "Budgets", `ticket ${id} work=${t.work_used}/${t.max_work} env=${t.env_used}/${t.max_env}`);
    }
  }

  // OneJob + LeaseShape + OneLiveHolder.
  const liveByTicket = new Map<TicketId, number[]>();
  const leasedByRunner = new Map<number, number[]>();
  for (const j of jobs) {
    const jid = j.id as number;
    const tid = j.ticket_id as TicketId;
    if (j.state === "queued") {
      if (j.runner_id !== null || j.token !== null || j.leased_at !== null || j.expires_at !== null) {
        fail(seed, step, "LeaseShape", `queued job ${jid} has lease fields`);
      }
      const arr = liveByTicket.get(tid) ?? [];
      arr.push(jid);
      liveByTicket.set(tid, arr);
    } else if (j.state === "leased") {
      if (j.runner_id === null || j.token === null || j.leased_at === null || j.expires_at === null) {
        fail(seed, step, "LeaseShape", `leased job ${jid} missing lease fields`);
      }
      const arr = liveByTicket.get(tid) ?? [];
      arr.push(jid);
      liveByTicket.set(tid, arr);
      const rid = j.runner_id as number;
      const rArr = leasedByRunner.get(rid) ?? [];
      rArr.push(jid);
      leasedByRunner.set(rid, rArr);
    }
  }
  for (const [tid, list] of liveByTicket) {
    if (list.length > 1) fail(seed, step, "OneJob", `ticket ${tid} has ${list.length} live jobs`);
  }
  for (const t of tickets) {
    const id = t.id as TicketId;
    const phase = t.phase as Phase;
    const live = liveByTicket.get(id) ?? [];
    if (phase === "build" || phase === "review") {
      if (t.job_id !== null && !live.includes(t.job_id as number)) {
        fail(seed, step, "OneJob", `ticket ${id} job_id=${t.job_id} is not live`);
      }
    } else if (live.length > 0 || t.job_id !== null) {
      fail(seed, step, "OneJob", `ticket ${id} phase=${phase} has live jobs=${live.length} job_id=${t.job_id}`);
    }
  }
  for (const [rid, list] of leasedByRunner) {
    if (list.length > 1) fail(seed, step, "OneLiveHolder", `runner ${rid} holds ${list.length} leases`);
  }

  // EffectRetryBound: non-answered effects must not exceed BACKOFF_S.length + 1 attempts
  // (plus any attempts interrupted in-flight by a mid-effect restart).
  const maxAttempts = BACKOFF_S.length + 1;
  for (const e of effects) {
    const kind = e.kind as string;
    const allowed = maxAttempts + (tracker.interruptedEffects.get(e.id as number) ?? 0);
    if (kind !== "MergePr" && kind !== "UpdateBranch" && (e.attempts as number) > allowed) {
      fail(seed, step, "EffectRetryBound", `effect ${e.id} (${kind}) has ${e.attempts} attempts > ${allowed}`);
    }
  }

  // Ground-truth GitHub merge checks.
  for (const m of github.mergedTrees) {
    if (m.by !== "factory") continue;
    if (!m.ci_passed || m.tested_on_main !== m.met_main) {
      fail(
        seed,
        step,
        "MainGreen",
        `PR #${m.pr_number} merged onto ${m.met_main} but tested on ${m.tested_on_main} (ci=${m.ci_passed})`,
      );
    }
    if (m.owner_lane && !m.owner_approved) {
      fail(seed, step, "OwnerMerge", `owner-lane PR #${m.pr_number} merged without owner approval`);
    }
    // ReviewedMerge, by the record: a review the factory accepted approved this diff, under the ticket's current approval.
    const jobs = new Set(db.exec("SELECT j.id FROM jobs j JOIN tickets t ON t.id = j.ticket_id WHERE t.id = ? AND j.approval_no = t.approval_no", [m.ticket_id])
      .map((r) => r.id as number));
    if (!github.acceptedApprovals.some((a) => jobs.has(a.job) && a.diff_fp === m.diff_fp)) {
      fail(seed, step, "ReviewedMerge", `PR #${m.pr_number} (T${m.ticket_id}) merged a diff no accepted review approved under the current approval`);
    }
    const t = tickets.find((x) => x.id === m.ticket_id);
    if (t === undefined || t.approved !== 1 || t.approved_hash === null) {
      fail(seed, step, "ApprovedMerge", `ticket ${m.ticket_id} merged without approval`);
    }
  }

  // Event-log checks on newly appended events since last step:
  // 1) Accepted JobReported must match the job's current leased token.
  // 2) Accepted ReviewApprove / ReviewChanges must match the ticket's head_sha.
  const newEvents = db.exec(
    "SELECT seq, kind, payload, actions, rejected, ticket_after FROM events WHERE seq > ? ORDER BY seq",
    [tracker.lastCheckedEventSeq],
  );
  for (const ev of newEvents) {
    const seq = ev.seq as number;
    tracker.lastCheckedEventSeq = seq;
    if (ev.rejected !== null) continue;
    const kind = ev.kind as string;
    if (kind === "LeaseGranted") {
      const payload = JSON.parse(ev.payload as string) as { job: number; token: number; head_at_lease: Sha | null };
      tracker.leasedTokens.set(payload.job, { token: payload.token, head_at_lease: payload.head_at_lease });
      continue;
    }
    if (kind === "LeaseExpired") {
      const payload = JSON.parse(ev.payload as string) as { job: number };
      tracker.leasedTokens.delete(payload.job);
      continue;
    }
    if (kind !== "JobReported") continue;
    const payload = JSON.parse(ev.payload as string) as {
      job: number;
      token: number;
      result: { sha?: Sha; leak?: true };
    };
    // A report with `leak` raised one token-leak fault on its job, with its alert (#116).
    if (payload.result.leak === true) {
      const raised = db.exec("SELECT id FROM faults WHERE class = 'token-leak' AND subject = ?", [`J${payload.job}`]);
      const notified = raised.length === 1 && db.exec("SELECT id FROM effects WHERE kind = 'Notify' AND json_extract(payload, '$.fault') = ?", [raised[0]!.id!]).length > 0;
      if (!notified) fail(seed, step, "TokenLeakFault", `event ${seq} (JobReported) with leak on J${payload.job}: ${raised.length} token-leak faults, notified=${notified}`);
    }
    const actions = JSON.parse(ev.actions as string) as string[];
    const lease = tracker.leasedTokens.get(payload.job);
    if (lease === undefined || lease.token !== payload.token) {
      fail(
        seed,
        step,
        "ReportTokenChecked",
        `event ${seq} (JobReported) accepted with token=${payload.token} for job ${payload.job} (leased token=${lease?.token})`,
      );
    }
    tracker.leasedTokens.delete(payload.job);

    if (actions.includes("ReviewApprove") || actions.includes("ReviewChanges")) {
      if (payload.result.sha !== lease.head_at_lease) {
        fail(
          seed,
          step,
          "ReviewMatchesHead",
          `event ${seq} counted review for sha=${payload.result.sha} while head_at_lease=${lease.head_at_lease}`,
        );
      }
      const after = ev.ticket_after === null ? null : (JSON.parse(ev.ticket_after as string) as TicketRow);
      if (after !== null && after.rev_ok && after.head_sha !== null && payload.result.sha !== after.head_sha) {
        fail(
          seed,
          step,
          "ReviewMatchesHead",
          `event ${seq} kept rev_ok=true for sha=${payload.result.sha} while head_sha=${after.head_sha}`,
        );
      }
    }
  }

  // Factory must never have halted due to an invariant violation.
  if (f.halted === 1 && f.halt_reason === "invariant") {
    fail(seed, step, "NoInvariantHalt", `factory halted with halt_reason='invariant' at seq=${f.halt_seq}`);
  }
}

// End-of-run assertions (issue #17):
// 1) The factory is not halted and every ticket is at rest (the drain resumes a halted factory).
// 2) Every factory-merged tree was tested against the main it met (fake GitHub's own record).
// 3) Rebuilding from the event log produces identical tables.
export function checkEnd(
  seed: number,
  db: Sql,
  env: Env,
  github: SimGitHub,
  schema: string,
  initialFactory: FactoryRow,
): void {
  const f = factoryRow(db);
  const tickets = Object.values(byId<TicketRow>(db, "tickets"));

  // 1) At rest. The drain resumes a halted factory (world.ts), so a run that ends halted did not settle.
  if (f.halted) fail(seed, -1, "AtRest", `factory still halted at end of run (reason=${f.halt_reason})`);
  {
    const active = tickets.filter((t) => !REST_PHASES.has(t.phase));
    if (active.length > 0) {
      fail(
        seed,
        -1,
        "AtRest",
        `tickets not at rest at end of run: ${active.map((t) => `T${t.id}:${t.phase}(pr=${t.pr_number},ci=${t.ci},up=${t.up_to_date},eff=${t.effect_id},obs=${t.observe_due})`).join(", ")}`,
      );
    }
  }

  // 2) Every factory-merged tree tested against the main it met.
  for (const m of github.mergedTrees) {
    if (m.by !== "factory") continue;
    if (!m.ci_passed || m.tested_on_main !== m.met_main) {
      fail(
        seed,
        -1,
        "MainGreenEnd",
        `PR #${m.pr_number} merged onto ${m.met_main} but tested on ${m.tested_on_main} (ci=${m.ci_passed})`,
      );
    }
  }

  // 3) Rebuild from event log produces identical tables.
  const fresh = cachedSql(new DatabaseSync(":memory:"));
  init(fresh, schema, initialFactory);
  rebuild(db, fresh, env);
  const expected = dumpTables(db);
  const actual = dumpTables(fresh);
  if (actual !== expected) {
    for (const t of TABLES) {
      const a = JSON.stringify(fresh.exec(`SELECT * FROM ${t} ORDER BY rowid`));
      const b = JSON.stringify(db.exec(`SELECT * FROM ${t} ORDER BY rowid`));
      if (a !== b) {
        fail(
          seed,
          -1,
          "RebuildIdentical",
          `table ${t} differs after rebuild:\nactual:   ${a.slice(0, 400)}\nexpected: ${b.slice(0, 400)}`,
        );
      }
    }
    fail(seed, -1, "RebuildIdentical", "tables differ after rebuild");
  }
}

export function countTicketActions(db: Sql, counts: Record<string, number>): void {
  for (const row of db.exec("SELECT actions FROM events WHERE rejected IS NULL")) {
    const actions = JSON.parse(row.actions as string) as string[];
    for (const a of actions) {
      counts[a] = (counts[a] ?? 0) + 1;
    }
  }
}

export function emptyActionCounts(): Record<TicketAction, number> {
  const out = {} as Record<TicketAction, number>;
  for (const a of TICKET_ACTIONS) out[a] = 0;
  return out;
}

export function missingTicketActions(counts: Record<string, number>): TicketAction[] {
  return TICKET_ACTIONS.filter((a) => (counts[a] ?? 0) === 0);
}

