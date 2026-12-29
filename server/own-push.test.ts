// T300: the runner that was reviewing when a branch moved is given no review of the new head. Runner 1's change is
// in review at runner 2, through the runner's door (RunnerApi) of a factory with fake ports (World).
import { describe, expect, test, vi } from "vitest";
import { fp, sha } from "../core/test/fixture.ts";
import { RUNNER_PROTOCOL, type Observation, type ReviewResult, type TicketId } from "../core/types.ts";
import { parseLeaseGrant, parseReportReply } from "../runner/replies.ts";
import { Factory } from "./do.ts";
import { faultAction } from "./faults.ts";
import { prObserved } from "./observer.ts";
import { LEASE_ANSWER_MS, LEASE_WAIT_MS, RunnerApi } from "./runner-api.ts";
import { rebuild } from "./store.ts";
import { SCHEMA, dump, memory } from "./test/harness.ts";
import { ENV, World, credential, credentialHash, gate } from "./test/world.ts";

const MIN = 60_000;

async function post(api: RunnerApi, path: string, body: unknown, runner: number) {
  const res = await api.handle(new Request(`http://factory${path}`, { method: "POST", headers: { authorization: `Bearer ${credential(runner)}` }, body: JSON.stringify(body) }));
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}

class Story {
  readonly w: World;
  readonly api: RunnerApi;
  readonly t: TicketId;
  readonly pr: number;

  private constructor(w: World, t: TicketId) {
    this.w = w;
    this.api = new RunnerApi(w.factory);
    this.t = t;
    this.pr = 50 + t;
  }

  // Runners 1 to `runners`; runner 1 builds only when `buildOnly`. Runner 1's build is pushed, CI passes, and with
  // `reviewer` its review is leased to that runner.
  static async start(runners = 3, reviewer: number | null = 2, buildOnly = false): Promise<Story> {
    const w = new World();
    await w.factory.start();
    for (let i = 1; i <= runners; i++) {
      await w.send("RunnerRegistered", { name: `r${i}`, token_hash: credentialHash(i), ...(i === 1 && buildOnly ? { can: ["build:factory"] } : {}) });
    }
    await w.send("MainObserved", w.github.main, "github");
    const s = new Story(w, await w.create());
    await w.approve(s.t);
    const b = await s.lease(1);
    w.github.prs.set(s.pr, { ...w.sync(s.t), pr_number: s.pr, head_ref: w.ticket(s.t).branch!, head_sha: sha("h1"), diff_fp: fp("h1"), behind_by: 0 });
    expect(await s.report(b.job, b.token, { pushed: sha("h1"), pr_number: s.pr, failed_step: null, note: null, usage: null, leak: false }, 1)).toEqual({ accepted: true });
    await w.ciPass(s.t);
    expect(w.ticket(s.t)).toMatchObject({ phase: "review", head_sha: sha("h1"), built_by: 1 });
    if (reviewer !== null) await s.lease(reviewer);
    return s;
  }

  async lease(runner: number) {
    const r = await post(this.api, "/runner/lease", { limited: false, config_hash: this.w.factory.config_hash, protocol: RUNNER_PROTOCOL }, runner);
    expect(r.status).toBe(200);
    return parseLeaseGrant(r.body, ENV.config);
  }

  // A lease request answered 204 once its wait is over.
  async refused(runner: number): Promise<void> {
    const { w } = this;
    const until = w.clock.now() + LEASE_WAIT_MS;
    const alarms = w.alarms.length;
    const reply = post(this.api, "/runner/lease", { limited: false, config_hash: w.factory.config_hash, protocol: RUNNER_PROTOCOL }, runner);
    await vi.waitFor(() => expect(w.alarms.length).toBeGreaterThan(alarms));
    w.clock.t = until;
    await w.alarm();
    expect((await reply).status).toBe(204);
  }

  async report(job: number, token: number, result: unknown, runner: number) {
    const r = await post(this.api, "/runner/report", { job, token, result }, runner);
    expect(r.status).toBe(200);
    return parseReportReply(r.body);
  }

  // The review's live job and its lease.
  get job() {
    return this.w.state.jobs[this.w.ticket(this.t).job_id!]!;
  }

  // Somebody pushes `head` to the PR: GitHub shows it; the factory has not read it.
  push(head = sha("h2")): Observation {
    const o = { ...this.w.github.pr(this.pr), head_sha: head, diff_fp: fp(head), ci: { sha: head, state: "pending" as const, runs: [] } };
    this.w.github.prs.set(this.pr, o);
    return o;
  }

