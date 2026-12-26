// The Durable Object's logic with fake ports and a virtual clock: restarts,
// leases, the CI timeout, the observer, the alarm's schedule, and a rebuild
// after effects have run.
import { describe, expect, test, vi } from "vitest";
import { sha } from "../core/test/fixture.ts";
import type { TicketId } from "../core/types.ts";
import { DatabaseSync } from "node:sqlite";
import { ALARM_MS, HARD_LIMIT_GRACE_MS, factoryObject, type DurableState } from "./do.ts";
import type { SqlValue } from "./sql.ts";
import type { Sql } from "./sql.ts";
import { init, rebuild } from "./store.ts";
import { SCHEMA, dump, memory } from "./test/harness.ts";
import { ENV, World, gate } from "./test/world.ts";

const S = 1000;
const MIN = 60 * S;

async function world(runners = 1): Promise<[World, TicketId]> {
  const w = await new World().start(runners);
  return [w, await w.create()];
}

test("the Durable Object starts the factory, and keeps itself up for each alarm's work (waitUntil)", async () => {
  const db = new DatabaseSync(":memory:");
  const waited: Promise<unknown>[] = [];
  const alarms: number[] = [];
  const w = new World();
  const ctx: DurableState = {
    storage: {
      sql: {
        exec: (q: string, ...b: SqlValue[]) => ({
          toArray: () => db.prepare(q).all(...b) as Record<string, SqlValue>[],
          [Symbol.iterator]: () => db.prepare(q).iterate(...b) as Iterator<Record<string, SqlValue>>,
        }),
      },
      transactionSync: (fn) => {
        db.exec("BEGIN");
        try {
          const r = fn();
          db.exec("COMMIT");
          return r;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
      setAlarm: async (at) => void alarms.push(at),
    },
    blockConcurrencyWhile: (fn) => fn(),
    waitUntil: (p) => void waited.push(p),
  };
  const Obj = factoryObject(() => ({ github: w.github, alerts: w.alerts, clock: w.clock, env: ENV, schema: SCHEMA, config_hash: "c".repeat(64) }));
  const obj = new Obj(ctx, {});
  await vi.waitFor(() => expect(alarms).toHaveLength(1));
  await obj.alarm();
  await obj.alarm();
  expect(waited).toHaveLength(2);
  await Promise.all(waited);
});

describe("start", () => {
  test("a new database gets the schema and a factory row; a second start keeps the data", async () => {
    const w = new World();
    await w.factory.start();
    expect(w.state.factory).toMatchObject({ config_hash: "c".repeat(64), tick_at: w.clock.now(), main_sha: null, halted: false, next_token: 1 });
    await w.send("TicketCreated", { title: "a", body: "b" });
    await w.restart().start();
    expect(Object.keys(w.state.tickets)).toEqual(["1"]);
  });

  test("sets the first alarm", async () => {
    const w = await new World().start(0);
    expect(w.alarms).toEqual([w.clock.now() + ALARM_MS]);
  });
});

describe("restarts lose nothing and duplicate nothing", () => {
  test("between the commit and the effect: the next alarm carries it out", async () => {
    const [w, t] = await world();
    await w.toMerging(t);
    await w.restart().start();
    await w.alarm();
    expect(w.ticket(t).phase).toBe("merged");
    expect(w.github.count("mergePr")).toBe(1);
    expect(w.events("MergeAnswered")).toHaveLength(1);
  });

  test("in the middle of a merge call: running becomes pending, and the retry reads the PR first", async () => {
    const [w, t] = await world();
    const e = await w.toMerging(t);
    const dead = gate();
    w.github.gates.mergePr = dead.promise;
    void w.alarm(); // this server dies while its merge call is out
    await vi.waitFor(() => expect(w.github.count("mergePr")).toBe(1));
    expect(w.effects().find((x) => x.id === e.id)!.state).toBe("running");
    w.github.prs.set(50 + t, { ...w.github.pr(50 + t), merged: true, merge_sha: sha("merged before it died") });
    delete w.github.gates.mergePr;
    await w.restart().start();
    expect(w.effects().find((x) => x.id === e.id)!.state).toBe("pending");
    await w.alarm();
    expect(w.github.count("mergePr")).toBe(1);
    expect(w.events("MergeAnswered").map((a) => a.payload.merge_sha)).toEqual([sha("merged before it died")]);
    expect(w.effects().find((x) => x.id === e.id)).toMatchObject({ state: "done", attempts: 2 });
  });

  test("after the answer was applied, before the effect was marked done: found by its dedup key", async () => {
    const [w, t] = await world();
    const e = await w.toMerging(t);
    // A database that fails the effect's last write, as a server dying there would.
    const dying: Sql = {
      exec: (q, p) => {
        if (q.startsWith("UPDATE effects SET state = ?, result_seq")) throw new Error("died");
        return w.db.exec(q, p);
      },
      iterate: (q, p) => w.db.iterate(q, p),
      transaction: (fn) => w.db.transaction(fn),
    };
    w.restart(dying);
    await expect(w.alarm()).rejects.toMatchObject({ errors: expect.arrayContaining([expect.objectContaining({ message: "died" })]) });
    expect(w.ticket(t).phase).toBe("merged");
    const calls = w.github.calls.length;
    await w.restart().start();
    await w.alarm();
    const answer = w.events("MergeAnswered");
    expect(answer).toHaveLength(1);
    expect(w.effects().find((x) => x.id === e.id)).toMatchObject({ state: "done", result_seq: answer[0]!.seq, attempts: 2 });
    expect(w.github.calls.slice(calls).filter((c) => c.method === "mergePr" || (c.method === "observePr" && c.arg === 50 + t))).toEqual([]);
  });

  test("in the middle of a status post: posted again, and no row is duplicated", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    const dead = gate();
    w.github.gates.postStatus = dead.promise;
    void w.alarm();
    await vi.waitFor(() => expect(w.github.count("postStatus")).toBe(1));
    await vi.waitFor(() => expect(w.events("MainObserved")).toHaveLength(1)); // the rest of that alarm
    delete w.github.gates.postStatus;
    const before = dump(w.db, ["tickets", "jobs", "events", "faults"]);
    await w.restart().start();
    await w.alarm();
    expect(w.github.count("postStatus")).toBe(2);
    expect(dump(w.db, ["tickets", "jobs", "events", "faults"])).toBe(before);
    expect(w.effect("PostStatus").map((e) => e.state)).toEqual(["done"]);
  });
});

describe("restarts and writes that must not repeat", () => {
  test("a restart while the raise's alert is out opens no second issue", async () => {
    const w = await new World().start();
    await w.send("FaultRaised", { class: "effect-failed", subject: "effect:99", detail: {} }, "timer");
    w.alerts.loseResponse = true;
    await w.factory.alarm(); // the issue is opened; the answer never comes
    await vi.waitFor(() => expect(w.alerts.issues.size).toBe(1));
    w.alerts.loseResponse = false;
    await w.restart().start();
    await w.alarm();
    expect([...w.alerts.issues.values()]).toEqual([{ number: 100, open: true }]);
    expect(Object.values(w.state.faults)[0]).toMatchObject({ issue_number: 100, notify_count: 1 });
  });

  test("a restart while review findings are being posted posts them once", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    await w.ciPass(t);
    await w.lease(t);
    await w.review(t, "changes"); // a status with the findings
    const e = w.effect("PostStatus").at(-1)!;
    expect(e.payload).toMatchObject({ review_job: 2 });
    w.github.loseStatusResponse = true;
    await w.factory.alarm();
    await vi.waitFor(() => expect(w.github.comments.size).toBe(1));
    w.github.loseStatusResponse = false;
    await w.restart().start();
    await w.alarm();
    expect(w.effects().find((x) => x.id === e.id)!.state).toBe("done");
    expect([...w.github.comments]).toEqual([[2, 1]]);
  });
});

