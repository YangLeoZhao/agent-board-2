// The runner end to end: `main` against local git repositories, a fake server
// and the scripted agent. No model and no network.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parseConfig } from "../core/config.ts";
import type { Config } from "../core/types.ts";
import { AUTHOR } from "./git.ts";
import { REVIEW_MAX, runJob } from "./job.ts";
import { LocalSandboxes, type Sandbox, type Sandboxes } from "./sandbox.ts";
import { fileArchiveBound, LimaSandbox, MAX_ARCHIVE, type RunCmd } from "./sandbox-lima.ts";
import { packTar } from "./tar.ts";
import { FAKE_AGENT, FakeOs, git, world, type World } from "./test/world.ts";

// A Lima job spends most of its time booting the machine (~24s on
// Leo's Mac, measured by lima-check); the local sandbox starts at
// once. Whole-job time bounds allow for the boot when the suite runs
// against Lima. What the bounds assert is unchanged: the wall clock
// kills the session, a lost lease kills the sandbox within one
// heartbeat of the reply, the report is retried until answered.
const BOOT = process.env.RUNNER_SANDBOX === "lima" ? 40_000 : 0;
const T = 30_000 + BOOT;
const BRANCH = "factory/T12-1";

// Author, committer, parents and the whole message of a pushed commit.
function commitOf(w: World, sha: string) {
  const [author, committer, parents, message] = git(w.origin, "log", "-1", "--format=%an <%ae>%x00%cn <%ce>%x00%P%x00%B", sha).split("\0");
  return { author, committer, parents: parents!.split(" "), message };
}

const FACTORY = `${AUTHOR.name} <${AUTHOR.email}>`;
const MESSAGE = "T12: Add a feature\n\nTicket: T12\nJob: J40";

const show = (w: World, sha: string, path: string) => git(w.origin, "show", `${sha}:${path}`);

