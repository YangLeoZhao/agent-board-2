// The effect executor, through the Durable Object's alarm, with fake ports and a
// virtual clock. For each effect kind: success, a transient failure then
// success, and exhaustion. Then the merge whose response is lost, the effects
// that are dropped, and independence: a failing status never holds up a merge.
import { describe, expect, test, vi } from "vitest";
import type { AlertPort } from "../core/ports.ts";
import { sha } from "../core/test/fixture.ts";
import type { EffectPayloads, EffectRow, TicketId } from "../core/types.ts";
import { ANSWER_BACKOFF_S, BACKOFF_S, dueEffects, notify } from "./effects.ts";
import { ENV, World, gate } from "./test/world.ts";

const S = 1000;

async function world(): Promise<[World, TicketId]> {
  const w = await new World().start();
  return [w, await w.create()];
}

const row = (w: World, id: number): EffectRow => w.effects().find((e) => e.id === id)!;
const merge = (e: EffectRow) => e.payload as EffectPayloads["MergePr"];

// Fails the effect's call `n` times, alarm by alarm, each after its backoff.
async function failThrough(w: World, e: EffectRow, delays: readonly number[]): Promise<void> {
  for (const [i, d] of delays.entries()) {
    expect(row(w, e.id)).toMatchObject({ state: "pending", attempts: i + 1, due: w.clock.now() + d * S, error: "call-failed" });
    if (d * S < 15 * S) expect(w.alarms.at(-1)).toBeLessThanOrEqual(w.clock.now() + d * S); // the alarm comes for it
    w.clock.advance(d * S - 1);
    await w.alarm();
    expect(row(w, e.id).attempts).toBe(i + 1); // not due a millisecond early
    w.clock.advance(1);
    await w.alarm();
  }
}

// A ticket in `ci` whose first CI run failed: its RerunCi is pending.
async function rerun(w: World, t: TicketId): Promise<EffectRow> {
  await w.approve(t);
  await w.lease(t);
  await w.push(t);
  const head = w.ticket(t).head_sha!;
  await w.send("PrObserved", w.sync(t, { ci: { sha: head, state: "fail", runs: [1] } }), "github");
  expect(w.events().at(-1)!.actions).toEqual(["CIDone", "CiRetry"]);
  return w.effect("RerunCi").at(-1)!;
}

// ...and its second run failed too: main's state is unknown, so a ProbeMain is pending.
// (Main's own CI is still running when the observer reads it, so its state stays unknown.)
async function probe(w: World, t: TicketId): Promise<EffectRow> {
  w.github.main = { main_sha: sha("m0"), ci: "pending" };
  await rerun(w, t);
  await w.alarm();
  await w.send("PrObserved", w.sync(t, { ci: { sha: w.ticket(t).head_sha!, state: "fail", runs: [2] } }), "github");
  expect(w.state.factory).toMatchObject({ baseline: "probing" });
  w.github.main = { main_sha: sha("m0"), ci: "pass" };
  return w.effect("ProbeMain").at(-1)!;
}

// A ticket at the front, behind main: its UpdateBranch is pending.
async function update(w: World, t: TicketId): Promise<EffectRow> {
  await w.toMerge(t);
  await w.send("PrObserved", w.sync(t, { behind_by: 1 }), "github");
  return w.effect("UpdateBranch").at(-1)!;
}

const raise = (w: World) => w.send("FaultRaised", { class: "effect-failed", subject: "effect:99", detail: {} }, "timer");

test("the backoff is the design's: 5, 15, 60 and 300 seconds; a merge or branch update retries at 5, 15 and 40", () => {
  expect(BACKOFF_S).toEqual([5, 15, 60, 300]);
  expect(ANSWER_BACKOFF_S).toEqual([5, 15, 40]);
});

