import { describe, expect, test } from "vitest";
import { EMPTY_SETTLE_MS } from "../../../server/github/fingerprint.ts";
import type { Reply, Seen } from "../fake-github.ts";
import { type Quirks, fakeSandbox } from "../fake-sandbox.ts";
import { GitHubError } from "../github.ts";
import type { Clock, Outcome, Probe } from "../sandbox.ts";
import { PROBES } from "./index.ts";

const probe = (n: number) => PROBES[n - 1] as Probe;

// Runs one probe against a fresh fake sandbox, then its cleanup, and checks the cleanup left
// nothing behind: no branch but main, no open PR.
async function run(n: number, quirks: Partial<Quirks> = {}, answer?: (req: Seen) => Reply | undefined): Promise<Outcome> {
  const s = await fakeSandbox(quirks, answer);
  try {
    const outcome = await probe(n).run(s.ctx);
    await s.cleanup();
    expect([...s.refs.keys()]).toEqual(["main"]);
    expect([...s.pulls.values()].filter((p) => p.state === "open")).toEqual([]);
    return outcome;
  } finally {
    await s.close();
  }
}

// An answer off GitHub's documented table for this call, as from a bad token or an outage.
const off =
  (method: string, path: RegExp, status: number, by?: string) =>
  (req: Seen): Reply | undefined =>
    req.method === method && path.test(req.path) && (by === undefined || req.authorization === `Bearer ${by}`)
      ? { status, body: { message: `off-table ${status}` } }
      : undefined;
const MERGE = /\/pulls\/\d+\/merge$/;

async function rejects(n: number, answer: (req: Seen) => Reply | undefined) {
  const s = await fakeSandbox({}, answer);
  try {
    await expect(probe(n).run(s.ctx)).rejects.toThrow(GitHubError);
  } finally {
    await s.close();
  }
}

describe("01 merge names the head", () => {
  test("GitHub refusing a merge that names another SHA passes", async () => {
    const o = await run(1);
    expect(o.status).toBe("pass");
    expect(o.observed).toMatchObject({ merge: { status: 409 }, merged: false });
    expect(o.observed.named).not.toBe(o.observed.head);
  });
  test("a merge that goes through fails", async () => expect((await run(1, { mergeIgnoresSha: true })).status).toBe("fail"));
  test("a refusal that merges anyway fails", async () => expect((await run(1, { refusesButMerges: true })).status).toBe("fail"));
  test("any other refusal is an error", async () => {
    for (const status of [401, 405, 422]) await rejects(1, off("PUT", MERGE, status));
  });
});

describe("02 merge behind main", () => {
  test("GitHub refusing a head behind main passes, once GitHub has computed it", async () => {
    const o = await run(2);
    expect(o.status).toBe("pass");
    expect(o.observed).toMatchObject({ mergeable_state: "behind", merge: { status: 405 }, merged: false });
  });
  test("a merge that goes through fails", async () => expect((await run(2, { mergeIgnoresBehind: true })).status).toBe("fail"));
  test("a refusal that merges anyway fails", async () => expect((await run(2, { refusesButMerges: true })).status).toBe("fail"));
  test("any other refusal is an error", async () => {
    let merges = 0;
    await rejects(2, (req) => (req.method === "PUT" && MERGE.test(req.path) && ++merges === 2 ? { status: 409, body: {} } : undefined));
  });
});

describe("03 merge needs approval", () => {
  test("GitHub refusing both Apps passes", async () => {
    const o = await run(3);
    expect(o.status).toBe("pass");
    expect(o.observed).toMatchObject({ reviewer: { status: 405 }, builder: { status: 405 }, merged: false });
  });
  test("a merge that goes through fails", async () => expect((await run(3, { mergeIgnoresApproval: true })).status).toBe("fail"));
  test("a refusal that merges anyway fails", async () => expect((await run(3, { refusesButMerges: true })).status).toBe("fail"));
  test("any other answer to either App is an error", async () => {
    for (const by of ["tr", "tb"]) for (const status of [401, 404, 409, 500]) await rejects(3, off("PUT", MERGE, status, by));
  });
});

