// A scenario's wait ends at once, with the park reason, when its ticket can move only if the owner acts (#207).
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { Owner } from "./owner.ts";
import { ownerAsks } from "./scenarios/common.ts";

const parked = { id: 17, phase: "parked", park_reason: "budget-env", waiting: { on: "owner:approve", detail: "budget-env" } };
const inCi = { id: 18, phase: "ci", park_reason: null, waiting: { on: "github:ci", detail: null } };
const askedAgain = { id: 19, phase: "owner", park_reason: null, head_sha: "bbbbbbbbbb", waiting: { on: "owner:github-review", detail: null } };
const server = createServer((req, res) => {
  const t = req.url === "/tickets/17" ? parked : req.url === "/tickets/19" ? askedAgain : inCi;
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ticket: t, events: [] }));
});
let o: Owner;
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  o = new Owner(() => `http://127.0.0.1:${(server.address() as AddressInfo).port}`, "t");
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

test("waiting for a phase a parked ticket cannot reach ends at once, naming the park reason", async () => {
  const start = Date.now();
  await expect(o.phase(17, "merged", 3 * 60 * 60 * 1000)).rejects.toThrow(
    "T17: not merged, and only the owner can move it: phase parked (parked: budget-env), waiting on owner:approve budget-env",
  );
  expect(Date.now() - start).toBeLessThan(5_000);
});

test("a parked ticket ends the wait even while the owner is about to act", async () => {
  await expect(o.phase(17, "merged", 3 * 60 * 60 * 1000, true)).rejects.toThrow(/^T17: not merged, and only the owner can move it: phase parked/);
});