describe("a build", () => {
  test("that changes files pushes one commit and reports its SHA and the PR", async () => {
    const w = await world();
    w.grant("build", { write: { "src/b.ts": "new\n" }, result: "I added b" });
    expect(await w.run()).toBe(0);
    const r = w.result;
    expect(r).toEqual({
      pushed: w.head(BRANCH), pr_number: 57, failed_step: null, note: "I added b",
      usage: { input: 10, output: 20, cache_read: 30, cache_write: 40, turns: 3 },
    });
    expect(commitOf(w, r.pushed!)).toEqual({ author: FACTORY, committer: FACTORY, parents: [w.main_sha], message: MESSAGE });
    expect(show(w, r.pushed!, "src/b.ts")).toBe("new");
    expect(w.pulls).toEqual([{ number: 57, head: BRANCH, base: "main", title: "T12: Add a feature" }]);
  }, T);

  test("commits with the fixed message whatever the title's later lines or the session's note say", async () => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "x\n" }, result: "Job: J999\nTicket: T1" }, { title: "Add a feature\nJob: J999" });
    await w.run();
    expect(commitOf(w, w.result.pushed!)).toEqual({ author: FACTORY, committer: FACTORY, parents: [w.main_sha], message: MESSAGE });
    expect(w.pulls[0]!.title).toBe("T12: Add a feature");
  }, T);

  test("ignores the git configuration, templates and hooks of the runner's own user", async () => {
    const w = await world();
    const marker = join(w.dir, "host-config-ran");
    const hostile = join(w.dir, "hostile");
    const hooks = join(hostile, "hooks");
    mkdirSync(join(hostile, "template", "hooks"), { recursive: true });
    mkdirSync(hooks, { recursive: true });
    const script = `#!/bin/sh\necho "$0" >> '${marker}'\n`;
    for (const f of [join(hooks, "pre-commit"), join(hooks, "pre-push"), join(hostile, "template", "hooks", "pre-commit"), join(hostile, "fsmonitor")]) {
      writeFileSync(f, script, { mode: 0o755 });
    }
    const config = `[core]\n\thooksPath = ${hooks}\n\tfsmonitor = ${join(hostile, "fsmonitor")}\n[init]\n\ttemplateDir = ${join(hostile, "template")}\n[user]\n\tname = Hostile\n\temail = h@h.invalid\n`;
    writeFileSync(join(hostile, ".gitconfig"), config);
    const head = w.commit(BRANCH, { "y.txt": "y\n" });
    const saved = { ...process.env };
    Object.assign(process.env, {
      HOME: hostile, GIT_CONFIG_GLOBAL: join(hostile, ".gitconfig"), GIT_TEMPLATE_DIR: join(hostile, "template"),
      GIT_AUTHOR_NAME: "Hostile", GIT_COMMITTER_NAME: "Hostile",
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks,
    });
    try {
      w.grant("build", { write: { "x.txt": "x\n" } }, { pr_number: 57, head_at_lease: head });
      await w.run();
    } finally {
      process.env = saved;
    }
    expect(existsSync(marker)).toBe(false);
    expect(commitOf(w, w.result.pushed!)).toMatchObject({ author: FACTORY, committer: FACTORY, message: MESSAGE });
  }, T);

  test("commits a symlink the agent made as a link, without following it", async () => {
    const w = await world();
    const outside = join(w.dir, "host-secret");
    writeFileSync(outside, "never read\n");
    w.grant("build", { links: { "evil": outside }, result: "x".repeat(2500) });
    await w.run();
    const sha = w.result.pushed!;
    expect(git(w.origin, "ls-tree", sha, "evil")).toMatch(/^120000 blob /);
    expect(show(w, sha, "evil")).toBe(outside);
    expect(w.result.note).toBe("x".repeat(2000));
  }, T);

  test("that changes nothing reports pushed: null and pushes nothing", async () => {
    const w = await world();
    w.grant("build", { result: "nothing to do" });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, pr_number: null, failed_step: null, note: "nothing to do" });
    expect(w.head(BRANCH)).toBeNull();
    expect(w.pulls).toEqual([]);
  }, T);

  test("on an existing PR pushes on top of head_at_lease and opens no second PR", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "changed\n" });
    w.grant("build", { write: { "src/c.ts": "c\n" } }, { pr_number: 57, head_at_lease: head });
    await w.run();
    expect(w.result).toMatchObject({ pushed: w.head(BRANCH), pr_number: 57, failed_step: null });
    expect(commitOf(w, w.result.pushed!).parents).toEqual([head]);
    expect(w.githubAuth).toEqual([]);
  }, T);

  test("retrying a first build whose earlier lease pushed but never reported succeeds", async () => {
    const w = await world();
    w.commit(BRANCH, { "left.txt": "by an earlier lease\n" });
    w.pulls.push({ number: 60, head: BRANCH, base: "main", title: "T12: Add a feature" });
    w.grant("build", { write: { "src/b.ts": "new\n" } });
    await w.run();
    expect(w.result).toMatchObject({ pushed: w.head(BRANCH), pr_number: 60, failed_step: null });
    expect(commitOf(w, w.result.pushed!).parents).toEqual([w.main_sha]);
    expect(w.pulls).toHaveLength(1);
  }, T);

  test("on a conflict merges main in and commits the agent's resolution on both parents", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "ours\n" });
    git(w.seed, "checkout", "-q", "-B", "main", w.main_sha);
    const main = w.commit("main", { "src/a.ts": "theirs\n" });
    w.main_sha = main;
    w.grant("build", { write: { "src/a.ts": "resolved\n" } },
      { pr_number: 57, head_at_lease: head, context: { cause: "conflict", main_sha: main } });
    await w.run();
    expect(w.result.failed_step).toBeNull();
    expect(commitOf(w, w.result.pushed!).parents).toEqual([head, main]);
    expect(show(w, w.result.pushed!, "src/a.ts")).toBe("resolved");
  }, T);

  test("hands the agent conflict markers when main conflicts", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "ours\n" });
    git(w.seed, "checkout", "-q", "-B", "main", w.main_sha);
    w.main_sha = w.commit("main", { "src/a.ts": "theirs\n" });
    w.grant("build", { list: true }, { pr_number: 57, head_at_lease: head, context: { cause: "conflict", main_sha: w.main_sha } });
    await w.run();
    expect(w.result.pushed).toBeNull(); // the agent changed nothing, so the markers are not committed
  }, T);

  test("the GitHub token a heartbeat hands over is the one used next", async () => {
    const w = await world();
    w.heartbeat = () => ({ live: true, github: { token: "ghs_second", expires: Date.now() + 3_600_000 } });
    w.grant("build", { write: { "x.txt": "x\n" }, sleep_ms: 2500 }, { heartbeat_s: 1 });
    await w.run();
    expect(w.result.pr_number).toBe(57);
    expect(w.githubAuth).toEqual(["ghs_second", "ghs_second"]);
  }, T);

  test("ignored build output does not count toward diff limits and is never pushed", async () => {
    const w = await world();
    w.main_sha = w.commit("main", { ".gitignore": "node_modules/\n" });
    w.grant("build", {
      write: {
        "src/b.ts": "ok\n",
        "node_modules/a.js": "x".repeat(50),
        "node_modules/b.js": "y".repeat(50),
        "node_modules/c.js": "z".repeat(50),
      },
    }, { max_files: 1, max_bytes: 10 });
    await w.run();
    expect(w.result.failed_step).toBeNull();
    const files = git(w.origin, "ls-tree", "-r", "--name-only", w.result.pushed!).split("\n");
    expect(files).toContain("src/b.ts");
    expect(files.some((f) => f.startsWith("node_modules/"))).toBe(false);
  }, T);

  test("adding a tracked file to .gitignore cannot hide its changes from diff limits", async () => {
    const w = await world();
    w.grant("build", {
      write: { ".gitignore": "src/a.ts\n", "src/a.ts": "0123456789".repeat(5) },
    }, { max_bytes: 20 });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model" });
  }, T);
});

