// A scenario's wait ends at once, with the park reason, when its ticket can move only if the owner acts (#207).
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { STUCK_MS, waits } from "../../core/test/load.ts";
import { Owner } from "./owner.ts";
import { ONLINE_MS } from "../../server/owner.ts";
import { RUNNER_ONLINE_MS, ownerAsks, runnerOnline } from "./scenarios/common.ts";
import { runnerDiesWith } from "./scenarios/s3-runner-dies.ts";
import type { World } from "./world.ts";

const parked = { id: 17, phase: "parked", park_reason: "budget-env", waiting: { on: "owner:approve", detail: "budget-env" } };
const inCi = { id: 18, phase: "ci", park_reason: null, waiting: { on: "github:ci", detail: null } };
const askedAgain = { id: 19, phase: "owner", park_reason: null, head_sha: "bbbbbbbbbb", waiting: { on: "owner:github-review", detail: null } };
const merged = { id: 20, phase: "merged", park_reason: null, env_used: 0, archived: false, waiting: { on: "nothing", detail: null } };
const archived = { ...inCi, id: 21, archived: true };
const server = createServer((req, res) => {
  const t = { "/tickets/17": parked, "/tickets/19": askedAgain, "/tickets/20": merged, "/tickets/21": archived }[req.url!] ?? inCi;
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ticket: t, events: [] }));
});
let o: Owner;
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  o = new Owner(() => `http://127.0.0.1:${(server.address() as AddressInfo).port}`, "t");
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

test("waiting for a phase a parked ticket cannot reach fails without waiting out its deadline, naming the park reason", async () => {
  const asked = waits();
  await expect(o.phase(17, "merged", 3 * 60 * 60 * 1000)).rejects.toThrow(
    "T17: not merged, and only the owner can move it: phase parked (parked: budget-env), waiting on owner:approve budget-env",
  );
  expect(asked).not.toContain(250); // the wait between two reads
});

test("a parked ticket ends the wait even while the owner is about to act", async () => {
  const asked = waits();
  await expect(o.phase(17, "merged", 3 * 60 * 60 * 1000, true)).rejects.toThrow(/^T17: not merged, and only the owner can move it: phase parked/);
  expect(asked).not.toContain(250); // the wait between two reads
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

// #237: §6.3 waited three hours for an expiry on a ticket that had merged. Nothing moves a merged or archived ticket.
test("a wait on a merged or archived ticket fails without waiting out its deadline unless it is met; one met there returns", async () => {
  const asked = waits();
  await expect(o.until(20, "expired", (t) => t.env_used >= 1, 3 * 60 * 60 * 1000)).rejects.toThrow(
    "T20: not expired, and nothing moves it now: phase merged, waiting on nothing ",
  );
  await expect(o.until(20, "asked again", (t) => t.waiting.on === "owner:github-review", 3 * 60 * 60 * 1000, true)).rejects.toThrow(/^T20: not asked again, and nothing moves it now/);
  await expect(o.phase(21, "merged", 3 * 60 * 60 * 1000, true)).rejects.toThrow(/^T21: not merged, and nothing moves it now: phase ci, .* \(archived\)$/);
  expect(asked).not.toContain(250); // the wait between two reads
  expect((await o.phase(20, "merged", 600)).id).toBe(20);
  expect((await o.until(20, "merged, or asking the owner again", (t) => t.phase === "merged" || t.waiting.on === "owner:github-review", 600, true)).id).toBe(20);
});

test("a scenario counts a runner online as the server does", () => {
  expect(RUNNER_ONLINE_MS).toBe(ONLINE_MS);
});

// #237: a runner seen as online that never leases the job fails within the short pre-kill bound, not 3h patience.
test("§6.3 fails, naming its short pre-kill bound and not waiting out its patience, when an online runner never takes the job (#237)", async () => {
  let kills = 0;
  let starts = 0;
  const fakeOwner: Owner = Object.create(o);
  fakeOwner.runners = async () => [{ id: 1, name: "mac-1", enabled: true, last_seen_at: Date.now() }];
  fakeOwner.create = async () => 18;
  fakeOwner.approve = async () => {};
  const w = {
    owner: fakeOwner,
    patienceMs: 3 * 60 * 60 * 1000,
    configText: JSON.stringify({ timers: { lease_ttl_s: 4 } }),
    body: (words: string) => words,
    log: () => {},
    killRunner: async () => { kills++; },
    startRunner: async () => { starts++; },
  } as unknown as World;
  await runnerOnline(w, 1_000);
  const start = Date.now();
  await expect(runnerDiesWith(undefined, 500).run(w)).rejects.toThrow(/^T18: not waiting on job:running after 500 ms/);
  expect(Date.now() - start).toBeLessThan(STUCK_MS);
  expect(kills).toBe(0);
  expect(starts).toBe(0);
});
