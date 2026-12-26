// GET /day (server/day.ts): every lease of the last 24 hours, read from the event log, with its
// runner, times and outcome. Requests go to `owner` on a factory with fake ports.
import { beforeAll, expect, test } from "vitest";
import { DAY_MS } from "../core/door.ts";
import type { Waiting } from "../core/step.ts";
import { fp, sha } from "../core/test/fixture.ts";
import { LEAK_NOTE, type BuildFailedStep, type TicketId } from "../core/types.ts";
import { mergesByHour, type DayEvent, type DayJob, type DayRunner } from "./day.ts";
import { DoorApi } from "./door-api.ts";
import { WINDOW_MS, type Metrics } from "./metrics.ts";
import type { DayReview } from "./outside.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import type { Sql, SqlValue } from "./sql.ts";
import { OWNER_TOKEN, ownerAuth } from "./test/access.ts";
import { memory } from "./test/harness.ts";
import { credential, credentialHash, ENV, World } from "./test/world.ts";

let auth: OwnerAuth;
beforeAll(async () => {
  auth = await ownerAuth(async () => []);
});

async function get(w: World, path: string): Promise<unknown> {
  const res = await owner(w.factory, auth, new Request(`http://factory${path}`, { headers: { authorization: `Bearer ${OWNER_TOKEN}` } }));
  expect(res.status).toBe(200);
  return res.json();
}
const day = (w: World) =>
  get(w, "/day") as Promise<{
    window: { from: number; to: number }; jobs: DayJob[]; runners: DayRunner[]; merges_by_hour: number[];
    tickets: { id: TicketId; title: string; phase: string; waiting: Waiting; pr: number | null }[];
    reviewers: { id: number; name: string; enabled: boolean; asked_at: number | null }[]; reviews: DayReview[];
  }>;

// A lease lasts as long as the test needs: no heartbeat is sent.
const extend = (w: World) => w.db.exec("UPDATE jobs SET expires_at = expires_at + 7200000 WHERE state = 'leased'");

// The ts of the last event of this kind of the ticket.
const at = (w: World, t: TicketId, kind: "LeaseGranted" | "JobReported" | "LeaseExpired" | "Stopped") =>
  w.events(kind).filter((e) => e.ticket_id === t).at(-1)!.ts;

// The leased build of `t` reports a failure at `step`, with `note`.
async function fail(w: World, t: TicketId, step: BuildFailedStep, note: string | null = null, leak = false): Promise<void> {
  const j = w.state.jobs[w.ticket(t).job_id!]!;
  await w.send("JobReported", {
    job: j.id, token: j.token!, runner: j.runner_id!, observation: null, diff: null,
    result: { pushed: null, pr_number: null, failed_step: step, note, usage: null, leak },
  }, `runner:${j.runner_id}`);
}

test("a build and a review that succeed are each one entry, with the runner, the times and the PR", async () => {
  const w = await new World().start(2);
  const t = await w.create();
  await w.approve(t);
  await w.lease(t, 2);
  const build = w.ticket(t).job_id!;
  const leased = at(w, t, "LeaseGranted");
  await w.push(t);
  const pushed = at(w, t, "JobReported");
  await w.ciPass(t);
  await w.lease(t, 1);
  const review = w.ticket(t).job_id!;
  await w.review(t);
  const r = await day(w);
  expect(r.window).toEqual({ from: w.clock.now() - WINDOW_MS, to: w.clock.now() });
  expect(r.jobs).toEqual([
    { job: build, runner: 2, kind: "build", ticket: t, pr: 50 + t, start: leased, end: pushed, outcome: "ok", failed_step: null, reason: null },
    { job: review, runner: 1, kind: "review", ticket: t, pr: 50 + t, start: at(w, t, "LeaseGranted"), end: at(w, t, "JobReported"), outcome: "ok", failed_step: null, reason: null },
  ]);
});