describe("04 author cannot approve", () => {
  test("main moving before the merge (a rehearsal in the same sandbox, #207) still passes: the branch is brought up to date", async () => {
    let moved = false;
    const s: Awaited<ReturnType<typeof fakeSandbox>> = await fakeSandbox({}, (req) => {
      if (!moved && req.method === "POST" && req.path.endsWith("/reviews") && req.authorization === "Bearer tr") {
        moved = true;
        s.advanceMain({ "elsewhere.txt": "a rehearsal's merge\n" });
      }
      return undefined;
    });
    try {
      expect((await probe(4).run(s.ctx)).status).toBe("pass");
      expect(moved).toBe(true);
    } finally {
      await s.close();
    }
  });
  test("the author refused and the other App's approval counting passes", async () => {
    const o = await run(4);
    expect(o.status).toBe("pass");
    expect(o.observed).toMatchObject({ builder_approves_own: { status: 422 }, merge_after_reviewer_approval: { status: 200 } });
  });
  test("an author who can approve fails", async () => expect((await run(4, { authorCanApprove: true })).status).toBe("fail"));
  test("an App's approval that does not count fails", async () =>
    expect((await run(4, { appApprovalIgnored: true })).status).toBe("fail"));
  test("any other answer is an error", async () => {
    await rejects(4, off("POST", /\/reviews$/, 403, "tb"));
    await rejects(4, off("PUT", MERGE, 409));
  });
});

describe("05 a commit dismisses approvals", () => {
  test("an approval dismissed by the next commit passes, though GitHub shows it a moment late", async () => {
    const o = await run(5);
    expect(o.status).toBe("pass");
    expect(o.observed.review_state).toBe("DISMISSED");
  });
  test("an approval that survives fails", async () => expect((await run(5, { pushKeepsApproval: true })).status).toBe("fail"));
});

describe("06 a branch update and an approval", () => {
  // The fake follows REVIEW_ACROSS (server/sim/github.ts): each case's answer is recorded as GitHub gives it.
  test("records, for each way the head moves, where the approval is and the review decision", async () => {
    const o = await run(6);
    expect(o.status).toBe("answered");
    expect(o.observed).toMatchObject({
      api_update: {
        state: "APPROVED", on_head: true, review_decision: "APPROVED",
        before: { state: "APPROVED", commit_id: o.observed.approved_at }, review_by: "factory-reviewer[bot]",
        rules: { protection: { status: 403 }, dismiss_stale_reviews: null, rulesets: { status: 200, rules: [] } },
      },
      api_update_near: { state: "APPROVED", on_head: true, on_old_head: false },
      git_merge: { state: "APPROVED", on_head: true, on_old_head: false },
      git_push: { exit_code: 0 },
      content_push: { state: "DISMISSED", on_head: false },
    });
    const a = o.observed.api_update as { submitted_at: string; commit_id: string };
    expect(a.submitted_at).toMatch(/^2026-/);
    expect(a.commit_id).not.toBe(o.observed.approved_at);
  });
  test("a review decision GraphQL could not read is recorded in its case, apart from a null decision", async () => {
    const gql = (body: unknown) => (req: { method: string; path: string }) => (req.method === "POST" && req.path === "/graphql" ? { status: 200, body } : undefined);
    for (const body of [{ errors: [{ message: "Something went wrong" }] }, { data: { repository: { pullRequest: null } } }]) {
      const o = await run(6, {}, gql(body));
      expect(o.status).toBe("answered");
      for (const c of ["api_update", "api_update_near", "git_merge", "content_push"]) {
        expect(o.observed[c]).toMatchObject({ review_decision: null, review_decision_error: expect.stringMatching(/^not read: /) });
      }
      expect(o.observed.api_update).toMatchObject({ state: "APPROVED", on_head: true }); // the rest of the case stands
    }
    const o = await run(6, {}, gql({ data: { repository: { pullRequest: { reviewDecision: null } } } }));
    expect(o.observed).toMatchObject({ api_update: { review_decision: null, review_decision_error: null } });
  });
  test("records that the approval was dismissed", async () =>
    expect(await run(6, { updateDismisses: true })).toMatchObject({
      status: "answered",
      observed: { api_update: { state: "DISMISSED", on_head: false, review_decision: "REVIEW_REQUIRED" } },
    }));
});

