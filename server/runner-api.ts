// The runner's door: lease, heartbeat and report, each a POST with the runner's
// credential as `Authorization: Bearer <credential>`. The server keeps only the
// credential's SHA-256, on the runner's row and in its RunnerRegistered event. The
// answers are the ones runner/replies.ts parses, and nothing else.
//
// A lease or a report is an event, and `step` takes or refuses it. This file finds the
// facts an event needs (main's head, a GitHub token, a reading of the PR, the diff's
// lines) and asks `step` before it spends a GitHub token on a lease.
//
// Config mismatch (§7.2 decision, #68): detected here on `POST /runner/lease` rather
// than as a report outcome, so a mismatched runner never receives a lease, never mints
// a GitHub token, and never spends an environment retry. When `config_hash` differs from
// `factory.config_hash`, the server answers 409 and raises a `config-mismatch` fault
// naming both hashes (resolved when the runner reconnects with the matching hash, or
// acknowledged). When a queued job carries a different `inputs.config_hash`, it is not
// leased to that runner and a `config-mismatch` fault is raised on `J<id>` naming both.
import { FINDINGS_MAX } from "../core/outside.ts";
import type {
  BuildResult, ChangedFile, EventPayloads, EventRejection, Expect, FaultId, Hash, HeartbeatReply, JobId, JobRow, Json, LeaseGrant,
  Observation, ReportReply, ReportRefusal, ReportRequest, ReviewResult, RunnerId, RunnerRow, Sha, TicketId, TicketRow, Ts,
} from "../core/types.ts";
import { BUILD_FAILED_STEPS, REVIEW_FAILED_STEPS, RUNNER_PROTOCOL, VERDICTS } from "../core/types.ts";
import { isSealedLeak, mayTake, takesJobs } from "../core/step.ts";
import { WORK_DROPPED, isWork, workOr } from "../core/work.ts";
import { readOrder, waitsFor } from "./after.ts";
import { bearer, sameText, sha256Hex } from "./auth.ts";
import type { Factory } from "./do.ts";
import { asks, missingAt, missingOf, retryAfter } from "./expects.ts";
import { missingDetail } from "./faults.ts";
import { count, flag, json, list, maybe, noContent, objectBody, oneOf, positive, shaped, text } from "./http.ts";
import { logError } from "./log.ts";
import { prObserved } from "./observer.ts";
import type { Sql, SqlRow } from "./sql.ts";
import { byId, factoryRow, preview, row, type Incoming } from "./store.ts";

// A lease request waits this long for work before it is answered 204.
export const LEASE_WAIT_MS = 25_000;
export const LEASE_ANSWER_MS = 35_000;
// A heartbeat hands over a fresh GitHub token when the runner's is this close to expiring.
export const REFRESH_MS = 600_000;

// The answer to a refused report. `step` refuses a report it cannot take as `invalid`
// too, and so is one whose transition broke an invariant and was rolled back: the
// factory has halted, the dedup key holds that answer, and resending cannot change it.
// The runner drops the work, and its lease expires.
const REFUSAL: Record<EventRejection, ReportRefusal> = {
  "stale-token": "stale-token", invalid: "invalid", "not-enabled": "invalid", duplicate: "duplicate", invariant: "invalid",
};
const reply = (rejected: EventRejection | null): ReportReply =>
  rejected === null ? { accepted: true } : { accepted: false, reason: REFUSAL[rejected] };

