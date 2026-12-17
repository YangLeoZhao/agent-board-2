// The fake against the real thing: each situation the probes put to GitHub on Dec 10,
// 2026, put to scripts/e2e/fake-github.ts over HTTP as the two Apps, compared with what
// GitHub answered (scripts/e2e/recorded.json, from issue #156). A difference fails.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, test } from "vitest";
import { FakeGitHub } from "./fake-github.ts";

const R = JSON.parse(readFileSync(new URL("recorded.json", import.meta.url), "utf8")).results;
const BUILDER = "factory-builder-ylz[bot]";
const REVIEWER = "factory-reviewer-ylz[bot]";
let gh: FakeGitHub;
const tok: Record<string, string> = {};

async function api(who: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${gh.url}/repos/owner/sandbox${path}`, {
    method, headers: { authorization: `Bearer ${tok[who]}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}
const message = (r: { status: number; body: any }) => ({ status: r.status, message: r.body?.message ?? null });

let n = 0;
// A branch with one commit by the builder, its PR, and (unless `ci` says otherwise) CI passed on it.
async function pr(files: Record<string, string> = { [`src/f${++n}.py`]: `x = ${n}\n` }): Promise<{ number: number; head: string; branch: string }> {
  const branch = `factory/T${++n}-1`;
  gh.git(["update-ref", `refs/heads/${branch}`, gh.branchSha("main")!]);
  const head = gh.commit(branch, files, BUILDER, "a build");
  const r = await api(BUILDER, "POST", "/pulls", { title: `T${n}`, head: branch, base: "main", body: "" });
  expect(r.status).toBe(201);
  return { number: r.body.number, head, branch };
}
const ciDone = (sha: string) =>
  expect.poll(async () => (await api(REVIEWER, "GET", `/commits/${sha}/check-runs`)).body.check_runs.every((c: any) => c.status === "completed"), { timeout: 5000 }).toBe(true);
const approve = (who: string, p: { number: number; head: string }) => api(who, "POST", `/pulls/${p.number}/reviews`, { commit_id: p.head, event: "APPROVE" });
const merge = (p: { number: number }, sha: string) => api(REVIEWER, "PUT", `/pulls/${p.number}/merge`, { sha, merge_method: "squash" });
const reviewState = async (p: { number: number }) => (await api(REVIEWER, "GET", `/pulls/${p.number}/reviews`)).body.at(-1).state;

beforeAll(async () => {
  gh = await new FakeGitHub({ repo: "owner/sandbox", owner: "YangLeoZhao", installations: { "11": BUILDER, "22": REVIEWER }, ciMs: 450 }).start();
  for (const [id, who] of [["11", BUILDER], ["22", REVIEWER]]) {
    const r = await fetch(`${gh.url}/app/installations/${id}/access_tokens`, { method: "POST", headers: { authorization: "Bearer fake.jwt.value" } });
    tok[who!] = ((await r.json()) as { token: string }).token;
  }
});
afterAll(() => gh?.close());

test("01: a merge naming a sha that is not the head", async () => {
  const p = await pr();
  await ciDone(p.head);
  await approve(REVIEWER, p);
  expect({ merge: message(await merge(p, gh.branchSha("main")!)) }).toEqual(R["01-merge-names-head"]);
});

test("02: a merge of a head behind main", async () => {
  const p = await pr();
  await ciDone(p.head);
  await approve(REVIEWER, p);
  gh.commit("main", { [`other${n}.txt`]: "moved\n" });
  expect({ merge: { status: (await merge(p, p.head)).status } }).toEqual(R["02-merge-behind-main"]);
});

test("03: a merge with no approving review", async () => {
  const p = await pr();
  await ciDone(p.head);
  expect({ reviewer: message(await merge(p, p.head)) }).toEqual(R["03-merge-needs-approval"]);
});

test("04: the author cannot approve its own pull request; the reviewer's approval lets it merge", async () => {
  const p = await pr();
  await ciDone(p.head);
  const own = message(await approve(BUILDER, p));
  await approve(REVIEWER, p);
  expect({ builder_approves_own: own, merge_after_reviewer_approval: message(await merge(p, p.head)) }).toEqual(R["04-author-cannot-approve"]);
});