describe("07 merge a branch", () => {
  test("a new commit at once and a distinct answer for a conflict passes", async () => {
    const o = await run(7);
    expect(o.status).toBe("pass");
    expect(o.observed).toMatchObject({
      clean: { status: 201, commit_read: 200, committer_login: "web-flow", verified: true },
      nothing_to_merge: { status: 204 },
      conflict: { status: 409 },
      invalid: { status: 404, message: "Head does not exist" },
    });
  });
  // Run 48788191511 answered 404 where the probe expected 422 (#195). Either passes, and is recorded.
  test("an empty head refused with 422 also passes, and the answer is recorded", async () => {
    const o = await run(7, { emptyHeadAnswer: 422 });
    expect(o.status).toBe("pass");
    expect(o.observed).toMatchObject({ invalid: { status: 422 } });
  });
  test("an empty head answered otherwise fails", async () => {
    for (const status of [400, 201]) expect((await run(7, { emptyHeadAnswer: status })).status).toBe("fail");
  });
  test("a merge commit without web-flow committer or unverified fails", async () => {
    expect((await run(7, { mergeCommitCommitter: "builder[bot]" })).status).toBe("fail");
    expect((await run(7, { mergeCommitVerified: false })).status).toBe("fail");
  });
  test("a conflict answered as a success fails", async () => expect((await run(7, { conflictAnswer: 204 })).status).toBe("fail"));
  test("a merge commit not readable at once fails", async () => expect((await run(7, { mergeCommitLate: true })).status).toBe("fail"));
  test("a commit that does not bring main in fails", async () =>
    expect((await run(7, { mergeCommitLacksMain: true })).status).toBe("fail"));
  test("a commit that does not sit on the branch fails", async () =>
    expect((await run(7, { mergeCommitLacksBranch: true })).status).toBe("fail"));
  test("any other answer to the clean merge is an error", async () => {
    let merges = 0;
    await rejects(7, (req) => (req.method === "POST" && req.path.endsWith("/merges") && ++merges === 1 ? { status: 422, body: {} } : undefined));
  });
  test("any other answer to the conflict is an error", async () => {
    for (const status of [404, 422]) {
      const s = await fakeSandbox({ conflictAnswer: status });
      try {
        await expect(probe(7).run(s.ctx)).rejects.toThrow(GitHubError);
      } finally {
        await s.close();
      }
    }
  });
});

describe("08 squash tree", () => {
  test("the merged tree equal to the head's passes", async () => {
    const o = await run(8);
    expect(o.status).toBe("pass");
    expect(o.observed.merged).not.toBe(o.observed.head);
  });
  test("a different tree fails", async () => expect((await run(8, { squashTreeDiffers: true })).status).toBe("fail"));
  test("GitHub deleting the merged branch first leaves the cleanup content", async () =>
    expect((await run(8, { deletesMergedBranches: true })).status).toBe("pass"));
});

