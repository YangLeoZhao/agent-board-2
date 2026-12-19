import { generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "vitest";
import { AppAuth } from "./auth.ts";
import { EMPTY_DIFF_FP, EMPTY_SETTLE_MS } from "./fingerprint.ts";
import { GitHubObserver } from "./observe.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

interface FakeRoute {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

function makeServer(routes: Record<string, FakeRoute | ((url: string, init?: RequestInit) => FakeRoute)>) {
  const calls: { method: string; path: string }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = `${url.pathname}${url.search}`;
    const method = init?.method ?? "GET";
    calls.push({ method, path });
    if (path === "/app/installations/1/access_tokens" && method === "POST") {
      return new Response(
        JSON.stringify({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    const handler = routes[`${method} ${path}`] ?? routes[path];
    if (!handler) {
      return new Response(JSON.stringify({ message: `unmocked ${method} ${path}` }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    const r = typeof handler === "function" ? handler(path, init) : handler;
    const status = r.status ?? 200;
    const isString = typeof r.body === "string";
    const headers = {
      "content-type": isString ? "text/plain" : "application/json",
      ...r.headers,
    };
    const bodyText = r.body === undefined ? null : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return new Response(bodyText, { status, headers });
  };
  const auth = new AppAuth(
    { appId: "1", installationId: "1", privateKeyPem: privateKey },
    { api: "https://api.example", fetch: fakeFetch, clock: { now: () => Date.now() } },
  );
  return { auth, calls };
}

function basePrRoutes(overrides: Record<string, FakeRoute> = {}): Record<string, FakeRoute> {
  return {
    "GET /repos/o/r/pulls/42": {
      body: {
        state: "open",
        merged: false,
        merge_commit_sha: null,
        base: { ref: "main" },
        head: { sha: "head111", ref: "factory/T1-1" },
      },
    },
    "GET /repos/o/r/git/ref/heads/main": {
      body: { object: { sha: "main000" } },
    },
    "GET /repos/o/r/compare/main000...head111": {
      body: {
        behind_by: 2,
        files: [
          {
            status: "modified",
            filename: "src/app.ts",
            patch: "@@ -1,3 +1,3 @@\n a\n-old\n+new\n b",
          },
        ],
      },
    },
    "GET /repos/o/r/commits/head111/check-runs?filter=latest&per_page=100": {
      body: {
        check_runs: [
          { id: 101, name: "ci", status: "completed", conclusion: "success", check_suite: { id: 10 } },
        ],
      },
    },
    "GET /repos/o/r/commits/head111/status": {
      body: { statuses: [] },
    },
    "GET /repos/o/r/pulls/42/reviews?per_page=100": {
      body: [],
    },
    "GET /repos/o/r/contents/.github/CODEOWNERS?ref=main000": {
      body: "/owned/ @YangLeoZhao\n",
    },
    "GET /repos/o/r/commits/head111": {
      body: { sha: "head111", commit: { committer: { date: "2026-12-01T10:00:00Z" } } },
    },
    ...overrides,
  };
}

describe("server/github/observe", () => {
  test("observePr returns a complete Observation and reads CODEOWNERS from main_sha", async () => {
    const { auth, calls } = makeServer(basePrRoutes());
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });

    const reading = await obs.observePr(42);
    expect(reading).toMatchObject({
      pr_number: 42,
      state: "open",
      merged: false,
      merge_sha: null,
      base_ref: "main",
      head_ref: "factory/T1-1",
      head_sha: "head111",
      main_sha: "main000",
      behind_by: 2,
      files: ["src/app.ts"],
      owner_lane: false,
      owner_review: null,
      ci: { sha: "head111", state: "pass", runs: [101] },
    });
    expect(reading.diff_fp).toMatch(/^[0-9a-f]{64}$/);
    expect(calls.some((c) => c.path === "/repos/o/r/contents/.github/CODEOWNERS?ref=main000")).toBe(true);
    expect(calls.some((c) => c.path.includes("CODEOWNERS") && c.path.includes("head111"))).toBe(false);
    expect(calls.some((c) => c.path.includes("/reviews"))).toBe(false); // off the owner lane, reviews are not read (#212 S4)
  });

  test("observePr evaluates owner_lane and owner_review semantics", async () => {
    const ownedCompare: FakeRoute = {
      body: {
        behind_by: 0,
        files: [{ status: "modified", filename: "owned/secret.ts", patch: "@@ -1 +1 @@\n-a\n+b" }],
      },
    };

    // Approved on current head, followed by a COMMENTED review -> still approved.
    {
      const { auth } = makeServer(
        basePrRoutes({
          "GET /repos/o/r/compare/main000...head111": ownedCompare,
          "GET /repos/o/r/pulls/42/reviews?per_page=100": {
            body: [
              { id: 1, user: { login: "yangleozhao" }, state: "APPROVED", commit_id: "head111", submitted_at: "2026-12-01T10:00:01Z" },
              { id: 2, user: { login: "yangleozhao" }, state: "COMMENTED", commit_id: "head111" },
            ],
          },
        }),
      );
      const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
      const r = await obs.observePr(42);
      expect(r.owner_lane).toBe(true);
      expect(r.owner_review).toEqual({ state: "approved", id: "1", on_head: true });
    }

    // Reported on the head but submitted before its commit was made, or with no date: moved there by GitHub,
    // not given on it (#180). Still reported: the ticket's record says whether it stands.
    for (const submitted_at of ["2026-12-01T10:00:00Z", "2026-11-30T09:00:00Z", undefined]) {
      const { auth } = makeServer(
        basePrRoutes({
          "GET /repos/o/r/compare/main000...head111": ownedCompare,
          "GET /repos/o/r/pulls/42/reviews?per_page=100": {
            body: [{ id: 5, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "head111", submitted_at }],
          },
        }),
      );
      const r = await new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] }).observePr(42);
      expect(r.owner_review).toEqual({ state: "approved", id: "5", on_head: false });
    }

    // Two code owners, each the only owner of one changed file: both reviews name the approval, in id order.
    {
      const { auth } = makeServer(
        basePrRoutes({
          "GET /repos/o/r/contents/.github/CODEOWNERS?ref=main000": { body: "/owned/ @YangLeoZhao\n/other/ @second\n" },
          "GET /repos/o/r/compare/main000...head111": {
            body: { behind_by: 0, files: [
              { status: "modified", filename: "owned/a.ts", patch: "@@ -1 +1 @@\n-a\n+b" },
              { status: "modified", filename: "other/b.ts", patch: "@@ -1 +1 @@\n-a\n+b" },
            ] },
          },
          "GET /repos/o/r/pulls/42/reviews?per_page=100": {
            body: [
              { id: 9, user: { login: "second" }, state: "APPROVED", commit_id: "head111", submitted_at: "2026-12-01T11:00:00Z" },
              { id: 4, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "old000", submitted_at: "2026-11-30T11:00:00Z" },
            ],
          },
        }),
      );
      const r = await new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] }).observePr(42);
      expect(r.owner_review).toEqual({ state: "approved", id: "4,9", on_head: false });
    }

    // Two owners of the same path: one approval covers it, the newest given on the head, else the newest. The other
    // owner's older approval, still shown by GitHub, neither spoils a fresh one nor joins it once it is no longer on
    // the head (after an update), so an accepted approval keeps its identity.
    for (const [second, expected] of [
      [{ commit_id: "head111", submitted_at: "2026-12-01T11:00:00Z" }, { state: "approved", id: "9", on_head: true }],
      [{ commit_id: "old000", submitted_at: "2026-11-30T12:00:00Z" }, { state: "approved", id: "9", on_head: false }],
    ] as const) {
      const { auth } = makeServer(
        basePrRoutes({
          "GET /repos/o/r/contents/.github/CODEOWNERS?ref=main000": { body: "/owned/ @YangLeoZhao @second\n" },
          "GET /repos/o/r/compare/main000...head111": ownedCompare,
          "GET /repos/o/r/pulls/42/reviews?per_page=100": {
            body: [
              { id: 4, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "old000", submitted_at: "2026-11-30T11:00:00Z" },
              { id: 9, user: { login: "second" }, state: "APPROVED", ...second },
            ],
          },
        }),
      );
      const r = await new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] }).observePr(42);
      expect(r.owner_review).toEqual(expected);
    }

    // Renaming a file out of .github/ still counts as owner-lane and requires owner review (#121).
    {
      const { auth } = makeServer(
        basePrRoutes({
          "GET /repos/o/r/contents/.github/CODEOWNERS?ref=main000": {
            body: "/.github/ @YangLeoZhao\n",
          },
          "GET /repos/o/r/compare/main000...head111": {
            body: {
              behind_by: 0,
              files: [
                {
                  status: "renamed",
                  filename: "moved/ci.yml",
                  previous_filename: ".github/workflows/ci.yml",
                  patch: "@@ -1 +1 @@\n-a\n+a",
                },
              ],
            },
          },
        }),
      );
      const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
      const r = await obs.observePr(42);
      expect(r.owner_lane).toBe(true);
      expect(r.owner_review).toBeNull();
      expect(r.files).toEqual([".github/workflows/ci.yml", "moved/ci.yml"]);
    }

    // Deleting a file under .github/ counts as owner-lane (#121).
    {
      const { auth } = makeServer(
        basePrRoutes({
          "GET /repos/o/r/contents/.github/CODEOWNERS?ref=main000": {
            body: "/.github/ @YangLeoZhao\n",
          },
          "GET /repos/o/r/compare/main000...head111": {
            body: {
              behind_by: 0,
              files: [
                {
                  status: "removed",
                  filename: ".github/workflows/ci.yml",
                  patch: "@@ -1 +0,0 @@\n-name: ci",
                },
              ],
            },
          },
        }),
      );
      const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
      const r = await obs.observePr(42);
      expect(r.owner_lane).toBe(true);
      expect(r.owner_review).toBeNull();
    }

    // Approved on an older commit: reported, not on the head.
    {
      const { auth } = makeServer(
        basePrRoutes({
          "GET /repos/o/r/compare/main000...head111": ownedCompare,
          "GET /repos/o/r/pulls/42/reviews?per_page=100": {
            body: [{ id: 1, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "old000" }],
          },
        }),
      );
      const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
      const r = await obs.observePr(42);
      expect(r.owner_lane).toBe(true);
      expect(r.owner_review).toEqual({ state: "approved", id: "1", on_head: false });
    }

    // Approved then CHANGES_REQUESTED or DISMISSED -> revoked.
    {
      const { auth } = makeServer(
        basePrRoutes({
          "GET /repos/o/r/compare/main000...head111": ownedCompare,
          "GET /repos/o/r/pulls/42/reviews?per_page=100": {
            body: [
              { id: 1, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "head111" },
              { id: 2, user: { login: "YangLeoZhao" }, state: "CHANGES_REQUESTED", commit_id: "head111" },
            ],
          },
        }),
      );
      const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
      const r = await obs.observePr(42);
      expect(r.owner_review).toBeNull();
    }

    // Approval from a non-owner does not count.
    {
      const { auth } = makeServer(
        basePrRoutes({
          "GET /repos/o/r/compare/main000...head111": ownedCompare,
          "GET /repos/o/r/pulls/42/reviews?per_page=100": {
            body: [{ id: 1, user: { login: "someone-else" }, state: "APPROVED", commit_id: "head111" }],
          },
        }),
      );
      const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
      const r = await obs.observePr(42);
      expect(r.owner_review).toBeNull();
    }
  });

  test("observePr handles merged PR, paginated reviews, and CODEOWNERS fallback path", async () => {
    const { auth } = makeServer(
      basePrRoutes({
        "GET /repos/o/r/pulls/42": {
          body: {
            state: "closed",
            merged: true,
            merge_commit_sha: "merge999",
            base: { ref: "main" },
            head: { sha: "head111", ref: "factory/T1-1" },
          },
        },
        "GET /repos/o/r/compare/main000...head111": {
          body: {
            behind_by: 0,
            files: [{ status: "modified", filename: "owned/a.ts", patch: "@@ -1 +1 @@\n-a\n+b" }],
          },
        },
        "GET /repos/o/r/contents/.github/CODEOWNERS?ref=main000": { status: 404, body: {} },
        "GET /repos/o/r/contents/CODEOWNERS?ref=main000": { body: "/owned/ @YangLeoZhao\n" },
        "GET /repos/o/r/pulls/42/reviews?per_page=100": {
          headers: { link: '<https://api.example/repos/o/r/pulls/42/reviews?per_page=100&page=2>; rel="next"' },
          body: [{ id: 1, user: { login: "other" }, state: "COMMENTED", commit_id: "head111" }],
        },
        "GET /repos/o/r/pulls/42/reviews?per_page=100&page=2": {
          body: [{ id: 2, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "head111", submitted_at: "2026-12-02T00:00:00Z" }],
        },
      }),
    );
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
    const r = await obs.observePr(42);
    expect(r.state).toBe("closed");
    expect(r.merged).toBe(true);
    expect(r.merge_sha).toBe("merge999");
    expect(r.owner_lane).toBe(true);
    expect(r.owner_review).toEqual({ state: "approved", id: "2", on_head: true });
  });

  test.each([
    "GET /repos/o/r/pulls/42",
    "GET /repos/o/r/git/ref/heads/main",
    "GET /repos/o/r/compare/main000...head111",
    "GET /repos/o/r/commits/head111/check-runs?filter=latest&per_page=100",
    "GET /repos/o/r/commits/head111/status",
    "GET /repos/o/r/pulls/42/reviews?per_page=100",
    "GET /repos/o/r/contents/.github/CODEOWNERS?ref=main000",
    "GET /repos/o/r/commits/head111",
  ])("observePr rejects when %s fails (no partial reading)", async (failingRoute) => {
    // On the owner lane, with an approval on the head: every read is needed.
    const { auth } = makeServer(basePrRoutes({
      "GET /repos/o/r/compare/main000...head111": {
        body: { behind_by: 0, files: [{ status: "modified", filename: "owned/a.ts", patch: "@@ -1 +1 @@\n-a\n+b" }] },
      },
      "GET /repos/o/r/pulls/42/reviews?per_page=100": {
        body: [{ id: 1, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "head111", submitted_at: "2026-12-02T00:00:00Z" }],
      },
      [failingRoute]: { status: 500, body: { message: "boom" } },
    }));
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
    await expect(obs.observePr(42)).rejects.toThrow();
  });

  test("observePr rejects a pull request with no head branch: a first push is checked against it", async () => {
    const pr = basePrRoutes()["GET /repos/o/r/pulls/42"]!;
    const { auth } = makeServer(basePrRoutes({
      "GET /repos/o/r/pulls/42": { ...pr, body: { ...(pr.body as object), head: { sha: "head111" } } },
    }));
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
    await expect(obs.observePr(42)).rejects.toThrow("malformed pull request");
  });

  test("observeMain reports red only after rerunning a failed check once and seeing it fail again", async () => {
    let rerunCount = 0;
    let mainRuns = [
      { id: 10, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: 77 } },
    ];

    const { auth } = makeServer({
      "GET /repos/o/r/git/ref/heads/main": { body: { object: { sha: "mainAAA" } } },
      "GET /repos/o/r/commits/mainAAA/check-runs?filter=all&per_page=100": () => ({
        body: { check_runs: mainRuns },
      }),
      "GET /repos/o/r/commits/mainAAA/status": { body: { statuses: [] } },
      "GET /repos/o/r/actions/runs?check_suite_id=77": { body: { workflow_runs: [{ id: 9001 }] } },
      "POST /repos/o/r/actions/runs/9001/rerun-failed-jobs": () => {
        rerunCount++;
        return { status: 201, body: {} };
      },
    });

    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });

    // First failure: triggers rerun-failed-jobs once and reports pending.
    expect(await obs.observeMain()).toEqual({ main_sha: "mainAAA", ci: "pending" });
    expect(rerunCount).toBe(1);

    // Polling again before GitHub reflects the rerun does not trigger a duplicate rerun.
    expect(await obs.observeMain()).toEqual({ main_sha: "mainAAA", ci: "pending" });
    expect(rerunCount).toBe(1);

    // Rerun finishes and fails again -> reports fail (even on a fresh observer after restart).
    mainRuns = [
      { id: 10, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: 77 } },
      { id: 20, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: 77 } },
    ];
    const restarted = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
    expect(await restarted.observeMain()).toEqual({ main_sha: "mainAAA", ci: "fail" });
    expect(rerunCount).toBe(1);

    // If the rerun instead passes -> reports pass.
    mainRuns = [
      { id: 10, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: 77 } },
      { id: 21, name: "ci", status: "completed", conclusion: "success", check_suite: { id: 77 } },
    ];
    expect(await restarted.observeMain()).toEqual({ main_sha: "mainAAA", ci: "pass" });
  });

  test("observePr returns null diff_fp and null owner_review when compare is truncated", async () => {
    const { auth } = makeServer(
      basePrRoutes({
        "GET /repos/o/r/compare/main000...head111": {
          body: {
            behind_by: 0,
            truncated: true,
            files: [{ status: "modified", filename: "owned/a.ts", patch: "@@ -1 +1 @@\n-a\n+b" }],
          },
        },
        "GET /repos/o/r/pulls/42/reviews?per_page=100": {
          body: [{ id: 1, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "head111" }],
        },
      }),
    );
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
    const r = await obs.observePr(42);
    expect(r.diff_fp).toBeNull();
    expect(r.owner_lane).toBe(true);
    expect(r.owner_review).toBeNull();
  });

  // #201: an owner path past the cut is unseen, so a cut list holds the owner lane, flagged or at the cap.
  test.each([
    ["flagged truncated", { truncated: true, files: [{ status: "modified", filename: "src/a.ts", patch: "@@ -1 +1 @@\n-a\n+b" }] }],
    ["at 300 files", { files: Array.from({ length: 300 }, (_, i) => ({ status: "modified", filename: `src/f${i}.ts`, patch: "@@ -1 +1 @@\n-a\n+b" })) }],
  ])("a compare %s with no owner path seen holds the owner lane", async (_, compare) => {
    const { auth } = makeServer(
      basePrRoutes({
        "GET /repos/o/r/compare/main000...head111": { body: { behind_by: 0, ...compare } },
        "GET /repos/o/r/contents/.github/CODEOWNERS?ref=main000": { body: "/owned/ @YangLeoZhao\n" },
      }),
    );
    const r = await new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] }).observePr(42);
    expect(r.diff_fp).toBeNull();
    expect(r.owner_lane).toBe(true);
    expect(r.owner_review).toBeNull();
  });

  // #195: GitHub's compare can answer 200 with no files before it has caught up with a push.
  describe("an empty compare on an open PR whose head is not main's", () => {
    // The head's and main's trees: different unless the test says otherwise.
    const emptyRoutes = (compare: Record<string, unknown> = { behind_by: 0, files: [] }, headTree = "tree-head") =>
      basePrRoutes({
        "GET /repos/o/r/compare/main000...head111": { body: compare },
        "GET /repos/o/r/git/commits/head111": { body: { tree: { sha: headTree } } },
        "GET /repos/o/r/git/commits/main000": { body: { tree: { sha: "tree-main" } } },
        "GET /repos/o/r/contents/.github/CODEOWNERS?ref=main000": { body: "/owned/ @YangLeoZhao\n" },
      });
    type Routes = Parameters<typeof makeServer>[0];
    const observer = (routes: Routes, clock: { t: number }) =>
      new GitHubObserver(makeServer(routes).auth, { owner: "o", repo: "r", requiredChecks: ["ci"], now: () => clock.t });

    test("is read again while it may be lagging, and past the window is unverified: no fingerprint, the owner gate held", async () => {
      const clock = { t: 1_000_000 };
      const routes = emptyRoutes();
      // The owner approved this head: an approval must not match a diff nobody could read.
      routes["GET /repos/o/r/pulls/42/reviews?per_page=100"] = { body: [{ id: 1, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "head111" }] };
      const obs = observer(routes, clock);
      await expect(obs.observePr(42)).rejects.toThrow(/compare not caught up/);
      clock.t += EMPTY_SETTLE_MS - 1;
      await expect(obs.observePr(42)).rejects.toThrow(/compare not caught up/);
      clock.t += 1;
      // Still empty past the deadline, with nothing to vouch for it: not the empty diff, and not a reading for ever.
      for (const later of [0, 60_000]) {
        clock.t += later;
        const r = await obs.observePr(42);
        expect(r).toMatchObject({ diff_fp: null, files: [], owner_lane: true, owner_review: null, head_sha: "head111" });
      }
    });

    // Devin, round 2: an empty PR behind main must not stall at the owner gate. Main's tree has moved on,
    // but the head's tree is its merge base's: the diff is vouched for, and the branch update can follow.
    // Review of 282c93b: a compare answer with no `files` array is no list of files, so it clears no owner lane.
    test("an answer with no files array is unverified: no fingerprint, the owner gate held", async () => {
      const r = await observer(emptyRoutes({ behind_by: 0 }), { t: 0 }).observePr(42);
      expect(r).toMatchObject({ diff_fp: null, files: [], owner_lane: true, owner_review: null });
    });

    test("is a real empty diff at once when the head's tree is its merge base's, though main moved on", async () => {
      const routes = emptyRoutes({ behind_by: 1, files: [], merge_base_commit: { sha: "base000" } });
      routes["GET /repos/o/r/git/commits/base000"] = { body: { tree: { sha: "tree-head" } } };
      const r = await observer(routes, { t: 0 }).observePr(42);
      expect(r).toMatchObject({ diff_fp: EMPTY_DIFF_FP, files: [], owner_lane: false, behind_by: 1 });
    });

    test("a merge base that is the head itself vouches for nothing", async () => {
      const obs = observer(emptyRoutes({ behind_by: 0, files: [], merge_base_commit: { sha: "head111" } }), { t: 0 });
      await expect(obs.observePr(42)).rejects.toThrow(/compare not caught up/);
    });

    // #201: a tree lookup that keeps failing vouches for nothing, so the window runs and ends unverified,
    // never refused for ever (a merge call or branch update waits on its reading); one that recovers vouches.
    test("a tree lookup that keeps failing ends unverified past the window, and vouches once it answers", async () => {
      const clock = { t: 0 };
      const routes: Routes = emptyRoutes({ behind_by: 0, files: [], merge_base_commit: { sha: "base000" } });
      let failing = true;
      routes["GET /repos/o/r/git/commits/base000"] = () => (failing ? { status: 404, body: { message: "Not Found" } } : { body: { tree: { sha: "tree-head" } } });
      const obs = observer(routes, clock);
      await expect(obs.observePr(42)).rejects.toThrow(/compare not caught up/);
      clock.t += EMPTY_SETTLE_MS;
      expect(await obs.observePr(42)).toMatchObject({ diff_fp: null, owner_lane: true, owner_review: null });
      failing = false;
      expect(await obs.observePr(42)).toMatchObject({ diff_fp: EMPTY_DIFF_FP, owner_lane: false });
    });

    // Leo, round 3: main's tree is not the PR's base. Head and main may reach one tree from an older merge
    // base whose tree differs: the PR's own diff is then not empty, and nothing vouches for an empty answer.
    test("a head tree equal to main's but not to the merge base's vouches for nothing: past the window, unverified", async () => {
      const clock = { t: 0 };
      const routes = emptyRoutes({ behind_by: 0, files: [], merge_base_commit: { sha: "base000" } }, "tree-main");
      routes["GET /repos/o/r/git/commits/base000"] = { body: { tree: { sha: "tree-base" } } };
      const obs = observer(routes, clock);
      await expect(obs.observePr(42)).rejects.toThrow(/compare not caught up/);
      clock.t += EMPTY_SETTLE_MS;
      expect(await obs.observePr(42)).toMatchObject({ diff_fp: null, owner_lane: true, owner_review: null });
    });

    test("that catches up within the window is never read as empty", async () => {
      const clock = { t: 0 };
      let files: unknown[] = [];
      const routes: Routes = { ...emptyRoutes(), "GET /repos/o/r/compare/main000...head111": () => ({ body: { behind_by: 0, files } }) };
      const obs = observer(routes, clock);
      await expect(obs.observePr(42)).rejects.toThrow(/compare not caught up/);
      clock.t += 10_000;
      files = [{ status: "modified", filename: "src/app.ts", patch: "@@ -1 +1 @@\n-a\n+b" }];
      const r = await obs.observePr(42);
      expect(r.diff_fp).not.toBe(EMPTY_DIFF_FP);
      expect(r.files).toEqual(["src/app.ts"]);
    });

    test("waits again for another head: two lagging heads never share the empty fingerprint early", async () => {
      const clock = { t: 0 };
      let head = "head111";
      const routes: Routes = {
        ...emptyRoutes(),
        "GET /repos/o/r/pulls/42": () => ({
          body: { state: "open", merged: false, merge_commit_sha: null, base: { ref: "main" }, head: { sha: head, ref: "factory/T1-1" } },
        }),
        "GET /repos/o/r/compare/main000...head111": { body: { behind_by: 0, files: [] } },
        "GET /repos/o/r/compare/main000...head222": { body: { behind_by: 0, files: [] } },
      };
      for (const sha of ["head111", "head222"]) {
        routes[`GET /repos/o/r/commits/${sha}/check-runs?filter=latest&per_page=100`] = { body: { check_runs: [] } };
        routes[`GET /repos/o/r/commits/${sha}/status`] = { body: { statuses: [] } };
        routes[`GET /repos/o/r/git/commits/${sha}`] = { body: { tree: { sha: `tree-${sha}` } } };
      }
      const obs = observer(routes, clock);
      await expect(obs.observePr(42)).rejects.toThrow(/compare not caught up/);
      clock.t += EMPTY_SETTLE_MS;
      head = "head222";
      await expect(obs.observePr(42)).rejects.toThrow(/compare not caught up/);
    });

    test("a closed PR, or a head equal to main's, is read as it is", async () => {
      const clock = { t: 0 };
      const closed = emptyRoutes();
      closed["GET /repos/o/r/pulls/42"] = {
        body: { state: "closed", merged: false, merge_commit_sha: null, base: { ref: "main" }, head: { sha: "head111", ref: "factory/T1-1" } },
      };
      expect((await observer(closed, clock).observePr(42)).diff_fp).toBe(EMPTY_DIFF_FP);
      const atMain = basePrRoutes({ "GET /repos/o/r/git/ref/heads/main": { body: { object: { sha: "head111" } } } });
      atMain["GET /repos/o/r/compare/head111...head111"] = { body: { behind_by: 0, files: [] } };
      expect((await observer(atMain, clock).observePr(42)).diff_fp).toBe(EMPTY_DIFF_FP);
    });
  });

  test("observeMain reports fail when a rerun fails a different required job in the same suite", async () => {
    let rerunCount = 0;
    let attempt = 1;
    let runStatus = "completed";
    let mainRuns = [
      { id: 10, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: 77 } },
      { id: 11, name: "lint", status: "completed", conclusion: "success", check_suite: { id: 77 } },
    ];

    const { auth } = makeServer({
      "GET /repos/o/r/git/ref/heads/main": { body: { object: { sha: "mainBBB" } } },
      "GET /repos/o/r/commits/mainBBB/check-runs?filter=all&per_page=100": () => ({
        body: { check_runs: mainRuns },
      }),
      "GET /repos/o/r/commits/mainBBB/status": { body: { statuses: [] } },
      "GET /repos/o/r/actions/runs?check_suite_id=77": () => ({
        body: { workflow_runs: [{ id: 9002, status: runStatus, run_attempt: attempt }] },
      }),
      "POST /repos/o/r/actions/runs/9002/rerun-failed-jobs": () => {
        rerunCount++;
        return { status: 201, body: {} };
      },
    });

    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci", "lint"] });
    expect(await obs.observeMain()).toEqual({ main_sha: "mainBBB", ci: "pending" });
    expect(rerunCount).toBe(1);

    // Attempt 2 is in progress while check-runs still only show attempt 1's failure -> stays pending.
    attempt = 2;
    runStatus = "in_progress";
    expect(await obs.observeMain()).toEqual({ main_sha: "mainBBB", ci: "pending" });
    expect(rerunCount).toBe(1);

    // Attempt 2 finishes: `ci` passes, `lint` fails -> reports fail.
    runStatus = "completed";
    mainRuns = [
      { id: 10, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: 77 } },
      { id: 11, name: "lint", status: "completed", conclusion: "success", check_suite: { id: 77 } },
      { id: 20, name: "ci", status: "completed", conclusion: "success", check_suite: { id: 77 } },
      { id: 21, name: "lint", status: "completed", conclusion: "failure", check_suite: { id: 77 } },
    ];
    expect(await obs.observeMain()).toEqual({ main_sha: "mainBBB", ci: "fail" });
    expect(rerunCount).toBe(1);
  });

  test("observeMain rejects when an underlying call fails", async () => {
    const { auth } = makeServer({
      "GET /repos/o/r/git/ref/heads/main": { body: { object: { sha: "mainAAA" } } },
      "GET /repos/o/r/commits/mainAAA/check-runs?filter=all&per_page=100": { status: 502, body: {} },
      "GET /repos/o/r/commits/mainAAA/status": { body: { statuses: [] } },
    });
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
    await expect(obs.observeMain()).rejects.toThrow();
  });
});
