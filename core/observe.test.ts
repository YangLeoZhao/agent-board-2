// The eight rules of core/observe.ts, one at a time, on a ticket in `ci` with an open PR.
import { describe, expect, test } from "vitest";
import { actionsFromReading, ownerSeen, ownerTakes, sameRuns } from "./observe.ts";
import { Run, fp, reading, sha } from "./test/fixture.ts";
import type { Observation, OwnerApproval, TicketRow } from "./types.ts";

function inCi(): { run: Run; t: TicketRow; o: Observation } {
  const run = new Run();
  const id = run.create();
  run.approve(id);
  run.lease(id);
  run.push(id, sha("abc"));
  const t = run.ticket(id);
  return { run, t, o: reading(run.state, t) };
}
const on = (t: TicketRow, o: Observation) => actionsFromReading(t, o, "main");

describe("actionsFromReading", () => {
  test("a reading of what the row knows emits nothing", () => {
    const { t, o } = inCi();
    expect(on(t, o)).toEqual([]);
  });

  test("1: closed, merged by someone else, or retargeted", () => {
    const { t, o } = inCi();
    expect(on(t, { ...o, state: "closed" })).toEqual([{ action: "OtherClose", merge_sha: null }]);
    expect(on(t, { ...o, state: "closed", merged: true, merge_sha: sha("m") })).toEqual([{ action: "OtherClose", merge_sha: sha("m") }]);
    expect(on(t, { ...o, base_ref: "release" })).toEqual([{ action: "OtherClose", merge_sha: null }]);
    expect(on({ ...t, pr: "closed" }, o)).toEqual([]); // a closed PR reopened stays abandoned
  });

  test("2: the head moved", () => {
    const { t, o } = inCi();
    const h = sha("theirs");
    expect(on(t, { ...o, head_sha: h, diff_fp: fp("x"), behind_by: 2, owner_lane: true })).toContainEqual({
      action: "OtherPush", head: { upToDate: false, ownerLane: true }, head_sha: h, diff_fp: fp("x"),
    });
  });

  test("3: main moved past an up-to-date head", () => {
    const { t, o } = inCi();
    expect(on(t, { ...o, behind_by: 1 })).toEqual([{ action: "MainAdvances" }]);
    expect(on({ ...t, up_to_date: false }, { ...o, behind_by: 1 })).toEqual([]);
  });

  test("4: owner lane changed under an unchanged head", () => {
    const { t, o } = inCi();
    expect(on(t, { ...o, owner_lane: true })).toEqual([{ action: "OwnerLaneChange" }]);
    expect(on({ ...t, owner_lane: true }, { ...o, owner_lane: false })).toEqual([{ action: "OwnerLaneChange" }]);
    expect(on({ ...t, pr: "closed" }, { ...o, owner_lane: true })).toEqual([]);
  });

  test("5 and 6: an owner's approval is bound to the diff it was accepted for, whatever commit GitHub reports it on (#180)", () => {
    const { t, o } = inCi();
    const [a, b] = [t.diff_fp!, fp("b")];
    const laneO = { ...o, owner_lane: true };
    const review = (id: string) => ({ state: "approved" as const, id, present: id, on_head: true });
    // The ticket read diff a on the owner lane with no approval showing, then diff b with review 7 already showing.
    const row = (accepted: OwnerApproval | null, seen: { fp: string; ids: string[] } | null, owner_ok = false) =>
      ({ ...t, owner_lane: true, owner_ok, owner_reviews: { accepted, seen } });
    const seenA = { fp: a, ids: [] }, seenB = { fp: b, ids: ["7"] };
    const accepted = row({ id: "7", fp: a }, seenA, true);
    // A review that appeared after the ticket read this diff without it is taken, with the diff it is taken for.
    expect(on(row(null, seenA), { ...laneO, owner_review: review("7") })).toEqual([{ action: "OwnerApprove", approval: { id: "7", fp: a } }]);
    // One already showing at the first reading of the diff, or before any reading of it, is not: GitHub may have moved it.
    expect(on(row(null, { fp: a, ids: ["7"] }), { ...laneO, owner_review: review("7") })).toEqual([]);
    expect(on(row(null, null), { ...laneO, owner_review: review("7") })).toEqual([]);
    expect(on(row(null, seenB), { ...laneO, owner_review: review("7") })).toEqual([]);
    // The accepted review stands while the diff is the same, on whatever commit: one ask per change.
    expect(on(accepted, { ...laneO, owner_review: review("7") })).toEqual([]);
    // Dismissed, replaced, or the diff changed: revoked. The same review never counts for another diff.
    expect(on(accepted, { ...laneO, owner_review: null })).toEqual([{ action: "OwnerRevoke" }]);
    expect(on(accepted, { ...laneO, owner_review: review("8") })).toEqual([{ action: "OwnerRevoke" }]);
    expect(on(accepted, { ...laneO, diff_fp: b, owner_review: review("7") })).toEqual([{ action: "OwnerRevoke" }]);
    const moved = row({ id: "7", fp: a }, seenB);
    expect(on(moved, { ...laneO, diff_fp: b, owner_review: review("7") })).toEqual([]);
    // A later review takes it for the new diff; with several owners, none of them one showing at the diff's first reading.
    expect(on(moved, { ...laneO, diff_fp: b, owner_review: review("9") })).toEqual([{ action: "OwnerApprove", approval: { id: "9", fp: b } }]);
    expect(on(moved, { ...laneO, diff_fp: b, owner_review: review("7,9") })).toEqual([]);
    // The rule itself, even where the baseline missed it: a review accepted for a is never taken for b.
    expect(on(row({ id: "7", fp: a }, { fp: b, ids: [] }), { ...laneO, diff_fp: b, owner_review: review("7,9") })).toEqual([]);
    // Back on the accepted diff, the accepted review counts again; a review re-submitted for it too.
    expect(on(row({ id: "7", fp: a }, { fp: a, ids: ["7"] }), { ...laneO, owner_review: review("7") })).toEqual([{ action: "OwnerApprove", approval: { id: "7", fp: a } }]);
    expect(on(row({ id: "7", fp: a }, seenA), { ...laneO, owner_review: review("7,9") })).toEqual([{ action: "OwnerApprove", approval: { id: "7,9", fp: a } }]);
    // A partial set (some owned file without an approval) is never an approval, but its reviews are seen: one of them
    // showing at a diff's first reading does not become new when another owner completes the set (Devin, round 3).
    const partial = { state: "partial" as const, id: "7", present: "7", on_head: true };
    expect(on(row(null, seenA), { ...laneO, owner_review: partial })).toEqual([]);
    expect(on(accepted, { ...laneO, owner_review: partial })).toEqual([{ action: "OwnerRevoke" }]);
    expect(ownerSeen(row(null, null), { ...laneO, diff_fp: b, owner_review: partial })).toEqual({ fp: b, ids: ["7"] });
    expect(on(row(null, { fp: b, ids: ["7"] }), { ...laneO, diff_fp: b, owner_review: review("7,9") })).toEqual([]);
    // A review new since the baseline but reported on another head than the one this diff is of is not taken; the
    // accepted approval still stands off the head, so a clean update GitHub keeps it across is one ask (Instinct, round 5).
    const offHead = (id: string) => ({ state: "approved" as const, id, present: id, on_head: false });
    expect(on(row(null, seenA), { ...laneO, owner_review: offHead("7") })).toEqual([]);
    expect(on(accepted, { ...laneO, owner_review: offHead("7") })).toEqual([]);
    expect(on(row({ id: "7", fp: a }, { fp: a, ids: ["7"] }), { ...laneO, owner_review: offHead("7") })).toEqual([{ action: "OwnerApprove", approval: { id: "7", fp: a } }]);
    // A review already present but not counted (another owner's of the same path, behind a newer one) does not become
    // new when it is counted later, the newer one dismissed (Instinct, round 3).
    expect(on(row(null, { fp: a, ids: ["3", "5"] }), { ...laneO, owner_review: { state: "approved", id: "3", present: "3", on_head: true } })).toEqual([]);
    // No fingerprint (an unverified or cut compare): nothing is approved, and an accepted approval ends.
    expect(on(row(null, seenA), { ...laneO, diff_fp: null, owner_review: review("7") })).toEqual([]);
    expect(on(accepted, { ...laneO, diff_fp: null, owner_review: review("7") })).toEqual([{ action: "OwnerRevoke" }]);
    expect(on({ ...t, owner_reviews: { accepted: null, seen: seenA } }, { ...o, owner_review: review("7") })).toEqual([]); // not on the owner's paths
  });

  test("seen: the approvals showing at the first owner-lane reading of each diff, and only then", () => {
    const { t, o } = inCi();
    const laneO = { ...o, owner_lane: true };
    // Every approval present, not only the ones counted: 3 is another owner's of the same path, behind 5 (Instinct, round 3).
    expect(ownerSeen(t, { ...laneO, owner_review: { state: "approved", id: "5", present: "3,5", on_head: true } })).toEqual({ fp: o.diff_fp, ids: ["3", "5"] });
    const seen = { fp: o.diff_fp!, ids: [] };
    const known = { ...t, owner_reviews: { accepted: null, seen } };
    expect(ownerSeen(known, { ...laneO, owner_review: { state: "approved", id: "3", present: "3", on_head: true } })).toBe(seen); // the same diff: kept
    expect(ownerSeen(known, { ...laneO, diff_fp: fp("c") })).toEqual({ fp: fp("c"), ids: [] });
    expect(ownerSeen(known, { ...o, diff_fp: fp("c") })).toBe(seen); // off the lane, reviews are not read
    expect(ownerSeen(known, { ...laneO, diff_fp: null })).toBe(seen);
  });

  test("7: a final CI result on our head, consumed once", () => {
    const { t, o } = inCi();
    const ci = { sha: sha("abc"), state: "fail" as const, runs: [2, 1] };
    expect(on(t, { ...o, ci })).toEqual([{ action: "CIDone", result: "fail", runs: [2, 1] }]);
    expect(on({ ...t, ci_seen: [1, 2] }, { ...o, ci })).toEqual([]); // the same runs, read before a rerun registered
    expect(on(t, { ...o, ci: { ...ci, sha: sha("old") } })).toEqual([]); // another head
    expect(on(t, { ...o, ci: { ...ci, state: "pending" } })).toEqual([]);
    expect(on({ ...t, ci: "pass" }, { ...o, ci })).toEqual([]); // not waiting for CI
  });

  test("8: a check GitHub never closed, when CI waits for nothing else, is a CI error once a head (#383)", () => {
    const { t, o } = inCi();
    const ci = { sha: sha("abc"), state: "pending" as const, runs: [1, 2], unclosed: [2] };
    const error = [{ action: "CIDone", result: "error", runs: [2] }];
    expect(on(t, { ...o, ci })).toEqual(error); // the unclosed runs alone
    expect(on({ ...t, phase: "review" }, { ...o, ci })).toEqual([]); // not in ci
    expect(on({ ...t, ci: "error" }, { ...o, ci })).toEqual([]); // not waiting for CI
    expect(on({ ...t, ci_seen: [1] }, { ...o, ci })).toEqual([]); // a result on this head already
    expect(on({ ...t, env_used: t.max_env }, { ...o, ci })).toEqual([]); // no environment retry left
    expect(on(t, { ...o, ci: { ...ci, sha: sha("old") } })).toEqual([]); // another head
    expect(on(t, { ...o, ci: { ...ci, state: "pass" } })).toEqual([{ action: "CIDone", result: "pass", runs: [1, 2] }]); // rule 7's
    const { unclosed: _, ...waiting } = ci;
    expect(on(t, { ...o, ci: waiting })).toEqual([]); // none unclosed, or CI waits for something else
    expect(on({ ...t, env_used: t.max_env - 1 }, { ...o, ci })).toEqual(error);
    const all = { sha: sha("abc"), state: "pending" as const, runs: [2], unclosed: [2] };
    expect(on(t, { ...o, ci: all })).toEqual([{ action: "CIDone", result: "error", runs: [2, 2] }]); // every run: one twice
  });

  test("the rules come in their fixed order", () => {
    const { t, o } = inCi();
    const lane = { ...t, owner_lane: true, owner_ok: true };
    const all = on(lane, { ...o, state: "closed", head_sha: sha("x"), behind_by: 1, owner_review: null, ci: { sha: sha("abc"), state: "pass", runs: [9] } });
    expect(all.map((a) => a.action)).toEqual(["OtherClose", "OtherPush", "MainAdvances", "OwnerLaneChange", "OwnerRevoke", "CIDone"]);
  });

  test("helpers", () => {
    expect(sameRuns([3, 1], [1, 3])).toBe(true);
    expect(sameRuns([1], null)).toBe(false);
    expect(sameRuns([1], [1, 2])).toBe(false);
    const { t, o } = inCi();
    expect(ownerTakes({ ...t, owner_lane: true }, { ...o, diff_fp: null, owner_review: { state: "approved", id: "1", present: "1", on_head: true } })).toBe(null);
  });
});

