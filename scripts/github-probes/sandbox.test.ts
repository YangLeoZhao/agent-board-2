import { afterEach, describe, expect, test } from "vitest";
import { fakeGitHub } from "./fake-github.ts";
import { GitHubError, type Res, client } from "./github.ts";
import { type Ctx, judge, poll, pr, rest, waitFor } from "./sandbox.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
});

const R = "/repos/o/r";
const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("each REST call the probes make", () => {
  test("has the method, path and body GitHub documents", async () => {
    const gh = await fakeGitHub(() => ({ status: 200, body: {} }));
    close = gh.close;
    const api = rest(client(gh.url, "builder", "t0ken", []), "o/r");
    const cases: [() => Promise<unknown>, string, string, unknown][] = [
      [() => api.getRepo(), "GET", R, null],
      [() => api.getRef("main"), "GET", `${R}/git/ref/heads/main`, null],
      [() => api.createBranch("probe/x/01", "abc"), "POST", `${R}/git/refs`, { ref: "refs/heads/probe/x/01", sha: "abc" }],
      [() => api.deleteBranch("probe/x/01"), "DELETE", `${R}/git/refs/heads/probe/x/01`, null],
      [() => api.getFile("probes/a.txt", "probe/x/01"), "GET", `${R}/contents/probes/a.txt?ref=probe%2Fx%2F01`, null],
      [
        () => api.putFile("b", "probes/a.txt", "hi\n", null),
        "PUT",
        `${R}/contents/probes/a.txt`,
        { message: "probe: write probes/a.txt", content: b64("hi\n"), branch: "b" },
      ],
      [
        () => api.putFile("b", "probes/a.txt", "hi\n", "blob1"),
        "PUT",
        `${R}/contents/probes/a.txt`,
        { message: "probe: write probes/a.txt", content: b64("hi\n"), branch: "b", sha: "blob1" },
      ],
      [() => api.tree("abc"), "GET", `${R}/git/trees/abc?recursive=1`, null],
      [() => api.commit("abc"), "GET", `${R}/git/commits/abc`, null],
      [() => api.compare("main", "probe/x/10"), "GET", `${R}/compare/main...probe/x/10`, null],
      [() => api.mergeBranch("probe/x/07", "main"), "POST", `${R}/merges`, { base: "probe/x/07", head: "main" }],
      [
        () => api.openPr("probe/x/01", "t"),
        "POST",
        `${R}/pulls`,
        { title: "t", head: "probe/x/01", base: "main", body: "Opened by scripts/github-probes in agent-board-2. The probe closes it." },
      ],
      [() => api.getPr(5), "GET", `${R}/pulls/5`, null],
      [() => api.closePr(5), "PATCH", `${R}/pulls/5`, { state: "closed" }],
      [() => api.review(5, "abc", "APPROVE"), "POST", `${R}/pulls/5/reviews`, { commit_id: "abc", event: "APPROVE" }],
      [() => api.reviews(5), "GET", `${R}/pulls/5/reviews?per_page=100`, null],
      [() => api.merge(5, "abc"), "PUT", `${R}/pulls/5/merge`, { sha: "abc", merge_method: "squash" }],
      [() => api.comment(5, "hello"), "POST", `${R}/issues/5/comments`, { body: "hello" }],
      [
        () => api.reviewComment(5, "abc", "probes/a.txt", 1),
        "POST",
        `${R}/pulls/5/comments`,
        { body: "probe: a review thread", commit_id: "abc", path: "probes/a.txt", line: 1, side: "RIGHT" },
      ],
      [() => api.deleteReviewComment(9), "DELETE", `${R}/pulls/comments/9`, null],
      [() => api.checkRuns("abc", "latest"), "GET", `${R}/commits/abc/check-runs?check_name=ci&filter=latest&per_page=100`, null],
      [() => api.checkRuns("abc", "all"), "GET", `${R}/commits/abc/check-runs?check_name=ci&filter=all&per_page=100`, null],
      [() => api.runsOfSuite(77), "GET", `${R}/actions/runs?check_suite_id=77`, null],
      [() => api.rerunFailed(88), "POST", `${R}/actions/runs/88/rerun-failed-jobs`, null],
      [() => api.cancelRun(88), "POST", `${R}/actions/runs/88/cancel`, null],
    ];
    for (const [call] of cases) await call();
    expect(gh.seen.map((s) => [s.method, s.path, s.body])).toEqual(cases.map(([, m, p, b]) => [m, p, b]));
    expect(new Set(gh.seen.map((s) => s.authorization))).toEqual(new Set(["Bearer t0ken"]));
  });
});

