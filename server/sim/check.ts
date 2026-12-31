// Runtime invariant checks (design §13.4), end-of-run assertions, and action
// coverage accounting for the simulation harness (issue #17).
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { PASSES, WINDOW_MS } from "../../core/door.ts";
import type { Applied } from "../../core/step.ts";
import type {
  EventPayloads, FactoryRow, FaultRow, Phase, Seat, Sha, TicketId, TicketRow,
} from "../../core/types.ts";
import { ANSWER_BACKOFF_S, BACKOFF_S } from "../effects.ts";
import { MANIFEST_KEY, dumpAll, exportSnapshot, restoreSnapshot, type Manifest } from "../export.ts";
import { dropCopies, importHistory, importPhrase, restoredNote } from "../import.ts";
import type { Sql, SqlRow, SqlValue } from "../sql.ts";
import {
  apply, applyUnlogged, byId, factoryRow, init, preview, readUnlogged, replayLoggedEvents, type Env, type Incoming, type LoggedEventRow,
} from "../store.ts";
import { MemoryBucket } from "../test/bucket.ts";
import type { SimDoor } from "./door.ts";
import type { MergedTreeRecord, SimGitHub } from "./github.ts";
import { Rng } from "./rng.ts";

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
    iterate: (q, p = []) => db.prepare(q).iterate(...p) as Iterable<SqlRow>,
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

// All 41 Ticket actions from spec/Ticket.tla (matching core/step.random.test.ts).
export const TICKET_ACTIONS = [
  "Approve", "Edit", "Stop", "Halt", "Resume", "OwnerApprove", "OwnerRevoke", "BuildPush", "BuildNoChange", "BuildFail",
  "BuildEnvFail", "BuildWorkflow", "BuildLeak", "ReviewApprove", "ReviewChanges", "ReviewEnvFail", "ReviewLeak", "CIDone", "CiPass", "CiRetry", "CiBlame", "Baseline",
  "CiEnv", "CiAgain", "Unqueue", "NeedReview", "ToOwner", "FromOwner", "SlotGrant", "UpdateBranch", "UpdateError",
  "RequestMerge", "PrClosed", "MergeOk", "MergeRefused", "MergeError", "OtherPush", "MainAdvances", "OtherClose", "OwnerLaneChange", "MachineRetry",
] as const;

// The door's own steps (#406), counted as they are logged: the runs with a doctor must reach each.
export const DOOR_ACTIONS = ["Propose", "CheckPass", "CheckFail", "ApproveFix", "Drop", "AfterFix", "Park", "Merge"].map((a) => `Door.${a}`);
// The reviewer outside's answers (T322), in the plain runs that have it. `gone` is rare, and sim.test.ts asks for it.
export const OUTSIDE_ACTIONS = ["approve", "changes", "refused", "again"].map((a) => `Outside.${a}`);
// The owner's halts a resume unless main is red handed to the red main (T425), in the plain runs that have it.
export const HALT_ACTIONS = ["Halt.handedOver"];

export type TicketAction = (typeof TICKET_ACTIONS)[number];

export const REST_PHASES: ReadonlySet<Phase> = new Set([
  "idle", "owner", "hold", "parked", "merged",
]);

const WORK_PHASES: ReadonlySet<Phase> = new Set([
  "build", "ci", "review", "queued", "merge", "merging", "merged",
]);

const ANSWERED: ReadonlySet<string> = new Set(["MergePr", "UpdateBranch"]);

const TABLES = ["factory", "tickets", "jobs", "runners", "events", "effects", "faults", "proposals"] as const;

export function dumpTables(db: Sql): string {
  return JSON.stringify(TABLES.map((t) => db.exec(`SELECT * FROM ${t} ORDER BY rowid`)));
}

