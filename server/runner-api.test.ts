// The runner's door: lease, heartbeat and report against a factory
// with fake ports. Every answer is read back through the runner's own parsers
// (runner/replies.ts): the server must say exactly what the runner takes.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { FINDINGS_MAX } from "../core/outside.ts";
import { fp, sha } from "../core/test/fixture.ts";
import { RUNNER_PROTOCOL, type BuildResult, type ReviewResult, type TicketId } from "../core/types.ts";
import type { Work } from "../core/work.ts";
import { holdsToken, LEAK_NOTE, LEAKED } from "../runner/account.ts";
import { NOTE_MAX } from "../runner/agent.ts";
import { parseHeartbeatReply, parseLeaseGrant, parseReportReply } from "../runner/replies.ts";
import { faultAction } from "./faults.ts";
import { formatFaultBody } from "./github/alerts.ts";
import { FINDING_PATH_LIMIT, FINDING_TEXT_LIMIT, LEASE_WAIT_MS, NOTE_LIMIT, RunnerApi } from "./runner-api.ts";
import { OWNER_TOKEN } from "./test/access.ts";
import { Factory } from "./do.ts";
import { DoorApi } from "./door-api.ts";
import { rebuild } from "./store.ts";
import { SCHEMA, dump, memory } from "./test/harness.ts";
import { ENV, World, credential, credentialHash, gate } from "./test/world.ts";

interface Reply {
  status: number;
  body: any;
}

let api: RunnerApi;
let serverHash: string;

async function post(path: string, body: unknown, headers: Record<string, string> = { authorization: `Bearer ${credential(1)}` }, url = `http://factory${path}`): Promise<Reply> {
  const res = await api.handle(new Request(url, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }));
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}
const as = (runner: number) => ({ authorization: `Bearer ${credential(runner)}` });

// A lease request that finds work at once, parsed as the runner parses it.
async function lease(runner = 1) {
  const r = await post("/runner/lease", { limited: false, config_hash: serverHash, protocol: RUNNER_PROTOCOL }, as(runner));
  expect(r.status).toBe(200);
  return parseLeaseGrant(r.body, ENV.config);
}
const heartbeat = async (job: number, token: number, runner = 1) => parseHeartbeatReply((await post("/runner/heartbeat", { job, token }, as(runner))).body);
const report = async (job: number, token: number, result: BuildResult | ReviewResult, runner = 1) => {
  const r = await post("/runner/report", { job, token, result }, as(runner));
  expect(r.status).toBe(200);
  return parseReportReply(r.body);
};

// A lease request, and a promise that it is waiting: a wait sets the alarm.
function waiting(w: World, runner = 1): { reply: Promise<Reply>; waits: () => Promise<void> } {
  const alarms = w.alarms.length;
  const reply = post("/runner/lease", { limited: false, config_hash: serverHash, protocol: RUNNER_PROTOCOL }, as(runner));
  return { reply, waits: () => vi.waitFor(() => expect(w.alarms.length).toBeGreaterThan(alarms)) };
}

// A lease request that waits: answered once the clock reaches its deadline and the alarm runs.
async function leaseTimesOut(w: World, runner = 1): Promise<Reply> {
  const until = w.clock.now() + LEASE_WAIT_MS;
  const { reply, waits } = waiting(w, runner);
  await waits();
  w.clock.t = until;
  await w.alarm();
  return reply;
}

async function world(runners = 2): Promise<World> {
  const w = await new World().start(runners);
  await w.send("MainObserved", w.github.main, "github");
  api = new RunnerApi(w.factory);
  serverHash = w.factory.config_hash;
  return w;
}

const pushed = (head: string, pr: number): BuildResult => ({ pushed: head, pr_number: pr, failed_step: null, note: "done", usage: null, leak: false });
const reviewed = (head: string, verdict: "approve" | "changes", findings: ReviewResult["findings"]): ReviewResult =>
  ({ sha: head, verdict, findings, failed_step: null, note: null, usage: { input: 1, output: 2, cache_read: 3, cache_write: 4, turns: 5 }, leak: false });

// The ticket's build, leased to the runner, pushed and reported through the door: its review is queued.
async function toReview(w: World, t: TicketId, runner = 1): Promise<void> {
  await w.approve(t);
  const token = await w.lease(t, runner);
  w.github.prs.set(50 + t, { ...w.sync(t), pr_number: 50 + t, head_sha: sha(`h${t}`), diff_fp: sha(`fp${t}`), behind_by: 0 });
  expect(await report(w.ticket(t).job_id!, token, pushed(sha(`h${t}`), 50 + t), runner)).toEqual({ accepted: true });
  await w.ciPass(t);
  expect(w.ticket(t).phase).toBe("review");
}

describe("who may call", () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
    await w.approve(await w.create());
  });

  test.each([
    ["no credential", {}],
    ["an unknown credential", { authorization: "Bearer runner-9-test-credential" }],
    ["a credential without Bearer", { authorization: credential(1) }],
    ["the owner's token", { authorization: `Bearer ${OWNER_TOKEN}` }],
    ["a runner's stored hash, sent as its credential", "hash"],
    ["an Access token", { "cf-access-jwt-assertion": "a.b.c" }],
  ])("%s is refused on every call, and nothing is recorded", async (_, h) => {
    const headers = h === "hash" ? { authorization: `Bearer ${w.state.runners[1]!.token_hash}` } : (h as Record<string, string>);
    const events = w.events().length;
    for (const [path, body] of [["/runner/lease", { limited: false }], ["/runner/heartbeat", { job: 1, token: 1 }], ["/runner/report", { job: 1, token: 1, result: pushed(sha("x"), 1) }]] as const) {
      expect((await post(path, body, headers)).status).toBe(401);
    }
    expect(w.events()).toHaveLength(events);
    expect(w.state.runners[1]!.last_seen_at).toBe(null);
  });

  test("a credential in the URL is never read", async () => {
    expect((await post("/runner/lease", { limited: false }, {}, `http://factory/runner/lease?token=${credential(1)}`)).status).toBe(401);
  });

  test("only POST, and only the three calls", async () => {
    for (const [method, path] of [["GET", "/runner/lease"], ["PUT", "/runner/report"], ["POST", "/runner/other"], ["POST", "/runner/hasOwnProperty"]] as const) {
      const res = await api.handle(new Request(`http://factory${path}`, { method, headers: as(1), body: method === "GET" ? null : "{}" }));
      expect([path, res.status]).toEqual([path, 404]);
    }
  });

  test("a disabled runner is given no work", async () => {
    await w.send("RunnerDisabled", { runner: 1 });
    expect((await leaseTimesOut(w)).status).toBe(204);
    expect(w.events("LeaseGranted")).toEqual([]);
  });

  test.each([
    ["not JSON", "/runner/lease", "{"],
    ["missing config_hash", "/runner/lease", { limited: false }],
    ["limited not a boolean", "/runner/lease", { limited: "no", config_hash: "a".repeat(64) }],
    ["an extra field", "/runner/lease", { limited: false, config_hash: "a".repeat(64), runner: 2 }],
    ["a job that is not a number", "/runner/heartbeat", { job: "1", token: 1 }],
    ["a token of 0", "/runner/heartbeat", { job: 1, token: 0 }],
    ["no result", "/runner/report", { job: 1, token: 1 }],
    ["a result of neither kind", "/runner/report", { job: 1, token: 1, result: { pushed: null } }],
    ["a build result with a review's field", "/runner/report", { job: 1, token: 1, result: { ...pushed(sha("x"), 1), verdict: "approve" } }],
    ["an unknown failed step", "/runner/report", { job: 1, token: 1, result: { ...pushed(sha("x"), 1), failed_step: "disk" } }],
    ["a push step on a review", "/runner/report", { job: 1, token: 1, result: { ...reviewed(sha("x"), "approve", []), failed_step: "push" } }],
    ["a finding with line 0", "/runner/report", { job: 1, token: 1, result: reviewed(sha("x"), "changes", [{ path: "a", line: 0, text: "t" }]) }],
    ["a finding with an extra field", "/runner/report", { job: 1, token: 1, result: reviewed(sha("x"), "changes", [{ path: "a", line: 1, text: "t", severity: 1 } as never]) }],
    ["a finding whose text is over FINDING_TEXT_LIMIT", "/runner/report", { job: 1, token: 1, result: reviewed(sha("x"), "changes", [{ path: "a", line: 1, text: "t".repeat(FINDING_TEXT_LIMIT + 1) }]) }],
    ["a second finding whose path is over FINDING_PATH_LIMIT", "/runner/report", { job: 1, token: 1, result: reviewed(sha("x"), "changes", [{ path: "a", line: 1, text: "t" }, { path: "p".repeat(FINDING_PATH_LIMIT + 1), line: null, text: "t" }]) }],
    ["usage with a negative count", "/runner/report", { job: 1, token: 1, result: { ...pushed(sha("x"), 1), usage: { input: -1, output: 0, cache_read: 0, cache_write: 0, turns: 0 } } }],
    ["a build result whose note is over NOTE_LIMIT", "/runner/report", { job: 1, token: 1, result: { ...pushed(sha("x"), 1), note: "n".repeat(NOTE_LIMIT + 1) } }],
    ["a review result whose note is over NOTE_LIMIT", "/runner/report", { job: 1, token: 1, result: { ...reviewed(sha("x"), "approve", []), note: "n".repeat(NOTE_LIMIT + 1) } }],
  ])("a body with %s is refused before any event", async (_, path, body) => {
    const events = w.events().length;
    expect((await post(path, body)).status).toBe(400);
    expect(w.events()).toHaveLength(events);
  });

  test("a note of exactly NOTE_LIMIT is accepted, and NOTE_LIMIT is above the runner's own NOTE_MAX", async () => {
    expect(NOTE_LIMIT).toBeGreaterThan(NOTE_MAX);
    const g = await lease();
    const note = "n".repeat(NOTE_LIMIT);
    expect(await report(g.job, g.token, { pushed: null, pr_number: null, failed_step: "clone", note, usage: null, leak: false })).toEqual({ accepted: true });
    expect(w.events().at(-1)).toMatchObject({ kind: "JobReported", rejected: null, payload: { result: { note } } });
  });
});