describe("pr", () => {
  // A fake repository: main at m0, every write a new commit, PR 3 open until closed.
  async function repo() {
    let open = true;
    const gh = await fakeGitHub((req) => {
      if (req.method === "GET" && req.path.includes("/git/ref/heads/main")) return { status: 200, body: { object: { sha: "m0" } } };
      if (req.method === "POST" && req.path.endsWith("/git/refs")) return { status: 201, body: {} };
      if (req.method === "GET" && req.path.includes("/contents/")) return { status: 404, body: { message: "Not Found" } };
      if (req.method === "PUT" && req.path.includes("/contents/")) return { status: 201, body: { commit: { sha: "h1" } } };
      if (req.method === "POST" && req.path.endsWith("/pulls")) return { status: 201, body: { number: 3 } };
      if (req.method === "GET" && req.path.endsWith("/pulls/3")) return { status: 200, body: { state: open ? "open" : "closed" } };
      if (req.method === "PATCH") {
        open = false;
        return { status: 200, body: {} };
      }
      if (req.method === "DELETE") return { status: 204 };
      return { status: 500, body: { message: `unexpected ${req.method} ${req.path}` } };
    });
    close = gh.close;
    const steps: (() => Promise<unknown>)[] = [];
    const api = rest(client(gh.url, "builder", "t", []), "o/r");
    const ctx: Ctx = {
      repo: "o/r",
      run: "x",
      builder: api,
      reviewer: api,
      defer: (s) => {
        steps.push(s);
      },
      mint: () => Promise.reject(new Error("not used")),
    };
    return { gh, ctx, steps };
  }

  test("opens a PR from a new branch off main, and its cleanup closes the PR, then deletes the branch", async () => {
    const { gh, ctx, steps } = await repo();
    expect(await pr(ctx, "01", { "probes/a.txt": "x\n" })).toEqual({ name: "probe/x/01", base: "m0", head: "h1", number: 3 });
    const setup = gh.seen.length;
    for (const s of steps.reverse()) await s();
    expect(gh.seen.slice(setup).map((s) => `${s.method} ${s.path}`)).toEqual([
      "GET /repos/o/r/pulls/3",
      "PATCH /repos/o/r/pulls/3",
      "DELETE /repos/o/r/git/refs/heads/probe/x/01",
    ]);
  });

  test("cleanup leaves a PR alone that is no longer open", async () => {
    const { gh, ctx, steps } = await repo();
    await pr(ctx, "01", { "probes/a.txt": "x\n" });
    await ctx.builder.closePr(3);
    const before = gh.seen.length;
    for (const s of steps.reverse()) await s();
    expect(gh.seen.slice(before).map((s) => s.method)).toEqual(["GET", "DELETE"]);
  });
});

describe("poll and waitFor", () => {
  test("poll returns the first reading that is done", async () => {
    let n = 0;
    expect(await poll(async () => ++n, (v) => v === 3, 5000, 1)).toEqual({ value: 3, done: true });
  });

  test("poll returns the last reading when time is up", async () => {
    const r = await poll(async () => "pending", (v) => v === "completed", 20, 5);
    expect(r).toEqual({ value: "pending", done: false });
  });

  test("waitFor throws with what it saw last", async () => {
    await expect(waitFor("ci", async () => ({ status: "queued" }), () => false, 20, 5)).rejects.toThrow(
      /waiting for ci; last seen: \{"status":"queued"\}/,
    );
  });
});

describe("judge", () => {
  const res = (status: number): Res => ({ as: "reviewer", method: "PUT", path: "/x", status, body: { message: "m" } });

  test("tells GitHub doing what was asked from GitHub refusing by its rules, call by call", () => {
    const table: [Parameters<typeof judge>[1], number, string][] = [
      ["merge", 200, "accepted"],
      ["merge", 405, "refused"],
      ["merge", 409, "refused"],
      ["merge", 422, "refused"],
      ["review", 200, "accepted"],
      ["review", 422, "refused"],
      ["mergeBranch", 201, "accepted"],
      ["mergeBranch", 204, "accepted"],
      ["mergeBranch", 409, "refused"],
      ["writeWithReadOnlyToken", 201, "accepted"],
      ["writeWithReadOnlyToken", 403, "refused"],
    ];
    for (const [call, status, expected] of table) expect([call, status, judge(res(status), call)]).toEqual([call, status, expected]);
  });

  test("any other answer is an error, not a refusal", () => {
    const table: [Parameters<typeof judge>[1], number][] = [
      ["merge", 401],
      ["merge", 403],
      ["merge", 404],
      ["merge", 429],
      ["merge", 502],
      ["review", 403],
      ["review", 404],
      ["mergeBranch", 404],
      ["mergeBranch", 422],
      ["writeWithReadOnlyToken", 401],
      ["writeWithReadOnlyToken", 404],
    ];
    for (const [call, status] of table) expect(() => judge(res(status), call)).toThrow(GitHubError);
    expect(() => judge(res(401), "merge")).toThrow(/answered 401, expected 200 or 405 or 409 or 422: \{"message":"m"\}/);
  });
});