test("a build that fails is failed, and one that fails after the wall limit of builds is a timeout", async () => {
  const w = await new World().start(1);
  const t = await w.create();
  await w.approve(t);
  await w.lease(t);
  const first = w.ticket(t).job_id!;
  await fail(w, t, "clone", "clone: limactl start failed (exit 1)");
  const quick = [at(w, t, "LeaseGranted"), at(w, t, "JobReported")];
  await w.lease(t);
  const second = w.ticket(t).job_id!;
  extend(w);
  w.clock.advance(ENV.config.limits.build.wall_s * 1000);
  await fail(w, t, "model", "session failed: timed out after 3600 s; duration 3600.0s; turns 80\nmore");
  const r = await day(w);
  expect(r.jobs.map((j) => [j.job, j.start, j.end, j.outcome, j.failed_step, j.reason])).toEqual([
    [first, ...quick, "failed", "clone", "VM did not start"],
    [second, at(w, t, "LeaseGranted"), at(w, t, "JobReported"), "timeout", "model", "timed out after 3600 s"],
  ]);
});

// Each report's note is read by parseNote, which accepts only the lines the runner writes, then put in plain words.
test("a failed job says its step and why in plain words, from the runner's own line only, never a model's words", async () => {
  const w = await new World().start(1);
  const notes: [BuildFailedStep, string | null, boolean][] = [
    ["model", "session failed: exit code 1; duration 3.0s; turns 4", false],
    ["clone", "clone: limactl create failed (exit 2)", false],
    ["push", "push: git push failed\nthe rest of the note", false],
    ["model", "I could not finish: the tests in <b>x</b> keep failing", false],
    ["model", null, false],
    ["model", null, true], // last: a leak pauses its runner
  ];
  for (const [step, note, leak] of notes) {
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    await fail(w, t, step, note, leak);
  }
  const r = await day(w);
  expect(r.jobs.map((j) => [j.outcome, j.failed_step, j.reason])).toEqual([
    ["failed", "model", "exit code 1"],
    ["failed", "clone", "VM did not start"],
    ["failed", "push", "git push failed"],
    ["failed", "model", null],
    ["failed", "model", null],
    ["failed", "model", LEAK_NOTE],
  ]);
  const text = JSON.stringify(r);
  for (const words of ["I could not finish", "<b>x</b>", "keep failing", "the rest of the note", "duration"]) expect(text).not.toContain(words);
});

test("a review whose review.json is invalid says the rule it broke, or the old line, without its step", async () => {
  const w = await new World().start(1);
  const t = await w.create();
  await w.approve(t);
  await w.lease(t);
  await w.push(t);
  await w.ciPass(t);
  for (const note of ["model: review.json is invalid: finding 2: its line is not one the change adds\n\nmy note", "model: review.json is invalid\n\nmy note"]) {
    await w.lease(t);
    const j = w.state.jobs[w.ticket(t).job_id!]!;
    await w.send("JobReported", {
      job: j.id, token: j.token!, runner: j.runner_id!, observation: null, diff: null,
      result: { sha: j.head_at_lease!, verdict: null, findings: [], failed_step: "model", note, usage: null, leak: false },
    }, `runner:${j.runner_id}`);
  }
  const r = await day(w);
  expect(r.jobs.filter((j) => j.kind === "review").map((j) => [j.outcome, j.failed_step, j.reason])).toEqual([
    ["failed", "model", "review.json is invalid: finding 2: its line is not one the change adds"],
    ["failed", "model", "review.json is invalid"],
  ]);
  expect(JSON.stringify(r)).not.toContain("my note");
});

test("a lease that expired is lost, and the second lease of the same job is an entry of its own", async () => {
  const w = await new World().start(1);
  const t = await w.create();
  await w.approve(t);
  await w.lease(t);
  const job = w.ticket(t).job_id!;
  const first = at(w, t, "LeaseGranted");
  w.clock.advance(ENV.config.timers.lease_ttl_s * 1000);
  await w.alarm();
  const expired = at(w, t, "LeaseExpired");
  expect(w.ticket(t).job_id).toBe(job);
  await w.lease(t);
  await w.push(t);
  const r = await day(w);
  expect(r.jobs).toEqual([
    { job, runner: 1, kind: "build", ticket: t, pr: null, start: first, end: expired, outcome: "lost", failed_step: null, reason: null },
    { job, runner: 1, kind: "build", ticket: t, pr: 50 + t, start: at(w, t, "LeaseGranted"), end: at(w, t, "JobReported"), outcome: "ok", failed_step: null, reason: null },
  ]);
});

