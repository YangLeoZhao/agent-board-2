// The REST calls the probes make on the sandbox repository, and the flows
// built from them. Branches are `probe/<run>/<slug>`, and every branch and pull
// request a flow creates is closed or deleted by the probe's cleanup.
import { type Client, GitHubError, type Json, type Res, type Scope, must } from "./github.ts";

const enc = encodeURIComponent;

export function rest(c: Client, repo: string) {
  const r = `/repos/${repo}`;
  const [owner, name] = repo.split("/");
  return {
    as: c.as,
    getRepo: () => c.call("GET", r),
    getRef: (branch: string) => c.call("GET", `${r}/git/ref/heads/${branch}`),
    // Classic protection needs the Administration permission, which neither App has: the answer is recorded as given.
    protection: (branch: string) => c.call("GET", `${r}/branches/${branch}/protection`),
    rules: (branch: string) => c.call("GET", `${r}/rules/branches/${branch}`),
    createBranch: (branch: string, sha: string) => c.call("POST", `${r}/git/refs`, { ref: `refs/heads/${branch}`, sha }),
    deleteBranch: (branch: string) => c.call("DELETE", `${r}/git/refs/heads/${branch}`),
    getFile: (path: string, ref: string) => c.call("GET", `${r}/contents/${path}?ref=${enc(ref)}`),
    putFile: (branch: string, path: string, text: string, sha: string | null) =>
      c.call("PUT", `${r}/contents/${path}`, {
        message: `probe: write ${path}`,
        content: Buffer.from(text).toString("base64"),
        branch,
        ...(sha === null ? {} : { sha }),
      }),
    deleteFile: (branch: string, path: string, sha: string) =>
      c.call("DELETE", `${r}/contents/${path}`, {
        message: `probe: delete ${path}`,
        branch,
        sha,
      }),
    tree: (sha: string) => c.call("GET", `${r}/git/trees/${sha}?recursive=1`),
    commit: (sha: string) => c.call("GET", `${r}/git/commits/${sha}`),
    repoCommit: (sha: string) => c.call("GET", `${r}/commits/${sha}`),
    compare: (base: string, head: string) => c.call("GET", `${r}/compare/${base}...${head}`),
    mergeBranch: (base: string, head: string) => c.call("POST", `${r}/merges`, { base, head }),
    openPr: (branch: string, title: string) =>
      c.call("POST", `${r}/pulls`, {
        title,
        head: branch,
        base: "main",
        body: "Opened by scripts/github-probes in agent-board-2. The probe closes it.",
      }),
    getPr: (n: number) => c.call("GET", `${r}/pulls/${n}`),
    closePr: (n: number) => c.call("PATCH", `${r}/pulls/${n}`, { state: "closed" }),
    review: (n: number, sha: string, event: "APPROVE") =>
      c.call("POST", `${r}/pulls/${n}/reviews`, { commit_id: sha, event }),
    reviews: (n: number) => c.call("GET", `${r}/pulls/${n}/reviews?per_page=100`),
    // REST has no review decision; GraphQL's is what the pull request's page shows.
    reviewDecision: (n: number) =>
      c.call("POST", "/graphql", {
        query: "query($o: String!, $r: String!, $n: Int!) { repository(owner: $o, name: $r) { pullRequest(number: $n) { reviewDecision } } }",
        variables: { o: owner, r: name, n },
      }),
    merge: (n: number, sha: string) => c.call("PUT", `${r}/pulls/${n}/merge`, { sha, merge_method: "squash" }),
    comment: (n: number, body: string) => c.call("POST", `${r}/issues/${n}/comments`, { body }),
    reviewComment: (n: number, sha: string, path: string, line: number) =>
      c.call("POST", `${r}/pulls/${n}/comments`, {
        body: "probe: a review thread",
        commit_id: sha,
        path,
        line,
        side: "RIGHT",
      }),
    deleteReviewComment: (id: number) => c.call("DELETE", `${r}/pulls/comments/${id}`),
    checkRuns: (sha: string, filter: "latest" | "all") =>
      c.call("GET", `${r}/commits/${sha}/check-runs?check_name=ci&filter=${filter}&per_page=100`),
    runsOfSuite: (suite: number) => c.call("GET", `${r}/actions/runs?check_suite_id=${suite}`),
    runsForSha: (sha: string) => c.call("GET", `${r}/actions/runs?head_sha=${sha}&per_page=100`),
    rerunFailed: (run: number) => c.call("POST", `${r}/actions/runs/${run}/rerun-failed-jobs`),
    cancelRun: (run: number) => c.call("POST", `${r}/actions/runs/${run}/cancel`),
  };
}

export type Rest = ReturnType<typeof rest>;