describe("leases", () => {
  async function leased(): Promise<[World, TicketId, number]> {
    const [w, t] = await world();
    await w.approve(t);
    const token = await w.lease(t);
    await w.alarm(); // the first reading of main
    return [w, t, token];
  }

  test("expire at 120 seconds of silence, and the alarm is set for that moment", async () => {
    const [w, t, token] = await leased();
    const at = w.state.jobs[1]!.leased_at! + 120 * S;
    w.clock.t = at - 10 * S;
    await w.alarm();
    expect(w.alarms.at(-1)).toBe(at);
    w.clock.t = at - 1;
    await w.alarm();
    expect(w.state.jobs[1]!.state).toBe("leased");
    w.clock.t = at;
    await w.alarm();
    const expired = w.events("LeaseExpired");
    expect(expired.map((e) => [e.payload, e.actor, e.ticket_id, e.actions])).toEqual([[{ job: 1, token }, "timer", t, ["Expire", "BuildEnvFail"]]]);
    expect(w.state.jobs[1]).toMatchObject({ state: "queued", gen: 1, token: null, expires_at: null });
  });

  test("a heartbeat moves the expiry to 120 seconds after it, and marks the runner seen", async () => {
    const [w, , token] = await leased();
    w.clock.advance(100 * S);
    expect(w.factory.heartbeat(1, token, 1)).toBe(true);
    expect(w.state.jobs[1]!.expires_at).toBe(w.clock.now() + 120 * S);
    expect(w.state.runners[1]!.last_seen_at).toBe(w.clock.now());
    w.clock.advance(120 * S - 1);
    await w.alarm();
    expect(w.state.jobs[1]!.state).toBe("leased");
    w.clock.advance(1);
    await w.alarm();
    expect(w.state.jobs[1]!.state).toBe("queued");
  });

  test("end at the hard limit despite heartbeats: the job's wall-clock limit plus 5 minutes", async () => {
    const [w, , token] = await leased();
    const job = w.state.jobs[1]!;
    const hard = job.leased_at! + job.inputs.limits.wall_s * S + HARD_LIMIT_GRACE_MS;
    expect(HARD_LIMIT_GRACE_MS).toBe(5 * 60 * S);
    while (w.clock.now() + 30 * S < hard) {
      w.clock.advance(30 * S);
      expect(w.factory.heartbeat(1, token, 1)).toBe(true);
      await w.alarm();
    }
    expect(w.state.jobs[1]!.state).toBe("leased");
    expect(w.alarms.at(-1)).toBe(Math.min(hard, w.clock.now() + ALARM_MS));
    w.clock.t = hard - 1;
    await w.alarm();
    expect(w.state.jobs[1]!.state).toBe("leased");
    w.clock.t = hard;
    expect(w.factory.heartbeat(1, token, 1)).toBe(false);
    await w.alarm();
    expect(w.events("LeaseExpired")).toHaveLength(1);
  });

  test("a heartbeat is refused for a dead token, another runner's lease, a job not leased, an unknown job, and a lease past its end", async () => {
    const [w, , token] = await leased();
    const expires = w.state.jobs[1]!.expires_at;
    expect(w.factory.heartbeat(1, token + 1, 1)).toBe(false);
    expect(w.factory.heartbeat(1, token, 2)).toBe(false);
    expect(w.factory.heartbeat(9, token, 1)).toBe(false);
    w.clock.t = expires!;
    expect(w.factory.heartbeat(1, token, 1)).toBe(false);
    expect(w.state.jobs[1]!.expires_at).toBe(expires);
    expect(w.state.runners[1]!.last_seen_at).toBe(null);
    await w.alarm();
    expect(w.state.jobs[1]!.state).toBe("queued");
    expect(w.factory.heartbeat(1, token, 1)).toBe(false);
  });

  test("a report that arrives after the lease ended, before the alarm, is stale: the lease is expired first", async () => {
    const [w, , token] = await leased();
    w.clock.t = w.state.jobs[1]!.expires_at! - 1000; // send() moves the clock one second: to the deadline
    const answer = await w.send("JobReported", {
      job: 1, token, runner: 1, observation: null, diff: null,
      result: { pushed: null, pr_number: null, failed_step: "clone", note: null, usage: null, leak: false },
    }, "runner:1");
    expect(answer.rejected).toBe("stale-token");
    expect(w.events().slice(-2).map((e) => [e.kind, e.rejected])).toEqual([["LeaseExpired", null], ["JobReported", "stale-token"]]);
  });

  test("a report a millisecond before the deadline is taken", async () => {
    const [w, , token] = await leased();
    w.clock.t = w.state.jobs[1]!.expires_at! - 1001;
    const answer = await w.send("JobReported", {
      job: 1, token, runner: 1, observation: null, diff: null,
      result: { pushed: null, pr_number: null, failed_step: "clone", note: null, usage: null, leak: false },
    }, "runner:1");
    expect(answer.rejected).toBe(null);
    expect(w.events("LeaseExpired")).toEqual([]);
  });

  test("seen marks a runner", async () => {
    const [w] = await world(2);
    w.factory.seen(2);
    expect(Object.values(w.state.runners).map((r) => r.last_seen_at)).toEqual([null, w.clock.now()]);
  });
});