  // A sweep's reading of the PR.
  async sweep(): Promise<void> {
    this.w.factory.readNow([this.t]);
    await this.w.alarm();
  }

  // The reviewer's result, of the head its lease named.
  result(kind: "failed" | "approve" | "changes"): ReviewResult {
    const j = this.job;
    if (kind === "changes") this.w.github.diffs.set(`${this.w.state.factory.main_sha}..${j.head_at_lease}`, [{ path: "src/a.ts", lines: [1] }]);
    return {
      sha: j.head_at_lease!, verdict: kind === "failed" ? null : kind, findings: kind === "changes" ? [{ path: "src/a.ts", line: 1, text: "x" }] : [],
      failed_step: kind === "failed" ? "model" : null, note: null, usage: null, leak: false,
    };
  }

  async reviewed(kind: "failed" | "approve" | "changes", runner = 2) {
    const j = this.job;
    expect(j).toMatchObject({ kind: "review", state: "leased", runner_id: runner });
    return this.report(j.id, j.token!, this.result(kind), runner);
  }

  readings(head: string) {
    return this.w.events("PrObserved").filter((e) => e.payload.head_sha === head);
  }

  // The tables the log rebuilds to.
  async rebuilt(): Promise<string> {
    const fresh = memory();
    await new Factory(fresh, { schema: SCHEMA, env: ENV, github: this.w.github, alerts: this.w.alerts, clock: this.w.clock, config_hash: this.w.factory.config_hash }, () => Promise.resolve()).start();
    rebuild(this.w.db, fresh, ENV);
    return dump(fresh);
  }
}

// The new head is runner 2's: it is refused the review of it, and runner 3 takes it.
async function givenToThree(s: Story): Promise<void> {
  expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h2"), built_by: 2, rev_yes: [] });
  await s.w.ciPass(s.t);
  expect(s.w.ticket(s.t)).toMatchObject({ phase: "review", rev_yes: [] });
  await s.refused(2);
  const g = await s.lease(3);
  expect(g).toMatchObject({ kind: "review", head_at_lease: sha("h2") });
}

const KINDS = ["failed", "approve", "changes"] as const;