export interface Ctx {
  repo: string;
  run: string;
  builder: Rest;
  reviewer: Rest;
  // Registers a cleanup step. They run in reverse order after the probe, whatever happened.
  defer(step: () => Promise<unknown>): void;
  clock: Clock;
  // Every wait takes its interval and its length from here, so tests can shorten them.
  time: { pollMs: number; minute: number };
  // Another installation token, revoked after the probe.
  mint(app: "builder" | "reviewer", scope: Scope): Promise<{ rest: Rest; grant: Json }>;
  // Clones `branch`, commits `files` (after merging main into it with git, if `mergeMain`), and runs
  // `git push` as the builder App (token never in argv/URL/output).
  gitPush(branch: string, files: Record<string, string>, opts?: { mergeMain?: boolean }): Promise<{ exitCode: number; output: string }>;
}

export interface Outcome {
  status: "pass" | "fail" | "answered";
  observed: Record<string, unknown>;
}

export interface Probe {
  name: string;
  // The assumption about GitHub that the design rests on, in one sentence.
  assumption: string;
  run(ctx: Ctx): Promise<Outcome>;
}

export const verdict = (ok: boolean, observed: Record<string, unknown>): Outcome => ({
  status: ok ? "pass" : "fail",
  observed,
});

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

// Reads until `done` holds or the time is up, and returns the last reading either way.
export async function poll<T>(
  clock: Clock,
  read: () => Promise<T>,
  done: (v: T) => boolean,
  timeoutMs: number,
  intervalMs: number,
): Promise<{ value: T; done: boolean }> {
  const end = clock.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return { value, done: true };
    if (clock.now() >= end) return { value, done: false };
    await clock.sleep(intervalMs);
  }
}

export async function waitFor<T>(
  clock: Clock,
  what: string,
  read: () => Promise<T>,
  done: (v: T) => boolean,
  timeoutMs: number,
  intervalMs: number,
): Promise<T> {
  const r = await poll(clock, read, done, timeoutMs, intervalMs);
  if (!r.done)
    throw new Error(`gave up after ${timeoutMs / 1000}s waiting for ${what}; last seen: ${JSON.stringify(r.value).slice(0, 2000)}`);
  return r.value;
}

// The short form of an answer, for results.json. The fixtures keep the whole of it.
export const answer = (res: Res) => ({ status: res.status, message: res.body?.message ?? null });

// What GitHub documents each call to answer when it does what was asked, and when it refuses by the
// rule the probe is about. Merge a pull request: 405 "if merge cannot be performed", 409 "if sha was
// provided and pull request head did not match"; its 422 is "Validation failed", no rule, so an error.
const ANSWERS = {
  mergeBlocked: { accepted: [200], refused: [405] },
  mergeNamingAnotherSha: { accepted: [200], refused: [409] },
  review: { accepted: [200], refused: [422] },
  mergeBranch: { accepted: [201, 204], refused: [409] },
  writeWithReadOnlyToken: { accepted: [201], refused: [403] },
};

// Whether GitHub accepted or refused by its rules. Any other answer (a bad token, a wrong path,
// a rate limit, an outage) says nothing about the assumption, so it stops the probe as an error.
export function judge(res: Res, call: keyof typeof ANSWERS): "accepted" | "refused" {
  const { accepted, refused } = ANSWERS[call];
  if (accepted.includes(res.status)) return "accepted";
  if (refused.includes(res.status)) return "refused";
  throw new GitHubError(res, [...accepted, ...refused]);
}

export async function mainSha(ctx: Ctx): Promise<string> {
  return must(await ctx.builder.getRef("main"), 200).body.object.sha;
}

export async function readText(ctx: Ctx, path: string, ref: string): Promise<{ text: string; sha: string } | null> {
  const res = must(await ctx.builder.getFile(path, ref), 200, 404);
  if (res.status === 404) return null;
  return { text: Buffer.from(res.body.content, "base64").toString("utf8"), sha: res.body.sha };
}

// Commits one file to a branch as the builder App, and returns the new head.
export async function write(ctx: Ctx, branch: string, path: string, text: string): Promise<string> {
  const current = await readText(ctx, path, branch);
  return must(await ctx.builder.putFile(branch, path, text, current?.sha ?? null), 200, 201).body.commit.sha;
}

export interface Branch {
  name: string;
  base: string;
  head: string;
}

export async function branch(ctx: Ctx, slug: string, files: Record<string, string>): Promise<Branch> {
  const base = await mainSha(ctx);
  const name = `probe/${ctx.run}/${slug}`;
  must(await ctx.builder.createBranch(name, base), 201);
  ctx.defer(async () => must(await ctx.builder.deleteBranch(name), 204, 422));
  let head = base;
  for (const [path, text] of Object.entries(files)) head = await write(ctx, name, path, text);
  return { name, base, head };
}

export interface Pr extends Branch {
  number: number;
}

