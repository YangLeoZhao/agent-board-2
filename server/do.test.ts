// The Durable Object's logic with fake ports and a virtual clock: restarts,
// leases, the CI timeout, the observer, the alarm's schedule, and a rebuild
// after effects have run.
import { describe, expect, test, vi } from "vitest";
import { sha } from "../core/test/fixture.ts";
import type { TicketId } from "../core/types.ts";
import { ALARM_MS, HARD_LIMIT_GRACE_MS } from "./do.ts";
import type { Sql } from "./sql.ts";
import { init, rebuild } from "./store.ts";
import { SCHEMA, dump, memory } from "./test/harness.ts";
import { ENV, World, gate } from "./test/world.ts";

const S = 1000;

async function world(runners = 1): Promise<[World, TicketId]> {
  const w = await new World().start(runners);
  return [w, await w.create()];
}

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
      transaction: (fn) => w.db.transaction(fn),
    };
    w.restart(dying);
    await expect(w.alarm()).rejects.toThrow("died");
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
    expect(w.factory.heartbeat(1, token)).toBe(true);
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
      expect(w.factory.heartbeat(1, token)).toBe(true);
      await w.alarm();
    }
    expect(w.state.jobs[1]!.state).toBe("leased");
    expect(w.alarms.at(-1)).toBe(Math.min(hard, w.clock.now() + ALARM_MS));
    w.clock.t = hard - 1;
    await w.alarm();
    expect(w.state.jobs[1]!.state).toBe("leased");
    w.clock.t = hard;
    expect(w.factory.heartbeat(1, token)).toBe(false);
    await w.alarm();
    expect(w.events("LeaseExpired")).toHaveLength(1);
  });

  test("a heartbeat is refused for a dead token, a job not leased, an unknown job, and a lease past its end", async () => {
    const [w, , token] = await leased();
    const expires = w.state.jobs[1]!.expires_at;
    expect(w.factory.heartbeat(1, token + 1)).toBe(false);
    expect(w.factory.heartbeat(9, token)).toBe(false);
    w.clock.t = expires!;
    expect(w.factory.heartbeat(1, token)).toBe(false);
    expect(w.state.jobs[1]!.expires_at).toBe(expires);
    expect(w.state.runners[1]!.last_seen_at).toBe(null);
    await w.alarm();
    expect(w.state.jobs[1]!.state).toBe("queued");
    expect(w.factory.heartbeat(1, token)).toBe(false);
  });

  test("seen marks a runner", async () => {
    const [w] = await world(2);
    w.factory.seen(2);
    expect(Object.values(w.state.runners).map((r) => r.last_seen_at)).toEqual([null, w.clock.now()]);
  });
});

describe("the CI timeout", () => {
  test("CI pending for ci_timeout_s on the head is an error", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    const since = w.ticket(t).ci_since!;
    const timeout = ENV.config.timers.ci_timeout_s * S;
    w.github.failures.observePr = 1000; // no reading arrives
    w.clock.t = since + timeout - 1;
    await w.alarm();
    expect(w.events("CiTimedOut")).toEqual([]);
    w.clock.t = since + timeout;
    await w.alarm();
    const out = w.events("CiTimedOut");
    expect(out.map((e) => [e.payload, e.ticket_id, e.actions.slice(0, 1)])).toEqual([[{ ticket: t, head_sha: w.ticket(t).head_sha }, t, ["CIDone"]]]);
  });

  test("the alarm is set for the timeout", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    w.github.failures.observePr = 1000;
    const at = w.ticket(t).ci_since! + ENV.config.timers.ci_timeout_s * S;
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
    const a = w.alarm();
    await vi.waitFor(() => expect(w.github.count("mergePr")).toBe(1));
    const reads = w.github.count("observePr");
    w.clock.advance(10 * 60 * S);
    await w.alarm();
    expect(w.github.count("observePr")).toBe(reads);
    hang.open();
    await a;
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
  expect(w.factory.heartbeat(w.ticket(u).job_id!, token)).toBe(true);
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