// Tracks monotonic / cross-step invariants across a single simulation run.
export class InvariantTracker {
  readonly merged = new Map<TicketId, Sha>();
  readonly leasedTokens = new Map<number, { token: number; head_at_lease: Sha | null }>();
  readonly interruptedEffects = new Map<number, number>();
  readonly attemptsSeen = new Map<number, { attempts: number; cut: number }>(); // effect -> as last checked
  readonly answeredCalls = new Map<number, number>(); // MergePr/UpdateBranch effect -> attempts as last checked
  readonly seatsJudged = new Set<number>(); // the merged PRs SeatsMerge has judged
  lastCheckedEventSeq = 0;
  halted = false; // as the log's actions left it
  // spec/Halt.tla's history, by the log: the last event read, whether the owner has halted since the owner's last
  // resume, and the commit the last accepted MainObserved read green on (null: it did not read green).
  readonly resume: { seq: number; owner: boolean; green: Sha | null } = { seq: 0, owner: false, green: null };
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
  alerts: ReadonlyMap<number, number>,
  door: SimDoor | null = null,
): void {
  const f = db.exec("SELECT halted, halt_reason, halt_seq FROM factory WHERE id = 1")[0]!;
  const tickets = db.exec(
    `SELECT id, phase, slot, slot_seq, queued_seq, job_id, rev_open, approved, approved_hash,
            ci, up_to_date, head_sha, owner_lane, owner_ok, merge_sha, pr_number,
            merge_rec, work_used, max_work, env_used, max_env
       FROM tickets`,
  );
  const jobs = db.exec("SELECT id, ticket_id, kind, seat, state, runner_id, token, leased_at, expires_at FROM jobs");
  const effects = db.exec("SELECT id, kind, attempts, state, error, payload, ticket_id FROM effects");

  if (github.unexpected.length > 0) fail(seed, step, "UnexpectedCall", github.unexpected[0]!);
  if (github.readsUnbounded.length > 0) fail(seed, step, "ReadsBound", github.readsUnbounded[0]!);
  if (github.updatesAnsweredError.length > 0) fail(seed, step, "UpdateKept", github.updatesAnsweredError[0]!);
  // FreshBase (spec/Lease.tla): only a first build's start and the main a conflict build merges. Other rebuilds
  // and reviews start from the ticket's own head by design.
  if (github.staleBases.length > 0) fail(seed, step, "FreshBase", github.staleBases[0]!);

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
    // AnswerBound (design §12): from its last retry on, a merge call or branch update answers `error` with a
    // reading of the PR, so it fails only while GitHub cannot be read.
    const read = `observePr:${e.kind === "MergePr" ? p.pr : pr}`;
    if (ANSWERED.has(e.kind as string) && (e.attempts as number) > ANSWER_BACKOFF_S.length && !github.injectedKeys.has(read)) {
      fail(seed, step, "AnswerBound", `effect ${id} (${e.kind}) attempt ${e.attempts} failed (${e.error}) while GitHub could be read`);
    }
  }
  // AnswerBound: after its last retry, the effect only reads the PR; it does not call the merge or update again.
  // Calls are known by their payload, which a later effect can repeat: each attempt up to the last retry may make one.
  const may = new Map<string, number>();
  const after: [id: number, kind: string, call: string, attempts: number][] = [];
  for (const e of effects) {
    const id = e.id as number;
    const attempts = e.attempts as number;
    if (!ANSWERED.has(e.kind as string) || (tracker.answeredCalls.get(id) ?? 0) >= attempts) continue;
    tracker.answeredCalls.set(id, attempts);
    const call = `${e.kind === "MergePr" ? "mergePr" : "updateBranch"}:${JSON.stringify(JSON.parse(e.payload as string))}`;
    if (attempts <= ANSWER_BACKOFF_S.length + 1) may.set(call, (may.get(call) ?? 0) + 1);
    else after.push([id, e.kind as string, call, attempts]);
  }
  for (const [id, kind, call, attempts] of after) {
    if ((github.writeCalls.get(call) ?? 0) > (may.get(call) ?? 0)) fail(seed, step, "AnswerBound", `effect ${id} (${kind}) attempt ${attempts} called GitHub again`);
  }
  github.injectedKeys.clear();
  github.writeCalls.clear();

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
  for (const t of tickets) {
    const id = t.id as TicketId;
    const phase = t.phase as Phase;
    const live = liveByTicket.get(id) ?? [];
    if (phase === "build" || phase === "review") {
      const seats = live.map((j) => jobs.find((x) => x.id === j)!).map((j) => (j.kind === "review" ? j.seat : j.kind)).sort();
      const want = phase === "build" ? ["build"] : (JSON.parse(t.rev_open as string) as string[]).sort();
      if (want.length === 0 || JSON.stringify(seats) !== JSON.stringify(want)) fail(seed, step, "OneJob", `ticket ${id} phase=${phase} has live jobs of ${seats}, not of ${want}`);
      if (t.job_id !== Math.min(...live)) fail(seed, step, "OneJob", `ticket ${id} job_id=${t.job_id} is not its oldest live job`);
    } else if (live.length > 0 || t.job_id !== null) {
      fail(seed, step, "OneJob", `ticket ${id} phase=${phase} has live jobs=${live.length} job_id=${t.job_id}`);
    }
    if (phase !== "review" && t.rev_open !== "[]") {
      fail(seed, step, "OneJob", `ticket ${id} phase=${phase} has rev_open=${t.rev_open}`);
    }
  }
  for (const [rid, list] of leasedByRunner) {
    if (list.length > 1) fail(seed, step, "OneLiveHolder", `runner ${rid} holds ${list.length} leases`);
  }

  // OneLiveFix (#406): a ticket has at most one proposal being checked or fix unfinished, by the fixes' own phases.
  const fixes = db.exec("SELECT parent, COUNT(*) AS n FROM proposals LEFT JOIN tickets ON tickets.id = proposals.ticket WHERE proposals.state = 'open' OR (tickets.phase != 'merged' AND tickets.archived = 0) GROUP BY parent");
  for (const x of fixes) if ((x.n as number) > 1) fail(seed, step, "OneLiveFix", `ticket ${x.parent} has ${x.n} fixes unfinished`);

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
  }
  // OwnerMerge, at the moment an approval is taken (#180): a ticket's owner approval stands only for a diff of its
  // head that the owner approved on GitHub, by the fake's record; a merge needs one, so this is checked sooner.
  for (const t of tickets) {
    if (t.owner_ok !== 1 || t.owner_lane !== 1 || t.pr_number === null || t.head_sha === null) continue;
    const fp = github.fpOfHead.get(t.head_sha as Sha);
    if (fp !== undefined && !(github.ownerApproved.get(t.pr_number as number)?.has(fp) ?? false)) {
      fail(seed, step, "OwnerMerge", `owner-lane PR #${t.pr_number} (T${t.id}) holds an owner approval of a diff the owner never approved`);
    }
  }
  for (const m of github.mergedTrees) {
    if (m.by !== "factory") continue;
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
    if (!tracker.seatsJudged.has(m.pr_number)) {
      tracker.seatsJudged.add(m.pr_number);
      checkSeats(seed, step, db, github, m);
    }
  }

  // Event-log checks on newly appended events since last step:
  // 1) Accepted JobReported must match the job's current leased token.
  // 2) Accepted ReviewApprove / ReviewChanges must match the ticket's head_sha.
  const newEvents = db.exec(
    "SELECT seq, ts, kind, payload, actions, rejected, ticket_after FROM events WHERE seq > ? ORDER BY seq",
    [tracker.lastCheckedEventSeq],
  );
  for (const ev of newEvents) {
    const seq = ev.seq as number;
    tracker.lastCheckedEventSeq = seq;
    if (ev.rejected !== null) continue;
    const kind = ev.kind as string;
    // HaltGates (design §6.7): while halted, a queued job is not leased and the slot is not granted.
    if (kind === "LeaseGranted" && tracker.halted) fail(seed, step, "HaltGates", `event ${seq} granted a lease while halted`);
    for (const a of JSON.parse(ev.actions as string) as string[]) {
      if (a === "SlotGrant" && tracker.halted) fail(seed, step, "HaltGates", `event ${seq} (${kind}) granted the slot while halted`);
      if (a === "Door.ApproveFix" || a === "MachineRetry") {
        if (tracker.halted) fail(seed, step, "HaltGates", `event ${seq} (${kind}) started work by the machine while halted`);
        if (a === "Door.ApproveFix") checkApproval(seed, step, seq, ev.ts as number, (JSON.parse(ev.payload as string) as { proposal: number }).proposal, door);
      }
      if (a === "Halt" || a === "Baseline") tracker.halted = true;
      if (a === "Resume") tracker.halted = false;
    }
    if (kind === "InvariantViolated") tracker.halted = true;
    if (kind === "LeaseGranted") {
      const payload = JSON.parse(ev.payload as string) as { job: number; runner: number; token: number; head_at_lease: Sha | null };
      tracker.leasedTokens.set(payload.job, { token: payload.token, head_at_lease: payload.head_at_lease });
      // OwnWork (T280): a review of the seat claude is never leased to the runner that built its head, by the fake's record.
      const j = jobs.find((x) => x.id === payload.job);
      if (j?.kind === "review" && j.seat === "claude" && payload.head_at_lease !== null && github.builtBy.get(payload.head_at_lease) === payload.runner) {
        fail(seed, step, "OwnWork", `event ${seq} leased review J${payload.job} of ${payload.head_at_lease} to runner ${payload.runner}, which built that head`);
      }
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
      if (after !== null && after.rev_yes.length > 0 && after.head_sha !== null && payload.result.sha !== after.head_sha) {
        fail(
          seed,
          step,
          "ReviewMatchesHead",
          `event ${seq} kept rev_yes for sha=${payload.result.sha} while head_sha=${after.head_sha}`,
        );
      }
    }
  }

  // Factory must never have halted due to an invariant violation.
  if (f.halted === 1 && f.halt_reason === "invariant") {
    fail(seed, step, "NoInvariantHalt", `factory halted with halt_reason='invariant' at seq=${f.halt_seq}`);
  }
  // The log's Halt, Baseline and Resume actions account for the factory's halt (HaltGates reads them).
  if (tracker.halted !== (f.halted === 1)) fail(seed, step, "HaltGates", `the log's actions leave halted=${tracker.halted}, the factory has ${f.halted}`);
  checkResume(seed, step, db, tracker);

  // AlertSent: an alert the server counts reached the channel (the fake's own record of each fault's alerts).
  for (const fl of db.exec("SELECT id, class, subject, notify_count FROM faults")) {
    const got = alerts.get(fl.id as number) ?? 0;
    if ((fl.notify_count as number) > got) {
      fail(seed, step, "AlertSent", `fault ${fl.id} (${fl.class} ${fl.subject}) counts ${fl.notify_count} alerts, the channel got ${got}`);
    }
  }
}