// The longest note a report may carry: a little above the runner's own NOTE_MAX (runner/agent.ts).
export const NOTE_LIMIT = 2_500;
const note = maybe((v) => typeof v === "string" && v.length <= NOTE_LIMIT);
export const FINDING_TEXT_LIMIT = 2_500; // a little above the runner's own (runner/job.ts)
export const FINDING_PATH_LIMIT = 4_096;
const within = (limit: number) => (v: unknown) => typeof v === "string" && v.length <= limit;
const finding = shaped({ path: within(FINDING_PATH_LIMIT), line: maybe(positive), text: within(FINDING_TEXT_LIMIT) });
const findings = (v: unknown) => list(finding)(v) && (v as unknown[]).length <= FINDINGS_MAX;
const usage = maybe(shaped({ input: count, output: count, cache_read: count, cache_write: count, turns: count }));
const sha40 = (v: unknown) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
// `leak` is required, and when `true` the result must be sealed (design §3.7). A build's `base` may be left out by an older runner,
// and either's `work` by an older runner, the Devin adapter and a leak (T359). A `work` is one that passes, or the word
// `settledWork` put in place of one that did not (T367).
const work = (v: unknown) => v === WORK_DROPPED || isWork(v);
const result = (v: unknown) =>
  (shaped(
    {
      pushed: maybe(text), pr_number: maybe(positive), failed_step: maybe(oneOf(BUILD_FAILED_STEPS)), note, usage, leak: flag,
      base: maybe(sha40), work,
    },
    ["base", "work"],
  )(v) ||
    shaped({
      sha: text, verdict: maybe(oneOf(VERDICTS)), findings,
      failed_step: maybe(oneOf(REVIEW_FAILED_STEPS)), note, usage, leak: flag, work,
    }, ["work"])(v)) && isSealedLeak(v as BuildResult | ReviewResult);
// A report's `work` that does not pass is dropped, and the word marks where it was (T367): `work` only tells of the job,
// and must never cost the result it came with, as when the runner knows a word for a command the server does not yet.
// What did not pass is never stored, printed or answered. A result without `work` is left as it is.
function settledWork(body: Record<string, unknown>): Record<string, unknown> {
  const r = body.result;
  if (typeof r !== "object" || r === null || Array.isArray(r) || !Object.hasOwn(r, "work")) return body;
  return { ...body, result: { ...r, work: workOr((r as Record<string, unknown>).work) } };
}
const nonEmpty = (v: unknown) => typeof v === "string" && v !== "";
const BODIES = {
  "/runner/lease": shaped(
    { limited: flag, config_hash: nonEmpty, version: maybe(sha40), protocol: positive, old_image: flag },
    ["version", "protocol", "old_image"],
  ),
  "/runner/heartbeat": shaped({ job: positive, token: positive }),
  "/runner/report": shaped({ job: positive, token: positive, result }),
} as const;

// Main as the live lease (job, token) named it to its runner. Only a taken event has a job_id, and
// it is filed under the job's ticket (store.ts `subject`): the ticket's index finds it.
export function leasedMain(db: Sql, ticket: TicketId, job: JobId, token: number): Sha | null {
  const e = db.exec(
    "SELECT payload FROM events WHERE ticket_id = ? AND kind = 'LeaseGranted' AND job_id = ? AND json_extract(payload, '$.token') = ?",
    [ticket, job, token],
  )[0]!;
  return (JSON.parse(e.payload as string) as EventPayloads["LeaseGranted"]).main_sha;
}

// The runner whose credential this is, comparing against every runner's hash in full.
export async function keyRunner(db: Sql, req: Request): Promise<RunnerRow | null> {
  const credential = bearer(req);
  if (credential === null) return null;
  const hash = await sha256Hex(credential);
  let found: RunnerRow | null = null;
  for (const r of Object.values(byId<RunnerRow>(db, "runners"))) if (sameText(r.token_hash, hash)) found = r;
  return found;
}

// What is known of a queued job's expects of main (server/expects.ts), on the main they are read at: being read, found
// right, or unread for a failure, until when the job waits before they are read again. `failures` counts the readings
// in a row that failed, which the next wait doubles with (`retryAfter`).
type Look =
  | { readonly state: "fits"; readonly main: Sha }
  | { readonly state: "reading"; readonly main: Sha; readonly failures: number }
  | { readonly state: "unread"; readonly main: Sha; readonly until: Ts; readonly failures: number };

export class RunnerApi {
  private readonly f: Factory;
  // The expiry of the GitHub token each live lease token was last given (`forgetEnded`).
  // Lost on a restart, after which the next heartbeat hands over a fresh one.
  readonly expires = new Map<number, Ts>();
  // Each queued job's look at what its ticket expects of main, until the job leaves the line. Lost on a restart, after
  // which the files are read again.
  private readonly looks = new Map<JobId, Look>();
  private readings = 0; // the readings of expects that have ended

  constructor(f: Factory) {
    this.f = f;
  }

  private now(): Ts {
    return this.f.x.clock.now();
  }

