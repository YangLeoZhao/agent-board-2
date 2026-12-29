// The nine scenarios of design §6, each fed through step event by event:
// the actions each event becomes, and the state it leaves.
import { describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { MAX_EXPECTS, abstract, expectsOk, mayTake, mixedCan, needs, orderOf, ownWork, ownerRefusal, openLanes, seatsRefusal, specHash, step, takesJobs, waitingOn, type State } from "./step.ts";
import * as T from "./ticket.ts";
import { Run, fp, initial, sha, withDoctor } from "./test/fixture.ts";
import { blockers } from "./order.ts";
import { PHASES } from "./types.ts";
import type { Actor, Event, EventPayloads, Finding, Observation, TicketId } from "./types.ts";

const kinds = (r: { effects: readonly { kind: string }[] }) => r.effects.map((e) => e.kind);

describe("tickets that come after others", () => {
  const ownerStep = (state: State, e: Event) => step(state, { seq: 100, ts: 1_100_000, actor: "owner:leo", ticket_id: null, ...e });

  test("only a nonempty list changes the format of the spec hash", () => {
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(specHash("t", "b", "factory", false, [])).toBe(hash("t\nb"));
    expect(specHash("t", "b", "devin", false, [])).toBe(hash('["t","b","devin"]'));
    expect(specHash("t", "b", "devin", true, [])).toBe(hash('["t","b","devin","hard"]'));
    expect(specHash("t", "b", "devin", true, [1, 3])).toBe(hash('["t","b","devin",true,[1,3]]'));
    expect(specHash("t", "b", "factory", false, [1])).toBe(hash('["t","b","factory",false,[1]]'));
  });

  test("create and edit may name up to eight earlier tickets the log holds", () => {
    const run = new Run();
    const lanes = openLanes(Object.values(run.state.runners));
    for (let i = 0; i < 9; i++) run.create();
    const id = run.state.next.ticket;
    const eight = [1, 2, 3, 4, 5, 6, 7, 8];
    const bad = [[0], [1.5], [2, 1], [1, 1], [id], [id + 1], [...eight, 9]];
    for (const after of [...bad, null, "1"]) {
      const payload = { title: "dependent", body: "b", after: after as readonly number[] };
      const rejected = Array.isArray(after) ? "not-enabled" : "invalid";
      expect(run.send("TicketCreated", payload).rejected, JSON.stringify(after)).toBe(rejected);
      expect(ownerRefusal({ kind: "TicketCreated", payload }, null, lanes)).toBe("after");
    }
    const malformed = { title: "dependent", body: "b", lane: "closed", after: "1" as unknown as readonly number[] };
    expect(run.send("TicketCreated", malformed).rejected).toBe("invalid");
    expect(ownerRefusal({ kind: "TicketCreated", payload: malformed }, null, lanes)).toBe("lane");
    expect(run.send("TicketCreated", { title: "dependent", body: "b", after: eight }).rejected).toBeNull();
    expect(run.ticket(id).after).toEqual(eight);
    const later = run.create();
    for (const after of [...bad, [later], null, "1"]) {
      const payload = { title: "dependent", body: "edit", ticket: id, version: 1, after: after as readonly number[] };
      expect(run.send("TicketEdited", payload).rejected, JSON.stringify(after)).toBe(Array.isArray(after) ? "not-enabled" : "invalid");
      const event = { kind: "TicketEdited", payload } as const;
      expect(ownerRefusal(event, run.ticket(id), lanes)).toBe("after");
      expect(ownerRefusal(event, { ...run.ticket(id), phase: "merging" }, lanes)).toBe("merging");
      expect(ownerRefusal(event, { ...run.ticket(id), phase: "merged" }, lanes)).toBe("phase");
    }
    const partial = { ...run.state, tickets: { [id]: run.ticket(id) } };
    expect(ownerStep(partial, { kind: "TicketCreated", payload: { title: "t", body: "b", after: [1] } }).rejected).toBe("not-enabled");
    expect(ownerStep(partial, { kind: "TicketEdited", payload: { ticket: id, version: 1, title: "t", body: "b", after: [1] } }).rejected).toBe("not-enabled");
    expect(run.send("TicketEdited", { ticket: id, version: 1, title: "dependent", body: "b", after: [2, 9] }).rejected).toBeNull();
    expect(run.ticket(id).after).toEqual([2, 9]);
  });

  test("a list-only edit revokes approval; an omitted list is kept without loading its tickets", () => {
    const run = new Run();
    const first = run.create();
    const second = run.create();
    const id = run.create("dependent", "b");
    const hash = run.ticket(id).spec_hash;
    run.approve(id);
    const job = run.jobOf(id);
    expect(run.send("TicketEdited", { ticket: id, version: 1, title: "dependent", body: "b", after: [first, second] }).rejected).toBeNull();
    expect(run.ticket(id)).toMatchObject({ after: [first, second], phase: "hold", approved_hash: null, version: 2 });
    expect(run.job(job.id).state).toBe("parked");
    expect(run.send("Approved", { ticket: id, spec_hash: hash }).rejected).toBe("not-enabled");

    const partial = { ...run.state, tickets: { [id]: run.ticket(id) } };
    const keep = { kind: "TicketEdited", payload: { ticket: id, version: 2, title: "dependent", body: "b" } } as const;
    expect(ownerStep(partial, keep).rejected).toBe("not-enabled");
    expect(ownerRefusal(keep, run.ticket(id), new Set(["factory"]))).toBe("unchanged");
    const edited = ownerStep(partial, { ...keep, payload: { ...keep.payload, body: "new" } });
    expect(edited.rejected).toBeNull();
    expect(edited.state.tickets[id]).toMatchObject({ after: [first, second], spec_hash: specHash("dependent", "new", "factory", false, [first, second]) });
    const cleared = ownerStep(edited.state, { ...keep, payload: { ...keep.payload, body: "new", version: 3, after: [] } });
    expect(cleared.rejected).toBeNull();
    expect(cleared.state.tickets[id]).toMatchObject({ after: [], spec_hash: specHash("dependent", "new") });
  });

  test("a queued build waits through two merges, stop and archive, and the last main reading", () => {
    const run = new Run();
    const main = sha("before");
    run.send("MainObserved", { main_sha: main, ci: "pass" });
    const first = run.create();
    const second = run.create();
    const id = run.state.next.ticket;
    run.send("TicketCreated", { title: "dependent", body: "b", after: [first, second] });
    expect(run.ticket(id).merged_over).toBeNull();
    expect(run.approve(id).rejected).toBeNull();
    expect(run.ticket(id)).toMatchObject({ phase: "build", work_used: 0, env_used: 0 });
    const queued = run.jobOf(id);
    const waits = () => {
      const before = run.state;
      run.lease(id);
      expect(run.last!.rejected).toBe("not-enabled");
      expect(run.state).toBe(before);
      expect(run.jobOf(id)).toEqual(queued);
    };
    const merge = (ticket: number, base: string, tip: string) => {
      run.toReview(ticket);
      run.lease(ticket);
      run.review(ticket, "approve");
      expect(run.send("PrObserved", run.read(ticket)).actions).toEqual(["RequestMerge"]);
      expect(run.ticket(ticket).merged_over).toBe(base);
      waits();
      expect(run.send("MergeAnswered", { ticket, outcome: "merged", merge_sha: tip, observation: null }).actions).toEqual(["MergeOk"]);
      waits();
    };
    waits();
    const m1 = sha("first");
    merge(first, main, m1);
    run.send("MainObserved", { main_sha: m1, ci: "pass" });
    waits();
    run.approve(second);
    expect(run.send("Stopped", { ticket: second }).rejected).toBeNull();
    waits();
    expect(run.send("TicketArchived", { ticket: second }).rejected).toBeNull();
    waits();
    const m2 = sha("second");
    merge(second, m1, m2);
    expect(run.ticket(second).archived).toBe(true);
    run.send("MainObserved", { main_sha: m1, ci: "pass" });
    waits();
    run.send("MainObserved", { main_sha: m2, ci: "pass" });
    run.lease(id);
    expect(run.last!.rejected).toBeNull();
    expect(run.jobOf(id)).toMatchObject({ state: "leased", gen: 1 });
  });

  test("order rows reflect each phase before looking at whether a ticket is archived", () => {
    const run = new Run();
    const t = run.ticket(run.create());
    const main = sha("main");
    const expected = ["idle", "wait", "work", "work", "work", "work", "work", "work", "merged", "hold", "parked"];
    for (const [i, phase] of PHASES.entries()) {
      const row = { ...t, phase, after: [17] };
      expect(orderOf({ [t.id]: row }, main)).toEqual({ st: { [t.id]: expected[i] }, after: { [t.id]: [17] } });
      expect(orderOf({ [t.id]: { ...row, archived: true } }, main).st[t.id]).toBe(["idle", "hold", "parked", "owner"].includes(phase) ? "archived" : expected[i]);
    }
    const b = { ...t, id: t.id + 1, phase: "build" as const, after: [t.id] };
    const waiting = (row: typeof t) => blockers(orderOf({ [t.id]: row, [b.id]: b }, main), b.id);
    expect(waiting({ ...t, phase: "owner" })).toEqual([]);
    expect(waiting({ ...t, phase: "owner", archived: true })).toEqual([t.id]);
    expect(waiting({ ...t, phase: "queued", archived: true })).toEqual([]);
    expect(orderOf({ [t.id]: { ...t, phase: "merged", merged_over: main } }, main).st[t.id]).toBe("work");
    expect(orderOf({}, main)).toEqual({ st: {}, after: {} });
  });
});

describe("tickets that expect things of main (T352)", () => {
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const one = { path: "core/step.ts", text: "export const MAX_AFTER = 8;" };
  const there = { path: "server/schema.sql", text: null };
  const eight = Array.from({ length: MAX_EXPECTS }, (_, i) => ({ path: `dir/f${i}.ts`, text: i % 2 === 0 ? null : `line ${i}` }));
  const long = "a".repeat(200);
  const bad: unknown[] = [
    null, "x", {}, [null], ["core/step.ts"], [[one.path, one.text]], [{ path: "a" }], [{ text: null }], [{ ...one, extra: 1 }],
    [...eight, one], [{ path: "", text: null }], [{ path: "a/../b", text: null }], [{ path: "..", text: null }], [{ path: "./a", text: null }],
    [{ path: "/etc/passwd", text: null }], [{ path: "a//b", text: null }], [{ path: "a/", text: null }], [{ path: `${long}a`, text: null }],
    [{ path: 7, text: null }], [{ path: "a", text: "" }], [{ path: "a", text: "   " }], [{ path: "a", text: "two\nlines" }],
    [{ path: "a", text: "two\rlines" }], [{ path: "a", text: `${long}a` }], [{ path: "a", text: 1 }], [{ path: "a", text: undefined }],
  ];

  test("a ticket that expects nothing hashes as today; an expect is hashed with all the rest", () => {
    expect(specHash("t", "b", "factory", false, [], [])).toBe(hash("t\nb"));
    expect(specHash("t", "b", "devin", true, [], [])).toBe(hash('["t","b","devin","hard"]'));
    expect(specHash("t", "b", "factory", false, [1], [])).toBe(hash('["t","b","factory",false,[1]]'));
    expect(specHash("t", "b", "factory", false, [], [one, there])).toBe(
      hash('["t","b","factory",false,[],[["core/step.ts","export const MAX_AFTER = 8;"],["server/schema.sql",null]]]'));
    expect(specHash("t", "b", "devin", true, [2], [there])).toBe(hash('["t","b","devin",true,[2],[["server/schema.sql",null]]]'));
    expect(specHash("t", "b", "factory", false, [], [{ ...one, text: "other" }])).not.toBe(specHash("t", "b", "factory", false, [], [one]));
  });

  test("expectsOk takes up to eight plain paths, each with one line or null, and refuses anything else without throwing", () => {
    for (const ok of [[], [one], [there], eight, [{ path: long, text: long }], [{ text: "x", path: "a.b/.c/d..e" }]]) expect(expectsOk(ok), JSON.stringify(ok)).toBe(true);
    for (const no of [...bad, undefined, 1, true]) expect(expectsOk(no), String(JSON.stringify(no))).toBe(false);
  });

  test("a create keeps a good list and refuses a bad one as invalid, whatever its lane", () => {
    const run = new Run();
    const lanes = openLanes(Object.values(run.state.runners));
    for (const expects of bad) {
      const payload = { title: "t", body: "b", expects: expects as never };
      expect(run.send("TicketCreated", payload).rejected, JSON.stringify(expects)).toBe("invalid");
      expect(run.send("TicketCreated", { ...payload, lane: "closed" }).rejected).toBe("invalid");
      expect(run.send("TicketCreated", { ...payload, after: [99] }).rejected).toBe("invalid");
      expect(ownerRefusal({ kind: "TicketCreated", payload }, null, lanes)).toBe("after");
    }
    expect(run.state.next.ticket).toBe(1);
    const none = run.create("t", "b");
    expect(run.ticket(none)).toMatchObject({ expects: [], spec_hash: hash("t\nb") });
    const id = run.state.next.ticket;
    expect(run.send("TicketCreated", { title: "t", body: "b", expects: eight }).rejected).toBeNull();
    expect(run.ticket(id)).toMatchObject({ expects: eight, spec_hash: specHash("t", "b", "factory", false, [], eight) });
  });

  test("an edit with a list is an edit, one without keeps the ticket's, and one with a bad list is invalid", () => {
    const run = new Run();
    const lanes = openLanes(Object.values(run.state.runners));
    const id = run.create("t", "b");
    const hash1 = run.ticket(id).spec_hash;
    run.approve(id);
    const job = run.jobOf(id);
    const edit = (version: number, expects?: unknown, body = "b") =>
      ({ kind: "TicketEdited", payload: { ticket: id, version, title: "t", body, ...(expects === undefined ? {} : { expects: expects as never }) } }) as const;

    for (const expects of bad) {
      const e = edit(1, expects);
      expect(run.send(e.kind, e.payload).rejected, JSON.stringify(expects)).toBe("invalid");
      expect(() => ownerRefusal(e, run.ticket(id), lanes)).not.toThrow();
      expect(ownerRefusal(e, run.ticket(id), lanes)).toBe("after");
    }
    expect(ownerRefusal(edit(1, []), run.ticket(id), lanes)).toBe("unchanged");
    expect(run.send("TicketEdited", edit(1, []).payload).rejected).toBe("not-enabled");

    expect(run.send("TicketEdited", edit(1, [one]).payload).actions).toEqual(["Edit", "Cancel"]);
    expect(run.ticket(id)).toMatchObject({ expects: [one], phase: "hold", approved_hash: null, version: 2, spec_hash: specHash("t", "b", "factory", false, [], [one]) });
    expect(run.job(job.id).state).toBe("parked");
    expect(run.send("Approved", { ticket: id, spec_hash: hash1 }).rejected).toBe("not-enabled");
    expect(ownerRefusal(edit(2), run.ticket(id), lanes)).toBe("unchanged");
    expect(ownerRefusal(edit(2, [one]), run.ticket(id), lanes)).toBe("unchanged");
    expect(ownerRefusal(edit(2, [there]), run.ticket(id), lanes)).toBe("after");
    expect(run.send("TicketEdited", edit(2).payload).rejected).toBe("not-enabled");

    expect(run.send("TicketEdited", edit(2, undefined, "new").payload).rejected).toBeNull();
    expect(run.ticket(id)).toMatchObject({ expects: [one], version: 3, spec_hash: specHash("t", "new", "factory", false, [], [one]) });
    expect(run.send("TicketEdited", edit(3, [], "new").payload).rejected).toBeNull();
    expect(run.ticket(id)).toMatchObject({ expects: [], version: 4, spec_hash: specHash("t", "new") });
  });

  test("a stop that names what is missing holds the ticket and calls off its job, and uses no attempt", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    const j = run.jobOf(t).id;
    const used = [run.ticket(t).work_used, run.ticket(t).env_used];
    expect(run.send("Stopped", { ticket: t, missing: [one, there] }).actions).toEqual(["Stop", "Cancel"]);
    expect(run.ticket(t)).toMatchObject({ phase: "hold", approved: false, job_id: null });
    expect([run.ticket(t).work_used, run.ticket(t).env_used]).toEqual(used);
    expect(run.job(j)).toMatchObject({ state: "parked", park_reason: "cancelled", token: null, runner_id: null });
  });
});

describe("6.1 the straight path", () => {
  test("nine events, one CI run, two jobs", () => {
    const run = new Run();
    const t = run.create();
    expect(run.ticket(t).phase).toBe("idle");
    expect(abstract(run.ticket(t), run.state.factory, null)).toEqual(T.Init(0, 0));

    expect(run.approve(t).actions).toEqual(["Approve"]);
    const j1 = run.jobOf(t);
    expect(run.ticket(t)).toMatchObject({ phase: "build", work_used: 0, max_work: 2, env_used: 0, max_env: 2, branch: `factory/T${t}-1` });
    expect(j1).toMatchObject({ kind: "build", cause: "approve", state: "queued", max_gen: 3, inputs: { context: { cause: "approve" } } });

    run.lease(t);
    expect(run.last!.actions).toEqual(["Lease"]);
    expect(run.job(j1.id)).toMatchObject({ state: "leased", gen: 1, token: 1, runner_id: 1 });

    expect(run.push(t, sha("abc")).actions).toEqual(["Deliver", "BuildPush"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", pr: "open", pr_number: 50 + t, head_sha: sha("abc"), ci: "pending" });
    expect(run.job(j1.id)).toMatchObject({ state: "succeeded", outcome: "pushed", token: null });

    expect(run.ci(t, "pass", [1]).actions).toEqual(["CIDone", "CiPass"]);
    const j2 = run.jobOf(t);
    expect(j2).toMatchObject({ kind: "review", cause: "ci-passed", state: "queued" });
    expect(run.ticket(t).phase).toBe("review");

    run.lease(t);
    expect(run.job(j2.id)).toMatchObject({ state: "leased", token: 2, head_at_lease: sha("abc") });

    const r7 = run.review(t, "approve");
    expect(r7.actions).toEqual(["Deliver", "ReviewApprove", "SlotGrant"]);
    expect(run.ticket(t)).toMatchObject({ phase: "merge", rev_yes: ["claude"], slot: true });
    expect(r7.effects).toContainEqual(expect.objectContaining({ kind: "PostStatus", payload: expect.objectContaining({ phase: "merge", review_job: j2.id }) }));

    const r8 = run.send("PrObserved", run.read(t));
    expect(r8.actions).toEqual(["RequestMerge"]);
    expect(run.ticket(t)).toMatchObject({ phase: "merging", pinned: true });
    expect(r8.effects).toContainEqual(expect.objectContaining({ kind: "MergePr", payload: { ticket: t, pr: 50 + t, sha: sha("abc"), method: "squash" } }));

    const r9 = run.send("MergeAnswered", { ticket: t, outcome: "merged", merge_sha: sha("def"), observation: null });
    expect(r9.actions).toEqual(["MergeOk"]);
    expect(run.ticket(t)).toMatchObject({
      phase: "merged", slot: false, pinned: false, merge_sha: sha("def"), effect_id: null,
      merge_rec: { tested: true, reviewed: true, owner: true, approved: true },
    });
    expect(waitingOn(run.ticket(t), run.state.factory, null, []).on).toBe("nothing");
  });
});

describe("6.2 the review asks for changes", () => {
  test("a rework, then approval", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t, sha("abc"));
    const j2 = run.jobOf(t);
    run.lease(t);

    expect(run.review(t, "changes", 2).actions).toEqual(["Deliver", "ReviewChanges"]);
    const j3 = run.jobOf(t);
    expect(run.ticket(t)).toMatchObject({ phase: "build", work_used: 1 });
    expect(j3.inputs.context).toEqual({ cause: "review-changes", review_job: j2.id, findings: [expect.anything(), expect.anything()] });

    run.lease(t);
    expect(run.push(t, sha("abd")).actions).toEqual(["Deliver", "BuildPush"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", rev_yes: [], ci: "pending", head_sha: sha("abd") });
    expect(run.ci(t, "pass", [2]).actions).toEqual(["CIDone", "CiPass"]);
    run.lease(t);
    expect(run.review(t, "approve").actions).toEqual(["Deliver", "ReviewApprove", "SlotGrant"]);
    expect(run.ticket(t).phase).toBe("merge");
  });

  test("a third request for changes finds the budget spent and parks", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    for (let i = 1; i <= 3; i++) {
      run.lease(t);
      run.review(t, "changes");
      if (i === 3) break;
      run.lease(t);
      run.push(t, sha(`rework-${i}`));
      run.ci(t, "pass", [10 + i]);
    }
    expect(run.ticket(t)).toMatchObject({ phase: "parked", park_reason: "budget-work", work_used: 2, job_id: null });
    expect(waitingOn(run.ticket(t), run.state.factory, null, [])).toEqual({ on: "owner:approve", detail: "budget-work" });
  });
});

describe("6.3 a runner dies, and comes back as a zombie", () => {
  test("the zombie costs one environment retry", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    run.lease(t);
    run.review(t, "changes"); // the rework build J
    const j = run.jobOf(t).id;

    const t91 = run.lease(t, 1);
    expect(run.send("LeaseExpired", { job: j, token: t91 }).actions).toEqual(["Expire", "BuildEnvFail"]);
    expect(run.job(j)).toMatchObject({ state: "queued", gen: 1, token: null });
    expect(run.ticket(t)).toMatchObject({ phase: "build", env_used: 1, job_id: j, job_fresh: true });

    const t95 = run.lease(t, 2);
    expect(run.job(j)).toMatchObject({ state: "leased", gen: 2, runner_id: 2 });

    const before = run.state;
    const late = run.send("JobReported", {
      job: j, token: t91, runner: 1, result: { pushed: sha("zzz"), pr_number: 50 + t, failed_step: null, note: null, usage: null, leak: false },
      observation: run.read(t, { head_sha: sha("zzz") }), diff: null,
    });
    expect(late.rejected).toBe("stale-token");
    expect(run.state).toBe(before);

    expect(run.send("PrObserved", run.read(t, { head_sha: sha("zzz"), diff_fp: fp("zzz"), ci: { sha: sha("zzz"), state: "pending", runs: [] } })).actions).toEqual(["OtherPush"]);
    expect(run.ticket(t)).toMatchObject({ job_fresh: false, ci: "pending", head_sha: sha("zzz") });

    const failed = run.send("JobReported", {
      job: j, token: t95, runner: 2, result: { pushed: null, pr_number: 50 + t, failed_step: "push", note: null, usage: null, leak: false }, observation: null, diff: null,
    });
    expect(failed.actions).toEqual(["Deliver", "BuildEnvFail"]);
    expect(run.job(j)).toMatchObject({ state: "queued", gen: 2 });
    expect(run.ticket(t)).toMatchObject({ env_used: 2, job_fresh: true });

    run.lease(t, 2);
    expect(run.job(j)).toMatchObject({ state: "leased", gen: 3, head_at_lease: sha("zzz") });
  });
});