describe("09 rerun failed jobs", () => {
  test("a new check run, pending then final, on the same head passes", async () => {
    const o = await run(9);
    expect(o.status).toBe("pass");
    const seen = o.observed.seen as { id: number; status: string }[];
    const first = (o.observed.first as { id: number }).id;
    expect(seen.filter((s) => s.id !== first).map((s) => s.status)).toEqual(["queued", "in_progress", "completed"]);
    expect(o.observed.rerun_while_running).toMatchObject({ status: 403 });
    expect(o.observed.before_workflow_runs).toMatchObject([{ status: "completed", run_attempt: 1 }]);
    expect(o.observed.while_running_workflow_runs).toMatchObject([{ status: "in_progress", run_attempt: 2 }]);
    expect(o.observed.after_workflow_runs).toMatchObject([{ status: "completed", run_attempt: 2 }]);
  });
  test("a rerun under the old id fails", async () => expect((await run(9, { rerunKeepsId: true })).status).toBe("fail"));
  test("a rerun never seen pending fails", async () => expect((await run(9, { rerunSkipsPending: true })).status).toBe("fail"));
});

describe("10 fingerprint", () => {
  test("equal across a clean update, different after a change, passes", async () => {
    const o = await run(10);
    expect(o.status).toBe("pass");
    expect(o.observed.before).toBe(o.observed.after_update);
    expect(o.observed.after_change).not.toBe(o.observed.after_update);
  });
  test("records whether a main edit two lines from the change moves the fingerprint, without judging it", async () => {
    const o = await run(10);
    expect(o.status).toBe("pass");
    expect(o.observed.near_edit_keeps_fingerprint).toBe(false);
    expect(o.observed.after_near_edit).not.toBe(o.observed.after_update);
  });
  test("a comparison that keeps main's changes after the update fails", async () =>
    expect((await run(10, { compareKeepsForkPoint: true })).status).toBe("fail"));
  test("a fingerprint that does not change with the content fails", async () =>
    expect((await run(10, { compareStale: true })).status).toBe("fail"));
  test("records no lag when every comparison has its files at once", async () => {
    const o = await run(10);
    expect(o.observed.compare_lagged).toBe(false);
    expect((o.observed.lag as { reads: number }[]).map((l) => l.reads)).toEqual([1, 1, 1, 1, 1]);
  });
  // Run 48788191511: the first comparison after the push answered 200 with no files (#195).
  test("waits out a comparison that lags with no files, and records the lag", async () => {
    const o = await run(10, { compareLagReads: 2 });
    expect(o.status).toBe("pass");
    expect(o.observed.compare_lagged).toBe(true);
    const lag = o.observed.lag as { compare: string; reads: number; waited_ms: number; first_empty: unknown }[];
    expect(lag[0]).toEqual({
      compare: "by-sha", reads: 3, waited_ms: 6000,
      first_empty: { status: "ahead", ahead_by: 1, behind_by: 0, total_commits: 1 }, missing_files: 0, wrong_merge_base: 0,
    });
    expect(o.observed.before).toBe(o.observed.after_update);
    expect(o.observed).toMatchObject({ lag_within_window: true, wrong_merge_base_seen: false, files_missing_seen: false, settle_window_ms: EMPTY_SETTLE_MS });
  });
  // #201: a lag the adapter would have reported unverified (EMPTY_SETTLE_MS) fails the run; 3 s polls, so 10 empty reads wait 30 s.
  test("a comparison lagging as long as the adapter's window fails the run and says so", async () => {
    const o = await run(10, { compareLagReads: 10 });
    expect(o.status).toBe("fail");
    expect(o.observed).toMatchObject({ lag_within_window: false });
    expect((o.observed.lag as { waited_ms: number }[])[0]!.waited_ms).toBe(EMPTY_SETTLE_MS);
    expect((await run(10, { compareLagReads: 9 })).observed).toMatchObject({ lag_within_window: true });
  });
  // #201: the adapter vouches for an empty diff by the tree of the merge base an answer names; a lagging
  // answer naming another one (here, the head's fork point after the update) fails the run.
  test("a lagging comparison that names a wrong merge base fails the run and says so", async () => {
    const o = await run(10, { compareLagReads: 1, compareLagWrongBase: true });
    expect(o.status).toBe("fail");
    expect(o.observed).toMatchObject({ wrong_merge_base_seen: true });
    expect((await run(10, { compareLagReads: 1 })).observed).toMatchObject({ wrong_merge_base_seen: false });
  });
  // Each compare takes 100 ms, so the first one with files ends at 121 s: past the bound, though poll saw it done.
  test("a comparison that catches up only after the bound is an error that says so", async () => {
    let clock: Clock | null = null;
    const s = await fakeSandbox({ compareLagReads: 39 }, (req) => {
      if (req.method === "GET" && req.path.includes("/compare/")) void clock?.sleep(100);
      return undefined;
    });
    clock = s.ctx.clock;
    try {
      await expect(probe(10).run(s.ctx)).rejects.toThrow(/caught up only after 121s, past the 120s bound/);
    } finally {
      await s.close();
    }
  });
  // An answer with no `files` array is not an empty diff: it is waited out and counted on its own.
  test("records a comparison answered with no files array apart from an empty one", async () => {
    let first = true;
    const o = await run(10, {}, (req) => {
      if (req.method !== "GET" || !req.path.includes("/compare/") || !first) return undefined;
      first = false;
      return { status: 200, body: { status: "ahead" } };
    });
    expect(o.status).toBe("pass");
    expect((o.observed.lag as unknown[])[0]).toMatchObject({ compare: "by-sha", reads: 2, missing_files: 1, first_empty: null });
    expect(o.observed).toMatchObject({ files_missing_seen: true });
  });
  test("a comparison that never catches up is an error that says so", async () => {
    const s = await fakeSandbox({ compareLagReads: 1000 });
    try {
      await expect(probe(10).run(s.ctx)).rejects.toThrow(/still had no files after 120s and 41 reads/);
    } finally {
      await s.close();
    }
  });
});