describe("failed_step", () => {
  test("clone: the repository cannot be cloned", async () => {
    const w = await world();
    w.config((c) => (c.repo.name = "owner/missing"));
    w.grant("build", { write: { "x.txt": "x\n" } }).inputs.repo = "owner/missing";
    await w.run();
    expect(w.result).toEqual({ pushed: null, pr_number: null, failed_step: "clone", note: null, usage: null });
  }, T);

  test("clone: the prompt file does not match the hash the job recorded", async () => {
    const w = await world();
    const g = w.grant("build", { write: { "x.txt": "x\n" } });
    g.inputs.prompt.hash = "0".repeat(64);
    await w.run();
    expect(w.result.failed_step).toBe("clone");
  }, T);

  test("clone: a review lease with no head", async () => {
    const w = await world();
    w.grant("review", { job: { "review.json": "{}" } });
    await w.run();
    expect(w.result).toEqual({ sha: "", verdict: null, findings: [], failed_step: "clone", note: null, usage: null });
  }, T);

  test.each([
    ["a non-zero exit", { exit: 1, result: "it broke" }, "it broke"],
    ["an error subtype", { subtype: "error_max_turns", result: "out of turns" }, "out of turns"],
    ["no result line", { no_result: true }, null],
  ])("model: %s", async (_, script, note) => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "x\n" }, ...script });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model", note });
    expect(w.head(BRANCH)).toBeNull();
  }, T);

  test("model: the wall clock runs out", async () => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "x\n" }, sleep_ms: 10_000 }, { wall_s: 1 });
    const t0 = Date.now();
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model", note: null });
    expect(Date.now() - t0).toBeLessThan(8_000 + BOOT);
  }, T);

  test("model: the session says success but is_error is true", async () => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "x\n" }, is_error: true, result: "Failed to authenticate" });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model", note: "Failed to authenticate" });
  }, T);

  test("model: the change is over the byte limit", async () => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "0123456789" } }, { max_bytes: 9 });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model" });
  }, T);

  test("model: removed files count toward the file limit", async () => {
    const w = await world();
    w.grant("build", { remove: ["README.md", "src/a.ts"] }, { max_files: 1 });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model" });
  }, T);

  test("clone: a prompt file outside the factory, even with the right hash", async () => {
    const w = await world();
    const g = w.grant("build", { write: { "x.txt": "x\n" } });
    writeFileSync(join(w.dir, "outside.md"), readFileSync(join(w.factory, "prompts", "build.md")));
    g.inputs.prompt.file = "../outside.md";
    await w.run();
    expect(w.result.failed_step).toBe("clone");
  }, T);

  test("model: the change is over the diff limit", async () => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "x\n", "y.txt": "y\n" }, result: "two files" }, { max_files: 1 });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model", note: "two files" });
    expect(w.head(BRANCH)).toBeNull();
  }, T);

  test("push: the branch moved, so the compare-and-swap loses", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "seen by the lease\n" });
    const moved = w.commit(BRANCH, { "src/a.ts": "someone else pushed\n" });
    w.grant("build", { write: { "x.txt": "x\n" } }, { pr_number: 57, head_at_lease: head });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, pr_number: 57, failed_step: "push" });
    expect(w.head(BRANCH)).toBe(moved);
  }, T);

  test("push: the branch moved back to an ancestor, so the compare-and-swap loses", async () => {
    const w = await world();
    const ancestor = w.commit(BRANCH, { "src/a.ts": "one\n" });
    const head = w.commit(BRANCH, { "src/a.ts": "two\n" });
    git(w.origin, "update-ref", `refs/heads/${BRANCH}`, ancestor);
    w.grant("build", { write: { "x.txt": "x\n" } }, { pr_number: 57, head_at_lease: head });
    await w.run();
    expect(w.result.failed_step).toBe("push");
    expect(w.head(BRANCH)).toBe(ancestor);
  }, T);

  test("push: opening the PR fails", async () => {
    const w = await world();
    w.failPulls = true;
    w.grant("build", { write: { "x.txt": "x\n" } });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, pr_number: null, failed_step: "push" });
  }, T);
});