describe("6.4 two tickets and a moving main", () => {
  function twoQueued() {
    const run = new Run();
    const a = run.create("A");
    const b = run.create("B");
    run.toReview(a);
    run.toReview(b);
    run.lease(a);
    expect(run.review(a, "approve").actions).toEqual(["Deliver", "ReviewApprove", "SlotGrant"]);
    run.lease(b);
    expect(run.review(b, "approve").actions).toEqual(["Deliver", "ReviewApprove"]);
    expect(run.ticket(b)).toMatchObject({ phase: "queued", slot: false });
    expect(waitingOn(run.ticket(b), run.state.factory, null, []).on).toBe("merge-slot");
    return { run, a, b };
  }

  test("one branch update for the ticket behind, and none while it waits", () => {
    const { run, a, b } = twoQueued();
    expect(run.send("PrObserved", run.read(a)).actions).toEqual(["RequestMerge"]);
    const r4 = run.send("MergeAnswered", { ticket: a, outcome: "merged", merge_sha: sha("m1"), observation: null });
    expect(r4.actions).toEqual(["MergeOk", "SlotGrant"]);
    expect(run.ticket(a).phase).toBe("merged");
    expect(run.ticket(b)).toMatchObject({ phase: "merge", slot: true });

    const r5 = run.send("PrObserved", run.read(b, { behind_by: 1, main_sha: sha("m1") }));
    expect(r5.actions).toEqual(["MainAdvances"]);
    expect(kinds(r5)).toEqual(["UpdateBranch"]);
    expect(run.ticket(b)).toMatchObject({ up_to_date: false, effect_id: r5.effects[0]!.id });

    const h2 = sha("h2");
    const r6 = run.send("BranchAnswered", {
      ticket: b, outcome: "updated", sha: h2,
      observation: run.read(b, { head_sha: h2, behind_by: 0, main_sha: sha("m1"), ci: { sha: h2, state: "pending", runs: [] } }),
    });
    expect(r6.actions).toEqual(["UpdateBranch"]);
    expect(run.ticket(b)).toMatchObject({ phase: "ci", slot: true, ci: "pending", rev_yes: ["claude"], head_sha: h2, effect_id: null });

    expect(run.ci(b, "pass", [77]).actions).toEqual(["CIDone", "CiPass", "RequestMerge"]);
    expect(run.send("MergeAnswered", { ticket: b, outcome: "merged", merge_sha: sha("m2"), observation: null }).actions).toEqual(["MergeOk"]);
    expect(run.ticket(b).phase).toBe("merged");
  });

  test("the slot holder waits for a reading after SlotGrant before updating a behind branch", () => {
    const { run, a, b } = twoQueued();
    // Mark b behind main while it is still queued (no update while waiting).
    const behind = run.send("PrObserved", run.read(b, { behind_by: 1, main_sha: sha("m1") }));
    expect(behind.actions).toEqual(["MainAdvances"]);
    expect(kinds(behind)).toEqual([]);
    expect(run.ticket(b)).toMatchObject({ phase: "queued", up_to_date: false, effect_id: null });

    // a merges and b gets the slot, but must not emit UpdateBranch until read again after the grant.
    expect(run.send("PrObserved", run.read(a, { behind_by: 0, main_sha: sha("m1") })).actions).toEqual(["RequestMerge"]);
    const granted = run.send("MergeAnswered", { ticket: a, outcome: "merged", merge_sha: sha("m2"), observation: null });
    expect(granted.actions).toEqual(["MergeOk", "SlotGrant"]);
    expect(kinds(granted)).not.toContain("UpdateBranch");
    expect(run.ticket(b)).toMatchObject({ phase: "merge", slot: true, up_to_date: false, effect_id: null });

    // Once read after the grant, b emits UpdateBranch.
    const readAfter = run.send("PrObserved", run.read(b, { behind_by: 1, main_sha: sha("m2") }));
    expect(kinds(readAfter)).toEqual(["UpdateBranch"]);
  });

  test("a second CI failure at the front with main green gives up the slot and reworks", () => {
    const { run, a, b } = twoQueued();
    run.send("PrObserved", run.read(a));
    run.send("MergeAnswered", { ticket: a, outcome: "merged", merge_sha: sha("m1"), observation: null });
    run.send("PrObserved", run.read(b, { behind_by: 1, main_sha: sha("m1") }));
    const h2 = sha("h2");
    run.send("BranchAnswered", { ticket: b, outcome: "updated", sha: h2, observation: run.read(b, { head_sha: h2, behind_by: 0, main_sha: sha("m1") }) });
    expect(run.ci(b, "fail", [5]).actions).toEqual(["CIDone", "CiRetry"]);
    const probe = run.ci(b, "fail", [6]);
    expect(probe.actions).toEqual(["CIDone"]);
    expect(kinds(probe)).toEqual(["ProbeMain"]);
    expect(waitingOn(run.ticket(b), run.state.factory, null, []).on).toBe("baseline-probe");
    const r = run.send("MainObserved", { main_sha: sha("m1"), ci: "pass" });
    expect(r.actions).toEqual(["CiBlame"]);
    expect(run.ticket(b)).toMatchObject({ phase: "build", slot: false, work_used: 1 });
    expect(run.jobOf(b).inputs.context).toEqual({ cause: "ci-failed", sha: h2, runs: [6] });
  });
});