// Who ends a halt (spec/Halt.tla), by the log's accepted Halted, Resumed and MainObserved and by the factory row.
// OnlyOwner: no factory's own resume (Resumed with `main`) between the owner's Halt and the owner's Resume.
// OnGreen: the factory's own resume names the commit the last MainObserved read green on.
// GreenEnds: no halt because main is red stands once the factory has read main green on the newest commit it has seen.
function checkResume(seed: number, step: number, db: Sql, tracker: InvariantTracker): void {
  const r = tracker.resume;
  const events = db.exec(
    "SELECT seq, kind, payload FROM events WHERE seq > ? AND rejected IS NULL AND kind IN ('Halted', 'Resumed', 'MainObserved') ORDER BY seq",
    [r.seq],
  );
  for (const ev of events) {
    const seq = ev.seq as number;
    if (ev.kind === "Halted") {
      if ((JSON.parse(ev.payload as string) as EventPayloads["Halted"]).reason === "owner") r.owner = true;
    } else if (ev.kind === "MainObserved") {
      const p = JSON.parse(ev.payload as string) as EventPayloads["MainObserved"];
      r.green = p.ci === "pass" ? p.main_sha : null;
    } else {
      const main = (JSON.parse(ev.payload as string) as EventPayloads["Resumed"]).main;
      if (main === undefined) r.owner = false;
      else {
        if (r.owner) fail(seed, step, "OnlyOwner", `event ${seq} resumed the factory by itself on ${main} after the owner's halt`);
        if (main !== r.green) fail(seed, step, "OnGreen", `event ${seq} resumed the factory by itself on ${main}, main last read green on ${r.green}`);
      }
    }
  }
  const last = db.exec("SELECT MAX(seq) AS seq FROM events")[0]?.seq;
  if (typeof last === "number") r.seq = last;
  const f = db.exec("SELECT halted, halt_reason, halt_seq, baseline, baseline_sha, main_sha FROM factory WHERE id = 1")[0]!;
  if (f.halted === 1 && f.halt_reason === "baseline" && f.baseline === "green" && f.main_sha !== null && f.baseline_sha === f.main_sha) {
    fail(seed, step, "GreenEnds", `the factory stands halted for the reason baseline (seq ${f.halt_seq}) with main read green on ${f.main_sha}`);
  }
}

