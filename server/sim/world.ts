// Single-process, network-free, real-time-free deterministic simulation world (issue #17).
// Drives the real Factory, owner(), and RunnerApi against SimGitHub and SimRunners
// on an in-memory SQLite database with a virtual Clock and seeded scheduler.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { WINDOW_MS } from "../../core/door.ts";
import type { AlertPort, Clock } from "../../core/ports.ts";
import { initial } from "../../core/test/fixture.ts";
import type {
  FactoryRow, FaultRow, JobRow, Observation, RunnerId, TicketRow, Ts,
} from "../../core/types.ts";
import { ALARM_MS, Factory } from "../do.ts";
import { signWebhook } from "../github/webhook.ts";
import { owner, type OwnerAuth } from "../owner.ts";
import { webhook as deliver } from "../prod/webhook.ts";
import { DoorApi } from "../door-api.ts";
import { RunnerApi } from "../runner-api.ts";
import { type Sql, type SqlRow, type SqlValue } from "../sql.ts";
import { LIVE_FIX, byId, factoryRow, type Env } from "../store.ts";
import {
  cachedSql, checkEnd, checkStep, fail, countTicketActions, emptyActionCounts, InvariantTracker,
  missingTicketActions, RebuildChecker, REST_PHASES, SnapshotChecker, unalerted, type TicketAction,
} from "./check.ts";
import { SimDoor } from "./door.ts";
import { SimReviewer } from "./reviewer.ts";
import { injected, SimFailure, SimGitHub, type SimPr } from "./github.ts";
import { Rng } from "./rng.ts";
import { SimRunner } from "./runner.ts";
import { STORIES, type Stage, type StoryName, type Told } from "./stories.ts";

const SCHEMA = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const OWNER_TOKEN = "sim-owner-token";
const WEBHOOK_SECRET = "sim-webhook-secret";
const OWNER_TOKEN_HASH = createHash("sha256").update(OWNER_TOKEN).digest("hex");
const OWNER_AUTH: OwnerAuth = {
  access: {
    issuer: "https://sim.cloudflareaccess.com",
    audience: "sim",
    email: "owner@sim.test",
    keys: async () => [],
  },
  token_hash: OWNER_TOKEN_HASH,
};