describe("6.5 a ticket on the owner's paths", () => {
  test("the owner is asked twice when GitHub dismisses the approval", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    expect(run.push(t, sha("abc"), { owner_lane: true }).actions).toEqual(["Deliver", "BuildPush"]);
    expect(run.ticket(t)).toMatchObject({ owner_lane: true, phase: "ci" });
    run.ci(t, "pass", [1]);
    run.lease(t);
    expect(run.review(t, "approve").actions).toEqual(["Deliver", "ReviewApprove", "ToOwner"]);
    expect(run.ticket(t).phase).toBe("owner");
    expect(waitingOn(run.ticket(t), run.state.factory, null, []).on).toBe("owner:github-review");

    const approval = { state: "approved" as const, id: "1", present: "1", on_head: true };
    expect(run.send("PrObserved", run.read(t, { owner_review: approval })).actions).toEqual(["OwnerApprove", "FromOwner", "SlotGrant"]);
    expect(run.ticket(t)).toMatchObject({ phase: "merge", owner_ok: true, owner_reviews: { accepted: { id: "1", fp: fp(sha("abc")) } } });

    expect(run.send("PrObserved", run.read(t, { behind_by: 1, main_sha: sha("m1") })).actions).toEqual(["MainAdvances"]);
    const h2 = sha("h2");
    expect(run.send("BranchAnswered", {
      ticket: t, outcome: "updated", sha: h2,
      observation: run.read(t, { head_sha: h2, behind_by: 0, main_sha: sha("m1"), owner_review: null, ci: { sha: h2, state: "pending", runs: [] } }),
    }).actions).toEqual(["UpdateBranch"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", slot: true, owner_ok: false });

    expect(run.ci(t, "pass", [2]).actions).toEqual(["CIDone", "CiPass", "ToOwner"]);
    expect(run.ticket(t)).toMatchObject({ phase: "owner", slot: false });

    const again = { state: "approved" as const, id: "2", present: "2", on_head: true };
    expect(run.send("PrObserved", run.read(t, { owner_review: again })).actions).toEqual(["OwnerApprove", "FromOwner", "SlotGrant"]);
    expect(run.ticket(t).phase).toBe("merge");
  });

  // #180: the approval the ticket accepted, at the slot, behind main; then GitHub's merge of main.
  function atSlot(behind = true): { run: Run; t: number } {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    run.push(t, sha("abc"), { owner_lane: true });
    run.ci(t, "pass", [1]);
    run.lease(t);
    run.review(t, "approve");
    run.send("PrObserved", run.read(t, { owner_review: { state: "approved", id: "1", present: "1", on_head: true } }));
    if (behind) run.send("PrObserved", run.read(t, { behind_by: 1, main_sha: sha("m1") }));
    return { run, t };
  }
  const updated = (run: Run, t: number, over: Partial<Observation>) => run.send("BranchAnswered", {
    ticket: t, outcome: "updated", sha: sha("h2"),
    observation: run.read(t, { head_sha: sha("h2"), behind_by: 0, main_sha: sha("m1"), ci: { sha: sha("h2"), state: "pending", runs: [] }, ...over }),
  });

  test("the accepted review kept across a clean update, on whatever commit, is one ask", () => {
    const { run, t } = atSlot();
    expect(updated(run, t, { owner_review: { state: "approved", id: "1", present: "1", on_head: true } }).actions).toEqual(["UpdateBranch"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", slot: true, owner_ok: true });
    expect(run.ci(t, "pass", [2]).actions).toEqual(["CIDone", "CiPass", "RequestMerge"]);
  });

  test("an approval already showing at the first reading of a diff is not taken; one given after is", () => {
    const { run, t } = atSlot(false);
    const h3 = sha("h3");
    // A person's push the factory first reads with an approval already on it: GitHub may have moved it there.
    const pushed = run.send("PrObserved", run.read(t, { head_sha: h3, diff_fp: fp("theirs"), behind_by: 0, owner_review: { state: "approved", id: "5", present: "5", on_head: true }, ci: { sha: h3, state: "pending", runs: [] } }));
    expect(pushed.actions).toEqual(["OtherPush", "Unqueue"]);
    expect(run.ticket(t).owner_reviews).toEqual({ accepted: { id: "1", fp: fp(sha("abc")) }, seen: { fp: fp("theirs"), ids: ["5"] } });
    expect(run.send("PrObserved", run.read(t, { owner_review: { state: "approved", id: "5", present: "5", on_head: true } })).actions).toEqual([]);
    expect(run.send("PrObserved", run.read(t, { owner_review: { state: "approved", id: "6", present: "6", on_head: true } })).actions).toEqual(["OwnerApprove"]);
  });

  test("the accepted review moved onto a changed diff does not count: the owner is asked for that diff", () => {
    const { run, t } = atSlot();
    const moved = { state: "approved" as const, id: "1", present: "1", on_head: true };
    expect(updated(run, t, { diff_fp: fp("near"), owner_review: moved }).actions).toEqual(["OtherPush", "Unqueue"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", owner_ok: false, owner_reviews: { accepted: { id: "1", fp: fp(sha("abc")) } } });
    run.ci(t, "pass", [2]);
    run.lease(t);
    expect(run.review(t, "approve").actions).toEqual(["Deliver", "ReviewApprove", "ToOwner"]);
    expect(run.send("PrObserved", run.read(t, { owner_review: moved })).actions).toEqual([]);
    const later = run.send("PrObserved", run.read(t, { owner_review: { state: "approved", id: "2", present: "2", on_head: true } }));
    expect(later.actions).toEqual(["OwnerApprove", "FromOwner", "SlotGrant"]);
    expect(run.ticket(t).owner_reviews?.accepted).toEqual({ id: "2", fp: fp("near") });
  });

  // The record outlives a revoke: kept across a clean update on the old commit, then ended by an unverified reading
  // (#195), the accepted approval is taken again by the next reading of the same diff, though it is not on the head.
  test("an accepted approval revoked by an unverified reading is taken again when the same diff reads again", () => {
    const { run, t } = atSlot();
    const left = { state: "approved" as const, id: "1", present: "1", on_head: false };
    expect(updated(run, t, { owner_review: left }).actions).toEqual(["UpdateBranch"]);
    expect(run.send("PrObserved", run.read(t, { diff_fp: null, owner_review: null })).actions).toEqual(["OwnerRevoke"]);
    expect(run.send("PrObserved", run.read(t, { owner_review: left })).actions).toEqual(["OwnerApprove"]);
    expect(run.ticket(t).owner_ok).toBe(true);
  });

  // `clean-kept` only for the very review accepted: another one on the new head is a dismissal and a new approval.
  test("a clean update whose reading shows another review than the accepted one is clean-dismissed", () => {
    const { run, t } = atSlot();
    const other = updated(run, t, { owner_review: { state: "approved", id: "2", present: "2", on_head: true } });
    expect(other.actions).toEqual(["UpdateBranch", "OwnerApprove"]);
    const step = other.trace.find((s) => s.spec === "Ticket" && s.action === "UpdateBranch");
    expect(step?.spec === "Ticket" ? step.args : null).toEqual(["clean-dismissed"]);
  });

  // Two owners of separate paths (round 6, item 2): one re-approves after a clean update that left both reviews on the
  // old commit. The set the reading counts is no longer the accepted one, and the new review is not new to the diff
  // for the other owner's part, so the factory asks again, visibly: safety first, one ask per change for one owner.
  test("two owners of separate paths: a re-approval after a clean update asks the owners again, visibly", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    run.push(t, sha("abc"), { owner_lane: true });
    run.ci(t, "pass", [1]);
    run.lease(t);
    run.review(t, "approve");
    run.send("PrObserved", run.read(t, { owner_review: { state: "approved", id: "4,9", present: "4,9", on_head: true } }));
    run.send("PrObserved", run.read(t, { behind_by: 1, main_sha: sha("m1") }));
    const r = updated(run, t, { owner_review: { state: "approved", id: "9,12", present: "9,12", on_head: false } });
    expect(r.actions).toEqual(["UpdateBranch"]);
    expect(run.ci(t, "pass", [2]).actions).toEqual(["CIDone", "CiPass", "ToOwner"]);
    expect(waitingOn(run.ticket(t), run.state.factory, null, []).on).toBe("owner:github-review");
  });

  // Rehearsal T26 (Dec 19): approved at A (fp F); a person pushes B (fp G) and GitHub dismisses the review; the review
  // job asks for changes; the rework pushes C whose fp is F again, and GitHub shows no approving review. At C the
  // factory asks the owner again, and calls no merge: GitHub would refuse it.
  test("T26: back on the approved diff after a dismissal, with no standing review, the owner is asked again", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    run.push(t, sha("a"), { owner_lane: true });
    run.ci(t, "pass", [1]);
    run.lease(t);
    run.review(t, "approve");
    run.send("PrObserved", run.read(t, { owner_review: { state: "approved", id: "1", present: "1", on_head: true } }));
    const F = fp(sha("a"));
    const b = sha("b");
    expect(run.send("PrObserved", run.read(t, { head_sha: b, diff_fp: fp("g"), owner_review: null, ci: { sha: b, state: "pending", runs: [] } })).actions[0]).toBe("OtherPush");
    run.ci(t, "pass", [2]);
    run.lease(t);
    run.review(t, "changes");
    run.lease(t);
    run.push(t, sha("c"), { owner_lane: true, diff_fp: F });
    run.ci(t, "pass", [3]);
    run.lease(t);
    const asked = run.review(t, "approve");
    expect(asked.actions).toEqual(["Deliver", "ReviewApprove", "ToOwner"]);
    expect(run.send("PrObserved", run.read(t)).actions).toEqual([]);
    expect(run.ticket(t)).toMatchObject({ phase: "owner", owner_ok: false, diff_fp: F });
    expect(run.ticket(t)).toMatchObject({ pinned: false, effect_id: null }); // no merge call out
  });

  test("a review re-submitted for the same diff replaces the accepted one in the same reading", () => {
    const { run, t } = atSlot(false);
    const r = run.send("PrObserved", run.read(t, { owner_review: { state: "approved", id: "3", present: "3", on_head: true } }));
    expect(r.actions).toEqual(["OwnerRevoke", "OwnerApprove", "RequestMerge"]);
    expect(run.ticket(t)).toMatchObject({ phase: "merging", owner_reviews: { accepted: { id: "3", fp: fp(sha("abc")) } } });
  });
});

describe("6.6 CI fails: four different causes", () => {
  function inCi() {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    run.push(t, sha("abc"));
    return { run, t };
  }

  test("a flaky test costs nothing, and a stale result is not read twice", () => {
    const { run, t } = inCi();
    const r = run.ci(t, "fail", [1]);
    expect(r.actions).toEqual(["CIDone", "CiRetry"]);
    expect(r.effects).toContainEqual(expect.objectContaining({ kind: "RerunCi", payload: { ticket: t, sha: sha("abc"), runs: [1] } }));
    expect(run.ci(t, "fail", [1]).actions).toEqual([]); // GitHub has not registered the rerun yet
    expect(run.ci(t, "pass", [2]).actions).toEqual(["CIDone", "CiPass"]);
    expect(run.ticket(t)).toMatchObject({ phase: "review", work_used: 0, env_used: 0 });
  });

  test("the change is wrong: fail twice with main green", () => {
    const { run, t } = inCi();
    run.send("MainObserved", { main_sha: sha("m0"), ci: "pass" });
    run.ci(t, "fail", [1]);
    expect(run.ci(t, "fail", [2]).actions).toEqual(["CIDone", "CiBlame"]);
    expect(run.ticket(t)).toMatchObject({ phase: "build", work_used: 1 });
  });

  test("main is broken: the factory halts, and the ticket is not charged", () => {
    const { run, t } = inCi();
    run.ci(t, "fail", [1]);
    const probe = run.ci(t, "fail", [2]);
    expect(kinds(probe)).toEqual(["ProbeMain"]);
    const red = run.send("MainObserved", { main_sha: sha("m0"), ci: "fail" });
    expect(red.actions).toEqual(["Halt", "Baseline"]);
    expect(run.state.factory).toMatchObject({ halted: true, halt_reason: "baseline" });
    expect(run.ticket(t)).toMatchObject({ phase: "ci", ci: "none", work_used: 0, env_used: 0 });
    expect(waitingOn(run.ticket(t), run.state.factory, null, [])).toEqual({ on: "owner:resume", detail: "baseline" });
    const resumed = run.send("Resumed", {});
    expect(resumed.actions).toEqual(["Resume", "CiAgain"]);
    expect(kinds(resumed)).toEqual(["RerunCi"]);
  });

  test("main is broken, then fixed on a new commit: resuming updates the branch instead of rerunning stale CI", () => {
    const { run, t } = inCi();
    run.ci(t, "fail", [1]);
    run.ci(t, "fail", [2]);
    run.send("MainObserved", { main_sha: sha("m0"), ci: "fail" });
    // Fix lands on main: PR is now behind main.
    run.send("MainObserved", { main_sha: sha("m1"), ci: "pass" });
    run.send("PrObserved", run.read(t, { main_sha: sha("m1"), behind_by: 1 }));
    expect(run.ticket(t)).toMatchObject({ phase: "ci", ci: "none", up_to_date: false });
    // Resuming emits UpdateBranch instead of RerunCi on the stale head.
    const resumed = run.send("Resumed", {});
    expect(resumed.actions).toEqual(["Resume"]);
    expect(kinds(resumed)).toEqual(["UpdateBranch"]);
    // Once GitHub updates the branch, CI runs on the new head containing the fix.
    const updated = run.send("BranchAnswered", {
      ticket: t, outcome: "updated", sha: sha("h2"),
      observation: run.read(t, { head_sha: sha("h2"), main_sha: sha("m1"), behind_by: 0, ci: { sha: sha("h2"), state: "pending", runs: [] } }),
    });
    expect(updated.actions).toEqual(["UpdateBranch"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", head_sha: sha("h2"), ci: "pending", up_to_date: true, slot: false });
  });

  test("resuming after main moves waits for a fresh PR reading before CiAgain, including tickets whose first failure arrived on red main", () => {
    const run = new Run();
    const a = run.create("A");
    const b = run.create("B");
    for (const t of [a, b]) {
      run.approve(t);
      run.lease(t);
      run.push(t, sha(`h${t}`), { main_sha: sha("m0") });
    }
    // Ticket A fails twice on red main -> Baseline halts the factory.
    run.ci(a, "fail", [1]);
    run.ci(a, "fail", [2]);
    run.send("MainObserved", { main_sha: sha("m0"), ci: "fail" });
    // Ticket B's first failure arrives while main is red -> Baseline drops it to ci="none".
    const bFail = run.ci(b, "fail", [3]);
    expect(bFail.actions).toEqual(["CIDone", "Baseline"]);
    expect(run.ticket(b)).toMatchObject({ phase: "ci", ci: "none", ci_retried: false, up_to_date: true });

    // Fix lands on main and owner resumes immediately, before any PrObserved for A or B.
    run.send("MainObserved", { main_sha: sha("m1"), ci: "pass" });
    const resumed = run.send("Resumed", {});
    expect(resumed.actions).toEqual(["Resume"]);
    expect(kinds(resumed)).toEqual([]);
    expect(run.ticket(a)).toMatchObject({ phase: "ci", ci: "none", observed_seq: null });
    expect(run.ticket(b)).toMatchObject({ phase: "ci", ci: "none", observed_seq: null });

    // Once observed as behind main, both A and B emit UpdateBranch, never RerunCi.
    const obsA = run.send("PrObserved", run.read(a, { main_sha: sha("m1"), behind_by: 1 }));
    expect(obsA.actions).toEqual(["MainAdvances"]);
    expect(kinds(obsA)).toEqual(["UpdateBranch"]);

    const obsB = run.send("PrObserved", run.read(b, { main_sha: sha("m1"), behind_by: 1 }));
    expect(obsB.actions).toEqual(["MainAdvances"]);
    expect(kinds(obsB)).toEqual(["UpdateBranch"]);
  });

  test("main moving via another ticket's PrObserved also holds CiAgain until this PR is read", () => {
    const run = new Run();
    const a = run.create("A");
    const b = run.create("B");
    for (const t of [a, b]) {
      run.approve(t);
      run.lease(t);
      run.push(t, sha(`h${t}`), { main_sha: sha("m0") });
    }
    run.ci(a, "fail", [1]);
    run.ci(a, "fail", [2]);
    run.send("MainObserved", { main_sha: sha("m0"), ci: "fail" });
    // Main moves to m1 observed only through B's PrObserved (no MainObserved for m1).
    run.send("PrObserved", run.read(b, { main_sha: sha("m1"), behind_by: 1 }));
    expect(run.ticket(a)).toMatchObject({ phase: "ci", ci: "none", observed_seq: null });
    // Immediate Resumed must not emit RerunCi for A before A is read.
    const resumed = run.send("Resumed", {});
    expect(resumed.actions).toEqual(["Resume"]);
    expect(kinds(resumed)).toEqual([]);
    // Once A is read as behind m1, A emits UpdateBranch.
    const obsA = run.send("PrObserved", run.read(a, { main_sha: sha("m1"), behind_by: 1 }));
    expect(obsA.actions).toEqual(["MainAdvances"]);
    expect(kinds(obsA)).toEqual(["UpdateBranch"]);
  });

  test("in-flight CI on another ticket at Baseline halt updates from fixed main if its stale run fails after resume (#87)", () => {
    const run = new Run();
    const a = run.create("A");
    const b = run.create("B");
    for (const t of [a, b]) {
      run.approve(t);
      run.lease(t);
      run.push(t, sha(`h${t}`), { main_sha: sha("m0") });
    }
    // A fails twice on red m0 while B's CI is still pending on m0.
    run.ci(a, "fail", [1]);
    run.ci(a, "fail", [2]);
    const halt = run.send("MainObserved", { main_sha: sha("m0"), ci: "fail" });
    expect(halt.actions).toEqual(["Halt", "Baseline"]);
    expect(run.ticket(a)).toMatchObject({ phase: "ci", ci: "none", ci_red: false });
    expect(run.ticket(b)).toMatchObject({ phase: "ci", ci: "pending", ci_red: true });
    // Owner fixes main (m1 green) and resumes.
    run.send("MainObserved", { main_sha: sha("m1"), ci: "pass" });
    run.send("Resumed", {});
    // B's stale m0 CI failure arrives alongside behind_by=1: must emit UpdateBranch instead of CiRetry, with work_used=0.
    const obsB = run.send("PrObserved", run.read(b, {
      main_sha: sha("m1"),
      behind_by: 1,
      ci: { sha: sha(`h${b}`), state: "fail", runs: [901] },
    }));
    expect(obsB.actions).toEqual(["MainAdvances", "CIDone"]);
    expect(kinds(obsB)).toEqual(["UpdateBranch"]);
    expect(run.ticket(b)).toMatchObject({ phase: "ci", ci: "fail", ci_retried: false, work_used: 0 });
    // Once UpdateBranch finishes cleanly on m1, ci_red is cleared and B runs fresh CI.
    const updated = run.send("BranchAnswered", {
      ticket: b,
      outcome: "updated",
      sha: sha("hb-m1"),
      observation: run.read(b, { main_sha: sha("m1"), head_sha: sha("hb-m1"), behind_by: 0, ci: { sha: sha("hb-m1"), state: "pending", runs: [] } }),
    });
    expect(updated.actions).toEqual(["UpdateBranch"]);
    expect(run.ticket(b)).toMatchObject({ phase: "ci", ci: "pending", ci_red: false, up_to_date: true, work_used: 0 });
    // After ci_red is cleared, a later failure on a moving green main (m2) gets its normal free CiRetry.
    run.send("MainObserved", { main_sha: sha("m2"), ci: "pass" });
    const laterFail = run.send("PrObserved", run.read(b, {
      main_sha: sha("m2"),
      head_sha: sha("hb-m1"),
      behind_by: 1,
      ci: { sha: sha("hb-m1"), state: "fail", runs: [903] },
    }));
    expect(laterFail.actions).toEqual(["MainAdvances", "CIDone", "CiRetry"]);
    expect(kinds(laterFail)).toEqual(["RerunCi"]);
  });

  test("a build finishing during a red-main halt marks its new head ci_red so stale failure updates after resume (#87)", () => {
    const run = new Run();
    const b = run.create("B");
    run.approve(b);
    run.lease(b);
    // Main is observed red while B's build is still running; no further MainObserved arrives for m0.
    run.send("MainObserved", { main_sha: sha("m0"), ci: "fail" });
    // B's build finishes and pushes against red m0 during the halt: newHead must set ci_red immediately.
    run.push(b, sha("hb"), { main_sha: sha("m0") });
    expect(run.ticket(b)).toMatchObject({ phase: "ci", ci: "pending", ci_red: true });
    // Owner fixes main to m1 and resumes; B's stale failure triggers UpdateBranch instead of CiRetry.
    run.send("MainObserved", { main_sha: sha("m1"), ci: "pass" });
    run.send("Resumed", {});
    const obsB = run.send("PrObserved", run.read(b, {
      main_sha: sha("m1"),
      behind_by: 1,
      ci: { sha: sha("hb"), state: "fail", runs: [904] },
    }));
    expect(obsB.actions).toEqual(["MainAdvances", "CIDone"]);
    expect(kinds(obsB)).toEqual(["UpdateBranch"]);
  });

  test("a PR push that first reveals fixed main (m1) does not mark ci_red (#87)", () => {
    const { run, t } = inCi();
    run.send("MainObserved", { main_sha: sha("m0"), ci: "fail" });
    expect(run.ticket(t)).toMatchObject({ phase: "ci", ci: "pending", ci_red: true });
    // An external push on the PR is observed against fixed m1 before MainObserved(m1) arrives.
    const pushed = run.send("PrObserved", run.read(t, {
      main_sha: sha("m1"),
      head_sha: sha("h-fixed"),
      behind_by: 0,
      ci: { sha: sha("h-fixed"), state: "pending", runs: [] },
    }));
    expect(pushed.actions).toEqual(["OtherPush"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", ci: "pending", ci_red: false });
  });

  test("a behind PR push that first reveals fixed main (m1) keeps ci_red (#87)", () => {
    const { run, t } = inCi();
    run.send("MainObserved", { main_sha: sha("m0"), ci: "fail" });
    // Push is still based on red m0 (behind_by=1) even though the observation sees m1.
    const pushed = run.send("PrObserved", run.read(t, {
      main_sha: sha("m1"),
      head_sha: sha("h-still-m0"),
      behind_by: 1,
      ci: { sha: sha("h-still-m0"), state: "pending", runs: [] },
    }));
    expect(pushed.actions).toEqual(["OtherPush"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", ci: "pending", ci_red: true, up_to_date: false });
  });

  test("in-flight CI on another ticket at Baseline halt still advances normally if its run passes (#87)", () => {
    const run = new Run();
    const a = run.create("A");
    const b = run.create("B");
    for (const t of [a, b]) {
      run.approve(t);
      run.lease(t);
      run.push(t, sha(`h${t}`), { main_sha: sha("m0") });
    }
    run.ci(a, "fail", [1]);
    run.ci(a, "fail", [2]);
    run.send("MainObserved", { main_sha: sha("m0"), ci: "fail" });
    expect(run.ticket(b)).toMatchObject({ phase: "ci", ci: "pending", ci_red: true });
    // B's in-flight run passes: ci_red clears and B proceeds to review without wasting CI.
    const pass = run.ci(b, "pass", [902]);
    expect(pass.actions).toEqual(["CIDone", "CiPass"]);
    expect(run.ticket(b)).toMatchObject({ phase: "review", ci: "pass", ci_red: false });
  });

  test("periodic MainObserved(red) with no failing ticket still marks in-flight CI as ci_red (#87)", () => {
    const { run, t } = inCi();
    const halt = run.send("MainObserved", { main_sha: sha("m0"), ci: "fail" });
    expect(halt.actions).toEqual(["Halt"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", ci: "pending", ci_red: true });
    run.send("MainObserved", { main_sha: sha("m1"), ci: "pass" });
    run.send("Resumed", {});
    const obs = run.send("PrObserved", run.read(t, {
      main_sha: sha("m1"),
      behind_by: 1,
      ci: { sha: run.ticket(t).head_sha!, state: "fail", runs: [905] },
    }));
    expect(obs.actions).toEqual(["MainAdvances", "CIDone"]);
    expect(kinds(obs)).toEqual(["UpdateBranch"]);
  });

  test("on a moving green main, a behind ticket still gets one free CiRetry and is blamed on the second failure", () => {
    const { run, t } = inCi();
    run.send("MainObserved", { main_sha: sha("m0"), ci: "pass" });
    // Main moves to m1 (still green) and ticket is behind: first failure uses CiRetry, not UpdateBranch.
    run.send("MainObserved", { main_sha: sha("m1"), ci: "pass" });
    const first = run.send("PrObserved", run.read(t, { main_sha: sha("m1"), behind_by: 1, ci: { sha: run.ticket(t).head_sha!, state: "fail", runs: [1] } }));
    expect(first.actions).toEqual(["MainAdvances", "CIDone", "CiRetry"]);
    expect(kinds(first)).toEqual(["RerunCi"]);
    // Second failure blames the change even though main moved again.
    const second = run.ci(t, "fail", [2]);
    expect(second.actions).toEqual(["CIDone", "CiBlame"]);
    expect(run.ticket(t)).toMatchObject({ phase: "build", work_used: 1 });
  });

  test("CI itself broke: one environment retry", () => {
    const { run, t } = inCi();
    const r = run.ci(t, "error", [1]);
    expect(r.actions).toEqual(["CIDone", "CiEnv"]);
    expect(kinds(r)).toEqual(["RerunCi"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", ci: "pending", env_used: 1 });
  });

  test("CI never ran on a behind head: main is brought in, not CI rerun (#303)", () => {
    for (const outcome of ["updated", "conflict"] as const) {
      const { run, t } = inCi();
      run.send("MainObserved", { main_sha: sha("m1"), ci: "pass" });
      run.send("PrObserved", run.read(t, { main_sha: sha("m1"), behind_by: 1 }));
      const out = run.send("CiTimedOut", { ticket: t, head_sha: run.ticket(t).head_sha! }, t);
      expect(out.actions).toEqual(["CIDone"]);
      expect(kinds(out)).toEqual(["UpdateBranch"]);
      const head = outcome === "updated" ? sha("up") : run.ticket(t).head_sha!;
      const r = run.send("BranchAnswered", {
        ticket: t, outcome, sha: outcome === "updated" ? head : null,
        observation: run.read(t, { main_sha: sha("m1"), head_sha: head, behind_by: outcome === "updated" ? 0 : 1, ci: { sha: head, state: "pending", runs: [] } }),
      });
      expect(r.actions).toEqual(["UpdateBranch"]);
      // The new CI run costs an environment retry; a conflict costs a rework, and no environment retry.
      expect(run.ticket(t)).toMatchObject(outcome === "updated"
        ? { phase: "ci", ci: "pending", up_to_date: true, env_used: 1, work_used: 0 }
        : { phase: "build", env_used: 0, work_used: 1 });
    }
  });

  // An update whose diff is unverified or changed is read as a new head (OtherPush), and still costs the retry:
  // CI errors and a moving main would otherwise repeat for ever, outside what the spec's budget bounds.
  test.each([["unverified", () => null], ["changed", (i: number) => fp(`near-${i}`)]] as const)(
    "CI errors on a moving main spend the environment budget when each update's diff is %s", (_, diff) => {
      const { run, t } = inCi();
      const max = run.state.config.budgets.max_env;
      const spent: number[] = [];
      for (let i = 1; i <= 12 && run.ticket(t).phase === "ci"; i++) {
        run.ci(t, "error", [i], { main_sha: sha(`m${i}`), behind_by: 1 });
        if (run.ticket(t).effect_id !== null) {
          const head = sha(`up-${i}`);
          const r = run.send("BranchAnswered", {
            ticket: t, outcome: "updated", sha: head,
            observation: run.read(t, { main_sha: sha(`m${i}`), head_sha: head, behind_by: 0, diff_fp: diff(i), ci: { sha: head, state: "pending", runs: [] } }),
          });
          expect(r.actions).toEqual(["UpdateError", "OtherPush"]);
          expect(run.ticket(t)).toMatchObject({ head_sha: head, ci: "pending", up_to_date: true });
        }
        spent.push(run.ticket(t).env_used);
      }
      expect(spent).toEqual([...Array.from({ length: max }, (_, i) => i + 1), max]); // one each, then parked
      expect(run.ticket(t)).toMatchObject({ phase: "parked", park_reason: "budget-env", work_used: 0 });
    });

  test("a CI error on a behind head with the environment budget spent parks", () => {
    const { run, t } = inCi();
    for (let i = 1; i <= run.state.config.budgets.max_env; i++) run.ci(t, "error", [i]);
    const r = run.ci(t, "error", [99], { main_sha: sha("m1"), behind_by: 1 });
    expect(r.actions).toEqual(["MainAdvances", "CIDone", "CiEnv"]);
    expect(run.ticket(t)).toMatchObject({ phase: "parked", park_reason: "budget-env" });
  });

  test("a red main seen on its own halts the factory before any ticket is tested", () => {
    const run = new Run();
    expect(run.send("MainObserved", { main_sha: sha("m9"), ci: "fail" }).actions).toEqual(["Halt"]);
    expect(run.state.factory).toMatchObject({ halted: true, halt_reason: "baseline", baseline: "red" });
  });

  test("only a pass clears a red main for the door; a ticket's CI is judged by the baseline alone, as before (#406)", () => {
    const { run, t } = inCi();
    const main = sha("m9");
    run.send("MainObserved", { main_sha: main, ci: "fail" });
    run.send("Resumed", {});
    for (const [ci, moved] of [["pending", main], ["error", main], ["pending", sha("m10")]] as const) {
      run.send("MainObserved", { main_sha: moved, ci });
      expect(run.state.factory).toMatchObject({ halted: false, baseline: "unknown", main_red: true });
    }
    // Failed twice on a main not known: it is probed, not taken for red, and the probe's green blames the ticket.
    run.ci(t, "fail", [1], { main_sha: sha("m10") });
    const probe = run.ci(t, "fail", [2], { main_sha: sha("m10") });
    expect([run.state.factory.halted, run.state.factory.baseline, run.state.factory.main_red]).toEqual([false, "probing", true]);
    expect(probe.effects.map((e) => e.kind)).toContain("ProbeMain");
    expect(run.send("MainObserved", { main_sha: sha("m10"), ci: "pass" }).actions).toEqual(["CiBlame"]);
    expect(run.state.factory).toMatchObject({ baseline: "green", main_red: false });
  });
});

describe("6.7 the owner intervenes", () => {
  test("stop while building cancels the job", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    const j = run.jobOf(t).id;
    expect(run.send("Stopped", { ticket: t }).actions).toEqual(["Stop", "Cancel"]);
    expect(run.ticket(t)).toMatchObject({ phase: "hold", approved: false, job_id: null });
    expect(run.job(j)).toMatchObject({ state: "parked", park_reason: "cancelled", token: null, runner_id: null });
    expect(waitingOn(run.ticket(t), run.state.factory, null, [])).toEqual({ on: "owner:approve", detail: "stopped" });
  });

  test("edit while queued: the approval is stale, and the new one needs the new hash and a new review", () => {
    const run = new Run();
    const a = run.create("A");
    const b = run.create("B");
    for (const x of [a, b]) {
      run.toReview(x);
      run.lease(x);
      run.review(x, "approve");
    }
    expect(run.ticket(b).phase).toBe("queued");
    const v = run.ticket(b).version;
    expect(run.send("TicketEdited", { ticket: b, version: v + 1, title: "B", body: "other" }).rejected).toBe("not-enabled");
    expect(run.send("TicketEdited", { ticket: b, version: v, title: "B", body: "other" }).actions).toEqual(["Edit"]);
    expect(run.ticket(b)).toMatchObject({ phase: "hold", approved: true, approved_hash: null, spec_hash: specHash("B", "other"), version: v + 1 });
    expect(waitingOn(run.ticket(b), run.state.factory, null, []).detail).toBe("edited");
    expect(run.send("Approved", { ticket: b, spec_hash: specHash("B", "Make it so.") }).rejected).toBe("not-enabled");
    expect(run.approve(b).actions).toEqual(["Approve"]);
    expect(run.ticket(b)).toMatchObject({ phase: "build", rev_yes: [], pr: "open", approval_no: 2, branch: `factory/T${b}-1` });
  });

  test("stop while a merge call is out is refused", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    run.lease(t);
    run.review(t, "approve");
    run.send("PrObserved", run.read(t));
    expect(run.ticket(t).phase).toBe("merging");
    expect(run.send("Stopped", { ticket: t }).rejected).toBe("not-enabled");
    expect(run.send("TicketEdited", { ticket: t, version: 1, title: "x", body: "y" }).rejected).toBe("not-enabled");
  });

  test("an owner's halt of a factory already halted is taken, does nothing and keeps the halt as it was; another reason is still refused", () => {
    const run = new Run();
    run.create("A");
    expect(run.send("Halted", { reason: "owner", note: "first" }).actions).toEqual(["Halt"]);
    const before = JSON.stringify(run.state);
    const again = run.send("Halted", { reason: "owner", note: "restored from x at seq 3" });
    expect([again.rejected, again.actions, again.effects]).toEqual([null, [], []]);
    expect(JSON.stringify(run.state)).toBe(before);
    expect(run.state.factory).toMatchObject({ halted: true, halt_reason: "owner" });
    expect(run.send("Halted", { reason: "baseline", note: null }).rejected).toBe("not-enabled");
  });

  test("halt: tickets advance until their next step is gated, and resume carries on", () => {
    const run = new Run();
    const a = run.create("A");
    const b = run.create("B");
    run.approve(a);
    run.lease(a);
    run.push(a, sha("abc"));
    run.approve(b);
    expect(run.send("Halted", { reason: "owner", note: null }).actions).toEqual(["Halt"]);
    expect(run.send("LeaseGranted", { job: run.jobOf(b).id, runner: 2, token: run.state.factory.next_token, head_at_lease: null, main_sha: sha("old") }).rejected).toBe("invalid");
    expect(run.send("LeaseGranted", { job: run.jobOf(b).id, runner: 2, token: run.state.factory.next_token, head_at_lease: null, main_sha: run.state.factory.main_sha }).rejected).toBe("not-enabled");
    expect(waitingOn(run.ticket(b), run.state.factory, run.jobOf(b), [run.state.runners[1]!])).toEqual({ on: "owner:resume", detail: "owner" });
    expect(run.ci(a, "fail", [1]).actions).toEqual(["CIDone"]);
    expect(run.ticket(a)).toMatchObject({ ci: "fail", ci_retried: false });
    expect(run.send("Resumed", {}).actions).toEqual(["Resume", "CiRetry"]);
    expect(run.ticket(a)).toMatchObject({ ci: "pending", ci_retried: true });
  });
});

describe("6.8 crashes and lost answers", () => {
  test("a report sent twice is applied once", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    const j = run.jobOf(t);
    const report = {
      job: j.id, token: j.token!, runner: 1, result: { pushed: sha("abc"), pr_number: 51, failed_step: null, note: null, usage: null, leak: false },
      observation: run.read(t, { pr_number: 51, head_sha: sha("abc"), diff_fp: fp("abc"), ci: { sha: sha("abc"), state: "pending" as const, runs: [] } }), diff: null,
    };
    expect(run.send("JobReported", report).actions).toEqual(["Deliver", "BuildPush"]);
    const before = run.state;
    expect(run.send("JobReported", report).rejected).toBe("stale-token");
    expect(run.state).toBe(before);
  });

  test("a merge call that GitHub failed is retried on the environment budget, pinned to the same head", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t, sha("abc"));
    run.lease(t);
    run.review(t, "approve");
    run.send("PrObserved", run.read(t));
    const r = run.send("MergeAnswered", { ticket: t, outcome: "error", merge_sha: null, observation: run.read(t) });
    expect(r.actions).toEqual(["MergeError", "RequestMerge"]);
    expect(r.effects).toContainEqual(expect.objectContaining({ kind: "MergePr", payload: expect.objectContaining({ sha: sha("abc") }) }));
    expect(run.ticket(t)).toMatchObject({ phase: "merging", env_used: 1 });
    expect(run.send("MergeAnswered", { ticket: t, outcome: "merged", merge_sha: sha("def"), observation: null }).actions).toEqual(["MergeOk"]);
  });

  test("a reading is held back while a merge call is out", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    run.lease(t);
    run.review(t, "approve");
    run.send("PrObserved", run.read(t));
    expect(run.send("PrObserved", run.read(t, { behind_by: 1 })).rejected).toBe("not-enabled");
  });

  test("a merge refused because main moved goes back to deciding, slot kept", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    run.lease(t);
    run.review(t, "approve");
    run.send("PrObserved", run.read(t));
    const r = run.send("MergeAnswered", { ticket: t, outcome: "refused", merge_sha: null, observation: run.read(t, { behind_by: 1, main_sha: sha("m1") }) });
    expect(r.actions).toEqual(["MainAdvances", "MergeRefused"]);
    expect(kinds(r)).toContain("UpdateBranch");
    expect(run.ticket(t)).toMatchObject({ phase: "merge", slot: true, pinned: false, env_used: 0 });
  });

  test("a dismissed owner approval in a merge answer costs one MergeError and goes to the owner", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    run.push(t, sha("abc"), { owner_lane: true });
    run.ci(t, "pass", [1]);
    run.lease(t);
    run.review(t, "approve");
    run.send("PrObserved", run.read(t, { owner_review: { state: "approved", id: "1", present: "1", on_head: true } }));
    run.send("PrObserved", run.read(t));
    expect(run.ticket(t).phase).toBe("merging");
    const r = run.send("MergeAnswered", { ticket: t, outcome: "refused", merge_sha: null, observation: run.read(t, { owner_review: null }) });
    expect(r.actions).toEqual(["MergeError", "OwnerRevoke", "ToOwner"]);
    expect(run.ticket(t)).toMatchObject({ phase: "owner", slot: false, env_used: 1 });
  });
});

describe("an unverified diff (#195, #201)", () => {
  test("holds the ticket at the owner, and a later reading that can vouch for the diff lets it go on", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    run.push(t, sha("abc"));
    run.ci(t, "pass", [1]);
    run.lease(t);
    run.review(t, "approve");
    const held = run.send("PrObserved", run.read(t, { diff_fp: null, owner_lane: true, owner_review: null }));
    expect(held.actions).toEqual(["OwnerLaneChange", "ToOwner"]);
    expect(run.ticket(t)).toMatchObject({ phase: "owner", owner_lane: true });
    const back = run.send("PrObserved", run.read(t, { owner_lane: false }));
    // The 60 s re-read of a ticket at the owner (SWEEP_ACTIVE) once GitHub's compare has caught up.
    expect(back.actions).toEqual(["OwnerLaneChange", "FromOwner", "SlotGrant"]);
    expect(run.ticket(t)).toMatchObject({ phase: "merge", owner_lane: false, diff_fp: fp(sha("abc")) });
  });
});

describe("6.9 someone else touches the PR", () => {
  test("a person pushes to a queued PR: it leaves the queue and is tested and reviewed again", () => {
    const run = new Run();
    const a = run.create("A");
    const b = run.create("B");
    for (const x of [a, b]) {
      run.toReview(x);
      run.lease(x);
      run.review(x, "approve");
    }
    const r = run.send("PrObserved", run.read(b, { head_sha: sha("theirs"), diff_fp: fp("theirs"), ci: { sha: sha("theirs"), state: "pending", runs: [] } }));
    expect(r.actions).toEqual(["OtherPush", "Unqueue"]);
    expect(run.ticket(b)).toMatchObject({ phase: "ci", rev_yes: [], queued_seq: null });
    expect(run.ci(b, "pass", [9]).actions).toEqual(["CIDone", "CiPass"]);
    expect(run.ticket(b).phase).toBe("review");
  });

  test("a person closes the PR: parked, and the next approval opens a new branch", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    run.lease(t);
    run.review(t, "changes");
    const j = run.jobOf(t).id;
    const r = run.send("PrObserved", run.read(t, { state: "closed" }));
    expect(r.actions).toEqual(["OtherClose", "PrClosed", "Cancel"]);
    expect(run.ticket(t)).toMatchObject({ phase: "parked", park_reason: "pr-closed", pr: "closed" });
    expect(run.job(j)).toMatchObject({ state: "parked", park_reason: "cancelled" });
    run.approve(t);
    expect(run.ticket(t)).toMatchObject({ phase: "build", pr: "none", pr_number: null, head_sha: null, branch: `factory/T${t}-2`, pr_gen: 2 });
  });

  test("a person merges the PR on GitHub: parked as merged outside", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    run.push(t, sha("abc"));
    const r = run.send("PrObserved", run.read(t, { state: "closed", merged: true, merge_sha: sha("outside") }));
    expect(r.actions).toEqual(["OtherClose", "PrClosed"]);
    expect(run.ticket(t)).toMatchObject({ phase: "parked", park_reason: "merged-outside" });
  });

  test("a person merges something else into main: only MainAdvances", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    run.push(t, sha("abc"));
    expect(run.send("PrObserved", run.read(t, { behind_by: 2, main_sha: sha("m5") })).actions).toEqual(["MainAdvances"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", up_to_date: false });
    expect(run.state.factory.main_sha).toBe(sha("m5"));
  });
});

describe("InvariantViolated", () => {
  test("halts the factory, or makes invariant the reason it is halted for", () => {
    const run = new Run();
    const violated = () => run.send("InvariantViolated", { invariant: "SlotShape", ticket: null, event: 1 });
    expect(violated().actions).toEqual(["Halt"]);
    expect(run.state.factory).toMatchObject({ halted: true, halt_reason: "invariant", halt_seq: 1 });
    run.send("Resumed", {});
    run.send("Halted", { reason: "owner", note: null });
    const r = violated();
    expect(r).toMatchObject({ actions: [], rejected: null });
    expect(run.state.factory).toMatchObject({ halted: true, halt_reason: "invariant", halt_seq: 3 });
    expect(violated().rows.factory).toBeNull(); // already the reason: nothing to write
  });
});

describe("rejections", () => {
  test("an unknown ticket or job is invalid; a dead token is stale; nothing changes", () => {
    const run = new Run();
    const before = run.state;
    expect(run.send("Approved", { ticket: 99, spec_hash: "x" }).rejected).toBe("invalid");
    expect(run.send("LeaseExpired", { job: 99, token: 1 }).rejected).toBe("invalid");
    const t = run.create();
    run.approve(t);
    run.lease(t);
    expect(run.send("LeaseExpired", { job: run.jobOf(t).id, token: 7 }).rejected).toBe("stale-token");
    expect(run.state.tickets[99]).toBeUndefined();
    expect(before.tickets).toEqual({});
  });

  test("a review of another head than the lease's is no verdict: an environment retry", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t, sha("abc"));
    run.lease(t);
    const j = run.jobOf(t);
    const r = run.send("JobReported", {
      job: j.id, token: j.token!, runner: j.runner_id!, observation: null, diff: null,
      result: { sha: sha("other"), verdict: "approve", findings: [], failed_step: null, note: null, usage: null, leak: false },
    });
    expect(r.actions).toEqual(["Deliver", "ReviewEnvFail"]);
    expect(run.ticket(t)).toMatchObject({ phase: "review", env_used: 1 });
  });

  test("a later push is taken even when someone pushed on top before the reading: only a first push names its PR", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t, sha("abc"));
    run.lease(t);
    run.review(t, "changes");
    expect(run.ticket(t)).toMatchObject({ phase: "build", pr: "open" });
    run.lease(t);
    const r = run.push(t, sha("x"), { head_sha: sha("y"), head_ref: "someone/else" });
    expect(r.rejected).toBe(null);
    expect(r.actions.slice(0, 2)).toEqual(["Deliver", "BuildPush"]);
  });

  test("a review whose findings come with no diff to check them against is no verdict", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t, sha("abc"));
    run.lease(t);
    const j = run.jobOf(t);
    const r = run.send("JobReported", {
      job: j.id, token: j.token!, runner: j.runner_id!, observation: null, diff: null,
      result: { sha: sha("abc"), verdict: "changes", findings: [{ path: "src/a.ts", line: 1, text: "x" }], failed_step: null, note: null, usage: null, leak: false },
    });
    expect(r.actions).toEqual(["Deliver", "ReviewEnvFail"]);
  });

  test("a review's findings are checked against the diff, a line at a time or a whole file", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t, sha("abc"));
    run.lease(t);
    const j = run.jobOf(t);
    const r = run.send("JobReported", {
      job: j.id, token: j.token!, runner: j.runner_id!, observation: null, diff: [{ path: "src/a.ts", lines: [2] }, { path: "b.bin", lines: [] }],
      result: { sha: sha("abc"), verdict: "changes", findings: [{ path: "src/a.ts", line: 2, text: "x" }, { path: "b.bin", line: null, text: "y" }], failed_step: null, note: null, usage: null, leak: false },
    });
    expect(r.actions.slice(0, 2)).toEqual(["Deliver", "ReviewChanges"]);
  });
});