// SeatsMerge (T324): a merged diff has, for each seat required when its merge was called, a review of that seat that
// approved this very diff under the ticket's approval then. By the log and the jobs, not the ticket's rev_yes; and an
// approval only as the reviewer itself gave it (`acceptedApprovals`: the job, and the diff of the head it approved), not as
// the job says, so that a clean branch update keeps the diff and moves the head (T399).
function checkSeats(seed: number, step: number, db: Sql, github: SimGitHub, m: MergedTreeRecord): void {
  const called = db.exec(
    `SELECT seq, json_extract(ticket_after, '$.approval_no') AS approval_no FROM events
      WHERE ticket_id = ? AND rejected IS NULL AND EXISTS (SELECT 1 FROM json_each(actions) WHERE value = 'RequestMerge')
      ORDER BY seq DESC LIMIT 1`,
    [m.ticket_id],
  )[0];
  if (called === undefined) fail(seed, step, "SeatsMerge", `PR #${m.pr_number} (T${m.ticket_id}) merged with no RequestMerge in its log`);
  const set = db.exec("SELECT payload FROM events WHERE kind = 'SeatsSet' AND rejected IS NULL AND seq < ? ORDER BY seq DESC LIMIT 1", [called.seq!])[0];
  const seats = set === undefined ? ["claude"] : (JSON.parse(set.payload as string) as EventPayloads["SeatsSet"]).seats;
  const approved = db.exec(
    "SELECT id, seat FROM jobs WHERE ticket_id = ? AND kind = 'review' AND approval_no = ?",
    [m.ticket_id, called.approval_no!],
  ).filter((j) => github.acceptedApprovals.some((a) => a.job === j.id && a.diff_fp === m.diff_fp)).map((j) => j.seat as string);
  const missing = seats.filter((s) => !approved.includes(s));
  if (missing.length > 0) {
    fail(seed, step, "SeatsMerge", `PR #${m.pr_number} (T${m.ticket_id}) merged a diff no review of ${missing.join(", ")} approved under approval ${called.approval_no}, of seats ${seats.join(", ")} (event ${called.seq})`);
  }
}