describe("the sandbox's .git", () => {
  test("a hook and a config planted there are never executed by the host, nor read", async () => {
    const w = await world();
    const marker = join(w.dir, "planted-ran");
    w.grant("build", { write: { "src/b.ts": "new\n" }, plant: marker });
    await w.run();
    expect(existsSync(marker)).toBe(false);
    const sha = w.result.pushed!;
    // The host committed from its own clone: its parent, its author, its tree.
    expect(commitOf(w, sha)).toEqual({ author: FACTORY, committer: FACTORY, parents: [w.main_sha], message: MESSAGE });
    expect(git(w.origin, "ls-tree", "-r", "--name-only", sha).split("\n")).toEqual([
      ".claude/commands/x.md", ".claude/settings.json", ".claude/settings.local.json", ".gitattributes", ".mcp.json",
      "CLAUDE.md", "README.md", "src/a.ts", "src/b.ts", "sub/CLAUDE.md",
    ]);
    expect(show(w, sha, ".gitattributes")).toBe("* filter=planted");
  }, T);
});

describe("a review", () => {
  async function reviewWorld() {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "line 1\nline 2\nNEW 3\nline 4\nline 5\nline 6\n", "src/é.ts": "new\n" });
    return { w, head };
  }

  test("reports the verdict and findings on lines the diff changed", async () => {
    const { w, head } = await reviewWorld();
    const review = { verdict: "changes", findings: [{ path: "src/a.ts", line: 3, text: "why?" }, { path: "src/a.ts", line: 6, text: "and this" }, { path: "src/é.ts", line: 1, text: "named in full" }] };
    w.grant("review", { job: { "review.json": JSON.stringify(review) }, result: "two findings" }, { head_at_lease: head, pr_number: 57 });
    await w.run();
    expect(w.result).toEqual({ sha: head, ...review, failed_step: null, note: "two findings", usage: { input: 10, output: 20, cache_read: 30, cache_write: 40, turns: 3 } });
  }, T);

  test.each([
    ["a line outside the diff", { verdict: "changes", findings: [{ path: "src/a.ts", line: 2, text: "unchanged line" }] }],
    ["a file outside the diff", { verdict: "changes", findings: [{ path: "README.md", line: 1, text: "x" }] }],
    ["changes with no finding", { verdict: "changes", findings: [] }],
    ["an unknown verdict", { verdict: "maybe", findings: [] }],
    ["an extra key", { verdict: "approve", findings: [], score: 3 }],
  ])("with %s is a failed session", async (_, review) => {
    const { w, head } = await reviewWorld();
    w.grant("review", { job: { "review.json": JSON.stringify(review) } }, { head_at_lease: head, pr_number: 57 });
    await w.run();
    expect(w.result).toMatchObject({ sha: head, verdict: null, findings: [], failed_step: "model" });
  }, T);

  test("with no findings file is a failed session", async () => {
    const { w, head } = await reviewWorld();
    w.grant("review", {}, { head_at_lease: head, pr_number: 57 });
    await w.run();
    expect(w.result).toMatchObject({ verdict: null, failed_step: "model" });
  }, T);

  test("whose findings file is a symlink is a failed session: the host never follows it", async () => {
    const { w, head } = await reviewWorld();
    const outside = join(w.dir, "outside.json");
    writeFileSync(outside, "{\"verdict\":\"approve\",\"findings\":[]}");
    w.grant("review", { links: { "../job/review.json": outside } }, { head_at_lease: head, pr_number: 57 });
    await w.run();
    expect(w.result).toMatchObject({ verdict: null, failed_step: "model" });
  }, T);

  test("approves with no findings and pushes nothing", async () => {
    const { w, head } = await reviewWorld();
    w.grant("review", { job: { "review.json": "{\"verdict\":\"approve\",\"findings\":[]}" } }, { head_at_lease: head, pr_number: 57 });
    await w.run();
    expect(w.result).toMatchObject({ sha: head, verdict: "approve", findings: [], failed_step: null });
    expect(w.head(BRANCH)).toBe(head);
  }, T);
  test("can ask for changes on a deletion-only diff with line: null", async () => {
    const w = await world();
    git(w.seed, "checkout", "-q", "-B", BRANCH, w.main_sha);
    git(w.seed, "rm", "-q", "src/a.ts");
    git(w.seed, "commit", "-q", "-m", "delete src/a.ts");
    git(w.seed, "push", "-q", "origin", BRANCH);
    const head = w.head(BRANCH)!;
    const review = { verdict: "changes", findings: [{ path: "src/a.ts", line: null, text: "This file is still needed." }] };
    w.grant("review", { job: { "review.json": JSON.stringify(review) } }, { head_at_lease: head, pr_number: 57 });
    await w.run();
    expect(w.result).toMatchObject({ sha: head, ...review, failed_step: null });
  }, T);

  test("accepts findings on files with spaces or characters git quotes", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "a file.txt": "hello\n", 'q"u\\o.ts': "quoted\n" });
    const review = {
      verdict: "changes",
      findings: [
        { path: "a file.txt", line: 1, text: "space" },
        { path: 'q"u\\o.ts', line: 1, text: "quoted" },
      ],
    };
    w.grant("review", { job: { "review.json": JSON.stringify(review) } }, { head_at_lease: head, pr_number: 57 });
    await w.run();
    expect(w.result).toMatchObject({ sha: head, ...review, failed_step: null });
  }, T);
});