export async function pr(ctx: Ctx, slug: string, files: Record<string, string>): Promise<Pr> {
  const b = await branch(ctx, slug, files);
  const number: number = must(await ctx.builder.openPr(b.name, `probe ${ctx.run} ${slug}`), 201).body.number;
  ctx.defer(async () => {
    if (must(await ctx.builder.getPr(number), 200).body.state === "open") must(await ctx.builder.closePr(number), 200);
  });
  return { ...b, number };
}

// The latest check run named `ci` on a commit, once it has completed.
export async function ciDone(ctx: Ctx, sha: string): Promise<Json> {
  return waitFor(
    ctx.clock,
    `ci to complete on ${sha}`,
    async () => must(await ctx.reviewer.checkRuns(sha, "latest"), 200).body.check_runs[0],
    (run: Json) => run?.status === "completed",
    15 * ctx.time.minute,
    ctx.time.pollMs,
  );
}

export async function green(ctx: Ctx, p: Pr): Promise<void> {
  const run = await ciDone(ctx, p.head);
  if (run.conclusion !== "success") throw new Error(`ci concluded ${run.conclusion} on ${p.head}, which the probe needs green`);
}

export const READY = ["clean", "has_hooks", "unstable"];

export async function getPr(ctx: Ctx, n: number): Promise<Json> {
  return must(await ctx.reviewer.getPr(n), 200).body;
}

// GitHub computes mergeability after each change, and documents `mergeable: null` as "not yet".
// Waits until it has an answer, any answer.
export async function settled(ctx: Ctx, n: number): Promise<Json> {
  return waitFor(
    ctx.clock,
    `GitHub to compute the mergeability of #${n}`,
    () => getPr(ctx, n),
    (p: Json) => p.mergeable !== null,
    2 * ctx.time.minute,
    ctx.time.pollMs,
  );
}

// Gives GitHub time to count a change as making the PR mergeable, and returns the PR either way.
export async function mergeableNow(ctx: Ctx, n: number): Promise<Json> {
  return (await poll(ctx.clock, () => getPr(ctx, n), (p: Json) => READY.includes(p.mergeable_state), 2 * ctx.time.minute, ctx.time.pollMs)).value;
}

// The PR brought up to date with main by GitHub's merge, as the factory does, if main has moved since
// it was made: a rehearsal merging into the same sandbox moves it (probe 04 on Dec 15, #207).
export async function current(ctx: Ctx, p: Pr): Promise<Pr> {
  if ((await mainSha(ctx)) === p.base) return p;
  const update = must(await ctx.builder.mergeBranch(p.name, "main"), 201, 204);
  return update.status === 204 ? p : { ...p, head: update.body.sha };
}

// The same just before a merge the probe expects to succeed: CI again on the new head, and the reviewer
// App's approval there (GitHub moves it; approving again costs nothing if it did).
export async function caughtUp(ctx: Ctx, p: Pr): Promise<Pr> {
  const q = await current(ctx, p);
  if (q.head === p.head) return p;
  await green(ctx, q);
  must(await ctx.reviewer.review(q.number, q.head, "APPROVE"), 200);
  await mergeableNow(ctx, q.number);
  return q;
}

// CI green and the reviewer App's approval on a head up to date with main: everything the branch rules
// ask of a PR off the owner's paths. Returns the PR at that head.
export async function ready(ctx: Ctx, p: Pr): Promise<Pr> {
  const q = await current(ctx, p);
  await green(ctx, q);
  must(await ctx.reviewer.review(q.number, q.head, "APPROVE"), 200);
  await waitFor(
    ctx.clock,
    `#${q.number} to become mergeable`,
    () => getPr(ctx, q.number),
    (x: Json) => READY.includes(x.mergeable_state),
    2 * ctx.time.minute,
    ctx.time.pollMs,
  );
  return q;
}

// Moves main by a reviewed, green, squash-merged PR, the only way the branch rules allow. Returns main's new head.
export async function land(ctx: Ctx, slug: string, files: Record<string, string>): Promise<string> {
  const p = await ready(ctx, await pr(ctx, slug, files));
  return must(await ctx.reviewer.merge(p.number, p.head), 200).body.sha;
}

// The state of one review, or null if it is gone.
export async function reviewState(ctx: Ctx, n: number, id: number): Promise<string | null> {
  const list: Json[] = must(await ctx.reviewer.reviews(n), 200).body;
  return list.find((r) => r.id === id)?.state ?? null;
}

// A PR whose CI runs `code` when the first Python test module on main is imported.
export async function prWithTestCode(ctx: Ctx, slug: string, code: string): Promise<Pr> {
  const main = await mainSha(ctx);
  const tree: Json[] = must(await ctx.builder.tree(main), 200).body.tree;
  const test = tree.find((e) => e.type === "blob" && /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(e.path));
  if (!test) throw new Error(`no Python test module on main among: ${tree.map((e) => e.path).join(", ")}`);
  const file = await readText(ctx, test.path, main);
  if (!file) throw new Error(`${test.path} vanished from main`);
  return pr(ctx, slug, { [test.path]: `${file.text}\n${code}\n` });
}