// DoorPasses (#406): the machine approves a fix only after its window, on two required checkers' passes and no veto, by
// what the checkers themselves were answered (door.ts), not by the server's rows.
function checkApproval(seed: number, step: number, seq: number, ts: number, proposal: number, door: SimDoor | null): void {
  const x = door?.asked.get(proposal);
  if (x === undefined) fail(seed, step, "DoorPasses", `event ${seq} approved proposal ${proposal}, which no doctor made`);
  if (x.passed.size < PASSES || x.vetoed || ts < x.at + WINDOW_MS) {
    fail(seed, step, "DoorPasses", `event ${seq} approved proposal ${proposal} with ${x.passed.size} required passes, vetoed=${x.vetoed}, ${ts - x.at} ms after it was made`);
  }
}

// What must hold before a run is at rest, beyond its tickets and effects (design §12: nothing fails
// silently): every failed effect has its effect-failed fault, and every open fault reached the channel.
// The drain waits for both (world.ts); null when they hold.
export function unalerted(db: Sql, alerts: ReadonlyMap<number, number>): [invariant: string, detail: string] | null {
  const faults = Object.values(byId<FaultRow>(db, "faults"));
  for (const e of db.exec("SELECT id, kind, created_seq, result_seq FROM effects WHERE state = 'failed' ORDER BY id")) {
    const subject = e.kind === "Notify" ? "effect:Notify" : `effect:${e.id}`;
    const since = (e.result_seq ?? e.created_seq) as number;
    // A channel that is down raises one fault: a failed Notify is covered by one still open.
    if (!faults.some((f) => f.class === "effect-failed" && f.subject === subject && (f.raised_seq > since || f.resolved_seq === null))) {
      return ["Faulted", `effect ${e.id} (${e.kind}) failed and no effect-failed fault was raised for it`];
    }
  }
  const silent = faults.find((f) => f.acked_seq === null && f.resolved_seq === null && (alerts.get(f.id) ?? 0) === 0);
  return silent === undefined ? null : ["Alerted", `fault ${silent.id} (${silent.class} ${silent.subject}) is open and never reached the channel`];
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
  rebuild?: RebuildChecker,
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

  // 3) Rebuild from event log produces identical tables, plus event-log checks (budgets, queue order, effect answer dedup).
  (rebuild ?? new RebuildChecker(env, schema, initialFactory)).verify(seed, -1, db, true);
}

// Incrementally replays `events` into a shadow DB and compares every table against `db`.
// Unlogged columns are applied inside a rolled-back SAVEPOINT so each check is identical
// to a fresh rebuild from seq 1, without O(restarts * events) replay cost.
export class RebuildChecker {
  private readonly env: Env;
  private readonly fresh: Sql;
  private lastSeq = 0;
  private readonly seenEffectAnswers = new Set<string>();