  async handle(req: Request): Promise<Response> {
    const by = this.now() + LEASE_ANSWER_MS;
    const path = new URL(req.url).pathname;
    if (req.method !== "POST" || !Object.hasOwn(BODIES, path)) return json(404, { error: "no such runner call" });
    const r = await keyRunner(this.f.x.db, req);
    if (r === null) return json(401, { error: "not a runner" });
    // Before any effect: a key that takes no job (#406) leaves no trace here.
    if (!takesJobs(r)) return json(403, { error: "this key may not review or build" });
    this.forgetEnded();
    const sent = await objectBody(req);
    if (sent instanceof Response) return sent;
    const body = path === "/runner/report" ? settledWork(sent) : sent;
    if (!BODIES[path as keyof typeof BODIES](body)) return json(400, { error: "body does not have this call's fields" });
    if (path === "/runner/lease") {
      return this.lease(
        r,
        body.limited as boolean,
        body.config_hash as Hash,
        body.version as string | null | undefined,
        body.protocol as number | undefined,
        body.old_image === true,
        by,
      );
    }
    if (path === "/runner/heartbeat") return json(200, await this.heartbeat(r, body.job as JobId, body.token as number));
    const reportReq = body as unknown as ReportRequest;
    if (reportReq.result.leak) {
      const job = row<JobRow>(this.f.x.db, "jobs", reportReq.job);
      if (job !== undefined && job.state === "leased" && job.token === reportReq.token) {
        const ok = "pushed" in reportReq.result
          ? job.kind === "build" && reportReq.result.pr_number === job.inputs.pr_number
          : job.kind === "review" && reportReq.result.sha === job.head_at_lease;
        if (!ok) return json(400, { error: "body does not have this call's fields" });
      }
    }
    return json(200, await this.report(r, reportReq));
  }

  // Drops the expiry of every lease that has ended, however it ended (reported, expired,
  // cancelled): the map holds at most the live leases and those ended since the last call.
  private forgetEnded(): void {
    const live = new Set(this.f.x.db.exec("SELECT token FROM jobs WHERE state = 'leased'").map((r) => r.token as number));
    for (const token of this.expires.keys()) if (!live.has(token)) this.expires.delete(token);
  }

  private event(runner: RunnerId, dedup: string | null, e: Omit<Incoming, "ts" | "actor" | "ticket_id" | "dedup">): Incoming {
    return { ts: this.now(), actor: `runner:${runner}`, ticket_id: null, dedup, ...e } as Incoming;
  }

  // ------------------------------------------------------------ lease

  private openMismatches(subject: string): SqlRow[] {
    return this.f.x.db.exec(
      "SELECT id FROM faults WHERE class = 'config-mismatch' AND subject = ? AND resolved_seq IS NULL",
      [subject],
    );
  }

  private async raiseMismatch(runner: RunnerId, subject: string, detail: { [key: string]: Json }): Promise<void> {
    const open = this.openMismatches(subject);
    if (open.length > 0) return;
    await this.f.submit(this.event(runner, null, { kind: "FaultRaised", payload: { class: "config-mismatch", subject, detail } }));
  }

  private async resolveMismatch(runner: RunnerId, subject: string): Promise<void> {
    const open = this.openMismatches(subject);
    for (const f of open) {
      await this.f.submit(this.event(runner, null, { kind: "FaultResolved", payload: { fault: f.id as FaultId } }));
    }
  }