describe("MergePr", () => {
  test("success: one reading, one merge call, the answer applied with the effect's dedup key", async () => {
    const [w, t] = await world();
    const e = await w.toMerging(t);
    const calls = w.github.calls.length;
    await w.alarm();
    expect(w.github.calls.slice(calls).map((c) => c.method).filter((m) => m === "observePr" || m === "mergePr")).toEqual(["observePr", "mergePr"]);
    expect(w.ticket(t)).toMatchObject({ phase: "merged", merge_sha: sha(`merge-${merge(e).sha}`) });
    const answer = w.events("MergeAnswered")[0]!;
    expect(answer).toMatchObject({ dedup: `effect:${e.id}`, actor: "github", ticket_id: t, actions: ["MergeOk"] });
    expect(row(w, e.id)).toMatchObject({ state: "done", attempts: 1, result_seq: answer.seq, error: null });
  });

  // #180: an owner-lane merge queued under an approval that no longer binds, as one queued before migration 3 is
  // (owner_ok kept, no approval recorded): the reading refuses it, and GitHub's merge is never called.
  test("on the owner lane, no merge call unless the accepted approval stands on the reading", async () => {
    const [w, t] = await world();
    const e = await w.toMerging(t);
    const pr = w.ticket(t).pr_number!;
    w.github.prs.set(pr, { ...w.github.pr(pr), owner_lane: true, owner_review: { state: "approved", id: "7", present: "7", on_head: true } });
    w.db.exec("UPDATE tickets SET owner_lane = 1, owner_ok = 1, owner_reviews = NULL WHERE id = ?", [t]);
    await w.alarm();
    expect(w.github.count("mergePr")).toBe(0);
    expect(w.events("MergeAnswered")[0]).toMatchObject({ dedup: `effect:${e.id}`, actions: ["MergeError", "OwnerRevoke", "ToOwner"] });
    expect(w.ticket(t)).toMatchObject({ phase: "owner", owner_ok: false, owner_reviews: { accepted: null, seen: { ids: ["7"] } } });
  });

  // A regular-lane merge whose fresh reading finds the PR on the owner lane (CODEOWNERS changed on main) is checked too.
  test("a queued merge the reading puts on the owner lane: no merge call without an approval that stands", async () => {
    const [w, t] = await world();
    await w.toMerging(t);
    const pr = w.ticket(t).pr_number!;
    w.github.prs.set(pr, { ...w.github.pr(pr), owner_lane: true, owner_review: null });
    await w.alarm();
    expect(w.github.count("mergePr")).toBe(0);
    expect(w.ticket(t).phase).not.toBe("merged");
  });

  test("a transient failure, then success: retried after its backoff, from the reading", async () => {
    const [w, t] = await world();
    const e = await w.toMerging(t);
    w.github.failures.mergePr = 1;
    await w.alarm();
    await failThrough(w, e, ANSWER_BACKOFF_S.slice(0, 1));
    expect(w.ticket(t).phase).toBe("merged");
    expect(row(w, e.id)).toMatchObject({ state: "done", attempts: 2, error: null });
    expect(w.github.count("mergePr")).toBe(2);
  });

  test("exhausted: three retries over 60 seconds, then the answer error with a fresh reading", async () => {
    expect(ANSWER_BACKOFF_S.reduce((a: number, b) => a + b, 0)).toBe(60);
    const [w, t] = await world();
    const e = await w.toMerging(t);
    w.github.failures.mergePr = 4;
    await w.alarm();
    await failThrough(w, e, ANSWER_BACKOFF_S);
    // Four calls for this effect. The error sends the ticket back to `merge`, which requests a new merge: the fifth.
    expect(w.github.count("mergePr")).toBe(5);
    expect(w.effect("MergePr").map((m) => m.id)).toEqual([e.id, e.id + 2]);
    const answer = w.events("MergeAnswered")[0]!;
    expect(answer.payload).toMatchObject({ outcome: "error", merge_sha: null, observation: { pr_number: 50 + t } });
    expect(answer.actions).toContain("MergeError");
    expect(row(w, e.id)).toMatchObject({ state: "done", attempts: 4, result_seq: answer.seq });
    expect(w.ticket(t)).toMatchObject({ env_used: 1 });
    expect(w.events("EffectFailed")).toEqual([]); // MergePr always answers
  });

  test("exhausted while GitHub cannot be read: it waits for a reading, then answers error", async () => {
    const [w, t] = await world();
    const e = await w.toMerging(t);
    w.github.failures.mergePr = 3;
    await w.alarm();
    await failThrough(w, e, ANSWER_BACKOFF_S.slice(0, 2));
    w.github.failures.observePr = 2; // the fourth attempt's reading, and its error answer's
    w.clock.advance(ANSWER_BACKOFF_S[2] * S);
    await w.alarm();
    expect(row(w, e.id)).toMatchObject({ state: "pending", attempts: 4, due: w.clock.now() + 40 * S });
    w.clock.advance(40 * S);
    await w.alarm();
    expect(row(w, e.id)).toMatchObject({ state: "done", attempts: 5 });
    expect(w.github.count("mergePr")).toBe(4); // given up: the fifth attempt only reads. The fourth call is the new merge the error requested
    expect(w.events("MergeAnswered")[0]!.payload).toMatchObject({ outcome: "error" });
  });

  test("a lost response: the retry finds the PR merged and answers merged without a second merge call", async () => {
    const [w, t] = await world();
    const e = await w.toMerging(t);
    w.github.loseMergeResponse = true;
    await w.alarm();
    expect(w.github.pr(50 + t).merged).toBe(true);
    expect(row(w, e.id)).toMatchObject({ state: "pending", attempts: 1 });
    w.clock.advance(5 * S);
    await w.alarm();
    expect(w.github.count("mergePr")).toBe(1);
    expect(w.events("MergeAnswered").map((a) => a.payload)).toEqual([
      { ticket: t, outcome: "merged", merge_sha: sha(`merge-${merge(e).sha}`), observation: null },
    ]);
    expect(w.ticket(t).phase).toBe("merged");
  });

  test("an answer that is not merged and has no reading is a failed attempt", async () => {
    const [w, t] = await world();
    const e = await w.toMerging(t);
    w.github.mergeWithoutReading = true;
    await w.alarm();
    expect(row(w, e.id)).toMatchObject({ state: "pending", error: "call-failed" });
    expect(w.events("MergeAnswered")).toEqual([]);
  });

  test("a halt that arrives during mergePr's own reading stops the merge: the effect waits, its attempt not counted (#224)", async () => {
    const [w, t] = await world();
    const e = await w.toMerging(t);
    const read = gate();
    w.github.gates.mergePr = read.promise;
    const alarm = w.alarm();
    await vi.waitFor(() => expect(w.github.count("mergePr")).toBe(1));
    await w.send("Halted", { reason: "owner", note: null });
    delete w.github.gates.mergePr;
    read.open();
    await alarm;
    expect(w.events("MergeAnswered")).toEqual([]);
    expect(w.github.pr(50 + t).merged).toBe(false);
    expect(row(w, e.id)).toMatchObject({ state: "pending", attempts: 0, error: null });
    await w.send("Resumed", {});
    await w.alarm();
    expect(w.events("MergeAnswered")).toHaveLength(1);
    expect(w.github.pr(50 + t).merged).toBe(true);
  });

  test("a PR merged at another head, or with no merge commit, is not taken as our merge", async () => {
    for (const merged of [{ head_sha: sha("theirs") }, { merge_sha: null }]) {
      const [w, t] = await world();
      const e = await w.toMerging(t);
      w.github.prs.set(50 + t, { ...w.github.pr(50 + t), merged: true, merge_sha: sha("theirs"), ...merged });
      await w.alarm();
      expect(w.github.count("mergePr")).toBe(1);
      expect(row(w, e.id).state).toBe("done");
    }
  });
});