describe("the head moved while runner 2 reviewed (T300)", () => {
  test.each(KINDS)("nobody has read it; runner 2's report (%s) reads it first, naming runner 2", async (kind) => {
    const s = await Story.start();
    s.push();
    expect(await s.reviewed(kind)).toEqual({ accepted: true });
    const [reading, report] = s.w.events().slice(-2);
    expect(reading).toMatchObject({ kind: "PrObserved", actor: "github", ticket_id: s.t, payload: { head_sha: sha("h2"), reviewer: 2 } });
    expect(reading!.actions).toContain("OtherPush");
    expect(report).toMatchObject({ kind: "JobReported", actor: "runner:2" });
    expect(s.w.ticket(s.t).slot).toBe(false);
    await givenToThree(s);
    expect(await s.rebuilt()).toBe(dump(s.w.db));
  });

  test.each(KINDS)("a sweep read it first, then runner 2's report (%s): the same end, and no second reading", async (kind) => {
    const s = await Story.start();
    s.push();
    await s.sweep();
    expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([2]);
    expect(await s.reviewed(kind)).toEqual({ accepted: true });
    expect(s.w.events().at(-1)!.kind).toBe("JobReported");
    expect(s.readings(sha("h2"))).toHaveLength(1);
    await givenToThree(s);
    expect(await s.rebuilt()).toBe(dump(s.w.db));
  });

  test("the head did not move: the report is the only new event, and runner 2 may review again", async () => {
    const s = await Story.start();
    const events = s.w.events().length;
    const reads = s.w.github.count("observePr");
    expect(await s.reviewed("changes")).toEqual({ accepted: true });
    expect(s.w.github.count("observePr")).toBe(reads + 1);
    expect(s.w.events().slice(events).map((e) => e.kind)).toEqual(["JobReported"]);
    expect(s.w.ticket(s.t)).toMatchObject({ phase: "build", head_sha: sha("h1"), built_by: 1 });
    const b = await s.lease(1);
    s.w.github.prs.set(s.pr, { ...s.w.github.pr(s.pr), head_sha: sha("h3"), diff_fp: fp("h3"), ci: { sha: sha("h3"), state: "pending", runs: [] } });
    expect(await s.report(b.job, b.token, { pushed: sha("h3"), pr_number: s.pr, failed_step: null, note: null, usage: null, leak: false }, 1)).toEqual({ accepted: true });
    await s.w.ciPass(s.t);
    expect(await s.lease(2)).toMatchObject({ kind: "review", head_at_lease: sha("h3") });
  });

  test("GitHub cannot be read: the report is taken", async () => {
    const s = await Story.start();
    s.push();
    s.w.github.failures.observePr = 1;
    const events = s.w.events().length;
    expect(await s.reviewed("approve")).toEqual({ accepted: true });
    expect(s.w.events().slice(events).map((e) => [e.kind, e.actions])).toEqual([["JobReported", ["Deliver", "ReviewApprove", "SlotGrant"]]]);
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h1"), rev_yes: ["claude"] });
  });

  test("a reading overtaken by a newer one while it was out is dropped: the head does not go back", async () => {
    const s = await Story.start();
    s.push(); // GitHub's answer to the report's reading, once it comes
    const held = gate();
    s.w.github.gates.observePr = held.promise;
    const reads = s.w.github.count("observePr");
    const answer = s.reviewed("approve");
    await vi.waitFor(() => expect(s.w.github.count("observePr")).toBe(reads + 1));
    // Meanwhile a newer push is read (a webhook's reading, say).
    const h3 = sha("h3");
    await s.w.send("PrObserved", { ...s.w.github.pr(s.pr), head_sha: h3, diff_fp: fp(h3), ci: { sha: h3, state: "pending", runs: [] } }, "github");
    expect(s.w.ticket(s.t).head_sha).toBe(h3);
    held.open();
    expect(await answer).toEqual({ accepted: true });
    expect(s.readings(sha("h2"))).toEqual([]);
    expect(s.w.events().at(-1)!.kind).toBe("JobReported");
    expect(s.w.ticket(s.t).head_sha).toBe(h3);
  });

  test("prObserved: the ticket's own head names nobody, another head the runner reviewing", async () => {
    const s = await Story.start();
    const own = s.w.github.pr(s.pr);
    expect(prObserved(s.w.db, s.w.ticket(s.t), own)).toBe(own);
    const other = s.push();
    expect(prObserved(s.w.db, s.w.ticket(s.t), other)).toEqual({ ...other, reviewer: 2 });
  });

  test("a push with nobody reviewing names nobody, and runner 2 may take the review", async () => {
    const s = await Story.start(3, null);
    expect(s.job).toMatchObject({ kind: "review", state: "queued", runner_id: null });
    s.push();
    await s.sweep();
    expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([undefined]);
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h2"), built_by: null });
    await s.w.ciPass(s.t);
    expect(await s.lease(2)).toMatchObject({ kind: "review", head_at_lease: sha("h2") });
  });

  test("runner 2 is the only reviewer: the review waits, and no-runner names builder 2", async () => {
    const s = await Story.start(2, 2, true);
    s.push();
    expect(await s.reviewed("approve")).toEqual({ accepted: true });
    expect(s.w.ticket(s.t).built_by).toBe(2);
    await s.w.ciPass(s.t);
    const job = s.job.id;
    for (let m = 0; m < 30; m++) {
      s.w.clock.advance(MIN);
      s.w.factory.seen(2);
      await s.w.alarm();
    }
    expect(s.w.state.jobs[job]).toMatchObject({ state: "queued", runner_id: null });
    const raised = s.w.events("FaultRaised").filter((e) => e.payload.class === "no-runner");
    expect(raised.map((e) => e.payload)).toEqual([{ class: "no-runner", subject: "review", detail: { job, needs: "review", builder: 2 } }]);
    const f = Object.values(s.w.state.faults).find((x) => x.class === "no-runner" && x.resolved_seq === null)!;
    expect(faultAction(f)).toBe(
      `Runner R2 built the change that job J${job} reviews, or was reviewing it when somebody pushed, and a runner never reviews what may be its own: ` +
      "it is the only reviewer seen, so the review waits. Start another runner that holds `review`.",
    );
  });

  test("a log of the same story written before this change rebuilds to what it said: nobody's head, reviewed by runner 2", async () => {
    const s = await Story.start();
    const o = s.push();
    // Then a reading named nobody, and a report read no PR.
    await s.w.send("PrObserved", o, "github");
    const j = s.job;
    await s.w.send("JobReported", { job: j.id, token: j.token!, runner: 2, result: s.result("approve"), observation: null, diff: null }, "runner:2");
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h2"), built_by: null });
    await s.w.ciPass(s.t);
    expect(await s.lease(2)).toMatchObject({ kind: "review", head_at_lease: sha("h2") });
    expect(s.w.events("PrObserved").every((e) => !("reviewer" in e.payload))).toBe(true);
    const rebuilt = await s.rebuilt();
    expect(rebuilt).toBe(dump(s.w.db));
    expect(s.job).toMatchObject({ state: "leased", runner_id: 2 });
  });
});