export class SimClock implements Clock {
  t: Ts;
  constructor(t: Ts = 1_000_000) {
    this.t = t;
  }
  now(): Ts {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

class SimAlerts implements AlertPort {
  private readonly rng: Rng;
  failRate = 0.1;
  injectedKeys: Set<string> = new Set(); // the fake GitHub's, so check.ts sees one record
  readonly sent = new Map<number, number>(); // the channel's own record: alerts it got, by fault
  private issueSeq = 0;

  constructor(rng: Rng) {
    this.rng = rng;
  }

  async notify(fault: FaultRow): Promise<{ issue_number: number }> {
    if (this.failRate > 0 && this.rng.bool(this.failRate)) {
      this.injectedKeys.add(`notify:${fault.id}`);
      throw new SimFailure("sim alerts: failed");
    }
    this.sent.set(fault.id, (this.sent.get(fault.id) ?? 0) + 1);
    return { issue_number: ++this.issueSeq };
  }

  async isClosed(_issue_number: number): Promise<boolean> {
    return false;
  }
}

// The server, told by the world when a lease request starts waiting for work (`changed`), so that the
// world can bring the alarm that ends the wait instead of blocking on it.
class SimFactory extends Factory {
  onWait: ((until: Ts) => void) | null = null;
  override changed(until: Ts): Promise<void> {
    const waiting = super.changed(until); // the wait is registered before this returns
    this.onWait?.(until);
    return waiting;
  }
}

// Wraps Sql with a generation fence so a crashed/restarted Factory's abandoned
// background promises can never mutate SQLite after the restart.
function fencedSql(inner: Sql): { sql: Sql; fence: () => void } {
  let alive = true;
  const check = () => {
    if (!alive) throw new SimFailure("sim: fenced restarted factory");
  };
  const sql: Sql = {
    exec(q: string, p?: readonly SqlValue[]): SqlRow[] {
      check();
      return inner.exec(q, p);
    },
    iterate(q: string, p?: readonly SqlValue[]): Iterable<SqlRow> {
      check();
      return inner.iterate(q, p);
    },
    transaction<V>(fn: () => V): V {
      check();
      return inner.transaction(fn);
    },
  };
  return { sql, fence: () => { alive = false; } };
}

export interface SimStepHandle {
  readonly ownerFetch: (req: Request) => Promise<Response>;
  readonly ownerToken: string;
}

export interface SimOptions {
  steps?: number | undefined;
  drainSteps?: number | undefined;
  onStep?: ((step: number, handle: SimStepHandle) => Promise<void>) | undefined;
  onEnd?: ((db: Sql) => Promise<void>) | undefined; // the end state, after every check
  // #259: every runner's builds fail on the environment in the chaos (a broken factory), so the tripwire pauses them.
  brokenBuilds?: boolean | undefined;
  // #303: every ticket's first PR opens conflicting with main, and gets no CI run. No chaos unless `steps` asks for
  // it: no ticket may end with that conflict unanswered (ConflictAnswered).
  conflictAtOpen?: boolean | undefined;
  // #406: the doctor and the checkers act, and the door is open. By default in one seed of four of a plain run: the rest
  // run as the factory ships, with no such key, and their random sequence is the one they had before the door, which
  // some rare actions need (CiAgain fires in one seed of 1,000).
  door?: boolean | undefined;
  // T322: a reviewer outside, the key of the seat `instinct`, answers at /checker/reviews, and the owner turns its seat on
  // and off. By default in one seed of eight of a plain run (8, 16, …), none with the doctor: its draws are its own, and
  // a seed without it runs as it did.
  outside?: boolean | undefined;
  onPausedPoll?: ((runner: RunnerId) => void) | undefined; // a paused runner's poll, refused
  // T399: one ticket, no chaos, no doctor, the reviewer outside only if the story has both seats. The story is told where
  // the drain begins (stories.ts), and the drain and the end checks follow.
  story?: StoryName | undefined;
}

export interface SeedResult {
  seed: number;
  steps: number;
  events: number;
  restarts: number;
  midEffectRestarts: number;
  mergedByFactory: number;
  actions: Record<TicketAction, number>;
  compare: SimGitHub["compareCounts"];
  webhookReads: number; // webhook asks the alarm took (#209)
  reviews: SimGitHub["reviewCounts"];
}

export interface RunSummary {
  seeds: number;
  startSeed: number;
  totalEvents: number;
  totalRestarts: number;
  totalMidEffectRestarts: number;
  totalMergedByFactory: number;
  actions: Record<TicketAction, number>;
  missingActions: TicketAction[];
  compare: SimGitHub["compareCounts"];
  webhookReads: number;
  reviews: SimGitHub["reviewCounts"];
}

// An error the server threw that no check caught fails the seed as ServerError, at the step it reached.
// Awaits an eligible runner's lease poll (`canPollWork()` held when called).
// If the server makes it wait (e.g. a token-leak pause never lifted after ack, #229),
// advances the fake clock and runs the alarm up to `maxAlarms` times rather than hanging
// Node's event loop. Clears `pendingPostAck` as soon as a lease is granted, and raises
// `PauseLifted` only if an outstanding post-ack check is still unmet at the bound while
// the runner remains eligible with work available.
export async function awaitPollWork<G>(opts: {
  readonly runnerId: RunnerId;
  readonly limited: boolean;
  readonly pendingPostAck: Set<RunnerId>;
  readonly canPollWork: () => boolean;
  readonly setOnWait: (fn: ((until: Ts) => void) | null) => void;
  readonly startPoll: () => Promise<G | null>;
  readonly advanceAndAlarm: (until: Ts) => Promise<void>;
  readonly onFail: (invariant: "PauseLifted" | "LeaseWait", detail: string) => never;
  readonly maxAlarms?: number;
}): Promise<G | null> {
  const maxAlarms = opts.maxAlarms ?? 2;
  let waited!: Promise<Ts | null>;
  const arm = () => { waited = new Promise((resolve) => { opts.setOnWait(resolve); }); };
  arm();
  const poll = opts.startPoll();
  try {
    for (let i = 0; ; i++) {
      const until = await Promise.race([poll.then(() => null), waited]);
      if (until === null) break;
      if (i === maxAlarms) {
        if (opts.pendingPostAck.has(opts.runnerId) && !opts.limited && opts.canPollWork()) {
          opts.onFail("PauseLifted", `runner ${opts.runnerId} got no lease after its token-leak fault was acknowledged`);
        }
        opts.onFail("LeaseWait", `eligible runner ${opts.runnerId} still waits for a lease after ${i} alarms`);
      }
      arm();
      await opts.advanceAndAlarm(until);
    }
  } finally {
    opts.setOnWait(null);
  }
  const g = await poll;
  if (g !== null) {
    opts.pendingPostAck.delete(opts.runnerId);
  } else if (opts.pendingPostAck.has(opts.runnerId) && !opts.limited && opts.canPollWork()) {
    opts.onFail("PauseLifted", `runner ${opts.runnerId} got no lease after its token-leak fault was acknowledged`);
  }
  return g;
}

export async function runSeed(seed: number, opts: SimOptions = {}): Promise<SeedResult> {
  const at = { step: 0 };
  try {
    return await run(seed, opts, at);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith("sim seed=")) throw err;
    fail(seed, at.step, "ServerError", `${err instanceof Error ? err.name : "thrown"}: ${msg}`);
  }
}

// The sim's own budgets, so that tuning the deployed ones (#247) never reshuffles its seeds.
const SIM_BUDGETS = { max_work: 2, max_env: 3 };

async function run(seed: number, opts: SimOptions, at: { step: number }): Promise<SeedResult> {
  // A broken factory needs a longer chaos for tickets to run out of build attempts in a row and be polled for after.
  const brokenBuilds = opts.brokenBuilds ?? false;
  const conflictAtOpen = opts.conflictAtOpen ?? false;
  const story = opts.story === undefined ? null : STORIES[opts.story];
  const withDoor = story === null && (opts.door ?? (!brokenBuilds && !conflictAtOpen && seed % 4 === 2));
  const withReviewer = story !== null ? story.outside : opts.outside ?? (!brokenBuilds && !conflictAtOpen && seed % 8 === 0);
  const chaosSteps = story !== null ? 0 : opts.steps ?? (conflictAtOpen ? 0 : brokenBuilds ? 300 : 110);
  const maxDrainSteps = opts.drainSteps ?? 500;
  const rng = new Rng(seed);
  const clock = new SimClock(1_000_000);
  const rawDb = cachedSql(new DatabaseSync(":memory:"));
  const fixture = initial();
  const baseState = { ...fixture, config: { ...fixture.config, budgets: SIM_BUDGETS } };
  const env: Env = { config: baseState.config, prompts: baseState.prompts };
  const alerts = new SimAlerts(rng);

  let nextAlarm: Ts | null = null;
  let fenceCurrent = () => {};
  let factory!: SimFactory;
  const asked = new Set<number>(); // PRs a webhook asked the factory to read, until it does
  let webhookReads = 0;
  let runnerApi!: RunnerApi;
  let doorApi!: DoorApi;

  const isHalted = (): boolean => {
    try {
      return factoryRow(rawDb).halted;
    } catch {
      return false;
    }
  };
  // The spec's GitHub: only the pin and strict up-to-date are enforced, and the record judges CI, owners and reviews (check.ts).
  const github = new SimGitHub(rng, clock, isHalted, {
    rules: "spec",
    isMerging: (t) => rawDb.exec("SELECT 1 FROM tickets WHERE id = ? AND phase = 'merging'", [t]).length > 0,
    prOf: (t) => (rawDb.exec("SELECT pr_number FROM tickets WHERE id = ?", [t])[0]?.pr_number as number | null | undefined) ?? null,
  });
  alerts.injectedKeys = github.injectedKeys;
  github.writeOutageRate = 0.1;
  github.conflictAtOpen = conflictAtOpen;
  if (story !== null) {
    github.mergingPushRate = 0; // the fake's own push would take back the approvals a story is about
    github.compareLagRate = 0; // a refused reading would leave a build waiting
  }

  let initialFactory: FactoryRow | null = null;
  let rebuildChecker: RebuildChecker | null = null;
  const snapshots = new SnapshotChecker(env, SCHEMA, seed);
  const boot = async (): Promise<void> => {
    if (rebuildChecker !== null) {
      // R1: compare rebuilt tables against live SQLite at every restart, not only at end of run.
      rebuildChecker.verify(seed, at.step, rawDb, true);
    }
    fenceCurrent();
    asked.clear(); // a restart loses a webhook's ask: the PR waits for its sweep (observer.ts)
    // The export reads across awaits: only once the old object can no longer write.
    if (rebuildChecker !== null) await snapshots.verify(seed, at.step, rawDb, clock.now());
    const { sql, fence } = fencedSql(rawDb);
    fenceCurrent = fence;
    factory = new SimFactory(
      sql,
      {
        github,
        alerts,
        clock,
        env,
        schema: SCHEMA,
        config_hash: baseState.factory.config_hash,
      },
      async (at: Ts) => { nextAlarm = at; },
    );
    await factory.start();
    runnerApi = new RunnerApi(factory);
    doorApi = new DoorApi(factory);
  };

  let restarts = 0;
  let midEffectRestarts = 0;
  let keySeq = 0;
  const ownerReq = (method: string, path: string, body?: unknown): Request => {
    const init: RequestInit = {
      method,
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        "content-type": "application/json",
        "idempotency-key": `k-${seed}-${++keySeq}`,
      },
    };
    if (method !== "DELETE") init.body = JSON.stringify(body ?? {});
    return new Request(`http://sim${path}`, init);
  };