describe("UpdateBranch", () => {
  test("success: the answer carries the new head", async () => {
    const [w, t] = await world();
    const e = await update(w, t);
    await w.alarm();
    const answer = w.events("BranchAnswered")[0]!;
    expect(answer).toMatchObject({ dedup: `effect:${e.id}`, payload: { outcome: "updated", sha: sha(`update-${(e.payload as EffectPayloads["UpdateBranch"]).head_sha}`) } });
    expect(answer.actions).toContain("UpdateBranch");
    expect(row(w, e.id)).toMatchObject({ state: "done", result_seq: answer.seq });
  });

  test("a halt that arrives during the branch update's reading stops the write: the effect waits, its attempt not counted (#216)", async () => {
    const [w, t] = await world();
    const e = await update(w, t);
    const read = gate();
    w.github.gates.updateBranch = read.promise;
    const alarm = w.alarm();
    await vi.waitFor(() => expect(w.github.count("updateBranch")).toBe(1));
    await w.send("Halted", { reason: "owner", note: null });
    delete w.github.gates.updateBranch;
    read.open();
    await alarm;
    expect(w.events("BranchAnswered")).toEqual([]);
    expect(row(w, e.id)).toMatchObject({ state: "pending", attempts: 0, error: null });
    await w.send("Resumed", {});
    await w.alarm();
    expect(w.events("BranchAnswered")).toHaveLength(1);
  });

  test("a transient failure, then success", async () => {
    const [w, t] = await world();
    const e = await update(w, t);
    w.github.failures.updateBranch = 1;
    await w.alarm();
    await failThrough(w, e, ANSWER_BACKOFF_S.slice(0, 1));
    expect(w.events("BranchAnswered")[0]!.payload).toMatchObject({ outcome: "updated" });
  });

  test("exhausted, the error's reading is of the ticket's own PR, whatever its number", async () => {
    const w = await new World().start();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    await w.push(t, sha("head"), { pr_number: 77 });
    await w.ciPass(t);
    await w.lease(t);
    await w.review(t);
    await w.send("PrObserved", w.sync(t, { behind_by: 1 }), "github");
    const e = w.effect("UpdateBranch").at(-1)!;
    w.github.failures.updateBranch = 4;
    await w.alarm();
    await failThrough(w, e, ANSWER_BACKOFF_S);
    expect(w.events("BranchAnswered")[0]!.payload).toMatchObject({ outcome: "error", observation: { pr_number: 77 } });
  });

  test("exhausted: the answer error, with a reading of the ticket's PR", async () => {
    const [w, t] = await world();
    const e = await update(w, t);
    w.github.failures.updateBranch = 4;
    await w.alarm();
    await failThrough(w, e, ANSWER_BACKOFF_S);
    const answer = w.events("BranchAnswered")[0]!;
    expect(answer.payload).toMatchObject({ ticket: t, outcome: "error", sha: null, observation: { pr_number: 50 + t } });
    expect(answer.actions).toContain("UpdateError");
    expect(row(w, e.id)).toMatchObject({ state: "done", attempts: 4 });
    expect(w.github.count("updateBranch")).toBe(5); // four for this effect; the error sends the ticket to `merge`, which updates again
  });
});

