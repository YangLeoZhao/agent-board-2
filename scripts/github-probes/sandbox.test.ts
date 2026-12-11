import { afterEach, describe, expect, test } from "vitest";
import { PROBES } from "./probes/index.ts";
import { fakeGitHub } from "./fake-github.ts";
import { GitHubError, type Res, client } from "./github.ts";
import { fakeClock, fakeSandbox } from "./fake-sandbox.ts";
import { type Clock, type Ctx, ciDone, green, judge, mergeableNow, poll, pr, prWithTestCode, ready, rest, reviewState, waitFor } from "./sandbox.ts";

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
      [() => api.runsForSha("abc"), "GET", `${R}/actions/runs?head_sha=abc&per_page=100`, null],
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
      clock: fakeClock().clock,
      time: { pollMs: 3000, minute: 60_000 },
      defer: (s) => {
        steps.push(s);
      },
      mint: () => Promise.reject(new Error("not used")),
      gitPush: () => Promise.reject(new Error("not used")),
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
  test("poll reads until done, sleeping the interval between reads", async () => {
    const { clock, sleeps } = fakeClock();
    let n = 0;
    expect(await poll(clock, async () => ++n, (v) => v === 3, 5000, 700)).toEqual({ value: 3, done: true });
    expect(sleeps).toEqual([700, 700]);
  });

  test("poll returns the last reading when time is up", async () => {
    const { clock, sleeps } = fakeClock();
    const r = await poll(clock, async () => "pending", (v) => v === "completed", 9000, 3000);
    expect(r).toEqual({ value: "pending", done: false });
    expect(sleeps).toEqual([3000, 3000, 3000]);
  });

  test("poll does not read again before the interval has passed", async () => {
    const { clock } = fakeClock();
    const readAt: number[] = [];
    await poll(clock, async () => readAt.push(clock.now()), () => false, 2000, 700);
    expect(readAt).toEqual([0, 700, 1400, 2100]);
  });

  test("a poll that never sleeps fails by assertion, not by hanging", async () => {
    const { clock } = fakeClock();
    const spinning: Clock = { now: clock.now, sleep: async () => {} };
    await expect(poll(spinning, async () => "pending", () => false, 9000, 3000)).rejects.toThrow(/no sleep: a wait is not sleeping/);
  });

  test("waitFor throws with what it saw last", async () => {
    const { clock } = fakeClock();
    await expect(waitFor(clock, "ci", async () => ({ status: "queued" }), () => false, 20, 5)).rejects.toThrow(
      /gave up after 0.02s waiting for ci; last seen: \{"status":"queued"\}/,
    );
  });
});