describe("step applies the rules in order, each on the row the rules before it left", () => {
  test("a moved head with its CI already final: OtherPush, then CIDone on the new head", () => {
    const { run, t } = inCi();
    const h = sha("theirs");
    const r = run.send("PrObserved", run.read(t.id, { head_sha: h, diff_fp: fp("theirs"), ci: { sha: h, state: "pass", runs: [4] } }));
    expect(r.actions).toEqual(["OtherPush", "CIDone", "CiPass"]);
    expect(run.ticket(t.id)).toMatchObject({ head_sha: h, ci_seen: [4], phase: "review" });
  });
});

describe("an unclosed check through step (#383)", () => {
  test("one re-run of that run alone, nothing on a second sighting, and a late pass taken", () => {
    const { run, t } = inCi();
    const ci = { sha: sha("abc"), state: "pending" as const, runs: [1, 2], unclosed: [2] };
    const first = run.send("PrObserved", run.read(t.id, { ci }));
    expect(first.actions).toEqual(["CIDone", "CiEnv"]);
    expect(first.effects.filter((e) => e.kind === "RerunCi").map((e) => e.payload)).toEqual([{ ticket: t.id, sha: sha("abc"), runs: [2] }]);
    expect(run.ticket(t.id)).toMatchObject({ ci: "pending", ci_seen: [2], env_used: t.env_used + 1 });

    const again = run.send("PrObserved", run.read(t.id, { ci }));
    expect(again.actions).toEqual([]);
    expect(again.effects.filter((e) => e.kind === "RerunCi")).toEqual([]);

    const late = run.send("PrObserved", run.read(t.id, { ci: { sha: sha("abc"), state: "pass", runs: [1, 2] } }));
    expect(late.actions).toEqual(["CIDone", "CiPass"]);
    expect(run.ticket(t.id)).toMatchObject({ ci_seen: [1, 2], phase: "review" });
  });

  test.each([[[2]], [[1, 2, 3]]])("every run %j unclosed: nothing on a second sighting, and the same runs, closed, are a pass", (runs) => {
    const { run, t } = inCi();
    const ci = { sha: sha("abc"), state: "pending" as const, runs, unclosed: runs };
    expect(run.send("PrObserved", run.read(t.id, { ci })).actions).toEqual(["CIDone", "CiEnv"]);
    expect(run.send("PrObserved", run.read(t.id, { ci })).actions).toEqual([]);
    const late = run.send("PrObserved", run.read(t.id, { ci: { sha: sha("abc"), state: "pass", runs } }));
    expect(late.actions).toEqual(["CIDone", "CiPass"]);
    expect(run.ticket(t.id)).toMatchObject({ phase: "review" });
  });
});