// The kinds that answer nothing, or answer only on success: five attempts, then failed.
describe.each([
  ["RerunCi", "rerunCi", rerun],
  ["ProbeMain", "observeMain", probe],
  ["Notify", null, async (w: World) => (await raise(w), w.effect("Notify").at(-1)!)],
  ["PostStatus", "postStatus", async (w: World, t: TicketId) => (await w.approve(t), await w.lease(t), await w.push(t), w.effect("PostStatus").at(-1)!)],
] as const)("%s", (kind, method, make) => {
  const fail = (w: World, n: number) => {
    if (method === null) w.alerts.failures = n;
    else w.github.failures[method] = n;
  };
  const calls = (w: World) => (method === null ? w.alerts.sent.length : w.github.count(method));

  test("success", async () => {
    const [w, t] = await world();
    const e = await make(w, t);
    expect(e.kind).toBe(kind);
    const before = calls(w);
    await w.alarm();
    expect(calls(w)).toBe(before + 1);
    const answer = w.events().find((a) => a.dedup === `effect:${e.id}`);
    expect(row(w, e.id)).toMatchObject({ state: "done", attempts: 1, error: null, result_seq: answer?.seq ?? null });
    expect(answer?.kind).toBe(kind === "ProbeMain" ? "MainObserved" : undefined);
  });

  test("a transient failure, then success", async () => {
    const [w, t] = await world();
    const e = await make(w, t);
    fail(w, 1);
    await w.alarm();
    await failThrough(w, e, BACKOFF_S.slice(0, 1));
    expect(row(w, e.id)).toMatchObject({ state: "done", attempts: 2, error: null });
  });

  test("exhausted after five attempts: failed, with its EffectFailed event and fault", async () => {
    const [w, t] = await world();
    const e = await make(w, t);
    fail(w, 100);
    await w.alarm();
    await failThrough(w, e, BACKOFF_S);
    const failed = w.events("EffectFailed");
    expect(failed.map((f) => f.payload)).toEqual([{ effect: e.id, kind, code: "call-failed" }]);
    expect(failed[0]).toMatchObject({ dedup: `effect:${e.id}`, actor: "server", ticket_id: e.ticket_id });
    expect(failed[0]!.actions.slice(0, 1)).toEqual(kind === "RerunCi" ? ["CIDone"] : []);
    expect(row(w, e.id)).toMatchObject({ state: "failed", attempts: 5, error: "call-failed", result_seq: failed[0]!.seq });
    await w.alarm(); // the next alarm raises its fault
    expect(Object.values(w.state.faults).filter((f) => f.class === "effect-failed").map((f) => [f.subject, f.detail]))
      .toContainEqual([kind === "Notify" ? "effect:Notify" : `effect:${e.id}`, { effect: e.id, kind, code: "call-failed" }]);
  });
});

