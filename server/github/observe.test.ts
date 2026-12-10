import { generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "vitest";
import { AppAuth } from "./auth.ts";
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
              { id: 1, user: { login: "yangleozhao" }, state: "APPROVED", commit_id: "head111" },
              { id: 2, user: { login: "yangleozhao" }, state: "COMMENTED", commit_id: "head111" },
            ],
          },
        }),
      );
      const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
      const r = await obs.observePr(42);
      expect(r.owner_lane).toBe(true);
      expect(r.owner_review).toEqual({ state: "approved", sha: "head111", fp: r.diff_fp });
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

    // Approved on an older commit -> does not count.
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
      expect(r.owner_review).toBeNull();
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
          body: [{ id: 2, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "head111" }],
        },
      }),
    );
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
    const r = await obs.observePr(42);
    expect(r.state).toBe("closed");
    expect(r.merged).toBe(true);
    expect(r.merge_sha).toBe("merge999");
    expect(r.owner_lane).toBe(true);
    expect(r.owner_review).toEqual({ state: "approved", sha: "head111", fp: r.diff_fp });
  });

  test.each([
    "GET /repos/o/r/pulls/42",
    "GET /repos/o/r/git/ref/heads/main",
    "GET /repos/o/r/compare/main000...head111",
    "GET /repos/o/r/commits/head111/check-runs?filter=latest&per_page=100",
    "GET /repos/o/r/commits/head111/status",
    "GET /repos/o/r/pulls/42/reviews?per_page=100",
    "GET /repos/o/r/contents/.github/CODEOWNERS?ref=main000",
  ])("observePr rejects when %s fails (no partial reading)", async (failingRoute) => {
    const { auth } = makeServer(basePrRoutes({ [failingRoute]: { status: 500, body: { message: "boom" } } }));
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
