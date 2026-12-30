// The tripwire (#259, spec Lease `Trip`): two tickets in a row that park in build on budget-env,
// with no build between them that pushed or found nothing to change, pause the runner of the
// last failed attempt until the owner acknowledges the builds-failing fault.
import { describe, expect, test, vi } from "vitest";
import { RUNNER_PROTOCOL, type BuildResult, type FaultRow, type TicketId } from "../core/types.ts";
import { FAILED_JOB_PARK, PARKS_READ } from "./diagnose.ts";
import { BUILDS_FAILING_TICKETS, CONDITIONS, faultAction } from "./faults.ts";
import { formatFaultBody } from "./github/alerts.ts";
import { LEASE_WAIT_MS, RunnerApi } from "./runner-api.ts";
import { ENV, World, credential, gate } from "./test/world.ts";

const ENV_FAIL: BuildResult = { pushed: null, pr_number: null, failed_step: "clone", note: "clone: git fetch failed", usage: null, leak: false };
const MODEL_FAIL: BuildResult = { pushed: null, pr_number: null, failed_step: "model", note: null, usage: null, leak: false };
const NO_CHANGE: BuildResult = { pushed: null, pr_number: null, failed_step: null, note: null, usage: null, leak: false };

async function world(): Promise<{ w: World; api: RunnerApi }> {
  const w = await new World().start(2);
  await w.send("MainObserved", w.github.main, "github");
  return { w, api: new RunnerApi(w.factory) };
}

const tripped = (w: World): FaultRow[] => Object.values(w.state.faults).filter((f) => f.class === "builds-failing");
const open = (w: World) => tripped(w).filter((f) => f.resolved_seq === null);

async function report(w: World, t: TicketId, runner: number, result: BuildResult): Promise<void> {
  const token = await w.lease(t, runner);
  await w.send("JobReported", { job: w.ticket(t).job_id!, token, runner, result, observation: null, diff: null }, `runner:${runner}`);
}

// Approve the ticket and fail its build on the environment until it parks on budget-env.
async function parkEnv(w: World, runner = 1, result = ENV_FAIL): Promise<TicketId> {
  const t = await w.create();
  await w.approve(t);
  for (let i = 0; w.ticket(t).phase === "build" && i < 10; i++) await report(w, t, runner, result);
  return t;
}

// Approve the ticket, then build, pass CI and have every review ask for changes until it parks on the work budget.
async function parkChanges(w: World): Promise<TicketId> {
  const t = await w.create();
  await w.approve(t);
  for (let i = 0; w.ticket(t).phase !== "parked" && i < 10; i++) {
    await w.lease(t);
    await w.push(t, `${"c".repeat(39)}${i}` as never);
    await w.ciPass(t);
    await w.lease(t);
    await w.review(t, "changes");
  }
  return t;
}

// A lease poll from the runner, answered 204 when it waited for the whole wait and got nothing.
async function poll(w: World, api: RunnerApi, runner: number): Promise<number> {
  const until = w.clock.now() + LEASE_WAIT_MS;
  const alarms = w.alarms.length;
  const body = JSON.stringify({ limited: false, config_hash: w.factory.config_hash, protocol: RUNNER_PROTOCOL });
  const reply = api.handle(new Request("http://factory/runner/lease", { method: "POST", headers: { authorization: `Bearer ${credential(runner)}` }, body }));
  let answered = false;
  const settle = () => void (answered = true);
  void reply.then(settle, settle);
  while (w.alarms.length === alarms && !answered) await new Promise((r) => setTimeout(r, 1));
  if (w.alarms.length > alarms) {
    w.clock.t = until;
    await w.alarm();
  }
  return (await reply).status;
}