test("05: a new commit dismisses the approval", async () => {
  const p = await pr();
  await approve(REVIEWER, p);
  gh.commit(p.branch, { "src/more.py": "y = 1\n" }, BUILDER);
  expect({ review_state: await reviewState(p) }).toEqual(R["05-commit-dismisses-approval"]);
});

// REVIEW_ACROSS's unconfirmed cases: a merge of main whose diff moved leaves the approval on the old head;
// one made with git and pushed dismisses it.
test("06: an update that moves the diff leaves the approval behind; a merge pushed with git dismisses it", async () => {
  gh.commit("main", { "src/near.py": "a\nb\nc\nd\n" });
  const p = await pr({ "src/near.py": "a\nb\nc\nD\n" });
  await approve(REVIEWER, p);
  const main = gh.commit("main", { "src/near.py": "A\nb\nc\nd\n" });
  const update = await api(BUILDER, "POST", "/merges", { base: p.branch, head: main });
  const [r] = (await api(REVIEWER, "GET", `/pulls/${p.number}/reviews`)).body;
  expect({ status: update.status, state: r.state, on: r.commit_id }).toEqual({ status: 201, state: "APPROVED", on: p.head });
  const q = await pr();
  await approve(REVIEWER, q);
  gh.commit("main", { [`main${n}.txt`]: "on main\n" });
  gh.git(["fetch", "-q", "origin"], gh.dir + "/work");
  gh.git(["checkout", "-q", "-B", q.branch, `origin/${q.branch}`], gh.dir + "/work");
  gh.git(["merge", "-q", "--no-edit", "origin/main"], gh.dir + "/work", { GIT_AUTHOR_NAME: "leo", GIT_AUTHOR_EMAIL: "l@x", GIT_COMMITTER_NAME: "leo", GIT_COMMITTER_EMAIL: "l@x" });
  gh.git(["push", "-q", "origin", `HEAD:refs/heads/${q.branch}`], gh.dir + "/work");
  gh.sync();
  expect(await reviewState(q)).toBe("DISMISSED");
});

test("06 and 07: a clean branch update keeps the approval; the update answers 201, then 204, and 409 on a conflict", async () => {
  const p = await pr();
  await approve(REVIEWER, p);
  const main = gh.commit("main", { [`main${n}.txt`]: "on main\n" });
  const clean = await api(BUILDER, "POST", "/merges", { base: p.branch, head: main });
  const commit = (await api(REVIEWER, "GET", `/commits/${clean.body.sha}`)).body;
  const state = await reviewState(p);
  expect({ dismissed: state !== "APPROVED", review_state: state }).toEqual(R["06-branch-update-dismissal"]);
  // And on the update's head, as GitHub reported it in probe 06's fixture of Dec 10 and in the deployed log (#207).
  const f6 = JSON.parse(readFileSync(new URL("../github-probes/fixtures/06-branch-update-dismissal.json", import.meta.url), "utf8"));
  const recorded = f6.findLast((x: any) => x.path.includes("/reviews?")).response[0].commit_id === f6.find((x: any) => x.path.endsWith("/merges")).response.sha;
  expect((await api(REVIEWER, "GET", `/pulls/${p.number}/reviews`)).body.at(-1).commit_id === clean.body.sha).toBe(recorded);
  const again = await api(BUILDER, "POST", "/merges", { base: p.branch, head: main });
  const q = await pr({ "src/app.py": "def answer():\n    return 42\n" });
  const moved = gh.commit("main", { "src/app.py": "def answer():\n    return 43\n" });
  const conflict = await api(BUILDER, "POST", "/merges", { base: q.branch, head: moved });
  expect({
    clean: { status: clean.status, parents: commit.parents.length },
    nothing_to_merge: message(again),
    conflict: message(conflict),
  }).toEqual(R["07-merge-branch-answers"]);
  expect([commit.committer.login, commit.commit.verification.verified]).toEqual(["web-flow", true]);
});

