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
    ...overrides,
  };
}

const prChecksPath = "/repos/o/r/commits/head111/check-runs?filter=latest&per_page=100";
const annotationsPath = (id: number) => `/repos/o/r/check-runs/${id}/annotations?per_page=50`;
const failedCheck = { id: 101, name: "ci", status: "completed", conclusion: "failure" };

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
    expect(reading.ci).not.toHaveProperty("failed");
    expect(reading.ci).not.toHaveProperty("failed_in");
    expect(calls.some((c) => c.path.includes("/annotations"))).toBe(false);
    expect(calls.some((c) => c.path === "/repos/o/r/contents/.github/CODEOWNERS?ref=main000")).toBe(true);
    expect(calls.some((c) => c.path.includes("CODEOWNERS") && c.path.includes("head111"))).toBe(false);
    expect(calls.some((c) => c.path.includes("/reviews"))).toBe(false); // off the owner lane, reviews are not read (#212 S4)
  });

  test("observePr keeps failed check names", async () => {
    const { auth } = makeServer(basePrRoutes({
      "GET /repos/o/r/commits/head111/check-runs?filter=latest&per_page=100": {
        body: { check_runs: [
          { id: 101, name: "test", status: "completed", conclusion: "failure", check_suite: { id: 10 } },
          { id: 102, name: "test-shard (14)", status: "completed", conclusion: "failure", check_suite: { id: 10 } },
        ] },
      },
      [`GET ${annotationsPath(101)}`]: { body: [] },
    }));
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["test"] });
    expect((await obs.observePr(42)).ci).toEqual({
      sha: "head111", state: "fail", runs: [101], failed: ["test", "test-shard (14)"],
    });
  });

  test("observePr keeps at most three distinct sorted failure paths from required runs, on main or in the change", async () => {
    const failure = (path: string) => ({ path, annotation_level: "failure", title: "annotation title", message: "annotation message" });
    const { auth, calls } = makeServer(basePrRoutes({
      [`GET ${prChecksPath}`]: { body: { check_runs: [failedCheck, { ...failedCheck, id: 102, name: "lint" }] } },
      "GET /repos/o/r/compare/main000...head111": {
        body: { behind_by: 2, files: [
          "src/added.ts", ".github/workflows/ci.ts", "src/a space.ts", "src/a..b.ts", "src/a-warning.ts", "src//b.ts", "src/./c.ts",
        ].map(
          (filename) => ({ status: "added", filename, patch: "@@ -0,0 +1 @@\n+line" }),
        ) },
      },
      [`GET ${annotationsPath(101)}`]: {
        body: [
          failure("src/z.ts"), failure("src/main.ts"), failure("src/added.ts"),
          failure("src/absent.ts"), failure(".github/workflows/ci.ts"), failure("src/a space.ts"), failure("src/a..b.ts"),
          failure("src//b.ts"), failure("src/./c.ts"), { path: "src/a-warning.ts", annotation_level: "warning" },
        ],
      },
      [`GET ${annotationsPath(102)}`]: { body: [failure("src/main.ts"), failure("src/other.ts")] },
      "GET /repos/o/r/contents/src/absent.ts?ref=main000": { status: 404 },
      "GET /repos/o/r/contents/src/main.ts?ref=main000": { body: {} },
      "GET /repos/o/r/contents/src/other.ts?ref=main000": { body: {} },
      "GET /repos/o/r/contents/src/z.ts?ref=main000": { body: {} },
    }));
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci", "lint"] });
    const reading = await obs.observePr(42);
    expect(reading.ci).toEqual({
      sha: "head111", state: "fail", runs: [101, 102], failed: ["ci", "lint"],
      failed_in: ["src/added.ts", "src/main.ts", "src/other.ts"],
    });
    expect(JSON.stringify(reading)).not.toContain("annotation title");
    expect(JSON.stringify(reading)).not.toContain("annotation message");
    expect(calls.map((c) => c.path)).toContain("/repos/o/r/contents/src/absent.ts?ref=main000");
    expect(calls.map((c) => c.path)).toContain("/repos/o/r/contents/src/main.ts?ref=main000");
    expect(calls.map((c) => c.path)).not.toContain("/repos/o/r/contents/src/added.ts?ref=main000");
    expect((await obs.observePr(42)).ci).toEqual(reading.ci);
    expect(calls.filter((c) => c.path.includes("/annotations")).map((c) => c.path)).toEqual([
      annotationsPath(101), annotationsPath(102),
    ]);
  });

  test("observePr chooses failure paths again when main or the comparison changes", async () => {
    let main = "main000";
    let files = ["src/app.ts"];
    const { auth, calls } = makeServer({
      ...basePrRoutes({
        [`GET ${prChecksPath}`]: { body: { check_runs: [failedCheck] } },
        [`GET ${annotationsPath(101)}`]: { body: ["src/new.ts", "src/old.ts"].map((path) => ({ path, annotation_level: "failure" })) },
        "GET /repos/o/r/contents/src/old.ts?ref=main000": { body: {} },
        "GET /repos/o/r/contents/src/new.ts?ref=main001": { body: {} },
      }),
      "GET /repos/o/r/git/ref/heads/main": () => ({ body: { object: { sha: main } } }),
      "GET /repos/o/r/compare/main001...head111": () => ({
        body: { behind_by: 3, files: files.map((filename) => ({ status: "added", filename, patch: "@@ -0,0 +1 @@\n+line" })) },
      }),
    });
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
    expect((await obs.observePr(42)).ci.failed_in).toEqual(["src/old.ts"]);
    main = "main001";
    expect((await obs.observePr(42)).ci.failed_in).toEqual(["src/new.ts"]);
    files = [...files, "src/old.ts"];
    expect((await obs.observePr(42)).ci.failed_in).toEqual(["src/new.ts", "src/old.ts"]);
    expect(calls.filter((c) => c.path === annotationsPath(101))).toHaveLength(1);
  });

  test("observePr caches failure paths by all failed runs", async () => {
    let lintRun = 102;
    const { auth } = makeServer({
      ...basePrRoutes({
        [`GET ${annotationsPath(101)}`]: { body: [{ path: "src/a.ts", annotation_level: "failure" }] },
        [`GET ${annotationsPath(102)}`]: { body: [{ path: "src/b.ts", annotation_level: "failure" }] },
        [`GET ${annotationsPath(103)}`]: { body: [{ path: "src/c.ts", annotation_level: "failure" }] },
        "GET /repos/o/r/contents/src/a.ts?ref=main000": { body: {} },
        "GET /repos/o/r/contents/src/b.ts?ref=main000": { body: {} },
        "GET /repos/o/r/contents/src/c.ts?ref=main000": { body: {} },
      }),
      [`GET ${prChecksPath}`]: () => ({ body: { check_runs: [failedCheck, { ...failedCheck, id: lintRun, name: "lint" }] } }),
    });
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci", "lint"] });
    expect((await obs.observePr(42)).ci.failed_in).toEqual(["src/a.ts", "src/b.ts"]);
    lintRun = 103;
    expect((await obs.observePr(42)).ci.failed_in).toEqual(["src/a.ts", "src/c.ts"]);
  });

  test("observePr keeps a changed failure path after six main lookups among nine missing paths", async () => {
    const missing = Array.from({ length: 9 }, (_, i) => `src/absent${i}.ts`);
    const { auth, calls } = makeServer(basePrRoutes({
      [`GET ${prChecksPath}`]: { body: { check_runs: [failedCheck] } },
      [`GET ${annotationsPath(101)}`]: {
        body: [...missing, "src/app.ts"].map((path) => ({ path, annotation_level: "failure" })),
      },
    }));
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
    expect((await obs.observePr(42)).ci.failed_in).toEqual(["src/app.ts"]);
    expect(calls.filter((c) => c.path.startsWith("/repos/o/r/contents/src/")).map((c) => c.path)).toEqual(
      missing.slice(0, 6).map((file) => `/repos/o/r/contents/${file}?ref=main000`),
    );
  });

  test.each(["annotations", "contents"])("observePr retries a failed %s lookup without losing the reading", async (lookup) => {
    let attempts = 0;
    const { auth, calls } = makeServer({
      ...basePrRoutes({
        [`GET ${prChecksPath}`]: { body: { check_runs: [failedCheck] } },
      }),
      [`GET ${annotationsPath(101)}`]: () => ({
        status: lookup === "annotations" && ++attempts === 1 ? 500 : 200,
        body: [{ path: "src/main.ts", annotation_level: "failure" }],
      }),
      "GET /repos/o/r/contents/src/main.ts?ref=main000": () => ({
        status: lookup === "contents" && ++attempts === 1 ? 500 : 200,
        body: {},
      }),
    });
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
    const reading = await obs.observePr(42);
    expect(reading).toMatchObject({
      pr_number: 42, head_sha: "head111", main_sha: "main000", files: ["src/app.ts"], owner_review: null,
    });
    expect(reading.ci).toEqual({ sha: "head111", state: "fail", runs: [101], failed: ["ci"] });
    expect((await obs.observePr(42)).ci.failed_in).toEqual(["src/main.ts"]);
    expect(calls.filter((c) => c.path === annotationsPath(101))).toHaveLength(lookup === "annotations" ? 2 : 1);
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
      expect(r.owner_review).toEqual({ state: "approved", id: "1", present: "1", on_head: true });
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
              { id: 9, user: { login: "second" }, state: "APPROVED", commit_id: "head111" },
              { id: 4, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "old000" },
            ],
          },
        }),
      );
      const r = await new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] }).observePr(42);
      expect(r.owner_review).toEqual({ state: "approved", id: "4,9", present: "4,9", on_head: false });
    }

    // The same, with only one of the two owners approving: a partial set, reported so the ticket sees that approval.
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
            body: [{ id: 4, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "old000" }],
          },
        }),
      );
      const r = await new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] }).observePr(42);
      expect(r.owner_review).toEqual({ state: "partial", id: "4", present: "4", on_head: false });
    }

    // Two owners of the same path: one approval covers it, the newest. The other owner's older approval, still shown
    // by GitHub, neither spoils a fresh one nor joins an accepted one after an update.
    for (const commit_id of ["head111", "old000"]) {
      const { auth } = makeServer(
        basePrRoutes({
          "GET /repos/o/r/contents/.github/CODEOWNERS?ref=main000": { body: "/owned/ @YangLeoZhao @second\n" },
          "GET /repos/o/r/compare/main000...head111": ownedCompare,
          "GET /repos/o/r/pulls/42/reviews?per_page=100": {
            body: [
              { id: 4, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "old000" },
              { id: 9, user: { login: "second" }, state: "APPROVED", commit_id },
            ],
          },
        }),
      );
      const r = await new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] }).observePr(42);
      expect(r.owner_review).toEqual({ state: "approved", id: "9", present: "4,9", on_head: commit_id === "head111" });
    }

    // Approved on an older commit: reported. Which diff it approves is the ticket's record (#180).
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
      expect(r.owner_review).toEqual({ state: "approved", id: "1", present: "1", on_head: false });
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
    expect(r.owner_review).toEqual({ state: "approved", id: "2", present: "2", on_head: true });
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
    // On the owner lane, with an approval: every read is needed.
    const { auth } = makeServer(basePrRoutes({
      "GET /repos/o/r/compare/main000...head111": {
        body: { behind_by: 0, files: [{ status: "modified", filename: "owned/a.ts", patch: "@@ -1 +1 @@\n-a\n+b" }] },
      },
      "GET /repos/o/r/pulls/42/reviews?per_page=100": {
        body: [{ id: 1, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "head111" }],
      },
      [failingRoute]: { status: 500, body: { message: "boom" } },
    }));
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
    await expect(obs.observePr(42)).rejects.toThrow();
  });

  test("observePr names a required check GitHub never closed from five minutes after it ended, by the observer's clock (#383)", async () => {
    const ended = Date.parse("2026-12-23T10:00:00Z");
    const { auth } = makeServer(basePrRoutes({
      "GET /repos/o/r/commits/head111/check-runs?filter=latest&per_page=100": {
        body: {
          check_runs: [
            { id: 101, name: "ci", status: "completed", conclusion: "success", check_suite: { id: 10 }, app: { slug: "github-actions" } },
            {
              id: 102, name: "conformance", status: "in_progress", conclusion: "success", check_suite: { id: 10 },
              started_at: "2026-12-23T09:59:55Z", completed_at: "2026-12-23T10:00:00Z", app: { slug: "github-actions" },
            },
          ],
        },
      },
    }));
    const clock = { t: ended + 5 * 60_000 - 1 };
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci", "conformance"], now: () => clock.t });
    expect((await obs.observePr(42)).ci).toEqual({ sha: "head111", state: "pending", runs: [101, 102] });
    clock.t += 1;
    expect((await obs.observePr(42)).ci).toEqual({ sha: "head111", state: "pending", runs: [101, 102], unclosed: [102] });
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

  test("observePr fingerprints a complete compare whose large text file has no patch, and reads the owner's approval", async () => {
    // T446: GitHub lists every file and leaves out the patch of a large one; its blob sha stands for it.
    const compareOf = (dir: string, lock: Record<string, unknown> = {}): FakeRoute => ({
      body: {
        behind_by: 0,
        files: [
          { status: "modified", filename: `${dir}/tool.ts`, patch: "@@ -1 +1 @@\n-a\n+b", additions: 1, deletions: 1, changes: 2 },
          { status: "added", filename: `${dir}/package-lock.json`, sha: "b10b5ha", additions: 2808, deletions: 0, changes: 2808, ...lock },
        ],
      },
    });
    const approved: FakeRoute = { body: [{ id: 1, user: { login: "YangLeoZhao" }, state: "APPROVED", commit_id: "head111" }] };
    const reading = (compare: FakeRoute) => {
      const server = makeServer(basePrRoutes({
        "GET /repos/o/r/compare/main000...head111": compare,
        "GET /repos/o/r/pulls/42/reviews?per_page=100": approved,
      }));
      const obs = new GitHubObserver(server.auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });
      const reviewCalls = () => server.calls.filter((c) => c.path.includes("/reviews")).length;
      return { obs, reviewCalls };
    };

    const owned = reading(compareOf("owned"));
    const r = await owned.obs.observePr(42);
    expect(r.diff_fp).toMatch(/^[0-9a-f]{64}$/);
    expect(r.owner_lane).toBe(true);
    expect(r.owner_review).toEqual({ state: "approved", id: "1", present: "1", on_head: true });
    expect(r.files).toEqual(["owned/package-lock.json", "owned/tool.ts"]);
    expect(owned.reviewCalls()).toBe(1);
    expect((await owned.obs.observePr(42)).diff_fp).toBe(r.diff_fp);

    const otherSha = await reading(compareOf("owned", { sha: "0th3r5ha" })).obs.observePr(42);
    expect(otherSha.diff_fp).toMatch(/^[0-9a-f]{64}$/);
    expect(otherSha.diff_fp).not.toBe(r.diff_fp);

    const src = await reading(compareOf("src")).obs.observePr(42);
    expect(src.diff_fp).toMatch(/^[0-9a-f]{64}$/);
    expect(src.diff_fp).not.toBe(r.diff_fp);
    expect(src.owner_lane).toBe(false);

    const noSha = reading(compareOf("owned", { sha: undefined }));
    const n = await noSha.obs.observePr(42);
    expect(n.diff_fp).toBeNull();
    expect(n.owner_lane).toBe(true);
    expect(n.owner_review).toBeNull();
    expect(noSha.reviewCalls()).toBe(0);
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

  test("codeownersCache drops the oldest entry past 1000 while keeping the newest cached", async () => {
    let currentMain = "main0";
    const codeownersReads = new Map<string, number>();
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const path = `${url.pathname}${url.search}`;
      const method = init?.method ?? "GET";
      if (path === "/app/installations/1/access_tokens" && method === "POST") {
        return new Response(
          JSON.stringify({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (path === "/repos/o/r/pulls/42") {
        return new Response(
          JSON.stringify({
            state: "open",
            merged: false,
            merge_commit_sha: null,
            base: { ref: "main" },
            head: { sha: "head111", ref: "factory/T1-1" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (path === "/repos/o/r/git/ref/heads/main") {
        return new Response(JSON.stringify({ object: { sha: currentMain } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (path.startsWith("/repos/o/r/compare/")) {
        return new Response(
          JSON.stringify({
            behind_by: 0,
            files: [{ status: "modified", filename: "src/app.ts", patch: "@@ -1 +1 @@\n-a\n+b" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (path.startsWith("/repos/o/r/contents/.github/CODEOWNERS?ref=")) {
        const ref = url.searchParams.get("ref")!;
        codeownersReads.set(ref, (codeownersReads.get(ref) ?? 0) + 1);
        return new Response("src/ @owner\n", { status: 200, headers: { "content-type": "text/plain" } });
      }
      if (path.startsWith("/repos/o/r/commits/head111/check-runs")) {
        return new Response(JSON.stringify({ check_runs: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (path === "/repos/o/r/commits/head111/status") {
        return new Response(JSON.stringify({ statuses: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (path.startsWith("/repos/o/r/pulls/42/reviews")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ message: `unmocked ${method} ${path}` }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    };

    const auth = new AppAuth(
      { appId: "1", installationId: "1", privateKeyPem: privateKey },
      { api: "https://api.example", fetch: fakeFetch, clock: { now: () => Date.now() } },
    );
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: [] });

    for (let i = 0; i <= 1000; i++) {
      currentMain = `main${i}`;
      await obs.observePr(42);
    }
    expect(codeownersReads.get("main0")).toBe(1);
    expect(codeownersReads.get("main1000")).toBe(1);

    // Newest commit stays cached.
    currentMain = "main1000";
    await obs.observePr(42);
    expect(codeownersReads.get("main1000")).toBe(1);

    // Oldest commit was evicted and is read again.
    currentMain = "main0";
    await obs.observePr(42);
    expect(codeownersReads.get("main0")).toBe(2);
  });

  test("mainRerunTriggered drops the oldest entry past 1000 while keeping the newest cached", async () => {
    let currentMain = "main0";
    const reruns = new Map<string, number>();
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const path = `${url.pathname}${url.search}`;
      const method = init?.method ?? "GET";
      if (path === "/app/installations/1/access_tokens" && method === "POST") {
        return new Response(
          JSON.stringify({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (path === "/repos/o/r/git/ref/heads/main") {
        return new Response(JSON.stringify({ object: { sha: currentMain } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (path === `/repos/o/r/commits/${currentMain}/check-runs?filter=all&per_page=100`) {
        return new Response(
          JSON.stringify({
            check_runs: [
              { id: 1, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: 77 } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (path === `/repos/o/r/commits/${currentMain}/status`) {
        return new Response(JSON.stringify({ statuses: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (path === "/repos/o/r/actions/runs?check_suite_id=77") {
        return new Response(
          JSON.stringify({ workflow_runs: [{ id: 9001, status: "completed", run_attempt: 1 }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (path === "/repos/o/r/actions/runs/9001/rerun-failed-jobs" && method === "POST") {
        reruns.set(currentMain, (reruns.get(currentMain) ?? 0) + 1);
        return new Response(JSON.stringify({}), { status: 201, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ message: `unmocked ${method} ${path}` }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    };

    const auth = new AppAuth(
      { appId: "1", installationId: "1", privateKeyPem: privateKey },
      { api: "https://api.example", fetch: fakeFetch, clock: { now: () => Date.now() } },
    );
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci"] });

    for (let i = 0; i <= 1000; i++) {
      currentMain = `main${i}`;
      await obs.observeMain();
    }
    expect(reruns.get("main0")).toBe(1);
    expect(reruns.get("main1000")).toBe(1);

    // Current (newest) main commit does not trigger a duplicate rerun.
    currentMain = "main1000";
    await obs.observeMain();
    expect(reruns.get("main1000")).toBe(1);

    // Oldest entry was evicted past 1000.
    currentMain = "main0";
    await obs.observeMain();
    expect(reruns.get("main0")).toBe(2);
  });

  test("mainRerunTriggered keeps recent entries when eviction happens at cap (does not clear the set)", async () => {
    let currentMain = "main0";
    let suites = [77];
    const reruns = new Map<string, number>();
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const path = `${url.pathname}${url.search}`;
      const method = init?.method ?? "GET";
      if (path === "/app/installations/1/access_tokens" && method === "POST") {
        return new Response(
          JSON.stringify({ token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (path === "/repos/o/r/git/ref/heads/main") {
        return new Response(JSON.stringify({ object: { sha: currentMain } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (path === `/repos/o/r/commits/${currentMain}/check-runs?filter=all&per_page=100`) {
        const check_runs = suites.length === 1
          ? [
              { id: 1, name: "ci", status: "completed", conclusion: "failure", check_suite: { id: suites[0]! } },
              { id: 2, name: "lint", status: "completed", conclusion: "success", check_suite: { id: suites[0]! } },
            ]
          : suites.map((suiteId, idx) => ({
              id: idx + 1,
              name: idx === 0 ? "ci" : "lint",
              status: "completed",
              conclusion: "failure",
              check_suite: { id: suiteId },
            }));
        return new Response(
          JSON.stringify({ check_runs }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (path === `/repos/o/r/commits/${currentMain}/status`) {
        return new Response(JSON.stringify({ statuses: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const suiteMatch = path.match(/^\/repos\/o\/r\/actions\/runs\?check_suite_id=(\d+)$/);
      if (suiteMatch) {
        const suiteId = Number(suiteMatch[1]);
        return new Response(
          JSON.stringify({ workflow_runs: [{ id: 9000 + suiteId, status: "completed", run_attempt: 1 }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const rerunMatch = path.match(/^\/repos\/o\/r\/actions\/runs\/(\d+)\/rerun-failed-jobs$/);
      if (rerunMatch && method === "POST") {
        const key = `${currentMain}:${Number(rerunMatch[1]) - 9000}`;
        reruns.set(key, (reruns.get(key) ?? 0) + 1);
        return new Response(JSON.stringify({}), { status: 201, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ message: `unmocked ${method} ${path}` }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    };

    const auth = new AppAuth(
      { appId: "1", installationId: "1", privateKeyPem: privateKey },
      { api: "https://api.example", fetch: fakeFetch, clock: { now: () => Date.now() } },
    );
    const obs = new GitHubObserver(auth, { owner: "o", repo: "r", requiredChecks: ["ci", "lint"] });

    // Fill 999 entries (main0..main998, suite 77).
    for (let i = 0; i < 999; i++) {
      currentMain = `main${i}`;
      await obs.observeMain();
    }
    // Current main has two failing suites: suite 77 is entry #1000, suite 78 triggers eviction at cap.
    currentMain = "main999";
    suites = [77, 78];
    await obs.observeMain();
    expect(reruns.get("main999:77")).toBe(1);
    expect(reruns.get("main999:78")).toBe(1);

    // Re-observing current main must not rerun either suite (would fail if eviction cleared the whole set).
    await obs.observeMain();
    expect(reruns.get("main999:77")).toBe(1);
    expect(reruns.get("main999:78")).toBe(1);

    // A recent earlier main also survives eviction.
    currentMain = "main998";
    suites = [77];
    await obs.observeMain();
    expect(reruns.get("main998:77")).toBe(1);
  });
});

describe("a cancelled check while its workflow still runs on the head (T446)", () => {
  const A = 143469753423;
  const B = 143469755264;
  const CI = 442619677;
  const OLD = 466599094;
  const required = ["model-check", "conformance", "test"];
  const runsPath = "/repos/o/r/actions/runs?head_sha=head111&per_page=100";
  const check = (id: number, name: string, status: string, conclusion: string | null, suite: number | null) => ({
    id, name, status, conclusion, check_suite: suite === null ? null : { id: suite },
  });
  const first = [
    check(164241046560, "model-check", "completed", "cancelled", A),
    check(164241046599, "conformance", "completed", "cancelled", A),
    check(164241056290, "test", "completed", "cancelled", A),
    check(164241058373, "model-check", "completed", "success", B),
    check(164241058703, "conformance", "completed", "success", B),
    check(164241058527, "test-shard (1)", "in_progress", null, B),
  ];
  const firstRuns = [164241056290, 164241058373, 164241058703];
  const runA = (status = "completed") => ({ id: 1, workflow_id: CI, check_suite_id: A, status });
  const runB = (status = "completed") => ({ id: 2, workflow_id: CI, check_suite_id: B, status });
  const oldTests = (status = "completed") => ({ id: 3, workflow_id: OLD, check_suite_id: 9003, status });

  const observe = (checkRuns: unknown[], routes: Record<string, FakeRoute> = {}) => {
    const server = makeServer(basePrRoutes({ [`GET ${prChecksPath}`]: { body: { check_runs: checkRuns } }, ...routes }));
    const obs = new GitHubObserver(server.auth, { owner: "o", repo: "r", requiredChecks: required });
    return { obs, calls: server.calls };
  };
  const listing = (workflow_runs: unknown) => ({ [`GET ${runsPath}`]: { body: { workflow_runs } } });

  test("observePr: pending while the sibling run goes on", async () => {
    const { obs, calls } = observe(first, listing([runA(), runB("in_progress")]));
    expect((await obs.observePr(42)).ci).toEqual({ sha: "head111", state: "pending", runs: firstRuns });
    expect(calls.filter((c) => c.path === runsPath)).toHaveLength(1);

    for (const runs of [[runA(), runB()], [runA(), runB(), oldTests("in_progress")], [runB("in_progress")]]) {
      const { obs } = observe(first, listing(runs));
      expect((await obs.observePr(42)).ci).toEqual({ sha: "head111", state: "error", runs: firstRuns });
    }
  });

  test("observePr: pending while the cancelled run is re-run", async () => {
    const { obs } = observe(first.slice(0, 3), listing([runA("queued")]));
    expect((await obs.observePr(42)).ci.state).toBe("pending");

    const page2 = "/repos/o/r/actions/runs?head_sha=head111&per_page=100&page=2";
    const paged = observe(first, {
      [`GET ${runsPath}`]: {
        body: { workflow_runs: [runA()] },
        headers: { link: `<https://api.example${page2}>; rel="next"` },
      },
      [`GET ${page2}`]: { body: { workflow_runs: [runB("queued")] } },
    });
    expect((await paged.obs.observePr(42)).ci.state).toBe("pending");
    expect(paged.calls.map((c) => c.path).filter((p) => p.startsWith("/repos/o/r/actions/runs"))).toEqual([runsPath, page2]);
  });

  test("observePr reads the workflow runs for no other reading", async () => {
    const newer = (name: string, status: string, conclusion: string | null, suite: number | null = B) =>
      check(164244903252, name, status, conclusion, suite);
    const cases: [unknown[], string][] = [
      [[...first, newer("test", "completed", "success")], "pass"],
      [[...first, newer("test", "completed", "failure")], "fail"],
      [[...first, newer("test", "in_progress", null)], "pending"],
      [[...first, newer("test", "completed", "timed_out")], "error"],
      [[...first, newer("conformance", "completed", "timed_out")], "error"],
      [[...first, newer("conformance", "completed", "failure")], "fail"],
    ];
    for (const [checkRuns, state] of cases) {
      const { obs, calls } = observe(checkRuns, { [`GET ${annotationsPath(164244903252)}`]: { body: [] } });
      expect((await obs.observePr(42)).ci.state, state).toBe(state);
      expect(calls.some((c) => c.path.startsWith("/repos/o/r/actions/runs")), state).toBe(false);
    }

    const rerun = observe(
      [...first, newer("test", "completed", "success"), check(164244999999, "test", "completed", "cancelled", A)],
      listing([runA(), runB(), oldTests()]),
    );
    expect((await rerun.obs.observePr(42)).ci.state).toBe("error");
  });

  test("observePr rejects the reading when the list fails", async () => {
    for (const routes of [
      { [`GET ${runsPath}`]: { status: 500, body: { message: "boom" } } },
      { [`GET ${runsPath}`]: { body: {} } },
      listing(null),
      {},
    ]) {
      const { obs } = observe(first, routes);
      await expect(obs.observePr(42)).rejects.toThrow();
    }
  });
});