describe("the CI timeout", () => {
  // A ticket in `ci` whose PR GitHub still reports pending, and the moment its CI times out.
  async function pending(): Promise<[World, TicketId, number]> {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    return [w, t, w.ticket(t).ci_since! + ENV.config.timers.ci_timeout_s * S];
  }

  test("CI still pending on the head after ci_timeout_s, by a reading taken then, is an error", async () => {
    const [w, t, at] = await pending();
    w.clock.t = at - 1;
    await w.alarm();
    expect(w.events("CiTimedOut")).toEqual([]);
    const reads = w.github.count("observePr");
    w.clock.t = at;
    await w.alarm();
    expect(w.github.count("observePr")).toBe(reads + 1);
    const out = w.events("CiTimedOut");
    expect(out.map((e) => [e.payload, e.ticket_id, e.actions.slice(0, 1)])).toEqual([[{ ticket: t, head_sha: w.ticket(t).head_sha }, t, ["CIDone"]]]);
  });

  test("a pass that the reading at the timeout finds is applied, and nothing times out", async () => {
    const [w, t, at] = await pending();
    w.clock.t = at - 1;
    await w.alarm();
    w.sync(t, { ci: { sha: w.ticket(t).head_sha!, state: "pass", runs: [9] } });
    w.clock.t = at;
    await w.alarm();
    expect(w.events("CiTimedOut")).toEqual([]);
    expect(w.events("PrObserved").at(-1)!.actions).toContain("CIDone");
    expect(w.ticket(t).ci).not.toBe("pending");
  });

  test("a head moved by the reading at the timeout is not timed out", async () => {
    const [w, t, at] = await pending();
    w.clock.t = at - 1;
    await w.alarm();
    w.sync(t, { head_sha: sha("moved"), ci: { sha: sha("moved"), state: "pending", runs: [] } });
    w.clock.t = at;
    await w.alarm();
    expect(w.events("PrObserved").at(-1)!.actions).toEqual(["OtherPush"]);
    expect(w.events("CiTimedOut")).toEqual([]);
  });

  test("if the PR cannot be read, the timeout waits for a reading, without an alarm at once", async () => {
    const [w, , at] = await pending();
    w.clock.t = at - 1;
    await w.alarm();
    w.github.failures.observePr = 1;
    w.clock.t = at;
    await w.alarm();
    expect(w.events("CiTimedOut")).toEqual([]);
    await w.alarm(); // the stuck fault raised in that alarm sends its alert
    expect(w.events("CiTimedOut")).toEqual([]);
    expect(w.alarms.at(-1)).toBeGreaterThan(w.clock.now());
    w.clock.advance(60 * S);
    await w.alarm();
    expect(w.events("CiTimedOut")).toHaveLength(1);
  });

  test("after a failed reading, a new observe_due lets the timeout read again at once", async () => {
    const [w, t, at] = await pending();
    w.clock.t = at - 1;
    await w.alarm();
    w.github.failures.observePr = 1;
    w.clock.t = at;
    await w.alarm();
    expect(w.events("CiTimedOut")).toEqual([]);
    await w.send("PrObserved", w.sync(t, { main_sha: sha("m9") }), "github"); // main moved: logged, a new observe_due
    await w.alarm();
    expect(w.events("CiTimedOut")).toHaveLength(1);
  });

  test("CI pending times out in any phase, not only in ci: here, a ticket stopped while CI ran", async () => {
    const [w, t, at] = await pending();
    await w.send("Stopped", { ticket: t });
    expect(w.ticket(t)).toMatchObject({ phase: "hold", ci: "pending" });
    w.clock.t = at;
    await w.alarm();
    expect(w.events("CiTimedOut").map((e) => e.actions)).toEqual([["CIDone"]]);
  });

  test("a rerun held back by a halt longer than ci_timeout_s is not timed out; after it is sent, the timeout counts from then", async () => {
    const [w, t] = await pending();
    await w.send("PrObserved", w.sync(t, { ci: { sha: w.ticket(t).head_sha!, state: "fail", runs: [1] } }), "github"); // CiRetry: a rerun
    const rerun = w.effect("RerunCi").at(-1)!;
    await w.send("Halted", { reason: "owner", note: null });
    const timeout = ENV.config.timers.ci_timeout_s * S;
    w.clock.advance(timeout + 60 * S);
    await w.alarm();
    expect(w.events("CiTimedOut")).toEqual([]);
    expect(w.alarms.at(-1)).toBeGreaterThan(w.clock.now()); // nothing is due while it waits
    await w.send("Resumed", {});
    await w.alarm(); // the rerun is sent now
    expect(w.effects().find((e) => e.id === rerun.id)!.state).toBe("done");
    const sent = w.clock.now();
    w.clock.t = sent + timeout - 1;
    await w.alarm();
    expect(w.events("CiTimedOut")).toEqual([]);
    w.clock.t = sent + timeout;
    await w.alarm();
    expect(w.events("CiTimedOut")).toHaveLength(1);
  });

  test("the time a rerun was sent survives a restart: the timeout still counts from it", async () => {
    const [w, t] = await pending();
    await w.send("PrObserved", w.sync(t, { ci: { sha: w.ticket(t).head_sha!, state: "fail", runs: [1] } }), "github"); // CiRetry: a rerun
    await w.send("Halted", { reason: "owner", note: null });
    const timeout = ENV.config.timers.ci_timeout_s * S;
    w.clock.advance(timeout + 60 * S);
    await w.alarm();
    await w.send("Resumed", {});
    await w.alarm(); // the rerun is sent now
    const sent = w.clock.now();
    await w.restart().start();
    w.clock.t = sent + timeout - 1;
    await w.alarm();
    expect(w.events("CiTimedOut")).toEqual([]);
    w.clock.t = sent + timeout;
    await w.alarm();
    expect(w.events("CiTimedOut")).toHaveLength(1);
  });

  test("a check GitHub never closed is re-run once; then the timeout decides, counted from that re-run (#383)", async () => {
    const [w, t] = await pending();
    const ci = { sha: w.ticket(t).head_sha!, state: "pending" as const, runs: [1, 2], unclosed: [2] };
    await w.send("PrObserved", w.sync(t, { ci }), "github");
    expect(w.events("PrObserved").at(-1)!.actions).toEqual(["CIDone", "CiEnv"]);
    await w.alarm(); // the re-run is sent now
    expect(w.effect("RerunCi").map((e) => [e.payload, e.state])).toEqual([[{ ticket: t, sha: ci.sha, runs: [2] }, "done"]]);
    const sent = w.clock.now();
    const timeout = ENV.config.timers.ci_timeout_s * S;
    w.clock.t = sent + timeout - 1;
    await w.alarm(); // GitHub still holds it open: read again, and not re-run again
    expect(w.events("CiTimedOut")).toEqual([]);
    expect(w.effect("RerunCi")).toHaveLength(1);
    w.clock.t = sent + timeout;
    await w.alarm();
    expect(w.events("CiTimedOut").map((e) => e.actions)).toEqual([["CIDone", "CiEnv"]]); // as any timeout: its own re-run
    expect(w.effect("RerunCi").at(-1)!.payload).toEqual({ ticket: t, sha: ci.sha, runs: [2] });
  });

  test("every check unclosed, its re-run failing and the check closed as passed before it is sent: review, not parked (#383)", async () => {
    const [w, t] = await pending();
    const ci = { sha: w.ticket(t).head_sha!, state: "pending" as const, runs: [1], unclosed: [1] };
    await w.send("PrObserved", w.sync(t, { ci }), "github");
    expect(w.events("PrObserved").at(-1)!.actions).toEqual(["CIDone", "CiEnv"]);
    w.sync(t, { ci: { sha: ci.sha, state: "pass", runs: [1] } }); // GitHub closes it under the same id
    w.github.failures.rerunCi = 1000; // the re-run finds nothing to re-run
    const timeout = ENV.config.timers.ci_timeout_s * S;
    for (let i = 0; i < 10 && w.ticket(t).phase === "ci"; i++) {
      w.clock.advance(timeout);
      await w.alarm();
    }
    expect(w.ticket(t).phase).toBe("review");
  });

  test("a rerun whose call is still out holds back the timeout of its head", async () => {
    const [w, t] = await pending();
    await w.send("PrObserved", w.sync(t, { ci: { sha: w.ticket(t).head_sha!, state: "fail", runs: [1] } }), "github"); // CiRetry: a rerun
    const out = gate();
    w.github.gates.rerunCi = out.promise;
    await w.factory.alarm(); // the rerun's call goes out, and stays out
    w.clock.advance(ENV.config.timers.ci_timeout_s * S + 60 * S);
    await w.factory.alarm();
    delete w.github.gates.rerunCi;
    out.open();
    await w.factory.settled();
    expect(w.events("CiTimedOut")).toEqual([]);
  });

  test("a rerun held back for an older head does not hold back the timeout of the head pushed since", async () => {
    const [w, t] = await pending();
    await w.send("PrObserved", w.sync(t, { ci: { sha: w.ticket(t).head_sha!, state: "fail", runs: [1] } }), "github"); // a rerun for A
    await w.send("Halted", { reason: "owner", note: null });
    const b = sha("B");
    await w.send("PrObserved", w.sync(t, { head_sha: b, ci: { sha: b, state: "pending", runs: [] } }), "github"); // B pushed
    const at = w.ticket(t).ci_since! + ENV.config.timers.ci_timeout_s * S;
    w.clock.t = at;
    await w.alarm();
    expect(w.events("CiTimedOut").map((e) => e.payload)).toEqual([{ ticket: t, head_sha: b }]);
    await w.send("Resumed", {});
    await w.alarm();
    expect(w.effect("RerunCi").map((e) => e.state)).toContain("dropped");
  });

  test("while a rerun waits to be sent, no alarm is set for its CI's old deadline", async () => {
    const [w, t, at] = await pending();
    await w.send("PrObserved", w.sync(t, { ci: { sha: w.ticket(t).head_sha!, state: "fail", runs: [1] } }), "github");
    await w.send("Halted", { reason: "owner", note: null });
    w.clock.t = at - 10 * S;
    await w.alarm();
    expect(w.alarms.at(-1)).toBe(w.clock.now() + ALARM_MS);
  });

  test("a ticket whose PR cannot be read at its timeout stops no other ticket's timeout", async () => {
    const [w, t] = await pending();
    const u = await w.create();
    await w.approve(u);
    await w.lease(u);
    await w.push(u);
    w.github.prs.delete(50 + t); // t's PR cannot be read
    const at = w.ticket(u).ci_since! + ENV.config.timers.ci_timeout_s * S;
    w.clock.t = at - 1;
    await w.alarm(); // t's reading fails, and waits a sweep
    w.clock.t = at; // both are past their timeout; t, first by id, may not be read yet
    await w.alarm();
    expect(w.events("CiTimedOut").map((e) => e.ticket_id)).toEqual([u]);
  });

  // #303: a head behind main whose CI never started has only ci_start_s. `runs` are what GitHub shows, still pending.
  async function open(behind: boolean, runs: number[]): Promise<[World, TicketId, number, number]> {
    const [w, t, full] = await pending();
    w.sync(t, { behind_by: behind ? 1 : 0, ...(behind ? { main_sha: sha("m9") } : {}), ci: { sha: w.ticket(t).head_sha!, state: "pending", runs } });
    return [w, t, w.ticket(t).ci_since! + ENV.config.timers.ci_start_s * S, full];
  }
  const alarmAt = async (w: World, at: number) => { w.clock.t = at; await w.alarm(); return w.events("CiTimedOut").length; };

  test("a behind head with no CI run times out at ci_start_s, by an alarm set for it, and main is brought in", async () => {
    const [w, t, start] = await open(true, []);
    expect(await alarmAt(w, start - 10 * S)).toBe(0);
    expect(w.ticket(t).up_to_date).toBe(false);
    expect(w.alarms.at(-1)).toBe(start);
    expect(await alarmAt(w, start - 1)).toBe(0);
    expect(await alarmAt(w, start)).toBe(1);
    expect(w.effect("UpdateBranch")).toHaveLength(1);
    expect(w.effect("RerunCi")).toEqual([]);
  });

  test("an up-to-date head with no CI run keeps ci_timeout_s", async () => {
    const [w, , start, full] = await open(false, []);
    for (const at of [start, start + MIN, full - 1]) expect(await alarmAt(w, at)).toBe(0);
    expect(await alarmAt(w, full)).toBe(1);
  });

  test("a behind head whose pending run was seen keeps ci_timeout_s, across a restart too", async () => {
    const [w, , start, full] = await open(true, [7]);
    for (const at of [start - 1, start, start + MIN]) expect(await alarmAt(w, at)).toBe(0);
    await w.restart().start();
    expect(await alarmAt(w, start + 2 * MIN)).toBe(0);
    const reads = w.github.count("observePr");
    expect(await alarmAt(w, start + 2 * MIN + S)).toBe(0); // and it is not read again at every alarm
    expect(w.github.count("observePr")).toBe(reads);
    expect(await alarmAt(w, full - 1)).toBe(0);
    expect(await alarmAt(w, full)).toBe(1);
  });

  test("a run that the reading at ci_start_s first shows stops the timeout", async () => {
    const [w, t, start, full] = await open(true, []);
    expect(await alarmAt(w, start - 1)).toBe(0);
    w.sync(t, { behind_by: 1, main_sha: sha("m9"), ci: { sha: w.ticket(t).head_sha!, state: "pending", runs: [7] } });
    expect(await alarmAt(w, start)).toBe(0);
    expect(await alarmAt(w, full)).toBe(1);
  });

  test("the alarm is set for the timeout", async () => {
    const [w, , at] = await pending();
    w.github.failures.observePr = 1000;
    w.clock.t = at - 10 * S;
    await w.alarm(); // reads fail, and are due again in a minute
    expect(w.alarms.at(-1)).toBe(at);
  });
});