  constructor(env: Env, schema: string, initialFactory: FactoryRow) {
    this.env = env;
    this.fresh = cachedSql(new DatabaseSync(":memory:"));
    init(this.fresh, schema, initialFactory);
  }

  verify(seed: number, step: number, db: Sql, checkLog = false): void {
    const rows = db.exec(
      "SELECT seq, ts, kind, actor, ticket_id, dedup, payload, actions, rejected, config_hash FROM events WHERE seq > ? ORDER BY seq",
      [this.lastSeq],
    ) as unknown as LoggedEventRow[];
    for (const row of rows) {
      if (checkLog) {
        // E2: every MergeAnswered / BranchAnswered event carries its effect:<id> dedup key, at most once per effect.
        if (row.kind === "MergeAnswered" || row.kind === "BranchAnswered") {
          if (row.dedup === null || !/^effect:\d+$/.test(row.dedup)) {
            fail(seed, step, "EffectAnswerDedup", `event ${row.seq} (${row.kind}) has missing/invalid dedup key: ${String(row.dedup)}`);
          }
          if (this.seenEffectAnswers.has(row.dedup)) {
            fail(seed, step, "EffectAnswerDedup", `event ${row.seq} (${row.kind}) duplicates answer for ${row.dedup}`);
          }
          this.seenEffectAnswers.add(row.dedup);
        }
        if (row.rejected === null) {
          this.fresh.exec("UPDATE factory SET config_hash = ? WHERE id = 1", [row.config_hash]);
          const queuedBefore = Object.values(byId<TicketRow>(this.fresh, "tickets", "phase = 'queued'"));
          const e = { ts: row.ts, actor: row.actor, ticket_id: row.ticket_id, dedup: row.dedup, kind: row.kind, payload: JSON.parse(row.payload) } as Incoming;
          const { trace } = preview(this.fresh, this.env, e);
          checkErrorCharged(seed, row.seq, e, trace);
          for (const a of trace) {
            checkBudget(seed, row.seq, a);
            if (a.spec === "Ticket" && a.action === "SlotGrant" && a.ticket !== null) {
              const grantedSeq = a.before.ticket?.queued_seq ?? null;
              const earlier = queuedBefore.find(
                (q) =>
                  q.id !== a.ticket &&
                  q.queued_seq !== null &&
                  grantedSeq !== null &&
                  q.queued_seq < grantedSeq &&
                  q.pr === "open" &&
                  q.ci === "pass" &&
                  a.before.factory.seats.every((r) => q.rev_yes.includes(r)) &&
                  (!q.owner_lane || q.owner_ok),
              );
              if (earlier !== undefined) {
                fail(
                  seed,
                  step,
                  "QueueOrder",
                  `event ${row.seq} SlotGrant gave slot to T${a.ticket} (queued_seq=${grantedSeq}) ahead of T${earlier.id} (queued_seq=${earlier.queued_seq})`,
                );
              }
            }
          }
        }
      }
      replayLoggedEvents(this.fresh, this.env, [row]);
      this.lastSeq = row.seq;
    }
    const saved = readUnlogged(this.fresh);
    try {
      applyUnlogged(this.fresh, readUnlogged(db));
      const expected = dumpTables(db);
      const actual = dumpTables(this.fresh);
      if (actual !== expected) {
        for (const t of TABLES) {
          const a = JSON.stringify(this.fresh.exec(`SELECT * FROM ${t} ORDER BY rowid`));
          const b = JSON.stringify(db.exec(`SELECT * FROM ${t} ORDER BY rowid`));
          if (a !== b) {
            fail(
              seed,
              step,
              "RebuildIdentical",
              `table ${t} differs after rebuild:\nactual:   ${a.slice(0, 400)}\nexpected: ${b.slice(0, 400)}`,
            );
          }
        }
        fail(seed, step, "RebuildIdentical", "tables differ after rebuild");
      }
    } finally {
      applyUnlogged(this.fresh, saved);
    }
  }
}