describe("11 CODEOWNERS paths", () => {
  test("records the owners GitHub asks for each path, once GitHub shows them", async () => {
    const o = await run(11);
    expect(o.status).toBe("answered");
    expect(o.observed).toEqual({
      codeowners: { path: "CODEOWNERS", text: "/owned/ @leo\n/.github/ @leo\n" },
      owners: {
        "owned/probe-11.txt": { users: ["leo"], teams: [] },
        "owned/deep/probe-11.txt": { users: ["leo"], teams: [] },
        "Owned/probe-11.txt": { users: [], teams: [] },
        "owned-not/probe-11.txt": { users: [], teams: [] },
        "probes/owned/probe-11.txt": { users: [], teams: [] },
        "probes/probe-11.txt": { users: [], teams: [] },
      },
    });
  });
  // Pins the poll window: with it cut (20s, 1ms), GitHub still has the reviewers hidden and the
  // probe would record "no owner". At a full minute it waits long enough to record them.
  test("records the owner when GitHub is slow to ask", async () => {
    const o = await run(11, { ownersHiddenReads: 10 });
    expect(o.status).toBe("answered");
    expect(o.observed).toMatchObject({ owners: { "owned/probe-11.txt": { users: ["leo"], teams: [] } } });
  });
});

describe("12 token scope", () => {
  test("a read-only token for one repository that can read and not write passes", async () => {
    const o = await run(12);
    expect(o.status).toBe("pass");
    expect(o.observed).toMatchObject({ permissions: { contents: "read" }, repositories: ["o/r"], write: { status: 403 } });
  });
  test("a token that keeps its write access fails, and its branch is cleaned up", async () =>
    expect((await run(12, { tokenScopeIgnored: true })).status).toBe("fail"));
  test("a token for more than one repository, or for another, fails", async () => {
    expect((await run(12, { tokenRepositories: ["o/r", "o/other"] })).status).toBe("fail");
    expect((await run(12, { tokenRepositories: ["o/other"] })).status).toBe("fail");
  });
  test("a token with any write permission fails", async () => expect((await run(12, { tokenExtraWrite: true })).status).toBe("fail"));
  test("any other answer to the write is an error", async () => {
    for (const status of [401, 404, 422]) await rejects(12, off("POST", /\/git\/refs$/, status));
  });
});