describe("the observer", () => {
  // A ticket in `ci` with an open PR, read by the alarm from now on.
  async function inCi(): Promise<[World, TicketId]> {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    return [w, t];
  }

  // #180: a reading whose only change is the owner's reviews it found on a diff (the first-sighting baseline) is
  // kept: without it, no later approval could count. Here, as migration 3 leaves a ticket waiting on the owner.
  test("a reading that only records the owner's reviews on a diff is kept, so a later approval counts", async () => {
    const [w, t] = await inCi();
    await w.ciPass(t);
    await w.lease(t);
    await w.review(t);
    await w.send("PrObserved", w.sync(t, { owner_lane: true, owner_review: null }), "github");
    expect(w.ticket(t).phase).toBe("owner");
    w.db.exec("UPDATE tickets SET owner_reviews = NULL WHERE id = ?", [t]);
    const logged = w.events("PrObserved").length;
    w.clock.t = w.ticket(t).observe_due!;
    await w.alarm();
    expect(w.events("PrObserved")).toHaveLength(logged + 1);
    expect(w.ticket(t).owner_reviews).toEqual({ accepted: null, seen: { fp: w.ticket(t).diff_fp, ids: [] } });
    w.sync(t, { owner_lane: true, owner_review: { state: "approved", id: "7", present: "7", on_head: true } });
    w.clock.t = w.ticket(t).observe_due!;
    await w.alarm();
    expect(w.ticket(t)).toMatchObject({ owner_ok: true, owner_reviews: { accepted: { id: "7" } } });
  });

  test("a reading that changes something is applied; one that changes nothing is not logged, and waits a sweep", async () => {
    const [w, t] = await inCi();
    const due = w.ticket(t).observe_due!;
    expect(due).toBe(w.clock.now() + ENV.config.timers.sweep_active_s * S);
    w.clock.t = due - 1;
    await w.alarm();
    expect(w.github.count("observePr")).toBe(0);
    w.clock.t = due;
    await w.alarm();
    expect(w.github.count("observePr")).toBe(1);
    expect(w.events("PrObserved")).toHaveLength(0); // CI still pending: nothing changed
    w.clock.t = due + 60 * S - 1;
    await w.alarm();
    expect(w.github.count("observePr")).toBe(1);
    w.sync(t, { ci: { sha: w.ticket(t).head_sha!, state: "pass", runs: [5] } });
    w.clock.t = due + 60 * S;
    await w.alarm();
    expect(w.github.count("observePr")).toBe(2);
    const read = w.events("PrObserved");
    expect(read.map((e) => [e.actor, e.ticket_id, e.actions])).toEqual([["github", t, ["CIDone", "CiPass"]]]);
    expect(w.ticket(t)).toMatchObject({ phase: "review", observed_at: w.clock.now(), observed_seq: read[0]!.seq });
  });

  test("a build or review ticket that read nothing new waits the longer sweep", async () => {
    const [w, t] = await inCi();
    await w.ciPass(t); // review: swept every sweep_job_s
    const due = w.ticket(t).observe_due!;
    w.clock.t = due;
    await w.alarm();
    w.clock.t = due + ENV.config.timers.sweep_job_s * S - 1;
    await w.alarm();
    expect(w.github.count("observePr")).toBe(1);
    w.clock.advance(1);
    await w.alarm();
    expect(w.github.count("observePr")).toBe(2);
  });

  test("a reading whose call fails is discarded, and the PR is read again at its next sweep", async () => {
    const [w, t] = await inCi();
    w.sync(t, { head_sha: sha("moved") });
    w.github.failures.observePr = 1;
    w.clock.t = w.ticket(t).observe_due!;
    await w.alarm();
    expect(w.events("PrObserved")).toEqual([]);
    w.clock.advance(60 * S - 1);
    await w.alarm();
    expect(w.github.count("observePr")).toBe(1);
    w.clock.advance(1);
    await w.alarm();
    expect(w.events("PrObserved").map((e) => e.actions)).toEqual([["OtherPush"]]);
  });

  test("a new observe_due from step is read at once, whatever the last quiet reading said", async () => {
    const [w, t] = await world();
    await w.toMerge(t); // granted the slot: observe_due is now
    expect(w.ticket(t).observe_due).toBe(w.clock.now());
    expect(w.alarms.at(-1)).toBe(w.clock.now());
    await w.alarm();
    expect(w.events("PrObserved").at(-1)!.actions).toEqual(["RequestMerge"]);
  });

  test("while a merge call is out, the ticket's PR is not read: the answer comes first", async () => {
    const [w, t] = await world();
    await w.toMerging(t);
    const hang = gate();
    w.github.gates.mergePr = hang.promise;
    await w.factory.alarm(); // the merge call starts, and hangs
    await vi.waitFor(() => expect(w.github.count("mergePr")).toBe(1));
    const reads = w.github.count("observePr");
    w.clock.advance(10 * 60 * S);
    await w.factory.alarm();
    expect(w.github.count("observePr")).toBe(reads);
    hang.open();
    await w.factory.settled();
  });

  test("a reading whose only consequence is an effect is applied", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    await w.ciPass(t);
    await w.lease(t);
    await w.send("PrObserved", w.sync(t, { behind_by: 1 }), "github"); // main moved while it was reviewed
    await w.review(t); // granted the slot, behind main
    await w.alarm();
    expect(w.events("PrObserved").at(-1)!.actions).toEqual([]);
    expect(w.effect("UpdateBranch")).toHaveLength(1);
  });

  test("a main reading begun before a PR's reading recorded a newer main is not applied", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    w.github.main = { main_sha: sha("m-old"), ci: "fail" }; // red, and already replaced
    const hold = gate();
    w.github.gates.observeMain = hold.promise;
    const alarm = w.alarm();
    await vi.waitFor(() => expect(w.github.count("observeMain")).toBe(1));
    await w.send("PrObserved", w.sync(t, { main_sha: sha("m-new") }), "github");
    expect(w.state.factory.main_sha).toBe(sha("m-new"));
    hold.open();
    await alarm;
    expect(w.events("MainObserved")).toEqual([]);
    expect(w.state.factory).toMatchObject({ main_sha: sha("m-new"), halted: false });
  });

  test("an effect that becomes due while the alarm's work is out is carried out in that alarm", async () => {
    const [w, t] = await world();
    await w.toMerging(t);
    await w.alarm(); // the merge, then the status its answer requests
    expect(w.ticket(t).phase).toBe("merged");
    const merged = w.effect("PostStatus").filter((e) => (e.payload as { phase: string }).phase === "merged");
    expect(merged.map((e) => e.state)).toEqual(["done"]);
  });

  test("the alarm waits for its readings before it goes on", async () => {
    const [w, t] = await inCi();
    const hold = gate();
    w.github.gates.observePr = hold.promise;
    w.clock.t = w.ticket(t).observe_due!;
    let done = false;
    const a = w.alarm().then(() => (done = true));
    await vi.waitFor(() => expect(w.github.count("observePr")).toBe(1));
    await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);
    hold.open();
    await a;
    expect(done).toBe(true);
  });

  test("main is read every sweep while a ticket is busy, and logged only if it changed something", async () => {
    const [w, t] = await world();
    await w.alarm();
    expect(w.github.count("observeMain")).toBe(0); // nothing busy
    await w.approve(t);
    await w.alarm();
    expect(w.github.count("observeMain")).toBe(1);
    expect(w.events("MainObserved").map((e) => e.payload)).toEqual([{ main_sha: sha("m0"), ci: "pass" }]);
    expect(w.alarms.at(-1)).toBe(w.clock.now() + ALARM_MS);
    w.clock.advance(60 * S - 1);
    await w.alarm();
    expect(w.github.count("observeMain")).toBe(1);
    w.clock.advance(1);
    await w.alarm();
    expect(w.github.count("observeMain")).toBe(2);
    expect(w.events("MainObserved")).toHaveLength(1); // the same main, still green
    w.github.main = { main_sha: sha("m1"), ci: "pass" };
    w.github.failures.observeMain = 1;
    w.clock.advance(60 * S);
    await w.alarm();
    expect(w.events("MainObserved")).toHaveLength(1); // failed: discarded
    w.clock.advance(60 * S);
    await w.alarm();
    expect(w.events("MainObserved").map((e) => e.payload.main_sha)).toEqual([sha("m0"), sha("m1")]);
  });

  test("the alarm is set for a PR's reading when it is the first thing due", async () => {
    const [w, t] = await inCi();
    const due = w.ticket(t).observe_due!;
    w.clock.t = due - 30 * S;
    await w.alarm(); // main is read now, and next a minute from now
    w.clock.t = due - 10 * S;
    await w.alarm();
    expect(w.alarms.at(-1)).toBe(due);
  });

  test("the alarm is set for a quiet ticket's next reading, and for main's", async () => {
    const [w, t] = await inCi();
    w.clock.t = w.ticket(t).observe_due!;
    await w.alarm(); // a quiet reading of the PR, and of main
    const next = w.clock.now() + 60 * S;
    w.clock.advance(50 * S);
    await w.send("RunnerDisabled", { runner: 1 });
    expect(w.alarms.at(-1)).toBe(next);
  });
});