// The export and its restore (issue #192), at every restart and at the end of a run. An export
// cut short at a random write, as a restart mid-export leaves it, still restores the snapshot
// before it, whole; a complete one restores to the live tables, every row and the id counters;
// and the run's first snapshot, with the events after it replayed, gives the live end state.
export class SnapshotChecker {
  private readonly bucket = new MemoryBucket();
  private readonly rng: Rng; // its own: the run's draws are not moved by these checks
  private published: string | null = null;
  private first: { readonly db: Sql; readonly seq: number } | null = null;
  private readonly env: Env;
  private readonly schema: string;
  private readonly size: number;

  constructor(env: Env, schema: string, seed: number, size = 7) {
    this.env = env;
    this.schema = schema;
    this.size = size;
    this.rng = new Rng(seed ^ 0x192192);
  }

  private async restored(seed: number, step: number): Promise<{ db: Sql; seq: number }> {
    const db = cachedSql(new DatabaseSync(":memory:"));
    try {
      return { db, seq: (await restoreSnapshot(this.bucket, db, this.schema)).seq };
    } catch (err) {
      return fail(seed, step, "SnapshotRestore", `the restore refused: ${(err as Error).message}`);
    }
  }

  async verify(seed: number, step: number, db: Sql, now: number): Promise<void> {
    // A restart mid-export, at one restart in four: the export cut short after a random number of writes.
    const from = this.bucket.puts.length;
    const cut = this.published !== null && this.rng.bool(0.25) && await (async () => {
      this.bucket.failAfter = from + this.bucket.deletes.length + this.rng.int(12);
      return exportSnapshot(db, this.bucket, now, this.size).then(() => false, () => true).finally(() => (this.bucket.failAfter = Infinity));
    })();
    if (cut && this.published !== null) {
      const live = this.bucket.puts.slice(from).includes(MANIFEST_KEY) ? dumpAll(db) : this.published;
      if (dumpAll((await this.restored(seed, step)).db) !== live) fail(seed, step, "SnapshotRestore", "an export cut short left no whole snapshot to restore");
    }
    await exportSnapshot(db, this.bucket, now, this.size).catch((err: Error) => fail(seed, step, "SnapshotExport", `the export failed: ${err.message}`));
    const back = await this.restored(seed, step);
    this.published = dumpAll(db);
    if (dumpAll(back.db) !== this.published) fail(seed, step, "SnapshotRestore", `the restore differs from the live tables at seq ${back.seq}`);
    this.first ??= back;
  }

  async end(seed: number, db: Sql, now: number): Promise<void> {
    await this.verify(seed, -1, db, now);
    // The object's storage lost: an export from an empty database refuses, and the backup stays whole.
    const wiped = cachedSql(new DatabaseSync(":memory:"));
    init(wiped, this.schema, factoryRow(db));
    const kept = JSON.stringify([...this.bucket.objects]);
    const refused = await exportSnapshot(wiped, this.bucket, now, this.size).then(() => null, (err: Error) => err.name);
    if (refused !== "ForeignHistory" || JSON.stringify([...this.bucket.objects]) !== kept) fail(seed, -1, "SnapshotForeign", `an export from an empty database was not refused (${String(refused)}), or changed the bucket`);
    if (dumpAll((await this.restored(seed, -1)).db) !== this.published) fail(seed, -1, "SnapshotForeign", "the backup does not restore whole after an export from an empty database");
    // The import (server/import.ts) into that empty factory: a restart at a random piece leaves it
    // empty; then it gives the backup, its running effects pending, and Halted through `step`.
    const empty = dumpAll(wiped);
    const ctx = { recovery: { factoryRefs: async () => [], openAlerts: async () => [] }, db: wiped, env: this.env, schema: this.schema, config_hash: factoryRow(db).config_hash, bucket: this.bucket };
    const m = JSON.parse((await this.bucket.get(MANIFEST_KEY))!) as Manifest;
    const confirm = importPhrase(this.env.config.repo.name, "", m);
    const cut = this.rng.int(m.chunks.length + 1) - 1;
    const restart = await importHistory({ ...ctx, fail: (i) => { if (i === cut) throw new Error("restart"); } }, "owner:cli", "", confirm, now).then(() => null, (err: Error) => err.message);
    dropCopies(wiped); // the object's start
    if (restart === null || dumpAll(wiped) !== empty) fail(seed, -1, "SnapshotImport", `an import cut at piece ${cut} did not leave the factory empty (${String(restart)})`);
    const done = await importHistory(ctx, "owner:cli", "", confirm, now).catch((err: Error) => fail(seed, -1, "SnapshotImport", `the import refused: ${err.message}`));
    const { db: want } = await this.restored(seed, -1);
    want.exec("UPDATE effects SET state = 'pending' WHERE state = 'running'");
    apply(want, this.env, { ts: now, actor: "owner:cli", ticket_id: null, dedup: null, kind: "Halted", payload: { reason: "owner", note: restoredNote("", m) } });
    if (done.seq !== m.seq + 1 || dumpAll(wiped) !== dumpAll(want)) fail(seed, -1, "SnapshotImport", "the import differs from the backup and its Halted event");
    const { db: from, seq } = this.first!;
    const tail = db.exec("SELECT * FROM events WHERE seq > ? ORDER BY seq", [seq]) as unknown as LoggedEventRow[];
    replayLoggedEvents(from, this.env, tail);
    applyUnlogged(from, readUnlogged(db));
    if (dumpAll(from) !== dumpAll(db)) fail(seed, -1, "SnapshotTail", `the snapshot at seq ${seq} and the ${tail.length} events after it do not give the live end state`);
  }
}