describe("13 cancelled run", () => {
  test("a cancelled run concluding cancelled passes", async () => {
    const o = await run(13);
    expect(o.status).toBe("pass");
    expect(o.observed).toMatchObject({ cancel: 202, conclusion: "cancelled" });
  });
  test("waits when the workflow run lags behind the first check run", async () => {
    const o = await run(13, { suiteRunHiddenReads: 3 });
    expect(o.status).toBe("pass");
    expect(o.observed).toMatchObject({ cancel: 202, conclusion: "cancelled" });
  });
  test("a cancelled run concluding failure fails", async () =>
    expect((await run(13, { cancelConcludes: "failure" })).status).toBe("fail"));
  test("a run that finished before the cancel is an error, not a pass", async () => {
    const s = await fakeSandbox({ ciFinishesBeforeCancel: true });
    try {
      await expect(probe(13).run(s.ctx)).rejects.toThrow(/ci completed before it could be cancelled: success/);
    } finally {
      await s.close();
    }
  });
});

describe("14 conversation resolution", () => {
  test("blocked by a thread and not by a comment passes", async () => {
    const o = await run(14);
    expect(o.status).toBe("pass");
    expect(o.observed).toMatchObject({ with_thread: { merge: { status: 405 } }, with_comment_only: { merge: { status: 200 } } });
  });
  test("a thread that does not block fails", async () => expect((await run(14, { threadsDoNotBlock: true })).status).toBe("fail"));
  test("a comment that blocks fails", async () => expect((await run(14, { commentsBlock: true })).status).toBe("fail"));
  test("any other answer to either merge is an error", async () => {
    for (const nth of [1, 2])
      for (const status of [409, 422]) {
        let merges = 0;
        await rejects(14, (req) => (req.method === "PUT" && MERGE.test(req.path) && ++merges === nth ? { status, body: {} } : undefined));
      }
  });
});

describe("15 .github/ is an owner path", () => {
  test("the owner asked for and the merge refused without him passes, and a workflow write is recorded as refused", async () => {
    const o = await run(15);
    expect(o.status).toBe("pass");
    expect(o.observed).toEqual({
      owners: ["leo"],
      mergeable_state: "blocked",
      merge: { status: 405, message: "Pull Request is not mergeable" },
      merged: false,
      control: "clean",
      workflow_write: { status: 403, message: "Resource not accessible by integration" },
    });
  });
  test("a CODEOWNERS without .github/ fails: no owner is asked and the merge goes through", async () => {
    const o = await run(15, { codeowners: "/owned/ @leo\n" });
    expect(o.status).toBe("fail");
    expect(o.observed).toMatchObject({ owners: [], merge: { status: 200 }, merged: true });
  });
  test("an owner asked for but not required fails", async () => {
    const o = await run(15, { ownerReviewNotRequired: true });
    expect(o.status).toBe("fail");
    expect(o.observed).toMatchObject({ owners: ["leo"], merged: true });
  });
  test("a refusal that merges anyway fails", async () => expect((await run(15, { refusesButMerges: true })).status).toBe("fail"));
  test("an App approval that does not count fails, by the control, even with the owner not required", async () => {
    for (const quirks of [{ appApprovalIgnored: true }, { appApprovalIgnored: true, ownerReviewNotRequired: true }]) {
      const o = await run(15, quirks);
      expect(o).toMatchObject({ status: "fail", observed: { owners: ["leo"], merged: false, control: "blocked" } });
    }
  });
  test("a merge answered as done that did not happen fails", async () =>
    expect((await run(15, {}, off("PUT", MERGE, 200))).status).toBe("fail"));
  test("a merge refused with no owner asked fails", async () =>
    expect(await run(15, { ownersHiddenReads: 1000 })).toMatchObject({ status: "fail", observed: { owners: [], merge: { status: 405 } } }));
  test("records the owner when GitHub is slow to ask", async () =>
    expect(await run(15, { ownersHiddenReads: 10 })).toMatchObject({ status: "pass", observed: { owners: ["leo"] } }));
  test("records a workflow write that GitHub accepts, without judging it, and cleans up its branch", async () =>
    expect(await run(15, { workflowsWritable: true })).toMatchObject({ status: "pass", observed: { workflow_write: { status: 201 } } }));
  test("any other answer to the merge is an error", async () => {
    for (const status of [401, 409, 422]) await rejects(15, off("PUT", MERGE, status));
  });
});