describe("the builds-failing tripwire", () => {
  test("two parks by failed jobs in a row raise it on the runner of the last attempt, alert it, and refuse that runner's next poll", async () => {
    const { w, api } = await world();
    const t1 = await parkEnv(w, 1);
    expect(w.ticket(t1)).toMatchObject({ phase: "parked", park_reason: "budget-env" });
    await w.alarm();
    expect(tripped(w)).toEqual([]); // one ticket is the ticket's problem
    const t2 = await parkEnv(w, 1);
    await w.alarm();
    expect(open(w)).toHaveLength(1);
    const f = open(w)[0]!;
    expect(f.subject).toBe("R1");
    expect(f.detail).toMatchObject({ runner: 1, tickets: [{ ticket: t1 }, { ticket: t2 }] });
    expect((f.detail.tickets as { attempts: { reason: string }[] }[])[1]!.attempts[0]!.reason).toBe("clone: git fetch failed");
    expect(w.alerts.sent.map((s) => s.fault.class)).toContain("builds-failing");

    const action = faultAction(f)!;
    for (const s of [`T${t1} and T${t2}`, "takes no work until acknowledged", `scripts/factory diagnose ${t1}`, `scripts/factory diagnose ${t2}`, `scripts/factory ack ${f.id}`])
      expect(action).toContain(s);
    expect(formatFaultBody(f, "@owner")).toContain(`- T${t2}: J`);

    const t3 = await w.create();
    await w.approve(t3);
    expect(await poll(w, api, 1)).toBe(204);
    expect(w.state.jobs[w.ticket(t3).job_id!]!.state).toBe("queued");
    expect(await poll(w, api, 2)).toBe(200); // only the runner of the last attempt is paused
  });

  test("a build that pushed, or found nothing to change, between the two parks keeps it from being raised", async () => {
    for (const between of ["pushed", "no-change"] as const) {
      const { w } = await world();
      await parkEnv(w);
      const t = await w.create();
      await w.approve(t);
      if (between === "pushed") {
        await w.lease(t);
        await w.push(t);
      } else {
        await report(w, t, 1, NO_CHANGE);
      }
      expect(Object.values(w.state.jobs).filter((j) => j.ticket_id === t).map((j) => j.outcome)).toContain(between);
      await parkEnv(w);
      await w.alarm();
      expect(tripped(w)).toEqual([]);
      await parkEnv(w); // two in a row since that build
      await w.alarm();
      expect(open(w)).toHaveLength(1);
    }
  });

  test("the report that parks the second ticket pauses its runner at once, before any alarm: the next lease is refused", async () => {
    const { w, api } = await world();
    await parkEnv(w);
    const t3 = await w.create();
    await w.approve(t3); // queued before the second park, so a woken poll could take it
    const t2 = await parkEnv(w);
    expect(w.ticket(t2).park_reason).toBe("budget-env");
    expect(open(w).map((f) => f.subject)).toEqual(["R1"]); // no alarm has run since
    const job = w.ticket(t3).job_id!;
    await w.lease(t3, 1); // a grant to R1 sent straight to the server, still before any alarm, is refused
    expect(w.state.jobs[job]!.state).toBe("queued");
    expect(await poll(w, api, 1)).toBe(204);
  });

  test("a lease that expires and parks the second ticket within the event of a poll's grant pauses that runner before the grant applies", async () => {
    const { w, api } = await world();
    const t1 = await parkEnv(w);
    const t3 = await w.create();
    await w.approve(t3); // queued first: the poll asks for it
    const t2 = await w.create();
    await w.approve(t2);
    while (w.ticket(t2).env_used < w.ticket(t2).max_env) await report(w, t2, 1, ENV_FAIL); // one attempt left
    const minting = gate();
    w.github.gates.mintToken = minting.promise;
    const body = JSON.stringify({ limited: false, config_hash: w.factory.config_hash, protocol: RUNNER_PROTOCOL });
    const reply = api.handle(new Request("http://factory/runner/lease", { method: "POST", headers: { authorization: `Bearer ${credential(1)}` }, body }));
    await vi.waitFor(() => expect(w.github.count("mintToken")).toBe(1)); // R1 was free and not paused: the poll is making t3's token
    await w.lease(t2, 1); // t2's last attempt goes to R1 meanwhile, and expires before any alarm
    w.clock.advance(ENV.config.timers.lease_ttl_s * 1000 + 1);
    expect(tripped(w)).toEqual([]);

    // The grant's own event expires that lease in `submit`, parking t2: R1 is paused before the grant applies.
    const before = w.events().length;
    minting.open();
    expect((await reply).status).toBe(204);
    expect(w.state.jobs[w.ticket(t3).job_id!]!.state).toBe("queued");
    expect(w.ticket(t2).park_reason).toBe("budget-env");
    const taken = w.events().slice(before);
    const grant = taken.findIndex((e) => e.kind === "LeaseGranted");
    expect(taken[grant]!.rejected).not.toBe(null);
    const raised = taken.slice(0, grant).filter((e) => e.kind === "FaultRaised").map((e) => (e.payload as { class: string }).class);
    expect(raised).toContain("builds-failing"); // in the same `submit`: no alarm has run
    expect(open(w).map((f) => [f.subject, f.detail.tickets])).toMatchObject([["R1", [{ ticket: t1 }, { ticket: t2 }]]]);
  });

  test("a successful build after the second park, before the sweep runs, does not undo the streak", async () => {
    const { w } = await world();
    const a = await parkEnv(w);
    const b = await parkEnv(w);
    const t = await w.create();
    await w.approve(t);
    await w.lease(t, 2);
    await w.push(t);
    await w.alarm();
    expect(open(w).map((f) => [f.subject, f.detail.tickets])).toMatchObject([["R1", [{ ticket: a }, { ticket: b }]]]);
  });

  test("parks from before migration 6 was applied do not count: an old incident does not pause a runner on the deploy", async () => {
    const { w } = await world();
    const migrated = (ts: number) => w.db.exec("UPDATE schema_migrations SET applied_at = ? WHERE version = 6", [ts]);
    migrated(Number.MAX_SAFE_INTEGER); // the history before the deploy
    await parkEnv(w);
    await parkEnv(w);
    migrated(w.clock.now() + 1); // the deploy applies migration 6, after those events
    await w.alarm();
    expect(tripped(w)).toEqual([]);
    const c = await parkEnv(w);
    await w.alarm();
    expect(tripped(w)).toEqual([]); // one park since the deploy
    const d = await parkEnv(w);
    expect(open(w).map((f) => f.detail.tickets)).toMatchObject([[{ ticket: c }, { ticket: d }]]);
  });

  test("a park in the very millisecond migration 6 was applied counts", async () => {
    const { w } = await world();
    const migrated = (ts: number) => w.db.exec("UPDATE schema_migrations SET applied_at = ? WHERE version = 6", [ts]);
    migrated(Number.MAX_SAFE_INTEGER);
    const a = await parkEnv(w);
    migrated(w.db.exec("SELECT ts FROM events WHERE ticket_id = ? ORDER BY seq DESC LIMIT 1", [a])[0]!.ts as number);
    const b = await parkEnv(w);
    expect(open(w).map((f) => f.detail.tickets)).toMatchObject([[{ ticket: a }, { ticket: b }]]);
  });

  test("a park by a failed build on the work budget (BuildFail) counts; a park because a review asked for changes does not", async () => {
    const { w } = await world();
    const a = await parkEnv(w, 1, MODEL_FAIL);
    const r1 = await parkChanges(w);
    const r2 = await parkChanges(w);
    expect([a, r1, r2].map((t) => w.ticket(t).park_reason)).toEqual(["budget-work", "budget-work", "budget-work"]);
    await w.alarm();
    expect(tripped(w)).toEqual([]); // the review parks are not failed jobs, and each build in them pushed
    const b = await parkEnv(w, 1, MODEL_FAIL);
    expect(open(w)).toEqual([]); // the pushes of r1 and r2 lie between a and b
    const c = await parkEnv(w, 1, MODEL_FAIL);
    expect(w.ticket(c).park_reason).toBe("budget-work");
    expect(open(w).map((f) => f.detail.tickets)).toMatchObject([[{ ticket: b }, { ticket: c }]]);
    expect((open(w)[0]!.detail.tickets as { attempts: { failed_step: string }[] }[])[1]!.attempts[0]!.failed_step).toBe("model");
    expect(faultAction(open(w)[0]!)).toContain("ran out of attempts on failed jobs");
  });

  test("a review job that fails on the environment until its ticket parks counts, on the review's runner", async () => {
    const { w } = await world();
    const a = await parkEnv(w);
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    await w.push(t); // a build that pushed; the streak below is runner 2's, so `a` (runner 1's park) never counts in it
    await w.ciPass(t);
    const b = await parkEnv(w, 2);
    expect(open(w)).toEqual([]);
    for (let i = 0; w.ticket(t).phase === "review" && i < 10; i++) {
      const token = await w.lease(t, 2);
      const j = w.state.jobs[w.ticket(t).job_id!]!;
      await w.send("JobReported", {
        job: j.id, token, runner: 2, observation: null, diff: null,
        result: { sha: j.head_at_lease!, verdict: null, findings: [], failed_step: "clone", note: "clone: git fetch failed", usage: null, leak: false },
      }, "runner:2");
    }
    expect(w.ticket(t)).toMatchObject({ phase: "parked", park_reason: "budget-env" });
    expect(open(w).map((f) => [f.subject, f.detail.tickets])).toMatchObject([["R2", [{ ticket: b, review: false }, { ticket: t, review: true }]]]);
    // `diagnose` reads failed builds only: for the review's ticket the alert points to its failed job.
    const job = (open(w)[0]!.detail.tickets as { job: number }[])[1]!.job;
    expect(w.state.jobs[job]!.kind).toBe("review");
    const action = faultAction(open(w)[0]!)!;
    expect(action).toContain(`scripts/factory diagnose ${b}`);
    expect(action).toContain(`scripts/factory get jobs/${job}`);
    expect(action).not.toContain(`scripts/factory diagnose ${t}`);
    void a;
  });

  test("a lease that expires counts as a failed attempt of the runner it was granted to", async () => {
    const { w } = await world();
    await parkEnv(w, 2);
    const t = await w.create();
    await w.approve(t);
    for (let i = 0; w.ticket(t).phase === "build" && i < 10; i++) {
      await w.lease(t, 2);
      w.clock.advance(ENV.config.timers.lease_ttl_s * 1000 + 1);
      await w.alarm();
    }
    expect(w.ticket(t)).toMatchObject({ phase: "parked", park_reason: "budget-env" });
    await w.alarm();
    expect(open(w).map((f) => f.subject)).toEqual(["R2"]);
    expect((open(w)[0]!.detail.tickets as { attempts: { failed_step: string }[] }[])[1]!.attempts[0]!.failed_step).toBe("expired");
  });

  test("two parks in a row are two by the same runner: another runner's parks and successes do not count, its own success ends the streak (#337)", async () => {
    const { w } = await world();
    const a = await parkEnv(w, 1);
    await parkEnv(w, 2); // another runner's park: one each, nothing raised
    await w.alarm();
    expect(open(w)).toEqual([]);
    const other = await w.create();
    await w.approve(other);
    await report(w, other, 2, NO_CHANGE);
    expect(Object.values(w.state.jobs).find((j) => j.ticket_id === other)!.outcome).toBe("no-change");
    const b = await parkEnv(w, 1); // runner 1's second, past runner 2's park and success
    await w.alarm();
    expect(open(w).map((f) => [f.subject, (f.detail.tickets as { ticket: number }[]).map((x) => x.ticket)])).toEqual([["R1", [a, b]]]);

    const { w: w2 } = await world();
    await parkEnv(w2, 1);
    const own = await w2.create();
    await w2.approve(own);
    await report(w2, own, 1, NO_CHANGE);
    expect(Object.values(w2.state.jobs).find((j) => j.ticket_id === own)!.outcome).toBe("no-change");
    await parkEnv(w2, 1); // runner 1 built between its two parks
    await w2.alarm();
    expect(open(w2)).toEqual([]);
  });

  test("the walk reads at most PARKS_READ parks: a runner's park further back than that starts a new streak", async () => {
    // The walk reads runner 1's latest park, then `k` parks by runner 2, then runner 1's first: that is k + 2 reads.
    for (const [k, pauses] of [[PARKS_READ - 2, true], [PARKS_READ + 1, false]] as const) {
      const { w } = await world();
      const a = await parkEnv(w, 1);
      const park = w.db.exec(`SELECT seq FROM events WHERE ${FAILED_JOB_PARK} AND ticket_id = ?`, [a]);
      expect(park).toHaveLength(1);
      // Runner 2's parks, seeded as copies of that park's event on tickets of their own.
      for (let i = 1; i <= k; i++) {
        w.db.exec(
          `INSERT INTO events (ts, kind, actor, ticket_id, job_id, payload, actions, ticket_after, config_hash)
           SELECT ts, kind, 'runner:2', ticket_id + ?, job_id, json_set(payload, '$.runner', 2), actions, ticket_after, config_hash FROM events WHERE seq = ?`,
          [1000 + i, park[0]!.seq as number],
        );
      }
      expect(w.db.exec(`SELECT seq FROM events WHERE ${FAILED_JOB_PARK}`)).toHaveLength(k + 1);
      const b = await parkEnv(w, 1);
      await w.alarm();
      // Runner 2's seeded parks may raise its own fault; runner 1's is the one weighed here.
      const r1 = open(w).filter((f) => f.subject === "R1");
      expect(r1.map((f) => (f.detail.tickets as { ticket: number }[]).map((x) => x.ticket))).toEqual(pauses ? [[a, b]] : []);
    }
  });

  test("two parks in one sweep are each weighed for their own runner: runner 1's second park pauses it (#337)", async () => {
    const { w } = await world();
    const t1 = await parkEnv(w, 1);
    const t2 = await w.create();
    const t3 = await w.create();
    await w.approve(t2);
    await w.approve(t3); // runner 2's job id is the higher
    for (let i = 0; w.ticket(t2).phase === "build" && w.ticket(t3).phase === "build" && i < 10; i++) {
      await w.lease(t2, 1);
      await w.lease(t3, 2);
      w.clock.advance(ENV.config.timers.lease_ttl_s * 1000 + 1);
      await w.alarm();
    }
    expect([w.ticket(t2).park_reason, w.ticket(t3).park_reason]).toEqual(["budget-env", "budget-env"]);
    await w.alarm();
    expect(open(w).map((f) => [f.subject, (f.detail.tickets as { ticket: number }[]).map((x) => x.ticket)])).toEqual([["R1", [t1, t2]]]);
  });

  test("a ticket stopped or archived after it parked still counts", async () => {
    const { w } = await world();
    const a = await parkEnv(w);
    await w.send("TicketArchived", { ticket: a }, "owner:leo");
    const b = await parkEnv(w);
    await w.approve(b); // re-approved: no longer parked, but it parked
    await w.send("Stopped", { ticket: b }, "owner:leo");
    expect(w.ticket(b).phase).not.toBe("parked");
    await w.alarm();
    expect(open(w)).toHaveLength(1);
    expect(open(w)[0]!.detail).toMatchObject({ tickets: [{ ticket: a }, { ticket: b }] });
  });

  test("acknowledging lifts the pause and it is not raised again for the same tickets; a third park raises it again", async () => {
    const { w, api } = await world();
    await parkEnv(w);
    const t2 = await parkEnv(w);
    await w.alarm();
    const f = open(w)[0]!;
    await w.send("FaultAcked", { fault: f.id }, "owner:leo");
    await w.alarm();
    expect(w.state.faults[f.id]!.resolved_seq).not.toBe(null);
    expect(open(w)).toEqual([]);
    for (let i = 0; i < 3; i++) await w.alarm();
    expect(tripped(w)).toHaveLength(1); // not raised again for the same two tickets
    const t = await w.create();
    await w.approve(t);
    expect(await poll(w, api, 1)).toBe(200); // the pause is lifted

    // That build fails on the environment too: the third park in a row raises it again, for the latest two.
    const token = w.state.jobs[w.ticket(t).job_id!]!.token!;
    await w.send("JobReported", { job: w.ticket(t).job_id!, token, runner: 1, result: ENV_FAIL, observation: null, diff: null }, "runner:1");
    for (let i = 0; w.ticket(t).phase === "build" && i < 10; i++) await report(w, t, 1, ENV_FAIL);
    await w.alarm();
    expect(open(w)).toHaveLength(1);
    expect(open(w)[0]!.detail).toMatchObject({ tickets: [{ ticket: t2 }, { ticket: t }] });
  });

  test("the condition names the latest park as its start, and the runner of its last attempt", () => {
    const failedParks = [{ ticket: 5, seq: 40, runner: 3, attempt: null, job: 9, review: true }, { ticket: 4, seq: 20, runner: 1, attempt: null, job: 7, review: false }];
    expect(CONDITIONS["builds-failing"].raise({ failedParks } as never, 0, ENV.config.timers)).toEqual([
      { subject: "R3", detail: { runner: 3, tickets: [{ ticket: 4, job: 7, review: false, attempts: [] }, { ticket: 5, job: 9, review: true, attempts: [] }] }, since: 40 },
    ]);
    expect(CONDITIONS["builds-failing"].raise({ failedParks: failedParks.slice(0, 1) } as never, 0, ENV.config.timers)).toEqual([]);
    expect(BUILDS_FAILING_TICKETS).toBe(2);
  });
});