// The lease runs out, and nothing is read.
async function silent(s: Story): Promise<void> {
  s.w.clock.advance(3 * MIN);
  await s.w.factory.submit(() => null);
}

describe("a new head is the last lease's runner's until a good reading after the lease ended (T347)", () => {
  test.each(["failed", "approve"] as const)("runner 2's report (%s) could not read the push: the next reading names runner 2", async (kind) => {
    const s = await Story.start();
    s.push();
    s.w.github.failures.observePr = 1;
    expect(await s.reviewed(kind)).toEqual({ accepted: true });
    expect(s.readings(sha("h2"))).toEqual([]);
    await s.sweep();
    expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([2]);
    await givenToThree(s);
  });

  test("runner 2's lease ran out, then a sweep: the reading names runner 2, and the log rebuilds to the same tables", async () => {
    const s = await Story.start();
    s.push();
    await silent(s);
    expect(s.w.events("LeaseExpired")).toHaveLength(1);
    expect(s.readings(sha("h2"))).toEqual([]);
    await s.sweep();
    expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([2]);
    await givenToThree(s);
    expect(await s.rebuilt()).toBe(dump(s.w.db));
  });

  test("a sweep during the review, before the push, clears nobody: the lease ran out, and the next reading names runner 2", async () => {
    const s = await Story.start();
    const reads = s.w.github.count("observePr");
    await s.sweep();
    expect(s.w.github.count("observePr")).toBe(reads + 1);
    s.push();
    await silent(s);
    await s.sweep();
    expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([2]);
    await givenToThree(s);
  });

  test("a push while runner 1 builds the rework names runner 1", async () => {
    const s = await Story.start();
    expect(await s.reviewed("changes")).toEqual({ accepted: true });
    expect(await s.lease(1)).toMatchObject({ kind: "build" });
    s.push();
    await s.sweep();
    expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([1]);
  });

  test("runner 3 reviews another ticket since: the push is still runner 2's", async () => {
    const s = await Story.start();
    const { w } = s;
    const u = await w.create();
    await w.approve(u);
    const b = await s.lease(1);
    expect(b).toMatchObject({ kind: "build" });
    w.github.prs.set(50 + u, { ...w.sync(s.t), pr_number: 50 + u, head_ref: w.ticket(u).branch!, head_sha: sha("u1"), diff_fp: fp("u1"), behind_by: 0 });
    expect(await s.report(b.job, b.token, { pushed: sha("u1"), pr_number: 50 + u, failed_step: null, note: null, usage: null, leak: false }, 1)).toEqual({ accepted: true });
    await w.ciPass(u);
    expect(await s.lease(3)).toMatchObject({ kind: "review", head_at_lease: sha("u1") });
    s.push();
    await silent(s);
    await s.sweep();
    expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([2]);
  });

  test("a report with a wrong token, or from another runner, reads nothing from GitHub", async () => {
    const s = await Story.start();
    s.push();
    const j = s.job;
    const reads = s.w.github.count("observePr");
    expect(await s.report(j.id, j.token! + 1, s.result("approve"), 2)).toMatchObject({ accepted: false });
    expect(await s.report(j.id, j.token!, s.result("approve"), 3)).toMatchObject({ accepted: false });
    expect(s.w.github.count("observePr")).toBe(reads);
    expect(s.readings(sha("h2"))).toEqual([]);
  });

  test("a sweep after the review, then a push: nobody's", async () => {
    const s = await Story.start();
    expect(await s.reviewed("failed")).toEqual({ accepted: true });
    const reads = s.w.github.count("observePr");
    const events = s.w.events().length;
    await s.sweep();
    expect(s.w.github.count("observePr")).toBe(reads + 1);
    expect(s.w.events()).toHaveLength(events); // a reading that changed nothing
    s.push();
    await s.sweep();
    expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([undefined]);
  });

  test("a reading begun during the review and answered after it, with the old head: the next one names runner 2", async () => {
    const s = await Story.start();
    const { w } = s;
    const held = gate();
    w.github.gates.observePr = held.promise;
    const reads = w.github.count("observePr");
    w.factory.readNow([s.t]);
    const alarm = w.alarm();
    await vi.waitFor(() => expect(w.github.count("observePr")).toBe(reads + 1));
    // GitHub answers with the old head; runner 2 pushes, and its lease runs out while the reading is out.
    const old = w.github.pr(s.pr);
    s.push();
    w.github.prs.set(s.pr, old);
    await silent(s);
    held.open();
    await alarm;
    delete w.github.gates.observePr;
    expect(w.github.count("observePr")).toBe(reads + 1);
    s.push();
    await w.alarm(); // no sweep: it is read again at once
    expect(w.github.count("observePr")).toBe(reads + 2);
    expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([2]);
  });

  test("the lease ran out, and a new Observer reads the push: runner 2's", async () => {
    const s = await Story.start();
    await silent(s);
    await s.sweep(); // the old Observer's reading, which changed nothing, is lost with it
    s.push();
    s.w.restart();
    await s.w.factory.start();
    await s.sweep();
    expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([2]);
  });

  test("runner 1 pushed its rework and died, and its next build changes nothing: it is refused the review", async () => {
    const s = await Story.start();
    expect(await s.reviewed("changes")).toEqual({ accepted: true });
    expect(await s.lease(1)).toMatchObject({ kind: "build" });
    s.push();
    await silent(s);
    const b = await s.lease(1);
    expect(b).toMatchObject({ kind: "build" });
    expect(await s.report(b.job, b.token, { pushed: null, pr_number: s.pr, failed_step: null, note: null, usage: null, leak: false }, 1)).toEqual({ accepted: true });
    await s.sweep();
    expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([1]);
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h2"), built_by: 1 });
    await s.w.ciPass(s.t);
    expect(s.w.ticket(s.t).phase).toBe("review");
    await s.refused(1);
    expect(await s.lease(2)).toMatchObject({ kind: "review", head_at_lease: sha("h2") });
  });
});