describe("16 merge already-merged PR", () => {
  test("records the second merge 200 and confirms PR stays merged", async () => {
    const o = await run(16);
    expect(o.status).toBe("answered");
    expect(o.observed).toMatchObject({
      first: { status: 200 },
      again: { status: 200 },
      merged: true,
      state: "closed",
    });
  });
});

describe("17 git push workflow file", () => {
  test("passes when git push of a workflow file by the builder App is refused", async () => {
    const o = await run(17);
    expect(o.status).toBe("pass");
    expect(o.observed).toMatchObject({ exit_code: 1 });
  });
  test("fails if the builder App can git push a workflow file", async () => {
    expect((await run(17, { gitPushWorkflowAllowed: true })).status).toBe("fail");
  });
});

test("the fake sandbox uses the real CODEOWNERS matcher and counts deletions under owner paths (#121)", async () => {
  // General CODEOWNERS glob syntax (`* @leo`) is handled by server/github/codeowners.ts.
  const s = await fakeSandbox({ codeowners: "* @leo\n" });
  try {
    const o = await probe(15).run(s.ctx);
    expect(o.observed).toMatchObject({ owners: ["leo"] });
  } finally {
    await s.close();
  }

  // Deleting an owned file (.github/workflows/ci.yml) triggers owner review in the fake sandbox.
  const s2 = await fakeSandbox({ codeowners: "/.github/ @leo\n", workflowsWritable: true, ownersHiddenReads: 0 });
  try {
    const b = s2.ctx.builder;
    await b.putFile("main", ".github/workflows/ci.yml", "name: ci\n", null);
    const mainSha = (await b.getRef("main")).body.object.sha as string;
    const branch = "delete-wf";
    await b.createBranch(branch, mainSha);
    const wfSha = (await b.getFile(".github/workflows/ci.yml", branch)).body.sha as string;
    // S2: wrong blob sha on DELETE returns 409 and leaves the file intact.
    const badDel = await b.deleteFile(branch, ".github/workflows/ci.yml", "0000000000000000000000000000000000000000");
    expect(badDel.status).toBe(409);
    await b.deleteFile(branch, ".github/workflows/ci.yml", wfSha);
    const pr = await b.openPr(branch, "delete workflow");
    const detail = await b.getPr(pr.body.number);
    expect(detail.body.requested_reviewers.map((u: { login: string }) => u.login)).toEqual(["leo"]);
  } finally {
    await s2.close();
  }

  // S1: PR touching two owner paths with different owners requests the union of both owners.
  const s3 = await fakeSandbox({ codeowners: "/a/ @alice\n/b/ @bob\n", ownersHiddenReads: 0 });
  try {
    const b = s3.ctx.builder;
    const mainSha = (await b.getRef("main")).body.object.sha as string;
    const branch = "two-owners";
    await b.createBranch(branch, mainSha);
    await b.putFile(branch, "a/one.txt", "1\n", null);
    await b.putFile(branch, "b/two.txt", "2\n", null);
    const pr = await b.openPr(branch, "touch two owned paths");
    const detail = await b.getPr(pr.body.number);
    expect(detail.body.requested_reviewers.map((u: { login: string }) => u.login).sort()).toEqual(["alice", "bob"]);
  } finally {
    await s3.close();
  }
});