test("a job whose ticket the owner stopped is stopped, and a job that runs has no end, and the PR known now", async () => {
  const w = await new World().start(2);
  const stopped = await w.create();
  await w.approve(stopped);
  await w.lease(stopped, 1);
  await w.send("Stopped", { ticket: stopped });
  const running = await w.create();
  await w.approve(running);
  await w.lease(running, 2);
  await w.push(running);
  await w.ciPass(running);
  await w.lease(running, 1);
  const r = await day(w);
  expect(r.jobs.map((j) => [j.ticket, j.kind, j.pr, j.end, j.outcome, j.failed_step, j.reason])).toEqual([
    [stopped, "build", null, at(w, stopped, "Stopped"), "stopped", null, null],
    [running, "build", 50 + running, at(w, running, "JobReported"), "ok", null, null],
    [running, "review", 50 + running, null, "running", null, null],
  ]);
  expect(r.jobs[2]!.start).toBe(at(w, running, "LeaseGranted"));
});

test("a job leased before the window that ends in it is given with its true start; a build ended before it is not", async () => {
  const w = await new World().start(2);
  const before = await w.create();
  const across = await w.create();
  await w.approve(before);
  await w.approve(across);
  await w.lease(before, 2);
  await w.push(before); // ended before the window
  await w.lease(across, 1);
  const start = at(w, across, "LeaseGranted");
  extend(w);
  w.clock.advance(10_000);
  await w.push(across);
  w.clock.t = start + 5_000 + WINDOW_MS - 1_000;
  await w.ciPass(before); // an event of its ticket in the window
  const r = await day(w);
  expect(r.window.from).toBe(start + 5_000);
  expect(r.jobs).toEqual([
    { job: expect.any(Number), runner: 1, kind: "build", ticket: across, pr: 50 + across, start, end: at(w, across, "JobReported"), outcome: "ok", failed_step: null, reason: null },
  ]);
});

test("merges_by_hour counts the merges in each of the window's 24 hours, oldest first, as many as GET /metrics", async () => {
  const w = await new World().start(1);
  const [before, early, late] = [await w.create(), await w.create(), await w.create()];
  const merge = async (t: TicketId) => {
    await w.toMerging(t);
    await w.alarm(); // the merge call
    expect(w.ticket(t).phase).toBe("merged");
    return w.events().filter((e) => e.ticket_id === t && e.actions.includes("MergeOk")).at(-1)!.ts;
  };
  const merged = [await merge(before)];
  w.clock.advance(WINDOW_MS - 1_800_000); // `before` merged before the window...
  await w.send("TicketArchived", { ticket: before }); // ...and has an event in it
  merged.push(await merge(early));
  w.clock.advance(5 * 3_600_000); // a merge takes half an hour of alarms: each lands mid-hour
  merged.push(await merge(late));
  w.clock.advance(2.5 * 3_600_000);
  const r = await day(w);
  const hour = (ts: number) => Math.floor((ts - r.window.from) / 3_600_000);
  expect(hour(merged[0]!)).toBeLessThan(0);
  expect(hour(w.events("TicketArchived").at(-1)!.ts)).toBeGreaterThanOrEqual(0); // so its MergeOk is read
  expect(r.merges_by_hour).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0]);
  expect([hour(merged[1]!), hour(merged[2]!)]).toEqual([16, 21]);
  // Over every event, before the window too, the pure part gives the same 24 hours and nothing beside them.
  const all = w.events().map((e) => ({ ...e, job: null, runner: null, job_kind: null, changed: false, pr: null, failed_step: null, leak: null, note: null }) as DayEvent);
  expect(mergesByHour(all, r.window.from)).toStrictEqual(r.merges_by_hour);
  const m = (await get(w, "/metrics")) as { counts: { merged: number } };
  expect(m.counts.merged).toBe(r.merges_by_hour.reduce((a, b) => a + b, 0));
});