describe("owner lane change under unchanged head (#112)", () => {
  test("a queued PR that becomes owner-lane without head moving waits on the owner, and re-queues if owner-lane clears", () => {
    const run = new Run();
    const t1 = run.create("T1");
    const t2 = run.create("T2");
    // Hold the merge slot with t1 so t2 stays in queued.
    run.toReview(t1, sha("a1"));
    run.toReview(t2, sha("b1"));
    run.lease(t1);
    run.review(t1, "approve");
    expect(run.ticket(t1)).toMatchObject({ phase: "merge", slot: true });
    run.lease(t2);
    run.review(t2, "approve");
    expect(run.ticket(t2)).toMatchObject({ phase: "queued", owner_lane: false, owner_ok: false, head_sha: sha("b1") });

    // CODEOWNERS on main changes: same head H, owner_lane = true, no owner approval.
    const r1 = run.send("PrObserved", run.read(t2, { head_sha: sha("b1"), owner_lane: true, owner_review: null }));
    expect(r1.actions).toEqual(["OwnerLaneChange", "ToOwner"]);
    expect(run.ticket(t2)).toMatchObject({ phase: "owner", owner_lane: true, owner_ok: false, head_sha: sha("b1") });

    // Even when t1 finishes merging and frees the slot, t2 must stay waiting on the owner.
    run.send("PrObserved", run.read(t1));
    run.send("MergeAnswered", { ticket: t1, outcome: "merged", merge_sha: sha("m1"), observation: null });
    expect(run.ticket(t1).phase).toBe("merged");
    expect(run.ticket(t2).phase).toBe("owner");

    // If CODEOWNERS changes again so t2 is no longer owner-lane, it leaves owner and gets the slot.
    const r2 = run.send("PrObserved", run.read(t2, { head_sha: sha("b1"), owner_lane: false, owner_review: null }));
    expect(r2.actions).toContain("OwnerLaneChange");
    expect(r2.actions).toContain("FromOwner");
    expect(r2.actions).toContain("SlotGrant");
    expect(run.ticket(t2)).toMatchObject({ phase: "merge", slot: true, owner_lane: false });
  });

  test("lagging observation after a rework BuildPush does not fire OtherPush or stale CiPass (#190)", () => {
    const run = new Run();
    const t = run.create();
    const h1 = sha("b0a208c");
    const h2 = sha("2e0cea3");

    // First build pushes h1, CI passes, review requests changes -> rework build J3 leased at h1.
    run.approve(t);
    run.lease(t);
    expect(run.push(t, h1).actions).toEqual(["Deliver", "BuildPush"]);
    expect(run.ci(t, "pass", [1]).actions).toEqual(["CIDone", "CiPass"]);
    run.lease(t);
    expect(run.review(t, "changes").actions).toEqual(["Deliver", "ReviewChanges"]);
    run.lease(t);
    const j3 = run.jobOf(t);
    expect(j3.head_at_lease).toBe(h1);

    // Rework build pushes h2, but GitHub lags and returns h1 with h1's passing CI.
    const staleObs = run.read(t, { head_sha: h1, diff_fp: fp("h1"), ci: { sha: h1, state: "pass", runs: [1] } });
    const rPush = run.send("JobReported", {
      job: j3.id,
      token: j3.token!,
      runner: 1,
      result: { pushed: h2, pr_number: run.ticket(t).pr_number!, failed_step: null, note: null, usage: null, leak: false },
      observation: staleObs,
      diff: null,
    });
    expect(rPush.rejected).toBeNull();
    expect(rPush.actions).toEqual(["Deliver", "BuildPush"]);
    expect(run.ticket(t)).toMatchObject({
      phase: "ci",
      head_sha: h2,
      diff_fp: null,
      ci: "pending",
      observed_at: null,
      observed_seq: null,
      job_id: null,
    });

    // A subsequent PrObserved that is STILL lagging on h1 is ignored (no OtherPush, no stale CIDone).
    const rStillLag = run.send("PrObserved", staleObs);
    expect(rStillLag.rejected).toBeNull();
    expect(rStillLag.actions).toEqual([]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", head_sha: h2, diff_fp: null, ci: "pending", observed_at: null });

    // Once GitHub catches up to h2 (CI still pending), observed_at and diff_fp are recorded without OtherPush.
    const rCaughtUp = run.send(
      "PrObserved",
      run.read(t, { head_sha: h2, diff_fp: fp("h2"), ci: { sha: h2, state: "pending", runs: [] } }),
    );
    expect(rCaughtUp.rejected).toBeNull();
    expect(rCaughtUp.actions).toEqual([]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", head_sha: h2, diff_fp: fp("h2"), ci: "pending" });
    expect(run.ticket(t).observed_at).not.toBeNull();

    // CI finishes on h2 -> one CiPass, one review job.
    expect(run.ci(t, "pass", [2]).actions).toEqual(["CIDone", "CiPass"]);
    expect(run.ticket(t)).toMatchObject({ phase: "review", head_sha: h2, diff_fp: fp("h2") });

    // After h2 has been observed, a real revert/force-push back to h1 IS detected as OtherPush.
    const rRevert = run.send("PrObserved", run.read(t, { head_sha: h1, diff_fp: fp("h1"), ci: { sha: h1, state: "pending", runs: [] } }));
    expect(rRevert.actions).toEqual(["OtherPush"]);
    expect(run.ticket(t)).toMatchObject({ head_sha: h1, job_fresh: false });
  });

  test("an outside third commit or closed PR during a rework BuildPush is still processed (#190)", () => {
    const run = new Run();
    const t = run.create();
    const h1 = sha("b0a208c");
    const h2 = sha("2e0cea3");
    const h3 = sha("9999999");

    run.approve(t);
    run.lease(t);
    run.push(t, h1);
    run.ci(t, "pass", [1]);
    run.lease(t);
    run.review(t, "changes");
    run.lease(t);
    const j3 = run.jobOf(t);

    // Someone else pushed h3 between the builder's push of h2 and observePr.
    const r = run.send("JobReported", {
      job: j3.id,
      token: j3.token!,
      runner: 1,
      result: { pushed: h2, pr_number: run.ticket(t).pr_number!, failed_step: null, note: null, usage: null, leak: false },
      observation: run.read(t, { head_sha: h3, diff_fp: fp("h3"), ci: { sha: h3, state: "pending", runs: [] } }),
      diff: null,
    });
    expect(r.actions).toEqual(["Deliver", "BuildPush", "OtherPush"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", head_sha: h3, diff_fp: fp("h3") });
  });

  test("a rework push read from another PR is refused: the ticket stays on its PR (#216)", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    run.push(t, sha("b1"));
    run.ci(t, "pass", [1]);
    run.lease(t);
    run.review(t, "changes");
    run.lease(t);
    const j = run.jobOf(t);
    const pr = run.ticket(t).pr_number!;
    const h2 = sha("b2");
    const r = run.send("JobReported", {
      job: j.id, token: j.token!, runner: 1,
      result: { pushed: h2, pr_number: pr + 1, failed_step: null, note: null, usage: null, leak: false },
      observation: { ...run.read(t, { head_sha: h2, diff_fp: fp("b2") }), pr_number: pr + 1 },
      diff: null,
    });
    expect(r.rejected).toBe("invalid");
    expect(run.ticket(t)).toMatchObject({ pr_number: pr, head_sha: sha("b1") });
    expect(run.jobOf(t).state).toBe("leased");
  });

  test("lagging observation in BranchAnswered does not fire OtherPush or stale CiPass (#190)", () => {
    const run = new Run();
    const t = run.create();
    const h1 = sha("h1");
    const h2 = sha("h2");
    run.toReview(t, h1);
    run.lease(t);
    run.review(t, "approve");
    run.send("PrObserved", run.read(t, { behind_by: 1, main_sha: sha("m1") }));
    expect(run.ticket(t).effect_id).not.toBeNull();

    // UpdateBranch returned sha = h2, but observation lagged on h1 with passing CI.
    const staleObs = run.read(t, { head_sha: h1, behind_by: 1, main_sha: sha("m1"), ci: { sha: h1, state: "pass", runs: [1] } });
    const r = run.send("BranchAnswered", { ticket: t, outcome: "updated", sha: h2, observation: staleObs });
    expect(r.rejected).toBeNull();
    expect(r.actions).toEqual(["UpdateError"]);
    expect(r.actions).not.toContain("OtherPush");
    expect(r.actions).not.toContain("CIDone");
    expect(run.ticket(t)).toMatchObject({ phase: "merge", head_sha: h1 });
  });

  test("an update GitHub made, read past the compare's window with no fingerprint, spends no environment retry (#201)", () => {
    const run = new Run();
    const t = run.create();
    const h1 = sha("h1");
    const h2 = sha("h2");
    run.toReview(t, h1);
    run.lease(t);
    run.review(t, "approve");
    run.send("PrObserved", run.read(t, { behind_by: 1, main_sha: sha("m1") }));
    const envs = run.ticket(t).env_used;
    const unverified = run.read(t, { head_sha: h2, behind_by: 0, main_sha: sha("m1"), diff_fp: null, owner_lane: true, owner_review: null });
    const r = run.send("BranchAnswered", { ticket: t, outcome: "updated", sha: h2, observation: unverified });
    expect(r.rejected).toBeNull();
    expect(r.actions).not.toContain("UpdateError");
    expect(r.actions[0]).toBe("OtherPush"); // a plain reading: the diff nobody could fingerprint is reviewed again
    expect(run.ticket(t)).toMatchObject({ head_sha: h2, env_used: envs, diff_fp: null });
  });

  test("a lagging rework BuildPush during a red-main halt keeps ci_red, so a stale failure on a behind head updates (#190)", () => {
    const run = new Run();
    const t = run.create();
    const h1 = sha("b0a208c");
    const h2 = sha("2e0cea3");
    run.approve(t);
    run.lease(t);
    run.push(t, h1);
    run.ci(t, "pass", [1]);
    run.lease(t);
    run.review(t, "changes");
    run.lease(t);
    const j3 = run.jobOf(t);

    // Main is observed red (m0) while the rework build runs. Its push is read back lagging on h1, in a
    // reading that already shows fixed main m1: whether h2 is on m0 or m1 is unknown until GitHub catches up.
    run.send("MainObserved", { main_sha: sha("m0"), ci: "fail" });
    const staleObs = run.read(t, { head_sha: h1, diff_fp: fp("h1"), main_sha: sha("m1"), ci: { sha: h1, state: "pass", runs: [1] } });
    const rPush = run.send("JobReported", {
      job: j3.id,
      token: j3.token!,
      runner: 1,
      result: { pushed: h2, pr_number: run.ticket(t).pr_number!, failed_step: null, note: null, usage: null, leak: false },
      observation: staleObs,
      diff: null,
    });
    expect(rPush.actions).toEqual(["Deliver", "BuildPush"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", head_sha: h2, ci: "pending", ci_red: true, observed_at: null });

    // The owner resumes. GitHub catches up: h2 was built on red m0 (behind m1) and its stale run failed.
    run.send("MainObserved", { main_sha: sha("m1"), ci: "pass" });
    run.send("Resumed", {});
    const rCaughtUp = run.send("PrObserved", run.read(t, {
      head_sha: h2,
      diff_fp: fp("h2"),
      main_sha: sha("m1"),
      behind_by: 1,
      ci: { sha: h2, state: "fail", runs: [905] },
    }));
    expect(rCaughtUp.actions).toEqual(["MainAdvances", "CIDone"]);
    expect(kinds(rCaughtUp)).toEqual(["UpdateBranch"]);
  });

  test("early rollback to pre-push head is recognized as OtherPush once the lag window expires (#190)", () => {
    const run = new Run();
    const t = run.create();
    const h1 = sha("b0a208c");
    const h2 = sha("2e0cea3");

    run.approve(t);
    run.lease(t);
    run.push(t, h1);
    run.ci(t, "pass", [1]);
    run.lease(t);
    run.review(t, "changes");
    run.lease(t);
    const j3 = run.jobOf(t);

    const oldObs = run.read(t, { head_sha: h1, diff_fp: fp("h1"), ci: { sha: h1, state: "pending", runs: [] } });
    run.send("JobReported", {
      job: j3.id,
      token: j3.token!,
      runner: 1,
      result: { pushed: h2, pr_number: run.ticket(t).pr_number!, failed_step: null, note: null, usage: null, leak: false },
      observation: oldObs,
      diff: null,
    });
    expect(run.send("PrObserved", oldObs).actions).toEqual([]);

    // After the 2-minute lag window, h1 is treated as a real rollback (OtherPush), not lag.
    run.ts += 120_000;
    const r = run.send("PrObserved", oldObs);
    expect(r.actions).toEqual(["OtherPush"]);
    expect(run.ticket(t)).toMatchObject({ head_sha: h1, diff_fp: fp("h1"), job_fresh: false });
    expect(run.ticket(t).observed_at).not.toBeNull();
  });
});

// #195: core trusts what a reading's diff says. GitHub's compare can answer 200 with no files before it
// has caught up with a push, and every such answer has one fingerprint, the empty diff's. These show what
// core does with readings that carry it: why the adapter refuses an empty compare it cannot vouch for
// (server/github/fingerprint.ts EmptyCompares) instead of reporting it.
describe("an empty compare reported as a diff (#195)", () => {
  const EMPTY = fp("the empty diff");

  test("two lagging readings of different diffs match: the review of one is kept for the other across a branch update", () => {
    const answer = (diff: string) => {
      const run = new Run();
      const t = run.create();
      run.approve(t);
      run.lease(t);
      // The build's push is read back with its head, but the compare has not caught up.
      run.push(t, sha("h1"), { diff_fp: EMPTY });
      run.ci(t, "pass", [1]);
      run.lease(t);
      run.review(t, "approve");
      expect(run.ticket(t)).toMatchObject({ phase: "merge", rev_yes: ["claude"], diff_fp: EMPTY });
      run.send("PrObserved", run.read(t, { behind_by: 1, main_sha: sha("m1") }));
      // Main's edit near the change moves the diff (probe 10's near edit): h2's own diff is not h1's.
      const h2 = sha("h2");
      run.send("BranchAnswered", {
        ticket: t, outcome: "updated", sha: h2,
        observation: run.read(t, { head_sha: h2, behind_by: 0, main_sha: sha("m1"), diff_fp: diff, ci: { sha: h2, state: "pending", runs: [] } }),
      });
      return { actions: run.last!.actions, ticket: run.ticket(t) };
    };
    // Read when caught up, the update's new diff sends the ticket back to review.
    expect(answer(fp("h2"))).toMatchObject({ actions: ["OtherPush", "Unqueue"], ticket: { rev_yes: [], head_sha: sha("h2") } });
    // Read lagging, the empty fingerprint matches the one the push was read with: the review stands.
    expect(answer(EMPTY)).toMatchObject({ actions: ["UpdateBranch"], ticket: { rev_yes: ["claude"], head_sha: sha("h2") } });
  });

  // A real empty diff (vouched for by its tree) behind main is updated like any other: it does not wait on the owner.
  test("a vouched empty diff behind main reaches the branch update", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    run.push(t, sha("h1"), { diff_fp: EMPTY });
    run.ci(t, "pass", [1]);
    run.lease(t);
    run.review(t, "approve");
    const r = run.send("PrObserved", run.read(t, { behind_by: 1, main_sha: sha("m1"), diff_fp: EMPTY, owner_lane: false }));
    expect(r.effects.map((e) => e.kind)).toContain("UpdateBranch");
    expect(run.ticket(t).phase).toBe("merge");
  });

  // What the adapter reports instead past its window: no fingerprint, and the owner lane held.
  test("an unverified reading holds the owner gate after the review", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    run.push(t, sha("h1"), { diff_fp: null, owner_lane: true });
    run.ci(t, "pass", [1], { diff_fp: null, owner_lane: true });
    run.lease(t);
    run.review(t, "approve");
    expect(run.ticket(t)).toMatchObject({ phase: "owner", rev_yes: ["claude"], diff_fp: null, owner_lane: true, owner_ok: false });
  });

  // Two readings with no fingerprint (a truncated compare, or an unverified one) are not the same diff.
  test("readings with no fingerprint never match: the review is not kept across a branch update", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    run.push(t, sha("h1"), { diff_fp: null });
    run.ci(t, "pass", [1], { diff_fp: null });
    run.lease(t);
    run.review(t, "approve");
    expect(run.ticket(t)).toMatchObject({ phase: "merge", rev_yes: ["claude"], diff_fp: null });
    run.send("PrObserved", run.read(t, { behind_by: 1, main_sha: sha("m1"), diff_fp: null }));
    const h2 = sha("h2");
    run.send("BranchAnswered", {
      ticket: t, outcome: "updated", sha: h2,
      observation: run.read(t, { head_sha: h2, behind_by: 0, main_sha: sha("m1"), diff_fp: null, ci: { sha: h2, state: "pending", runs: [] } }),
    });
    expect(run.last!.actions).not.toContain("UpdateBranch");
    expect(run.ticket(t)).toMatchObject({ rev_yes: [], head_sha: h2 });
  });

  test("a lagging reading has no files, so an owner-lane PR leaves the owner lane", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t);
    run.push(t, sha("h1"), { owner_lane: true });
    expect(run.ticket(t).owner_lane).toBe(true);
    const r = run.send("PrObserved", run.read(t, { diff_fp: EMPTY, owner_lane: false, owner_review: null }));
    expect(r.actions).toContain("OwnerLaneChange");
    expect(run.ticket(t).owner_lane).toBe(false);
  });
  test("workflow push refusal parks immediately as owner work without spending env or work budget (#90)", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    const token = run.lease(t);
    const j = run.ticket(t).job_id!;
    const note = "GitHub refused the push because it changes a file under .github/workflows/.";
    const r = run.send("JobReported", {
      job: j, token, runner: 1, observation: null, diff: null,
      result: { pushed: null, pr_number: null, failed_step: "workflow", note, usage: null, leak: false },
    });
    expect(r.actions).toEqual(["Deliver", "BuildWorkflow"]);
    expect(run.ticket(t)).toMatchObject({
      phase: "parked", park_reason: "workflow-change", env_used: 0, work_used: 0, job_id: null,
    });
    expect(run.job(j)).toMatchObject({ state: "succeeded", outcome: "workflow-refused", park_reason: null });
    expect(run.job(j).result?.note).toBe(note);
    expect(waitingOn(run.ticket(t), run.state.factory, null, [run.state.runners[1]!])).toEqual({
      on: "owner:approve", detail: "workflow-change",
    });
  });
});