describe("the alarm", () => {
  test("writes tick_at last, after the events it offered", async () => {
    const [w] = await world();
    w.clock.advance(5 * S);
    await w.alarm();
    expect(w.state.factory.tick_at).toBe(w.clock.now());
  });

  test("is never set in the past, and at most ALARM_MS ahead", async () => {
    const [w, t] = await world();
    await w.approve(t); // main is due to be read: at once
    expect(w.alarms.at(-1)).toBe(w.clock.now());
    await w.alarm();
    expect(w.alarms.at(-1)).toBe(w.clock.now() + ALARM_MS);
    w.clock.advance(ALARM_MS * 10); // main long overdue
    await w.send("RunnerDisabled", { runner: 1 });
    expect(w.alarms.at(-1)).toBe(w.clock.now());
  });

  test("an effect written by a submit is due at once", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t); // a PostStatus is due at this event's time
    expect(w.alarms.at(-1)).toBe(w.clock.now());
  });
});

test("a rebuild after effects ran brings none of them back as pending", async () => {
  const [w, t] = await world();
  await w.toMerging(t);
  const u = await w.create(); // a second ticket, whose lease a heartbeat moves
  await w.approve(u);
  const token = await w.lease(u);
  w.clock.advance(1000);
  expect(w.factory.heartbeat(w.ticket(u).job_id!, token, 1)).toBe(true);
  w.github.failures.postStatus = 1;
  await w.alarm();
  w.factory.seen(1);
  await w.send("FaultRaised", { class: "stuck", subject: `T${t}`, detail: {} }, "timer");
  await w.alarm();
  expect(w.effects().map((e) => e.state)).toContain("done");
  expect(w.effects().map((e) => e.state)).toContain("pending"); // the status that failed once, waiting
  const into = memory();
  init(into, SCHEMA, { ...w.state.factory, tick_at: 0, halted: false, halt_reason: null, halt_seq: null, main_sha: null, main_seen_at: null, baseline_sha: null, baseline: "unknown", next_token: 1 });
  rebuild(w.db, into, ENV);
  expect(dump(into)).toBe(dump(w.db));
  expect(into.exec("SELECT id FROM effects WHERE state = 'pending'")).toEqual(w.db.exec("SELECT id FROM effects WHERE state = 'pending'"));
});