describe("lease", () => {
  test("grants a build as the runner parses it, with a GitHub token made for its kind, and marks the runner seen", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    const g = await lease();
    const j = w.state.jobs[g.job]!;
    expect(g).toEqual({
      job: j.id, token: j.token, kind: "build", inputs: j.inputs, head_at_lease: null, main_sha: w.state.factory.main_sha,
      github: { token: "gh-build-1", expires: w.github.expires }, heartbeat_s: ENV.config.timers.heartbeat_s,
    });
    expect(j).toMatchObject({ state: "leased", runner_id: 1 });
    expect(w.events().at(-1)).toMatchObject({ kind: "LeaseGranted", actor: "runner:1", rejected: null, payload: { main_sha: g.main_sha } });
    expect(w.state.runners[1]!.last_seen_at).toBe(w.clock.now());
  });

  test("gives a review before an older build, and the oldest of each kind first", async () => {
    const w = await world(3);
    const a = await w.create();
    const b = await w.create();
    const c = await w.create();
    await w.approve(a); // the oldest build
    await toReview(w, b, 2); // b's build is leased past a's, then its review is queued
    await w.approve(c);
    const first = await lease(1);
    expect([first.kind, first.inputs.ticket.id]).toEqual(["review", b]);
    const second = await lease(3);
    expect([second.kind, second.inputs.ticket.id]).toEqual(["build", a]);
    expect(w.github.calls.filter((x) => x.method === "mintToken").map((x) => x.arg)).toEqual(["review", "build"]);
  });

  test("the grant names main as the lease recorded it, even if main moves before the answer", async () => {
    const w = await world();
    await w.approve(await w.create());
    const { apply } = await import("./store.ts");
    let moveMain = false;
    const f = new Factory(w.db, { github: w.github, alerts: w.alerts, clock: w.clock, env: ENV, schema: SCHEMA, config_hash: "c".repeat(64) },
      async () => {
        if (!moveMain) return;
        moveMain = false; // another request's event, while the lease's submit waits on its alarm
        apply(w.db, ENV, { ts: w.clock.now(), actor: "github", ticket_id: null, dedup: null, kind: "MainObserved", payload: { main_sha: sha("m1"), ci: "pass" } });
      });
    api = new RunnerApi(f);
    const before = w.state.factory.main_sha;
    moveMain = true;
    const g = await lease();
    expect(w.state.factory.main_sha).toBe(sha("m1"));
    expect(g.main_sha).toBe(before);
    expect(w.events("LeaseGranted").at(-1)!.payload.main_sha).toBe(before);
  });

  test("a review's grant names the head it reviews", async () => {
    const w = await world();
    const t = await w.create();
    await toReview(w, t);
    const g = await lease(2);
    expect([g.kind, g.head_at_lease, g.github.token]).toEqual(["review", sha(`h${t}`), "gh-review-1"]);
  });

  test("answers 204 while halted, after waiting, and makes no GitHub token", async () => {
    const w = await world();
    await w.approve(await w.create());
    await w.send("Halted", { reason: "owner", note: null });
    expect((await leaseTimesOut(w)).status).toBe(204);
    expect(w.github.count("mintToken")).toBe(0);
    expect(w.events("LeaseGranted")).toEqual([]);
  });

  test("waits up to 25 seconds: an alarm before then does not end the wait", async () => {
    const w = await world();
    const until = w.clock.now() + 25_000;
    const { reply: p, waits } = waiting(w);
    await waits();
    let done = false;
    void p.then(() => (done = true));
    w.clock.t = until - 1;
    await w.alarm();
    await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);
    w.clock.t = until;
    await w.alarm();
    expect((await p).status).toBe(204);
  });

  test("a wait woken by an event near its end sets the alarm for that end, and leaves no wait behind it", async () => {
    const w = await world();
    const until = w.clock.now() + 25_000;
    const { reply, waits } = waiting(w);
    await waits();
    w.clock.t = until - 6000;
    const alarms = w.alarms.length;
    await w.send("Resumed", {}); // refused, but an event: the wait looks for work again, and waits on
    await vi.waitFor(() => expect(w.alarms.length).toBeGreaterThan(alarms + 1));
    expect(w.alarms.at(-1)).toBe(until);
    w.clock.t = until;
    await w.alarm();
    expect((await reply).status).toBe(204);
    expect(w.factory.nextAlarm()).toBe(until + 15_000);
  });

  test("a wait whose alarm cannot be set fails, and leaves nothing to hold the next alarm", async () => {
    const w = await world();
    let failing = true;
    const f = new Factory(w.db, { github: w.github, alerts: w.alerts, clock: w.clock, env: ENV, schema: SCHEMA, config_hash: "c".repeat(64) },
      async () => { if (failing) throw new Error("setAlarm failed"); });
    const until = w.clock.now() + 25_000;
    await expect(f.changed(until)).rejects.toThrow("setAlarm failed");
    failing = false;
    w.clock.t = until + 1;
    expect(f.nextAlarm()).toBe(w.clock.now() + 15_000);
  });

  test("a job queued while a lease request waits is granted to it at once", async () => {
    const w = await world();
    const t = await w.create();
    const { reply: p, waits } = waiting(w);
    await waits();
    await w.approve(t);
    const r = await p;
    expect(r.status).toBe(200);
    expect(r.body.inputs.ticket.id).toBe(t);
  });

  test("grants nothing until main has been read: a grant names main's head", async () => {
    const w = await new World().start(1);
    api = new RunnerApi(w.factory);
    await w.approve(await w.create());
    expect((await leaseTimesOut(w)).status).toBe(204);
    expect(w.github.count("mintToken")).toBe(0);
    expect(w.state.factory.main_sha).not.toBe(null); // that alarm read main: a ticket is busy
    expect((await lease()).kind).toBe("build");
  });

  test("a runner that holds a lease is given no second job", async () => {
    const w = await world();
    await w.approve(await w.create());
    await w.approve(await w.create());
    await lease();
    expect((await leaseTimesOut(w)).status).toBe(204);
    expect(w.github.count("mintToken")).toBe(1);
  });

  test("a failure to make the GitHub token spends no lease", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    w.github.failures.mintToken = 1;
    await expect(post("/runner/lease", { limited: false, config_hash: serverHash, protocol: RUNNER_PROTOCOL })).rejects.toThrow("mintToken failed");
    expect(w.state.jobs[w.ticket(t).job_id!]).toMatchObject({ state: "queued", gen: 0 });
    expect(w.events("LeaseGranted")).toEqual([]);
    expect((await lease()).job).toBe(w.ticket(t).job_id);
  });

  test("a job taken by another runner while the token was made is not granted: the next one is", async () => {
    const w = await world(3);
    const a = await w.create();
    const b = await w.create();
    await w.approve(a);
    await w.approve(b);
    const minting = gate();
    w.github.gates.mintToken = minting.promise;
    const p = post("/runner/lease", { limited: false, config_hash: serverHash, protocol: RUNNER_PROTOCOL });
    await vi.waitFor(() => expect(w.github.count("mintToken")).toBe(1));
    await w.lease(a, 2); // runner 2 takes a's job meanwhile
    minting.open();
    const r = await p;
    expect(r.body.inputs.ticket.id).toBe(b);
    expect(w.state.jobs[r.body.job]).toMatchObject({ state: "leased", runner_id: 1, token: r.body.token });
    // The lost try is recorded, refused, with no job_id: the lease's main is looked up by job_id (leasedMain).
    expect(w.db.exec("SELECT json_extract(payload, '$.job') AS job, job_id FROM events WHERE kind = 'LeaseGranted' AND rejected IS NOT NULL"))
      .toEqual([{ job: w.ticket(a).job_id, job_id: null }]);
    expect(w.github.count("mintToken")).toBe(2);
  });

  test("the token and head are the ones current when the lease is recorded", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    const minting = gate();
    w.github.gates.mintToken = minting.promise;
    const p = post("/runner/lease", { limited: false, config_hash: serverHash, protocol: RUNNER_PROTOCOL });
    await vi.waitFor(() => expect(w.github.count("mintToken")).toBe(1));
    await w.approve(await w.create());
    await w.lease(2, 2); // another lease takes a token meanwhile
    minting.open();
    const r = await p;
    expect(r.body.token).toBe(2);
    expect(r.body.inputs.ticket.id).toBe(t);
  });
});

describe("a review is never the builder's (T280)", () => {
  test("the builder is given nothing, then the next build; the other runner the review", async () => {
    const w = await world();
    const t = await w.create();
    await toReview(w, t, 1);
    expect(w.ticket(t).built_by).toBe(1);
    // Only the review is queued: the runner that built its head waits, and is given nothing.
    expect((await leaseTimesOut(w, 1)).status).toBe(204);
    expect(w.state.jobs[w.ticket(t).job_id!]).toMatchObject({ kind: "review", state: "queued" });
    expect(w.github.count("mintToken")).toBe(0);
    // A build is queued: it is given that, though the older review waits, reviews first.
    const u = await w.create();
    await w.approve(u);
    const next = await lease(1);
    expect([next.kind, next.inputs.ticket.id]).toEqual(["build", u]);
    const review = await lease(2);
    expect([review.kind, review.inputs.ticket.id, review.head_at_lease]).toEqual(["review", t, sha(`h${t}`)]);
  });
});

describe("capabilities (#337)", () => {
  // r1 and r2 hold the default capabilities; r3, "devin", only build:devin.
  async function devinWorld(): Promise<World> {
    const w = await world(2);
    expect((await w.send("RunnerRegistered", { name: "devin", token_hash: credentialHash(3), can: ["build:devin"] })).rejected).toBeNull();
    return w;
  }
  async function devinTicket(w: World): Promise<TicketId> {
    expect((await w.send("TicketCreated", { title: "d", body: "b", lane: "devin" })).rejected).toBeNull();
    return w.state.next.ticket - 1;
  }

  test("a devin build goes only to a runner holding build:devin, which is never given a review or a factory build", async () => {
    const w = await devinWorld();
    const a = await w.create();
    const b = await w.create();
    await w.approve(a); // the oldest build, a factory one
    const d = await devinTicket(w);
    await w.approve(d);
    // step refuses the lease itself, whoever asks for it: the devin runner is idle here.
    const factoryBuild = w.ticket(a).job_id!;
    expect((await w.send("LeaseGranted", { job: factoryBuild, runner: 3, token: w.state.factory.next_token, head_at_lease: null, main_sha: w.state.factory.main_sha }, "runner:3")).rejected).toBe("not-enabled");
    const g = await lease(3);
    expect([g.kind, g.inputs.ticket.id]).toEqual(["build", d]);
    await toReview(w, b, 2); // a review is queued beside a's factory build
    expect((await leaseTimesOut(w, 3)).status).toBe(204);
    const first = await lease(1);
    expect([first.kind, first.inputs.ticket.id]).toEqual(["review", b]);
  });

  test("a job the runner may not take is passed over before the config check: no config-mismatch for it", async () => {
    const w = await devinWorld();
    const a = await w.create();
    await w.approve(a);
    w.db.exec("UPDATE jobs SET inputs = json_set(inputs, '$.config_hash', ?) WHERE id = ?", ["0".repeat(64), w.ticket(a).job_id!]);
    expect((await leaseTimesOut(w, 3)).status).toBe(204);
    expect(Object.values(w.state.faults).filter((f) => f.class === "config-mismatch")).toEqual([]);
  });

  test("a runner with build:devin and review reviews another runner's change, never its own build", async () => {
    const w = await world(2);
    expect((await w.send("RunnerRegistered", { name: "devin", token_hash: credentialHash(3), can: ["build:devin", "review"] })).rejected).toBeNull();
    const a = await w.create();
    await toReview(w, a, 1);
    const rev = await lease(3);
    expect([rev.kind, rev.inputs.ticket.id, rev.head_at_lease]).toEqual(["review", a, sha(`h${a}`)]);
    expect(await report(rev.job, rev.token, reviewed(sha(`h${a}`), "approve", []), 3)).toEqual({ accepted: true });

    const d = await devinTicket(w);
    await toReview(w, d, 3);
    expect((await leaseTimesOut(w, 3)).status).toBe(204);
    const other = await lease(1);
    expect([other.kind, other.inputs.ticket.id, other.head_at_lease]).toEqual(["review", d, sha(`h${d}`)]);
  });

  test("a push during a devin review: failed report leaves the ticket in review on the new head with no approval; another runner approves, then checks pass to merge", async () => {
    const w = await world(2);
    expect((await w.send("RunnerRegistered", { name: "devin", token_hash: credentialHash(3), can: ["build:devin", "review"] })).rejected).toBeNull();
    const a = await w.create();
    await toReview(w, a, 1);
    const g = await lease(3);
    expect([g.kind, g.inputs.ticket.id, g.head_at_lease]).toEqual(["review", a, sha(`h${a}`)]);

    const moved = sha("h1-moved");
    const obs = { ...w.github.pr(50 + a), head_sha: moved, diff_fp: sha("fp1-moved"), ci: { sha: moved, state: "pending" as const, runs: [] } };
    w.github.prs.set(50 + a, obs);
    await w.send("PrObserved", obs, "github");
    expect(await report(g.job, g.token, {
      sha: sha(`h${a}`), verdict: null, findings: [], failed_step: "model",
      note: "model: the branch moved during the review: the reviewer may have pushed", usage: null, leak: false,
    }, 3)).toEqual({ accepted: true });
    expect(w.ticket(a)).toMatchObject({ phase: "review", head_sha: moved, rev_yes: [] });

    const retry = await lease(2);
    expect([retry.kind, retry.inputs.ticket.id, retry.head_at_lease]).toEqual(["review", a, moved]);
    expect(await report(retry.job, retry.token, reviewed(moved, "approve", []), 2)).toEqual({ accepted: true });
    expect(w.ticket(a)).toMatchObject({ phase: "ci", head_sha: moved, rev_yes: ["claude"] });

    await w.ciPass(a);
    expect(w.ticket(a)).toMatchObject({ phase: "merge", head_sha: moved });
  });
});