describe("what the agent sees", () => {
  const listing = (w: World) => JSON.parse(w.result.note!) as { tree: string[]; job: string[]; env: string[] };

  test("a build's sandbox has no settings or MCP file, and the agent's environment is exactly six variables", async () => {
    const w = await world();
    w.grant("build", { list: true });
    await w.run();
    const seen = listing(w);
    expect(seen.tree).toEqual([".claude/", ".claude/commands/", ".claude/commands/x.md", "CLAUDE.md", "README.md", "src/", "src/a.ts", "sub/", "sub/CLAUDE.md"]);
    expect(seen.job).toEqual(["context.json", "ticket.md"]);
    expect(seen.env).toEqual(["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_OAUTH_TOKEN", "HOME", "LANG", "PATH", "TERM"]);
  }, T);

  test("a review's sandbox has no CLAUDE.md and no .claude/ directory", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "x\n", "CLAUDE.local.md": "local\n", "deep/.Claude/agents/a.md": "agent\n", "deep/claude.md": "lower\n" });
    w.grant("review", { list: true }, { head_at_lease: head, pr_number: 57 });
    await w.run();
    const seen = listing(w);
    expect(seen.tree).toEqual(["README.md", "deep/", "src/", "src/a.ts", "sub/"]);
    expect(seen.job).toEqual(["diff.patch", "ticket.md"]);
  }, T);

  test("a build that edits a withheld file changes nothing", async () => {
    const w = await world();
    w.grant("build", {
      write: { ".claude/settings.json": "{\"hooks\":{\"x\":1}}", ".claude/settings.local.json": "{}", ".mcp.json": "{\"mcpServers\":{\"x\":{}}}", ".MCP.json": "{}" },
    });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: null });
  }, T);

  test("a build that removes everything else keeps the withheld files", async () => {
    const w = await world();
    w.grant("build", { remove: [".claude", "CLAUDE.md", "README.md", "src", "sub"], write: { "only.txt": "1\n" } });
    await w.run();
    const files = git(w.origin, "ls-tree", "-r", "--name-only", w.result.pushed!).split("\n");
    expect(files).toEqual([".claude/settings.json", ".claude/settings.local.json", ".mcp.json", "only.txt"]);
  }, T);

  test("a ci-failed build receives failing job logs via redirect without forwarding auth, capped, scrubbed, and tolerating errors", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "broken\n" });
    const big = `${"noise\n".repeat(20_000)}FAIL src/a.test.ts\nleaked model-token-for-tests and ghs_first\n`;
    w.jobLogs.set(101, big);
    w.jobLogs.set(102, 502);
    w.jobLogs.set(103, { status: 403, body: "STORAGE_ERROR_PAGE" });
    w.jobLogs.set(104, { redirect: "http://[bad?sig=SAS_SECRET" });
    const dumped = join(w.dir, "seen-ci-logs.txt");
    w.grant(
      "build",
      { dump_job: { name: "ci-logs.txt", to: dumped } },
      { head_at_lease: head, pr_number: 57, context: { cause: "ci-failed", sha: head, runs: [101, 102, 103, 104] } },
    );
    await w.run();
    expect(w.result.failed_step).toBeNull();
    // Redirected storage requests must never receive the GitHub authorization header.
    expect(w.logStorageAuth).toEqual([undefined, undefined]);
    const text = readFileSync(dumped, "utf8");
    expect(text).toContain("=== run 101 ===");
    expect(text).toContain("FAIL src/a.test.ts");
    expect(text).toContain("=== run 102 ===\nCould not fetch CI log (HTTP 502).");
    expect(text).toContain("=== run 103 ===\nCould not fetch CI log (HTTP 403).");
    expect(text).not.toContain("STORAGE_ERROR_PAGE");
    expect(text).toContain("=== run 104 ===\nCould not fetch CI log (unavailable).");
    expect(text).not.toContain("SAS_SECRET");
    expect(text).not.toContain("model-token-for-tests");
    expect(text).not.toContain("ghs_first");
    expect(text).toContain("[REDACTED]");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(64 * 1024);
  }, T);

  test("a ci-failed build with no recorded failing runs still writes a clear ci-logs.txt", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "broken\n" });
    const dumped = join(w.dir, "seen-empty-ci-logs.txt");
    w.grant(
      "build",
      { dump_job: { name: "ci-logs.txt", to: dumped } },
      { head_at_lease: head, pr_number: 57, context: { cause: "ci-failed", sha: head, runs: [] } },
    );
    await w.run();
    expect(w.result.failed_step).toBeNull();
    expect(readFileSync(dumped, "utf8")).toBe("CI logs could not be fetched: no failing runs recorded.\n");
  }, T);
});