describe("waitingOn: every row of the design's table", () => {
  // A ticket with an open PR, and its build job; each case changes what it needs.
  const run = new Run();
  const id = run.create();
  run.approve(id);
  run.lease(id);
  run.push(id, sha("abc"));
  const base = run.ticket(id);
  const f = run.state.factory;
  const job = { ...run.job(1), state: "queued" as const, token: null, runner_id: null };
  const r1 = run.state.runners[1]!;
  const limited = { ...r1, id: 2, limited: true };
  const halted = { ...f, halted: true, halt_reason: "owner" as const };

  test.each([
    ["merged", { phase: "merged" }, f, null, [r1], "nothing", null],
    ["idle", { phase: "idle" }, f, null, [r1], "owner:approve", null],
    ["hold, stopped", { phase: "hold", approved: false }, f, null, [r1], "owner:approve", "stopped"],
    ["hold, text edited", { phase: "hold", approved: true, approved_hash: null }, f, null, [r1], "owner:approve", "edited"],
    ["parked", { phase: "parked", park_reason: "pr-closed" }, f, null, [r1], "owner:approve", "pr-closed"],
    ["parked, workflow change", { phase: "parked", park_reason: "workflow-change" }, f, null, [r1], "owner:approve", "workflow-change"],
    ["owner", { phase: "owner" }, f, null, [r1], "owner:github-review", null],
    ["halted, job not leased", { phase: "build" }, halted, job, [r1], "owner:resume", "owner"],
    ["halted, CI to rerun", { phase: "ci", ci: "fail", ci_retried: false }, halted, null, [r1], "owner:resume", "owner"],
    ["halted, queued", { phase: "queued" }, halted, null, [r1], "owner:resume", "owner"],
    ["halted, merge", { phase: "merge", slot: true }, halted, null, [r1], "owner:resume", "owner"],
    ["halted, job leased runs on", { phase: "build" }, halted, { ...job, state: "leased" }, [r1], "job:running", null],
    ["halted, CI pending runs on", { phase: "ci", ci: "pending" }, halted, null, [r1], "ci", null],
    ["halted, merge call out", { phase: "merging", slot: true }, halted, null, [r1], "github:merge", null],
    ["no runner seen", { phase: "build" }, f, job, [], "runner:none-online", null],
    ["every runner limited", { phase: "review" }, f, { ...job, kind: "review" }, [limited], "runner:model-limit", null],
    ["a runner free of limits", { phase: "build" }, f, job, [r1, limited], "runner:busy", null],
    ["job leased", { phase: "build" }, f, { ...job, state: "leased" }, [], "job:running", null],
    ["CI pending", { phase: "ci", ci: "pending" }, f, null, [], "ci", null],
    ["failed twice, main unknown", { phase: "ci", ci: "fail", ci_retried: true }, f, null, [], "baseline-probe", null],
    ["failed twice, main known", { phase: "ci", ci: "fail", ci_retried: true }, { ...f, baseline: "green", baseline_sha: f.main_sha }, null, [], "ci", null],
    ["queued", { phase: "queued" }, f, null, [], "merge-slot", null],
    ["merge", { phase: "merge", slot: true }, f, null, [], "github:merge", null],
    ["merging", { phase: "merging", slot: true }, f, null, [], "github:merge", null],
  ] as const)("%s", (_, over, factory, j, seen, on, detail) => {
    expect(waitingOn({ ...base, ...over } as typeof base, factory, j, seen)).toEqual({ on, detail });
  });
});

describe("token-leak sealing and runner pause in step (#204)", () => {
  test("step itself rejects unsealed build and review leak reports as invalid and leaves the lease live", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    const jBuild = run.ticket(t).job_id!;
    const tok = run.lease(t);
    // Unsealed build leak variants (free-text note, non-null pushed, mismatched pr_number) are rejected by step directly.
    for (const bad of [
      { pushed: null, pr_number: null, failed_step: "model" as const, note: "free text", usage: null, leak: true },
      { pushed: sha("p1"), pr_number: null, failed_step: "model" as const, note: null, usage: null, leak: true },
      { pushed: null, pr_number: 57, failed_step: "model" as const, note: null, usage: null, leak: true },
    ]) {
      const r = run.send("JobReported", { job: jBuild, token: tok, runner: 1, result: bad, observation: null, diff: null });
      expect(r.rejected).toBe("invalid");
      expect(run.job(jBuild)).toMatchObject({ state: "leased", token: tok, outcome: null, result: null });
    }
    // Sealed build leak (matching inputs.pr_number === null) succeeds, parks the ticket, and pauses runner 1.
    expect(run.send("JobReported", {
      job: jBuild, token: tok, runner: 1,
      result: { pushed: null, pr_number: null, failed_step: "model", note: null, usage: null, leak: true },
      observation: null, diff: null,
    }).rejected).toBeNull();
    expect(run.ticket(t)).toMatchObject({ phase: "parked", park_reason: "token-leak" });
    const fault = Object.values(run.state.faults).find((f) => f.class === "token-leak")!;
    expect(fault).toBeDefined();

    // While unacked, LeaseGranted for runner 1 is rejected; once FaultAcked, runner 1 can lease again.
    const t2 = run.create();
    run.approve(t2);
    const j2 = run.ticket(t2).job_id!;
    const nextTok = run.state.factory.next_token;
    expect(run.send("LeaseGranted", { job: j2, runner: 1, token: nextTok, head_at_lease: null, main_sha: run.state.factory.main_sha }).rejected).toBe("not-enabled");
    expect(run.send("FaultAcked", { fault: fault.id }).rejected).toBeNull();
    expect(run.send("LeaseGranted", { job: j2, runner: 1, token: nextTok, head_at_lease: null, main_sha: run.state.factory.main_sha }).rejected).toBeNull();
    expect(run.job(j2)).toMatchObject({ state: "leased", runner_id: 1, token: nextTok });
  });
});

describe("the owner pauses a runner (T282)", () => {
  // A new ticket's build, offered to `runner`: the refusal, or null when it is granted.
  const offer = (run: Run, runner: number) => {
    const t = run.create(`t${run.seq}`);
    run.approve(t);
    run.lease(t, runner);
    return run.last!.rejected;
  };
  const pause = (run: Run, runner: number, paused: boolean) => run.send("PauseSet", { runner, paused });

  test("a paused runner is refused a lease, another runner gets it; unpaused, it gets one", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    const before = run.state;
    const r = pause(run, 1, true);
    expect(r).toMatchObject({ rejected: null, actions: [], effects: [] });
    expect(run.state.runners[1]!.paused_since).toBe(run.ts);
    expect(run.state.runners[2]!.paused_since).toBeNull();
    // No ticket or job changes.
    expect(run.state.tickets).toEqual(before.tickets);
    expect(run.state.jobs).toEqual(before.jobs);

    run.lease(t, 1);
    expect(run.last!.rejected).toBe("not-enabled");
    expect(run.jobOf(t)).toMatchObject({ state: "queued", token: null });
    run.lease(t, 2);
    expect(run.last!.rejected).toBeNull();
    expect(run.jobOf(t)).toMatchObject({ state: "leased", runner_id: 2 });

    expect(pause(run, 1, false)).toMatchObject({ rejected: null, actions: [], effects: [] });
    expect(run.state.runners[1]!.paused_since).toBeNull();
    expect(offer(run, 1)).toBeNull();
  });

  test("the job a paused runner holds goes on and its report is taken; its next lease is refused", () => {
    const run = new Run();
    const t = run.create();
    run.approve(t);
    run.lease(t, 1);
    const held = run.jobOf(t);
    pause(run, 1, true);
    expect(run.jobOf(t)).toEqual(held);
    expect(run.push(t, sha("paused")).actions).toEqual(["Deliver", "BuildPush"]);
    expect(run.job(held.id)).toMatchObject({ state: "succeeded", outcome: "pushed" });
    run.ci(t, "pass", [1]);
    expect(run.jobOf(t).kind).toBe("review");
    const u = run.create();
    run.approve(u);
    run.lease(u, 1);
    expect(run.last!.rejected).toBe("not-enabled");
    run.lease(u, 2);
    run.push(u, sha("other"));
    run.ci(u, "pass", [2]);
    expect(run.jobOf(u).kind).toBe("review");
    run.lease(u, 1);
    expect(run.last!.rejected).toBe("not-enabled");
    run.lease(t, 2);
    expect(run.last!.rejected).toBeNull();
  });

  // The pause and an unacknowledged pausing fault each pause the runner; ending one leaves the other.
  test.each([
    ["token-leak", "the pause ends first"], ["token-leak", "the fault ends first"],
    ["builds-failing", "the pause ends first"], ["builds-failing", "the fault ends first"],
  ] as const)("a pause and a %s fault hold alone: %s", (cls, order) => {
    const run = new Run();
    expect(pause(run, 1, true).rejected).toBeNull();
    expect(run.send("FaultRaised", { class: cls, subject: "r1", detail: { runner: 1 } }).rejected).toBeNull();
    const fault = Object.values(run.state.faults).find((f) => f.class === cls)!.id;
    expect(offer(run, 1)).toBe("not-enabled");
    const ends = [() => pause(run, 1, false), () => run.send("FaultAcked", { fault })];
    if (order === "the fault ends first") ends.reverse();
    expect(ends[0]!().rejected).toBeNull();
    expect(offer(run, 1)).toBe("not-enabled");
    expect(ends[1]!().rejected).toBeNull();
    expect(offer(run, 1)).toBeNull();
  });

  test("refused, and nothing changed: not the owner, not a boolean, no such runner, a key that takes no job, and what is so already", () => {
    const run = new Run(withDoctor(initial()));
    const keys = Object.values(run.state.runners).filter((r) => !r.can.includes("review")).map((r) => r.id);
    expect(keys).toHaveLength(2); // propose, check
    const refused = (want: string, payload: { runner: number; paused: boolean }, actor?: Actor) => {
      const before = run.state;
      expect(run.send("PauseSet", payload, null, actor).rejected).toBe(want);
      expect(run.state).toBe(before);
    };
    refused("invalid", { runner: 1, paused: true }, "runner:1");
    refused("invalid", { runner: 1, paused: true }, "timer");
    refused("invalid", { runner: 1, paused: "yes" as never });
    refused("invalid", { runner: 1, paused: null as never });
    refused("invalid", { runner: 99, paused: true });
    for (const k of keys) refused("invalid", { runner: k, paused: true });
    refused("not-enabled", { runner: 1, paused: false });
    expect(pause(run, 1, true).rejected).toBeNull();
    const since = run.state.runners[1]!.paused_since;
    refused("not-enabled", { runner: 1, paused: true });
    expect(run.state.runners[1]!.paused_since).toBe(since);
  });
});