describe("a change built in another lane gets a review from every required seat (T212)", () => {
  // r1 is the factory's runner; credential 3, "claude", holds only build:claude; credential 4 only review:instinct.
  const [WORKER, INSTINCT] = [3, 4];
  const FINDING = { path: "server/x.ts", line: 12, text: "a finding" };
  const COUNTED = { status: 200, body: { recorded: true, counted: true } };
  const door = async (w: World, runner: number, method: string, path: string, body?: unknown): Promise<Reply> => {
    const headers = { ...as(runner), ...(body === undefined ? {} : { "content-type": "application/json", "idempotency-key": `k${runner}-${path}` }) };
    const res = await new DoorApi(w.factory).handle(new Request(`http://factory${path}`, { method, headers, body: body === undefined ? null : JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };

  // The ticket in lane claude, built and pushed by the worker through the door, and through CI.
  async function built() {
    const w = await world(1);
    expect((await w.send("RunnerRegistered", { name: "claude", token_hash: credentialHash(WORKER), can: ["build:claude"] })).rejected).toBeNull();
    expect((await w.send("RunnerRegistered", { name: "instinct", token_hash: credentialHash(INSTINCT), can: ["review:instinct"] })).rejected).toBeNull();
    expect((await w.send("SeatsSet", { seats: ["claude", "instinct"] })).rejected).toBeNull();
    expect((await w.send("TicketCreated", { title: "c", body: "b", lane: "claude" })).rejected).toBeNull();
    const t = w.state.next.ticket - 1;
    await w.approve(t);
    const b = await lease(WORKER);
    expect([b.kind, b.inputs.ticket.id]).toEqual(["build", t]);
    const head = sha(`h${t}`);
    w.github.prs.set(50 + t, { ...w.sync(t), pr_number: 50 + t, head_sha: head, diff_fp: sha(`fp${t}`), behind_by: 0 });
    expect(await report(b.job, b.token, pushed(head, 50 + t), WORKER)).toEqual({ accepted: true });
    await w.ciPass(t);
    expect(w.ticket(t).phase).toBe("review");
    const jobs = Object.values(w.state.jobs).filter((j) => j.ticket_id === t && j.kind === "review");
    expect(jobs.map((j) => [j.seat, j.state])).toEqual([["claude", "queued"], ["instinct", "queued"]]);
    w.github.diffs.set(`${w.state.factory.main_sha}..${head}`, [{ path: "server/x.ts", lines: [12] }]);
    return { w, t, head, claude: jobs[0]!.id, seat: jobs[1]!.id };
  }

  test("the factory's runner reviews for the seat claude, the outside key has its own listed, the worker neither; both approve: the merge", async () => {
    const { w, t, head, claude, seat } = await built();
    expect((await leaseTimesOut(w, WORKER)).status).toBe(204);
    expect(await door(w, WORKER, "GET", "/checker/reviews")).toEqual({ status: 403, body: { error: "this key does not open this door" } });
    expect((await door(w, INSTINCT, "GET", "/checker/reviews")).body.reviews.map((r: { job: number }) => r.job)).toEqual([seat]);
    const g = await lease(1);
    expect([g.kind, g.job, g.inputs.ticket.id]).toEqual(["review", claude, t]);
    expect((await leaseTimesOut(w, WORKER)).status).toBe(204);
    expect(w.state.jobs[seat]).toMatchObject({ state: "queued", runner_id: null });
    expect(await report(g.job, g.token, reviewed(head, "approve", []))).toEqual({ accepted: true });
    expect(w.ticket(t)).toMatchObject({ phase: "review", rev_yes: ["claude"] });
    expect(await door(w, INSTINCT, "POST", `/checker/reviews/${seat}/answer`, { head, verdict: "approve", findings: [] })).toEqual(COUNTED);
    expect(w.ticket(t)).toMatchObject({ phase: "merge", rev_yes: ["claude", "instinct"] });
  });

  test("the outside `changes` sends the build back to the worker of lane claude, with the finding", async () => {
    const { w, t, head, seat } = await built();
    expect(await door(w, INSTINCT, "POST", `/checker/reviews/${seat}/answer`, { head, verdict: "changes", findings: [FINDING] })).toEqual(COUNTED);
    expect(w.ticket(t).phase).toBe("build");
    expect((await leaseTimesOut(w, 1)).status).toBe(204);
    const b = await lease(WORKER);
    expect([b.kind, b.inputs.ticket.id]).toEqual(["build", t]);
    expect(b.inputs.context).toMatchObject({ cause: "review-changes", review_job: seat, findings: [FINDING] });
  });
});

describe("a key that takes no job (#406)", () => {
  test.each(["propose", "check"])("a key holding only %s is answered 403 on every runner call, and leaves no trace", async (can) => {
    const w = await world(1);
    expect((await w.send("RunnerRegistered", { name: "door", token_hash: credentialHash(3), can: [can] })).rejected).toBeNull();
    const t = await w.create();
    await w.approve(t);
    const token = await w.lease(t, 1);
    const job = w.ticket(t).job_id!;
    const before = dump(w.db);
    // Each lease that would raise a config-mismatch from a runner, a well-formed call, and a malformed one.
    for (const [path, body] of [
      ["/runner/lease", { limited: false, config_hash: serverHash, protocol: RUNNER_PROTOCOL, version: "x" }],
      ["/runner/lease", { limited: true, config_hash: "0".repeat(64), protocol: RUNNER_PROTOCOL }],
      ["/runner/lease", { limited: false, config_hash: serverHash, protocol: 0 }],
      ["/runner/heartbeat", { job, token }],
      ["/runner/report", { job, token, result: pushed(sha("x"), 1) }],
      ["/runner/report", "{"],
    ] as const) {
      expect(await post(path, body, as(3))).toEqual({ status: 403, body: { error: "this key may not review or build" } });
    }
    expect(dump(w.db)).toEqual(before); // no event, no fault, no last_seen_at, the lease as it was
    expect(w.state.faults).toEqual({});
    expect(w.state.runners[2]).toMatchObject({ can: [can], last_seen_at: null, version: null, limited: false });
  });

  test("a key holding review:instinct is given no lease, also with a review for its seat waiting (T204)", async () => {
    const w = await world(1);
    expect((await w.send("RunnerRegistered", { name: "instinct", token_hash: credentialHash(3), can: ["review:instinct"] })).rejected).toBeNull();
    expect((await w.send("SeatsSet", { seats: ["claude", "instinct"] })).rejected).toBeNull();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t, 1);
    await w.push(t);
    await w.ciPass(t);
    const jobs = Object.values(w.state.jobs).filter((j) => j.ticket_id === t && j.kind === "review");
    expect(jobs.map((j) => [j.seat, j.state])).toEqual([["claude", "queued"], ["instinct", "queued"]]);
    const before = dump(w.db);
    for (const [path, body] of [
      ["/runner/lease", { limited: false, config_hash: serverHash, protocol: RUNNER_PROTOCOL, version: "x" }],
      ["/runner/lease", { limited: true, config_hash: "0".repeat(64), protocol: RUNNER_PROTOCOL }],
      ["/runner/heartbeat", { job: jobs[1]!.id, token: 1 }],
      ["/runner/report", { job: jobs[1]!.id, token: 1, result: pushed(sha("x"), 1) }],
    ] as const) {
      expect(await post(path, body, as(3))).toEqual({ status: 403, body: { error: "this key may not review or build" } });
    }
    expect(dump(w.db)).toEqual(before);
    expect(w.state.runners[2]).toMatchObject({ can: ["review:instinct"], last_seen_at: null, version: null });
  });
});

describe("a limited runner", () => {
  test("is recorded as limited once, given no job, and its waiting tickets say runner:model-limit", async () => {
    const w = await world(1);
    const t = await w.create();
    await w.approve(t);
    for (let i = 0; i < 3; i++) expect((await post("/runner/lease", { limited: true, config_hash: serverHash, protocol: RUNNER_PROTOCOL })).status).toBe(204);
    expect(w.events("RunnerLimited")).toMatchObject([{ actor: "runner:1", rejected: null }]);
    expect(w.events().filter((e) => e.rejected !== null)).toEqual([]);
    expect(w.events("LeaseGranted")).toEqual([]);
    expect(w.github.count("mintToken")).toBe(0);
    expect(w.state.runners[1]).toMatchObject({ limited: true, last_seen_at: w.clock.now() });
    const { waitingOn } = await import("../core/step.ts");
    expect(waitingOn(w.ticket(t), w.state.factory, w.state.jobs[w.ticket(t).job_id!]!, [w.state.runners[1]!]).on).toBe("runner:model-limit");
  });

  test("is recovered by its first request without the flag, which can then be granted work", async () => {
    const w = await world(1);
    await w.approve(await w.create());
    await post("/runner/lease", { limited: true, config_hash: serverHash, protocol: RUNNER_PROTOCOL });
    expect((await lease()).kind).toBe("build");
    await w.alarm();
    expect(w.events("RunnerRecovered")).toMatchObject([{ actor: "runner:1", rejected: null }]);
    expect(w.state.runners[1]!.limited).toBe(false);
    await leaseTimesOut(w);
    expect(w.events("RunnerRecovered")).toHaveLength(1);
    expect(w.events().filter((e) => e.rejected !== null)).toEqual([]);
  });
});

describe("a runner the owner paused (T283)", () => {
  test("is answered 204 and seen, with no GitHub token made; another runner gets the job", async () => {
    const w = await world();
    await w.approve(await w.create());
    await w.send("PauseSet", { runner: 1, paused: true });
    const asked = w.clock.now();
    expect((await leaseTimesOut(w, 1)).status).toBe(204);
    expect(w.state.runners[1]!.last_seen_at).toBeGreaterThanOrEqual(asked);
    expect(w.github.count("mintToken")).toBe(0);
    expect(w.events("LeaseGranted")).toEqual([]);
    expect((await lease(2)).kind).toBe("build");
  });

  test("a waiting request is answered as the runner is unpaused", async () => {
    const w = await world(1);
    await w.approve(await w.create());
    await w.send("PauseSet", { runner: 1, paused: true });
    const { reply, waits } = waiting(w);
    await waits();
    await w.send("PauseSet", { runner: 1, paused: false });
    const r = await reply;
    expect(r.status).toBe(200);
    expect(parseLeaseGrant(r.body, ENV.config).kind).toBe("build");
  });

  test("limited and then recovered, is still paused", async () => {
    const w = await world(1);
    await w.approve(await w.create());
    await w.send("PauseSet", { runner: 1, paused: true });
    const since = w.state.runners[1]!.paused_since;
    expect(since).not.toBeNull();
    expect((await post("/runner/lease", { limited: true, config_hash: serverHash, protocol: RUNNER_PROTOCOL })).status).toBe(204);
    expect(w.state.runners[1]!.limited).toBe(true);
    expect((await leaseTimesOut(w)).status).toBe(204);
    expect(w.events("RunnerRecovered")).toMatchObject([{ actor: "runner:1", rejected: null }]);
    expect(w.state.runners[1]).toMatchObject({ limited: false, paused_since: since });
    expect((await leaseTimesOut(w)).status).toBe(204);
    expect(w.events("LeaseGranted")).toEqual([]);
  });
});

describe("heartbeat", () => {
  test("keeps the lease live, and hands over a fresh GitHub token only when the runner's is within 10 minutes of expiring", async () => {
    const w = await world();
    await w.approve(await w.create());
    w.github.expires = w.clock.now() + 600_000 + 30_000; // ten minutes, and one heartbeat
    const g = await lease();
    w.clock.advance(29_999);
    expect(await heartbeat(g.job, g.token)).toEqual({ live: true, github: null });
    expect(w.state.jobs[g.job]!.expires_at).toBe(w.clock.now() + 120_000);
    w.clock.advance(1);
    w.github.expires = w.clock.now() + 3_600_000;
    expect(await heartbeat(g.job, g.token)).toEqual({ live: true, github: { token: "gh-build-2", expires: w.github.expires } });
    expect(await heartbeat(g.job, g.token)).toEqual({ live: true, github: null });
  });

  test.each([
    ["reported", async (w: World, g: { job: number; token: number }) => void (await report(g.job, g.token, { pushed: null, pr_number: null, failed_step: "clone", note: null, usage: null, leak: false }))],
    ["expired", async (w: World) => { w.clock.advance(120_000); await w.alarm(); }],
    ["cancelled by the owner", async (w: World) => void (await w.send("Stopped", { ticket: 1 }))],
    ["lost to another runner after it expired", async (w: World) => { w.clock.advance(120_000); await w.alarm(); await lease(2); }],
  ] as const)("a lease's token expiry is kept while it is live, and forgotten once it has %s", async (_, end) => {
    const w = await world();
    await w.approve(await w.create());
    const g = await lease();
    await heartbeat(g.job, g.token);
    expect([...api.expires.keys()]).toEqual([g.token]);
    await end(w, g);
    await heartbeat(g.job, g.token); // the next call from any runner
    expect([...api.expires.keys()]).toEqual(w.state.jobs[g.job]!.state === "leased" ? [w.state.jobs[g.job]!.token] : []);
    expect(api.expires.has(g.token)).toBe(false);
  });

  test("several leases that ended together are all forgotten by the next call", async () => {
    const w = await world(3);
    await w.approve(await w.create());
    await w.approve(await w.create());
    const a = await lease(1);
    const b = await lease(2);
    expect([...api.expires.keys()].sort()).toEqual([a.token, b.token].sort());
    w.clock.advance(120_000);
    await w.alarm(); // both expire
    await heartbeat(a.job, a.token, 3);
    expect([...api.expires.keys()]).toEqual([]);
  });

  test("after the server restarts, hands over a fresh token, since it no longer knows the old one's expiry", async () => {
    const w = await world();
    await w.approve(await w.create());
    const g = await lease();
    api = new RunnerApi(w.restart());
    expect(await heartbeat(g.job, g.token)).toEqual({ live: true, github: { token: "gh-build-2", expires: w.github.expires } });
  });

  test("a failure to make a fresh token still keeps the lease live, and the next heartbeat tries again", async () => {
    const w = await world();
    await w.approve(await w.create());
    w.github.expires = w.clock.now();
    const g = await lease();
    w.github.failures.mintToken = 1;
    w.clock.advance(30_000);
    expect(await heartbeat(g.job, g.token)).toEqual({ live: true, github: null });
    expect(w.state.jobs[g.job]!.expires_at).toBe(w.clock.now() + 120_000);
    expect((await heartbeat(g.job, g.token)).live).toBe(true);
    expect(w.github.count("mintToken")).toBe(3);
  });

  test("is not live for a dead token, another runner's lease, or a job never leased, and moves nothing", async () => {
    const w = await world();
    await w.approve(await w.create());
    const g = await lease();
    const expires = w.state.jobs[g.job]!.expires_at;
    w.clock.advance(1000);
    expect(await heartbeat(g.job, g.token + 1)).toEqual({ live: false });
    expect(await heartbeat(g.job, g.token, 2)).toEqual({ live: false });
    expect(await heartbeat(99, g.token)).toEqual({ live: false });
    expect(w.state.jobs[g.job]!.expires_at).toBe(expires);
    expect(w.state.runners[2]!.last_seen_at).toBe(null);
  });
});

describe("report", () => {
  test("a push is taken with the server's reading of its PR attached", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    const g = await lease();
    const pr = w.sync(t, { pr_number: 77, head_sha: sha("h"), diff_fp: sha("fp") });
    w.github.prs.set(77, pr);
    expect(await report(g.job, g.token, pushed(sha("h"), 77))).toEqual({ accepted: true });
    expect(w.events().at(-1)).toMatchObject({
      kind: "JobReported", actor: "runner:1", dedup: `report:1:${g.job}:${g.token}`, actions: ["Deliver", "BuildPush"],
      payload: { runner: 1, observation: pr, diff: null },
    });
    expect(w.ticket(t)).toMatchObject({ phase: "ci", pr_number: 77, head_sha: sha("h") });
  });

  test("a push whose PR cannot be read is not recorded: the runner sends it again", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    const g = await lease();
    w.github.prs.set(77, w.sync(t, { pr_number: 77, head_sha: sha("h") }));
    w.github.failures.observePr = 1;
    await expect(post("/runner/report", { job: g.job, token: g.token, result: pushed(sha("h"), 77) })).rejects.toThrow("observePr failed");
    expect(w.events("JobReported")).toEqual([]);
    expect(await report(g.job, g.token, pushed(sha("h"), 77))).toEqual({ accepted: true });
  });

  test.each([
    ["no push", { pushed: null, pr_number: 77, failed_step: "push" }, { accepted: true }],
    ["a push with no PR", { pushed: sha("h"), pr_number: null, failed_step: null }, { accepted: false, reason: "invalid" }],
  ] as const)("a build with %s reads nothing", async (_, r, answer) => {
    const w = await world();
    await w.approve(await w.create());
    const g = await lease();
    expect(await report(g.job, g.token, { ...r, note: null, usage: null, leak: false })).toEqual(answer);
    expect(w.github.count("observePr")).toBe(0);
  });

  test("the same report twice is answered from the first, without reading GitHub again", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    const g = await lease();
    w.github.prs.set(77, w.sync(t, { pr_number: 77, head_sha: sha("h") }));
    expect(await report(g.job, g.token, pushed(sha("h"), 77))).toEqual({ accepted: true });
    const events = w.events().length;
    expect(await report(g.job, g.token, pushed(sha("h"), 77))).toEqual({ accepted: true });
    expect(await report(g.job, g.token, pushed(sha("other"), 78))).toEqual({ accepted: true });
    expect(w.events()).toHaveLength(events);
    expect(w.github.count("observePr")).toBe(1);
  });

  test("the same report twice at once, both in flight, is taken once and answered alike", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    const g = await lease();
    w.github.prs.set(77, w.sync(t, { pr_number: 77, head_sha: sha("h") }));
    const reading = gate();
    w.github.gates.observePr = reading.promise;
    const both = Promise.all([report(g.job, g.token, pushed(sha("h"), 77)), report(g.job, g.token, pushed(sha("h"), 77))]);
    await vi.waitFor(() => expect(w.github.count("observePr")).toBe(2));
    reading.open();
    expect(await both).toEqual([{ accepted: true }, { accepted: true }]);
    expect(w.events("JobReported")).toHaveLength(1);
  });

  test("a report under a dead token is answered stale-token", async () => {
    const w = await world();
    await w.approve(await w.create());
    const g = await lease();
    w.clock.advance(120_000);
    await w.alarm(); // the lease expires
    expect(await report(g.job, g.token, pushed(sha("h"), 77))).toEqual({ accepted: false, reason: "stale-token" });
    expect(w.events().at(-1)).toMatchObject({ kind: "JobReported", rejected: "stale-token", payload: { observation: null } });
    expect(await report(g.job, g.token, reviewed(sha("h"), "changes", [{ path: "a", line: 1, text: "x" }]), 2)).toEqual({ accepted: false, reason: "stale-token" });
    expect([w.github.count("observePr"), w.github.count("changedLines")]).toEqual([0, 0]); // no GitHub read for a dead token
  });

  test("a runner cannot report on another runner's job, and its try does not take the holder's key", async () => {
    const w = await world();
    await w.approve(await w.create());
    const g = await lease(1);
    expect(await report(g.job, g.token, { pushed: null, pr_number: null, failed_step: "clone", note: null, usage: null, leak: false }, 2))
      .toEqual({ accepted: false, reason: "stale-token" });
    expect(w.events().at(-1)).toMatchObject({ actor: "runner:2", rejected: "stale-token" });
    expect(w.state.jobs[g.job]).toMatchObject({ state: "leased", runner_id: 1 });
    expect(await report(g.job, g.token, { pushed: null, pr_number: null, failed_step: "clone", note: null, usage: null, leak: false }, 1)).toEqual({ accepted: true });
  });

  test("a review's result on a build job reads no diff, and is invalid", async () => {
    const w = await world();
    await w.approve(await w.create());
    const g = await lease();
    expect(await report(g.job, g.token, reviewed(sha("h"), "changes", [{ path: "a", line: 1, text: "x" }]))).toEqual({ accepted: false, reason: "invalid" });
    expect(w.github.count("changedLines")).toBe(0);
  });

  describe("a review", () => {
    async function reviewing() {
      const w = await world();
      const t = await w.create();
      await toReview(w, t);
      const g = await lease(2);
      w.github.diffs.set(`${g.main_sha}..${g.head_at_lease}`, [{ path: "src/a.ts", lines: [3, 4] }, { path: "img.png", lines: [] }]);
      return { w, t, g };
    }

    test("whose findings point at lines and files the diff changed asks for changes", async () => {
      const { w, t, g } = await reviewing();
      const findings = [{ path: "src/a.ts", line: 4, text: "x" }, { path: "img.png", line: null, text: "y" }];
      expect(await report(g.job, g.token, reviewed(g.head_at_lease!, "changes", findings), 2)).toEqual({ accepted: true });
      expect(w.events().at(-1)).toMatchObject({ actions: ["Deliver", "ReviewChanges"], payload: { diff: w.github.diffs.get(`${g.main_sha}..${g.head_at_lease}`) } });
      expect(w.github.calls.filter((c) => c.method === "changedLines").map((c) => c.arg)).toEqual([`${g.main_sha}..${g.head_at_lease}`]);
      expect(w.ticket(t).phase).toBe("build");
    });

    test.each([
      ["a line the diff did not change", { path: "src/a.ts", line: 5, text: "x" }],
      ["a file the diff did not touch", { path: "src/b.ts", line: 3, text: "x" }],
      ["a whole file the diff did not touch", { path: "src/b.ts", line: null, text: "x" }],
    ])("naming %s is a failed session", async (_, finding) => {
      const { w, t, g } = await reviewing();
      const env = w.ticket(t).env_used;
      expect(await report(g.job, g.token, reviewed(g.head_at_lease!, "changes", [{ path: "src/a.ts", line: 3, text: "ok" }, finding]), 2)).toEqual({ accepted: true });
      expect(w.events().at(-1)!.actions).toEqual(["Deliver", "ReviewEnvFail"]);
      expect(w.ticket(t)).toMatchObject({ phase: "review", env_used: env + 1, rev_yes: [] });
    });

    test("with a finding at exactly the limits is taken, and its job holds the finding; the text limit is above the runner's own 2,000", async () => {
      expect(FINDING_TEXT_LIMIT).toBeGreaterThan(2_000);
      const { w, t, g } = await reviewing();
      const finding = { path: "p".repeat(FINDING_PATH_LIMIT), line: null, text: "t".repeat(FINDING_TEXT_LIMIT) };
      w.github.diffs.set(`${g.main_sha}..${g.head_at_lease}`, [{ path: finding.path, lines: [] }]);
      expect(await report(g.job, g.token, reviewed(g.head_at_lease!, "changes", [finding]), 2)).toEqual({ accepted: true });
      expect(w.events().at(-1)!.actions).toEqual(["Deliver", "ReviewChanges"]);
      expect(w.state.jobs[g.job]!.result).toMatchObject({ verdict: "changes", findings: [finding] });
      expect(w.ticket(t).phase).toBe("build");
    });

    test("with too many findings is refused before any event; at the limit all findings reach the next build", async () => {
      const { w, t, g } = await reviewing();
      const findings = Array.from({ length: FINDINGS_MAX + 1 }, (_, i) => ({ path: "src/a.ts", line: 3, text: `finding ${i + 1}` }));
      const events = w.events().length;
      for (const verdict of ["changes", "approve"] as const) {
        const result = reviewed(g.head_at_lease!, verdict, findings);
        expect((await post("/runner/report", { job: g.job, token: g.token, result }, as(2))).status, verdict).toBe(400);
        expect(w.events()).toHaveLength(events);
        expect(w.state.jobs[g.job]!.state).toBe("leased");
      }
      const atLimit = findings.slice(0, FINDINGS_MAX);
      expect(await report(g.job, g.token, reviewed(g.head_at_lease!, "changes", atLimit), 2)).toEqual({ accepted: true });
      expect(w.state.jobs[w.ticket(t).job_id!]).toMatchObject({ kind: "build", state: "queued", inputs: { context: { findings: atLimit } } });
    });

    test("whose sha is empty, as the runner sends when the lease had no head, is a failed session", async () => {
      const { w, g } = await reviewing();
      expect(await report(g.job, g.token, reviewed("", "approve", []), 2)).toEqual({ accepted: true });
      expect(w.events().at(-1)!.actions).toEqual(["Deliver", "ReviewEnvFail"]);
    });

    test.each([
      ["a line the leased diff adds is taken", 3, ["Deliver", "ReviewChanges"]],
      ["a line only today's diff adds is a failed session", 7, ["Deliver", "ReviewEnvFail"]],
    ])("after main moves during the session, %s: the diff is read against main as the lease named it", async (_, line, actions) => {
      const { w, g } = await reviewing();
      const moved = sha("m1");
      await w.send("MainObserved", { main_sha: moved, ci: "pass" }, "github");
      expect(w.state.factory.main_sha).toBe(moved);
      w.github.diffs.set(`${moved}..${g.head_at_lease}`, [{ path: "src/a.ts", lines: [7] }]);
      expect(await report(g.job, g.token, reviewed(g.head_at_lease!, "changes", [{ path: "src/a.ts", line, text: "x" }]), 2)).toEqual({ accepted: true });
      expect(w.events().at(-1)!.actions.slice(0, 2)).toEqual(actions);
      expect(w.github.calls.filter((c) => c.method === "changedLines").map((c) => c.arg)).toEqual([`${g.main_sha}..${g.head_at_lease}`]);
    });

    test("leased a second time after main moved, is read against the main of its own lease", async () => {
      const { w, g } = await reviewing();
      w.clock.advance(120_000);
      await w.alarm(); // the first lease expires
      const moved = sha("m1");
      await w.send("MainObserved", { main_sha: moved, ci: "pass" }, "github");
      const again = await lease(2);
      expect([again.job, again.main_sha]).toEqual([g.job, moved]);
      w.github.diffs.set(`${moved}..${g.head_at_lease}`, [{ path: "src/a.ts", lines: [7] }]);
      expect(await report(again.job, again.token, reviewed(g.head_at_lease!, "changes", [{ path: "src/a.ts", line: 7, text: "x" }]), 2)).toEqual({ accepted: true });
      expect(w.events().at(-1)!.actions.slice(0, 2)).toEqual(["Deliver", "ReviewChanges"]);
    });

    test("a build's result on a review job reads no PR, and is invalid", async () => {
      const { w, g } = await reviewing();
      const reads = w.github.count("observePr"); // the build's, before the review
      w.github.failures.observePr = 1;
      expect(await report(g.job, g.token, pushed(sha("h"), 77), 2)).toEqual({ accepted: false, reason: "invalid" });
      expect(w.github.count("observePr")).toBe(reads);
    });

    test("with no findings reads no diff", async () => {
      const { w, t, g } = await reviewing();
      expect(await report(g.job, g.token, reviewed(g.head_at_lease!, "approve", []), 2)).toEqual({ accepted: true });
      expect(w.github.count("changedLines")).toBe(0);
      expect(w.events().at(-1)!.actions.slice(0, 2)).toEqual(["Deliver", "ReviewApprove"]);
      expect(w.ticket(t).rev_yes).toEqual(["claude"]);
    });

    test("whose diff cannot be read is not recorded: the runner sends it again", async () => {
      const { w, g } = await reviewing();
      w.github.failures.changedLines = 1;
      const findings = [{ path: "src/a.ts", line: 3, text: "x" }];
      await expect(post("/runner/report", { job: g.job, token: g.token, result: reviewed(g.head_at_lease!, "changes", findings) }, as(2))).rejects.toThrow("changedLines failed");
      expect(w.events().at(-1)!.kind).not.toBe("JobReported");
      expect(await report(g.job, g.token, reviewed(g.head_at_lease!, "changes", findings), 2)).toEqual({ accepted: true });
    });

    test("on a job that does not exist reads no diff and is invalid", async () => {
      const { w } = await reviewing();
      expect(await report(99, 1, reviewed(sha("h"), "changes", [{ path: "a", line: 1, text: "x" }]), 2)).toEqual({ accepted: false, reason: "invalid" });
      expect(w.github.count("changedLines")).toBe(0);
    });
  });

  describe("a build's base (T201)", () => {
    async function building() {
      const w = await world();
      const t = await w.create();
      await w.approve(t);
      const g = await lease();
      return { w, t, g };
    }
    const stored = (w: World, job: number) => [(w.events("JobReported").at(-1)!.payload as any).result, w.state.jobs[job]!.result];
    const unchanged: BuildResult = { pushed: null, pr_number: null, failed_step: null, note: null, usage: null, leak: false };

    test("a first build's base is taken and stored with its result", async () => {
      const { w, t, g } = await building();
      w.github.prs.set(77, w.sync(t, { pr_number: 77, head_sha: sha("h") }));
      expect(await report(g.job, g.token, { ...pushed(sha("h"), 77), base: sha("m1") })).toEqual({ accepted: true });
      expect(w.events().at(-1)!.actions).toEqual(["Deliver", "BuildPush"]);
      expect(stored(w, g.job).map((r) => r.base)).toEqual([sha("m1"), sha("m1")]);
    });

    test.each([
      ["a build that changed nothing, with a base", { ...unchanged, base: sha("m1") }],
      ["a build with a null base", { ...unchanged, base: null }],
    ])("%s is taken and stored as sent", async (_, r) => {
      const { w, g } = await building();
      expect(await report(g.job, g.token, r)).toEqual({ accepted: true });
      expect(stored(w, g.job)).toEqual([r, r]);
    });

    test("a build without one, as an older runner sends, is taken and stored without it", async () => {
      const { w, g } = await building();
      expect(await report(g.job, g.token, unchanged)).toEqual({ accepted: true });
      expect(stored(w, g.job)).toEqual([unchanged, unchanged]);
      for (const r of stored(w, g.job)) expect(Object.hasOwn(r, "base")).toBe(false);
    });

    test.each([
      ["39 characters", sha("m1").slice(1)],
      ["upper-case letters", sha("m1").toUpperCase()],
      ["empty", ""],
      ["a number", 1],
    ])("a base that is %s is refused, and the lease stays live", async (_, base) => {
      const { w, g } = await building();
      expect((await post("/runner/report", { job: g.job, token: g.token, result: { ...unchanged, base } })).status).toBe(400);
      expect(w.events("JobReported")).toEqual([]);
      expect(w.state.jobs[g.job]).toMatchObject({ state: "leased", token: g.token, outcome: null, result: null });
    });

    test("a review's result with a base is refused", async () => {
      const w = await world();
      const t = await w.create();
      await toReview(w, t);
      const g = await lease(2);
      const r = { ...reviewed(g.head_at_lease!, "approve", []), base: sha("m1") };
      expect((await post("/runner/report", { job: g.job, token: g.token, result: r }, as(2))).status).toBe(400);
      expect(w.state.jobs[g.job]).toMatchObject({ state: "leased", token: g.token, outcome: null, result: null });
    });
  });

  describe("what a job's time went to (T359): one that does not pass is dropped, and never costs the report (T367)", () => {
    const work: Work = {
      clone_s: 9, vm_s: 41, session_s: 2700, load: [3.1, 11.4], more: 2,
      commands: [{ what: "install", s: 75, exit: 0, ended: true }, { what: "check", s: 812, exit: null, ended: false }],
    };
    const told = (what: string) => ({ ...work, commands: [{ ...work.commands[1]!, what }] });
    const stored = (w: World, job: number) => [(w.events("JobReported").at(-1)!.payload as any).result, w.state.jobs[job]!.result];
    const stopped: BuildResult = { pushed: null, pr_number: null, failed_step: "model", note: "model: timed out", usage: null, leak: false };
    const BAD: [string, unknown][] = [
      ["a word more", told("lint")],
      ["a field more", { ...work, host: "builder-7" }],
      ["a command's own text", told("npm run check")],
      ["null", null],
      ["a text", "npm run check took 812 s"],
    ];

    // A build leased through the door, its PR as GitHub reads it, and the door that answers for this world.
    async function building() {
      const w = await world();
      const t = await w.create();
      await w.approve(t);
      const g = await lease();
      w.github.prs.set(77, w.sync(t, { pr_number: 77, head_sha: sha("h") }));
      return { w, g, door: api };
    }
    async function reviewing() {
      const w = await world();
      await toReview(w, await w.create());
      return { w, g: await lease(2) };
    }
    const sent = async (job: number, token: number, result: unknown, runner = 1) => post("/runner/report", { job, token, result }, as(runner));

    test("one that passes is stored as sent, for a build and a review", async () => {
      const { w: wb, g: gb } = await building();
      const build = { ...stopped, work };
      expect(await report(gb.job, gb.token, build)).toEqual({ accepted: true });
      expect(stored(wb, gb.job)).toEqual([build, build]);

      const { w, g } = await reviewing();
      const review = { ...reviewed(g.head_at_lease!, "approve", []), work: { ...work, session_s: 300, more: 0, commands: [] } };
      expect(await report(g.job, g.token, review, 2)).toEqual({ accepted: true });
      expect(stored(w, g.job)).toEqual([review, review]);
    });

    test.each(BAD)("%s, beside a push, is taken as without it, and the word stored; sent again, it is answered from the first", async (_, bad) => {
      const pushedAt = { ...pushed(sha("h"), 77), base: sha("m1") };
      const without = await building();
      const dropped = await building();

      api = without.door;
      expect(await report(without.g.job, without.g.token, pushedAt)).toEqual({ accepted: true });
      api = dropped.door;
      expect(await sent(dropped.g.job, dropped.g.token, { ...pushedAt, work: bad })).toEqual({ status: 200, body: { accepted: true } });

      const { w, g } = dropped;
      expect(w.events().at(-1)!.actions).toEqual(["Deliver", "BuildPush"]);
      expect(stored(w, g.job)).toEqual([{ ...pushedAt, work: "dropped" }, { ...pushedAt, work: "dropped" }]);
      const word = ',\\"work\\":\\"dropped\\"';
      const rows = dump(w.db);
      expect(rows.split(word)).toHaveLength(3); // in the event and in the job's row
      expect(rows.replaceAll(word, "")).toBe(dump(without.w.db));

      expect(await sent(g.job, g.token, { ...pushedAt, work: bad })).toEqual({ status: 200, body: { accepted: true } });
      expect(dump(w.db)).toBe(rows);
    });

    test("a review's that does not pass is dropped, and the review taken", async () => {
      const { w, g } = await reviewing();
      const review = reviewed(g.head_at_lease!, "approve", []);
      expect(await sent(g.job, g.token, { ...review, work: told("npx vitest run core/work.test.ts") }, 2)).toEqual({ status: 200, body: { accepted: true } });
      expect(w.state.jobs[g.job]).toMatchObject({ state: "succeeded", outcome: "approve" });
      expect(stored(w, g.job)).toEqual([{ ...review, work: "dropped" }, { ...review, work: "dropped" }]);
    });

    test("a report without one gets no word", async () => {
      const { w, g } = await building();
      expect(await report(g.job, g.token, stopped)).toEqual({ accepted: true });
      expect(stored(w, g.job)).toEqual([stopped, stopped]);
      for (const r of stored(w, g.job)) expect(Object.hasOwn(r, "work")).toBe(false);
    });

    test.each<[string, (head: string) => unknown, number]>([
      ["a build's note too long", () => ({ ...stopped, note: "x".repeat(NOTE_LIMIT + 1) }), 1],
      ["a build without leak", () => ({ pushed: null, pr_number: null, failed_step: "model", note: null, usage: null }), 1],
      ["a review with a base", (head) => ({ ...reviewed(head, "approve", []), base: sha("m1") }), 2],
    ])("with one that does not pass, %s is still a 400, and the lease stays live", async (_, result, runner) => {
      const { w, g } = runner === 1 ? await building() : await reviewing();
      const reported = w.events("JobReported").length;
      for (const [, bad] of BAD) {
        expect((await sent(g.job, g.token, { ...(result(g.head_at_lease!) as object), work: bad }, runner)).status).toBe(400);
      }
      expect(w.events("JobReported")).toHaveLength(reported);
      expect(w.state.jobs[g.job]).toMatchObject({ state: "leased", token: g.token, outcome: null, result: null });
      expect(await heartbeat(g.job, g.token, runner)).toMatchObject({ live: true });
    });
  });

  test("a first build naming another ticket's open PR is invalid, and attaches nothing", async () => {
    const w = await world();
    const a = await w.create();
    const b = await w.create();
    await w.approve(a);
    await w.lease(a, 2);
    await w.push(a); // a's PR is open, numbered 50 + a, on a's branch
    await w.approve(b);
    const g = await lease(1);
    expect(await report(g.job, g.token, pushed(w.ticket(a).head_sha!, 50 + a))).toEqual({ accepted: false, reason: "invalid" });
    expect(w.events("JobReported").at(-1)).toMatchObject({ rejected: "invalid", actions: [] });
    expect(w.ticket(b)).toMatchObject({ phase: "build", pr: "none", pr_number: null });
    expect(w.ticket(a)).toMatchObject({ pr: "open", pr_number: 50 + a });
    expect(w.state.factory.halted).toBe(false);
  });

  test("a rework push is read from the ticket's own PR, whatever number the runner names (#216)", async () => {
    const w = await world();
    const a = await w.create();
    const b = await w.create();
    await w.approve(b);
    await w.lease(b, 2);
    await w.push(b); // another open PR, numbered 50 + b
    await toReview(w, a);
    await w.lease(a, 2);
    await w.review(a, "changes");
    const g = await lease(1);
    w.github.prs.set(50 + a, { ...w.github.pr(50 + a), head_sha: sha("rework") });
    expect(await report(g.job, g.token, pushed(sha("rework"), 50 + b))).toEqual({ accepted: true });
    expect(w.github.calls.filter((c) => c.method === "observePr").at(-1)!.arg).toBe(50 + a);
    expect(w.ticket(a)).toMatchObject({ pr_number: 50 + a, head_sha: sha("rework") });
  });

  test("a first build whose PR is on its branch but at another commit is invalid", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    const g = await lease();
    w.github.prs.set(77, w.sync(t, { pr_number: 77, head_sha: sha("someone-else") }));
    expect(w.github.pr(77).head_ref).toBe(g.inputs.branch);
    expect(await report(g.job, g.token, pushed(sha("h"), 77))).toEqual({ accepted: false, reason: "invalid" });
    expect(w.ticket(t)).toMatchObject({ phase: "build", pr: "none" });
  });

  test("a report whose transition breaks an invariant is rolled back, halts the factory, and is answered invalid, then and again", async () => {
    const w = await world();
    const a = await w.create();
    const b = await w.create();
    await w.approve(a);
    await w.lease(a, 2);
    await w.push(a); // a's PR is open, numbered 50 + a
    await w.approve(b);
    const g = await lease(1);
    // GitHub answers for a's PR number with a PR on b's branch at b's push: two tickets would hold one open PR.
    w.github.prs.set(50 + a, { ...w.github.pr(50 + a), head_ref: w.ticket(b).branch!, head_sha: sha("hb") });
    expect(await report(g.job, g.token, pushed(sha("hb"), 50 + a))).toEqual({ accepted: false, reason: "invalid" });
    expect(w.events("JobReported").at(-1)).toMatchObject({ rejected: "invariant" });
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "invariant" });
    expect(w.state.jobs[g.job]).toMatchObject({ state: "leased", token: g.token });
    expect(await report(g.job, g.token, pushed(sha("hb"), 50 + a))).toEqual({ accepted: false, reason: "invalid" });
  });
});