// BudgetCharged (design §12, spec Rework and EnvRetry): each rework and each environment retry is
// charged one, or parks the ticket when its budget is spent; Approve starts both again; nothing else
// changes them. `UpdateBranch` reworks only on a conflict, and else costs an environment retry only after a CI error.
const WORK = new Set(["BuildFail", "CiBlame"]);
const ENV = new Set(["BuildEnvFail", "ReviewEnvFail", "CiEnv", "UpdateError", "MergeError"]);
function checkBudget(seed: number, seq: number, a: Applied): void {
  if (a.spec !== "Ticket" || a.ticket === null) return;
  const b = a.before.ticket!;
  const t = a.after.ticket!;
  const say = (what: string) => fail(seed, -1, "BudgetCharged",
    `event ${seq} ${a.action} on T${a.ticket} ${what}: work ${b.work_used}->${t.work_used}/${b.max_work}, env ${b.env_used}->${t.env_used}/${b.max_env}, phase ${b.phase}->${t.phase}`);
  if (a.action === "Approve" || a.action === "MachineRetry") {
    if (t.work_used !== 0 || t.env_used !== 0) say("did not start the budgets again");
    return;
  }
  const work = WORK.has(a.action) || (a.action === "BuildNoChange" && b.pr !== "open") ||
    (a.action === "ReviewChanges" && b.rev_fresh.includes(a.args[0] as Seat)) || (a.action === "UpdateBranch" && a.args[0] === "conflict");
  const env = ENV.has(a.action) || (a.action === "UpdateBranch" && a.args[0] !== "conflict" && b.ci === "error");
  const charged = (used: "work_used" | "env_used", max: "max_work" | "max_env", on: boolean): boolean =>
    !on ? t[used] === b[used] : b[used] < b[max] ? t[used] === b[used] + 1 && t.phase !== "parked" : t[used] === b[used] && t.phase === "parked";
  if (!charged("work_used", "max_work", work) || !charged("env_used", "max_env", env)) {
    say(work || env ? "was not charged one" : "changed a budget");
  }
}

// ErrorCharged (#303): a branch update made after a CI error costs an environment retry, whatever the actions its
// answer becomes. checkBudget judges each action alone, and OtherPush, which a changed diff becomes, is free: the
// spec bounds it as someone else's push, so neither it nor conformance can see the factory's own update taken for one.
function checkErrorCharged(seed: number, seq: number, e: Incoming, trace: readonly Applied[]): void {
  if (e.kind !== "BranchAnswered" || e.payload.outcome !== "updated") return;
  const mine = trace.filter((a): a is Extract<Applied, { spec: "Ticket" }> => a.spec === "Ticket" && a.ticket === e.payload.ticket);
  const b = mine[0]?.before;
  // As the new head replaces the errored one: CI may already have ended on it too, and that is charged by its own action.
  const t = (mine.find((a) => a.after.ticket!.ci !== "error") ?? mine.at(-1))?.after.ticket;
  if (b?.ticket == null || t == null || b.factory.halted || b.ticket.phase !== "ci" || b.ticket.ci !== "error") return;
  if (t.env_used !== b.ticket.env_used + 1) {
    fail(seed, -1, "ErrorCharged", `event ${seq} updated T${t.id} after a CI error (${mine.map((a) => a.action).join(", ")}): env ${b.ticket.env_used}->${t.env_used}/${t.max_env}`);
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