  private async lease(
    r: RunnerRow,
    limited: boolean,
    configHash: Hash,
    version: string | null | undefined,
    protocol: number | undefined,
    oldImage: boolean,
    by: Ts,
  ): Promise<Response> {
    this.f.seen(r.id, version);
    // Only a change of the flag is an event (`step` refuses the same flag twice): an idle poll writes and loads nothing.
    if (row<RunnerRow>(this.f.x.db, "runners", r.id)!.limited !== limited) await this.f.submit(this.event(r.id, null, { kind: limited ? "RunnerLimited" : "RunnerRecovered", payload: { runner: r.id } }));
    if (r.enabled) {
      if (protocol !== RUNNER_PROTOCOL) {
        const detail = {
          runner: r.id,
          reason: "protocol-mismatch",
          runner_protocol: protocol ?? null,
          server_protocol: RUNNER_PROTOCOL,
          runner_version: version ?? null,
          server_commit: this.f.commit,
        };
        await this.raiseMismatch(r.id, `R${r.id}`, detail);
        return json(409, { error: "runner protocol mismatch", ...detail });
      }
      const serverHash = this.f.config_hash;
      if (configHash !== serverHash) {
        await this.raiseMismatch(r.id, `R${r.id}`, { runner: r.id, runner_config_hash: configHash, server_config_hash: serverHash });
        return json(409, { error: "config_hash mismatch", runner_config_hash: configHash, server_config_hash: serverHash });
      }
      await this.resolveMismatch(r.id, `R${r.id}`);
      const subject = `image:R${r.id}`;
      if (oldImage) await this.raiseMismatch(r.id, subject, { runner: r.id, reason: "old-image" });
      else await this.resolveMismatch(r.id, subject);
    }
    if (limited) return noContent();
    const until = this.now() + LEASE_WAIT_MS;
    for (;;) {
      const ended = this.readings;
      const grant = await this.grant(r.id, configHash, by);
      if (grant !== null) return json(200, grant);
      if (this.now() >= until) return noContent();
      // A reading that ended after the look at the line, before this wait, woke no one: the line is looked at again.
      if (this.readings === ended) await this.f.changed(until);
    }
  }

  private leaseEvent(job: JobRow, runner: RunnerId): Incoming {
    const { db } = this.f.x;
    const head = row<TicketRow>(db, "tickets", job.ticket_id)!.head_sha;
    const { next_token: token, main_sha } = factoryRow(db);
    return this.event(runner, null, { kind: "LeaseGranted", payload: { job: job.id, runner, token, head_at_lease: head, main_sha } });
  }

  // The oldest queued review, else the oldest queued build, that `step` would lease
  // to this runner now. A job it may not take (#337) is passed over first: `step` refuses it
  // anyway (the preview below), so this filter only saves the preview and states the order. Reviews first: a review is short, and its ticket is one step
  // from the queue. The GitHub token is made before the lease is, so a failure to
  // make one spends no lease. A job another runner's unseen push may stand behind waits for a reading of its PR (T348).
  // A job whose ticket expects something of main is leased only on a main found to have it (`fits`), and main is
  // compared again once the token is made.
  private async grant(runner: RunnerId, configHash: Hash, by: Ts): Promise<LeaseGrant | null> {
    const { db, env, github } = this.f.x;
    if (factoryRow(db).main_sha === null) return null; // a grant names main's head: none before main is first read
    const me = row<RunnerRow>(db, "runners", runner)!;
    // The queued jobs' tickets by one read, and the tickets that name others with those they name by `readOrder`, once for
    // the whole request: a build that waits for other tickets is passed over unpreviewed, as `step` refuses it (T375).
    const tickets = byId<TicketRow>(db, "tickets", "id IN (SELECT ticket_id FROM jobs WHERE state = 'queued')");
    const order = readOrder(db);
    const inLine = byId<JobRow>(db, "jobs", "state = 'queued'");
    for (const id of this.looks.keys()) if (inLine[id] === undefined) this.looks.delete(id);
    const queued = Object.values(inLine)
      .filter((j) => mayTake(me, j, tickets[j.ticket_id]!) && waitsFor(order, j.ticket_id).length === 0);
    queued.sort((a, b) => (a.kind === b.kind ? a.created_seq - b.created_seq : a.kind === "review" ? -1 : 1));
    let job: JobRow | undefined;
    for (const j of queued) {
      if (preview(db, env, this.leaseEvent(j, runner)).rejected !== null) continue;
      if (j.inputs.config_hash !== configHash) {
        await this.raiseMismatch(runner, `J${j.id}`, {
          job: j.id, runner, runner_config_hash: configHash, job_config_hash: j.inputs.config_hash,
        });
        continue;
      }
      if (this.f.owesReading(j.ticket_id, runner)) {
        await this.f.readPr(j.ticket_id);
        if (this.now() > by) return null;
        if (this.f.owesReading(j.ticket_id, runner)) continue;
      }
      if (!this.fits(j)) continue;
      job = j;
      break;
    }
    if (job === undefined) return null;
    const grant = await github.mintToken(job.kind);
    // The token, the head and main as they are now: the job may have gone, or main moved, while the token was made.
    const e = this.leaseEvent(job, runner);
    const main = (e.payload as EventPayloads["LeaseGranted"]).main_sha;
    if (!this.fitsOn(job, main)) return this.grant(runner, configHash, by);
    if ((await this.f.submit(e)).rejected !== null) return this.grant(runner, configHash, by);
    const j = row<JobRow>(db, "jobs", job.id)!;
    this.expires.set(j.token!, grant.expires);
    return {
      job: j.id, token: j.token!, kind: j.kind, inputs: j.inputs, head_at_lease: j.head_at_lease,
      main_sha: (e.payload as EventPayloads["LeaseGranted"]).main_sha!, github: grant, heartbeat_s: env.config.timers.heartbeat_s,
    };
  }