test("08: a squash merge has the head's tree", async () => {
  const p = await pr();
  await ciDone(p.head);
  await approve(REVIEWER, p);
  const merged = (await merge(p, p.head)).body.sha;
  expect({ tree_equal: gh.git(["rev-parse", `${merged}^{tree}`]) === gh.git(["rev-parse", `${p.head}^{tree}`]) }).toEqual(R["08-squash-tree-equals-head"]);
});

test("09: a re-run of failed jobs answers 201, and a new check run goes queued, in progress, completed on the same sha", async () => {
  const p = await pr({ [`.e2e/ci/T${n + 1}`]: "fail\n" });
  await ciDone(p.head);
  const first = (await api(REVIEWER, "GET", `/commits/${p.head}/check-runs`)).body.check_runs[0];
  expect(first.conclusion).toBe("failure");
  const run = (await api(REVIEWER, "GET", `/actions/runs?check_suite_id=${first.check_suite.id}`)).body.workflow_runs[0];
  const rerun = await api(REVIEWER, "POST", `/actions/runs/${run.id}/rerun-failed-jobs`);
  const seen: { id: number; status: string; head_sha: string }[] = [];
  for (let i = 0; i < 200 && seen.at(-1)?.status !== "completed"; i++) {
    const latest = (await api(REVIEWER, "GET", `/commits/${p.head}/check-runs`)).body.check_runs[0];
    if (seen.at(-1)?.status !== latest.status) seen.push(latest);
    await new Promise((r) => setTimeout(r, 5));
  }
  expect({
    rerun: rerun.status, statuses: seen.map((s) => s.status), same_sha: seen.every((s) => s.head_sha === p.head), new_id: seen[0]!.id !== first.id,
  }).toEqual(R["09-rerun-failed-jobs"]);
});

test("15: a pull request on the owner's paths waits on the code owner", async () => {
  const p = await pr({ "owned/x.txt": "the owner's\n" });
  await ciDone(p.head);
  await approve(REVIEWER, p);
  expect({ merge: message(await merge(p, p.head)) }).toEqual(R["15-github-owner-path"]);
  gh.approveAsOwner(p.number);
  expect((await merge(p, p.head)).status).toBe(200);
});

// #207: the scenario approves the head it checked. If the PR moved since, the review is on that commit, and
// the reading the factory takes (a review counts only on the head) has no approval for the new head.
test("Leo's merge names the head he checked; a head that moved since is refused as stale", async () => {
  const p = await pr();
  await ciDone(p.head);
  await approve(REVIEWER, p);
  expect(() => gh.mergeAsPerson(p.number, gh.branchSha("main")!)).toThrow(/409 Head branch was modified/);
  expect(gh.mergeAsPerson(p.number, p.head)).toMatch(/^[0-9a-f]{40}$/);
});

test("the owner's approval names the head it checked; a head that moved since is not approved", async () => {
  const p = await pr({ "owned/pinned.txt": "checked\n" });
  const moved = gh.commit(p.branch, { "owned/pinned.txt": "changed after the check\n" }, BUILDER);
  gh.approveAsOwner(p.number, p.head);
  const owner = (await api(REVIEWER, "GET", `/pulls/${p.number}/reviews`)).body.filter((r: any) => r.state === "APPROVED");
  expect(owner.map((r: any) => r.commit_id)).toEqual([p.head]);
  expect(owner.some((r: any) => r.commit_id === moved)).toBe(false);
});

test("a merge through the API of a head that conflicts with main is answered with a refusal, and main is unchanged", async () => {
  const p = await pr({ [`src/c${n}.py`]: "x = 1\n" });
  await ciDone(p.head);
  await approve(REVIEWER, p);
  const main = gh.commit("main", { [`src/c${n - 1}.py`]: "x = 2\n" });
  const r = await merge(p, p.head);
  expect(r.status).toBe(405);
  expect(gh.branchSha("main")).toBe(main);
  expect(() => gh.mergeOutside(p.number)).toThrow(/conflicts with main/);
  // Leo's own merge is held to the rules: behind main, it is refused before any merge is tried (#207).
  expect(() => gh.mergeAsPerson(p.number)).toThrow(/GitHub refuses the person's merge: 405/);
  expect((await api(REVIEWER, "GET", `/pulls/${p.number}`)).status).toBe(200);
});