describe("a job goes to another runner than the ticket's last lease's only after a reading of its PR (T348)", () => {
  test("runner 2's report (changes) could not read its push: six minutes later runner 1 gets the build of the new head, runner 2's", async () => {
    const s = await Story.start();
    s.push();
    s.w.github.failures.observePr = 1;
    expect(await s.reviewed("changes")).toEqual({ accepted: true });
    expect(s.readings(sha("h2"))).toEqual([]);
    s.w.clock.advance(6 * MIN);
    expect(await s.lease(1)).toMatchObject({ kind: "build", head_at_lease: sha("h2") });
    expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([2]);
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h2"), built_by: 2 });
  });

  test("runner 2 pushed and fell silent: runner 3 gets the review of the new head, runner 2's", async () => {
    const s = await Story.start();
    s.push();
    await silent(s);
    expect(s.readings(sha("h2"))).toEqual([]);
    const g = s.lease(3);
    await vi.waitFor(() => expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([2]));
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h2"), built_by: 2 });
    await s.w.ciPass(s.t);
    expect(await g).toMatchObject({ kind: "review", head_at_lease: sha("h2") });
  });

  test("four runners; runner 2 fell silent and the PR cannot be read: runner 3 gets another ticket's build, runner 4 nothing, after one reading", async () => {
    const s = await Story.start(4);
    const { w } = s;
    const u = await w.create();
    await w.approve(u);
    s.push();
    await silent(s);
    w.github.failures.observePr = 100;
    const reads = w.github.count("observePr");
    expect(await s.lease(3)).toMatchObject({ kind: "build", inputs: { ticket: { id: u } } });
    expect(w.github.count("observePr")).toBe(reads + 1);
    await s.refused(4);
    expect(w.github.count("observePr")).toBe(reads + 1);
    expect(s.job).toMatchObject({ kind: "review", state: "queued" });
    expect(await s.lease(2)).toMatchObject({ kind: "review", head_at_lease: sha("h1") });
  });

  test("runner 2 fell silent and pushed nothing: runner 3 gets the review, and LeaseGranted is the only new event", async () => {
    const s = await Story.start();
    await silent(s);
    const events = s.w.events().length;
    expect(await s.lease(3)).toMatchObject({ kind: "review", head_at_lease: sha("h1") });
    expect(s.w.events().slice(events).map((e) => e.kind)).toEqual(["LeaseGranted"]);
  });

  test("the owner stopped the ticket during runner 2's review, after its push, and approved it again: runner 1 gets the build of the new head, runner 2's", async () => {
    const s = await Story.start();
    s.push();
    await s.w.send("Stopped", { ticket: s.t });
    await s.w.approve(s.t);
    expect(s.readings(sha("h2"))).toEqual([]);
    s.w.clock.advance(6 * MIN);
    expect(await s.lease(1)).toMatchObject({ kind: "build", head_at_lease: sha("h2") });
    expect(s.readings(sha("h2")).map((e) => e.payload.reviewer)).toEqual([2]);
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h2"), built_by: 2 });
  });
});