  // ------------------------------------------------------------ what a ticket expects of main

  // Whether the queued job may be leased on main as it is now: its ticket expects nothing of main, or main was found to
  // have it. Else the files are read beside the requests, once however many ask, and the job is passed over until the
  // reading ends; one that failed is read again `retryAfter` the failures in a row later. With no way to read files,
  // nothing is looked at.
  private fits(j: JobRow): boolean {
    const { db, files } = this.f.x;
    const t = row<TicketRow>(db, "tickets", j.ticket_id)!;
    const expects = asks(j, t);
    if (expects.length === 0 || files === undefined) return true;
    const main = factoryRow(db).main_sha!;
    const look = this.looks.get(j.id);
    if (look?.state === "fits" && look.main === main) return true;
    if (look?.state === "reading" || (look?.state === "unread" && this.now() < look.until)) return false;
    const failures = look?.state === "unread" ? look.failures : 0;
    this.looks.set(j.id, { state: "reading", main, failures });
    this.f.aside(() => this.read(j, t.id, main, expects, failures));
    return false;
  }

  // Whether the chosen job may still be leased on `main`, the main its lease names.
  private fitsOn(j: JobRow, main: Sha | null): boolean {
    const t = row<TicketRow>(this.f.x.db, "tickets", j.ticket_id)!;
    if (asks(j, t).length === 0 || this.f.x.files === undefined) return true;
    const look = this.looks.get(j.id);
    return look?.state === "fits" && look.main === main;
  }

  // Reads the files `expects` names at `main`. All there: the job is right on that main. Something missing: the server
  // stops the ticket, if the job is still in line and main has not moved, and the owner's alarm is raised at once;
  // otherwise it is read again at the next look. A reading that fails is no missing file: the job waits, longer for each
  // of the `failures` before it in a row.
  private async read(j: JobRow, ticket: TicketId, main: Sha, expects: readonly Expect[], failures: number): Promise<void> {
    const { db, files } = this.f.x;
    let missing: Expect[];
    try {
      missing = await missingAt(files!, main, expects);
    } catch (err) {
      logError("expects", err);
      this.looks.set(j.id, { state: "unread", main, until: this.now() + retryAfter(failures + 1), failures: failures + 1 });
      this.readings += 1;
      return;
    }
    if (missing.length === 0) this.looks.set(j.id, { state: "fits", main });
    else this.looks.delete(j.id);
    this.readings += 1;
    if (missing.length === 0) return;
    const stop = await this.f.submit((): Incoming | null => {
      const inLine = row<JobRow>(db, "jobs", j.id);
      if (inLine?.state !== "queued" || factoryRow(db).main_sha !== main) return null;
      return { ts: this.now(), actor: "server", ticket_id: null, dedup: null, kind: "Stopped", payload: { ticket, missing } };
    });
    if (stop === null || stop.rejected !== null) return;
    await this.f.submit((): Incoming | null => {
      const shown = missingOf(db, row<TicketRow>(db, "tickets", ticket)!);
      const open = db.exec("SELECT 1 FROM faults WHERE class = 'after' AND subject = ? AND resolved_seq IS NULL", [`T${ticket}`]).length > 0;
      if (shown.length === 0 || open) return null;
      return {
        ts: this.now(), actor: "server", ticket_id: null, dedup: null, kind: "FaultRaised",
        payload: { class: "after", subject: `T${ticket}`, detail: missingDetail(ticket, shown) },
      };
    });
  }

  // ------------------------------------------------------------ heartbeat