test("rebuild refuses a source that lacks a row it rebuilt", async () => {
  const [w] = await world();
  await w.send("FaultRaised", { class: "stuck", subject: "T1", detail: {} }, "timer");
  const from = memory();
  init(from, SCHEMA, w.state.factory);
  const into = memory();
  init(into, SCHEMA, w.state.factory);
  for (const e of w.db.exec("SELECT * FROM events ORDER BY seq")) {
    from.exec(`INSERT INTO events (${Object.keys(e).join(", ")}) VALUES (${Object.keys(e).map(() => "?").join(", ")})`, Object.values(e) as never);
  }
  expect(() => rebuild(from, into, ENV)).toThrow("runners 1 is not in the source");
});

describe("a call that never settles, or work that throws, stops nothing else", () => {
  test("a status post that hangs across two alarms: leases expire, faults are raised, tick_at moves, a later merge is made", async () => {
    const [w, t] = await world(3);
    const u = await w.create();
    await w.approve(u);
    await w.lease(u, 3); // a lease that will expire while the post hangs
    w.github.gates.postStatus = new Promise(() => undefined); // never settles
    await w.approve(t);
    await w.lease(t);
    await w.push(t); // its PostStatus starts at the next alarm, and hangs
    await w.factory.alarm();
    await vi.waitFor(() => expect(w.github.count("postStatus")).toBeGreaterThan(0));
    expect(w.state.factory.tick_at).toBe(w.clock.now());
    expect(w.alarms.at(-1)).toBeGreaterThan(w.clock.now());
    // Later: the ticket reaches the merge while the first post still hangs.
    await w.ciPass(t);
    await w.lease(t);
    await w.review(t);
    await w.send("PrObserved", w.github.pr(50 + t), "github");
    w.clock.advance(ENV.config.timers.lease_ttl_s * S);
    await w.factory.alarm();
    await vi.waitFor(() => expect(w.ticket(t).phase).toBe("merged"));
    expect(w.events("LeaseExpired").map((e) => e.ticket_id)).toEqual([u]);
    expect(w.state.factory.tick_at).toBe(w.clock.now());
    expect(w.effect("PostStatus").some((e) => e.state === "running")).toBe(true);
  });

  test("a reading that step throws on is discarded: the alarm still raises faults, writes tick_at and sets the next alarm, then throws", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    w.github.prs.set(50 + t, { ...w.github.pr(50 + t), ci: null as never }); // a broken reading
    await w.send("MainObserved", { main_sha: sha("m0"), ci: "fail" }, "github"); // a halt: a fault to raise
    w.clock.t = w.ticket(t).observe_due!;
    await expect(w.alarm()).rejects.toBeInstanceOf(AggregateError);
    expect(Object.values(w.state.faults).map((f) => f.class)).toContain("halted");
    expect(w.state.factory.tick_at).toBe(w.clock.now());
    expect(w.alarms.at(-1)).toBeGreaterThan(w.clock.now());
    expect(w.events("PrObserved")).toEqual([]);
    const reads = w.github.count("observePr");
    await w.alarm().catch(() => undefined); // the reading waits its sweep: it is not taken, and thrown on, at every alarm
    expect(w.github.count("observePr")).toBe(reads);
  });

  test("an answer that apply throws on is a failed attempt: backed off as answer-failed, not left running", async () => {
    const [w, t] = await world();
    const e = await w.toMerging(t);
    // GitHub refuses the merge, and the reading it attaches is broken: step throws on it.
    w.github.prs.set(50 + t, { ...w.github.pr(50 + t), head_sha: sha("theirs"), ci: null as never });
    await w.alarm(); // recorded on the effect, not thrown
    expect(w.effects().find((x) => x.id === e.id)).toMatchObject({ state: "pending", attempts: 1, error: "answer-failed", due: w.clock.now() + 5 * S });
    expect(w.events("MergeAnswered")).toEqual([]);
  });

  test("an EffectFailed that cannot be recorded still leaves the effect failed, and its fault is raised once", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    const e = w.effect("PostStatus").at(-1)!;
    w.github.failures.postStatus = 100;
    const failing: Sql = {
      exec: (q, p) => {
        if (q.startsWith("INSERT INTO events") && p?.includes("EffectFailed")) throw new Error("disk full");
        return w.db.exec(q, p);
      },
      iterate: (q, p) => w.db.iterate(q, p),
      transaction: (fn) => w.db.transaction(fn),
    };
    w.restart(failing);
    await w.factory.start();
    for (const wait of [0, 5, 15, 60, 300]) (w.clock.advance(wait * S), await w.alarm().catch(() => undefined));
    expect(w.effects().find((x) => x.id === e.id)).toMatchObject({ state: "failed", result_seq: null, error: "call-failed" });
    await w.alarm();
    const faults = () => Object.values(w.state.faults).filter((f) => f.class === "effect-failed");
    expect(faults().map((f) => f.subject)).toEqual([`effect:${e.id}`]);
    await w.send("FaultAcked", { fault: faults()[0]!.id });
    await w.alarm();
    await w.alarm();
    expect(faults().map((f) => f.resolved_seq !== null)).toEqual([true]); // resolved, and not raised again
  });

  test("an acknowledgement that cannot be recorded is thrown by the next alarm, not dropped (#216)", async () => {
    const [w] = await world();
    const failing: Sql = {
      exec: (q, p) => {
        if (q.startsWith("INSERT INTO events") && p?.includes("FaultAcked")) throw new Error("disk full");
        return w.db.exec(q, p);
      },
      iterate: (q, p) => w.db.iterate(q, p),
      transaction: (fn) => w.db.transaction(fn),
    };
    w.restart(failing);
    await w.factory.start();
    await w.send("FaultRaised", { class: "stuck", subject: "T1", detail: {} }, "server");
    await w.alarm(); // its alert opens an issue
    for (const issue of w.alerts.issues.values()) issue.open = false;
    w.clock.advance(ENV.config.timers.sweep_active_s * S);
    const err = await w.alarm().catch((e: unknown) => e); // the sweep reads the issue closed, and the write fails
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).errors.map((e: Error) => e.message)).toEqual(["disk full"]);
  });

  test("a rejected event does not count as the ticket's event: it is still stuck", async () => {
    const [w, t] = await world();
    await w.approve(t); // build, with no runner to take the job
    const stuck = w.clock.now() + ENV.config.timers.stuck_s * S;
    w.clock.t = stuck - 1000;
    expect(await w.factory.submit({ ts: w.clock.now(), actor: "owner:leo", ticket_id: t, dedup: null, kind: "Approved", payload: { ticket: t, spec_hash: "wrong" } }))
      .toMatchObject({ rejected: "not-enabled" });
    w.clock.t = stuck;
    await w.alarm();
    expect(Object.values(w.state.faults).map((f) => [f.class, f.subject])).toContainEqual(["stuck", `T${t}`]);
  });

  test("after a restart, a ProbeMain whose answer was recorded ends done, not dropped", async () => {
    const [w, t] = await world();
    w.github.main = { main_sha: sha("m0"), ci: "pending" };
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    await w.send("PrObserved", w.sync(t, { ci: { sha: w.ticket(t).head_sha!, state: "fail", runs: [1] } }), "github");
    await w.send("PrObserved", w.sync(t, { ci: { sha: w.ticket(t).head_sha!, state: "fail", runs: [2] } }), "github");
    const e = w.effect("ProbeMain").at(-1)!;
    w.github.main = { main_sha: sha("m0"), ci: "pass" };
    const dying: Sql = {
      exec: (q, p) => {
        if (q.startsWith("UPDATE effects SET state = ?, result_seq") && p?.[2] === null && p[3] === e.id) throw new Error("died");
        return w.db.exec(q, p);
      },
      iterate: (q, p) => w.db.iterate(q, p),
      transaction: (fn) => w.db.transaction(fn),
    };
    w.restart(dying);
    await w.alarm().catch(() => undefined);
    const answer = w.events().find((x) => x.dedup === `effect:${e.id}`)!;
    expect(answer.kind).toBe("MainObserved");
    await w.restart().start();
    await w.alarm();
    expect(w.effects().find((x) => x.id === e.id)).toMatchObject({ state: "done", result_seq: answer.seq });
  });

  test("a step of the alarm that throws stops none after it: faults, tick_at and the next alarm, then the alarm throws", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.send("MainObserved", { main_sha: sha("m0"), ci: "fail" }, "github"); // a halt: a fault to raise
    const failing: Sql = {
      exec: (q, p) => {
        if (q.startsWith("INSERT INTO events") && p?.includes("LeaseExpired")) throw new Error("disk full");
        return w.db.exec(q, p);
      },
      iterate: (q, p) => w.db.iterate(q, p),
      transaction: (fn) => w.db.transaction(fn),
    };
    w.restart(failing);
    w.clock.advance(ENV.config.timers.lease_ttl_s * S); // the lease is due to expire: the first step throws
    await expect(w.factory.alarm()).rejects.toMatchObject({ errors: [expect.objectContaining({ message: "disk full" })] });
    expect(Object.values(w.state.faults).map((f) => f.class)).toContain("halted");
    expect(w.state.factory.tick_at).toBe(w.clock.now());
    expect(w.alarms.at(-1)).toBeGreaterThan(w.clock.now() - 1);
  });

  test("work that failed in the background is thrown by the next alarm, after its own work", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    w.github.prs.set(50 + t, { ...w.github.pr(50 + t), ci: null as never });
    w.clock.t = w.ticket(t).observe_due!;
    await w.factory.alarm(); // the reading is started, and throws in the background
    await vi.waitFor(() => expect(w.github.count("observePr")).toBe(1));
    await new Promise((r) => setImmediate(r));
    w.clock.advance(S);
    await expect(w.factory.alarm()).rejects.toBeInstanceOf(AggregateError);
    expect(w.state.factory.tick_at).toBe(w.clock.now());
  });

  test("settled waits for work that work started: the status a merge's answer asks for", async () => {
    const [w, t] = await world();
    await w.toMerging(t);
    const post = gate();
    const postStatus = w.github.postStatus.bind(w.github);
    w.github.postStatus = async (p) => {
      if (p.phase === "merged") await post.promise; // only the status that the merge's answer asks for waits
      return postStatus(p);
    };
    let done = false;
    const alarm = w.alarm().then(() => (done = true));
    await vi.waitFor(() => expect(w.ticket(t).phase).toBe("merged"));
    await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);
    post.open();
    await alarm;
    expect(w.effect("PostStatus").every((e) => e.state !== "running")).toBe(true);
  });

  test("a reading that hangs is not started again, nor counted due", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    w.github.gates.observePr = new Promise(() => undefined);
    w.clock.t = w.ticket(t).observe_due!;
    await w.factory.alarm();
    await vi.waitFor(() => expect(w.github.count("observePr")).toBe(1));
    w.clock.advance(10 * 60 * S);
    await w.factory.alarm();
    expect(w.github.count("observePr")).toBe(1);
    expect(w.alarms.at(-1)).toBeGreaterThan(w.clock.now());
  });

  test("a CI timeout does not read a PR whose reading is already out", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    const at = w.ticket(t).ci_since! + ENV.config.timers.ci_timeout_s * S;
    w.github.gates.observePr = new Promise(() => undefined);
    w.clock.t = at - 1;
    await w.factory.alarm(); // a sweep's reading, hung
    await vi.waitFor(() => expect(w.github.count("observePr")).toBe(1));
    w.clock.t = at;
    await w.factory.alarm();
    expect(w.github.count("observePr")).toBe(1);
  });

  test("a repeat alert that hangs is not sent again while it is out", async () => {
    const w = await new World().start();
    await w.send("FaultRaised", { class: "effect-failed", subject: "effect:99", detail: {} }, "timer");
    const t0 = w.clock.now();
    await w.alarm();
    w.alerts.loseResponse = true;
    w.clock.t = t0 + 15 * MIN;
    await w.factory.alarm();
    await vi.waitFor(() => expect(w.alerts.sent).toHaveLength(2));
    w.clock.t = t0 + 61 * MIN;
    await w.factory.alarm();
    await new Promise((r) => setImmediate(r));
    expect(w.alerts.sent).toHaveLength(2);
  });

  test("an open stuck fault whose ticket has merged since still resolves (ticket 9: a one-digit id other than 1)", async () => {
    const [w] = await world();
    for (let i = 0; i < 7; i++) await w.create();
    const t = await w.create();
    expect(t).toBe(9);
    await w.toMerging(t);
    await w.send("FaultRaised", { class: "stuck", subject: `T${t}`, detail: {} }, "timer");
    await w.alarm(); // the merge
    expect(w.ticket(t).phase).toBe("merged");
    await w.alarm();
    expect(Object.values(w.state.faults).find((f) => f.class === "stuck")!.resolved_seq).not.toBe(null);
  });

  test("alarm and nextAlarm never full-scan tickets, faults, effects, or jobs", async () => {
    const [w, t] = await world();
    await w.toMerging(t);
    await w.alarm(); // merged ticket + done effects + succeeded jobs
    await w.send("FaultRaised", { class: "effect-failed", subject: "effect:99", detail: {} }, "timer");
    await w.alarm(); // notifies and leaves an open fault

    const queries: string[] = [];
    const spy: Sql = {
      exec: (q, p) => {
        if (/^\s*SELECT\b/i.test(q)) queries.push(q);
        return w.db.exec(q, p);
      },
      iterate: (q, p) => w.db.iterate(q, p),
      transaction: (fn) => w.db.transaction(fn),
    };
    w.restart(spy);
    await w.alarm();
    w.factory.nextAlarm();

    expect(queries.length).toBeGreaterThan(0);
    const fullScans: string[] = [];
    for (const q of new Set(queries)) {
      const plan = w.db.exec(`EXPLAIN QUERY PLAN ${q}`).map((r) => String(r.detail));
      for (const line of plan) {
        if (/^SCAN (tickets|faults|effects|jobs)$/.test(line)) {
          fullScans.push(`${line} :: ${q}`);
        }
      }
    }
    expect(fullScans).toEqual([]);
  });

  test("a running Notify effect suppresses repeat alerts without scanning effects", async () => {
    const w = await new World().start();
    const hang = gate();
    const origNotify = w.alerts.notify.bind(w.alerts);
    let calls = 0;
    w.alerts.notify = async (f) => {
      calls++;
      if (calls === 1) await hang.promise;
      return origNotify(f);
    };
    await w.send("FaultRaised", { class: "effect-failed", subject: "effect:77", detail: {} }, "timer");
    await w.factory.alarm(); // starts the first Notify effect, which hangs in state='running'
    await vi.waitFor(() => expect(calls).toBe(1));
    w.clock.advance(20 * MIN);
    await w.factory.alarm(); // repeat interval passed, but runningNotify suppresses repeat alert
    await new Promise((r) => setImmediate(r));
    expect(calls).toBe(1);
    hang.open();
    await w.factory.settled();
  });

  test("ciTimeouts skips parked tickets whose PR was closed while ci was pending", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    await w.send("PrObserved", w.sync(t, { state: "closed", merged: false }), "github");
    expect(w.ticket(t)).toMatchObject({ phase: "parked", pr: "closed", ci: "pending" });
    const before = w.github.count("observePr");
    w.clock.advance((ENV.config.timers.ci_timeout_s + 60) * S);
    await w.alarm();
    expect(w.github.count("observePr")).toBe(before);
  });

  test("workflow push refusal parks ticket as owner work with visible reason and fault (#90)", async () => {
    const [w, t] = await world();
    await w.approve(t);
    const token = await w.lease(t);
    const jobId = w.ticket(t).job_id!;
    const note = "GitHub refused the push because it changes a file under .github/workflows/ and the builder App lacks the workflows permission. Handle this change as the owner.";
    await w.send("JobReported", {
      job: jobId,
      token,
      runner: 1,
      observation: null,
      diff: null,
      result: { pushed: null, pr_number: null, failed_step: "workflow", note, usage: null, leak: false },
    }, "runner:1");
    expect(w.ticket(t)).toMatchObject({
      phase: "parked",
      park_reason: "workflow-change",
      env_used: 0,
      work_used: 0,
      job_id: null,
    });
    expect(w.state.jobs[jobId]).toMatchObject({
      state: "succeeded",
      outcome: "workflow-refused",
      result: expect.objectContaining({ failed_step: "workflow", note }),
    });
    await w.alarm();
    const faults = Object.values(w.state.faults).filter((f) => f.class === "parked" && f.subject === `T${t}` && f.resolved_seq === null);
    expect(faults).toHaveLength(1);
    expect(faults[0]!.detail).toEqual({ ticket: t, reason: "workflow-change" });
  });
});