// Runner 1 builds across the window's start; runner 2 is disabled with no job; runner 3 is registered three hours
// before now and has a review, a failed build and a running one. Each `send` moves the clock a second first.
test("each runner's day: the jobs that ended, the busy time inside the window, and since when it could work", async () => {
  const w = await new World().start(1);
  await w.send("RunnerRegistered", { name: "off", token_hash: credentialHash(2) });
  await w.send("RunnerDisabled", { runner: 2 });
  const [across, reviewed, failed, running] = [await w.create(), await w.create(), await w.create(), await w.create()];
  for (const t of [across, reviewed, failed, running]) await w.approve(t);
  await w.lease(reviewed, 1);
  await w.push(reviewed); // built before the window
  await w.lease(across, 1);
  const start = at(w, across, "LeaseGranted");
  const from = start + 600_000; // the build began ten minutes before the window
  const now = from + WINDOW_MS;
  extend(w);
  w.clock.t = from + 300_000 - 1_000;
  await w.push(across); // and ended five minutes into it
  w.clock.t = now - 3 * 3_600_000 - 1_000;
  await w.send("RunnerRegistered", { name: "late", token_hash: credentialHash(3) });
  await w.ciPass(reviewed);
  await w.lease(reviewed, 3);
  await w.review(reviewed);
  await w.lease(failed, 3);
  await fail(w, failed, "model");
  await w.lease(running, 3);
  w.clock.t = now;
  w.db.exec("UPDATE runners SET last_seen_at = ? WHERE id = 1", [now - 5_000]);
  const r = await day(w);
  expect(r.window).toEqual({ from, to: now });
  const span = (t: TicketId) => at(w, t, "JobReported") - at(w, t, "LeaseGranted");
  const card = { can: ["build:factory", "review"], enabled: true, limited: false, paused_since: null, reviews: 0 };
  expect(r.runners).toEqual([
    { ...card, id: 1, name: "r1", last_seen_at: now - 5_000, online: true, since: from, builds: 1, failed: 0, build_ms: 300_000, review_ms: 0 },
    {
      ...card, id: 3, name: "late", last_seen_at: null, online: false, since: now - 3 * 3_600_000, builds: 1, reviews: 1, failed: 1,
      build_ms: span(failed) + now - at(w, running, "LeaseGranted"), review_ms: span(reviewed),
    },
  ]);
  expect(JSON.stringify(r)).not.toContain("token_hash");
});