describe("dropped: the ticket moved on before the effect ran", () => {
  test("a RerunCi whose head moved, or whose CI is no longer pending", async () => {
    for (const moved of ["head", "ci"] as const) {
      const [w, t] = await world();
      const e = await rerun(w, t);
      const head = w.ticket(t).head_sha!;
      const o = moved === "head" ? { head_sha: sha("other") } : { ci: { sha: head, state: "pass" as const, runs: [7] } };
      await w.send("PrObserved", w.sync(t, o), "github");
      await w.alarm();
      expect(row(w, e.id)).toMatchObject({ state: "dropped", result_seq: null, error: null });
      expect(w.github.count("rerunCi")).toBe(0);
    }
  });

  test("a ProbeMain whose baseline is no longer being probed, or is probed at another main", async () => {
    const [w, t] = await world();
    const e = await probe(w, t);
    await w.send("PrObserved", w.sync(t, { main_sha: sha("m1") }), "github"); // main moved: a probe of m1 replaces it
    const next = w.effect("ProbeMain").at(-1)!;
    expect(next.payload).toEqual({ main_sha: sha("m1") });
    w.github.main = { main_sha: sha("m1"), ci: "pass" };
    await w.alarm();
    expect(row(w, e.id).state).toBe("dropped");
    expect(row(w, next.id).state).toBe("done");

    const [w2, t2] = await world();
    const e2 = await probe(w2, t2);
    await w2.send("MainObserved", { main_sha: sha("m0"), ci: "pass" }, "github");
    await w2.alarm();
    expect(row(w2, e2.id).state).toBe("dropped");
  });

  test("a status for a phase or head that is gone, unless it carries review findings", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    const ci = w.effect("PostStatus").at(-1)!; // phase ci
    await w.ciPass(t); // phase review
    await w.lease(t);
    await w.review(t, "changes"); // phase build, with the findings
    const findings = w.effect("PostStatus").at(-1)!;
    expect(findings.payload).toMatchObject({ phase: "build", review_job: 2 });
    await w.lease(t);
    await w.push(t, sha("second")); // phase ci again, on a new head
    const second = w.effect("PostStatus").at(-1)!;
    await w.alarm();
    expect([ci, findings, second].map((e) => row(w, e.id).state)).toEqual(["dropped", "done", "done"]);
    expect(w.github.calls.filter((c) => c.method === "postStatus").map((c) => c.arg)).toEqual([findings.payload, second.payload]);
  });

  test("a status on the phase it was for, at an older head", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    const e = w.effect("PostStatus").at(-1)!;
    await w.send("PrObserved", w.sync(t, { head_sha: sha("pushed by someone") }), "github");
    expect(w.ticket(t).phase).toBe((e.payload as EffectPayloads["PostStatus"]).phase);
    await w.alarm();
    expect(row(w, e.id).state).toBe("dropped");
  });
});