describe("lanes and capabilities (#337)", () => {
  const hash = (n: number) => String(n).repeat(64);

  test("a factory ticket's spec_hash is what it was before lanes; another lane is part of the hash", () => {
    const old = createHash("sha256").update("Add a thing\nMake it so.").digest("hex");
    expect(specHash("Add a thing", "Make it so.")).toBe(old);
    const run = new Run();
    const t = run.create();
    expect(run.ticket(t)).toMatchObject({ lane: "factory", spec_hash: old });
    expect(specHash("Add a thing", "Make it so.", "devin")).not.toBe(old);
    expect(Object.values(run.state.runners).every((r) => r.can.join() === "build:factory,review")).toBe(true);
  });

  test("a ticket goes only into a lane some enabled runner may build; changing its lane is an edit", () => {
    const run = new Run();
    const create = (lane: string) => run.send("TicketCreated", { title: "A", body: "b", lane });
    expect(create("devin").rejected).toBe("not-enabled");
    expect(ownerRefusal({ kind: "TicketCreated", payload: { title: "A", body: "b", lane: "devin" } }, null, openLanes(Object.values(run.state.runners)))).toBe("lane");
    expect(create("Devin").rejected).toBe("invalid");
    expect(run.send("TicketCreated", { title: "A", body: "b", lane: null as never }).rejected).toBe("invalid");
    expect(run.send("RunnerRegistered", { name: "devin", token_hash: hash(2), can: ["build:devin"] }).rejected).toBeNull();
    expect(Object.values(run.state.runners).find((r) => r.name === "devin")?.can).toEqual(["build:devin"]);
    expect(create("devin").rejected).toBeNull();
    const t = run.state.next.ticket - 1;
    expect(run.ticket(t)).toMatchObject({ lane: "devin", spec_hash: specHash("A", "b", "devin") });

    // An edit without a lane keeps it; an edit of the lane alone changes the hash.
    expect(run.send("TicketEdited", { ticket: t, version: 1, title: "A", body: "c" }).rejected).toBeNull();
    expect(run.ticket(t)).toMatchObject({ lane: "devin", version: 2, spec_hash: specHash("A", "c", "devin") });
    expect(run.send("TicketEdited", { ticket: t, version: 2, title: "A", body: "c", lane: "devin" }).rejected).toBe("not-enabled");
    expect(run.send("TicketEdited", { ticket: t, version: 2, title: "A", body: "c", lane: "factory" }).rejected).toBeNull();
    expect(run.ticket(t)).toMatchObject({ lane: "factory", version: 3, spec_hash: specHash("A", "c") });

    // Once no enabled runner may build it, the lane is closed.
    const devin = Object.values(run.state.runners).find((r) => r.name === "devin")!.id;
    expect(run.send("RunnerDisabled", { runner: devin }).rejected).toBeNull();
    const e = { kind: "TicketEdited", payload: { ticket: t, version: 3, title: "A", body: "c", lane: "devin" } } as const;
    expect(run.send(e.kind, e.payload).rejected).toBe("not-enabled");
    expect(ownerRefusal(e, run.ticket(t), openLanes(Object.values(run.state.runners)))).toBe("lane");
  });

  test("an idle runner holding only build:devin is refused a factory build and a review (#337)", () => {
    const run = new Run();
    expect(run.send("RunnerRegistered", { name: "devin", token_hash: hash(4), can: ["build:devin"] }).rejected).toBeNull();
    const devin = Object.values(run.state.runners).find((r) => r.name === "devin")!.id;
    const grant = (t: number) => run.send("LeaseGranted", {
      job: run.ticket(t).job_id!, runner: devin, token: run.state.factory.next_token, head_at_lease: run.ticket(t).head_sha, main_sha: run.state.factory.main_sha,
    });
    const build = run.create();
    run.approve(build);
    expect(grant(build).rejected).toBe("not-enabled");
    const review = run.create("B");
    run.approve(review);
    run.lease(review);
    run.push(review, sha("rv"));
    run.ci(review, "pass", [1]);
    expect(run.jobOf(review).kind).toBe("review");
    expect(grant(review).rejected).toBe("not-enabled");
    // The same runner takes a devin build.
    expect(run.send("TicketCreated", { title: "D", body: "b", lane: "devin" }).rejected).toBeNull();
    const d = run.state.next.ticket - 1;
    run.approve(d);
    expect(grant(d).rejected).toBeNull();
  });

  test("capabilities: at least one, each once, each review or build:<lane>", () => {
    const run = new Run();
    for (const can of [[], ["review", "review"], ["build"], ["build:Devin"], ["deploy"]])
      expect(run.send("RunnerRegistered", { name: `x${can.length}`, token_hash: hash(3), can }).rejected).toBe("invalid");
    expect(run.send("RunnerRegistered", { name: "r", token_hash: hash(3), can: ["review"] }).rejected).toBeNull();
  });

  test("propose and check each stand alone in a key, which opens no lane and is refused every job (#406)", () => {
    const run = new Run();
    const register = (name: string, n: number, can?: string[]) => run.send("RunnerRegistered", { name, token_hash: hash(n), ...(can === undefined ? {} : { can }) }).rejected;
    for (const can of [["propose", "check"], ["propose", "review"], ["review", "check"], ["propose", "build:devin"], ["build:factory", "check"], ["propose", "propose"]])
      expect(register("mixed", 3, can)).toBe("invalid");
    const lanes = openLanes(Object.values(run.state.runners));
    expect(register("doctor", 4, ["propose"])).toBeNull();
    expect(register("instinct", 5, ["check"])).toBeNull();
    expect(openLanes(Object.values(run.state.runners))).toEqual(lanes);
    const t = run.create();
    run.approve(t);
    for (const r of Object.values(run.state.runners).filter((x) => x.name === "doctor" || x.name === "instinct")) {
      expect(run.send("LeaseGranted", { job: run.ticket(t).job_id!, runner: r.id, token: run.state.factory.next_token, head_at_lease: null, main_sha: run.state.factory.main_sha }).rejected).toBe("not-enabled");
    }
    // What the log already holds still replays: no `can`, and each mix of today's capabilities.
    for (const [i, can] of [undefined, ["build:factory", "review"], ["review"], ["build:devin", "build:claude", "review"]].entries())
      expect(register(`old-${i}`, 6 + i, can)).toBeNull();
  });
});

describe("a hard ticket (#368)", () => {
  test("a ticket that is not hard hashes as it did before #368, on the default lane and another; a hard one differs", () => {
    // Computed on main before #368.
    expect(specHash("Add a thing", "Make it so.")).toBe("fb27083c3e6e53735b65742914c03234b644f767b5ad3ba49fc65fe1bac21601");
    expect(specHash("Add a thing", "Make it so.", "devin")).toBe("b42486b07c7f622bb72c8f74153f5a07fa0c63f91f702793fb12057a84b9c869");
    expect(specHash("Add a thing", "Make it so.", "factory", true)).toBe(createHash("sha256").update('["Add a thing","Make it so.","factory","hard"]').digest("hex"));
    expect(specHash("Add a thing", "Make it so.", "devin", true)).not.toBe(specHash("Add a thing", "Make it so.", "devin"));
    const run = new Run();
    expect(run.ticket(run.create())).toMatchObject({ hard: false, spec_hash: specHash("Add a thing", "Make it so.") });
    expect(run.send("TicketCreated", { title: "A", body: "b", hard: true }).rejected).toBeNull();
    expect(run.ticket(run.state.next.ticket - 1)).toMatchObject({ hard: true, spec_hash: specHash("A", "b", "factory", true) });
    expect(run.send("TicketCreated", { title: "A", body: "b", hard: "yes" as never }).rejected).toBe("invalid");
  });

  test("flipping hard alone is an edit: the ticket holds and needs a new approval; an edit that changes nothing is refused", () => {
    const run = new Run();
    const t = run.create();
    const old = run.ticket(t).spec_hash;
    run.approve(t);
    expect(run.ticket(t).phase).toBe("build");
    const lanes = () => openLanes(Object.values(run.state.runners));
    const same = { kind: "TicketEdited", payload: { ticket: t, version: 1, title: "Add a thing", body: "Make it so.", hard: false } } as const;
    expect(run.send(same.kind, same.payload).rejected).toBe("not-enabled");
    expect(ownerRefusal(same, run.ticket(t), lanes())).toBe("unchanged");

    expect(run.send("TicketEdited", { ticket: t, version: 1, title: "Add a thing", body: "Make it so.", hard: true }).actions).toEqual(["Edit", "Cancel"]);
    expect(run.ticket(t)).toMatchObject({ phase: "hold", hard: true, approved_hash: null, version: 2, spec_hash: specHash("Add a thing", "Make it so.", "factory", true) });
    // An edit without hard keeps it, so the same text is unchanged.
    const kept = { kind: "TicketEdited", payload: { ticket: t, version: 2, title: "Add a thing", body: "Make it so." } } as const;
    expect(run.send(kept.kind, kept.payload).rejected).toBe("not-enabled");
    expect(ownerRefusal(kept, run.ticket(t), lanes())).toBe("unchanged");
    const stale = { kind: "Approved", payload: { ticket: t, spec_hash: old } } as const;
    expect(run.send(stale.kind, stale.payload).rejected).toBe("not-enabled");
    expect(ownerRefusal(stale, run.ticket(t), lanes())).toBe("hash");
    expect(run.approve(t).actions).toEqual(["Approve"]);

    // Clearing it is an edit too, back to the old hash.
    expect(run.send("TicketEdited", { ticket: t, version: 2, title: "Add a thing", body: "Make it so.", hard: false }).actions).toEqual(["Edit", "Cancel"]);
    expect(run.ticket(t)).toMatchObject({ phase: "hold", hard: false, spec_hash: old });
    expect(run.send("TicketEdited", { ticket: t, version: 3, title: "Add a thing", body: "Make it so.", hard: 1 as never }).rejected).toBe("invalid");
  });

  test("flipping hard while a merge call is out is refused as merging, not unchanged", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    run.lease(t);
    run.review(t, "approve");
    run.send("PrObserved", run.read(t));
    expect(run.ticket(t)).toMatchObject({ phase: "merging", hard: false });
    const flip = { kind: "TicketEdited", payload: { ticket: t, version: 1, title: "Add a thing", body: "Make it so.", hard: true } } as const;
    expect(run.send(flip.kind, flip.payload).rejected).toBe("not-enabled");
    expect(ownerRefusal(flip, run.ticket(t), openLanes(Object.values(run.state.runners)))).toBe("merging");
    expect(run.ticket(t)).toMatchObject({ phase: "merging", hard: false, version: 1 });
  });

  test("a build job's and a review job's inputs carry the ticket's hard", () => {
    const run = new Run();
    const plain = run.create();
    expect(run.send("TicketCreated", { title: "H", body: "b", hard: true }).rejected).toBeNull();
    const hard = run.state.next.ticket - 1;
    for (const [t, want] of [[plain, false], [hard, true]] as const) {
      run.approve(t);
      expect(run.jobOf(t)).toMatchObject({ kind: "build", inputs: { ticket: { id: t, hard: want } } });
      run.lease(t);
      run.push(t, sha(`h${t}`));
      run.ci(t, "pass", [t]);
      expect(run.jobOf(t)).toMatchObject({ kind: "review", inputs: { ticket: { id: t, hard: want } } });
    }
  });
});

describe("two seats", () => {
  const both = ["claude", "instinct"] as const;
  // A ticket whose two reviews are queued.
  function atReview() {
    const s = initial();
    const run = new Run({ ...s, factory: { ...s.factory, seats: both } });
    const t = run.create();
    run.toReview(t);
    const of = (seat: string) => Object.values(run.state.jobs).findLast((j) => j.ticket_id === t && j.seat === seat)!;
    return { run, t, of };
  }
  const OTHER = sha("other");
  const push = (run: Run, t: TicketId) => run.send("PrObserved", run.read(t, { head_sha: OTHER, ci: { sha: OTHER, state: "pending", runs: [] } }));

  test("CI passing asks both in one event; one approval leaves the ticket in review, for the other", () => {
    const { run, t, of } = atReview();
    expect(of("claude").created_seq).toBe(of("instinct").created_seq);
    expect(run.ticket(t)).toMatchObject({ rev_open: both, rev_fresh: both, job_id: of("claude").id });
    run.lease(t);
    expect(run.review(t, "approve").actions).toEqual(["Deliver", "ReviewApprove"]);
    expect(run.ticket(t)).toMatchObject({ phase: "review", rev_yes: ["claude"], rev_open: ["instinct"], job_id: of("instinct").id });
  });
  test("changes ends the other job and starts one build", () => {
    const { run, t, of } = atReview();
    run.lease(t);
    expect(run.review(t, "changes").actions).toEqual(["Deliver", "ReviewChanges", "Cancel"]);
    expect(of("instinct")).toMatchObject({ state: "parked", park_reason: "cancelled" });
    expect(run.ticket(t)).toMatchObject({ phase: "build", work_used: 1, rev_open: [], rev_fresh: [] });
    expect(run.jobOf(t)).toMatchObject({ kind: "build", seat: null });
  });
  test("a failed run asks its own seat again, in its place, and leaves the other's job", () => {
    const { run, t, of } = atReview();
    const [claude, instinct] = [of("claude"), of("instinct")];
    const token = run.lease(t);
    run.send("LeaseExpired", { job: claude.id, token });
    expect(of("claude")).toMatchObject({ id: claude.id, state: "queued", created_seq: claude.created_seq });
    expect(of("instinct")).toEqual(instinct);
    expect(run.ticket(t)).toMatchObject({ env_used: 1, rev_open: both });
  });
  test("an expired lease asks the outside seat again after Claude approves", () => {
    const { run, t, of } = atReview();
    run.lease(t);
    run.review(t, "approve");
    expect(run.send("RunnerRegistered", { name: "instinct", token_hash: "7".repeat(64), can: ["review:instinct"] }).rejected).toBeNull();
    const runner = run.state.next.runner - 1;
    const job = of("instinct");
    const token = run.lease(t, runner);
    expect(run.job(job.id)).toMatchObject({ state: "leased", runner_id: runner });

    expect(run.send("LeaseExpired", { job: job.id, token }).actions).toEqual(["Expire", "ReviewEnvFail"]);
    expect(run.ticket(t)).toMatchObject({
      phase: "review", rev_yes: ["claude"], rev_open: ["instinct"], rev_fresh: ["instinct"], env_used: 1, job_id: job.id,
    });
    expect(of("instinct")).toMatchObject({ id: job.id, state: "queued", created_seq: job.created_seq });
  });
  test("a push voids an approval; the seat outside, alone and stale, is called off and CI asked", () => {
    const { run, t, of } = atReview();
    run.lease(t);
    run.review(t, "approve");
    expect(push(run, t).actions).toEqual(["OtherPush", "ReviewMoved", "Cancel"]);
    expect(run.ticket(t)).toMatchObject({ phase: "ci", rev_yes: [], rev_open: [], job_id: null });
    expect(of("instinct").state).toBe("parked");
  });
  test("a failed run on a moved head asks a seat whose approval the push voided", () => {
    const s = initial();
    const run = new Run({ ...s, factory: { ...s.factory, seats: both } });
    const t = run.create();
    run.toReview(t);
    const token = run.lease(t);
    // As if the other seat had approved and a push had then voided it, while this run was out: no event says so yet.
    const j = Object.values(run.state.jobs).find((x) => x.seat === "instinct")!;
    const state = { ...run.state, tickets: { ...run.state.tickets, [t]: { ...run.ticket(t), rev_open: ["claude"], rev_fresh: [], rev_yes: [] } as const },
      jobs: { ...run.state.jobs, [j.id]: { ...j, state: "succeeded", outcome: "approve", settled_seq: run.seq } } } as State;
    const r = step(state, { seq: run.seq + 1, ts: run.ts, actor: "timer", ticket_id: null, kind: "LeaseExpired", payload: { job: run.ticket(t).job_id!, token } });
    expect(r.state.tickets[t]).toMatchObject({ phase: "review", rev_open: both, rev_fresh: both });
    expect(Object.values(r.state.jobs).filter((x) => x.seat === "instinct").map((x) => x.state)).toEqual(["succeeded", "queued"]);
  });
  test("a stop cancels both; no factory runner may take the other seat's job", () => {
    const { run, t, of } = atReview();
    expect([needs(of("claude"), run.ticket(t)), needs(of("instinct"), run.ticket(t))]).toEqual(["review", "review:instinct"]);
    expect(run.send("Stopped", { ticket: t }).actions).toEqual(["Stop", "Cancel", "Cancel"]);
    expect(run.ticket(t)).toMatchObject({ phase: "hold", job_id: null, rev_open: [] });
  });
});