describe("old image config-mismatch", () => {
  test("raises one advisory fault, leases work, and resolves when the next request omits old_image", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    const request = { config_hash: serverHash, protocol: RUNNER_PROTOCOL };
    const taken = await post("/runner/lease", { ...request, limited: false, old_image: true });
    expect(taken.status).toBe(200);
    expect(parseLeaseGrant(taken.body, ENV.config).inputs.ticket.id).toBe(t);
    const fault = Object.values(w.state.faults).find((f) => f.subject === "image:R1")!;
    expect(fault).toMatchObject({ class: "config-mismatch", subject: "image:R1", detail: { runner: 1, reason: "old-image" }, resolved_seq: null });
    expect(faultAction(fault)).toMatch(/still takes work.*runner\/lima\/build-image on its Mac as the runner user/);

    await w.send("FaultAcked", { fault: fault.id }, "github");
    await w.alarm();
    expect((await post("/runner/lease", { ...request, limited: true, old_image: true })).status).toBe(204);
    expect(Object.values(w.state.faults).filter((f) => f.class === "config-mismatch")).toEqual([
      expect.objectContaining({ id: fault.id, acked_seq: expect.any(Number), resolved_seq: null }),
    ]);

    expect((await post("/runner/lease", { ...request, limited: true })).status).toBe(204);
    expect(w.state.faults[fault.id]!.resolved_seq).not.toBeNull();
  });

  test("disabling a runner resolves its image fault", async () => {
    const w = await world();
    const request = { config_hash: serverHash, protocol: RUNNER_PROTOCOL, limited: true, old_image: true };
    expect((await post("/runner/lease", request)).status).toBe(204);
    const fault = Object.values(w.state.faults).find((f) => f.subject === "image:R1")!;
    expect(fault).toMatchObject({ resolved_seq: null });
    await w.send("RunnerDisabled", { runner: 1 });
    await w.alarm();
    expect(w.state.faults[fault.id]!.resolved_seq).not.toBeNull();
    expect((await post("/runner/lease", request)).status).toBe(204);
    expect(Object.values(w.state.faults).filter((f) => f.subject === "image:R1")).toHaveLength(1);
  });

  test("a non-boolean old_image is a 400", async () => {
    const w = await world();
    expect((await post("/runner/lease", { config_hash: serverHash, protocol: RUNNER_PROTOCOL, limited: true, old_image: "true" })).status).toBe(400);
    expect(w.state.faults).toEqual({});
  });
});