describe("independence", () => {
  test("a failing PostStatus never delays a MergePr queued after it", async () => {
    const [w, t] = await world();
    w.github.failures.postStatus = 100;
    const e = await w.toMerging(t);
    await w.alarm();
    expect(w.ticket(t).phase).toBe("merged");
    expect(row(w, e.id)).toMatchObject({ state: "done", attempts: 1 });
    expect(w.effect("PostStatus").filter((s) => s.id < e.id && s.state === "pending").length).toBeGreaterThan(0);
  });

  test("a PostStatus whose call hangs does not hold up the merge in the same alarm", async () => {
    const [w, t] = await world();
    await w.toMerge(t);
    const hang = gate();
    w.github.gates.postStatus = hang.promise;
    // One alarm: it reads the PR, which requests the merge while the statuses hang, and carries the merge out.
    const alarm = w.alarm();
    await vi.waitFor(() => expect(w.ticket(t).phase).toBe("merged"));
    expect(w.effect("PostStatus").some((s) => s.state === "running")).toBe(true);
    hang.open();
    await alarm;
  });
});

describe("while the factory is halted", () => {
  test("no merge call, branch update or CI rerun is started, and Resume starts them", async () => {
    const cases = [[(w: World, t: TicketId) => w.toMerging(t), "mergePr"], [update, "updateBranch"], [rerun, "rerunCi"]] as const;
    for (const [make, method] of cases) {
      const [w, t] = await world();
      const e = await make(w, t);
      await w.send("Halted", { reason: "owner", note: null });
      w.clock.advance(60 * S);
      await w.alarm();
      expect(row(w, e.id)).toMatchObject({ state: "pending", attempts: 0 });
      expect(w.github.count(method)).toBe(0);
      expect(w.alarms.at(-1)).toBeGreaterThan(w.clock.now()); // it is not due while halted
      await w.send("Resumed", {});
      expect(w.alarms.at(-1)).toBe(w.clock.now());
      await w.alarm();
      expect(row(w, e.id).attempts).toBe(1);
    }
  });

  test("a status is still posted", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    await w.send("Halted", { reason: "owner", note: null });
    await w.alarm();
    expect(w.effect("PostStatus").map((e) => e.state)).toContain("done");
  });

  test("a halt during the last attempt's reading defers the merge: it does not give up and answer error", async () => {
    const [w, t] = await world();
    const e = await w.toMerging(t);
    w.github.failures.mergePr = 3;
    await w.alarm();
    await failThrough(w, e, ANSWER_BACKOFF_S.slice(0, 2));
    const read = gate();
    w.github.gates.observePr = read.promise;
    w.clock.advance(ANSWER_BACKOFF_S[2] * S);
    const alarm = w.alarm();
    await vi.waitFor(() => expect(row(w, e.id).attempts).toBe(4));
    await w.send("Halted", { reason: "owner", note: null });
    delete w.github.gates.observePr;
    read.open();
    await alarm;
    expect(w.events("MergeAnswered")).toEqual([]);
    expect(row(w, e.id)).toMatchObject({ state: "pending", attempts: 3 });
  });

  test("a halt that arrives during the merge's reading stops the call: the effect waits, its attempt not counted", async () => {
    const [w, t] = await world();
    const e = await w.toMerging(t);
    const read = gate();
    w.github.gates.observePr = read.promise;
    const alarm = w.alarm();
    await vi.waitFor(() => expect(w.github.count("observePr")).toBeGreaterThan(0));
    await w.send("Halted", { reason: "owner", note: null });
    delete w.github.gates.observePr;
    read.open();
    await alarm;
    expect(w.github.count("mergePr")).toBe(0);
    expect(row(w, e.id)).toMatchObject({ state: "pending", attempts: 0, error: null });
    await w.send("Resumed", {});
    await w.alarm();
    expect(w.ticket(t).phase).toBe("merged");
  });
});

