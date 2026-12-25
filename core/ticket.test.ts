// core/ticket.ts on hand-built states, for what the conformance check cannot
// see: it compares the set of next states over all of an action's parameter
// values, so it misses a value mapped to the wrong result, and in every
// reachable merge the merge record is all TRUE.
import { describe, expect, test } from "vitest";
import * as T from "./ticket.ts";
import type { MergeRec, TicketState } from "./ticket.ts";

const init = T.Init(2, 3);
const approved: TicketState = { ...init, approved: true, specOk: true, approvalNo: 1 };

describe("BuildPush", () => {
  const s: TicketState = { ...approved, phase: "build", job: "build", jobFresh: true };
  // upToDate' \in BOOLEAN /\ ownerLane' \in BOOLEAN
  test.each(T.HEADS)("takes upToDate $upToDate and ownerLane $ownerLane from its head", (h) => {
    expect(T.BuildPush(s, h)).toEqual({
      ...s,
      pr: "open", ci: "pending", ciRetried: false,
      upToDate: h.upToDate, ownerLane: h.ownerLane,
      ownerOk: false, yes: [], pinned: false,
      phase: "ci", job: "none", jobFresh: false, slot: false,
    });
  });
});

describe("OtherPush", () => {
  const s: TicketState = {
    ...approved, phase: "queued", pr: "open", ci: "pass", ciRetried: true, ownerLane: true, ownerOk: true, yes: ["claude"], revAt: 1,
  };
  // NewHead /\ upToDate' \in BOOLEAN /\ ownerLane' \in BOOLEAN
  test.each(T.HEADS)("takes upToDate $upToDate and ownerLane $ownerLane from its head", (h) => {
    expect(T.OtherPush(s, h)).toEqual({
      ...s,
      ci: "pending", ciRetried: false,
      upToDate: h.upToDate, ownerLane: h.ownerLane,
      ownerOk: false, yes: [], pinned: false, jobFresh: false,
    });
  });
});

describe("CIDone", () => {
  const s: TicketState = { ...approved, phase: "ci", pr: "open", ci: "pending" };
  // ci' \in {"pass", "fail", "error"}
  test.each(T.CI_RESULTS)("sets ci to %s", (r) => {
    expect(T.CIDone(s, r)).toEqual({ ...s, ci: r });
  });
});

describe("UpdateBranch", () => {
  // MayUpdate holds, the owner approved, one rework of two is used.
  const s: TicketState = {
    ...approved, phase: "merge", slot: true, pr: "open", ci: "pass", ciRetried: true, upToDate: false,
    ownerLane: true, ownerOk: true, yes: ["claude"], revAt: 1, work: 1,
  };
  // upToDate' = TRUE /\ NewHead /\ pinned' = FALSE ... Go("ci", TRUE) /\ UNCHANGED work
  const clean = { ...s, upToDate: true, ci: "pending", ciRetried: false, pinned: false, phase: "ci", slot: true };

  // ownerOk' \in {ownerOk, FALSE}
  test("clean-kept keeps the owner's approval", () => {
    expect(T.UpdateBranch(s, "clean-kept")).toEqual({ ...clean, ownerOk: true });
  });
  test("clean-dismissed clears the owner's approval", () => {
    expect(T.UpdateBranch(s, "clean-dismissed")).toEqual({ ...clean, ownerOk: false });
  });
  // Rework  \* a conflict: a build resolves it ... UNCHANGED <<upToDate, ci, ciRetried, pinned, ownerOk>>
  test("conflict is a rework", () => {
    expect(T.UpdateBranch(s, "conflict")).toEqual({ ...s, work: 2, phase: "build", job: "build", jobFresh: true, slot: false });
  });
  // ELSE EndJob("parked") /\ UNCHANGED work
  test("conflict with the work budget spent parks", () => {
    const spent: TicketState = { ...s, work: 2 };
    expect(T.UpdateBranch(spent, "conflict")).toEqual({ ...spent, phase: "parked", job: "none", jobFresh: false, slot: false });
  });
});