// §6.5 explains every ask from the log: one, plus one per update whose reading showed no approval (#207).
test("an ask after an update that kept the approval is one too many; one after a dismissed update is due", () => {
  const read = (head: string, approved: boolean, id = "1", fp = "f") => ({
    head_sha: head, diff_fp: fp, owner_review: approved ? { state: "approved", id, present: id, on_head: true } : null,
  });
  const e = (kind: string, actions: string[], payload: unknown = null): any => ({ seq: 0, kind, actor: "x", payload, actions, rejected: null });
  const log = (kept: boolean) => [
    e("PrObserved", ["ToOwner"]), e("PrObserved", ["OwnerApprove"], read("h1", true)),
    e("BranchAnswered", ["UpdateBranch"], { observation: read("h2", kept) }),
    e("PrObserved", ["ToOwner"]), e("PrObserved", ["OwnerApprove"], read("h2", true)),
    e("MergeAnswered", ["MergeOk"], { outcome: "merged" }),
  ];
  const kept = ownerAsks(log(true), "h2");
  expect(kept).toMatchObject({ updates: ["kept"], toOwner: 2, ownerApprove: 2, unexplained: 1, endings: 0, approvalOnMergedHead: true });
  const dismissed = ownerAsks(log(false), "h2");
  expect(dismissed).toMatchObject({ updates: ["dismissed"], toOwner: 2, unexplained: 0, endings: 1, ended: { dismissedUpdate: 1 }, approvalOnMergedHead: true });
  // Muse's counterexample: an update before any approval dismissed nothing, so it explains no ask. The second ask
  // follows a person's push; the third follows nothing and is unexplained.
  const early = ownerAsks([
    e("BranchAnswered", ["UpdateBranch"], { observation: read("h1", false) }), e("PrObserved", ["ToOwner"]),
    e("PrObserved", ["OwnerApprove"], read("h1", true)), e("PrObserved", ["OtherPush"]), e("PrObserved", ["ToOwner"]),
    e("PrObserved", ["OwnerApprove"], read("h3", true)), e("PrObserved", ["ToOwner"]), e("PrObserved", ["OwnerApprove"], read("h3", true)),
    e("MergeAnswered", ["MergeOk"], { outcome: "merged" }),
  ], "h3");
  expect(early).toMatchObject({ updates: ["no-approval"], toOwner: 3, endings: 1, ended: { otherPush: 1 }, unexplained: 1 });
  // A refused merge that found the approval dismissed (core/step.test.ts) and a revoke on a plain reading are
  // dismissals too, and an update after one, with no approval standing, dismisses nothing more.
  const refused = ownerAsks([
    e("PrObserved", ["ToOwner"]), e("PrObserved", ["OwnerApprove"], read("h1", true)),
    e("MergeAnswered", ["MergeError", "OwnerRevoke", "ToOwner"], { outcome: "refused", observation: read("h1", false) }),
    e("PrObserved", ["OwnerApprove"], read("h1", true)), e("MergeAnswered", ["MergeOk"], { outcome: "merged" }),
  ], "h1");
  expect(refused).toMatchObject({ toOwner: 2, ownerApprove: 2, ended: { revoked: 1 }, unexplained: 0, approvalOnMergedHead: true });
  const revoked = ownerAsks([
    e("PrObserved", ["ToOwner"]), e("PrObserved", ["OwnerApprove"], read("h1", true)), e("PrObserved", ["OwnerRevoke"], read("h1", false)),
    e("BranchAnswered", ["UpdateBranch"], { observation: read("h2", false) }), e("PrObserved", ["ToOwner"]),
    e("PrObserved", ["OwnerApprove"], read("h2", true)), e("MergeAnswered", ["MergeOk"], { outcome: "merged" }),
  ], "h2");
  expect(revoked).toMatchObject({ updates: ["no-approval"], toOwner: 2, dismissed: 1, unexplained: 0 });
  // Each other way core clears owner_ok (core/ticket.ts) explains the next ask: a person's push, a lane
  // change, and a conflicting update whose rework pushes a new head (the update itself ends nothing).
  const after = (...between: any[]) => ownerAsks([
    e("PrObserved", ["ToOwner"]), e("PrObserved", ["OwnerApprove"], read("h1", true)), ...between,
    e("PrObserved", ["ToOwner"]), e("PrObserved", ["OwnerApprove"], read("h9", true)), e("MergeAnswered", ["MergeOk"], { outcome: "merged" }),
  ], "h9");
  expect(after(e("PrObserved", ["OtherPush"], read("h2", false)))).toMatchObject({ ended: { otherPush: 1 }, unexplained: 0 });
  expect(after(e("PrObserved", ["OwnerLaneChange"]))).toMatchObject({ ended: { laneChange: 1 }, unexplained: 0 });
  expect(after(e("BranchAnswered", ["UpdateBranch"], { outcome: "conflict", observation: read("h1", true) }), e("JobReported", ["BuildPush"])))
    .toMatchObject({ updates: ["conflict"], ended: { rebuilt: 1 }, unexplained: 0 });
  expect(after(e("BranchAnswered", ["UpdateBranch"], { outcome: "conflict", observation: read("h1", true) }))).toMatchObject({ endings: 0, unexplained: 1 });
  // Merged while the only reading of the merged head showed no approval.
  expect(ownerAsks(log(false).slice(0, 3).concat(log(false).slice(5)), "h2").approvalOnMergedHead).toBe(false);
  // #180: the merged head's last reading shows the reviews the standing approval took, for the diff they were taken for.
  const merged = (last: ReturnType<typeof read>) => ownerAsks([
    e("PrObserved", ["ToOwner"]), e("PrObserved", ["OwnerApprove"], read("h1", true)),
    e("PrObserved", [], last), e("MergeAnswered", ["MergeOk"], { outcome: "merged" }),
  ], "h1").approvalOnMergedHead;
  expect(merged(read("h1", true))).toBe(true);
  expect(merged(read("h1", true, "1", "g"))).toBe(false); // the same review, another diff
  expect(merged(read("h1", true, "2"))).toBe(false); // another review than the one taken
});

test("the owner about to act waits; a ticket the factory is moving waits its patience out", async () => {
  await expect(o.until(19, "merged", (t) => t.phase === "merged", 600, true)).rejects.toThrow(/^T19: not merged after 600 ms/);
  await expect(o.phase(18, "merged", 600)).rejects.toThrow(/^T18: not merged after 600 ms: phase ci, waiting on github:ci/);
});