  private async heartbeat(r: RunnerRow, job: JobId, token: number): Promise<HeartbeatReply> {
    if (!this.f.heartbeat(job, token, r.id)) return { live: false };
    const expires = this.expires.get(token);
    if (expires !== undefined && expires - this.now() > REFRESH_MS) return { live: true, github: null };
    try {
      const github = await this.f.x.github.mintToken(row<JobRow>(this.f.x.db, "jobs", job)!.kind);
      this.expires.set(token, github.expires);
      return { live: true, github };
    } catch {
      return { live: true, github: null }; // the runner's token still works for now: the next heartbeat tries again
    }
  }

  // ------------------------------------------------------------ report

  // A report is keyed by its runner, job and token, so a repeat is answered from the
  // first, and no other runner's report can take its key.
  private async report(r: RunnerRow, req: ReportRequest): Promise<ReportReply> {
    const { db, github } = this.f.x;
    const dedup = `report:${r.id}:${req.job}:${req.token}`;
    const first = db.exec("SELECT rejected FROM events WHERE dedup = ?", [dedup])[0];
    if (first !== undefined) return reply(first.rejected as EventRejection | null);
    const job = row<JobRow>(db, "jobs", req.job);
    // Never store an unverified caller PR number or SHA on a leak report (e.g. a stale report after lease expiry).
    const res = req.result.leak
      ? ("pushed" in req.result
        ? { ...req.result, pr_number: job?.inputs.pr_number ?? null }
        : { ...req.result, sha: job?.head_at_lease ?? "0".repeat(40) })
      : req.result;
    const event = (observation: EventPayloads["JobReported"]["observation"], diff: ChangedFile[] | null) => this.event(r.id, dedup, {
      kind: "JobReported", payload: { job: req.job, token: req.token, runner: r.id, result: res, observation, diff },
    });
    // A report `step` refuses for its token whatever GitHub says reads nothing from GitHub.
    if (preview(db, this.f.x.env, event(null, null)).rejected === "stale-token") return reply((await this.f.submit(event(null, null))).rejected);
    // What GitHub is read for follows the job's kind, not the result's: a result of the other kind is refused unread.
    if (job?.kind === "review" && "verdict" in res) await this.headMoved(job);
    // A build's push comes with a reading of its PR: the ticket's own once it has one, never the one the runner names.
    const own = job?.kind === "build" ? row<TicketRow>(db, "tickets", job.ticket_id) : undefined;
    let observation: EventPayloads["JobReported"]["observation"] = null;
    if (own !== undefined && "pushed" in res && res.pushed !== null && res.pr_number !== null) {
      const read = await github.observePr(own.pr === "open" ? own.pr_number! : res.pr_number);
      observation = read.head_sha !== res.pushed && read.head_sha !== own.head_sha ? { ...read, reviewer: r.id } : read;
    }
    // A review's findings come with the lines of the diff they name: its head against main as the lease named it, not as it is now.
    const main = job?.kind === "review" && "verdict" in res && res.findings.length > 0 ? leasedMain(db, job!.ticket_id, req.job, req.token) : null;
    const diff: ChangedFile[] | null = main !== null && job!.head_at_lease !== null ? await github.changedLines(main, job!.head_at_lease) : null;
    return reply((await this.f.submit(event(observation, diff))).rejected);
  }

  // Before a review's report: a push to its PR not yet seen is made an event first, naming its reviewer (prObserved,
  // T300); after the job, the next reading names its runner, and no job goes to another runner before one (T348).
  // A reading that fails is let go: the report is taken as it would have been. So is one overtaken while it was out
  // by a change of the ticket's head.
  private async headMoved(job: JobRow): Promise<void> {
    const { db, github } = this.f.x;
    const t0 = row<TicketRow>(db, "tickets", job.ticket_id);
    if (t0 === undefined || t0.pr !== "open" || t0.effect_id !== null) return;
    let o: Observation;
    try {
      o = await github.observePr(t0.pr_number!);
    } catch {
      return;
    }
    const t = row<TicketRow>(db, "tickets", job.ticket_id)!;
    if (t.head_sha !== t0.head_sha || o.head_sha === t.head_sha) return;
    await this.f.submit({ ts: this.now(), actor: "github", ticket_id: t.id, dedup: null, kind: "PrObserved", payload: prObserved(db, t, o) });
  }
}