  const ownerCmd = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: Record<string, unknown> }> => {
    const res = await owner(factory, OWNER_AUTH, ownerReq(method, path, body));
    const data = (await res.json()) as Record<string, unknown>;
    // 409 is step refusing the command; anything else but 200 is a bug.
    if (res.status !== 200 && res.status !== 409) throw new Error(`sim owner: ${method} ${path} answered ${res.status} ${JSON.stringify(data)}`);
    return { status: res.status, data };
  };

  // T425: the owner resumes unless main is red (spec/Halt.tla ResumeUnlessRed), judged at once by the factory row before
  // and after and by the answer. A halt not the owner's is refused and stands as it was; the owner's over a red main is
  // handed to the red main, which the factory ends by itself once main is green (GreenEnds); the owner's otherwise ends.
  let handedOver = 0;
  const resumeUnlessRed = async (): Promise<void> => {
    const before = factoryRow(rawDb);
    const { status, data } = await ownerCmd("POST", "/factory/resume", { unless_red: true });
    const after = factoryRow(rawDb);
    const owners = before.halted && before.halt_reason === "owner";
    const ok = !owners
      ? status === 409 && after.halted === before.halted && after.halt_reason === before.halt_reason
      : before.main_red
        ? status === 200 && "halted" in data && after.halted && after.halt_reason === "baseline"
        : status === 200 && !("halted" in data) && !after.halted;
    if (!ok) {
      fail(seed, at.step, "UnlessRed", `a resume unless main is red, halted=${before.halted} for ${before.halt_reason} with main_red=${before.main_red}, ` +
        `answered ${status} ${JSON.stringify(data)} and left halted=${after.halted} for ${after.halt_reason}`);
    }
    if (owners && before.main_red) handedOver++;
  };
  // Its draws are its own, in one seed of four of a plain run: a seed without it runs as it did.
  const unlessRed = story === null && !brokenBuilds && !conflictAtOpen && seed % 4 === 0 ? new Rng(seed ^ 0x425425) : null;

  await boot();
  initialFactory = structuredClone(factoryRow(rawDb));
  rebuildChecker = new RebuildChecker(env, SCHEMA, initialFactory);

  // H4: halt the factory right between MergePr's observePr reading and its mergePr call
  // (during chaos, and at most once during drain so the run always settles), once during
  // drain inside mergePr's own adapter reading (#224), and once during drain between an
  // UpdateBranch's reading and its write.
  let drainHaltInjected = false;
  let drainMergeReadHaltInjected = false;
  let drainUpdateHaltInjected = false;
  const running = (kind: string) => rawDb.exec("SELECT 1 FROM effects WHERE kind = ? AND state = 'running' LIMIT 1", [kind]).length > 0;
  github.onMergeRead = async () => {
    if (factoryRow(rawDb).halted || github.chaos || drainMergeReadHaltInjected || !running("MergePr")) return;
    drainMergeReadHaltInjected = true;
    await ownerCmd("POST", "/factory/halt", { note: "sim halt during merge adapter reading" });
  };
  github.onObservePr = async () => {
    if (factoryRow(rawDb).halted) return;
    if (!running("MergePr")) {
      if (github.chaos || drainUpdateHaltInjected || !running("UpdateBranch")) return;
      drainUpdateHaltInjected = true;
      await ownerCmd("POST", "/factory/halt", { note: "sim halt between read and write" });
      return;
    }
    if (github.chaos) {
      if (rng.bool(0.75)) await ownerCmd("POST", "/factory/halt", { note: "sim halt between read and merge" });
    } else if (!drainHaltInjected) {
      drainHaltInjected = true;
      await ownerCmd("POST", "/factory/halt", { note: "sim halt between read and merge" });
    }
  };

  // Register 2 runners via the real Owner API.
  const runners: SimRunner[] = [];
  const registerRunner = async (name: string): Promise<SimRunner> => {
    const cred = `cred-${seed}-${name}`;
    const hash = createHash("sha256").update(cred).digest("hex");
    const r = await ownerCmd("POST", "/runners", { name, token_hash: hash });
    const id = r.data.runner as RunnerId;
    const sr = new SimRunner(id, name, cred, rng, github, baseState.factory.config_hash);
    runners.push(sr);
    return sr;
  };
  await registerRunner("r1");
  await registerRunner("r2");
  for (const r of runners) r.broken = brokenBuilds;

  // The doctor, the outside checker, and the two runners as the required ones (door.ts).
  let door: SimDoor | null = null;
  const switchDoor = (open: boolean) => ownerCmd("POST", "/factory/door", { open });
  if (withDoor) {
    const key = async (name: string, can: string) => {
      const credential = `cred-${seed}-${name}`;
      const r = await ownerCmd("POST", "/runners", { name, token_hash: createHash("sha256").update(credential).digest("hex"), can: [can] });
      return { id: r.data.runner as RunnerId, credential, required: false };
    };
    door = new SimDoor(seed, await key("doctor", "propose"), [...runners.map((r) => ({ id: r.id, credential: r.credential, required: true })), await key("outside", "check")], () => clock.now());
    await switchDoor(true);
    for (const r of runners) r.doomed = 1; // the first ticket: a real reason to call the doctor
  }
  // The reviewer outside (reviewer.ts): an approval taken is a review the factory accepted, of the diff at its head.
  let outside: SimReviewer | null = null;
  let outsideId: RunnerId | null = null;
  if (withReviewer) {
    const credential = `cred-${seed}-instinct`;
    const r = await ownerCmd("POST", "/runners", { name: "instinct", token_hash: createHash("sha256").update(credential).digest("hex"), can: ["review:instinct"] });
    outsideId = r.data.runner as RunnerId;
    outside = new SimReviewer(seed, { id: outsideId, credential }, () => clock.now(), (job, head) => {
      const diff_fp = github.fpOfHead.get(head);
      if (diff_fp !== undefined) github.acceptedApprovals.push({ job, diff_fp });
    });
    await ownerCmd("POST", "/factory/seats", { seats: ["claude", "instinct"] });
  }
  // The owner's switch of the seats: on with the factory's own seat, now and then alone, and off again.
  const switchSeats = async (r: SimReviewer): Promise<void> => {
    const on = factoryRow(rawDb).seats.includes("instinct");
    if (!r.chance(on ? 0.03 : 0.15)) return;
    const seats = !on ? ["claude", "instinct"] : r.chance(0.3) ? ["instinct"] : ["claude"];
    await ownerCmd("POST", "/factory/seats", { seats });
  };
  const checkOutside = (step: number): void => {
    if (outside !== null && outside.violations.length > 0) fail(seed, step, "SeatAnswer", outside.violations[0]!);
  };
  const checkDoor = (step: number): void => {
    if (door === null) return;
    if (door.violations.length > 0) fail(seed, step, "DoorAnswer", door.violations[0]!);
    if (rawDb.exec("SELECT 1 FROM proposals JOIN tickets ON tickets.id = proposals.ticket WHERE parent = 1 AND phase = 'merged'").length > 0) for (const r of runners) r.doomed = null;
  };

  const observePr = github.observePr.bind(github);
  github.observePr = (n: number) => (asked.delete(n), observePr(n));
  // Whether the PR's ticket is observed (an ask for one that is not is dropped), and free of an effect.
  const observed = (pr: number, free = ""): boolean =>
    rawDb.exec(`SELECT 1 FROM tickets WHERE pr_number = ? AND pr = 'open' AND observe_due IS NOT NULL${free}`, [pr]).length > 0;
  const readable = (pr: number): boolean => observed(pr, " AND effect_id IS NULL");

  // GitHub's push webhook. Half the time it is delivered, signed, to the factory, which reads the PR at the
  // next alarm (server/prod/webhook.ts); half the time it stands for a reading of the PR right away, unless
  // the ticket waits on a branch update or merge call.
  const webhook = async (pr: SimPr): Promise<void> => {
    if (rng.bool(0.5)) {
      const text = JSON.stringify({ repository: { full_name: env.config.repo.name }, pull_request: { number: pr.pr_number } });
      const req = new Request("http://factory/github/webhook", { method: "POST", body: text, headers: { "x-github-event": "pull_request", "x-hub-signature-256": signWebhook(text, WEBHOOK_SECRET) } });
      const res = await deliver(factory, WEBHOOK_SECRET, req);
      if (res.status !== 200) fail(seed, at.step, "WebhookRead", `a signed delivery answered ${res.status}`);
      if (((await res.json()) as { matched: number }).matched > 0) asked.add(pr.pr_number);
      return;
    }
    const t = rawDb.exec("SELECT 1 FROM tickets WHERE pr_number = ? AND pr = 'open' AND effect_id IS NULL", [pr.pr_number]);
    if (t.length === 0 || !rng.bool(0.5)) return;
    let payload: Observation;
    try {
      payload = github.reading(pr);
    } catch (err) {
      injected(err); // a reading the adapter refuses: its compare has not caught up
      return;
    }
    await factory.submit({ ts: clock.now(), actor: "github", ticket_id: null, dedup: null, kind: "PrObserved", payload });
  };

  // The alarm, and the work it started. Only an injected failure may surface from either.
  const runAlarm = async (): Promise<void> => {
    for (const pr of asked) if (!observed(pr)) asked.delete(pr);
    const due = [...asked].filter(readable); // an ask the alarm could take: it must, if it still could after
    try {
      await factory.alarm();
    } catch (err) {
      injected(err);
    }
    try {
      await factory.settled();
    } catch (err) {
      injected(err);
    }
    webhookReads += due.filter((pr) => !asked.has(pr)).length;
    const left = due.filter((pr) => asked.has(pr) && readable(pr));
    if (left.length > 0) fail(seed, at.step, "WebhookRead", `the alarm did not read PR ${left.join(", ")}, which a webhook asked for`);
  };

  // A job of the seat outside is the reviewer's: no runner may take it.
  const hasQueuedJob = (): boolean =>
    rawDb.exec("SELECT 1 FROM jobs WHERE state = 'queued' AND COALESCE(seat, '') <> 'instinct' LIMIT 1").length > 0;
  const hasMainSha = (): boolean => factoryRow(rawDb).main_sha !== null;
  const runnerEnabled = (id: RunnerId): boolean =>
    rawDb.exec("SELECT enabled FROM runners WHERE id = ?", [id])[0]?.enabled === 1;
  const runnerLimitedInDb = (id: RunnerId): boolean =>
    rawDb.exec("SELECT limited FROM runners WHERE id = ?", [id])[0]?.limited === 1;
  const runnerHasLeasedJob = (id: RunnerId): boolean =>
    rawDb.exec("SELECT 1 FROM jobs WHERE state = 'leased' AND runner_id = ? LIMIT 1", [id]).length > 0;
  const runnerPaused = (id: RunnerId): boolean =>
    rawDb.exec("SELECT 1 FROM faults WHERE class IN ('token-leak', 'builds-failing') AND acked_seq IS NULL AND resolved_seq IS NULL AND json_extract(detail, '$.runner') = ? LIMIT 1", [id]).length > 0;
  // Runners whose token-leak or builds-failing (#259) fault was acknowledged and that have not yet received a post-ack lease (#229).
  const pendingPostAck = new Set<RunnerId>();
  const canPollWork = (id: RunnerId): boolean =>
    !isHalted() && hasMainSha() && hasQueuedJob() && runnerEnabled(id) && !runnerHasLeasedJob(id) && !runnerPaused(id);

  const pollWork = (sr: SimRunner) => {
    const f = factory;
    return awaitPollWork({
      runnerId: sr.id,
      limited: sr.limited,
      pendingPostAck,
      canPollWork: () => canPollWork(sr.id),
      setOnWait: (fn) => { f.onWait = fn; },
      startPoll: () => sr.pollLease(runnerApi),
      advanceAndAlarm: async (until) => {
        clock.advance(Math.max(0, until - clock.now()));
        await runAlarm();
      },
      onFail: (inv, detail) => fail(seed, at.step, inv, detail),
    });
  };

  // A runner asks for work while halted, with a job queued. Its long-poll is answered at its end, which
  // the alarm brings: the clock moves there and the alarm runs, until it is answered (design §6.7).
  const pollHalted = async (sr: SimRunner): Promise<void> => {
    const f = factory;
    let waited!: Promise<Ts | null>;
    const arm = () => { waited = new Promise((resolve) => { f.onWait = resolve; }); };
    arm();
    const poll = sr.pollLease(runnerApi);
    try {
      for (let i = 0; ; i++) {
        const until = await Promise.race([poll.then(() => null), waited]);
        if (until === null) break;
        if (i === 2) fail(seed, at.step, "LeaseWait", `a lease request while halted still waits after ${i} alarms`);
        arm();
        clock.advance(Math.max(0, until - clock.now()));
        await runAlarm();
      }
    } finally {
      f.onWait = null;
    }
    await poll;
  };

  // Initial alarm with chaos off so main_sha is initialized cleanly.
  github.chaos = false;
  await runAlarm();
  github.chaos = true;

  // Create 2 initial tickets and approve them.
  let ticketTitleSeq = 0;
  const createTicket = async (approve: boolean): Promise<void> => {
    const n = ++ticketTitleSeq;
    const res = await ownerCmd("POST", "/tickets", { title: `T${n}`, body: `spec ${n}` });
    if (approve && res.status === 200) {
      const tid = res.data.ticket as number;
      const t = byId<TicketRow>(rawDb, "tickets")[tid];
      if (t !== undefined) {
        await ownerCmd("POST", `/tickets/${tid}/approve`, { spec_hash: t.spec_hash });
      }
    }
  };
  await createTicket(true);
  if (story === null) await createTicket(true);

  const tracker = new InvariantTracker();
  checkStep(seed, 0, rawDb, github, tracker, alerts.sent);
  if (opts.onStep !== undefined) {
    await opts.onStep(0, { ownerFetch: (req) => owner(factory, OWNER_AUTH, req), ownerToken: OWNER_TOKEN });
  }

  // The stage a story is told on (stories.ts), with every check after each of its steps.
  function stage(): Stage {
    const name = opts.story!;
    const ticket = (): TicketRow => Object.values(byId<TicketRow>(rawDb, "tickets"))[0]!;
    const queued = (kind: string, seat: string): boolean =>
      rawDb.exec("SELECT 1 FROM jobs WHERE state = 'queued' AND kind = ? AND COALESCE(seat, 'claude') = ?", [kind, seat]).length > 0;
    const checks = (): void => {
      for (const r of runners) if (r.violations.length > 0) fail(seed, at.step, "NoStaleAccept", r.violations[0]!);
      checkOutside(at.step);
      checkStep(seed, at.step, rawDb, github, tracker, alerts.sent, door);
    };
    // The clock to the next alarm, or by ALARM_MS, and the alarm, until `met`. A factory halted for the reason `owner`, as
    // the fake halts around a merge call or a branch update, is resumed.
    const until: Stage["until"] = async (what, met) => {
      for (let i = 0; !met(ticket(), factoryRow(rawDb)); i++) {
        if (i === 60) fail(seed, at.step, "Story", `${name}: ${what}, not after 60 ticks (T${ticket().id} is ${ticket().phase})`);
        at.step++;
        const f = factoryRow(rawDb);
        if (f.halted && f.halt_reason === "owner") await ownerCmd("POST", "/factory/resume", {});
        clock.advance(nextAlarm !== null && nextAlarm > clock.now() ? nextAlarm - clock.now() : ALARM_MS);
        await runAlarm();
        checks();
      }
    };
    // The job is offered to each runner in turn, the builder of the head first: a server that forgot who built it gives
    // it the review, and OwnWork sees it.
    const offer = async (kind: "build" | "review", told?: Told): Promise<void> => {
      await until(`a ${kind} to lease`, () => queued(kind, "claude") && runners.some((r) => canPollWork(r.id)));
      const head = ticket().head_sha;
      const builder = head === null ? undefined : github.builtBy.get(head);
      for (const r of [...runners].sort((a, b) => Number(b.id === builder) - Number(a.id === builder))) {
        if (!canPollWork(r.id)) continue;
        const g = await pollWork(r);
        if (g === null) continue;
        if (g.kind !== kind) fail(seed, at.step, "Story", `${name}: runner ${r.name} was leased a ${g.kind}, not the ${kind} told`);
        await r.finish(runnerApi, { forceSuccess: true, ...(told === undefined ? {} : { told }) });
        checks();
        return;
      }
      fail(seed, at.step, "Story", `${name}: no runner was leased the ${kind}`);
    };
    const pr = (): SimPr | undefined => {
      const n = ticket().pr_number;
      return n === null ? undefined : github.prs.get(n);
    };
    return {
      github,
      build: () => offer("build"),
      review: (told) => offer("review", told),
      ci: async (outcome) => {
        await until("CI to run on the ticket's pull request", () => pr()?.ci.state === "pending");
        github.ciComplete(pr()!, outcome);
      },
      outside: async (act) => {
        if (outside === null || outsideId === null) fail(seed, at.step, "Story", `${name}: no reviewer outside`);
        if (act !== "again") await until("a review for the seat outside", () => queued("review", "instinct"));
        const played = await outside.play(doorApi, act);
        if (played === null) fail(seed, at.step, "Story", `${name}: the reviewer outside had nothing to ${act}`);
        checkOutside(at.step);
        if (act === "old") {
          // The door refused the answer about the old head; `step` must refuse the same verdict too.
          const payload = { runner: outsideId, job: played.job, head: played.head, verdict: played.verdict, findings: [...played.findings], diff: null };
          const a = await factory.submit({ ts: clock.now(), actor: `runner:${outsideId}`, ticket_id: null, dedup: null, kind: "SeatReported", payload });
          if (a.rejected === null) fail(seed, at.step, "SeatAnswer", `step took the reviewer's ${played.verdict} of J${played.job} about the old head ${played.head.slice(0, 7)}`);
        }
        checks();
      },
      resume: async () => {
        await ownerCmd("POST", "/factory/resume", {}); // one that finds the factory running already is no failure
        checks();
      },
      halt: async () => {
        await ownerCmd("POST", "/factory/halt", { note: "sim story halt" });
        checks();
      },
      resumeUnlessRed: async () => {
        await resumeUnlessRed();
        checks();
      },
      until,
    };
  }

  // ------------------------------------------------------------------ chaos phase
  for (let step = 1; step <= chaosSteps; step++) {
    at.step = step;
    const roll = rng.next();
    const tickets = Object.values(byId<TicketRow>(rawDb, "tickets"));
    const openPrs = github.openPrs();
    const fRow = factoryRow(rawDb);

    if (roll < 0.26) {
      // Timer / alarm tick (and occasional mid-effect restart).
      const jump = rng.next();
      if (jump < 0.50 && nextAlarm !== null && nextAlarm > clock.now()) {
        clock.advance(Math.min(nextAlarm - clock.now(), 60_000));
      } else if (jump < 0.78) {
        clock.advance(ALARM_MS);
      } else if (jump < 0.90) {
        // Long enough to expire a silent lease (lease_ttl_s = 120).
        clock.advance((env.config.timers.lease_ttl_s + 10) * 1000);
      } else {
        // Long enough to trigger CI timeout (ci_timeout_s = 1800).
        clock.advance((env.config.timers.ci_timeout_s + 30) * 1000);
      }

      const pendingEffects = rawDb.exec(
        "SELECT 1 FROM effects WHERE state = 'pending' AND kind IN ('MergePr', 'UpdateBranch', 'RerunCi', 'PostStatus') AND due <= ? LIMIT 1",
        [clock.now()],
      ).length > 0;

      if (pendingEffects && rng.bool(0.22)) {
        // Mid-effect restart: hold GitHub effect calls in flight so effects stay in
        // state='running' when the DO crashes and the replacement boots.
        github.pauseInFlight();
        const oldAlarm = factory.alarm().catch(injected);
        const runningIds = rawDb.exec("SELECT id FROM effects WHERE state = 'running'").map((r) => r.id as number);
        restarts++;
        if (runningIds.length > 0) {
          midEffectRestarts++;
          for (const id of runningIds) {
            tracker.interruptedEffects.set(id, (tracker.interruptedEffects.get(id) ?? 0) + 1);
          }
        }
        await boot();
        github.abortInFlight();
        await oldAlarm;
      } else {
        await runAlarm();
      }
    } else if (roll < 0.66) {
      // Runner step.
      const sr = rng.pick(runners);
      const sub = rng.next();
      if (sub < 0.36 && sr.active === null && runnerEnabled(sr.id)) {
        const flagDiffers = sr.limited !== runnerLimitedInDb(sr.id);
        if (sr.limited && flagDiffers) {
          await sr.pollLease(runnerApi);
        } else if (!sr.limited && canPollWork(sr.id)) {
          await pollWork(sr);
        } else if (!sr.limited && isHalted() && hasMainSha() && hasQueuedJob() && !runnerHasLeasedJob(sr.id)) {
          await pollHalted(sr);
        } else if (!sr.limited && runnerPaused(sr.id) && hasMainSha() && hasQueuedJob() && !runnerHasLeasedJob(sr.id)) {
          await pollHalted(sr);
          if (sr.active !== null || runnerHasLeasedJob(sr.id)) {
            fail(seed, at.step, "PausedLease", `paused runner ${sr.id} received a lease before its pausing fault was acknowledged`);
          }
          opts.onPausedPoll?.(sr.id);
        }
      } else if (sub < 0.74 && sr.active !== null) {
        await sr.finish(runnerApi);
      } else if (sub < 0.81 && sr.active !== null) {
        await sr.heartbeat(runnerApi);
      } else if (sub < 0.85 && sr.active !== null) {
        await sr.sendBadTokenReport(runnerApi);
      } else if (sub < 0.90 && sr.active !== null) {
        sr.crash();
      } else if (sub < 0.95 && sr.active !== null) {
        sr.stall(clock.now());
      } else if (sub < 0.97 && sr.zombies.length > 0) {
        await sr.zombieAct(runnerApi, clock.now(), env.config.timers.lease_ttl_s * 1000);
      } else if (sub < 0.985 && sr.lastReport !== null) {
        await sr.resendLastReport(runnerApi);
      } else if (runnerEnabled(sr.id)) {
        sr.limited = !sr.limited;
        if (sr.limited && sr.active === null) {
          await sr.pollLease(runnerApi);
        } else if (!sr.limited && sr.active === null && canPollWork(sr.id)) {
          await pollWork(sr);
        }
      }
    } else if (roll < 0.88) {
      // GitHub / hostile-world event.
      const sub = rng.next();
      const pendingCiPrs = openPrs.filter((p) => p.ci.state === "pending");
      const ownerLanePrs = openPrs.filter((p) => p.owner_lane);
      const approvedOwnerPrs = ownerLanePrs.filter((p) => p.owner_review !== null);

      if (sub < 0.42 && pendingCiPrs.length > 0) {
        const pr = rng.pick(pendingCiPrs);
        const cr = rng.next();
        // A PR's CI fails while main is red, as well as at random.
        const outcome = github.mainCi === "fail" && cr < 0.7 ? "fail" : cr < 0.58 ? "pass" : cr < 0.88 ? "fail" : "error";
        github.ciComplete(pr, outcome);
      } else if (sub < 0.54 && ownerLanePrs.length > 0) {
        github.ownerApprove(rng.pick(ownerLanePrs));
      } else if (sub < 0.60 && approvedOwnerPrs.length > 0) {
        github.ownerRevoke(rng.pick(approvedOwnerPrs));
      } else if (sub < 0.68 && openPrs.length > 0) {
        // Flip an open PR's owner lane under an unchanged head (CODEOWNERS change on main).
        github.toggleOwnerLane(rng.pick(openPrs));
      } else if (sub < 0.78) {
        const red = rng.bool(0.32);
        github.advanceMain(red ? "fail" : "pass");
      } else if (sub < 0.83) {
        // Brief GitHub outage window (lasts past the 680 s of five attempts, so a non-answered effect reaches its retry cap).
        if (rng.bool(0.5)) github.startOutage(900_000);
        else github.revokeSidePermission(2 * 3_600_000);
      } else if (sub < 0.90 && openPrs.length > 0) {
        const pr = rng.pick(openPrs);
        const toggleOwner = rng.bool(0.45) ? !pr.owner_lane : pr.owner_lane;
        github.otherPush(pr, { ownerLane: toggleOwner });
        await webhook(pr);
      } else if (sub < 0.95 && openPrs.length > 0) {
        github.otherClose(rng.pick(openPrs));
      } else if (openPrs.length > 0) {
        github.otherMerge(rng.pick(openPrs));
      } else {
        github.advanceMain("pass");
      }
    } else if (roll < 0.96) {
      // Owner command.
      const sub = rng.next();
      if (sub < 0.14 && tickets.length < 4) {
        await createTicket(rng.bool(0.8));
      } else if (sub < 0.28 && tickets.length > 0) {
        // F4: prefer editing a queued/owner/merge ticket (and occasionally re-approving immediately)
        // so the edit-and-re-approve path (design §6.7) is regularly exercised.
        const queued = tickets.filter((t) => t.phase === "queued" || t.phase === "owner" || t.phase === "merge");
        const t = queued.length > 0 && rng.bool(0.65) ? rng.pick(queued) : rng.pick(tickets);
        const n = ++ticketTitleSeq;
        const editRes = await ownerCmd("PUT", `/tickets/${t.id}`, {
          version: t.version,
          title: `T${t.id}-v${n}`,
          body: `edited spec ${n}`,
        });
        if (editRes.status === 200 && rng.bool(0.5)) {
          const updated = byId<TicketRow>(rawDb, "tickets")[t.id];
          if (updated !== undefined && updated.phase === "hold") {
            await ownerCmd("POST", `/tickets/${updated.id}/approve`, { spec_hash: updated.spec_hash });
          }
        }
      } else if (sub < 0.50 && tickets.length > 0) {
        const candidates = tickets.filter((t) =>
          t.phase === "idle" || t.phase === "owner" || t.phase === "hold" || t.phase === "parked",
        );
        const t = candidates.length > 0 ? rng.pick(candidates) : rng.pick(tickets);
        await ownerCmd("POST", `/tickets/${t.id}/approve`, { spec_hash: t.spec_hash });
      } else if (sub < 0.60 && tickets.length > 0) {
        const active = tickets.filter((t) => !REST_PHASES.has(t.phase));
        const t = active.length > 0 ? rng.pick(active) : rng.pick(tickets);
        await ownerCmd("POST", `/tickets/${t.id}/stop`, {});
      } else if (sub < 0.78 && (!fRow.halted || fRow.halt_reason === "baseline")) {
        // Also during a halt because main is red, which the owner's halt makes the owner's (spec/Halt.tla Press).
        await ownerCmd("POST", "/factory/halt", { note: "sim owner halt" });
      } else if (sub < 0.96 && fRow.halted) {
        // Most of the time fix main in place (same sha turns green -> CiAgain); else advance main.
        if (github.mainCi !== "pass") {
          if (rng.bool(0.7)) github.setMainCi("pass");
          else github.advanceMain("pass");
        }
        await ownerCmd("POST", "/factory/resume", {});
      } else {
        const arch = tickets.filter((t) => t.phase === "merged" || t.phase === "parked" || t.phase === "idle");
        if (arch.length > 0) {
          await ownerCmd("POST", `/tickets/${rng.pick(arch).id}/archive`, {});
        } else {
          const faults = Object.values(byId<FaultRow>(rawDb, "faults", "acked_seq IS NULL"));
          if (faults.length > 0) {
            const f = rng.pick(faults);
            const res = await ownerCmd("POST", `/faults/${f.id}/ack`, {});
            if (res.status === 200 && f.class === "token-leak" && typeof f.detail.runner === "number") {
              pendingPostAck.add(f.detail.runner);
            }
          }
        }
      }
    } else {
      // Restart between any two steps (including right after a commit and before effects).
      restarts++;
      await boot();
    }

    // Mid-step zombie / stale heartbeat injection:
    if (rng.bool(0.5)) {
      for (const sr of runners) {
        if (await sr.staleHeartbeat(runnerApi)) break;
      }
    }
    if (rng.bool(0.5)) {
      for (const sr of runners) {
        if (sr.zombies.some((z) => z.stalledAt === 0 || clock.now() - z.stalledAt >= env.config.timers.lease_ttl_s * 1000)) {
          await sr.zombieAct(runnerApi, clock.now(), env.config.timers.lease_ttl_s * 1000);
          break;
        }
      }
    }
    // Someone pushes to a PR while the factory acts on its head: a merge call is pending, or a review is out.
    if (rng.bool(0.25)) {
      const moving = rawDb.exec(`SELECT pr_number FROM tickets WHERE pr = 'open' AND (
        id IN (SELECT ticket_id FROM effects WHERE kind = 'MergePr' AND state = 'pending')
        OR id IN (SELECT ticket_id FROM jobs WHERE kind = 'review' AND state = 'leased'))`);
      const pr = moving.length === 0 ? undefined : github.prs.get(rng.pick(moving).pr_number as number);
      if (pr !== undefined) {
        github.otherPush(pr);
        await webhook(pr);
      }
    }
    // A halt while a review is out, which then reports: its ticket waits for the slot (design §6.7).
    const reviewing = runners.find((r) => r.active?.kind === "review");
    if (rng.bool(0.3) && !factoryRow(rawDb).halted && reviewing !== undefined) {
      await ownerCmd("POST", "/factory/halt", { note: "sim halt while a review is out" });
      await reviewing.finish(runnerApi);
    }
    // If a MergePr effect is pending/backed-off while not halted, occasionally halt before its retry runs.
    if (!factoryRow(rawDb).halted && rng.bool(0.35)) {
      const pendingMerge = rawDb.exec("SELECT 1 FROM effects WHERE kind = 'MergePr' AND state = 'pending' LIMIT 1").length > 0;
      if (pendingMerge) {
        await ownerCmd("POST", "/factory/halt", { note: "sim halt before merge" });
      }
    }

    // Now and then the owner resumes a halted factory unless main is red.
    if (unlessRed !== null && factoryRow(rawDb).halted && unlessRed.bool(0.2)) await resumeUnlessRed();
    if (door !== null) {
      const open = factoryRow(rawDb).door === "open";
      if (await door.act(doorApi, open)) await switchDoor(!open);
    }
    // The owner's switch, somebody's push to a pull request the reviewer was shown before it answers, and the reviewer.
    if (outside !== null) {
      await switchSeats(outside);
      const n = outside.shownPr();
      const pr = n === null ? undefined : github.prs.get(n);
      if (pr !== undefined && github.otherPush(pr)) await webhook(pr);
      await outside.act(doorApi);
    }

    for (const r of runners) if (r.violations.length > 0) fail(seed, step, "NoStaleAccept", r.violations[0]!);
    checkDoor(step);
    checkOutside(step);
    checkStep(seed, step, rawDb, github, tracker, alerts.sent, door);
    if (opts.onStep !== undefined) {
      await opts.onStep(step, { ownerFetch: (req) => owner(factory, OWNER_AUTH, req), ownerToken: OWNER_TOKEN });
    }
  }

  // ------------------------------------------------------------------ drain phase
  // Stop chaos, and resume a halted factory, so every run must settle: tickets at rest, no effect left.
  github.chaos = false;
  alerts.failRate = 0;
  for (const sr of runners) {
    sr.chaos = false;
    sr.limited = false;
    sr.zombies.length = 0;
  }

  if (story !== null) await story.tell(stage());
  const drainFrom = at.step;

  // The drain resumes a halted factory, so the run ends unhalted and every ticket is checked at rest.
  const settled = (): boolean => {
    if (factoryRow(rawDb).halted) return false;
    const tickets = Object.values(byId<TicketRow>(rawDb, "tickets"));
    const pendingEffects = rawDb.exec("SELECT 1 FROM effects WHERE state IN ('pending', 'running') LIMIT 1").length > 0;
    return tickets.every((t) => REST_PHASES.has(t.phase)) && !pendingEffects;
  };
  // At rest also every failure has its fault and every open fault its alert (check.ts unalerted).
  // With a doctor, its last look found nothing to propose, and the door owes no proposal a step.
  let doctorDone = door === null;
  const allAtRest = (): boolean => doctorDone && settled() && unalerted(rawDb, alerts.sent) === null;

  let drainEditInjected = false;
  let drainParentInjected = false;
  for (let d = 1; d <= maxDrainSteps && !allAtRest(); d++) {
    at.step = drainFrom + d;
    if (github.mainCi !== "pass") github.setMainCi("pass");
    // Main is green on GitHub now, and the owner resumes every halt but one because main is red: that one ends by
    // itself once the factory reads main green (spec/Halt.tla GreenEnds). An invariant halt has already failed the seed.
    const halt = factoryRow(rawDb);
    if (halt.halted && halt.halt_reason !== "baseline") await ownerCmd("POST", "/factory/resume", {});
    // Acknowledge any open token-leak or builds-failing faults so paused runners can drain queued jobs.
    for (const f of Object.values(byId<FaultRow>(rawDb, "faults", "class IN ('token-leak', 'builds-failing') AND acked_seq IS NULL"))) {
      const res = await ownerCmd("POST", `/faults/${f.id}/ack`, {});
      if (res.status === 200 && typeof f.detail.runner === "number") pendingPostAck.add(f.detail.runner);
    }

    let checking = false;
    if (door !== null) {
      if (factoryRow(rawDb).door !== "open") await switchDoor(true);
      const asked = door.asked.size;
      const free = await door.drain(doorApi);
      checkDoor(at.step);
      const live = rawDb.exec(`SELECT state FROM proposals WHERE ${LIVE_FIX} AND (state = 'open' OR EXISTS (SELECT 1 FROM tickets WHERE tickets.id = proposals.ticket AND phase = 'merged'))`);
      checking = live.some((x) => x.state === "open");
      // Once at most: the owner approves the parent again while its fix is built, and it parks before the fix is done.
      const building = rawDb.exec("SELECT p.spec_hash FROM proposals JOIN tickets f ON f.id = proposals.ticket JOIN tickets p ON p.id = parent WHERE parent = 1 AND f.phase = 'build' AND p.phase = 'parked' AND p.archived = 0")[0];
      if (building !== undefined && !drainParentInjected && door.chance(0.4)) {
        drainParentInjected = true;
        await ownerCmd("POST", "/tickets/1/approve", { spec_hash: building.spec_hash });
      }
      doctorDone = free && door.asked.size === asked && live.length === 0;
    }

    // F4: once per seed, edit-and-re-approve a reviewed ticket with an open PR (design §6.7)
    // and let its rebuild return BuildNoChange so a stale review approval cannot slip through to merge.
    if (!drainEditInjected) {
      const tickets = Object.values(byId<TicketRow>(rawDb, "tickets"));
      const reviewed = tickets.find((t) => t.pr === "open" && t.rev_yes.length > 0 && (t.phase === "queued" || t.phase === "owner"));
      if (reviewed !== undefined) {
        drainEditInjected = true;
        const n = ++ticketTitleSeq;
        const editRes = await ownerCmd("PUT", `/tickets/${reviewed.id}`, {
          version: reviewed.version,
          title: `T${reviewed.id}-v${n}`,
          body: `edited spec ${n}`,
        });
        if (editRes.status === 200) {
          const updated = byId<TicketRow>(rawDb, "tickets")[reviewed.id];
          if (updated !== undefined && updated.phase === "hold") {
            for (const sr of runners) sr.noChangeTicket = updated.id;
            await ownerCmd("POST", `/tickets/${updated.id}/approve`, { spec_hash: updated.spec_hash });
          }
        }
      }
    }

    for (const pr of github.openPrs()) {
      if (pr.ci.state === "pending") github.ciComplete(pr, "pass");
      // The owner approves when asked: a ticket waiting in `owner`. Approving every owner-lane PR at
      // once would let a factory that skips the owner merge without anyone noticing.
      const waiting = rawDb.exec("SELECT 1 FROM tickets WHERE pr_number = ? AND phase = 'owner'", [pr.pr_number]).length > 0;
      // Asked again, the owner approves again: the factory may not take an approval GitHub kept or moved (#180).
      if (pr.owner_lane && waiting) github.ownerApprove(pr);
    }

    if (outside !== null) {
      await outside.drain(doorApi);
      checkOutside(at.step);
    }

    for (const sr of runners) {
      if (!runnerEnabled(sr.id)) continue;
      if (sr.active !== null) {
        await sr.finish(runnerApi, { forceSuccess: true });
      }
      if (sr.active === null && canPollWork(sr.id)) {
        const g = await pollWork(sr);
        if (g !== null) await sr.finish(runnerApi, { forceSuccess: true });
      }
    }

    const leased = Object.values(byId<JobRow>(rawDb, "jobs", "state = 'leased'"));
    const orphaned = leased.some((j) => !runners.some((r) => r.active?.job === j.id));
    if (orphaned) {
      clock.advance((env.config.timers.lease_ttl_s + 5) * 1000);
    } else if (checking && settled()) {
      clock.advance(WINDOW_MS); // nothing else to wait for
      // Now and then halted as the window closes: the machine starts nothing until the resume, at the next step.
      if (door!.chance(0.3)) await ownerCmd("POST", "/factory/halt", { note: "sim halt as a window closes" });
    } else if (nextAlarm !== null && nextAlarm > clock.now()) {
      clock.advance(nextAlarm - clock.now());
    } else {
      clock.advance(ALARM_MS);
    }
    await runAlarm();
    for (const r of runners) if (r.violations.length > 0) fail(seed, drainFrom + d, "NoStaleAccept", r.violations[0]!);
    checkStep(seed, drainFrom + d, rawDb, github, tracker, alerts.sent, door);
  }

  // Reaching the drain's bound is not settling.
  const silent = unalerted(rawDb, alerts.sent);
  if (settled() && silent !== null) fail(seed, -1, silent[0], silent[1]);
  if (!allAtRest()) {
    const left = rawDb.exec("SELECT id, kind, state, attempts, error FROM effects WHERE state IN ('pending', 'running') ORDER BY id")
      .map((e) => `${e.kind}#${e.id}(${e.state},attempts=${e.attempts},error=${e.error})`);
    const busy = Object.values(byId<TicketRow>(rawDb, "tickets")).filter((t) => !REST_PHASES.has(t.phase)).map((t) => `T${t.id}:${t.phase}`);
    fail(seed, -1, "AtRest", `not settled after ${maxDrainSteps} drain steps: halted=${factoryRow(rawDb).halted} tickets=[${busy.join(", ")}] effects=[${left.join(", ")}]`);
  }

  if (conflictAtOpen && chaosSteps === 0) {
    const left = Object.values(byId<TicketRow>(rawDb, "tickets")).filter((t) => t.pr_number !== null && github.prs.get(t.pr_number)?.conflicts === true);
    if (left.length > 0) fail(seed, -1, "ConflictAnswered", left.map((t) => `T${t.id} opened conflicting and ended so, ${t.phase} (${t.park_reason})`).join(", "));
  }

  // Final end-of-run checks: at rest, GitHub merge ground truth, event-log rebuild.
  checkEnd(seed, rawDb, env, github, SCHEMA, initialFactory, rebuildChecker);
  await snapshots.end(seed, rawDb, clock.now());
  await opts.onEnd?.(rawDb);

  const actions = emptyActionCounts();
  countTicketActions(rawDb, actions);
  if (outside !== null) for (const [k, v] of Object.entries(outside.counts)) (actions as Record<string, number>)[`Outside.${k}`] = v;
  if (handedOver > 0) (actions as Record<string, number>)["Halt.handedOver"] = handedOver;
  const events = rawDb.exec("SELECT COUNT(*) AS n FROM events")[0]!.n as number;
  const mergedByFactory = github.mergedTrees.filter((m) => m.by === "factory").length;

  return {
    seed,
    steps: chaosSteps,
    events,
    restarts,
    midEffectRestarts,
    mergedByFactory,
    actions,
    compare: { ...github.compareCounts },
    webhookReads,
    reviews: { ...github.reviewCounts },
  };
}