describe("config_hash mismatch (#68)", () => {
  test("a runner with a different config_hash gets 409, spends no env retry, and raises one fault naming both hashes", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    const serverHash = w.state.factory.config_hash;
    const wrongHash = "d".repeat(64);

    const r1 = await post("/runner/lease", { limited: false, config_hash: wrongHash, protocol: RUNNER_PROTOCOL });
    expect(r1.status).toBe(409);
    expect(r1.body).toEqual({ error: "config_hash mismatch", runner_config_hash: wrongHash, server_config_hash: serverHash });

    // Second request does not duplicate the open fault or append any new event.
    const eventsBefore = w.events().length;
    expect((await post("/runner/lease", { limited: false, config_hash: wrongHash, protocol: RUNNER_PROTOCOL })).status).toBe(409);
    expect(w.events().length).toBe(eventsBefore);

    // Queued job was never leased and spent zero environment retries; no GitHub token minted.
    expect(w.ticket(t)).toMatchObject({ phase: "build", env_used: 0 });
    expect(Object.values(w.state.jobs)).toMatchObject([{ state: "queued", token: null }]);
    expect(w.github.count("mintToken")).toBe(0);

    const open = Object.values(w.state.faults).filter((f) => f.class === "config-mismatch" && f.resolved_seq === null);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      class: "config-mismatch",
      subject: "R1",
      detail: { runner: 1, runner_config_hash: wrongHash, server_config_hash: serverHash },
    });

    // Acknowledging silences alerts without resolving or reopening the fault on subsequent polls.
    await w.send("FaultAcked", { fault: open[0]!.id }, "github");
    await w.alarm();
    expect(w.state.faults[open[0]!.id]!.resolved_seq).toBe(null);
    const eventsAfterAck = w.events().length;
    expect((await post("/runner/lease", { limited: false, config_hash: wrongHash, protocol: RUNNER_PROTOCOL })).status).toBe(409);
    expect(w.events().length).toBe(eventsAfterAck);
    expect(Object.values(w.state.faults).filter((f) => f.class === "config-mismatch")).toHaveLength(1);

    // Once the runner reconnects with the matching config_hash, the fault resolves and the job leases normally.
    const r3 = await post("/runner/lease", { limited: false, config_hash: serverHash, protocol: RUNNER_PROTOCOL });
    expect(r3.status).toBe(200);
    expect(w.state.faults[open[0]!.id]!.resolved_seq).not.toBe(null);
    expect(w.ticket(t).env_used).toBe(0);
  });

  test("an empty config_hash is rejected with 400", async () => {
    await world();
    expect((await post("/runner/lease", { limited: false, config_hash: "" })).status).toBe(400);
  });

  test("a redeployed server with a new config_hash rejects old runners, refuses old queued jobs, stamps new jobs, rebuilds cleanly, and resolves J<id> when stopped", async () => {
    const w = await world();
    const oldHash = w.state.factory.config_hash;
    const newHash = "e".repeat(64);
    const tOld = await w.create();
    await w.approve(tOld);
    const oldJob = Object.values(w.state.jobs)[0]!;
    expect(oldJob.inputs.config_hash).toBe(oldHash);

    // Redeploy: new Factory instance on the same SQLite DB with a new Wiring.config_hash.
    const f2 = new Factory(
      w.db,
      { schema: SCHEMA, env: ENV, github: w.github, alerts: w.alerts, clock: w.clock, config_hash: newHash },
      (at) => {
        w.alarms.push(at);
        return Promise.resolve();
      },
    );
    await f2.start();
    api = new RunnerApi(f2);
    expect(w.state.factory.config_hash).toBe(newHash);

    // Outdated runner sending the old hash is refused with 409 naming the live server hash.
    const stale = await post("/runner/lease", { limited: false, config_hash: oldHash, protocol: RUNNER_PROTOCOL });
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ error: "config_hash mismatch", runner_config_hash: oldHash, server_config_hash: newHash });

    // Updated runner sending the new hash clears R1, skips oldJob (raising J<id>), and does not spend an env retry.
    const reply = post("/runner/lease", { limited: false, config_hash: newHash, protocol: RUNNER_PROTOCOL });
    await vi.waitFor(() =>
      expect(Object.values(w.state.faults).filter((f) => f.class === "config-mismatch" && f.subject === `J${oldJob.id}`)).toHaveLength(1),
    );
    w.clock.advance(LEASE_WAIT_MS);
    await f2.alarm();
    expect((await reply).status).toBe(204);
    expect(w.ticket(tOld)).toMatchObject({ phase: "build", env_used: 0 });
    expect(w.state.jobs[oldJob.id]).toMatchObject({ state: "queued", token: null });
    expect(w.github.count("mintToken")).toBe(0);
    expect(Object.values(w.state.faults).find((f) => f.subject === `J${oldJob.id}`)).toMatchObject({
      class: "config-mismatch",
      detail: { job: oldJob.id, runner: 1, runner_config_hash: newHash, job_config_hash: oldHash },
    });

    // A newly approved ticket after the deploy gets the new hash and leases normally to the updated runner.
    const tNew = await w.create();
    await w.approve(tNew);
    const rNew = await post("/runner/lease", { limited: false, config_hash: newHash, protocol: RUNNER_PROTOCOL });
    expect(rNew.status).toBe(200);
    const grant = parseLeaseGrant(rNew.body, ENV.config);
    expect(grant.inputs.config_hash).toBe(newHash);
    expect(w.state.jobs[oldJob.id]).toMatchObject({ state: "queued", token: null });

    // Stopping the old ticket moves oldJob out of queued, and the next alarm resolves the J<id> fault.
    await f2.submit({ ts: w.clock.now(), actor: "github", ticket_id: tOld, dedup: null, kind: "Stopped", payload: { ticket: tOld } });
    await f2.alarm();
    const jobFault = Object.values(w.state.faults).find((f) => f.subject === `J${oldJob.id}`)!;
    expect(jobFault.resolved_seq).not.toBe(null);

    // Event-log rebuild reproduces the exact database across the config deploy.
    const fresh = memory();
    const fInit = new Factory(fresh, { schema: SCHEMA, env: ENV, github: w.github, alerts: w.alerts, clock: w.clock, config_hash: oldHash }, () => Promise.resolve());
    await fInit.start();
    rebuild(w.db, fresh, ENV);
    expect(dump(fresh)).toBe(dump(w.db));
  });

  test("a disabled runner cannot raise a config-mismatch fault, and disabling a runner resolves its open R<id> fault", async () => {
    const w = await world();
    const wrongHash = "d".repeat(64);

    // Disabled runner gets 204 and raises no fault even with a mismatched config_hash.
    await w.send("RunnerDisabled", { runner: 2 });
    const alarms = w.alarms.length;
    const disabledReply = post("/runner/lease", { limited: false, config_hash: wrongHash, protocol: RUNNER_PROTOCOL }, as(2));
    await vi.waitFor(() => expect(w.alarms.length).toBeGreaterThan(alarms));
    w.clock.advance(LEASE_WAIT_MS);
    await w.alarm();
    expect((await disabledReply).status).toBe(204);
    expect(Object.values(w.state.faults).filter((f) => f.class === "config-mismatch")).toEqual([]);

    // Enabled runner raises R1; disabling R1 resolves R1 on the next alarm.
    expect((await post("/runner/lease", { limited: false, config_hash: wrongHash, protocol: RUNNER_PROTOCOL }, as(1))).status).toBe(409);
    const fault = Object.values(w.state.faults).find((f) => f.class === "config-mismatch" && f.subject === "R1")!;
    expect(fault.resolved_seq).toBe(null);

    await w.send("RunnerDisabled", { runner: 1 });
    await w.alarm();
    expect(w.state.faults[fault.id]!.resolved_seq).not.toBe(null);
  });

  test("a runner with missing or mismatched protocol is refused a lease before a session starts, raises a fault with an owner-visible reason, and records its version (#203)", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    const oldCommit = "1".repeat(40);
    const newCommit = "2".repeat(40);

    // Pre-#203 runner omits protocol: refused with 409, no lease granted, no GitHub token minted, fault raised.
    const rMissing = await post("/runner/lease", { limited: false, config_hash: serverHash });
    expect(rMissing.status).toBe(409);
    expect(rMissing.body).toMatchObject({
      error: "runner protocol mismatch",
      reason: "protocol-mismatch",
      runner: 1,
      runner_protocol: null,
      server_protocol: RUNNER_PROTOCOL,
    });
    expect(Object.values(w.state.jobs)).toMatchObject([{ state: "queued", token: null }]);
    expect(w.github.count("mintToken")).toBe(0);
    expect(w.ticket(t).env_used).toBe(0);

    // Older protocol with a version also refused and updates runners.version without duplicating the fault.
    const rOld = await post("/runner/lease", { limited: false, config_hash: serverHash, version: oldCommit, protocol: RUNNER_PROTOCOL - 1 });
    expect(rOld.status).toBe(409);
    expect(w.state.runners[1]!.version).toBe(oldCommit);

    const open = Object.values(w.state.faults).filter((f) => f.class === "config-mismatch" && f.resolved_seq === null);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      class: "config-mismatch",
      subject: "R1",
      detail: expect.objectContaining({ reason: "protocol-mismatch", server_protocol: RUNNER_PROTOCOL }),
    });
    const action = faultAction(open[0]!);
    expect(action).toContain("R1");
    expect(action).toContain(`protocol ${RUNNER_PROTOCOL}`);
    expect(action).toContain("scripts/runner-service/install.sh");

    // Updated runner with matching protocol and commit resolves the fault, updates version, and gets the lease.
    const rOk = await post("/runner/lease", { limited: false, config_hash: serverHash, version: newCommit, protocol: RUNNER_PROTOCOL });
    expect(rOk.status).toBe(200);
    expect(w.state.runners[1]!.version).toBe(newCommit);
    expect(w.state.faults[open[0]!.id]!.resolved_seq).not.toBe(null);
  });
});