describe("MergeOk records the facts at the merge", () => {
  // MergeOk's guard holds: phase merging, and MergeAllowed (pr open, pinned, upToDate).
  const s: TicketState = {
    ...approved, phase: "merging", slot: true, pinned: true, pr: "open", ci: "pass", upToDate: true, yes: ["claude"], revAt: 1,
  };
  const merged = (x: TicketState, rec: MergeRec) => ({ ...x, pinned: false, phase: "merged", slot: false, mergeRec: rec });
  const all: MergeRec = { tested: true, reviewed: true, owner: true, approved: true };

  test("all four facts hold", () => {
    expect(T.MergeOk(s)).toEqual(merged(s, all));
  });
  // tested |-> (ci = "pass" /\ upToDate). upToDate FALSE cannot be tested: the guard needs it.
  test("ci not pass: not tested", () => {
    const x: TicketState = { ...s, ci: "pending" };
    expect(T.MergeOk(x)).toEqual(merged(x, { ...all, tested: false }));
  });
  // reviewed |-> (need \subseteq yes /\ revAt = nApprove)
  test("a required seat has not approved: not reviewed", () => {
    const x: TicketState = { ...s, yes: [] };
    expect(T.MergeOk(x)).toEqual(merged(x, { ...all, reviewed: false }));
  });
  test("a review under an earlier approval: not reviewed", () => {
    const x: TicketState = { ...s, revAt: 0 };
    expect(T.MergeOk(x)).toEqual(merged(x, { ...all, reviewed: false }));
  });
  // owner |-> OwnerDone, where OwnerDone == ~ownerLane \/ ownerOk
  test("the owner's lane without the owner's approval: owner false", () => {
    const x: TicketState = { ...s, ownerLane: true, ownerOk: false };
    expect(T.MergeOk(x)).toEqual(merged(x, { ...all, owner: false }));
  });
  test("the owner's lane with the owner's approval: owner true", () => {
    const x: TicketState = { ...s, ownerLane: true, ownerOk: true };
    expect(T.MergeOk(x)).toEqual(merged(x, all));
  });
  // approved |-> Current, where Current == approved /\ specOk
  test("approved false: not approved", () => {
    const x: TicketState = { ...s, approved: false };
    expect(T.MergeOk(x)).toEqual(merged(x, { ...all, approved: false }));
  });
  test("specOk false: not approved", () => {
    const x: TicketState = { ...s, specOk: false };
    expect(T.MergeOk(x)).toEqual(merged(x, { ...all, approved: false }));
  });
});

describe("Born", () => {
  test("a ticket is born building on a current approval that is nobody's yet; never while the factory is halted", () => {
    expect(T.Born(2, 3, false)).toEqual({ ...init, approved: true, specOk: true, phase: "build", job: "build", jobFresh: true });
    expect(T.Born(2, 3, true)).toBeNull();
  });
});

describe("two seats", () => {
  const both = ["claude", "instinct"] as const;
  const s: TicketState = { ...approved, need: both, phase: "review", job: "review", open: both, fresh: both, pr: "open", ci: "pass" };
  test("one approval leaves the other's job; the second goes on, in either order", () => {
    for (const [a, b] of [["claude", "instinct"], ["instinct", "claude"]] as const) {
      const one = T.ReviewApprove(s, a)!;
      expect(one).toEqual({ ...s, yes: [a], revAt: 1, open: [b], fresh: [b] });
      expect(T.ReviewApprove(one, b)).toMatchObject({ phase: "queued", yes: both, open: [] });
    }
  });
  test("the first changes ends both jobs and spends one rework", () => {
    expect(T.ReviewChanges(s, "instinct")).toMatchObject({ phase: "build", work: 1, open: [], fresh: [] });
  });
  test("an approval outlives a rework that pushed nothing, and only the other seat is asked again", () => {
    const back = T.BuildNoChange(T.ReviewChanges(T.ReviewApprove(s, "claude")!, "instinct")!)!;
    expect(back).toMatchObject({ phase: "ci", yes: ["claude"], open: [], work: 1 });
    expect(T.CiPass(back)).toMatchObject({ phase: "review", open: ["instinct"], fresh: ["instinct"] });
  });
  test("a seat turned off is not waited for, and one turned on is asked", () => {
    const one = T.ReviewApprove(s, "claude")!;
    expect(T.SetSeats(one, ["claude"])).toMatchObject({ phase: "queued", need: ["claude"] });
    expect(T.SetSeats({ ...one, need: ["claude"], phase: "queued", job: "none", open: [], fresh: [] }, both)).toMatchObject({ phase: "queued", need: both });
    expect(T.SetSeats(s, [])).toBeNull();
    expect(T.SetSeats({ ...s, phase: "merging" }, ["claude"])).toBeNull();
  });
});