describe("a review is never given to the runner that built its head (T280)", () => {
  // The review queued for `t`, offered to `runner`: the refusal, or null when it is granted.
  const offer = (run: Run, t: TicketId, runner: number) => {
    run.lease(t, runner);
    return run.last!.rejected;
  };
  const changes = (run: Run, t: TicketId, reviewer: number) => {
    expect(offer(run, t, reviewer)).toBeNull();
    expect(run.review(t, "changes").actions).toEqual(["Deliver", "ReviewChanges"]);
  };

  test("the builder is refused its own head's review, and another runner takes it", () => {
    const run = new Run();
    const t = run.create();
    expect(run.ticket(t).built_by).toBeNull();
    run.toReview(t);
    expect(run.ticket(t)).toMatchObject({ phase: "review", built_by: 1 });
    const before = run.state;
    expect(offer(run, t, 1)).toBe("not-enabled");
    expect(run.state).toBe(before);
    expect(offer(run, t, 2)).toBeNull();
    expect(run.jobOf(t)).toMatchObject({ state: "leased", runner_id: 2 });
    const r = (id: number) => run.state.runners[id]!;
    expect([ownWork(r(1), run.jobOf(t), run.ticket(t)), mayTake(r(1), run.jobOf(t), run.ticket(t)), mayTake(r(2), run.jobOf(t), run.ticket(t))]).toEqual([true, false, true]);
  });

  test("the builder may still build: a rework of its own change, and the rework's runner is the builder after it", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    changes(run, t, 2);
    expect(offer(run, t, 1)).toBeNull(); // a build, of the head runner 1 built
    expect(run.push(t, sha("rework-1")).actions).toEqual(["Deliver", "BuildPush"]);
    expect(run.ticket(t).built_by).toBe(1);
    run.ci(t, "pass", [2]);
    changes(run, t, 2);
    expect(offer(run, t, 2)).toBeNull();
    run.push(t, sha("rework-2"));
    expect(run.ticket(t).built_by).toBe(2);
    run.ci(t, "pass", [3]);
    expect(offer(run, t, 2)).toBe("not-enabled");
    expect(offer(run, t, 1)).toBeNull();
  });

  test("a build of another lane: its runner built the head", () => {
    const run = new Run();
    expect(run.send("RunnerRegistered", { name: "devin", token_hash: "7".repeat(64), can: ["build:devin", "review"] }).rejected).toBeNull();
    const devin = run.state.next.runner - 1;
    expect(run.send("TicketCreated", { title: "A", body: "b", lane: "devin" }).rejected).toBeNull();
    const t = run.state.next.ticket - 1;
    run.approve(t);
    expect(offer(run, t, devin)).toBeNull();
    run.push(t, sha("devin"));
    run.ci(t, "pass", [1]);
    expect(run.ticket(t)).toMatchObject({ phase: "review", built_by: devin });
    expect(offer(run, t, devin)).toBe("not-enabled");
    expect(offer(run, t, 1)).toBeNull();
  });

  test("a build that pushes nothing leaves the builder as it was", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    changes(run, t, 2);
    expect(offer(run, t, 2)).toBeNull();
    const j = run.jobOf(t);
    expect(run.send("JobReported", {
      job: j.id, token: j.token!, runner: 2, result: { pushed: null, pr_number: 50 + t, failed_step: null, note: null, usage: null, leak: false }, observation: null, diff: null,
    }).actions).toEqual(["Deliver", "BuildNoChange", "CiPass"]); // CI passed on the head already
    expect(run.ticket(t)).toMatchObject({ phase: "review", built_by: 1 });
    expect(offer(run, t, 1)).toBe("not-enabled");
  });

  // Two tickets reviewed by runner 2; `a` merges, and `b`, built by runner 1, is behind main at the front.
  function behind() {
    const run = new Run();
    const a = run.create("A");
    const b = run.create("B");
    for (const x of [a, b]) {
      run.toReview(x);
      run.lease(x);
      run.review(x, "approve");
    }
    run.send("PrObserved", run.read(a));
    run.send("MergeAnswered", { ticket: a, outcome: "merged", merge_sha: sha("m1"), observation: null });
    expect(kinds(run.send("PrObserved", run.read(b, { behind_by: 1, main_sha: sha("m1") })))).toEqual(["UpdateBranch"]);
    expect(run.ticket(b)).toMatchObject({ phase: "merge", built_by: 1 });
    return { run, b };
  }
  const h2 = sha("h2");
  const updated = (run: Run, b: TicketId, over: Partial<Observation> = {}) =>
    run.send("BranchAnswered", { ticket: b, outcome: "updated", sha: h2, observation: run.read(b, { head_sha: h2, behind_by: 0, main_sha: sha("m1"), ci: { sha: h2, state: "pending", runs: [] }, ...over }) });

  test("the factory's own merge of main keeps the builder, with the diff kept and with it changed", () => {
    const kept = behind();
    expect(updated(kept.run, kept.b).actions).toEqual(["UpdateBranch"]);
    expect(kept.run.ticket(kept.b)).toMatchObject({ head_sha: h2, built_by: 1 });

    const moved = behind();
    expect(updated(moved.run, moved.b, { diff_fp: fp("merged") }).actions).toContain("OtherPush");
    expect(moved.run.ticket(moved.b)).toMatchObject({ head_sha: h2, rev_yes: [], built_by: 1 });
    moved.run.ci(moved.b, "pass", [9]);
    expect(moved.run.ticket(moved.b).phase).toBe("review");
    expect(offer(moved.run, moved.b, 1)).toBe("not-enabled");
  });

  // T398: a head that may be the factory's own merge of main (`own_update`) keeps the builder; a named runner wins.
  // CI passes on the new head; whether runner 1, the builder before it, is refused its review.
  const refused = (run: Run, t: TicketId): boolean => {
    run.ci(t, "pass", [9]);
    expect(run.ticket(t).phase).toBe("review");
    return offer(run, t, 1) === "not-enabled";
  };

  test.each([true, false])("an update given up on, whose reading shows another head: with own_update %s, the builder kept or nobody", (own) => {
    const { run, b } = behind();
    expect(run.send("BranchAnswered", {
      ticket: b, outcome: "error", sha: null, ...(own ? { own_update: true as const } : {}),
      observation: run.read(b, { head_sha: h2, diff_fp: fp("merged"), behind_by: 0, main_sha: sha("m1"), ci: { sha: h2, state: "pending", runs: [] } }),
    }).actions).toContain("OtherPush");
    expect(run.ticket(b)).toMatchObject({ head_sha: h2, built_by: own ? 1 : null });
    expect(refused(run, b)).toBe(own);
  });

  test.each([
    ["own_update", { own_update: true }, 1],
    ["own_update and a named runner: the named one", { own_update: true, reviewer: 2 }, 2],
    ["neither", {}, null],
  ] as const)("a reading of another head with %s", (_, word, builder) => {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    expect(run.ticket(t).built_by).toBe(1);
    expect(run.send("PrObserved", { ...run.read(t, { head_sha: h2, diff_fp: fp("merged"), ci: { sha: h2, state: "pending", runs: [] } }), ...word }).actions).toContain("OtherPush");
    expect(run.ticket(t)).toMatchObject({ head_sha: h2, built_by: builder });
    expect(refused(run, t)).toBe(builder === 1);
  });

  test("the conflict's build: its runner built the head", () => {
    const { run, b } = behind();
    expect(run.send("BranchAnswered", { ticket: b, outcome: "conflict", sha: null, observation: run.read(b, { behind_by: 1, main_sha: sha("m1") }) }).actions).toContain("UpdateBranch");
    expect(run.jobOf(b)).toMatchObject({ kind: "build", cause: "conflict" });
    expect(offer(run, b, 2)).toBeNull();
    run.push(b, sha("resolved"));
    expect(run.ticket(b).built_by).toBe(2);
  });

  test("another push from outside is nobody's, and nobody is refused", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    const theirs = sha("theirs");
    expect(run.send("PrObserved", run.read(t, { head_sha: theirs, diff_fp: fp("theirs"), ci: { sha: theirs, state: "pending", runs: [] } })).actions).toContain("OtherPush");
    expect(run.ticket(t).built_by).toBeNull();
    run.ci(t, "pass", [2]);
    expect(offer(run, t, 1)).toBeNull();

    // A branch update GitHub answers with another head than its own: someone pushed in between.
    const { run: r2, b } = behind();
    expect(updated(r2, b, { head_sha: sha("theirs"), diff_fp: fp("theirs") }).actions).toContain("OtherPush");
    expect(r2.ticket(b)).toMatchObject({ head_sha: sha("theirs"), built_by: null });
  });

  // A rework by runner 2 whose push GitHub shows before the runner's report of it: a reading, so nobody's.
  function seenFirst() {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    changes(run, t, 2);
    expect(offer(run, t, 2)).toBeNull();
    const rework = sha("rework");
    expect(run.send("PrObserved", run.read(t, { head_sha: rework, diff_fp: fp(rework), ci: { sha: rework, state: "pending", runs: [] } })).actions).toContain("OtherPush");
    expect(run.ticket(t)).toMatchObject({ head_sha: rework, built_by: null });
    return { run, t, rework };
  }

  test("a rework seen by a reading first, then reported: its runner built the head", () => {
    const { run, t, rework } = seenFirst();
    expect(run.push(t, rework).actions).toEqual(["Deliver", "BuildNoChange"]);
    expect(run.ticket(t)).toMatchObject({ head_sha: rework, built_by: 2 });
    run.ci(t, "pass", [2]);
    expect(run.ticket(t).phase).toBe("review");
    expect(offer(run, t, 2)).toBe("not-enabled");
    expect(offer(run, t, 1)).toBeNull();
  });

  test("someone else's push seen in between, and the report's own reading shows the build's head: its runner built it", () => {
    const { run, t, rework } = seenFirst();
    const theirs = sha("theirs");
    expect(run.send("PrObserved", run.read(t, { head_sha: theirs, diff_fp: fp(theirs), ci: { sha: theirs, state: "pending", runs: [] } })).actions).toContain("OtherPush");
    expect(run.push(t, rework).actions).toContain("OtherPush");
    expect(run.ticket(t)).toMatchObject({ head_sha: rework, built_by: 2 });
    run.ci(t, "pass", [2]);
    expect(run.ticket(t).phase).toBe("review");
    expect(offer(run, t, 2)).toBe("not-enabled");
  });

  test("a report whose head is not the ticket's leaves the builder null", () => {
    const { run, t, rework } = seenFirst();
    const theirs = sha("theirs");
    run.push(t, rework, { head_sha: theirs, diff_fp: fp(theirs), ci: { sha: theirs, state: "pending", runs: [] } });
    expect(run.last!.rejected).toBeNull();
    expect(run.ticket(t)).toMatchObject({ head_sha: theirs, built_by: null });
  });

  test("a closed pull request built afresh: nobody built the head until the new build pushes", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    run.send("PrObserved", run.read(t, { state: "closed" }));
    expect(run.ticket(t)).toMatchObject({ phase: "parked", built_by: 1 });
    run.approve(t);
    expect(run.ticket(t)).toMatchObject({ phase: "build", head_sha: null, built_by: null });
    expect(offer(run, t, 2)).toBeNull();
    run.push(t, sha("afresh"));
    expect(run.ticket(t).built_by).toBe(2);
  });

  // T300: a push seen while runner 2 reviews may be runner 2's own.
  test("a reading that names the runner reviewing: it is refused the new head, and its approval of the old one counts for nothing", () => {
    const run = new Run();
    const t = run.create();
    run.toReview(t);
    expect(offer(run, t, 2)).toBeNull();
    const theirs = sha("theirs");
    const moved = { ...run.read(t, { head_sha: theirs, diff_fp: fp(theirs), ci: { sha: theirs, state: "pending", runs: [] } }), reviewer: 2 };
    expect(run.send("PrObserved", moved).actions).toContain("OtherPush");
    expect(run.ticket(t)).toMatchObject({ head_sha: theirs, built_by: 2 });
    run.review(t, "approve");
    expect(run.ticket(t)).toMatchObject({ phase: "ci", rev_yes: [], slot: false });
    run.ci(t, "pass", [2]);
    expect(run.ticket(t)).toMatchObject({ phase: "review", rev_yes: [] });
    expect(offer(run, t, 2)).toBe("not-enabled");
    expect(offer(run, t, 1)).toBeNull();

    // The next push, read with nobody named, is nobody's.
    const next = sha("next");
    expect(run.send("PrObserved", run.read(t, { head_sha: next, diff_fp: fp(next), ci: { sha: next, state: "pending", runs: [] } })).actions).toContain("OtherPush");
    expect(run.ticket(t)).toMatchObject({ head_sha: next, built_by: null });
  });

  test("the seat outside beside it: its job is not refused for who built the head", () => {
    const s = initial();
    const run = new Run({ ...s, factory: { ...s.factory, seats: ["claude", "instinct"] } });
    expect(run.send("RunnerRegistered", { name: "instinct", token_hash: "7".repeat(64), can: ["review:instinct"] }).rejected).toBeNull();
    const key = run.state.next.runner - 1;
    const t = run.create();
    run.toReview(t);
    const of = (seat: string) => Object.values(run.state.jobs).findLast((j) => j.ticket_id === t && j.seat === seat)!;
    expect(run.ticket(t).built_by).toBe(1);
    expect([ownWork({ id: 1 }, of("claude"), run.ticket(t)), ownWork({ id: 1 }, of("instinct"), run.ticket(t))]).toEqual([true, false]);
    // Had the key built the head, it would still answer for its seat: no event can make it so, for such a key builds nothing.
    const built = { ...run.ticket(t), built_by: key };
    expect([mayTake(run.state.runners[key]!, of("instinct"), built), mayTake({ id: key, can: ["review"] }, of("claude"), built)]).toEqual([true, false]);
    const r = run.send("SeatReported", { runner: key, job: of("instinct").id, head: run.ticket(t).head_sha!, verdict: "approve", findings: [], diff: null }, null, `runner:${key}`);
    expect(r).toMatchObject({ rejected: null, actions: ["Lease", "Deliver", "ReviewApprove"] });
    expect(offer(run, t, 1)).toBe("not-enabled");
    expect(offer(run, t, 2)).toBeNull();
  });
});

describe("the owner sets the seats required (T204)", () => {
  const both = ["claude", "instinct"] as const;
  const hash = (n: number) => String(n).repeat(64);
  // The key that answers for the seat outside.
  function keyed(run: Run): number {
    expect(run.send("RunnerRegistered", { name: "instinct", token_hash: hash(7), can: ["review:instinct"] }).rejected).toBeNull();
    return run.state.next.runner - 1;
  }
  const set = (run: Run, seats: readonly string[]) => run.send("SeatsSet", { seats: seats as T.Seat[] });
  const jobsOf = (run: Run, t: TicketId, seat: string) => Object.values(run.state.jobs).filter((j) => j.ticket_id === t && j.seat === seat);
  const live = (run: Run, t: TicketId) => Object.values(run.state.jobs).filter((j) => j.ticket_id === t && (j.state === "queued" || j.state === "leased"));
  function withBoth() {
    const s = initial();
    return new Run({ ...s, factory: { ...s.factory, seats: both } });
  }

  test("instinct turned on: a ticket in each of build, ci, review, owner, queued and merge waits for its approval", () => {
    const run = new Run();
    const key = keyed(run);
    const [b, c, r, o, q, m] = [1, 2, 3, 4, 5, 6].map((i) => run.create(`T${i}`)) as [TicketId, TicketId, TicketId, TicketId, TicketId, TicketId];
    for (const t of [m, q]) {
      run.toReview(t);
      run.lease(t);
      run.review(t, "approve");
    }
    run.approve(o);
    run.lease(o);
    run.push(o, sha("o"), { owner_lane: true });
    run.ci(o, "pass", [4]);
    run.lease(o);
    run.review(o, "approve");
    run.toReview(r);
    run.approve(c);
    run.lease(c);
    run.push(c, sha("c"));
    run.approve(b);
    expect([b, c, r, o, q, m].map((t) => run.ticket(t!).phase)).toEqual(["build", "ci", "review", "owner", "queued", "merge"]);
    const claude = run.jobOf(r);

    const res = set(run, both);
    expect(res.rejected).toBeNull();
    expect(res.actions).toEqual(["SetSeats", "SetSeats", "SetSeats", "SetSeats", "SetSeats", "SetSeats", "NeedReview", "NeedReview"]);
    expect(res.trace.flatMap((s) => s.spec === "Ticket" && s.action === "SetSeats" ? [s.ticket] : [])).toEqual([b, c, r, o, q, m]);
    expect(run.state.factory.seats).toEqual(both);
    expect(kinds(res)).not.toContain("MergePr");
    // The one in review is asked again at once, for the new seat; its own job goes on.
    expect(run.ticket(r)).toMatchObject({ phase: "review", rev_open: both, rev_fresh: both, job_id: claude.id });
    expect(jobsOf(run, r, "instinct")).toMatchObject([{ state: "queued", created_seq: run.seq }]);
    expect(run.job(claude.id)).toEqual(claude);
    // The first in line goes back for that review alone, and gives up the slot; so does the one behind it.
    for (const t of [m, q]) {
      expect(run.ticket(t!)).toMatchObject({ phase: "review", slot: false, rev_yes: ["claude"], rev_open: ["instinct"] });
      expect(live(run, t!).map((j) => j.seat)).toEqual(["instinct"]);
    }
    expect([b, c, o].map((t) => run.ticket(t!).phase)).toEqual(["build", "ci", "owner"]);

    // The others meet the new seat when they come to a review.
    const approval = { state: "approved" as const, id: "1", present: "1", on_head: true };
    expect(run.send("PrObserved", run.read(o, { owner_review: approval })).actions).toEqual(["OwnerApprove", "FromOwner", "NeedReview"]);
    expect(run.ticket(o)).toMatchObject({ phase: "review", rev_open: ["instinct"] });
    expect(run.ci(c, "pass", [2]).actions).toEqual(["CIDone", "CiPass"]);
    expect(run.ticket(c)).toMatchObject({ phase: "review", rev_open: both });
    run.lease(b);
    run.push(b, sha("b"));
    run.ci(b, "pass", [1]);
    expect(run.ticket(b)).toMatchObject({ phase: "review", rev_open: both });
    expect(Object.values(run.state.tickets).filter((t) => t.phase === "merging" || t.phase === "merged")).toEqual([]);

    // The seat's approval is what lets one go on.
    run.lease(m, key);
    expect(run.review(m, "approve").actions).toEqual(["Deliver", "ReviewApprove", "SlotGrant"]);
    expect(run.ticket(m)).toMatchObject({ phase: "merge", rev_yes: both });
    expect(run.send("PrObserved", run.read(m)).actions).toEqual(["RequestMerge"]);
  });

  test("turned off while a ticket waits only for it: the ticket is in line in the same event, and the job is cancelled", () => {
    const run = withBoth();
    const t = run.create();
    run.toReview(t);
    run.lease(t);
    run.review(t, "approve");
    const [job] = jobsOf(run, t, "instinct");
    expect(run.ticket(t)).toMatchObject({ phase: "review", rev_open: ["instinct"], job_id: job!.id });
    const res = set(run, ["claude"]);
    expect(res.actions).toEqual(["SetSeats", "Cancel", "SlotGrant"]);
    expect(run.state.factory.seats).toEqual(["claude"]);
    expect(run.ticket(t)).toMatchObject({ phase: "merge", slot: true, rev_open: [], rev_yes: ["claude"], job_id: null });
    expect(run.job(job!.id)).toMatchObject({ state: "parked", park_reason: "cancelled", settled_seq: run.seq });
  });

  test("turned off while Claude's review also runs: that one goes on", () => {
    const run = withBoth();
    const t = run.create();
    run.toReview(t);
    const token = run.lease(t);
    const claude = run.jobOf(t);
    const [instinct] = jobsOf(run, t, "instinct");
    expect(set(run, ["claude"]).actions).toEqual(["SetSeats", "Cancel"]);
    expect(run.ticket(t)).toMatchObject({ phase: "review", rev_open: ["claude"], rev_fresh: ["claude"], job_id: claude.id });
    expect(run.job(claude.id)).toMatchObject({ state: "leased", token });
    expect(run.job(instinct!.id)).toMatchObject({ state: "parked", park_reason: "cancelled" });
    expect(run.review(t, "approve").actions).toEqual(["Deliver", "ReviewApprove", "SlotGrant"]);
  });

  test("waitingOn (T206): the seat outside alone is reviewer:outside; beside Claude's job, whichever is older, it is that job's", () => {
    const seen = [initial().runners[1]!];
    // Claude's job made first, the seat outside turned on later.
    const first = new Run();
    keyed(first);
    const a = first.create();
    first.toReview(a);
    const claude = first.jobOf(a);
    set(first, both);
    expect(jobsOf(first, a, "instinct")[0]!.created_seq).toBeGreaterThan(claude.created_seq);
    expect(first.ticket(a)).toMatchObject({ phase: "review", rev_open: both, job_id: claude.id });
    expect(waitingOn(first.ticket(a), first.state.factory, claude, [])).toEqual({ on: "runner:none-online", detail: null });
    expect(waitingOn(first.ticket(a), first.state.factory, claude, seen)).toEqual({ on: "runner:busy", detail: null });
    first.lease(a);
    expect(waitingOn(first.ticket(a), first.state.factory, first.job(claude.id), seen)).toEqual({ on: "job:running", detail: null });
    // Claude approves: the seat outside is alone.
    first.review(a, "approve");
    const [outside] = jobsOf(first, a, "instinct");
    expect(first.ticket(a)).toMatchObject({ phase: "review", rev_open: ["instinct"], job_id: outside!.id });
    expect(waitingOn(first.ticket(a), first.state.factory, outside!, seen)).toEqual({ on: "reviewer:outside", detail: "instinct" });
    // No halt gates the reviewer outside: SeatReported is taken by a halted factory.
    expect(first.send("Halted", { reason: "owner", note: null }).rejected).toBeNull();
    expect(waitingOn(first.ticket(a), first.state.factory, outside!, seen)).toEqual({ on: "reviewer:outside", detail: "instinct" });

    // The seat outside's job made first, Claude turned on later.
    const run = new Run();
    keyed(run);
    expect(set(run, ["instinct"]).rejected).toBeNull();
    const b = run.create();
    run.approve(b);
    run.lease(b);
    run.push(b, sha("b"));
    run.ci(b, "pass", [1]);
    const [early] = jobsOf(run, b, "instinct");
    expect(run.ticket(b)).toMatchObject({ phase: "review", rev_open: ["instinct"], job_id: early!.id });
    expect(waitingOn(run.ticket(b), run.state.factory, early!, seen)).toEqual({ on: "reviewer:outside", detail: "instinct" });
    set(run, both);
    const [late] = jobsOf(run, b, "claude");
    expect(late!.created_seq).toBeGreaterThan(early!.created_seq);
    expect(run.ticket(b)).toMatchObject({ phase: "review", rev_open: both, job_id: early!.id });
    expect(waitingOn(run.ticket(b), run.state.factory, late!, [])).toEqual({ on: "runner:none-online", detail: null });
    expect(waitingOn(run.ticket(b), run.state.factory, late!, seen)).toEqual({ on: "runner:busy", detail: null });

    // Claude's job alone, as before the seats.
    const one = new Run();
    const c = one.create();
    one.toReview(c);
    expect(waitingOn(one.ticket(c), one.state.factory, one.jobOf(c), seen)).toEqual({ on: "runner:busy", detail: null });
  });

  test("instinct alone: Claude's job is cancelled, the seat outside is asked, and its approval is enough", () => {
    const run = new Run();
    const key = keyed(run);
    const t = run.create();
    run.toReview(t);
    const claude = run.jobOf(t);
    expect(set(run, ["instinct"]).actions).toEqual(["SetSeats", "Cancel"]);
    expect(run.state.factory.seats).toEqual(["instinct"]);
    expect(run.job(claude.id)).toMatchObject({ state: "parked", park_reason: "cancelled" });
    expect(run.ticket(t)).toMatchObject({ phase: "review", rev_open: ["instinct"], rev_fresh: ["instinct"] });
    expect(run.jobOf(t)).toMatchObject({ seat: "instinct", state: "queued" });
    run.lease(t, key);
    expect(run.review(t, "approve").actions).toEqual(["Deliver", "ReviewApprove", "SlotGrant"]);
    expect(run.ticket(t)).toMatchObject({ phase: "merge", rev_yes: ["instinct"] });
  });

  test("each refusal, with its reason", () => {
    const run = new Run();
    const refused = (seats: unknown, actor: Actor = "owner:leo") => run.send("SeatsSet", { seats: seats as T.Seat[] }, null, actor).rejected;
    expect(refused(both, "runner:1")).toBe("invalid");
    expect(refused(both, "server")).toBe("invalid");
    for (const seats of [["instinct", "claude"], [], ["claude", "claude"], ["bogus"], "claude", null, undefined]) expect(refused(seats)).toBe("invalid");

    expect(refused(["claude"])).toBe("not-enabled");
    expect(seatsRefusal(run.state, ["claude"])).toBe("already");
    for (const seats of [both, ["instinct"] as const]) {
      expect(refused(seats)).toBe("not-enabled");
      expect(seatsRefusal(run.state, seats)).toBe("no-key");
    }
    // A disabled key answers for nothing.
    const key = keyed(run);
    expect(run.send("RunnerDisabled", { runner: key }).rejected).toBeNull();
    expect(seatsRefusal(run.state, both)).toBe("no-key");
    keyed2(run);
    expect(seatsRefusal(run.state, both)).toBeNull();

    // A merge call is out: the setting waits for its answer.
    const t = run.create();
    run.toReview(t);
    run.lease(t);
    run.review(t, "approve");
    run.send("PrObserved", run.read(t));
    expect(run.ticket(t).phase).toBe("merging");
    expect(refused(both)).toBe("not-enabled");
    expect(seatsRefusal(run.state, both)).toBe("merging");
    expect(run.send("MergeAnswered", { ticket: t, outcome: "merged", merge_sha: sha("merged"), observation: null }).rejected).toBeNull();
    expect(refused(both)).toBeNull();
    expect(run.state.factory.seats).toEqual(both);
  });
  function keyed2(run: Run): void {
    expect(run.send("RunnerRegistered", { name: "instinct-2", token_hash: hash(8), can: ["review:instinct"] }).rejected).toBeNull();
  }

  test("a halted factory takes the setting, and so does one with no ticket at work", () => {
    const idle = new Run();
    keyed(idle);
    const res = set(idle, both);
    expect(res).toMatchObject({ rejected: null, actions: [] });
    expect(idle.state.factory.seats).toEqual(both);

    const run = new Run();
    keyed(run);
    const t = run.create();
    run.toReview(t);
    run.send("Halted", { reason: "owner", note: null });
    expect(set(run, both).actions).toEqual(["SetSeats"]);
    expect(run.state.factory).toMatchObject({ seats: both, halted: true, halt_reason: "owner" });
    expect(run.ticket(t)).toMatchObject({ phase: "review", rev_open: both });
  });

  test("review:instinct stands alone in a key and takes no job; review is still the seat claude", () => {
    const run = new Run();
    for (const can of [["review:instinct", "review"], ["review:instinct", "build:factory"], ["review:instinct", "check"], ["review:claude"], ["review:other"]])
      expect(run.send("RunnerRegistered", { name: "x", token_hash: hash(3), can }).rejected).toBe("invalid");
    expect(mixedCan(["review:instinct"])).toBe(false);
    expect(takesJobs({ can: ["review:instinct"] })).toBe(false);
    expect(takesJobs({ can: ["review"] })).toBe(true);
    keyed(run);
    expect(needs({ kind: "review", seat: "claude" }, { lane: "factory" })).toBe("review");
  });

  test("a fresh start's seats: as its event names them, absent meaning claude alone", () => {
    const start = (seats?: unknown) => step(initial(0), {
      seq: 1, ts: 1, actor: "owner:leo", ticket_id: null, kind: "HistoryStarted",
      payload: {
        archive: "a", export_prefix: "p", previous: { last_seq: 9, tickets: 0 }, next: { ticket: 1, job: 1, effect: 1, fault: 1, token: 1 }, runners: [],
        ...(seats === undefined ? {} : { seats: seats as T.Seat[] }),
      },
    });
    expect(start(both).state.factory).toMatchObject({ seats: both, halted: true });
    expect(start(["instinct"]).state.factory.seats).toEqual(["instinct"]);
    expect(start().state.factory.seats).toEqual(["claude"]);
    expect(step({ ...initial(0), factory: { ...initial(0).factory, seats: both } }, {
      seq: 1, ts: 1, actor: "owner:leo", ticket_id: null, kind: "HistoryStarted",
      payload: { archive: "a", export_prefix: "p", previous: { last_seq: 9, tickets: 0 }, next: { ticket: 1, job: 1, effect: 1, fault: 1, token: 1 }, runners: [] },
    }).state.factory.seats).toEqual(["claude"]);
    for (const seats of [[], ["instinct", "claude"], "claude"]) expect(start(seats).rejected).toBe("invalid");
  });
});