// #116: the runner found the model token in what a job produced. The token never reaches
// the server; what it sends is the runner's fixed note and `leak`. The fault names the job,
// the ticket and the runner, and stays open until the owner acknowledges it.
describe("a report with leak", () => {
  const FAKE = "sk-ant-oat01-fake-token-for-tests-only";
  const leaked = (): BuildResult => ({ pushed: null, pr_number: null, failed_step: "model", note: LEAK_NOTE, usage: null, leak: true });
  const leaks = (w: World) => Object.values(w.state.faults).filter((f) => f.class === "token-leak");

  async function leased(w: World, runner = 1) {
    const t = await w.create();
    await w.approve(t);
    const token = await w.lease(t, runner);
    return { t, job: w.ticket(t).job_id!, token };
  }

  test("raises one token-leak fault on the job, parks the ticket, pauses the runner, and alerts it", async () => {
    const w = await world();
    const { t, job, token } = await leased(w);
    expect(await report(job, token, leaked())).toEqual({ accepted: true });
    expect(w.state.jobs[job]).toMatchObject({ state: "succeeded", outcome: "token-leak" });
    expect(w.ticket(t)).toMatchObject({ phase: "parked", park_reason: "token-leak", job_id: null });
    expect(leaks(w)).toEqual([expect.objectContaining({ subject: `J${job}`, detail: { job, ticket: t, runner: 1 }, acked_seq: null, resolved_seq: null })]);
    await w.alarm();
    expect(w.alerts.sent.map((s) => s.fault.class)).toContain("token-leak");
    const f = leaks(w)[0]!;
    const body = formatFaultBody(f, "@owner");
    expect(body).toContain(`- ticket: \`${t}\``);
    expect(body).toContain("- runner: `1`");
    expect(body).toContain(`Runner R1 found the model token in what job J${job} produced for ticket T${t}.`);
    expect(body).toContain(`scripts/factory ack ${f.id}`);
    expect(body).toContain("only runner");
    expect(faultAction(f)).not.toBeNull();
  });

  test("refuses unsealed leak: true results (build and review) and leaves the lease live (#204)", async () => {
    const w = await world();
    const { job, token } = await leased(w);
    const { leak: _, ...missing } = leaked();
    for (const bad of [
      { ...leaked(), failed_step: "push" },
      { ...leaked(), failed_step: null },
      { ...leaked(), note: "session free text that might hold the token" },
      { ...leaked(), pushed: sha("p1") },
      { ...leaked(), pr_number: 1 },
      { ...leaked(), leak: "yes" },
      { ...leaked(), leak: null },
      { ...leaked(), base: sha("m1") },
      missing,
    ]) {
      expect((await post("/runner/report", { job, token, result: bad })).status).toBe(400);
      // Refused-shape report leaves the lease live (not settled) until a valid report or expiry (#203/#204).
      expect(w.state.jobs[job]).toMatchObject({ state: "leased", token, outcome: null, result: null });
    }
    expect(await report(job, token, { ...leaked(), leak: false })).toEqual({ accepted: true });
    expect(leaks(w)).toEqual([]);

    // Review unsealed leak: true variants (non-null verdict, non-empty findings, free-text note, invalid/mismatched sha) are also refused before storage.
    const t2 = await w.create();
    await toReview(w, t2, 2);
    const rJob = w.ticket(t2).job_id!;
    const rTok = await w.lease(t2);
    const revSealed = { sha: sha(`h${t2}`), verdict: null, findings: [], failed_step: "model" as const, note: LEAK_NOTE, usage: null, leak: true as const };
    const reportsBefore = w.events("JobReported").length;
    for (const bad of [
      { ...revSealed, verdict: "changes" },
      { ...revSealed, findings: [{ path: "a.ts", line: 1, text: "leaked" }] },
      { ...revSealed, note: "free text" },
      { ...revSealed, failed_step: null },
      { ...revSealed, sha: "not-a-sha-secret-token" },
      { ...revSealed, sha: sha("wrong-head") },
    ]) {
      expect((await post("/runner/report", { job: rJob, token: rTok, result: bad })).status).toBe(400);
      expect(w.events("JobReported")).toHaveLength(reportsBefore);
      expect(w.state.jobs[rJob]).toMatchObject({ state: "leased", token: rTok, outcome: null, result: null });
    }
    expect(JSON.stringify(w.events())).not.toContain("not-a-sha-secret-token");
    expect(JSON.stringify(w.events())).not.toContain(sha("wrong-head"));
    // Sealed leak with null note is accepted too.
    expect(await report(rJob, rTok, { ...revSealed, note: null })).toEqual({ accepted: true });
    expect(w.ticket(t2)).toMatchObject({ phase: "parked", park_reason: "token-leak" });

    // A build leak with a null base holds nothing more, and is accepted.
    const b = await leased(w, 2);
    expect(await report(b.job, b.token, { ...leaked(), base: null }, 2)).toEqual({ accepted: true });
    expect(w.state.jobs[b.job]).toMatchObject({ state: "succeeded", outcome: "token-leak" });
  });

  test("rework build leak with the ticket's pr_number is accepted, parks the ticket, and pauses the runner (#204)", async () => {
    const w = await world();
    const t = await w.create();
    await toReview(w, t);
    const pr = w.ticket(t).pr_number!;
    const h1 = w.ticket(t).head_sha!;
    // Review requests changes -> rework build queued with inputs.pr_number === pr.
    const rev = await lease(2);
    w.github.diffs.set(`${rev.main_sha}..${h1}`, [{ path: "src/a.ts", lines: [1] }]);
    expect(await report(rev.job, rev.token, reviewed(h1, "changes", [{ path: "src/a.ts", line: 1, text: "fix" }]), 2)).toEqual({ accepted: true });
    const rework = await lease(1);
    expect(rework.inputs.pr_number).toBe(pr);

    // Wrong pr_number (null or another PR) is refused before storage and leaves the lease live.
    const reportsBefore = w.events("JobReported").length;
    for (const badPr of [null, pr + 1]) {
      expect((await post("/runner/report", { job: rework.job, token: rework.token, result: { ...leaked(), pr_number: badPr } }, as(1))).status).toBe(400);
      expect(w.events("JobReported")).toHaveLength(reportsBefore);
      expect(w.state.jobs[rework.job]).toMatchObject({ state: "leased", token: rework.token, outcome: null, result: null });
    }

    // Exact rework-build leak shape sent by the real runner (pr_number === inputs.pr_number) is accepted.
    const reworkLeak = { ...leaked(), pr_number: pr };
    expect(await report(rework.job, rework.token, reworkLeak, 1)).toEqual({ accepted: true });
    expect(w.state.jobs[rework.job]).toMatchObject({ state: "succeeded", outcome: "token-leak" });
    expect(w.ticket(t)).toMatchObject({ phase: "parked", park_reason: "token-leak", job_id: null });
    expect(leaks(w)).toEqual([expect.objectContaining({ subject: `J${rework.job}`, detail: { job: rework.job, ticket: t, runner: 1 } })]);
    const t2 = await w.create();
    await w.approve(t2);
    expect((await leaseTimesOut(w, 1)).status).toBe(204);
  });

  test("stale review leak report after lease expiry returns stale-token without storing unverified sha (#204)", async () => {
    const w = await world();
    const t = await w.create();
    await toReview(w, t, 2);
    const job = w.ticket(t).job_id!;
    const token = await w.lease(t);
    // Expire the lease so head_at_lease is cleared.
    w.clock.advance(120_000);
    await w.alarm();
    expect(w.state.jobs[job]).toMatchObject({ state: "queued", token: null, head_at_lease: null, result: null });

    const unverifiedSha = sha("unverified-stale-head");
    const staleLeak = { sha: unverifiedSha, verdict: null, findings: [], failed_step: "model" as const, note: LEAK_NOTE, usage: null, leak: true as const };
    // First delivery and deduped retry both return stale-token.
    expect(await report(job, token, staleLeak)).toEqual({ accepted: false, reason: "stale-token" });
    expect(await report(job, token, staleLeak)).toEqual({ accepted: false, reason: "stale-token" });
    const stored = w.events("JobReported").at(-1)!;
    expect(stored).toMatchObject({ rejected: "stale-token" });
    expect((stored.payload as { result: { sha: string } }).result.sha).toBe("0".repeat(40));
    expect(JSON.stringify(w.events())).not.toContain(unverifiedSha);
    expect(w.state.jobs[job]).toMatchObject({ state: "queued", result: null });
  });

  test("stale build leak report after lease expiry returns stale-token without storing caller pr_number (#229)", async () => {
    // First build: job.inputs.pr_number is null, so caller's pr_number must be stripped to null.
    {
      const w = await world();
      const t = await w.create();
      await w.approve(t);
      const job = w.ticket(t).job_id!;
      const token = await w.lease(t);
      w.clock.advance(120_000);
      await w.alarm();
      expect(w.state.jobs[job]).toMatchObject({ state: "queued", token: null, result: null });

      const staleLeak: BuildResult = { pushed: null, pr_number: 999, failed_step: "model", note: LEAK_NOTE, usage: null, leak: true };
      expect(await report(job, token, staleLeak)).toEqual({ accepted: false, reason: "stale-token" });
      expect(await report(job, token, staleLeak)).toEqual({ accepted: false, reason: "stale-token" });
      const stored = w.events("JobReported").at(-1)!;
      expect(stored).toMatchObject({ rejected: "stale-token" });
      expect((stored.payload as { result: BuildResult }).result.pr_number).toBeNull();
      expect(w.state.jobs[job]).toMatchObject({ state: "queued", result: null });
    }
    // Rework build: job.inputs.pr_number is the ticket's PR (50 + t), never caller's 999.
    {
      const w = await world();
      const t = await w.create();
      await toReview(w, t);
      await w.lease(t, 2);
      await w.review(t, "changes");
      const reworkJob = w.ticket(t).job_id!;
      const reworkToken = await w.lease(t);
      w.clock.advance(120_000);
      await w.alarm();
      expect(w.state.jobs[reworkJob]).toMatchObject({ state: "queued", token: null, result: null });

      const staleLeak: BuildResult = { pushed: null, pr_number: 999, failed_step: "model", note: LEAK_NOTE, usage: null, leak: true };
      expect(await report(reworkJob, reworkToken, staleLeak)).toEqual({ accepted: false, reason: "stale-token" });
      const stored = w.events("JobReported").at(-1)!;
      expect(stored).toMatchObject({ rejected: "stale-token" });
      expect((stored.payload as { result: BuildResult }).result.pr_number).toBe(50 + t);
      expect(w.state.jobs[reworkJob]).toMatchObject({ state: "queued", result: null });
    }
  });

  test("a review's leak parks the ticket and raises token-leak too", async () => {
    const w = await world();
    const t = await w.create();
    await toReview(w, t, 2);
    const job = w.ticket(t).job_id!;
    const token = await w.lease(t);
    expect(await report(job, token, { sha: sha(`h${t}`), verdict: null, findings: [], failed_step: "model", note: LEAK_NOTE, usage: null, leak: true })).toEqual({ accepted: true });
    expect(w.state.jobs[job]).toMatchObject({ state: "succeeded", outcome: "token-leak" });
    expect(w.ticket(t)).toMatchObject({ phase: "parked", park_reason: "token-leak", job_id: null });
    expect(leaks(w)).toEqual([expect.objectContaining({ subject: `J${job}`, detail: { job, ticket: t, runner: 1 } })]);
  });

  test("pauses only the reporting runner until the fault is acknowledged, and raises a second fault on another job (#204)", async () => {
    const w = await world();
    const { job: j1, token: tok1 } = await leased(w, 1);
    expect(await report(j1, tok1, leaked(), 1)).toEqual({ accepted: true });
    expect(leaks(w)).toHaveLength(1);
    const f1 = leaks(w)[0]!;

    // Another ticket is queued: runner 1 (paused) gets no lease, while runner 2 can lease it.
    const t2 = await w.create();
    await w.approve(t2);
    const j2 = w.ticket(t2).job_id!;
    const r1Paused = await leaseTimesOut(w, 1);
    expect(r1Paused.status).toBe(204);
    expect(w.state.jobs[j2]!.state).toBe("queued");

    // Runner 2 takes J2 and also leaks: a second token-leak fault is raised on J2 (kills once-ever mutant).
    const tok2 = await w.lease(t2, 2);
    expect(await report(j2, tok2, leaked(), 2)).toEqual({ accepted: true });
    expect(leaks(w)).toHaveLength(2);
    expect(leaks(w).map((f) => f.subject).sort()).toEqual([`J${j1}`, `J${j2}`].sort());
    await w.alarm();
    expect(w.alerts.sent.filter((s) => s.fault.class === "token-leak")).toHaveLength(2);

    // Owner acknowledges runner 1's fault: runner 1 can lease a third ticket's job again, while runner 2 remains paused.
    await w.send("FaultAcked", { fault: f1.id }, "owner:leo");
    const t3 = await w.create();
    await w.approve(t3);
    const r2Paused = await leaseTimesOut(w, 2);
    expect(r2Paused.status).toBe(204);
    const r1Resumed = await post("/runner/lease", { limited: false, config_hash: serverHash, protocol: RUNNER_PROTOCOL }, as(1));
    expect(r1Resumed.status).toBe(200);
    const grant = r1Resumed.body as { job: number; token: number };
    expect(grant.job).toBe(w.ticket(t3).job_id);
    expect(w.state.jobs[grant.job]).toMatchObject({ state: "leased", runner_id: 1, token: grant.token });
  });

  test("is raised only from the runner holding the lease: not without a credential, not from another runner, not on a stale token", async () => {
    const w = await world();
    const { job, token } = await leased(w);
    expect((await post("/runner/report", { job, token, result: leaked() }, {})).status).toBe(401);
    expect(await report(job, token, leaked(), 2)).toEqual({ accepted: false, reason: "stale-token" });
    expect(await report(job, token + 1, leaked())).toEqual({ accepted: false, reason: "stale-token" });
    expect(leaks(w)).toEqual([]);
    expect(w.state.jobs[job]!.state).toBe("leased");
  });

  test("is raised once per job, however often the report is sent, with the report itself: a restart right after it loses nothing", async () => {
    const w = await world();
    const { t, job, token } = await leased(w);
    for (let i = 0; i < 3; i++) expect(await report(job, token, leaked())).toEqual({ accepted: true });
    expect(leaks(w)).toHaveLength(1);
    // One transaction: the fault is raised by the report's own event, with its Notify.
    const [reported] = w.events("JobReported").filter((e) => e.rejected === null);
    expect(leaks(w)[0]!.raised_seq).toBe(reported!.seq);
    expect(w.effect("Notify").map((e) => e.payload)).toEqual([{ fault: leaks(w)[0]!.id }]);
    // The server restarts before anything else runs: the report released the lease, so the
    // runner's next heartbeat ends its retries; the alert goes out all the same.
    const again = new Factory(w.db, { schema: SCHEMA, env: ENV, github: w.github, alerts: w.alerts, clock: w.clock, config_hash: w.state.factory.config_hash }, () => Promise.resolve());
    await again.start();
    api = new RunnerApi(again);
    expect(await heartbeat(job, token)).toEqual({ live: false });
    await again.alarm();
    await again.settled();
    expect(w.alerts.sent.map((s) => [s.fault.class, s.fault.subject, s.fault.detail])).toContainEqual(["token-leak", `J${job}`, { job, ticket: t, runner: 1 }]);
    expect(leaks(w)).toHaveLength(1);
  });

  test("stays open through later jobs until the owner acknowledges it, and rebuild replays it", async () => {
    const w = await world();
    const { t, job, token } = await leased(w);
    expect(await report(job, token, leaked())).toEqual({ accepted: true });
    const [fault] = leaks(w);
    // The ticket parks on token-leak (#204); re-approved, runner 2 (unpaused) builds, pushes, and passes CI.
    expect(w.ticket(t)).toMatchObject({ phase: "parked", park_reason: "token-leak" });
    await w.approve(t);
    const next = await w.lease(t, 2);
    w.github.prs.set(50 + t, { ...w.sync(t), pr_number: 50 + t, head_sha: sha(`h${t}`), diff_fp: sha(`fp${t}`), behind_by: 0 });
    expect(await report(w.ticket(t).job_id!, next, pushed(sha(`h${t}`), 50 + t), 2)).toEqual({ accepted: true });
    await w.ciPass(t);
    w.clock.advance(3_600_000);
    await w.alarm();
    expect(w.state.faults[fault!.id]).toMatchObject({ acked_seq: null, resolved_seq: null });
    await w.send("FaultAcked", { fault: fault!.id });
    await w.alarm();
    expect(w.state.faults[fault!.id]!.resolved_seq).not.toBe(null);
    // Acknowledged, it is not raised again for the same job.
    expect(await report(job, token, leaked())).toEqual({ accepted: true });
    expect(leaks(w)).toHaveLength(1);

    const fresh = memory();
    await new Factory(fresh, { schema: SCHEMA, env: ENV, github: w.github, alerts: w.alerts, clock: w.clock, config_hash: w.state.factory.config_hash }, () => Promise.resolve()).start();
    rebuild(w.db, fresh, ENV);
    expect(dump(fresh)).toBe(dump(w.db));
  });

  // The forms runner/account.ts searches for: raw, percent-encoded (once and twice), base64
  // (standard, URL-safe, wrapped, at an offset) and JSON-escaped.
  const FORMS: [string, string][] = [
    ["raw", FAKE],
    ["percent-encoded", [...FAKE].map((c) => `%${c.charCodeAt(0).toString(16)}`).join("")],
    ["double percent-encoded", [...FAKE].map((c) => `%25${c.charCodeAt(0).toString(16)}`).join("")],
    ["base64", Buffer.from(FAKE).toString("base64")],
    ["base64url, after one byte", Buffer.from(`x${FAKE}`).toString("base64url")],
    ["base64, wrapped", Buffer.from(`xy${FAKE}`).toString("base64").replace(/(.{8})/g, "$1\n")],
    ["JSON \\u-escaped", [...FAKE].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")],
  ];

  test.each(FORMS)("the token %s, in a session's note and findings, is in no fault, event, effect, alert or log line", async (_, form) => {
    expect(holdsToken(form, FAKE)).toBe(true);
    const lines: string[] = [];
    for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    try {
      const w = await world();
      const t = await w.create();
      await toReview(w, t, 2);
      const job = w.ticket(t).job_id!;
      const token = await w.lease(t);
      // What the session produced, and what the runner sends in its place (runner/job.ts `sealed`).
      const session: ReviewResult = { ...reviewed(sha(`h${t}`), "changes", [{ path: "src/a.ts", line: 1, text: form }]), note: `done: ${form}` };
      const sent: ReviewResult = { ...session, verdict: null, findings: [], ...LEAKED };
      expect(await report(job, token, sent)).toEqual({ accepted: true });
      await w.alarm();
      const fault = leaks(w)[0]!;
      // Each as stored, and each string in it as itself: a JSON-escaped form is escaped again in the JSON.
      const strings = (v: unknown): string[] =>
        typeof v === "string" ? [v] : typeof v === "object" && v !== null ? Object.values(v).flatMap(strings) : [];
      const text = (v: unknown) => [JSON.stringify(v), ...strings(v)].join("\n");
      const seen: [string, string][] = [
        ["fault", text(fault)], ["events", text(w.events())], ["effects", text(w.effects())],
        ["alert body", formatFaultBody(fault, "@owner")], ["alerts sent", text(w.alerts.sent)], ["log", lines.join("\n")],
      ];
      expect(seen.filter(([, text]) => holdsToken(text, FAKE)).map(([where]) => where)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("lagging GitHub PR read after rework build push (#190)", () => {
  test("runner report + observer wait for GitHub to catch up without OtherPush or a wasted review lease", async () => {
    const w = await world();
    const t = await w.create();
    await toReview(w, t, 2);
    const pr = w.ticket(t).pr_number!;
    const h1 = w.ticket(t).head_sha!;
    const h2 = sha("rework2");

    // Review requests changes -> rework build leased at h1.
    const rev = await lease();
    w.github.diffs.set(`${rev.main_sha}..${h1}`, [{ path: "src/a.ts", lines: [1] }]);
    expect(await report(rev.job, rev.token, reviewed(h1, "changes", [{ path: "src/a.ts", line: 1, text: "fix it" }]))).toEqual({
      accepted: true,
    });
    const build2 = await lease();
    expect(w.state.jobs[build2.job]!.head_at_lease).toBe(h1);

    // Runner pushes h2, but GitHub still returns h1 (with h1's passing CI) for the report read and first sweep.
    expect(await report(build2.job, build2.token, pushed(h2, pr))).toEqual({ accepted: true });
    expect(w.ticket(t)).toMatchObject({ phase: "ci", head_sha: h2, diff_fp: null, ci: "pending", observed_at: null });
    expect(w.ticket(t).job_id).toBeNull();

    // First alarm reads the still-lagging PR (h1): ignored, no event logged, no review job created.
    const seqBefore = w.events().length;
    await w.alarm();
    expect(w.events().length).toBe(seqBefore);
    expect(w.ticket(t)).toMatchObject({ phase: "ci", head_sha: h2, diff_fp: null, ci: "pending", observed_at: null });

    // GitHub catches up to h2 (CI pending): Observer logs ONE PrObserved filling observed_at and diff_fp.
    w.github.prs.set(pr, { ...w.github.prs.get(pr)!, head_sha: h2, diff_fp: fp("rework2"), ci: { sha: h2, state: "pending", runs: [] } });
    w.clock.advance(60_000);
    await w.alarm();
    expect(w.ticket(t)).toMatchObject({ phase: "ci", head_sha: h2, diff_fp: fp("rework2"), ci: "pending" });
    expect(w.ticket(t).observed_at).not.toBeNull();
    expect(w.events().flatMap((e) => e.actions)).not.toContain("OtherPush");

    // CI passes on h2 -> exactly one review job for h2.
    w.github.prs.set(pr, { ...w.github.prs.get(pr)!, ci: { sha: h2, state: "pass", runs: [2] } });
    w.clock.advance(60_000);
    await w.alarm();
    expect(w.ticket(t)).toMatchObject({ phase: "review", head_sha: h2 });
    const reviews = Object.values(w.state.jobs).filter((j) => j.kind === "review");
    expect(reviews).toHaveLength(2); // 1 for h1 + 1 for h2 (no wasted review lease)
  });
});