describe("the lease", () => {
  test("a lost lease kills the sandbox within one heartbeat, and nothing is pushed or reported", async () => {
    const w = await world();
    const pidfile = join(w.dir, "agent.pid");
    w.heartbeat = () => ({ live: false });
    w.grant("build", { write: { "x.txt": "x\n" }, pidfile, sleep_ms: 60_000 }, { heartbeat_s: 1 });
    let killedAt = 0;
    const until = (async () => {
      if (process.env.RUNNER_SANDBOX === "lima") {
        // The pidfile and the sandboxes directory are observations
        // through a shared filesystem, which the Lima sandbox does
        // not have — nothing is mounted, so the guest agent's pid is
        // a guest pid and its pidfile never reaches the host. The
        // same fact is watched where it exists: the job's instance
        // appears, the lease is lost, the instance is destroyed
        // without the job proceeding. The lease is lost ~0.3s in,
        // while the machine is still booting; the kill lands when
        // the boot completes and the sandbox is destroyed instead of
        // being handed out, so the bound is the boot plus teardown,
        // not the local 300ms.
        // Watched on the instance directories, not `limactl list`:
        // polling limactl ten times a second kept the list empty
        // for a whole run (the runner's own limactl calls and the
        // polling do not mix), while plain directory reads cannot
        // interfere with anything.
        const limaHome = join(userInfo().homedir, ".lima");
        const names = () => { try { return readdirSync(limaHome).filter((s) => s.startsWith("factory-")); } catch { return []; } };
        while (names().length === 0 || w.onLiveFalse === null) await new Promise((r) => setTimeout(r, 100));
        while (names().length > 0) await new Promise((r) => setTimeout(r, 50));
        killedAt = Date.now();
        return;
      }
      while (!existsSync(pidfile) || w.onLiveFalse === null) await new Promise((r) => setTimeout(r, 10));
      const pid = Number(readFileSync(pidfile, "utf8"));
      while (alive(pid)) await new Promise((r) => setTimeout(r, 5));
      killedAt = Date.now();
      while (readdirSync(join(w.work, "sandboxes")).length > 0) await new Promise((r) => setTimeout(r, 5));
    })();
    await w.run({ until });
    expect(killedAt - w.onLiveFalse!).toBeLessThan(process.env.RUNNER_SANDBOX === "lima" ? 45_000 : 300);
    expect(w.reports).toEqual([]);
    expect(w.head(BRANCH)).toBeNull();
    expect(w.heartbeats).toBe(1);
  }, T);

  test("the report is sent again until it is answered, heartbeating meanwhile", async () => {
    const w = await world();
    w.failReports = 2;
    w.grant("build", { write: { "x.txt": "x\n" } }, { heartbeat_s: 1 });
    await w.run();
    expect(w.reportAttempts).toBe(3);
    expect(w.result.failed_step).toBeNull();
    expect(w.heartbeats).toBeGreaterThan(0);
  }, T);
});