describe("judge", () => {
  const res = (status: number): Res => ({ as: "reviewer", method: "PUT", path: "/x", status, body: { message: "m" } });
  type Call = Parameters<typeof judge>[1];

  test("tells GitHub doing what was asked from GitHub refusing by the rule the probe is about", () => {
    const table: [Call, number, string][] = [
      ["mergeBlocked", 200, "accepted"],
      ["mergeBlocked", 405, "refused"],
      ["mergeNamingAnotherSha", 200, "accepted"],
      ["mergeNamingAnotherSha", 409, "refused"],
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
    const table: [Call, number][] = [
      ["mergeBlocked", 401],
      ["mergeBlocked", 403],
      ["mergeBlocked", 404],
      ["mergeBlocked", 409],
      ["mergeBlocked", 422],
      ["mergeBlocked", 429],
      ["mergeBlocked", 502],
      ["mergeNamingAnotherSha", 201],
      ["mergeNamingAnotherSha", 404],
      ["mergeNamingAnotherSha", 405],
      ["mergeNamingAnotherSha", 422],
      ["review", 201],
      ["review", 403],
      ["review", 404],
      ["review", 405],
      ["mergeBranch", 200],
      ["mergeBranch", 202],
      ["mergeBranch", 404],
      ["mergeBranch", 422],
      ["writeWithReadOnlyToken", 200],
      ["writeWithReadOnlyToken", 401],
      ["writeWithReadOnlyToken", 404],
      ["writeWithReadOnlyToken", 422],
    ];
    for (const [call, status] of table) expect(() => judge(res(status), call), `${call} ${status}`).toThrow(GitHubError);
    expect(() => judge(res(401), "mergeBlocked")).toThrow(/answered 401, expected 200 or 405: \{"message":"m"\}/);
  });
});

describe("waits take their time from ctx.time", () => {
  // Short minutes and an odd interval, so that no figure from the real run can pass for them.
  const time = { pollMs: 7, minute: 100 };
  const ctxWith = async (answer: Parameters<typeof fakeGitHub>[0], limitMs: number) => {
    const gh = await fakeGitHub(answer);
    close = gh.close;
    const fc = fakeClock(limitMs);
    const api = rest(client(gh.url, "reviewer", "t", []), "o/r");
    const ctx: Ctx = { repo: "o/r", run: "x", builder: api, reviewer: api, clock: fc.clock, time, defer: () => {}, mint: () => Promise.reject(new Error("not used")), gitPush: () => Promise.reject(new Error("not used")) };
    return { ctx, fc };
  };
  const between = (n: number, lo: number, hi: number) => {
    expect(n).toBeGreaterThanOrEqual(lo);
    expect(n).toBeLessThan(hi);
  };

  test("mergeableNow reads every ctx.time.pollMs for two ctx.time.minutes", async () => {
    const { ctx, fc } = await ctxWith(() => ({ status: 200, body: { mergeable_state: "blocked" } }), 1000);
    expect((await mergeableNow(ctx, 3)).mergeable_state).toBe("blocked");
    expect(new Set(fc.sleeps)).toEqual(new Set([7]));
    between(fc.elapsed(), 200, 207);
  });

  test("ciDone reads every ctx.time.pollMs for fifteen ctx.time.minutes", async () => {
    const { ctx, fc } = await ctxWith(() => ({ status: 200, body: { check_runs: [{ status: "queued" }] } }), 5000);
    await expect(ciDone(ctx, "abc")).rejects.toThrow(/gave up after 1.5s waiting for ci to complete on abc/);
    expect(new Set(fc.sleeps)).toEqual(new Set([7]));
    between(fc.elapsed(), 1500, 1507);
  });

  test("probe 09 waits for the rerun every ctx.time.pollMs, and gives up after fifteen ctx.time.minutes", async () => {
    const failed = { id: 1, status: "completed", conclusion: "failure", head_sha: "h", check_suite: { id: 5 } };
    const s = await fakeSandbox({}, (req) =>
      req.path.includes("/check-runs") ? { status: 200, body: { check_runs: [failed] } } : req.path.includes("/rerun-failed-jobs") ? { status: 201, body: {} } : undefined,
    );
    try {
      const fc = fakeClock(5000);
      const o = await PROBES[8]!.run({ ...s.ctx, clock: fc.clock, time });
      expect(o).toMatchObject({ status: "fail", observed: { finished: false } });
      expect(new Set(fc.sleeps)).toEqual(new Set([7]));
      between(fc.elapsed(), 1500, 1507);
    } finally {
      await s.close();
    }
  });

  test("probe 09 sleeps by ctx.time.pollMs while a rerun runs", async () => {
    const s = await fakeSandbox();
    try {
      const fc = fakeClock(5000);
      expect((await PROBES[8]!.run({ ...s.ctx, clock: fc.clock, time })).status).toBe("pass");
      expect(fc.sleeps.length).toBeGreaterThan(0);
      expect(new Set(fc.sleeps)).toEqual(new Set([7]));
    } finally {
      await s.close();
    }
  });
});

describe("flows on the fake sandbox", () => {
  test("green refuses a head whose CI failed", async () => {
    const s = await fakeSandbox();
    try {
      const p = await prWithTestCode(s.ctx, "g", 'raise RuntimeError("x")');
      await expect(green(s.ctx, p)).rejects.toThrow(/ci concluded failure on /);
    } finally {
      await s.close();
    }
  });

  test("ready waits for GitHub to call the PR mergeable, and a blocked PR is not", async () => {
    const s = await fakeSandbox({ appApprovalIgnored: true });
    try {
      const p = await pr(s.ctx, "b", { "a.txt": "1\n" });
      await expect(ready(s.ctx, p)).rejects.toThrow(/waiting for #\d+ to become mergeable; last seen: .*"mergeable_state":"blocked"/);
    } finally {
      await s.close();
    }
  });

  test("ready counts each state GitHub gives a PR that nothing blocks", async () => {
    for (const readyState of ["clean", "has_hooks", "unstable"]) {
      const s = await fakeSandbox({ readyState });
      try {
        const p = await pr(s.ctx, "c", { "a.txt": "1\n" });
        await ready(s.ctx, p);
        expect((await s.ctx.reviewer.getPr(p.number)).body.mergeable_state, readyState).toBe(readyState);
      } finally {
        await s.close();
      }
    }
  });

  test("reviewState reads the review it is asked about, not the first", async () => {
    const s = await fakeSandbox({ authorCanApprove: true });
    try {
      const p = await pr(s.ctx, "r", { "a.txt": "1\n" });
      const first = (await s.ctx.builder.review(p.number, p.head, "APPROVE")).body.id;
      const second = (await s.ctx.reviewer.review(p.number, p.head, "APPROVE")).body.id;
      s.ctx.reviewer.reviews = async () => ({
        as: "reviewer",
        method: "GET",
        path: "",
        status: 200,
        body: [
          { id: first, state: "APPROVED" },
          { id: second, state: "DISMISSED" },
        ],
      });
      expect(await reviewState(s.ctx, p.number, second)).toBe("DISMISSED");
      expect(await reviewState(s.ctx, p.number, 1)).toBe(null);
    } finally {
      await s.close();
    }
  });
});