describe("a build report names a later push, and a late reading grants no lease (T368)", () => {
  const result = (s: Story) => ({ pushed: sha("h2"), pr_number: s.pr, failed_step: null, note: null, usage: null, leak: false });

  async function rework(s: Story) {
    expect(await s.reviewed("changes")).toEqual({ accepted: true });
    const b = await s.lease(1);
    expect(b).toMatchObject({ kind: "build", head_at_lease: sha("h1") });
    return b;
  }

  test("runner 1 reports h2 but reads h3: only runner 2 reviews h3, and the log rebuilds", async () => {
    const s = await Story.start(2);
    const b = await rework(s);
    s.push(sha("h3"));
    expect(await s.report(b.job, b.token, result(s), 1)).toEqual({ accepted: true });
    expect(s.w.events("JobReported").at(-1)).toMatchObject({ actions: expect.arrayContaining(["OtherPush"]), payload: { observation: { head_sha: sha("h3"), reviewer: 1 } } });
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h3"), built_by: 1 });
    await s.w.ciPass(s.t);
    await s.refused(1);
    expect(await s.lease(2)).toMatchObject({ kind: "review", head_at_lease: sha("h3") });
    expect(await s.rebuilt()).toBe(dump(s.w.db));
  });

  test.each(["h1", "h2"])("runner 1 reports h2 and reads %s: the reading names nobody", async (head) => {
    const s = await Story.start(2);
    const b = await rework(s);
    if (head === "h2") s.push();
    expect(await s.report(b.job, b.token, result(s), 1)).toEqual({ accepted: true });
    const report = s.w.events("JobReported").at(-1);
    expect(report).toMatchObject({ payload: { observation: { head_sha: sha(head) } } });
    expect(report!.payload).not.toHaveProperty("observation.reviewer");
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h2"), built_by: 1 });
  });

  test("an older build report that reads h3 without a name still rebuilds to the same tables", async () => {
    const s = await Story.start(2);
    const b = await rework(s);
    const observation = s.push(sha("h3"));
    await s.w.send("JobReported", { job: b.job, token: b.token, runner: 1, result: result(s), observation, diff: null }, "runner:1");
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h3"), built_by: null });
    await s.w.ciPass(s.t);
    expect(await s.lease(1)).toMatchObject({ kind: "review", head_at_lease: sha("h3") });
    expect(await s.rebuilt()).toBe(dump(s.w.db));
  });

  test("a reading that ends after the answer deadline leaves the same job queued for the next lease", async () => {
    const s = await Story.start();
    const { w } = s;
    await silent(s);
    const job = s.job;
    const { work_used, env_used } = w.ticket(s.t);
    const grants = w.events("LeaseGranted").length;
    const reads = w.github.count("observePr");
    const held = gate();
    w.github.gates.observePr = held.promise;
    const reply = post(s.api, "/runner/lease", { limited: false, config_hash: w.factory.config_hash, protocol: RUNNER_PROTOCOL }, 3);
    await vi.waitFor(() => expect(w.github.count("observePr")).toBe(reads + 1));
    w.clock.advance(LEASE_ANSWER_MS + 1);
    held.open();
    expect(await reply).toEqual({ status: 204, body: null });
    expect(w.events("LeaseGranted")).toHaveLength(grants);
    expect(s.job).toEqual(job);
    expect(s.job.state).toBe("queued");
    expect(w.ticket(s.t)).toMatchObject({ work_used, env_used });
    expect(await s.lease(3)).toMatchObject({ job: job.id, kind: "review", head_at_lease: sha("h1") });
  });

  test("a reading of another ticket's PR after the lease ended does not clear this ticket's reading", async () => {
    const s = await Story.start();
    const { w } = s;
    const u = await w.create();
    await w.approve(u);
    await w.lease(u, 1);
    await w.push(u);
    w.github.failures.observePr = 1;
    expect(await s.reviewed("changes")).toEqual({ accepted: true });
    await w.send("PrObserved", w.sync(u), "github");
    expect(w.events("PrObserved").at(-1)).toMatchObject({ ticket_id: u, rejected: null });
    const calls = w.github.calls.length;
    expect(await s.lease(1)).toMatchObject({ job: s.job.id, kind: "build", head_at_lease: sha("h1") });
    expect(w.github.calls.slice(calls).filter((c) => c.method === "observePr")).toEqual([{ method: "observePr", arg: s.pr }]);
  });
});