export async function runSeeds(
  count: number,
  opts: SimOptions & { startSeed?: number | undefined; onFail?: ((seed: number, err: unknown) => void) | undefined } = {},
): Promise<RunSummary> {
  const startSeed = opts.startSeed ?? 1;
  const actions = emptyActionCounts();
  let totalEvents = 0;
  let totalRestarts = 0;
  let totalMidEffectRestarts = 0;
  let totalMergedByFactory = 0;
  const compare = { lagged: 0, refused: 0, emptyDiffs: 0, vouched: 0, unverified: 0, truncated: 0, updateKeptUnverified: 0 };
  let webhookReads = 0;
  const reviews = { moved: 0, dismissed: 0, left: 0, movedNear: 0, keptPush: 0 };

  for (let i = 0; i < count; i++) {
    const seed = startSeed + i;
    try {
      const r = await runSeed(seed, opts);
      totalEvents += r.events;
      totalRestarts += r.restarts;
      totalMidEffectRestarts += r.midEffectRestarts;
      totalMergedByFactory += r.mergedByFactory;
      for (const [k, v] of Object.entries(r.actions)) {
        actions[k as TicketAction] = (actions[k as TicketAction] ?? 0) + v;
      }
      for (const k of Object.keys(compare) as (keyof typeof compare)[]) compare[k] += r.compare[k];
      webhookReads += r.webhookReads;
      for (const k of Object.keys(reviews) as (keyof typeof reviews)[]) reviews[k] += r.reviews[k];
    } catch (err) {
      opts.onFail?.(seed, err);
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`FAIL seed=${seed}: ${msg}`, { cause: err });
    }
  }

  return {
    seeds: count,
    startSeed,
    totalEvents,
    totalRestarts,
    totalMidEffectRestarts,
    totalMergedByFactory,
    actions,
    missingActions: missingTicketActions(actions),
    compare,
    webhookReads,
    reviews,
  };
}