describe("a seat outside reports its verdict (SeatReported)", () => {
  const both = ["claude", "instinct"] as const;
  const FINDING: Finding = { path: "src/a.ts", line: 3, text: "a finding" };
  const DIFF = [{ path: "src/a.ts", lines: [3, 4] }];
  const key = (run: Run, can: string[], n: number) => {
    expect(run.send("RunnerRegistered", { name: `k${n}`, token_hash: String(n).repeat(64), can }).rejected).toBeNull();
    return run.state.next.runner - 1;
  };
  // A ticket whose two reviews are queued, and the key of the seat outside.
  function atReview() {
    const s = initial();
    const run = new Run({ ...s, factory: { ...s.factory, seats: both } });
    const instinct = key(run, ["review:instinct"], 7);
    const t = run.create();
    run.toReview(t);
    const of = (seat: string) => Object.values(run.state.jobs).findLast((j) => j.ticket_id === t && j.seat === seat)!;
    return { run, t, instinct, of };
  }
  function report(run: Run, runner: number, job: number, over: Partial<EventPayloads["SeatReported"]> = {}, actor?: Actor) {
    const p: EventPayloads["SeatReported"] = {
      runner, job, head: run.ticket(run.job(job).ticket_id).head_sha!, verdict: "approve", findings: [], diff: null, ...over,
    };
    return run.send("SeatReported", p, null, actor ?? `runner:${p.runner}`);
  }
  // A refusal that changes nothing.
  function refused(...args: Parameters<typeof report>) {
    const was = args[0].state;
    const res = report(...args);
    const run = args[0];
    expect(run.state).toBe(was);
    return res.rejected;
  }

  test("instinct approves first, as a lease and a report: then Claude's approval sends the ticket on", () => {
    const { run, t, instinct, of } = atReview();
    const job = of("instinct");
    const token = run.state.factory.next_token;
    const res = report(run, instinct, job.id, { findings: [FINDING], diff: DIFF });
    expect(res.rejected).toBeNull();
    expect(res.actions).toEqual(["Lease", "Deliver", "ReviewApprove"]);
    expect(run.state.factory.next_token).toBe(token + 1);
    const head = run.ticket(t).head_sha;
    expect(run.job(job.id)).toMatchObject({
      state: "succeeded", outcome: "approve", gen: 1, token: null, runner_id: null, head_at_lease: head, settled_seq: run.seq, usage: null,
      result: { sha: head, verdict: "approve", findings: [FINDING], failed_step: null, note: null, usage: null, leak: false },
    });
    expect(run.ticket(t)).toMatchObject({ phase: "review", rev_yes: ["instinct"], rev_open: ["claude"], rev_fresh: ["claude"], job_id: of("claude").id });
    // A second answer is refused: the job is no longer queued.
    expect(refused(run, instinct, job.id)).toBe("not-enabled");

    run.lease(t);
    expect(run.review(t, "approve").actions).toEqual(["Deliver", "ReviewApprove", "SlotGrant"]);
    expect(run.ticket(t)).toMatchObject({ phase: "merge", rev_yes: both });
  });

  test("Claude approves first: instinct's approval sends the ticket on, and its findings are posted with the status", () => {
    const { run, t, instinct, of } = atReview();
    run.lease(t);
    run.review(t, "approve");
    const res = report(run, instinct, of("instinct").id, { findings: [FINDING, { ...FINDING, line: null }], diff: DIFF });
    expect(res.actions).toEqual(["Lease", "Deliver", "ReviewApprove", "SlotGrant"]);
    expect(run.ticket(t)).toMatchObject({ phase: "merge", rev_yes: both, rev_open: [], job_id: null });
    expect(res.effects).toContainEqual(expect.objectContaining({ kind: "PostStatus", payload: expect.objectContaining({ phase: "merge", review_job: of("instinct").id }) }));
  });

  test("instinct's changes while Claude's review is leased: that lease is cancelled, one rework spent, and the build reads the findings", () => {
    const { run, t, instinct, of } = atReview();
    const token = run.lease(t);
    const [claude, job] = [of("claude"), of("instinct")];
    const res = report(run, instinct, job.id, { verdict: "changes", findings: [FINDING], diff: DIFF });
    expect(res.actions).toEqual(["Lease", "Deliver", "ReviewChanges", "Cancel"]);
    expect(run.job(job.id)).toMatchObject({ state: "succeeded", outcome: "changes", result: { verdict: "changes", findings: [FINDING] } });
    expect(run.job(claude.id)).toMatchObject({ state: "parked", park_reason: "cancelled", token: null });
    expect(run.ticket(t)).toMatchObject({ phase: "build", work_used: 1, rev_open: [], rev_fresh: [] });
    expect(run.jobOf(t)).toMatchObject({ kind: "build", cause: "review-changes", inputs: { context: { cause: "review-changes", review_job: job.id, findings: [FINDING] } } });
    expect(res.effects).toContainEqual(expect.objectContaining({ kind: "PostStatus", payload: expect.objectContaining({ phase: "build", review_job: job.id }) }));
    // Claude's report on the cancelled lease is too late.
    const late = run.send("JobReported", {
      job: claude.id, token, runner: 1, observation: null, diff: DIFF,
      result: { sha: run.ticket(t).head_sha!, verdict: "approve", findings: [], failed_step: null, note: null, usage: null, leak: false },
    });
    expect(late.rejected).toBe("stale-token");
  });

  test("Claude's changes ends the outside job, and an answer to it is then refused", () => {
    const { run, t, instinct, of } = atReview();
    run.lease(t);
    expect(run.review(t, "changes").actions).toEqual(["Deliver", "ReviewChanges", "Cancel"]);
    expect(of("instinct")).toMatchObject({ state: "parked", park_reason: "cancelled" });
    expect(refused(run, instinct, of("instinct").id, { head: of("instinct").listed_head! })).toBe("not-enabled");
    expect(refused(run, instinct, of("instinct").id, { verdict: "changes", findings: [FINDING], diff: DIFF, head: of("instinct").listed_head! })).toBe("not-enabled");
  });

  test("after a push, an answer for the old head, or for the new one, is refused; the job stays queued", () => {
    const { run, t, instinct, of } = atReview();
    run.lease(t); // Claude's review is out: the push leaves both seats open, and neither fresh
    const old = run.ticket(t).head_sha!;
    const other = sha("other");
    expect(run.send("PrObserved", run.read(t, { head_sha: other, ci: { sha: other, state: "pending", runs: [] } })).actions).toEqual(["OtherPush"]);
    const job = of("instinct");
    expect(job).toMatchObject({ state: "queued", listed_head: old });
    expect(run.ticket(t)).toMatchObject({ phase: "review", rev_open: both, rev_fresh: [] });
    for (const verdict of ["approve", "changes"] as const) {
      const findings = verdict === "changes" ? [FINDING] : [];
      expect(refused(run, instinct, job.id, { head: old, verdict, findings, diff: DIFF })).toBe("not-enabled");
      expect(refused(run, instinct, job.id, { head: other, verdict, findings, diff: DIFF })).toBe("not-enabled");
    }
  });

  test("a fresh job refuses an answer about another head", () => {
    const { run, t, instinct, of } = atReview();
    const job = of("instinct");
    expect(job.listed_head).toBe(run.ticket(t).head_sha);
    for (const verdict of ["approve", "changes"] as const) {
      expect(refused(run, instinct, job.id, { head: sha("other"), verdict, findings: verdict === "changes" ? [FINDING] : [], diff: DIFF })).toBe("not-enabled");
    }
  });

  test("with the ticket's head changed by hand, the job still fresh, an answer for the old head and one for the new are refused", () => {
    // Given to `step`, not to a Run: no event moves a head and leaves the seat fresh, so no log replays to this state.
    const { run, t, instinct, of } = atReview();
    const job = of("instinct");
    const old = job.listed_head!;
    const other = sha("other");
    const state: State = { ...run.state, tickets: { ...run.state.tickets, [t]: { ...run.ticket(t), head_sha: other } } };
    expect(state.tickets[t]).toMatchObject({ rev_fresh: both, head_sha: other });
    const answer = (head: string) => step(state, {
      seq: run.seq + 1, ts: run.ts + 1000, actor: `runner:${instinct}`, ticket_id: null,
      kind: "SeatReported", payload: { runner: instinct, job: job.id, head, verdict: "approve", findings: [], diff: null },
    });
    for (const head of [old, other]) {
      const res = answer(head);
      expect(res.rejected).toBe("not-enabled");
      expect(res.state).toBe(state);
    }
  });

  test("a factory key with `review` cannot answer Claude's queued review", () => {
    const { run, of } = atReview();
    const claude = of("claude");
    expect(claude.state).toBe("queued");
    const factory = key(run, ["review"], 6);
    expect(refused(run, factory, claude.id)).toBe("not-enabled");
    expect(refused(run, 1, claude.id)).toBe("not-enabled");
  });

  test("a finding with a hidden character is invalid from the seat, and taken from a `check` key", () => {
    const { run, instinct, of } = atReview();
    const job = of("instinct");
    const hidden = { ...FINDING, text: "looks fine\u200b" };
    expect(refused(run, instinct, job.id, { verdict: "changes", findings: [hidden], diff: DIFF })).toBe("invalid");
    expect(refused(run, instinct, job.id, { verdict: "changes", findings: [{ ...FINDING, path: "src/a.ts\u2060" }], diff: [{ path: "src/a.ts\u2060", lines: [3] }] })).toBe("invalid");
    const checker = key(run, ["check"], 3);
    const res = run.send("OutsideReviewed", { runner: checker, job: job.id, head: job.listed_head!, verdict: "changes", findings: [hidden] }, null, `runner:${checker}`);
    expect(res.rejected).toBeNull();
    expect(run.job(job.id).outside).toEqual([expect.objectContaining({ runner: checker, findings: [hidden] })]);
  });

  test("a finding outside the diff, one with no path, changes with none, and answers out of bounds are invalid", () => {
    const { run, instinct, of } = atReview();
    const job = of("instinct").id;
    const changes = (findings: unknown, diff: EventPayloads["SeatReported"]["diff"] = DIFF) =>
      refused(run, instinct, job, { verdict: "changes", findings: findings as Finding[], diff });
    expect(changes([{ ...FINDING, line: 9 }])).toBe("invalid");
    expect(changes([{ ...FINDING, path: "src/b.ts", line: null }])).toBe("invalid");
    expect(changes([{ ...FINDING, path: null, line: null }])).toBe("invalid");
    expect(changes([FINDING], null)).toBe("invalid");
    expect(changes([])).toBe("invalid");
    expect(changes(Array.from({ length: 21 }, () => FINDING))).toBe("invalid");
    expect(changes([{ ...FINDING, text: "x".repeat(1_001) }])).toBe("invalid");
    expect(changes([{ ...FINDING, text: "a\u0007b" }])).toBe("invalid");
    expect(changes([{ ...FINDING, extra: 1 }])).toBe("invalid");
    expect(refused(run, instinct, job, { verdict: "maybe" as never })).toBe("invalid");
    expect(refused(run, instinct, job, { findings: [{ ...FINDING, line: 9 }], diff: DIFF })).toBe("invalid");
    // The same answer within bounds is taken.
    expect(report(run, instinct, job, { verdict: "changes", findings: [FINDING, { ...FINDING, line: null }], diff: DIFF }).rejected).toBeNull();
  });

  test("the wrong actor, an unknown runner or job, and a key of another capability are refused", () => {
    const { run, t, instinct, of } = atReview();
    const job = of("instinct").id;
    expect(refused(run, instinct, job, {}, "runner:1")).toBe("invalid");
    expect(refused(run, instinct, job, {}, "owner:leo")).toBe("invalid");
    expect(refused(run, String(instinct) as never, job, {}, `runner:${instinct}`)).toBe("invalid");
    expect(refused(run, 99, job)).toBe("invalid");
    expect(run.send("SeatReported", { runner: instinct, job: 999, head: run.ticket(t).head_sha!, verdict: "approve", findings: [], diff: null }).rejected).toBe("invalid");
    // `check`, `propose`, a factory runner: none answers for the seat. Nor does the seat's key for Claude's job.
    for (const k of [key(run, ["check"], 3), key(run, ["propose"], 4), 1]) expect(refused(run, k, job)).toBe("not-enabled");
    expect(refused(run, instinct, of("claude").id)).toBe("not-enabled");
    // A disabled key answers for nothing.
    const other = key(run, ["review:instinct"], 5);
    run.send("RunnerDisabled", { runner: other });
    expect(refused(run, other, job)).toBe("not-enabled");
    expect(report(run, instinct, job).rejected).toBeNull();
  });

  test("a halted factory takes it, as it takes a report: the ticket waits in line", () => {
    const { run, t, instinct, of } = atReview();
    run.lease(t);
    run.review(t, "approve");
    run.send("Halted", { reason: "owner", note: null });
    const res = report(run, instinct, of("instinct").id);
    expect(res.actions).toEqual(["Lease", "Deliver", "ReviewApprove"]);
    expect(run.ticket(t)).toMatchObject({ phase: "queued", slot: false, rev_yes: both });
    expect(run.state.factory.halted).toBe(true);
  });
});