describe("a branch update that got no answer is read as one (T398)", () => {
  const m1 = sha("m1");

  // Runner 2 approves runner 1's change; main moves, and the factory asks GitHub to merge it into the branch.
  async function toUpdate(): Promise<Story> {
    const s = await Story.start();
    const { w } = s;
    w.github.prOf.set(s.t, s.pr);
    expect(await s.reviewed("approve")).toEqual({ accepted: true });
    w.github.main = { main_sha: m1, ci: "pass" };
    await w.send("MainObserved", w.github.main, "github");
    await w.send("PrObserved", w.sync(s.t, { behind_by: 1, main_sha: m1 }), "github");
    expect(w.effect("UpdateBranch")).toMatchObject([{ state: "pending" }]);
    return s;
  }

  // GitHub's PR after the factory's merge of main, which changed the diff.
  const updated = (s: Story, head = sha("h2")): Observation => {
    const o = { ...s.w.github.pr(s.pr), head_sha: head, diff_fp: fp(head), behind_by: 0, main_sha: m1, ci: { sha: head, state: "pending" as const, runs: [] } };
    s.w.github.prs.set(s.pr, o);
    return o;
  };

  // Every call fails until the server gives up, and answers with what it reads then.
  async function givenUp(s: Story): Promise<void> {
    const { w } = s;
    const answers = w.events("BranchAnswered").length;
    w.github.failures.updateBranch = 100;
    for (let i = 0; i < 10 && w.events("BranchAnswered").length === answers; i++) {
      await w.alarm();
      w.clock.advance(MIN);
    }
    delete w.github.failures.updateBranch;
    expect(w.events("BranchAnswered").slice(answers)).toMatchObject([{ payload: { outcome: "error", sha: null, own_update: true } }]);
  }

  // A reading of `head` as prObserved makes it now.
  const read = (s: Story, head: string) => prObserved(s.w.db, s.w.ticket(s.t), { ...s.w.github.pr(s.pr), head_sha: sha(head), diff_fp: fp(head) });

  test("given up on, and the head is the update: runner 1 is refused, runner 2 reviews, and the log rebuilds", async () => {
    const s = await toUpdate();
    updated(s);
    await givenUp(s);
    expect(s.w.events("BranchAnswered").at(-1)!.actions).toContain("OtherPush");
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h2"), built_by: 1 });
    await s.w.ciPass(s.t);
    expect(s.w.ticket(s.t).phase).toBe("review");
    await s.refused(1);
    expect(await s.lease(2)).toMatchObject({ kind: "review", head_at_lease: sha("h2") });
    expect(await s.rebuilt()).toBe(dump(s.w.db));
  });

  test("given up on, and the head is the update: a later reading of another head names nobody", async () => {
    const s = await toUpdate();
    updated(s);
    await givenUp(s);
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h2"), built_by: 1 });
    for (const k of ["own_update", "reviewer"]) expect(read(s, "h3")).not.toHaveProperty(k);
  });

  test("GitHub's own error, with another head: nobody's, and runner 1 may review it", async () => {
    const s = await toUpdate();
    updated(s);
    s.w.github.branch = { outcome: "error", sha: null };
    await s.w.alarm();
    const answer = s.w.events("BranchAnswered").at(-1)!;
    expect(answer).toMatchObject({ payload: { outcome: "error", observation: { head_sha: sha("h2") } } });
    expect(answer.payload).not.toHaveProperty("own_update");
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h2"), built_by: null });
    await s.w.ciPass(s.t);
    expect(await s.lease(1)).toMatchObject({ kind: "review", head_at_lease: sha("h2") });
  });

  test("prObserved after GitHub's error, then an update given up on, both with the old head: another head is the update's", async () => {
    const s = await toUpdate();
    const { github } = s.w;
    // GitHub answers the first call with its error; the update asked again fails until the server gives up.
    github.failures.updateBranch = 100;
    vi.spyOn(github, "updateBranch").mockImplementationOnce(async () => ({ outcome: "error", sha: null, observation: structuredClone(github.pr(s.pr)) }));
    await s.w.alarm();
    expect(s.w.events("BranchAnswered").map((e) => e.payload)).toEqual([expect.not.objectContaining({ own_update: true })]);
    await givenUp(s);
    expect(s.w.ticket(s.t).head_sha).toBe(sha("h1"));
    expect(read(s, "h2")).toMatchObject({ head_sha: sha("h2"), own_update: true });
    expect(read(s, "h2")).not.toHaveProperty("reviewer");
    expect(read(s, "h1")).not.toHaveProperty("own_update");
  });

  test("prObserved after an update answered with a head GitHub did not show yet: that head is the update's, any other nobody's", async () => {
    const s = await toUpdate();
    const old = s.w.github.pr(s.pr);
    await s.w.send("BranchAnswered", { ticket: s.t, outcome: "updated", sha: sha("h2"), observation: old }, "github");
    expect(s.w.ticket(s.t).head_sha).toBe(sha("h1"));
    expect(read(s, "h2")).toMatchObject({ own_update: true });
    expect(read(s, "h2")).not.toHaveProperty("reviewer");
    for (const k of ["own_update", "reviewer"]) expect(read(s, "h3")).not.toHaveProperty(k);
  });

  test.each(["error", "conflict"] as const)("prObserved after GitHub's answer %s with the old head: another head is nobody's", async (outcome) => {
    const s = await toUpdate();
    s.w.github.branch = { outcome, sha: null };
    await s.w.alarm();
    expect(s.w.events("BranchAnswered").at(-1)).toMatchObject({ payload: { outcome, observation: { head_sha: sha("h1") } } });
    for (const k of ["own_update", "reviewer"]) expect(read(s, "h2")).not.toHaveProperty(k);
  });

  test("prObserved after updates given up on, then a later lease: another head is that lease's runner's, not the update's", async () => {
    const s = await toUpdate();
    while (s.w.ticket(s.t).phase === "merge") await givenUp(s);
    expect(s.w.ticket(s.t)).toMatchObject({ phase: "parked", head_sha: sha("h1") });
    expect(read(s, "h2")).toMatchObject({ own_update: true });
    await s.w.approve(s.t);
    expect(await s.lease(3)).toMatchObject({ kind: "build", head_at_lease: sha("h1") });
    expect(read(s, "h2")).toMatchObject({ reviewer: 3 });
    expect(read(s, "h2")).not.toHaveProperty("own_update");
  });

  test("prObserved after the ticket's head moved on from the update given up on: another head is nobody's", async () => {
    const s = await toUpdate();
    updated(s);
    await givenUp(s);
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h2"), built_by: 1 });
    await s.w.ciPass(s.t);
    await s.lease(2);
    expect(await s.reviewed("changes")).toEqual({ accepted: true });
    const b = await s.lease(1);
    expect(b).toMatchObject({ kind: "build", head_at_lease: sha("h2") });
    updated(s, sha("h3"));
    expect(await s.report(b.job, b.token, { pushed: sha("h3"), pr_number: s.pr, failed_step: null, note: null, usage: null, leak: false }, 1)).toEqual({ accepted: true });
    await s.w.ciPass(s.t);
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h3"), built_by: 1 });
    expect(s.w.events("BranchAnswered").at(-1)!.payload).toMatchObject({ own_update: true, observation: { head_sha: sha("h2") } });
    for (const k of ["own_update", "reviewer"]) expect(read(s, "h4")).not.toHaveProperty(k);
  });

  test("prObserved after updates given up on with the old head, then a build that pushed and was read: another head is nobody's", async () => {
    const s = await toUpdate();
    while (s.w.ticket(s.t).phase === "merge") await givenUp(s);
    const answer = s.w.events("BranchAnswered").at(-1)!;
    expect(answer).toMatchObject({ payload: { own_update: true, observation: { head_sha: sha("h1") } } });
    expect(answer.actions).not.toContain("OtherPush");
    await s.w.approve(s.t);
    const b = await s.lease(3);
    expect(b).toMatchObject({ kind: "build", head_at_lease: sha("h1") });
    s.push(sha("h3"));
    expect(await s.report(b.job, b.token, { pushed: sha("h3"), pr_number: s.pr, failed_step: null, note: null, usage: null, leak: false }, 3)).toEqual({ accepted: true });
    await s.w.ciPass(s.t);
    expect(s.w.ticket(s.t)).toMatchObject({ head_sha: sha("h3"), built_by: 3 });
    expect(s.w.events("BranchAnswered").at(-1)).toEqual(answer);
    for (const k of ["own_update", "reviewer"]) expect(read(s, "h4")).not.toHaveProperty(k);
  });
});