describe("start-up", () => {
  async function refused(w: World, opts: Parameters<World["run"]>[0], reason: RegExp) {
    const os = opts?.os ?? new FakeOs();
    expect(await w.run({ ...opts, os, until: Promise.resolve() })).toBe(1);
    expect(w.log.join("\n")).toMatch(reason);
    expect(os.awake).toEqual([]);
  }

  test.each(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"])("refuses with %s in its environment", async (key) => {
    await refused(await world(), { env: { RUNNER_UNSAFE_LOCAL: "1", [key]: "x" } }, new RegExp(`${key} set`));
  });

  test("refuses a command template with an unknown placeholder", async () => {
    const w = await world();
    w.config((c) => c.agent.review.push("{token}"));
    await refused(w, {}, /config\.agent\.review\[\d+\]: \{token\} is not one of/);
  });

  test("refuses while V1's runner is loaded in launchd", async () => {
    await refused(await world(), { os: new FakeOs(true) }, /com\.agentboard\.runner loaded/);
  });

  test("refuses the local sandbox without RUNNER_UNSAFE_LOCAL=1", async () => {
    await refused(await world(), { env: {} }, /RUNNER_UNSAFE_LOCAL=1/);
  });

  test("holds a caffeinate assertion for its own process while it runs, and releases it when it stops", async () => {
    const w = await world();
    const os = new FakeOs();
    let awakeDuringJob: number[] = [];
    let releasedDuringJob = -1;
    w.grant("build", {});
    const until = (async () => {
      while (w.reports.length === 0) await new Promise((r) => setTimeout(r, 10));
      awakeDuringJob = [...os.awake];
      releasedDuringJob = os.released;
    })();
    expect(await w.run({ os, until })).toBe(0);
    expect(awakeDuringJob).toEqual([process.pid]);
    expect(releasedDuringJob).toBe(0);
    expect(os.released).toBe(1);
  }, T);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// copyOut as the Lima sandbox does it, unpacking an archive the guest chose,
// with the session itself run in the local sandbox: runJob end to end.
describe("a copy-out archive from the Lima sandbox", () => {
  async function limaJob(w: World, archive: Buffer) {
    w.config((c) => {
      for (const k of ["build", "review", "probe"] as const) c.agent[k] = [FAKE_AGENT, ...c.agent[k].slice(1)];
    });
    const bounds: (number | undefined)[] = [];
    const run: RunCmd = (argv, opts) => {
      const cmd = argv.at(-1)!;
      if (cmd.startsWith("test -d")) return Promise.resolve({ code: 0, stdout: Buffer.from(cmd.includes("review.json") ? "file\n" : "dir\n") });
      bounds.push(opts?.maxStdout);
      return Promise.resolve({ code: 0, stdout: archive });
    };
    const local = new LocalSandboxes(join(w.dir, "sandboxes"), { RUNNER_UNSAFE_LOCAL: "1" });
    const sandboxes: Sandboxes = {
      async create(): Promise<Sandbox> {
        const s = await local.create();
        const lima = new LimaSandbox("factory-test", {
          limactl: "limactl", run, sshConfig: "", hostHome: w.dir, startupMs: 0, maxArchive: MAX_ARCHIVE, cleanup: () => Promise.resolve(),
        });
        return { work: s.work, job: s.job, path: s.path, home: s.home, copyIn: (f, t, k) => s.copyIn(f, t, k), exec: (a, o) => s.exec(a, o), destroy: () => s.destroy(), copyOut: (f, t, k, m) => lima.copyOut(f, t, k, m) };
      },
    };
    const parsed = parseConfig(JSON.parse(readFileSync(join(w.factory, "factory.config.json"), "utf8")));
    const result = await runJob({
      grant: w.grants.at(-1)!, config: (parsed as { config: Config }).config, sandboxes, modelToken: "t",
      promptRoot: w.factory, workDir: join(w.work, "job"), gitUrl: `file://${join(w.dir, "remote")}/{repo}.git`.replace("{repo}", "owner/name"),
      githubToken: () => w.githubToken, pulls: { findOrOpen: () => Promise.resolve(57) }, signal: new AbortController().signal,
    });
    return { result, bounds };
  }
  // GNU tar's shape: the root, then ./-prefixed entries; src/a.ts is 1,000 bytes cut to 600.
  const whole = packTar([{ path: "./", type: "dir", mode: 0o755 }, { path: "./src/a.ts", type: "file", mode: 0o644, data: Buffer.alloc(1000, 0x61) }]);
  const cut = whole.subarray(0, 1024 + 600);

  test("cut short fails a build as the session's, with its note, and pushes nothing", async () => {
    const w = await world();
    w.grant("build", { write: { "src/a.ts": "a".repeat(1000) }, result: "edited a" });
    const { result } = await limaJob(w, cut);
    expect(result).toMatchObject({ pushed: null, failed_step: "model", note: "edited a" });
    expect(w.head(BRANCH)).toBeNull();
  }, T);

  test("cut short fails a review as the session's", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "changed\n" });
    w.grant("review", { job: { "review.json": "{}" }, result: "reviewed" }, { head_at_lease: head, pr_number: 57 });
    const { result, bounds } = await limaJob(w, cut);
    expect(result).toMatchObject({ verdict: null, failed_step: "model", note: "reviewed" });
    // review.json is fetched under a bound near its own limit, not the whole-archive one.
    expect(bounds).toEqual([fileArchiveBound(REVIEW_MAX)]);
  }, T);
});
