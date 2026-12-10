// The seven rules of core/observe.ts, one at a time, on a ticket in `ci` with an open PR.
import { describe, expect, test } from "vitest";
import { actionsFromReading, ownerApproved, sameRuns } from "./observe.ts";
import { Run, fp, reading, sha } from "./test/fixture.ts";
import type { Observation, TicketRow } from "./types.ts";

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

  test("5 and 6: the owner's approval counts only for the current diff", () => {
    const { t, o } = inCi();
    const lane = { ...t, owner_lane: true };
    const laneO = { ...o, owner_lane: true };
    const approval = { state: "approved" as const, sha: sha("abc"), fp: t.diff_fp! };
    expect(on(lane, { ...laneO, owner_review: approval })).toEqual([{ action: "OwnerApprove", sha: sha("abc") }]);
    expect(on(lane, { ...laneO, owner_review: { ...approval, fp: fp("old") } })).toEqual([]);
    expect(on({ ...lane, owner_ok: true }, { ...laneO, owner_review: { ...approval, fp: fp("old") } })).toEqual([{ action: "OwnerRevoke" }]);
    expect(on({ ...lane, owner_ok: true }, { ...laneO, owner_review: null })).toEqual([{ action: "OwnerRevoke" }]);
    expect(on({ ...lane, owner_ok: true }, { ...laneO, owner_review: approval })).toEqual([]);
    expect(on(t, { ...o, owner_review: approval })).toEqual([]); // not on the owner's paths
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
    const { o } = inCi();
    expect(ownerApproved({ ...o, diff_fp: null, owner_review: { state: "approved", sha: sha("a"), fp: "x" } })).toBe(false);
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