describe("ProbeMain", () => {
  test("main's checks still running: asked again at the next sweep, without an attempt or an answer", async () => {
    const [w, t] = await world();
    const e = await probe(w, t);
    w.github.main = { main_sha: sha("m0"), ci: "pending" };
    await w.alarm();
    expect(row(w, e.id)).toMatchObject({ state: "pending", attempts: 0, due: w.clock.now() + ENV.config.timers.sweep_active_s * S });
    expect(w.events().filter((x) => x.dedup === `effect:${e.id}`)).toEqual([]);
    expect(w.effect("ProbeMain")).toHaveLength(1);
    w.github.main = { main_sha: sha("m0"), ci: "pass" };
    w.clock.advance(ENV.config.timers.sweep_active_s * S);
    await w.alarm();
    expect(row(w, e.id)).toMatchObject({ state: "done", attempts: 1 });
  });

  test("main read by someone else while the probe was out: its answer is not applied", async () => {
    const [w, t] = await world();
    const e = await probe(w, t);
    const hold = gate();
    w.github.gates.observeMain = hold.promise;
    const alarm = w.alarm();
    await vi.waitFor(() => expect(w.github.count("observeMain")).toBeGreaterThan(0));
    await w.send("MainObserved", { main_sha: sha("m1"), ci: "pass" }, "github");
    hold.open();
    await alarm;
    expect(row(w, e.id)).toMatchObject({ state: "done", result_seq: null });
    expect(w.events().filter((x) => x.dedup === `effect:${e.id}`)).toEqual([]);
  });
});

describe("the executor's reads and writes", () => {
  test("due effects come in id order, not in the order of the due index", async () => {
    const [w, t] = await world();
    w.db.exec("DELETE FROM effects");
    for (const [id, due] of [[901, 20], [902, 10]] as const) {
      w.db.exec(
        "INSERT INTO effects (id, created_seq, kind, ticket_id, payload, state, attempts, due) VALUES (?, 1, 'RerunCi', ?, ?, 'pending', 0, ?)",
        [id, t, JSON.stringify({ ticket: t, sha: sha("h") }), due],
      );
    }
    expect(dueEffects(w.db, 100).map((e) => e.id)).toEqual([901, 902]);
  });

  test("an alert answered without an issue number keeps the fault's issue number", async () => {
    const [w, t] = await world();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    await w.send("PrObserved", w.sync(t, { state: "closed" }), "github");
    await w.alarm();
    const f = Object.values(w.state.faults).find((x) => x.issue_number !== null)!;
    expect(f).toBeDefined();
    (w.alerts as AlertPort).notify = async () => ({ issue_number: null }); // the port may answer without one
    await notify(w.factory.x, f.id);
    expect(w.state.faults[f.id]).toMatchObject({ issue_number: f.issue_number, notify_count: f.notify_count + 1 });
  });
});