// The same two reads by index as GET /metrics: the walk back by `seq` stops at the first event older than
// the window, and the window's tickets' events are read through `ticket_events`, each lease's job by key.
test("GET /day walks one page of events back to the window, with no SCAN of events, jobs or tickets", async () => {
  const inner = memory();
  const seen: [string, readonly SqlValue[]][] = [];
  let log = false;
  const w = await new World({ ...inner, exec: (q, p = []) => (log && seen.push([q, p]), inner.exec(q, p)) } satisfies Sql).start(1);
  w.db.exec(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30000)
     INSERT INTO events (ts, kind, actor, payload, config_hash) SELECT ?, 'MainObserved', 'github', '{}', 'c' FROM n`, [w.clock.now()]);
  w.clock.advance(WINDOW_MS + 3_600_000);
  const t = await w.create();
  await w.approve(t);
  await w.lease(t);
  log = true;
  const r = await day(w);
  log = false;
  expect(r.jobs.map((j) => [j.ticket, j.outcome])).toEqual([[t, "running"]]);
  const walks = seen.filter(([q]) => /FROM events WHERE seq < \?/.test(q));
  const timelines = seen.filter(([q]) => /FROM events WHERE ticket_id IN/.test(q));
  const registered = seen.filter(([q]) => /FROM events WHERE seq >= \? AND kind = 'RunnerRegistered'/.test(q));
  const runners = seen.filter(([q]) => /FROM runners/.test(q));
  expect([walks.length, timelines.length, registered.length, runners.length, seen.length]).toEqual([1, 1, 1, 2, 9]);
  const plans = seen.flatMap(([q, p]) => w.db.exec(`EXPLAIN QUERY PLAN ${q}`, p).map((d) => d.detail as string));
  // The open tickets walk the partial index `listed`: the live tickets only.
  expect(plans.filter((d) => /^SCAN (events|jobs|tickets)\b/.test(d) && d !== "SCAN tickets USING INDEX listed")).toEqual([]);
  expect(plans.some((d) => /^SEARCH events USING (?:COVERING )?INDEX ticket_events\b/.test(d))).toBe(true);
  expect(plans.some((d) => /^SEARCH j USING INTEGER PRIMARY KEY/.test(d))).toBe(true);
});

// The open tickets, for the owner's page: five fields each, `waiting` as GET /tickets gives it, `pr` its pull request (T219).
test("tickets lists every ticket neither archived nor merged, by id, with its phase and what it waits on", async () => {
  const w = await new World().start(1);
  const [idle, approved, leased, held, archived, merged] = [
    await w.create(), await w.create(), await w.create(), await w.create(), await w.create(), await w.create(),
  ];
  await w.toMerging(merged);
  await w.alarm(); // the merge call
  for (const t of [approved, leased, held]) await w.approve(t);
  await w.lease(leased);
  await w.send("Stopped", { ticket: held });
  await w.send("TicketArchived", { ticket: archived });
  expect([idle, approved, leased, held, merged].map((t) => w.ticket(t).phase)).toEqual(["idle", "build", "build", "hold", "merged"]);
  expect([approved, leased].map((t) => w.state.jobs[w.ticket(t).job_id!]!.state)).toEqual(["queued", "leased"]);
  expect(w.ticket(archived).archived).toBe(true);
  const r = await day(w);
  const listed = (await get(w, "/tickets")) as { tickets: { id: TicketId; waiting: Waiting }[] };
  const waiting = (t: TicketId) => listed.tickets.find((x) => x.id === t)!.waiting;
  expect(r.tickets).toStrictEqual([idle, approved, leased, held].map((t) => (
    { id: t, title: w.ticket(t).title, phase: w.ticket(t).phase, waiting: waiting(t), pr: w.ticket(t).pr_number }
  )));
  for (const t of r.tickets) expect(Object.keys(t).sort()).toEqual(["id", "phase", "pr", "title", "waiting"]);
});

test("a ticket's body is nowhere in GET /day", async () => {
  const w = await new World().start(1);
  await w.send("TicketCreated", { title: "plain", body: "zanzibarquokka" });
  const r = await day(w);
  expect(r.tickets.map((t) => t.title)).toEqual(["plain"]);
  expect(JSON.stringify(r)).not.toContain("zanzibarquokka");
});

test("a factory with no ticket lists none", async () => {
  const w = await new World().start(1);
  expect((await day(w)).tickets).toEqual([]);
});

// ------------------------------------------------------------------ the outside reviewers' answers (T198)

const CHECK = 2; // a key that holds `check` alone
const SECRET = "zanzibarquokka"; // in every ticket's body, and nowhere else

// A ticket built and through CI with its body: its review job is made, and nobody has leased it.
async function reviewing(w: World): Promise<{ t: TicketId; job: number; head: string }> {
  await w.send("TicketCreated", { title: `t${w.state.next.ticket}`, body: `the body: ${SECRET}` });
  const t = w.state.next.ticket - 1;
  await w.approve(t);
  await w.lease(t);
  await w.push(t, sha(`head-${t}`));
  await w.ciPass(t);
  const j = w.state.jobs[w.ticket(t).job_id!]!;
  expect([j.kind, j.state]).toEqual(["review", "queued"]);
  return { t, job: j.id, head: j.listed_head! };
}

// When the event at the job's `created_seq` came.
const madeAt = (w: World, job: number) => w.events().find((e) => e.seq === w.state.jobs[job]!.created_seq)!.ts;

async function checkWorld(): Promise<World> {
  const w = await new World().start(1);
  await w.send("RunnerRegistered", { name: "outside", token_hash: credentialHash(CHECK), can: ["check"] });
  return w;
}

test("reviews: the review jobs of the last 24 hours, newest first, each with its answers and their times; reviewers: the check keys", async () => {
  const w = await checkWorld();
  const old = await reviewing(w);
  w.clock.t = madeAt(w, old.job) + DAY_MS;
  const a = await reviewing(w);
  const b = await reviewing(w);
  const finding = { path: "server/x.ts", line: 12, text: "a finding" };
  await w.send("OutsideReviewed", { runner: CHECK, job: a.job, head: a.head, verdict: "changes", findings: [finding] }, `runner:${CHECK}`);
  const answered = w.events("OutsideReviewed").at(-1)!.ts;
  const asked = await new DoorApi(w.factory).handle(new Request("http://factory/checker/reviews", { headers: { authorization: `Bearer ${credential(CHECK)}` } }));
  expect(asked.status).toBe(200);
  const askedAt = w.clock.now();
  const r = await day(w);
  const review = (x: typeof a, answers: DayReview["answers"]) => ({
    job: x.job, ticket: x.t, title: `t${x.t}`, pr: 50 + x.t, since: madeAt(w, x.job), gone: null, answers,
    seats: [{ seat: "claude", state: "waiting", since: madeAt(w, x.job), at: null, runner: null }],
  });
  expect(r.reviews).toStrictEqual([
    review(b, []),
    review(a, [{ runner: CHECK, verdict: "changes", findings: [finding], at: answered, late: false, moved: false }]),
  ]);
  expect(r.reviewers).toStrictEqual([{ id: CHECK, name: "outside", enabled: true, asked_at: askedAt }]);
  expect(JSON.stringify(r)).not.toContain(SECRET);
});

test("after a push during the review's lease, its review is gone as moved", async () => {
  const w = await checkWorld();
  const a = await reviewing(w);
  await w.lease(a.t);
  const head = sha("pushed");
  await w.send("PrObserved", w.sync(a.t, { head_sha: head, diff_fp: fp(head), ci: { sha: head, state: "pending", runs: [] } }), "github");
  expect(w.ticket(a.t).head_sha).toBe(head);
  expect((await day(w)).reviews.map((x) => [x.job, x.gone])).toEqual([[a.job, "moved"]]);
});

test("a factory with no check key and no review gives no reviewer and no review", async () => {
  const w = await new World().start(1);
  const r = await day(w);
  expect([r.reviewers, r.reviews]).toEqual([[], []]);
});

test("the review jobs are read through the index review_jobs, each job's event by key", async () => {
  const inner = memory();
  const seen: [string, readonly SqlValue[]][] = [];
  const w = await new World({ ...inner, exec: (q, p = []) => (seen.push([q, p]), inner.exec(q, p)) } satisfies Sql).start(1);
  const x = await reviewing(w);
  await w.lease(x.t);
  await w.review(x.t);
  seen.length = 0;
  expect((await day(w)).reviews).toHaveLength(1);
  expect(seen).toHaveLength(10);
  const recent = seen.filter(([q]) => /FROM jobs j JOIN events e ON e.seq = j.created_seq/.test(q));
  expect(recent).toHaveLength(1);
  const [[q, p]] = recent as [[string, readonly SqlValue[]]];
  expect(inner.exec(`EXPLAIN QUERY PLAN ${q}`, p).map((d) => d.detail as string)).toEqual([
    "SCAN j USING INDEX review_jobs", "SEARCH e USING INTEGER PRIMARY KEY (rowid=?)", "SEARCH s USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN",
  ]);
  const plans = seen.flatMap(([q, p]) => inner.exec(`EXPLAIN QUERY PLAN ${q}`, p).map((d) => d.detail as string));
  expect(plans.filter((d) => /^SCAN (events|jobs|tickets)\b/.test(d) && d !== "SCAN tickets USING INDEX listed")).toEqual([]);

  seen.length = 0;
  const metrics = await get(w, "/metrics") as Metrics;
  const ms = at(w, x.t, "JobReported") - madeAt(w, x.job);
  expect(metrics.reviews).toEqual({
    seats: { claude: { answered: 1, changes: 0, time: { median_ms: ms, max_ms: ms, n: 1 } } },
    both: 0, apart: { median_ms: null, max_ms: null, n: 0 }, disagreed: 0,
  });
  const reviewQueries = seen.filter(([q]) => q.includes("WITH recent_reviews AS"));
  expect(reviewQueries).toHaveLength(1);
  const metricsPlans = reviewQueries.flatMap(([q, p]) => inner.exec(`EXPLAIN QUERY PLAN ${q}`, p).map((d) => d.detail as string));
  expect(metricsPlans).toEqual(expect.arrayContaining([
    "SCAN jobs USING INDEX review_jobs", "SEARCH c USING INTEGER PRIMARY KEY (rowid=?)", "SEARCH s USING INTEGER PRIMARY KEY (rowid=?)",
  ]));
  expect(metricsPlans.filter((d) => /^SCAN (events|jobs|tickets)\b/.test(d) && d !== "SCAN jobs USING INDEX review_jobs")).toEqual([]);
});

// ------------------------------------------------------------------ two seats (T207)

// A ticket in review for both seats: built by runner 2, the factory's own job leased by runner 1, the seat outside's queued.
async function bothSeats(): Promise<{ w: World; t: TicketId; own: number; outside: number; key: number }> {
  const w = await new World().start(2);
  expect((await w.send("RunnerRegistered", { name: "instinct", token_hash: credentialHash(9), can: ["review:instinct"] })).rejected).toBeNull();
  expect((await w.send("SeatsSet", { seats: ["claude", "instinct"] })).rejected).toBeNull();
  const t = await w.create();
  await w.approve(t);
  await w.lease(t, 2);
  await w.push(t);
  await w.ciPass(t);
  const seat = (s: string) => Object.values(w.state.jobs).find((j) => j.ticket_id === t && j.seat === s && j.state === "queued")!.id;
  const [own, outside] = [seat("claude"), seat("instinct")];
  expect(w.ticket(t).job_id).toBe(own);
  await w.lease(t);
  expect(w.state.jobs[own]!.state).toBe("leased");
  return { w, t, own, outside, key: Object.values(w.state.runners).find((r) => r.name === "instinct")!.id };
}

// The seat outside answers its job: in one event, a lease and a report of it.
async function answer(x: Awaited<ReturnType<typeof bothSeats>>, verdict: "approve" | "changes"): Promise<number> {
  const findings = verdict === "changes" ? [{ path: "a.ts", line: 1, text: "x" }] : [];
  const r = await x.w.send("SeatReported", {
    runner: x.key, job: x.outside, head: x.w.ticket(x.t).head_sha!, verdict, findings, diff: verdict === "changes" ? [{ path: "a.ts", lines: [1] }] : null,
  }, `runner:${x.key}`);
  expect(r.rejected).toBeNull();
  return x.w.events("SeatReported").at(-1)!.ts;
}

// The review entries of `t`: the build before them is the first entry.
const reviews = async (x: { w: World; t: TicketId }) =>
  (await day(x.w)).jobs.filter((j) => j.ticket === x.t && j.kind === "review").map((j) => [j.job, j.start, j.end, j.outcome]);

test("two seats: the outside approval comes while the factory's review runs; its entry goes on, and ends with its own report", async () => {
  const x = await bothSeats();
  const start = at(x.w, x.t, "LeaseGranted");
  const since = madeAt(x.w, x.own);
  const live = [{ seat: "claude", state: "running", since, at: null, runner: null }, { seat: "instinct", state: "waiting", since, at: null, runner: null }];
  expect((await day(x.w)).reviews).toMatchObject([{ job: x.own, since, gone: null, answers: [], seats: live }]);
  expect((await day(x.w)).reviewers).toStrictEqual([{ id: x.key, name: "instinct", enabled: true, asked_at: null }]);
  const answered = await answer(x, "approve");
  expect(await reviews(x)).toEqual([[x.own, start, null, "running"]]);
  await x.w.review(x.t);
  expect(await reviews(x)).toEqual([[x.own, start, at(x.w, x.t, "JobReported"), "ok"]]);
  expect((await day(x.w)).jobs.map((j) => j.job)).not.toContain(x.outside);
  const ended = at(x.w, x.t, "JobReported");
  expect((await day(x.w)).reviews).toMatchObject([{ job: x.own, answers: [], seats: [
    { seat: "claude", state: "approve", since, at: ended, runner: 1 }, { seat: "instinct", state: "approve", since, at: answered, runner: x.key },
  ] }]);
});

test("two seats: the factory's own changes, which call the outside job off, end its entry ok, not stopped", async () => {
  const x = await bothSeats();
  const start = at(x.w, x.t, "LeaseGranted");
  await x.w.review(x.t, "changes");
  const report = x.w.events("JobReported").at(-1)!;
  expect(report.actions).toEqual(expect.arrayContaining(["Deliver", "ReviewChanges", "Cancel"]));
  expect(x.w.state.jobs[x.outside]!.park_reason).toBe("cancelled");
  expect(await reviews(x)).toEqual([[x.own, start, report.ts, "ok"]]);
  const since = madeAt(x.w, x.own);
  expect((await day(x.w)).reviews).toMatchObject([{ job: x.own, seats: [
    { seat: "claude", state: "changes", since, at: report.ts, runner: 1 }, { seat: "instinct", state: "called-off", since, at: report.ts, runner: null },
  ] }]);
});

test("two seats: an outside changes stops the running entry at its event, and makes no entry of its own", async () => {
  const x = await bothSeats();
  const start = at(x.w, x.t, "LeaseGranted");
  const answered = await answer(x, "changes");
  expect(x.w.state.jobs[x.own]!.park_reason).toBe("cancelled");
  expect(await reviews(x)).toEqual([[x.own, start, answered, "stopped"]]);
  const r = await day(x.w);
  expect(r.reviews[0]!.seats).toMatchObject([{ seat: "claude", state: "called-off", runner: null }, { seat: "instinct", state: "changes", runner: x.key }]);
  expect(r.jobs.map((j) => j.job)).not.toContain(x.outside);
  expect(r.runners.find((u) => u.id === x.key)).toMatchObject({ reviews: 0, review_ms: 0, failed: 0 });
});

test("a failed review shows its own settling event, not a verdict", async () => {
  const x = await bothSeats();
  const j = x.w.state.jobs[x.own]!;
  expect((await x.w.send("JobReported", {
    job: j.id, token: j.token!, runner: j.runner_id!, observation: null, diff: null,
    result: { sha: j.head_at_lease!, verdict: null, findings: [], failed_step: "model", note: LEAK_NOTE, usage: null, leak: true },
  }, `runner:${j.runner_id}`)).rejected).toBeNull();
  expect((await day(x.w)).reviews[0]!.seats[0]).toEqual({
    seat: "claude", state: "failed", since: madeAt(x.w, x.own), at: at(x.w, x.t, "JobReported"), runner: null,
  });
});

test("jobs added by a later seat setting have their own entries, even when several tickets gain the seat together", async () => {
  const w = await checkWorld();
  const a = await reviewing(w);
  const b = await reviewing(w);
  await w.send("RunnerRegistered", { name: "instinct", token_hash: credentialHash(9), can: ["review:instinct"] });
  expect((await w.send("SeatsSet", { seats: ["claude", "instinct"] })).rejected).toBeNull();
  const since = w.events("SeatsSet").at(-1)!.ts;
  const outside = (t: TicketId) => Object.values(w.state.jobs).find((j) => j.ticket_id === t && j.seat === "instinct")!.id;
  const result = (await day(w)).reviews;
  expect(result.slice(0, 2).sort((x, y) => x.ticket - y.ticket)).toMatchObject([a, b].map(({ t }) => ({
    job: outside(t), ticket: t, since, answers: [], seats: [{ seat: "instinct", state: "waiting", since, at: null }],
  })));
  expect(result.slice(2)).toMatchObject([b, a].map(({ t, job }) => ({
    job, ticket: t, since: madeAt(w, job), answers: [], seats: [{ seat: "claude", state: "waiting", since: madeAt(w, job), at: null }],
  })));
});
