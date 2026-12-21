// The runner end to end: `main` against local git repositories, a fake server
// and the scripted agent. No model and no network.

import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { parseConfig } from "../core/config.ts";
import { isSealedLeak } from "../core/step.ts";
import { holdsToken, LEAK_NOTE, readToken } from "./account.ts";
import { runAgent } from "./agent.ts";
import { AUTHOR } from "./git.ts";
import type { Config, LeaseGrant } from "../core/types.ts";
import { isWorkflowPushRefusal, LeaseLost, MARKERS_NOTE, REVIEW_MAX, runJob, WORKFLOW_NOTE, type JobDeps } from "./job.ts";
import { main, runOnce } from "./main.ts";
import { HttpServer } from "./server.ts";
import { LocalSandboxes, STDOUT_KEEP, type ExecResult, type Keep, type Sandbox, type Sandboxes } from "./sandbox.ts";
import { fileArchiveBound, LimaSandbox, MAX_ARCHIVE, tarOut, type RunCmd } from "./sandbox-lima.ts";
import { packTar, unpackTar, writeTree } from "./tar.ts";
import { FAKE_AGENT, FakeOs, git, LIMA_FAKE_AGENT, PROBE_PASSES, REPO, world, world as makeWorld, type World } from "./test/world.ts";
import { tempDir } from "../core/test/temp.ts";

// A Lima job spends most of its time booting the machine (~24s on
// Leo's Mac, measured by lima-check); the local sandbox starts at
// once. Whole-job time bounds allow for the boot when the suite runs
// against Lima. What the bounds assert is unchanged: the wall clock
// kills the session, a lost lease kills the sandbox within one
// heartbeat of the reply, the report is retried until answered.
const LIMA = process.env.RUNNER_SANDBOX === "lima";
const BOOT = LIMA ? 40_000 : 0;
// A test about the local sandbox's own processes, directories or environment
// runs with it whichever sandbox the suite is given: under Lima those live in
// the guest, and lima.test.ts and scripts/lima-check assert them there. Its
// name ends in LOCAL_MARK, which CI selects to run it with RUNNER_SANDBOX=lima.
const LOCAL_MARK = "[local]";
function forcesLocal(): void {
  const name = expect.getState().currentTestName ?? "";
  if (!name.endsWith(LOCAL_MARK)) throw new Error(`forces the local sandbox, so its name must end in ${LOCAL_MARK}: ${name}`);
}
function runLocal(w: World, opts: Omit<NonNullable<Parameters<World["run"]>[0]>, "env"> = {}): Promise<number> {
  forcesLocal();
  return w.run({ ...opts, env: { RUNNER_UNSAFE_LOCAL: "1" } });
}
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

const basic = (token: string) => `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
// The Authorization header of every request to the git server whose URL names `service`.
const gitAuth = (w: World, service: string) => w.gitHttp.requests.filter((r) => r.url.includes(service)).map((r) => r.auth);

// No process of the job and no file of it is left: only the empty sandboxes directory.
async function nothingLeft(w: World, ...pidfiles: string[]) {
  for (const f of pidfiles) expect(await dies(Number(readFileSync(f, "utf8"))), f).toBe(true);
  expect(readdirSync(w.work)).toEqual(["sandboxes"]);
  expect(readdirSync(join(w.work, "sandboxes"))).toEqual([]);
}

describe("a build", () => {
  test("that changes files pushes one commit and reports its SHA and the PR", async () => {
    const w = await world();
    w.grant("build", { write: { "src/b.ts": "new\n" }, result: "I added b" });
    expect(await w.run()).toBe(0);
    const r = w.result;
    expect(r).toEqual({
      pushed: w.head(BRANCH), pr_number: 57, failed_step: null, note: "I added b",
      usage: { input: 10, output: 20, cache_read: 30, cache_write: 40, turns: 3 }, leak: false,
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

  test("fetches with the lease's GitHub token and pushes with the last one a heartbeat handed over [local]", async () => {
    const w = await world();
    const pidfile = join(w.dir, "agent.pid");
    const go = join(w.dir, "go");
    const handed = ["ghs_second", "ghs_third"];
    let n = 0;
    // Once the agent runs, two heartbeats hand over a token each. The agent
    // waits for the one after, so the runner has taken both before the push.
    w.heartbeat = () => {
      if (!existsSync(pidfile)) return { live: true, github: null };
      if (n === handed.length) writeFileSync(go, "");
      const token = handed[n++];
      return { live: true, github: token === undefined ? null : { token, expires: Date.now() + 3_600_000 } };
    };
    w.grant("build", { write: { "x.txt": "x\n" }, pidfile, wait_for: go }, { heartbeat_s: 1 });
    await runLocal(w);
    expect(w.result.pushed).toBe(w.head(BRANCH));
    expect(new Set(gitAuth(w, "git-upload-pack"))).toEqual(new Set([basic("ghs_first")]));
    expect(new Set(gitAuth(w, "git-receive-pack"))).toEqual(new Set([basic("ghs_third")]));
  }, T);

  test("leaves no process and no file behind [local]", async () => {
    const w = await world();
    const child = join(w.dir, "child.pid");
    w.grant("build", { write: { "x.txt": "x\n" }, child });
    await runLocal(w);
    expect(w.result.pushed).toBe(w.head(BRANCH));
    await nothingLeft(w, child);
  }, T);

  test("pushes a change of exactly the file and byte limits", async () => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "0123456789" } }, { max_files: 1, max_bytes: 10 });
    await w.run();
    expect(w.result).toMatchObject({ pushed: w.head(BRANCH), failed_step: null });
  }, T);

  test("commits a change of the execute bit alone", async () => {
    const w = await world();
    w.grant("build", { chmod: { "src/a.ts": 0o755 } });
    await w.run();
    expect(git(w.origin, "ls-tree", w.result.pushed!, "src/a.ts")).toMatch(/^100755 blob /);
  }, T);

  test("reports no usage when a count is negative, and the build still counts", async () => {
    const w = await world();
    const usage = { input_tokens: -1, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 };
    w.grant("build", { write: { "x.txt": "x\n" }, usage });
    await w.run();
    expect(w.result).toMatchObject({ pushed: w.head(BRANCH), failed_step: null, usage: null });
  }, T);

  test("hands the agent the ticket and its context as files", async () => {
    const w = await world();
    w.grant("build", { show: "job" });
    await w.run();
    expect(JSON.parse(w.result.note!)).toEqual({
      "context.json": JSON.stringify({ cause: "approve" }, null, 2), "ticket.md": "# T12: Add a feature\n\nThe body.\n",
    });
  }, T);

  test("runs the template with the lease's model and turns and the config's effort", async () => {
    const w = await world();
    w.config((c) => {
      c.models.effort = "low";
      c.prices["claude-under-test"] = { input: 1, output: 1, cache_read: 1, cache_write: 1 }; // a lease names only a priced model
    });
    const g = w.grant("build", { show: "argv" });
    g.inputs.model = "claude-under-test";
    g.inputs.limits.max_turns = 7;
    await w.run();
    const template = (JSON.parse(readFileSync(join(w.factory, "factory.config.json"), "utf8")) as Config).agent.build;
    const fill: Record<string, string> = {
      "{model}": "claude-under-test", "{effort}": "low", "{max_turns}": "7", "{prompt}": readFileSync(join(w.factory, "prompts", "build.md"), "utf8"),
    };
    expect(JSON.parse(w.result.note!)).toEqual(template.slice(1).map((a) => fill[a] ?? a));
  }, T);

  test("opens the PR against the configured main", async () => {
    const w = await world();
    w.config((c) => void (c.repo.main = "trunk"));
    w.grant("build", { write: { "x.txt": "x\n" } });
    await w.run();
    expect(w.pulls.map((p) => p.base)).toEqual(["trunk"]);
  }, T);

  test("cuts the title to its first line without its spaces", async () => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "x\n" } }, { title: "Add a feature \r\nmore" });
    await w.run();
    expect(commitOf(w, w.result.pushed!).message).toBe(MESSAGE);
    expect(w.pulls[0]!.title).toBe("T12: Add a feature");
  }, T);

  test("works on a tree whose every file is withheld from the agent", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "README.md": null, "src/a.ts": null, "CLAUDE.md": null, "sub/CLAUDE.md": null, ".claude/commands/x.md": null });
    w.grant("build", { write: { "x.txt": "x\n" } }, { pr_number: 57, head_at_lease: head });
    await w.run();
    expect(w.result).toMatchObject({ failed_step: null, pushed: w.head(BRANCH) });
  }, T);

  test("takes no .git out of the sandbox [local]", async () => {
    const w = await world();
    const grant = w.grant("build", { write: { "x.txt": "x\n" } });
    const hasGit: boolean[] = [];
    const sandboxes = watched(local(w), { copiedOut: (to) => void hasGit.push(existsSync(join(to, ".git"))) });
    const pulls = { findOrOpen: () => Promise.resolve(57) };
    expect(await runJob({ ...jobDeps(w, grant, sandboxes, new AbortController().signal), pulls })).toMatchObject({ failed_step: null });
    expect(hasGit).toEqual([false]);
  }, T);

  test("keeps its own filter on what a sandbox hands back, even one that hands back everything [local]", async () => {
    const w = await world();
    const marker = join(w.dir, "planted-ran");
    const grant = w.grant("build", { write: { "src/b.ts": "new\n", ".mcp.json": "{\"mcpServers\":{\"x\":{}}}" }, plant: marker });
    const pulls = { findOrOpen: () => Promise.resolve(57) };
    const r = await runJob({ ...jobDeps(w, grant, watched(local(w), { ignoreKeep: true }), new AbortController().signal), pulls });
    expect(existsSync(marker)).toBe(false);
    expect(commitOf(w, (r as { pushed: string }).pushed)).toEqual({ author: FACTORY, committer: FACTORY, parents: [w.main_sha], message: MESSAGE });
    expect(show(w, (r as { pushed: string }).pushed, ".mcp.json")).toBe("{\"mcpServers\":{}}");
  }, T);

  test("opens a new PR when the branch's only PR is closed", async () => {
    const w = await world();
    w.pulls.push({ number: 60, head: BRANCH, base: "main", title: "T12: Add a feature", state: "closed" });
    w.grant("build", { write: { "x.txt": "x\n" } });
    await w.run();
    expect(w.result).toMatchObject({ pr_number: 58, failed_step: null });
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
    expect(w.result).toEqual({ pushed: null, pr_number: null, failed_step: "clone", note: null, usage: null, leak: false });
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
    expect(w.result).toEqual({ sha: "", verdict: null, findings: [], failed_step: "clone", note: null, usage: null, leak: false });
  }, T);

  // The session's output is parsed on the host: one form comes out of a machine.
  const sessionFails = async (
    run: (w: World) => Promise<number>,
    script: object,
    reason: RegExp,
    modelNote: string | null,
  ) => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "x\n" }, ...script });
    await run(w);
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model" });
    expect(w.result.note).toMatch(reason);
    expect(w.result.note).toMatch(/duration \d+\.\ds; turns (\d+|unknown)/);
    expect(w.result.note).toContain("last stdout:");
    if (modelNote !== null) expect(w.result.note).toContain(`\n\n${modelNote}`);
    expect(w.log.some((l) => /^runner: J\d+: /.test(l) && reason.test(l.replace(/^runner: J\d+: /, "")))).toBe(true);
    expect(w.head(BRANCH)).toBeNull();
  };
  test.each([
    ["a non-zero exit", { exit: 1, result: "it broke" }, /^session failed: exit code 1 \(after successful result\)/, "it broke"],
  ])("model: %s", (_, script, reason, note) => sessionFails((w) => w.run(), script, reason, note), T);
  test.each([
    ["an error subtype", { subtype: "error_max_turns", result: "out of turns", num_turns: 42 }, /^session failed: result subtype error_max_turns; duration \d+\.\ds; turns 42/, "out of turns"],
    ["no result line", { no_result: true }, /^session failed: no result line; duration \d+\.\ds; turns unknown/, null],
    ["a result line that is not the last line", { after: JSON.stringify({ type: "system", subtype: "status" }) }, /^session failed: no result line \(earlier successful result before trailing output\); duration \d+\.\ds; turns 3/, null],
    ["a last line whose type is not result", { type: "assistant" }, /^session failed: no result line; duration \d+\.\ds; turns unknown/, null],
  ])("model: %s [local]", (_, script, reason, note) => sessionFails((w) => runLocal(w), script, reason, note), T);

  // The session's wall clock is 1 s and its agent would sleep 60 s, past this
  // bound and the test's. The bound allows a boot for each machine the job
  // made: the session's, and the probe's that follows a failed session.
  test("model: the wall clock runs out", async () => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "x\n" }, sleep_ms: 60_000 }, { wall_s: 1 });
    const t0 = Date.now();
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model" });
    expect(w.result.note).toMatch(/^session failed: timed out after 1 s, no result line; duration \d+\.\ds; turns unknown\nlast stdout:/);
    expect(w.result.note).not.toContain("outlived successful result");
    expect(w.log.some((l) => /session failed: timed out after 1 s, no result line/.test(l))).toBe(true);
    const machines = 1 + w.log.filter((l) => /^runner: the probe (passed|failed|could not run)/.test(l)).length;
    expect(Date.now() - t0).toBeLessThan(8_000 + machines * BOOT);
  }, T);

  test("model: a background child holding stdout open after a successful result is logged as outliving it [local]", async () => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "x\n" }, result: "all tests passed", num_turns: 11, hold_stdout_ms: 60_000 }, { wall_s: 1 });
    await runLocal(w);
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model" });
    expect(w.result.note).toMatch(/^session failed: timed out after 1 s \(process outlived successful result\); duration \d+\.\ds; turns 11\n\nall tests passed\n\nlast stdout:/);
    expect(w.log.some((l) => /timed out after 1 s \(process outlived successful result\)/.test(l))).toBe(true);
  }, T);

  test("model: the session says success but is_error is true", async () => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "x\n" }, is_error: true, result: "Failed to authenticate" });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model" });
    expect(w.result.note).toMatch(/^session failed: is_error; duration \d+\.\ds; turns 3\n\nFailed to authenticate\n\nlast stdout:/);
    expect(w.log.some((l) => /session failed: is_error;/.test(l))).toBe(true);
  }, T);

  test("model: failed session stdout tail redacts the model token in both runner log and job note [local]", async () => {
    const w = await world();
    const token = "model-token-for-tests";
    const b64 = Buffer.from(token).toString("base64");
    w.grant("build", { no_result: true, exit: 2, lines: ["harmless line", `leaked=${token}`, `encoded=${b64}`] });
    await runLocal(w);
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model", leak: false });
    expect(w.result.note).toMatch(/^session failed: exit code 2, no result line; duration \d+\.\ds; turns unknown\nlast stdout:\n\[redacted\]$/);
    expect(w.result.note).not.toContain(token);
    expect(w.result.note).not.toContain(b64);
    for (const line of w.log) {
      expect(line).not.toContain(token);
      expect(line).not.toContain(b64);
    }
    expect(w.log.some((l) => l.includes("[redacted]") && l.includes("exit code 2"))).toBe(true);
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

  test("model: a link's target counts toward the byte limit", async () => {
    const w = await world();
    w.grant("build", { links: { "l": "x".repeat(20) } }, { max_bytes: 10 });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model" });
  }, T);

  test("model: the change is over the diff limit", async () => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "x\n", "y.txt": "y\n" }, result: "two files" }, { max_files: 1 });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model", note: "model: the change is 2 files and 4 bytes\n\ntwo files" });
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

  test("model: the wall clock kills everything the agent started [local]", async () => {
    const w = await world();
    const child = join(w.dir, "child.pid");
    w.grant("build", { write: { "x.txt": "x\n" }, child, sleep_ms: 60_000 }, { wall_s: 1 });
    await runLocal(w);
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model" });
    await nothingLeft(w, child);
  }, T);

  test("clone: a prompt path that climbs out of the factory through a subdirectory", async () => {
    const w = await world();
    const g = w.grant("build", { write: { "x.txt": "x\n" } });
    writeFileSync(join(w.dir, "outside.md"), readFileSync(join(w.factory, "prompts", "build.md")));
    g.inputs.prompt.file = "prompts/../../outside.md";
    await w.run();
    expect(w.result.failed_step).toBe("clone");
  }, T);

  test("clone: main cannot be merged into the branch", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "ours\n" });
    git(w.seed, "checkout", "-q", "--orphan", "unrelated");
    const main = w.commit("unrelated", { "src/a.ts": "no common history\n" });
    w.grant("build", { write: { "x.txt": "x\n" } }, { pr_number: 57, head_at_lease: head, context: { cause: "conflict", main_sha: main } });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: "clone" });
    expect(w.head(BRANCH)).toBe(head);
  }, T);

  test("push: the lookup of open PRs fails, so no second PR is opened", async () => {
    const w = await world();
    w.pulls.push({ number: 60, head: BRANCH, base: "main", title: "T12: Add a feature" });
    w.failPulls = "GET";
    w.grant("build", { write: { "x.txt": "x\n" } });
    await w.run();
    expect(w.result).toMatchObject({ pr_number: null, failed_step: "push" });
    expect(w.pulls).toHaveLength(1);
  }, T);

  test("push: opening the PR fails", async () => {
    const w = await world();
    w.failPulls = true;
    w.grant("build", { write: { "x.txt": "x\n" } });
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, pr_number: null, failed_step: "push" });
  }, T);
});

// A conflict build: the PR branch and main each change the same files from
// `base`, and the scripted agent then works on the merged tree.
// The refusal is host git on the copied-out tree: two tests run the session in
// a machine, the rest on the host.
async function conflictBuild(
  run: (w: World) => Promise<number>, ours: Record<string, string>, theirs: Record<string, string>, script: object | ((main: string) => object), base: Record<string, string> = {},
) {
  const w = await world();
  w.main_sha = w.commit("main", { "base.txt": "base\n", ...base });
  const head = w.commit(BRANCH, ours);
  git(w.seed, "checkout", "-q", "-B", "main", w.main_sha);
  const main = w.commit("main", theirs);
  w.main_sha = main;
  w.grant("build", typeof script === "function" ? script(main) : script, { pr_number: 57, head_at_lease: head, context: { cause: "conflict", main_sha: main } });
  await run(w);
  return { w, head, main };
}

const refused = (c: { w: World; head: string }) => {
  expect(c.w.result).toMatchObject({ pushed: null, failed_step: "model" });
  expect(c.w.head(BRANCH)).toBe(c.head);
};
const pushed = (c: { w: World; head: string; main: string }) => {
  expect(c.w.result.failed_step).toBeNull();
  expect(commitOf(c.w, c.w.result.pushed!).parents).toEqual([c.head, c.main]);
};

describe("a conflict build refuses a tree that still holds conflict markers", () => {
  const OURS = { "base.txt": "ours\n" };
  const THEIRS = { "base.txt": "theirs\n" };

  test("a file left unresolved, while the session changed another, reported with the runner's note and not the session's", async () => {
    const c = await conflictBuild((w) => w.run(), OURS, THEIRS, { write: { "x.txt": "x\n" }, result: "I resolved every conflict" });
    refused(c);
    expect(c.w.result.note).toBe(MARKERS_NOTE);
    expect(c.w.result.leak).toBe(false); // a refusal, not the token
  }, T);

  test("a file left unresolved, and nothing else changed [local]", async () => {
    refused(await conflictBuild((w) => runLocal(w), OURS, THEIRS, {}));
  }, T);

  test("a file resolved", async () => {
    const c = await conflictBuild((w) => w.run(), OURS, THEIRS, { write: { "base.txt": "ours and theirs\n" } });
    pushed(c);
    expect(show(c.w, c.w.result.pushed!, "base.txt")).toBe("ours and theirs");
  }, T);

  test("a file resolved by deleting it [local]", async () => {
    const c = await conflictBuild((w) => runLocal(w), OURS, THEIRS, { remove: ["base.txt"] });
    pushed(c);
    expect(git(c.w.origin, "ls-tree", c.w.result.pushed!, "base.txt")).toBe("");
  }, T);

  test("a file that holds marker-like text and was not conflicted, untouched or written by the session [local]", async () => {
    const doc = "How a conflict looks:\n<<<<<<< HEAD\nmine\n=======\nyours\n>>>>>>> topic\n";
    const quote = (main: string) => `${doc}Not at a line's start: >>>>>>> ${main}\n`;
    const c = await conflictBuild((w) => runLocal(w), OURS, THEIRS, (main) => ({ write: { "base.txt": "resolved\n", "new.md": quote(main) } }), { "docs/git.md": doc });
    pushed(c);
    expect(show(c.w, c.w.result.pushed!, "new.md")).toBe(quote(c.main).trimEnd());
  }, T);

  test("a resolved file that keeps `=======` as a heading's underline [local]", async () => {
    const c = await conflictBuild((w) => runLocal(w), { "base.txt": "Ours\n" }, { "base.txt": "Theirs\n" }, { write: { "base.txt": "Title\n=======\n\nours and theirs, not <<<<<<< at a line's start\n<<<<<<<< eight, not seven\n" } });
    pushed(c);
  }, T);

  test("a file whose closing marker the session removed and whose opening marker it kept, bare [local]", async () => {
    refused(await conflictBuild((w) => runLocal(w), OURS, THEIRS, { write: { "base.txt": "<<<<<<<\nours\n=======\ntheirs\n" } }));
  }, T);

  test("a file whose opening marker the session removed and whose closing marker it kept, bare and in CRLF [local]", async () => {
    refused(await conflictBuild((w) => runLocal(w), OURS, THEIRS, { write: { "base.txt": "ours\r\n=======\r\ntheirs\r\n>>>>>>>\r\n" } }));
  }, T);

  test("a file whose closing marker the session shortened, keeping main's label [local]", async () => {
    refused(await conflictBuild((w) => runLocal(w), OURS, THEIRS, (main) => ({ write: { "base.txt": `ours\n>>> ${main}\n` } })));
  }, T);

  test("a file left with a bare marker as its last line, with no newline after it [local]", async () => {
    refused(await conflictBuild((w) => runLocal(w), OURS, THEIRS, { write: { "base.txt": "ours\ntheirs\n>>>>>>>" } }));
  }, T);

  test("a file over 64 KiB left unresolved, its conflict after the prefix [local]", async () => {
    const prefix = "a line of the file before the conflict\n".repeat(4096); // 160 KiB
    refused(await conflictBuild((w) => runLocal(w), { "big.txt": `${prefix}ours\n` }, { "big.txt": `${prefix}theirs\n` }, { write: { "x.txt": "x\n" } }, { "big.txt": `${prefix}base\n` }));
  }, T);

  test("a file with CRLF line endings left unresolved [local]", async () => {
    const c = await conflictBuild((w) => runLocal(w), { "base.txt": "ours\r\n" }, { "base.txt": "theirs\r\n" }, { write: { "x.txt": "x\n" } }, { "base.txt": "base\r\n" });
    refused(c);
  }, T);

  test("a conflict the session moved to another file [local]", async () => {
    const block = (main: string) => `<<<<<<< HEAD:base.txt\nours\n=======\ntheirs\n>>>>>>> ${main}:moved.txt\n`;
    refused(await conflictBuild((w) => runLocal(w), OURS, THEIRS, (main) => ({ write: { "moved.txt": block(main) }, remove: ["base.txt"] })));
  }, T);

  test("a size-32 file resolved to text with seven-character markers, and one left with its own markers [local]", async () => {
    const attrs = { ".gitattributes": "*.adoc conflict-marker-size=32\n", "a.adoc": "base\n" };
    const doc = "<<<<<<< HEAD\nan example\n>>>>>>> topic\n";
    pushed(await conflictBuild((w) => runLocal(w), { "a.adoc": "ours\n" }, { "a.adoc": "theirs\n" }, { write: { "a.adoc": doc } }, attrs));
    const left = `${"<".repeat(32)} HEAD\nours\n${"=".repeat(32)}\ntheirs\n`;
    refused(await conflictBuild((w) => runLocal(w), { "a.adoc": "ours\n" }, { "a.adoc": "theirs\n" }, { write: { "a.adoc": left } }, attrs));
  }, T);

  test("a binary file git did not mark, though it holds marker-like bytes [local]", async () => {
    const bin = (side: string) => `\0<<<<<<< HEAD\n${side}\n>>>>>>> x\n`;
    const c = await conflictBuild((w) => runLocal(w), { "b.bin": bin("ours") }, { "b.bin": bin("theirs") }, { write: { "x.txt": "x\n" } }, { "b.bin": bin("base") });
    pushed(c);
  }, T);

  test("a conflicted file the session replaced by a link, which is not followed to the text it names [local]", async () => {
    const doc = "<<<<<<< HEAD\nan example\n>>>>>>> topic\n";
    const c = await conflictBuild((w) => runLocal(w), OURS, THEIRS, { remove: ["base.txt"], links: { "base.txt": "docs/git.md" } }, { "docs/git.md": doc });
    pushed(c);
    expect(git(c.w.origin, "ls-tree", c.w.result.pushed!, "base.txt")).toMatch(/^120000 blob /);
  }, T);

  test("a conflicted file whose directory the session replaced by a link out of the tree, which is not followed [local]", async () => {
    const outside = tempDir("runner-outside-");
    const ours = { "dir/c.txt": "ours\n" };
    const theirs = { "dir/c.txt": "theirs\n" };
    // The agent writes the host file itself, once main's SHA is known: under Lima it lands in the guest and the link dangles.
    const script = (main: string) => ({ write: { [join(outside, "c.txt")]: `<<<<<<< HEAD\n>>>>>>> ${main}\n` }, remove: ["dir"], links: { dir: outside } });
    const c = await conflictBuild((w) => runLocal(w), ours, theirs, script, { "dir/c.txt": "base\n" });
    pushed(c);
    expect(git(c.w.origin, "ls-tree", c.w.result.pushed!, "dir")).toMatch(/^120000 blob /);
  }, T);

  test("a withheld file, which the session cannot see, left unresolved [local]", async () => {
    refused(await conflictBuild((w) => runLocal(w), { ".mcp.json": "{\"ours\":1}\n" }, { ".mcp.json": "{\"theirs\":1}\n" }, { write: { "x.txt": "x\n" } }));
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
    expect(w.result).toEqual({ sha: head, ...review, failed_step: null, note: "two findings", usage: { input: 10, output: 20, cache_read: 30, cache_write: 40, turns: 3 }, leak: false });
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
    w.grant("review", { links: { "../job/review.json": outside }, result: "my note" }, { head_at_lease: head, pr_number: 57 });
    await w.run();
    expect(w.result).toMatchObject({ verdict: null, failed_step: "model", note: "model: review.json is invalid\n\nmy note", usage: { input: 10, output: 20, cache_read: 30, cache_write: 40, turns: 3 } });
  }, T);

  test("judges the diff from where the branch left main, however far main has moved", async () => {
    const { w, head } = await reviewWorld();
    git(w.seed, "checkout", "-q", "-B", "main", w.main_sha);
    w.main_sha = w.commit("main", { "README.md": "hello again\n" });
    const review = { verdict: "changes", findings: [{ path: "README.md", line: 1, text: "a line only main changed" }] };
    w.grant("review", { job: { "review.json": JSON.stringify(review) } }, { head_at_lease: head, pr_number: 57 });
    await w.run();
    expect(w.result).toMatchObject({ sha: head, verdict: null, failed_step: "model" });
  }, T);

  test("hands the agent the ticket and the diff from the merge base", async () => {
    const { w, head } = await reviewWorld();
    w.grant("review", { show: "job" }, { head_at_lease: head, pr_number: 57 });
    await w.run();
    const files = JSON.parse(w.result.note!.replace(/^model: review\.json is invalid\n\n/, "")) as Record<string, string>;
    expect(Object.keys(files)).toEqual(["diff.patch", "ticket.md"]);
    expect(files["diff.patch"]!.trimEnd()).toBe(git(w.origin, "-c", "core.quotePath=false", "diff", w.main_sha, head));
    expect(files["ticket.md"]).toBe("# T12: Add a feature\n\nThe body.\n");
  }, T);

  test("whose findings file is over 1 MiB is a failed session", async () => {
    const { w, head } = await reviewWorld();
    const review = JSON.stringify({ verdict: "approve", findings: [] });
    w.grant("review", { job: { "review.json": review }, job_pad: (1 << 20) + 1 - review.length, result: "my note" }, { head_at_lease: head, pr_number: 57 });
    await w.run();
    expect(w.result).toMatchObject({ verdict: null, failed_step: "model", note: "model: review.json is invalid\n\nmy note", usage: { input: 10, output: 20, cache_read: 30, cache_write: 40, turns: 3 } });
  }, T);

  test("whose findings file is a directory is a failed session, and the directory is not copied [local]", async () => {
    const { w, head } = await reviewWorld();
    const copied: string[][] = [];
    const grant = w.grant("review", { write: { "../job/review.json/inside": "x" }, result: "my note" }, { head_at_lease: head, pr_number: 57 });
    const sandboxes = watched(local(w), { copiedOut: (to) => void copied.push(readdirSync(to)) });
    expect(await runJob(jobDeps(w, grant, sandboxes, new AbortController().signal)))
      .toMatchObject({ verdict: null, failed_step: "model", note: "model: review.json is invalid\n\nmy note", usage: { input: 10, output: 20, cache_read: 30, cache_write: 40, turns: 3 } });
    expect(copied).toEqual([[]]);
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

// macOS's CoreFoundation adds this to every process's own environment at start-up; the runner does not pass it.
const DARWIN_ADDS = "__CF_USER_TEXT_ENCODING";
function asPassed<E extends Record<string, string> | string[]>(env: E, platform: string = process.platform): E {
  if (platform !== "darwin") return env;
  if (Array.isArray(env)) return env.filter((k) => k !== DARWIN_ADDS) as E;
  return Object.fromEntries(Object.entries(env).filter(([k]) => k !== DARWIN_ADDS)) as E;
}

describe("what the agent sees", () => {
  const listing = (w: World) => JSON.parse(w.result.note!.replace(/^model: review\.json is invalid\n\n/, "")) as { tree: string[]; job: string[]; env: string[] };

  test("only on macOS, and only the one variable macOS adds itself, is left out of the environment compared", () => {
    const seen = { HOME: "/h", [DARWIN_ADDS]: "0x1F7:0x0:0x52" };
    expect(asPassed(seen, "darwin")).toEqual({ HOME: "/h" });
    expect(asPassed(["HOME", DARWIN_ADDS], "darwin")).toEqual(["HOME"]);
    expect(asPassed({ HOME: "/h", OTHER: "x" }, "darwin")).toEqual({ HOME: "/h", OTHER: "x" });
    expect(asPassed(seen, "linux")).toEqual(seen);
    expect(() => expect(asPassed(seen, "linux")).toEqual({ HOME: "/h" })).toThrow();
    expect(() => expect(asPassed(["HOME", DARWIN_ADDS], "linux")).toEqual(["HOME"])).toThrow();
  });

  // The note that shows the agent its environment holds the token, so the
  // runner never sends it: the agent's own view is read from the session.
  test("the agent's token is the token file's, without its newline [local]", async () => {
    const w = await world();
    w.grant("build", { show: "env" });
    await runLocal(w);
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model", note: LEAK_NOTE, leak: true });
    const { sandboxes, config } = local(w);
    const sandbox = await sandboxes.create();
    onTestFinished(() => sandbox.destroy());
    const fill = { "{prompt}": JSON.stringify({ show: "env" }), "{model}": "m", "{effort}": "high", "{max_turns}": "1" };
    const outcome = await runAgent(sandbox, config.agent.build, fill, await readToken(join(w.dir, "model-token")), 30_000);
    const seen = JSON.parse(outcome.note!) as { env: Record<string, string>; cwd: string; home: string[] | null; stdin_null: boolean };
    expect(asPassed(seen.env)).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "model-token-for-tests", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", TERM: "dumb", LANG: "C.UTF-8",
      PATH: [dirname(process.execPath), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"].join(":"), HOME: seen.env["HOME"],
    });
    // HOME is an empty directory of its own, outside the tree that is copied back.
    expect(seen.home).toEqual([]);
    expect(relative(seen.cwd, seen.env["HOME"]!).startsWith("..")).toBe(true);
    expect(seen.stdin_null).toBe(true);
  }, T);

  test("a build's sandbox has no settings or MCP file, and the agent's environment is exactly six variables", async () => {
    const w = await world();
    w.grant("build", { list: true });
    await w.run();
    const seen = listing(w);
    expect(seen.tree).toEqual([".claude/", ".claude/commands/", ".claude/commands/x.md", "CLAUDE.md", "README.md", "src/", "src/a.ts", "sub/", "sub/CLAUDE.md"]);
    expect(seen.job).toEqual(["context.json", "ticket.md"]);
    expect(asPassed(seen.env)).toEqual(["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_OAUTH_TOKEN", "HOME", "LANG", "PATH", "TERM"]);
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
    w.grant(
      "build",
      { dump_job: { name: "ci-logs.txt", to: "seen-ci-logs.txt" } },
      { head_at_lease: head, pr_number: 57, context: { cause: "ci-failed", sha: head, runs: [101, 102, 103, 104] } },
    );
    await w.run();
    expect(w.result.failed_step).toBeNull();
    expect(w.result.pushed).not.toBeNull();
    // Redirected storage requests must never receive the GitHub authorization header.
    expect(w.logStorageAuth).toEqual([undefined, undefined]);
    const text = execFileSync("git", ["show", `${w.result.pushed!}:seen-ci-logs.txt`], { cwd: w.origin, encoding: "utf8" });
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
    w.grant(
      "build",
      { dump_job: { name: "ci-logs.txt", to: "seen-empty-ci-logs.txt" } },
      { head_at_lease: head, pr_number: 57, context: { cause: "ci-failed", sha: head, runs: [] } },
    );
    await w.run();
    expect(w.result.failed_step).toBeNull();
    expect(w.result.pushed).not.toBeNull();
    const text = execFileSync("git", ["show", `${w.result.pushed!}:seen-empty-ci-logs.txt`], { cwd: w.origin, encoding: "utf8" });
    expect(text).toBe("CI logs could not be fetched: no failing runs recorded.\n");
  }, T);
});

describe("the lease", () => {
  // The agent would sleep past the test's own timeout: only the lease's loss can end it.
  test("one heartbeat answered with a lost lease kills everything the agent started and removes the job; nothing is pushed or reported", async () => {
    const w = await world();
    const pidfile = join(w.dir, "agent.pid");
    const child = join(w.dir, "child.pid");
    // Under Lima nothing is mounted: the agent's files stay in the guest, so
    // the job's machine is watched instead, by its instance directory.
    const limaHome = join(userInfo().homedir, ".lima");
    const machines = () => { try { return readdirSync(limaHome).filter((s) => s.startsWith("factory-")); } catch { return []; } };
    const started = LIMA ? () => machines().length > 0 : () => existsSync(child);
    let beatsAtLoss = 0;
    w.heartbeat = () => {
      if (beatsAtLoss > 0 || !started()) return { live: true, github: null };
      beatsAtLoss = w.heartbeats;
      return { live: false };
    };
    w.grant("build", { write: { "x.txt": "x\n" }, pidfile, child, sleep_ms: 60_000 }, { heartbeat_s: 1 });
    await w.run({ until: waitFor(() => w.leases > 1) }); // the runner is back for its next lease
    expect(beatsAtLoss).toBeGreaterThan(0);
    expect(w.heartbeats).toBe(beatsAtLoss); // a lost lease is not beaten again
    if (LIMA) expect(machines()).toEqual([]);
    else await nothingLeft(w, pidfile, child);
    expect(w.reports).toEqual([]);
    expect(w.head(BRANCH)).toBeNull();
  }, T);

  // The local job unwinds well inside a heartbeat; this sandbox's destroy
  // takes longer than two, as a machine's teardown can.
  test("no heartbeat follows the lost lease, however long the job takes to unwind [local]", async () => {
    const w = await world();
    const child = join(w.dir, "child.pid");
    let beatsAtLoss = 0;
    w.heartbeat = () => {
      if (beatsAtLoss > 0 || !existsSync(child)) return { live: true, github: null };
      beatsAtLoss = w.heartbeats;
      return { live: false };
    };
    w.grant("build", { write: { "x.txt": "x\n" }, child, sleep_ms: 60_000 }, { heartbeat_s: 1 });
    const { sandboxes: inner, config } = local(w);
    const runner = JSON.parse(readFileSync(w.runnerConfig(), "utf8")) as Parameters<typeof runOnce>[0]["runner"];
    const sandboxes: Sandboxes = {
      async create() {
        const s = await inner.create();
        const slow: Sandbox = Object.create(s);
        slow.destroy = () => new Promise((r) => setTimeout(r, 2_500)).then(() => s.destroy());
        return slow;
      },
    };
    await runOnce({
      server: new HttpServer(runner.server, "runner-credential", config), config, configHash: "c".repeat(64), runner, sandboxes,
      modelToken: "model-token-for-tests", log: (l) => void w.log.push(l),
    }, new AbortController().signal);
    expect(beatsAtLoss).toBeGreaterThan(0);
    expect(w.heartbeats).toBe(beatsAtLoss);
    expect(w.reports).toEqual([]);
    await nothingLeft(w, child);
  }, T);

  test("a lease lost while the report is retried ends the retries", async () => {
    const w = await world();
    // Every report is refused until the lease is lost; one sent after it would be accepted.
    w.failReports = Number.POSITIVE_INFINITY;
    w.heartbeat = () => {
      if (w.reportAttempts === 0) return { live: true, github: null };
      w.failReports = 0;
      return { live: false };
    };
    w.grant("build", { write: { "x.txt": "x\n" } }, { heartbeat_s: 1 });
    await w.run({ until: waitFor(() => w.leases > 1 || w.reports.length > 0) });
    expect(w.failReports).toBe(0);
    expect(w.reports).toEqual([]);
  }, T);

  // The pause is 5 s: the test looks well inside it.
  test("a lease request that fails is not repeated at once", async () => {
    const w = await world();
    w.failLeases = 1;
    await w.run({ until: waitFor(() => w.log.some((l) => l.startsWith("runner: lease:"))).then(() => new Promise((r) => setTimeout(r, 300))) });
    expect(w.leases).toBe(1);
  }, T);

  test.each(["build", "review"] as const)("a %s whose lease is lost ends in LeaseLost, never in a result [local]", async (kind) => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "x\n" });
    const pidfile = join(w.dir, "agent.pid");
    const grant = w.grant(kind, { pidfile, sleep_ms: 60_000 }, { pr_number: 57, head_at_lease: head });
    const lost = new AbortController();
    void waitFor(() => existsSync(pidfile)).then(() => lost.abort());
    await expect(runJob(jobDeps(w, grant, local(w), lost.signal))).rejects.toBeInstanceOf(LeaseLost);
    await nothingLeft(w, pidfile);
  }, T);

  test("a job leaves no listener on its signal, which lives on with the runner's stop [local]", async () => {
    const w = await world();
    const grant = w.grant("build", {});
    const signal = AbortSignal.any([new AbortController().signal, new AbortController().signal]);
    expect(await runJob(jobDeps(w, grant, local(w), signal))).toMatchObject({ failed_step: null });
    expect(getEventListeners(signal, "abort")).toEqual([]);
  }, T);

  // The lookup is answered only once the runner is back for its next lease:
  // a runner still waiting on it after the loss never comes back.
  test("a lease lost while GitHub is asked for the branch's PR opens no PR and reports nothing", async () => {
    const w = await world();
    let release = () => {};
    w.pullsGate = new Promise((r) => (release = r));
    w.heartbeat = () => (w.githubAuth.length === 0 ? { live: true, github: null } : { live: false });
    w.grant("build", { write: { "x.txt": "x\n" } }, { heartbeat_s: 1 });
    await w.run({ until: waitFor(() => w.leases > 1).then(release) });
    expect(w.githubAuth).toHaveLength(1); // the lookup, and no POST after it
    expect(w.pulls).toEqual([]);
    expect(w.reports).toEqual([]);
  }, T);

  test("a lease lost while the PR is being opened ends in LeaseLost [local]", async () => {
    const w = await world();
    const grant = w.grant("build", { write: { "x.txt": "x\n" } });
    const lost = new AbortController();
    const pulls = { findOrOpen: () => (lost.abort(), Promise.resolve(99)) };
    await expect(runJob({ ...jobDeps(w, grant, local(w), lost.signal), pulls })).rejects.toBeInstanceOf(LeaseLost);
  }, T);

  test("a lease lost as the agent's work is copied out ends in LeaseLost, even when nothing changed [local]", async () => {
    const w = await world();
    const grant = w.grant("build", {});
    const lost = new AbortController();
    await expect(runJob(jobDeps(w, grant, watched(local(w), { copiedOut: () => lost.abort() }), lost.signal))).rejects.toBeInstanceOf(LeaseLost);
  }, T);

  test("heartbeats that fail leave the job running, and nothing goes unhandled", async () => {
    const w = await world();
    const unhandled: unknown[] = [];
    const record = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", record);
    onTestFinished(() => void process.off("unhandledRejection", record));
    w.failHeartbeats = true;
    w.grant("build", { write: { "x.txt": "x\n" }, sleep_ms: 2500 }, { heartbeat_s: 1 });
    await w.run();
    expect(w.result.failed_step).toBeNull();
    expect(w.heartbeats).toBeGreaterThan(0);
    expect(unhandled).toEqual([]);
  }, T);

  test("stopping the runner stops the job in flight: nothing is pushed or reported [local]", async () => {
    const w = await world();
    const pidfile = join(w.dir, "agent.pid");
    const child = join(w.dir, "child.pid");
    w.grant("build", { write: { "x.txt": "x\n" }, pidfile, child, sleep_ms: 60_000 }, { heartbeat_s: 1 });
    expect(await runLocal(w, { until: waitFor(() => existsSync(child)) })).toBe(0);
    await nothingLeft(w, pidfile, child);
    expect(w.reports).toEqual([]);
    expect(w.head(BRANCH)).toBeNull();
  }, T);

  test("a sandbox made after the lease is lost runs nothing [local]", async () => {
    const w = await world();
    const grant = w.grant("build", { write: { "x.txt": "x\n" } });
    const lost = new AbortController();
    const ran: string[][] = [];
    const sandboxes = watched(local(w), { created: () => lost.abort(), ran });
    await expect(runJob(jobDeps(w, grant, sandboxes, lost.signal))).rejects.toBeInstanceOf(LeaseLost);
    expect(ran).toEqual([]);
  }, T);

  test("a sandbox that cannot yet be destroyed when the lease is lost is destroyed after, and the runner lives on [local]", async () => {
    const w = await world();
    const grant = w.grant("build", { write: { "x.txt": "x\n" } });
    const lost = new AbortController();
    const unhandled: unknown[] = [];
    const record = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", record);
    onTestFinished(() => void process.off("unhandledRejection", record));
    let destroys = 0;
    const { sandboxes: inner, config } = local(w);
    const sandboxes: Sandboxes = {
      async create() {
        const s = await inner.create();
        const busy: Sandbox = Object.create(s);
        busy.destroy = () => (++destroys === 1 ? Promise.reject(new Error("busy")) : s.destroy());
        lost.abort();
        return busy;
      },
    };
    await expect(runJob(jobDeps(w, grant, { sandboxes, config }, lost.signal))).rejects.toBeInstanceOf(LeaseLost);
    await new Promise((r) => setImmediate(r));
    expect(unhandled).toEqual([]);
    expect(destroys).toBe(2);
    await nothingLeft(w);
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

describe("failed_step, from the job alone", () => {
  test("clone: the sandbox's own git cannot be set up [local]", async () => {
    const w = await world();
    const grant = w.grant("build", { write: { "x.txt": "x\n" } });
    const sandboxes = watched(local(w), { exec: (argv) => (argv[0] === "sh" ? { code: 1, timedOut: false, stdout: "" } : undefined) });
    expect(await runJob(jobDeps(w, grant, sandboxes, new AbortController().signal))).toMatchObject({ pushed: null, failed_step: "clone" });
  }, T);
});

describe("host git, when a commit the lease names is on no branch any more", () => {
  test("a review of a head that was force-pushed away", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "x\n" });
    w.grant("review", { job: { "review.json": "{\"verdict\":\"approve\",\"findings\":[]}" } }, { head_at_lease: head, pr_number: 57 });
    git(w.origin, "update-ref", `refs/heads/${BRANCH}`, w.main_sha);
    await w.run();
    expect(w.result).toMatchObject({ sha: head, verdict: "approve", failed_step: null });
  }, T);

  test("a review whose main was force-pushed back", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "x\n" });
    git(w.seed, "checkout", "-q", "-B", "main", w.main_sha);
    const old = w.main_sha;
    w.main_sha = w.commit("main", { "README.md": "moved\n" });
    w.grant("review", { job: { "review.json": "{\"verdict\":\"approve\",\"findings\":[]}" } }, { head_at_lease: head, pr_number: 57 });
    git(w.origin, "update-ref", "refs/heads/main", old);
    await w.run();
    expect(w.result).toMatchObject({ sha: head, verdict: "approve", failed_step: null });
  }, T);

  test("a conflict build whose main was force-pushed back, and merges cleanly, commits on both parents", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "ours\n" });
    git(w.seed, "checkout", "-q", "-B", "main", w.main_sha);
    const old = w.main_sha;
    const main = w.commit("main", { "README.md": "theirs\n" });
    w.grant("build", { write: { "x.txt": "x\n" } }, { pr_number: 57, head_at_lease: head, context: { cause: "conflict", main_sha: main } });
    git(w.origin, "update-ref", "refs/heads/main", old);
    await w.run();
    expect(w.result.failed_step).toBeNull();
    expect(commitOf(w, w.result.pushed!).parents).toEqual([head, main]);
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

  test.each([
    ["an unknown key", { extra: "x" }, /runner config: extra: unknown key$/m],
    ["a missing key", { github_api: undefined }, /runner config: github_api: must be a non-empty string$/m],
    ["an empty value", { git_url: "" }, /runner config: git_url: must be a non-empty string$/m],
  ])("refuses a runner.json with %s", async (_, runner, reason) => {
    await refused(await world(), { runner }, reason);
  });

  test.each([["a leading blank line", "\nrunner-credential\n"], ["a leading space", " runner-credential\n"], ["a byte-order mark", "\uFEFFrunner-credential\n"]])(
    "reads a credential file with %%s", async (_, text) => {
      const w = await world();
      const file = join(w.dir, "credential-file");
      writeFileSync(file, text);
      w.grant("build", {});
      await w.run({ runner: { credential_file: file } });
      expect(w.result.failed_step).toBeNull();
    }, T);

  test.each([["empty", ""], ["only a newline", "\n"]])("refuses a credential file that is %s", async (_, text) => {
    const w = await world();
    const file = join(w.dir, "credential-file");
    writeFileSync(file, text);
    await refused(w, { runner: { credential_file: file } }, /credential_file: must hold printable ASCII with no spaces/);
  });

  test("refuses a credential with a space inside, and writes it nowhere", async () => {
    const w = await world();
    const file = join(w.dir, "credential-file");
    writeFileSync(file, "runner credential\n");
    await refused(w, { runner: { credential_file: file } }, /credential_file: must hold printable ASCII with no spaces/);
    expect(w.log.join("\n")).not.toContain("runner credential");
  });

  test("refuses more than one argument", async () => {
    const w = await world();
    const log: string[] = [];
    expect(await main([w.runnerConfig(), "extra"], { RUNNER_UNSAFE_LOCAL: "1" }, new FakeOs(), AbortSignal.abort(), (l) => void log.push(l))).toBe(1);
    expect(log.join("\n")).toMatch(/usage: main\.ts <runner\.json>/);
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

describe("the model account", () => {
  // Obviously fake. FAKE has characters each encoding changes, and `?` and
  // `~` at every alignment, so its base64 has `/` and `+` and differs from
  // base64url. REAL is shaped like a real token: 108 of [A-Za-z0-9_-], whose
  // percent- and JSON-encodings are the token itself unless every byte is escaped.
  const FAKE = "fake-model-token/for+tests=\"x\"\\???~~~&";
  const REAL = `fake-oat01-${"aB3-zY9_qW7xKm2-Lp0".repeat(6)}`.slice(0, 108);
  const TOKENS = ["model-token-for-tests", "new-model-token", FAKE, REAL];
  const leaky = (w: World, token = FAKE) => {
    const file = join(w.dir, "leaky-token");
    writeFileSync(file, `${token}\n`, { mode: 0o600 });
    return { token_file: file };
  };
  // Every test here also checks that no log line holds any token, in any form.
  const world = async () => {
    const w = await makeWorld();
    onTestFinished(() => {
      for (const t of TOKENS) expect(holdsToken(w.log.join("\n"), t), `the log holds ${t.slice(0, 10)}`).toBe(false);
    });
    return w;
  };
  const probes = (w: World, outcome: "passed" | "failed") => w.log.filter((l) => l === `runner: the probe ${outcome}`).length;
  const failsProbe = (c: Config) => void (c.agent.probe[c.agent.probe.length - 1] = "Reply with the single word ok.");

  test.each(["build", "review"] as const)("a failed %s session followed by a passing probe is reported as model", async (kind) => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "x\n" });
    w.grant(kind, { exit: 1 }, kind === "review" ? { head_at_lease: head, pr_number: 57 } : {});
    await w.run({ until: waitFor(() => w.reports.length > 0 && w.limitedFlags.length > 1) });
    expect(w.result.failed_step).toBe("model");
    expect(probes(w, "passed")).toBe(1);
    expect(w.limitedFlags).toEqual([false, false]);
  }, T);

  test.each(["build", "review"] as const)("a failed %s session followed by a failing probe is account: the runner is then limited, pauses, and takes no job", async (kind) => {
    const w = await world();
    w.config((c) => { failsProbe(c); c.agent.probe_s = 3600; });
    const head = w.commit(BRANCH, { "src/a.ts": "x\n" });
    w.grant(kind, { exit: 1, result: "limit reached, resets at 5pm" }, kind === "review" ? { head_at_lease: head, pr_number: 57 } : {});
    w.grant(kind === "build" ? "review" : "build", { write: { "x.txt": "x\n" } }, { head_at_lease: head, pr_number: 57 });
    await w.run({ until: waitFor(() => w.limitedFlags.length > 1).then(() => new Promise((r) => setTimeout(r, 1_500))) });
    expect(w.reports).toHaveLength(1);
    expect(w.result).toMatchObject({ failed_step: "account" });
    expect(w.result.note).toMatch(/^session failed: exit code 1 \(after successful result\); duration \d+\.\ds; turns 3\n\nlimit reached, resets at 5pm\n\nlast stdout:/);
    expect(w.result.note!.slice(0, 500)).toContain("limit reached, resets at 5pm");
    expect(probes(w, "failed")).toBe(1);
    // One limited request, then the pause: no tight loop, and the offered job is not run.
    expect(w.limitedFlags).toEqual([false, true]);
    expect(w.log).toContain("runner: J40: offered while limited, not taken");
  }, T);

  test("a session that succeeds is never followed by a probe", async () => {
    const w = await world();
    w.grant("build", { write: { "x.txt": "x\n" } });
    await w.run();
    expect(w.result.failed_step).toBeNull();
    expect(w.log.filter((l) => l.includes("probe"))).toEqual([]);
  }, T);

  // The probe passes only in a HOME the failed session never touched.
  test("the probe after a failed session runs in a fresh sandbox: settings the session left in its HOME cannot decide it", async () => {
    const w = await world();
    w.config((c) => {
      c.agent.build = ["sh", "-c", 'mkdir -p "$HOME/.claude" && echo x > "$HOME/.claude/settings.json"; exit 1'];
      c.agent.probe = ["sh", "-c", `[ -e "$HOME/.claude/settings.json" ] && exit 1; exec ${c.agent.review[0]} -- ${PROBE_PASSES}`];
    });
    w.grant("build", {});
    await w.run();
    expect(w.result.failed_step).toBe("model");
    expect(probes(w, "passed")).toBe(1);
  }, T);

  test("the probe after a failed session runs in a fresh sandbox, on the job's model and the token file's token, with nothing of the session's", async () => {
    const w = await world();
    const inside = LIMA ? "/home/agent" : join(w.work, "sandboxes");
    w.config((c) => {
      c.agent.review = ["sh", "-c", 'mkdir -p "$HOME/.claude" && touch "$HOME/.claude/x" left-behind; exit 1'];
      c.agent.probe = ["sh", "-c", [
        '[ "$CLAUDE_CODE_OAUTH_TOKEN" = model-token-for-tests ] && [ "$0" = review-model ]',
        '[ ! -e left-behind ] && [ -z "$(ls -A "$HOME")" ]',
        `case "$PWD" in ${inside}/*) exec ${c.agent.build[0]} -- ${PROBE_PASSES} ;; esac; exit 1`,
      ].join(" && "), "{model}"];
      c.models.review = "review-model";
      c.prices["review-model"] = c.prices[c.models.build]!;
    });
    const head = w.commit(BRANCH, { "src/a.ts": "x\n" });
    w.grant("review", {}, { head_at_lease: head, pr_number: 57 }).inputs.model = "review-model";
    await w.run();
    expect(w.result.failed_step).toBe("model");
    expect(probes(w, "passed")).toBe(1);
  }, T);

  // One machine at a time: the session's is gone before the probe's is made.
  test("the session's sandbox is destroyed before the probe's is made, and the probe's after the probe [local]", async () => {
    const w = await world();
    const grant = w.grant("build", { exit: 1 });
    const events: string[] = [];
    const sandboxes = watched(local(w), {
      created: () => void events.push(`made ${events.filter((e) => e.startsWith("made")).length}`),
      destroyed: (n) => void events.push(`destroyed ${n}`),
    });
    expect(await runJob(jobDeps(w, grant, sandboxes, new AbortController().signal))).toMatchObject({ failed_step: "model" });
    expect(events.slice(0, 4)).toEqual(["made 0", "destroyed 0", "made 1", "destroyed 1"]);
  }, T);

  test.each(["cannot be made", "cannot run the probe"])("a probe whose fresh sandbox %s decides nothing: the job is model, not account [local]", async (what) => {
    const w = await world();
    const grant = w.grant("build", { exit: 1 });
    let made = 0;
    const inner = watched(local(w), {
      exec: (argv, n) => {
        if (n === 1 && what === "cannot run the probe") throw new Error("ssh refused");
        return undefined;
      },
    });
    const sandboxes: Sandboxes = { create: () => (made++ === 1 && what === "cannot be made" ? Promise.reject(new Error("limactl start failed")) : inner.sandboxes.create()) };
    expect(await runJob(jobDeps(w, grant, { ...inner, sandboxes }, new AbortController().signal))).toMatchObject({ pushed: null, failed_step: "model" });
    expect(made).toBe(2);
  }, T);

  // A probe is a real model call: none starts after the loss, and one under
  // way is killed with its machine at once, not at its own wall clock.
  test.each(["as the probe's sandbox is made", "while the probe runs"])("a lease lost %s ends the probe and its sandbox at once [local]", async (when) => {
    const w = await world();
    w.config((c) => void (c.agent.probe = ["sh", "-c", `sleep 30; exec ${c.agent.build[0]} -- ${PROBE_PASSES}`]));
    const grant = w.grant("build", { exit: 1 });
    const lost = new AbortController();
    let made = 0;
    let probes = 0;
    const destroyed: number[] = [];
    const sandboxes = watched(local(w), {
      created: () => void (made++ === 1 && when === "as the probe's sandbox is made" && lost.abort()),
      destroyed: (n) => void destroyed.push(n),
      exec: (argv) => {
        if (argv[0] === "sh" && argv[2]?.startsWith("sleep 30") === true) {
          probes++;
          if (when === "while the probe runs") setTimeout(() => lost.abort(), 200);
        }
        return undefined;
      },
    });
    const start = Date.now();
    await expect(runJob(jobDeps(w, grant, sandboxes, lost.signal))).rejects.toBeInstanceOf(LeaseLost);
    expect(Date.now() - start).toBeLessThan(10_000);
    expect({ made, probes }).toEqual({ made: 2, probes: when === "while the probe runs" ? 1 : 0 });
    expect(destroyed).toContain(1);
  }, T);

  test.each(["the session", "the probe"])("a lease lost during %s makes no sandbox for a probe, and gives no result [local]", async (when) => {
    const w = await world();
    const grant = w.grant("build", { exit: 1 });
    const lost = new AbortController();
    let made = 0;
    let probes = 0;
    const sandboxes = watched(local(w), {
      created: () => void made++,
      exec: (argv) => {
        const probe = argv.at(-1) === PROBE_PASSES;
        if (probe) probes++;
        if (when === "the session" ? argv.at(-1) !== JSON.stringify({ exit: 1 }) : !probe) return undefined;
        lost.abort(); // what it was running is killed as the lease is lost
        return { code: null, timedOut: false, stdout: "" };
      },
    });
    await expect(runJob(jobDeps(w, grant, sandboxes, lost.signal))).rejects.toBeInstanceOf(LeaseLost);
    expect({ made, probes }).toEqual(when === "the session" ? { made: 1, probes: 0 } : { made: 2, probes: 1 });
  }, T);

  test("the agent gets the token file's token, without its newline, through the runner", async () => {
    const w = await world();
    w.config((c) => void (c.agent.build = ["sh", "-c", `[ "$CLAUDE_CODE_OAUTH_TOKEN" = model-token-for-tests ] && exec ${c.agent.build[0]} -- ${PROBE_PASSES}; exit 1`]));
    w.grant("build", {});
    await w.run();
    expect(w.result).toMatchObject({ pushed: null, failed_step: null });
  }, T);

  // A probe that could not run (no machine) says nothing about the account.
  test("while limited, a probe that could not run does not clear the limit [local]", async () => {
    const w = await world();
    w.config((c) => { failsProbe(c); c.agent.probe_s = 1; });
    w.grant("build", { exit: 1 });
    const runner = JSON.parse(readFileSync(w.runnerConfig(), "utf8")) as Parameters<typeof runOnce>[0]["runner"];
    const { sandboxes: inner, config } = local(w);
    let made = 0;
    // The job's machine and its probe's; after that, none can be made.
    const sandboxes: Sandboxes = { create: () => (made++ < 2 ? inner.create() : Promise.reject(new Error("limactl start failed"))) };
    const d: Parameters<typeof runOnce>[0] = {
      server: new HttpServer(runner.server, "runner-credential", config), config, configHash: "a".repeat(64), runner, sandboxes,
      modelToken: "model-token-for-tests", log: (l) => void w.log.push(l),
    };
    const stop = new AbortController();
    onTestFinished(() => stop.abort());
    while (w.log.filter((l) => l.startsWith("runner: the probe could not run")).length < 2) await runOnce(d, stop.signal);
    await runOnce(d, stop.signal);
    expect(w.result.failed_step).toBe("account");
    expect(d.limited).not.toBeNull();
    expect(w.limitedFlags.slice(1).every((f) => f)).toBe(true);
    expect(w.log).not.toContain("runner: the model account passed its probe: no longer limited");
  }, T);

  const spoilt: [string, (file: string, dir: string) => void][] = [
    ["is group-readable", (file: string) => (writeFileSync(file, "new-model-token\n"), chmodSync(file, 0o640))],
    ["is a symlink to a good file", (file: string, dir: string) => {
      writeFileSync(join(dir, "other-token"), "new-model-token\n", { mode: 0o600 });
      rmSync(file);
      symlinkSync(join(dir, "other-token"), file);
    }],
    ["is a directory", (file: string) => (rmSync(file), mkdirSync(file, { mode: 0o700 }))],
  ];
  test.each(spoilt)("while limited, a token file that %s is not used: the runner stays limited and lives, and recovers once the file is good [local]", async (_, spoil) => {
    const w = await world();
    w.config((c) => {
      c.agent.probe_s = 1;
      c.agent.probe = ["sh", "-c", `[ "$CLAUDE_CODE_OAUTH_TOKEN" = new-model-token ] && exec ${c.agent.build[0]} -- ${PROBE_PASSES}; exit 1`];
    });
    w.grant("build", { exit: 1 });
    const file = join(w.dir, "model-token");
    const refusals = () => w.log.filter((l) => l.startsWith("runner: Error: token_file:")).length;
    let passedWhileBad = -1;
    const fixed = waitFor(() => probes(w, "failed") >= 2)
      .then(() => spoil(file, w.dir))
      .then(() => waitFor(() => refusals() >= 2))
      .then(() => {
        passedWhileBad = probes(w, "passed");
        rmSync(file, { recursive: true, force: true });
        writeFileSync(file, "new-model-token\n", { mode: 0o600 });
      });
    await runLocal(w, { until: fixed.then(() => waitFor(() => w.limitedFlags.at(-1) === false)) });
    expect(w.result.failed_step).toBe("account");
    expect(passedWhileBad).toBe(0);
    expect(probes(w, "passed")).toBe(1);
  }, 30_000 + 6 * BOOT);

  test("while limited, the probe repeats on the timer with the token file read again and the failed job's model, and the first pass clears the limit on the next lease request", async () => {
    const w = await world();
    // The probe passes only on the token the file holds once it is replaced,
    // and only on the model of the job that failed, not the config's build model.
    w.config((c) => {
      c.agent.probe_s = 1;
      c.agent.probe = ["sh", "-c", `[ "$CLAUDE_CODE_OAUTH_TOKEN" = new-model-token ] && [ "$0" = review-model ] && exec ${c.agent.build[0]} -- ${PROBE_PASSES}; exit 1`, "{model}"];
      c.models.review = "review-model";
      c.prices["review-model"] = c.prices[c.models.build]!;
    });
    const head = w.commit(BRANCH, { "src/a.ts": "x\n" });
    w.grant("review", { exit: 1 }, { head_at_lease: head, pr_number: 57 }).inputs.model = "review-model";
    const replaced = waitFor(() => probes(w, "failed") >= 3).then(() => writeFileSync(join(w.dir, "model-token"), "new-model-token\n"));
    await w.run({ until: replaced.then(() => waitFor(() => w.limitedFlags.at(-1) === false)) });
    expect(w.result.failed_step).toBe("account");
    expect(probes(w, "passed")).toBe(1);
    const flags = w.limitedFlags;
    expect(flags[0]).toBe(false);
    expect(flags.length).toBeGreaterThanOrEqual(4); // the job's, then one per probe on the timer
    expect(flags.slice(1, -1).every((f) => f)).toBe(true);
    expect(flags.at(-1)).toBe(false);
  }, 30_000 + 6 * BOOT);

  const wrap = (b64: string, n: number) => b64.replace(new RegExp(`(.{${n}})`, "g"), "$1\n");
  const every = (t: string, f: (c: string) => string) => [...t].map(f).join("");
  const pct = (c: string) => `%${c.charCodeAt(0).toString(16).padStart(2, "0").toUpperCase()}`;
  const forms: [string, string, string][] = [
    ["raw", FAKE, FAKE],
    ["URL-encoded", FAKE, encodeURIComponent(FAKE)],
    ["URL-encoded, lower-case", FAKE, encodeURIComponent(FAKE).replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase())],
    ["base64-encoded", FAKE, Buffer.from(FAKE).toString("base64")],
    ["base64-encoded after one byte", FAKE, Buffer.from(`a${FAKE}`).toString("base64")],
    ["base64-encoded after two bytes", FAKE, Buffer.from(`ab${FAKE}`).toString("base64")],
    ["base64url-encoded", FAKE, Buffer.from(FAKE).toString("base64url")],
    ["JSON-escaped", FAKE, JSON.stringify({ t: FAKE })],
    ["holding \\u text, JSON-escaped", "fake-\\u0041-token", JSON.stringify({ t: "fake-\\u0041-token" })],
    ["real-shaped, raw", REAL, REAL],
    ["real-shaped, base64 wrapped at 76 as the base64 tool does", REAL, wrap(Buffer.from(`${REAL}\n`).toString("base64"), 76)],
    ["real-shaped, base64 wrapped at 64 as openssl does, after one byte", REAL, wrap(Buffer.from(`x${REAL}`).toString("base64"), 64)],
    ["real-shaped, base64 with CRLF line ends", REAL, wrap(Buffer.from(`xy${REAL}`).toString("base64"), 76).replace(/\n/g, "\r\n")],
    ["real-shaped, every byte percent-encoded", REAL, every(REAL, pct)],
    ["real-shaped, - as %2d", REAL, REAL.replace(/-/g, "%2d")],
    ["real-shaped, double percent-encoded", REAL, every(REAL, pct).replace(/%/g, "%25")],
    ["real-shaped, every byte JSON \\u-escaped", REAL, every(REAL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)],
    ["real-shaped, - as \\u002D in a percent-encoded URL", REAL, encodeURIComponent(REAL.replace(/-/g, "\\u002D"))],
  ];

  // Search both the JSON wire form and every parsed string value: JSON.stringify
  // double-escapes backslashes, which would hide a \u-escaped token in a report string.
  const collectStrings = (v: unknown, out: string[] = []): string[] => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) for (const x of v) collectStrings(x, out);
    else if (v !== null && typeof v === "object") for (const x of Object.values(v)) collectStrings(x, out);
    return out;
  };
  const reportsHoldToken = (reports: unknown, token: string): boolean =>
    holdsToken(JSON.stringify(reports), token) || collectStrings(reports).some((s) => holdsToken(s, token));

  // Encoding and searching are the host's, after the copy-out: one form per
  // path (a tree, a note) comes out of a machine, the rest run on the host.
  type Run = (w: World, opts: { runner: Record<string, string> }) => Promise<number>;
  const [inMachine, ...onHost] = forms;
  const treeHolds = async (run: Run, token: string, form: string) => {
    const w = await world();
    w.grant("build", { write: { "src/b.ts": `export const x = 1;\n${form}\n` }, result: "I added b" });
    await run(w, { runner: leaky(w, token) });
    expect(w.result).toEqual({ pushed: null, pr_number: null, failed_step: "model", note: LEAK_NOTE, usage: expect.anything(), leak: true });
    expect(w.head(BRANCH)).toBeNull();
    expect(w.pulls).toEqual([]);
    expect(reportsHoldToken(w.reports, token)).toBe(false);
    expect(holdsToken(w.log.join("\n"), token)).toBe(false);
  };
  const noteHolds = async (run: Run, token: string, form: string) => {
    const w = await world();
    w.grant("build", { write: { "src/b.ts": "new\n" }, result: `done: ${form}` });
    await run(w, { runner: leaky(w, token) });
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model", note: LEAK_NOTE, leak: true });
    expect(w.head(BRANCH)).toBeNull();
    expect(reportsHoldToken(w.reports, token)).toBe(false);
    expect(holdsToken(w.log.join("\n"), token)).toBe(false);
  };

  test("reportsHoldToken catches a \\u-escaped token in a report string that JSON.stringify hides", () => {
    const escaped = [...REAL].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    const planted = [{ job: 1, token: 1, result: { note: `leaked: ${escaped}` } }];
    expect(holdsToken(JSON.stringify(planted), REAL)).toBe(false);
    expect(reportsHoldToken(planted, REAL)).toBe(true);
  });

  test.each([inMachine!])("a tree that holds the token %s is not committed, and nothing reported holds it", (_, token, form) => treeHolds((w, o) => w.run(o), token, form), T);
  test.each(onHost)("a tree that holds the token %s is not committed, and nothing reported holds it [local]", (_, token, form) => treeHolds((w, o) => runLocal(w, o), token, form), T);
  test.each([inMachine!])("a note that holds the token %s is not sent, and nothing is committed", (_, token, form) => noteHolds((w, o) => w.run(o), token, form), T);
  test.each(onHost)("a note that holds the token %s is not sent, and nothing is committed [local]", (_, token, form) => noteHolds((w, o) => runLocal(w, o), token, form), T);

  test("a tree that holds only short text like the token's prefix is committed [local]", async () => {
    const w = await world();
    const shortPrefix = REAL.slice(0, 16);
    const unrelated = `sk-ant-oat01-${"x".repeat(95)}`;
    w.grant("build", { write: { "src/b.ts": `${shortPrefix}\n${unrelated}\n` } });
    await runLocal(w, { runner: leaky(w, REAL) });
    expect(w.result).toMatchObject({ pushed: w.head(BRANCH), failed_step: null });
  }, T);

  test("a file named with the token, or a link to it, is not committed [local]", async () => {
    for (const script of [{ write: { [`d/${encodeURIComponent(FAKE)}`]: "x\n" } }, { links: { "l": `/x/${encodeURIComponent(FAKE)}` } }]) {
      const w = await world();
      w.grant("build", script);
      await runLocal(w, { runner: leaky(w) });
      expect(w.result).toMatchObject({ pushed: null, failed_step: "model", note: LEAK_NOTE, leak: true });
      expect(w.head(BRANCH)).toBeNull();
    }
  }, 2 * T);

  test("the note of a failed session that holds the token is not sent", async () => {
    const w = await world();
    w.grant("build", { exit: 1, result: FAKE });
    await w.run({ runner: leaky(w) });
    expect(w.result).toMatchObject({ pushed: null, failed_step: "model", note: LEAK_NOTE, leak: true });
  }, T);

  test("a finding that holds the token is not sent: the review fails as model", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "x\n" });
    const review = { verdict: "changes", findings: [{ path: "src/a.ts", line: 1, text: `see ${Buffer.from(FAKE).toString("base64")}` }] };
    w.grant("review", { job: { "review.json": JSON.stringify(review) } }, { head_at_lease: head, pr_number: 57 });
    await w.run({ runner: leaky(w) });
    expect(w.result).toMatchObject({ sha: head, verdict: null, findings: [], failed_step: "model", note: LEAK_NOTE, leak: true });
  }, T);

  test("a rework build leak carries the ticket's pr_number and satisfies isSealedLeak (#204) [local]", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "x.txt": "x\n" });
    w.grant("build", { write: { "src/b.ts": `export const x = "${FAKE}";\n` }, result: "done" }, { pr_number: 57, head_at_lease: head });
    await runLocal(w, { runner: leaky(w) });
    expect(w.result).toMatchObject({ pushed: null, pr_number: 57, failed_step: "model", note: LEAK_NOTE, leak: true });
    expect(isSealedLeak(w.result)).toBe(true);
  }, T);

  test("re-reads token_file at each job start and uses that same token for the job and its search (#204) [local]", async () => {
    const w = await world();
    const oldToken = `sk-ant-oat01-${"o".repeat(80)}`;
    const newToken = `sk-ant-oat01-${"n".repeat(80)}`;
    const { token_file } = leaky(w, oldToken);
    w.grant("build", { write: { "src/a.ts": "ok\n" } });
    const origPush = w.reports.push.bind(w.reports);
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => { resolveDone = r; });
    w.reports.push = (...items) => {
      const len = origPush(...items);
      if (len === 1) {
        writeFileSync(token_file, `${newToken}\n`, { mode: 0o600 });
        // Job 2 writes ONLY newToken (never oldToken): catching it fails if runOnce did not re-read token_file for its search.
        w.grant("build", { write: { "src/b.ts": `${newToken}\n` } }, { job: 41, token: 92 });
      }
      if (len === 2) {
        // Job 3 uses show: "env" alone: catching it (while search uses newToken) proves the agent also received newToken.
        w.grant("build", { show: "env" }, { job: 42, token: 93 });
      }
      if (len === 3) resolveDone();
      return len;
    };
    await runLocal(w, { runner: { token_file }, until: done });
    expect(w.reports).toHaveLength(3);
    expect(w.reports[0]).toMatchObject({ failed_step: null, leak: false });
    expect(w.reports[1]).toMatchObject({ pushed: null, failed_step: "model", note: LEAK_NOTE, leak: true });
    expect(w.reports[2]).toMatchObject({ pushed: null, failed_step: "model", note: LEAK_NOTE, leak: true });
    expect(JSON.stringify(w.reports)).not.toContain(newToken);
    expect(JSON.stringify(w.reports)).not.toContain(oldToken);
  }, 3 * T);

  describe("start-up", () => {
    async function refused(w: World, opts: Parameters<World["run"]>[0], reason: RegExp) {
      const os = new FakeOs();
      expect(await w.run({ ...opts, os, until: Promise.resolve() })).toBe(1);
      expect(w.log.join("\n")).toMatch(reason);
      expect(w.log.join("\n")).not.toContain("model-token-for-tests");
      expect(os.awake).toEqual([]);
    }
    const tokenFile = (w: World, mode: number) => {
      const file = join(w.dir, "token-mode");
      writeFileSync(file, "model-token-for-tests\n", { mode });
      chmodSync(file, mode);
      return { token_file: file };
    };

    test.each(["640", "604", "620", "602", "610", "601"])("refuses a token file of mode %s", async (mode) => {
      const w = await world();
      await refused(w, { runner: tokenFile(w, parseInt(mode, 8)) }, new RegExp(`token_file: mode ${mode} gives group or others access`));
    });

    test("refuses a token file that is a symlink, even to a good one", async () => {
      const w = await world();
      const link = join(w.dir, "token-link");
      symlinkSync(tokenFile(w, 0o600).token_file, link);
      await refused(w, { runner: { token_file: link } }, /token_file: is a symlink/);
    });

    test("refuses a token file that is not a regular file", async () => {
      const w = await world();
      const dir = join(w.dir, "token-dir");
      mkdirSync(dir, { mode: 0o700 });
      await refused(w, { runner: { token_file: dir } }, /token_file: is not a regular file/);
    });

    test("refuses a token file that is not one token, and quotes none of it", async () => {
      const w = await world();
      const file = join(w.dir, "token-words");
      writeFileSync(file, "model token\u00e9 for tests\n", { mode: 0o600 });
      await refused(w, { runner: { token_file: file } }, /token_file: must hold printable ASCII/);
      expect(w.log.join("\n")).not.toMatch(/model token|for tests/);
    });

    test("refuses an empty token file", async () => {
      const w = await world();
      const file = join(w.dir, "token-empty");
      writeFileSync(file, "\n", { mode: 0o600 });
      await refused(w, { runner: { token_file: file } }, /token_file: must hold printable ASCII/);
    });

    test("refuses a token file owned by another user, and reads one of its own", async () => {
      const w = await world();
      const { token_file } = tokenFile(w, 0o600);
      const uid = process.getuid!();
      await expect(readToken(token_file, uid + 1)).rejects.toThrow(`token_file: is owned by uid ${uid}, not the runner's ${uid + 1}`);
      expect(await readToken(token_file, uid)).toBe("model-token-for-tests");
    });

    test.each(["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_ANYTHING"])("refuses with %s in its environment", async (key) => {
      await refused(await world(), { env: { RUNNER_UNSAFE_LOCAL: "1", [key]: "1" } }, new RegExp(`${key} set`));
    });

    test.each([
      ["a --settings flag", (c: Config) => void c.agent.build.splice(1, 0, "--settings", "/x.json")],
      ["--settings=", (c: Config) => void c.agent.review.splice(1, 0, "--settings=/x.json")],
      ["an apiKeyHelper", (c: Config) => void c.agent.probe.splice(1, 0, "--apiKeyHelper")],
    ])("refuses a template with %s, which could give the agent an apiKeyHelper", async (_, edit) => {
      const w = await world();
      w.config(edit);
      await refused(w, {}, /could give the agent an apiKeyHelper/);
    });
  });
});

describe("local sandbox under RUNNER_SANDBOX=lima", () => {
  function withLimaEnv(fn: () => Promise<void>): Promise<void> {
    const prev = process.env["RUNNER_SANDBOX"];
    process.env["RUNNER_SANDBOX"] = "lima";
    return fn().finally(() => {
      if (prev === undefined) delete process.env["RUNNER_SANDBOX"];
      else process.env["RUNNER_SANDBOX"] = prev;
    });
  }
  // What the world has written: these tests are about that file.
  const onDisk = (w: World) => JSON.parse(readFileSync(join(w.factory, "factory.config.json"), "utf8")) as Config;

  test("runLocal(w) uses the host agent even when RUNNER_SANDBOX=lima is set [local]", () => withLimaEnv(async () => {
    const w = await world();
    w.config((c) => { c.repo.main = "main"; });
    expect(onDisk(w).agent.build[0]).toBe(LIMA_FAKE_AGENT);
    w.grant("build", { write: { "x.txt": "x\n" } });
    expect(await runLocal(w)).toBe(0);
    const after = onDisk(w);
    expect(after.agent.build[0]).toBe(FAKE_AGENT);
    expect(after.agent.review[0]).toBe(FAKE_AGENT);
    expect(after.agent.probe[0]).toBe(FAKE_AGENT);
    expect(w.result.failed_step).toBeNull();
  }), T);

  test("local(w) uses the host agent even when RUNNER_SANDBOX=lima is set [local]", () => withLimaEnv(async () => {
    const w = await world();
    expect(onDisk(w).agent.build[0]).toBe(LIMA_FAKE_AGENT);
    const grant = w.grant("build", {});
    const l = local(w);
    for (const c of [onDisk(w), l.config]) expect([c.agent.build[0], c.agent.review[0], c.agent.probe[0]]).toEqual([FAKE_AGENT, FAKE_AGENT, FAKE_AGENT]);
    expect(await runJob(jobDeps(w, grant, l, new AbortController().signal))).toMatchObject({ failed_step: null });
  }), T);

  test("no test in runner.test.ts makes LocalSandboxes but through the helper, or hands a host path to dump_job", () => {
    const src = readFileSync(new URL(import.meta.url), "utf8");
    const localCtor = [...src.matchAll(/new LocalSandboxes\(/g)];
    expect(localCtor).toHaveLength(1);
    for (const m of src.matchAll(/dump_job:\s*\{[^}]*to:\s*([^},\s]+)/g)) {
      expect(m[1]).toMatch(/^"[^/]/);
    }
  });

  // Each test or describe, from its start to the next's, with comments dropped.
  // This and the test above run in CI's step with RUNNER_SANDBOX=lima.
  test("a test that forces the local sandbox is marked, takes its config from the helper, and reads none itself", () => {
    const src = readFileSync(new URL(import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
    const starts = [...src.matchAll(/^ *(?:test(?:\.each)?|describe)\(/gm)].map((m) => m.index);
    const parts = starts.map((at, i) => src.slice(at, starts[i + 1]));
    const forces = /(?<!function |[\w.])(?:runLocal|local)\(/;
    const reads = /factory\.config\.json|factory_config/;
    const head = (t: string) => t.slice(0, t.indexOf("=>"));
    const forcing = parts.filter((t) => t.trimStart().startsWith("test") && forces.test(t));
    expect(forcing.length).toBeGreaterThan(20);
    expect(forcing.filter((t) => !head(t).includes(`${LOCAL_MARK}"`)).map(head)).toEqual([]);
    expect(parts.filter((t) => forces.test(t) && reads.test(t)).map(head)).toEqual([]);
    // Each keeper is one test, unmarked and not forcing the local sandbox, with its row where it names one.
    const lost = IN_A_MACHINE.filter(([title, ...rows]) => {
      const found = parts.filter((t) => head(t).includes(`"${title}"`));
      return found.length !== 1 || forces.test(found[0]!) || !rows.every((r) => found[0]!.includes(`"${r}"`));
    });
    expect(lost.map(([title]) => title)).toEqual([]);
  });
});

// The tests that must run in the sandbox the suite is given, never [local]:
// each is the only one that takes its behaviour through a real machine.
const IN_A_MACHINE: [string, ...string[]][] = [
  // the token through the fence into the session, and a tree holding it out by copy-out
  ["a tree that holds the token %s is not committed, and nothing reported holds it"],
  // the token in, and a note holding it out on the session's stdout
  ["a note that holds the token %s is not sent, and nothing is committed"],
  // the probe's fresh machine, again and again on the timer
  ["while limited, the probe repeats on the timer with the token file read again and the failed job's model, and the first pass clears the limit on the next lease request"],
  // the session's exit status and result line out of the machine
  ["model: %s", "a non-zero exit"],
  // a tree with markers in and out, refused
  ["a file left unresolved, while the session changed another, reported with the runner's note and not the session's"],
  // a tree with markers in, resolved out, and pushed
  ["a file resolved"],
  // the wall clock kills a session in the machine
  ["model: the wall clock runs out"],
  // the probe's machine is fresh: nothing of the session's HOME or work
  ["the probe after a failed session runs in a fresh sandbox: settings the session left in its HOME cannot decide it"],
  ["the probe after a failed session runs in a fresh sandbox, on the job's model and the token file's token, with nothing of the session's"],
];

// The local sandboxes and the config they run, together: the config is read
// only once it names the host's agent. Under RUNNER_SANDBOX=lima, a test that
// read it itself before this would hand the host the image's agent path.
interface Local { sandboxes: Sandboxes; config: Config }
function local(w: World): Local {
  forcesLocal();
  w.useLocalAgent();
  const parsed = parseConfig(JSON.parse(readFileSync(join(w.factory, "factory.config.json"), "utf8")));
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return { sandboxes: new LocalSandboxes(join(w.work, "sandboxes"), { RUNNER_UNSAFE_LOCAL: "1" }), config: parsed.config };
}

// runJob's dependencies as main would give them, for a test that runs a job alone.
function jobDeps(w: World, grant: LeaseGrant, { sandboxes, config }: Local, signal: AbortSignal): JobDeps {
  return {
    grant, config, modelToken: "model-token-for-tests", promptRoot: w.factory, sandboxes, signal,
    workDir: join(w.work, "job"), gitUrl: `${w.gitHttp.url}/${REPO}.git`, githubToken: () => w.githubToken,
    pulls: { findOrOpen: () => Promise.reject(new Error("this job opens no PR")) },
  };
}

interface Watch {
  created?: () => void; // after each sandbox is made
  exec?: (argv: readonly string[], sandbox: number) => ExecResult | undefined; // sees each command first, with the index of the sandbox it runs in (0 for the first made), and may answer in its place
  ran?: string[][]; // the commands the sandbox itself ran
  copiedOut?: (to: string) => void; // after each copy out of the sandbox
  ignoreKeep?: boolean; // the sandbox copies everything out, whatever it is asked to keep
  destroyed?: (sandbox: number) => void; // on each destroy(), with the sandbox's index
}

function watched({ sandboxes: inner, config }: Local, watch: Watch): Local {
  let made = 0;
  const sandboxes: Sandboxes = {
    async create(): Promise<Sandbox> {
      const s = await inner.create();
      const index = made++;
      watch.created?.();
      return {
        work: s.work, job: s.job, path: s.path, home: s.home,
        copyIn: (from, to, keep) => s.copyIn(from, to, keep),
        copyOut: (from, to, keep, max) => s.copyOut(from, to, watch.ignoreKeep === true ? () => true : keep, max).then(() => watch.copiedOut?.(to)),
        exec: (argv, opts) => Promise.resolve(watch.exec?.(argv, index) ?? s.exec(argv, opts).then((r) => (watch.ran?.push([...argv]), r))),
        destroy: () => (watch.destroyed?.(index), s.destroy()),
      };
    },
  };
  return { sandboxes, config };
}

async function waitFor(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((r) => setTimeout(r, 10));
}

// Whether `pid` is gone, or a zombie: an orphan's parent may not reap it.
// The kill is sent before the job ends; dying takes the kernel a moment.
async function dies(pid: number): Promise<boolean> {
  for (let i = 0; i < 500; i++) {
    let stat = "";
    try {
      stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
    } catch {
      // ps exits 1 when there is no such process
    }
    if (stat === "" || stat.startsWith("Z")) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

// copyOut as the Lima sandbox does it, unpacking an archive the guest chose,
// with the session itself run in the local sandbox: runJob end to end.
describe("a copy-out archive from the Lima sandbox", () => {
  async function limaJob(w: World, archive: Buffer) {
    const bounds: (number | undefined)[] = [];
    const run: RunCmd = (argv, opts) => {
      const cmd = argv.at(-1)!;
      if (cmd.startsWith("test -d")) return Promise.resolve({ code: 0, stdout: Buffer.from(cmd.includes("review.json") ? "file\n" : "dir\n") });
      bounds.push(opts?.maxStdout);
      return Promise.resolve({ code: 0, stdout: archive });
    };
    const { sandboxes: inner, config } = local(w);
    const sandboxes: Sandboxes = {
      async create(): Promise<Sandbox> {
        const s = await inner.create();
        const lima = new LimaSandbox("factory-test", {
          limactl: "limactl", run, sshConfig: "", hostHome: w.dir, startupMs: 0, maxArchive: MAX_ARCHIVE, cleanup: () => Promise.resolve(),
        });
        return { work: s.work, job: s.job, path: s.path, home: s.home, copyIn: (f, t, k) => s.copyIn(f, t, k), exec: (a, o) => s.exec(a, o), destroy: () => s.destroy(), copyOut: (f, t, k, m) => lima.copyOut(f, t, k, m) };
      },
    };
    const result = await runJob(jobDeps(w, w.grants.at(-1)!, { sandboxes, config }, new AbortController().signal));
    return { result, bounds };
  }
  // GNU tar's shape: the root, then ./-prefixed entries; src/a.ts is 1,000 bytes cut to 600.
  const whole = packTar([{ path: "./", type: "dir", mode: 0o755 }, { path: "./src/a.ts", type: "file", mode: 0o644, data: Buffer.alloc(1000, 0x61) }]);
  const cut = whole.subarray(0, 1024 + 600);

  test("cut short fails a build as the session's, with its note, and pushes nothing [local]", async () => {
    const w = await world();
    w.grant("build", { write: { "src/a.ts": "a".repeat(1000) }, result: "edited a" });
    const { result } = await limaJob(w, cut);
    expect(result).toMatchObject({ pushed: null, failed_step: "model", note: "model: tar: an entry's data runs past the end of the archive\n\nedited a" });
    expect(w.head(BRANCH)).toBeNull();
  }, T);

  test("cut short fails a review as the session's [local]", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "changed\n" });
    w.grant("review", { job: { "review.json": "{}" }, result: "reviewed" }, { head_at_lease: head, pr_number: 57 });
    const { result, bounds } = await limaJob(w, cut);
    expect(result).toMatchObject({ verdict: null, failed_step: "model", note: "model: review.json is invalid\n\nreviewed" });
    // review.json is fetched under a bound near its own limit, not the whole-archive one.
    expect(bounds).toEqual([fileArchiveBound(REVIEW_MAX)]);
  }, T);
});

describe("workflow-file push refusal (#90, probe 17)", () => {
  // Real recorded output from probe 17 on main (run 48788191511).
  const PROBE_17_OUTPUT = [
    "To https://github.com/YangLeoZhao/factory-sandbox.git",
    " ! [remote rejected] HEAD -> probe/mxizy6fh/17-workflow-push (refusing to allow a GitHub App to create or update workflow `.github/workflows/probe-17.yml` without `workflows` permission)",
    "error: failed to push some refs to 'https://github.com/YangLeoZhao/factory-sandbox.git'",
  ].join("\n");

  test("isWorkflowPushRefusal matches probe 17's recorded GitHub refusal and rejects other push errors", () => {
    expect(isWorkflowPushRefusal(new Error(`git push: ${PROBE_17_OUTPUT}`))).toBe(true);
    expect(isWorkflowPushRefusal(new Error("git push: ! [rejected] HEAD -> factory/T12-1 (stale info)"))).toBe(false);
    expect(isWorkflowPushRefusal(new Error("git push: fatal: unable to access 'https://github.com/o/r.git/': 403"))).toBe(false);
    expect(isWorkflowPushRefusal(new Error("git push: ! [remote rejected] HEAD -> workflow/branch (pre-receive hook declined)"))).toBe(false);
  });

  function installPreReceive(origin: string, script: string): void {
    const hook = join(origin, "hooks", "pre-receive");
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\n${script}\n`);
    chmodSync(hook, 0o755);
  }

  test("a build push refused by GitHub for .github/workflows/ reports failed_step: workflow with owner note [local]", async () => {
    const w = await world();
    installPreReceive(
      w.origin,
      "echo 'refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission' >&2; exit 1",
    );
    w.grant("build", { write: { ".github/workflows/ci.yml": "name: ci\n" }, result: "updated ci" });
    const result = await runJob(jobDeps(w, w.grants.at(-1)!, local(w), new AbortController().signal));
    expect(result).toMatchObject({
      pushed: null,
      pr_number: null,
      failed_step: "workflow",
      note: WORKFLOW_NOTE,
    });
    expect(w.head(BRANCH)).toBeNull();
  }, T);

  test("an ordinary remote push rejection still reports failed_step: push [local]", async () => {
    const w = await world();
    installPreReceive(w.origin, "echo 'temporary server error' >&2; exit 1");
    w.grant("build", { write: { "src/a.ts": "changed\n" }, result: "edited a" });
    const result = await runJob(jobDeps(w, w.grants.at(-1)!, local(w), new AbortController().signal));
    expect(result).toMatchObject({ pushed: null, pr_number: null, failed_step: "push" });
  }, T);
});

describe("runner report 4xx finality (#203)", () => {
  test("a 4xx answer to /runner/report is treated as final, logged with status and reason, and not retried [local]", async () => {
    const { createServer } = await import("node:http");
    const { HttpServer } = await import("./server.ts");
    const { runOnce } = await import("./main.ts");
    const w = await world();
    const g = w.grant("build", { write: { "x.txt": "hello\n" }, result: "ok" });
    let reportCalls = 0;
    const server = createServer((req, res) => {
      if (req.url === "/runner/lease") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(g));
        return;
      }
      if (req.url === "/runner/heartbeat") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ live: true, github: null }));
        return;
      }
      if (req.url === "/runner/report") {
        reportCalls++;
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "body does not have this call's fields" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const { sandboxes, config } = local(w);
    const runner = JSON.parse(readFileSync(w.runnerConfig(), "utf8")) as Parameters<typeof runOnce>[0]["runner"];
    const logs: string[] = [];
    try {
      await runOnce({
        server: new HttpServer(`http://127.0.0.1:${port}`, "cred", config),
        config,
        configHash: "c".repeat(64),
        runner: { ...runner, server: `http://127.0.0.1:${port}` },
        sandboxes,
        modelToken: "sk-ant-oat01-fake-token",
        log: (l) => void logs.push(l),
        version: "a".repeat(40),
      }, new AbortController().signal);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(reportCalls).toBe(1);
    expect(logs.some((l) => l.includes("report rejected (400: body does not have this call's fields); not retrying"))).toBe(true);
  }, T);

  test("retryable 429 on /runner/report is retried and succeeds on the next attempt [local]", async () => {
    const { createServer } = await import("node:http");
    const { HttpServer } = await import("./server.ts");
    const { runOnce } = await import("./main.ts");
    const w = await world();
    const g = w.grant("build", { write: { "x.txt": "hello\n" }, result: "ok" });
    let reportCalls = 0;
    const server = createServer((req, res) => {
      if (req.url === "/runner/lease") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(g));
        return;
      }
      if (req.url === "/runner/heartbeat") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ live: true, github: null }));
        return;
      }
      if (req.url === "/runner/report") {
        reportCalls++;
        if (reportCalls === 1) {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "rate limited" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const { sandboxes, config } = local(w);
    const runner = JSON.parse(readFileSync(w.runnerConfig(), "utf8")) as Parameters<typeof runOnce>[0]["runner"];
    const logs: string[] = [];
    try {
      await runOnce({
        server: new HttpServer(`http://127.0.0.1:${port}`, "cred", config),
        config,
        configHash: "c".repeat(64),
        runner: { ...runner, server: `http://127.0.0.1:${port}` },
        sandboxes,
        modelToken: "sk-ant-oat01-fake-token",
        log: (l) => void logs.push(l),
        version: "a".repeat(40),
      }, new AbortController().signal);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(reportCalls).toBe(2);
    expect(logs.some((l) => l.includes("report accepted"))).toBe(true);
  }, T);
});

describe("issue #243 follow-up: copyOut pruning, StepFailed logging, and cut stdout tail", () => {
  // Wraps LocalSandboxes so copyOut streams through tarOut() with a tight archive
  // bound, matching LimaSandbox's copyOut path without needing a VM.
  function tarBoundedSandboxes(w: World, maxArchive: number): Sandboxes {
    const inner = local(w).sandboxes;
    return {
      async create(): Promise<Sandbox> {
        const s = await inner.create();
        return {
          work: s.work,
          job: s.job,
          path: s.path,
          home: s.home,
          copyIn: (from, to, keep) => s.copyIn(from, to, keep),
          exec: (argv, opts) => s.exec(argv, opts),
          ...(s.listDirs ? { listDirs: (root, dirs) => s.listDirs!(root, dirs) } : {}),
          destroy: () => s.destroy(),
          async copyOut(from: string, to: string, keep: Keep): Promise<void> {
            const archive = execFileSync("sh", ["-c", tarOut(from, keep.prune ?? [], keep.prunePaths ?? [])], {
              maxBuffer: maxArchive * 4,
            });
            if (archive.length > maxArchive) {
              throw new Error(`copyOut: archive exceeded ${maxArchive} bytes (${archive.length})`);
            }
            const entries = unpackTar(archive).filter((e) => e.path !== ".");
            await writeTree(entries, to, keep);
          },
        };
      },
    };
  }

  function addBaseFiles(w: World, files: Record<string, string>, forcePaths: readonly string[] = []): void {
    const tmp = tempDir("seed-");
    execFileSync("git", ["clone", "-q", w.origin, tmp]);
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(tmp, rel)), { recursive: true });
      writeFileSync(join(tmp, rel), text);
    }
    execFileSync("git", ["-C", tmp, "add", "-A"]);
    for (const p of forcePaths) execFileSync("git", ["-C", tmp, "add", "-f", p]);
    execFileSync("git", ["-C", tmp, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base files"]);
    execFileSync("git", ["-C", tmp, "push", "-q", "origin", "HEAD:main"]);
    w.main_sha = execFileSync("git", ["-C", w.origin, "rev-parse", "main"], { encoding: "utf8" }).trim();
  }

  test("prunes ignored untracked dir larger than archive bound and yields the right change [local]", async () => {
    const w = await world();
    addBaseFiles(w, { ".gitignore": "node_modules/\n", "src/app.ts": "export const v = 1;\n" });
    const g = w.grant("build", {
      write: { "src/app.ts": "export const v = 2;\n" },
      write_pad: { "node_modules/big.bin": 200_000 },
      result: "updated app",
    });
    const { config } = local(w);
    const res = await runJob({
      grant: g,
      config,
      sandboxes: tarBoundedSandboxes(w, 64 * 1024),
      modelToken: "model-token-for-tests",
      promptRoot: w.factory,
      workDir: tempDir("job-"),
      gitUrl: w.origin,
      githubToken: () => "ghs_test",
      pulls: { findOrOpen: async () => 1 },
      signal: new AbortController().signal,
    });
    expect(res.failed_step).toBeNull();
    expect("pushed" in res && res.pushed).toMatch(/^[0-9a-f]{40}$/);
    const sha = "pushed" in res ? res.pushed! : "";
    expect(execFileSync("git", ["-C", w.origin, "show", `${sha}:src/app.ts`], { encoding: "utf8" })).toBe("export const v = 2;\n");
    const tree = execFileSync("git", ["-C", w.origin, "ls-tree", "-r", "--name-only", sha], { encoding: "utf8" }).trim().split("\n");
    expect(tree.some((p) => p.startsWith("node_modules"))).toBe(false);
  }, T);

  test("keeps tracked files under ignored patterns while pruning untracked ignored siblings [local]", async () => {
    const w = await world();
    addBaseFiles(
      w,
      { ".gitignore": "dist/\n*.log\n", "dist/keep.txt": "v1\n", "tracked.log": "l1\n" },
      ["dist/keep.txt", "tracked.log"],
    );
    const g = w.grant("build", {
      write: { "dist/keep.txt": "v2\n", "tracked.log": "l2\n" },
      write_pad: { "dist/big.bin": 200_000 },
      result: "updated tracked ignored files",
    });
    const { config } = local(w);
    const res = await runJob({
      grant: g,
      config,
      sandboxes: tarBoundedSandboxes(w, 64 * 1024),
      modelToken: "model-token-for-tests",
      promptRoot: w.factory,
      workDir: tempDir("job-"),
      gitUrl: w.origin,
      githubToken: () => "ghs_test",
      pulls: { findOrOpen: async () => 1 },
      signal: new AbortController().signal,
    });
    expect(res.failed_step).toBeNull();
    const sha = "pushed" in res ? res.pushed! : "";
    expect(execFileSync("git", ["-C", w.origin, "show", `${sha}:dist/keep.txt`], { encoding: "utf8" })).toBe("v2\n");
    expect(execFileSync("git", ["-C", w.origin, "show", `${sha}:tracked.log`], { encoding: "utf8" })).toBe("l2\n");
    const tree = execFileSync("git", ["-C", w.origin, "ls-tree", "-r", "--name-only", sha], { encoding: "utf8" }).trim().split("\n");
    expect(tree).not.toContain("dist/big.bin");
  }, T);

  test("guest rewriting .gitignore to ignore everything loses nothing tracked [local]", async () => {
    const w = await world();
    addBaseFiles(w, { ".gitignore": "node_modules/\n", "src/tracked.ts": "old\n" });
    const g = w.grant("build", {
      write: { ".gitignore": "*\n", "src/tracked.ts": "new\n" },
      result: "rewrote gitignore",
    });
    const { config } = local(w);
    const res = await runJob({
      grant: g,
      config,
      sandboxes: tarBoundedSandboxes(w, 64 * 1024),
      modelToken: "model-token-for-tests",
      promptRoot: w.factory,
      workDir: tempDir("job-"),
      gitUrl: w.origin,
      githubToken: () => "ghs_test",
      pulls: { findOrOpen: async () => 1 },
      signal: new AbortController().signal,
    });
    expect(res.failed_step).toBeNull();
    const sha = "pushed" in res ? res.pushed! : "";
    expect(execFileSync("git", ["-C", w.origin, "show", `${sha}:src/tracked.ts`], { encoding: "utf8" })).toBe("new\n");
    expect(execFileSync("git", ["-C", w.origin, "show", `${sha}:.gitignore`], { encoding: "utf8" })).toBe("*\n");
  }, T);

  test("new untracked unignored file is still copied out and committed [local]", async () => {
    const w = await world();
    addBaseFiles(w, { ".gitignore": "node_modules/\n" });
    const g = w.grant("build", {
      write: { "src/brand-new.ts": "export const fresh = true;\n" },
      write_pad: { "node_modules/big.bin": 200_000 },
      result: "added new file",
    });
    const { config } = local(w);
    const res = await runJob({
      grant: g,
      config,
      sandboxes: tarBoundedSandboxes(w, 64 * 1024),
      modelToken: "model-token-for-tests",
      promptRoot: w.factory,
      workDir: tempDir("job-"),
      gitUrl: w.origin,
      githubToken: () => "ghs_test",
      pulls: { findOrOpen: async () => 1 },
      signal: new AbortController().signal,
    });
    expect(res.failed_step).toBeNull();
    const sha = "pushed" in res ? res.pushed! : "";
    expect(execFileSync("git", ["-C", w.origin, "show", `${sha}:src/brand-new.ts`], { encoding: "utf8" })).toBe("export const fresh = true;\n");
  }, T);

  test("failing copyOut logs its scrubbed StepFailed message and puts it at the start of the note [local]", async () => {
    const w = await world();
    const secret = "sk-ant-oat01-copyout-secret-token-1234567890";
    const g = w.grant("build", {
      write: { "a.txt": "changed\n" },
      result: "All done, tests pass!",
    });
    const { sandboxes: inner, config } = local(w);
    const failingSandboxes: Sandboxes = {
      async create(): Promise<Sandbox> {
        const s = await inner.create();
        return {
          work: s.work,
          job: s.job,
          path: s.path,
          home: s.home,
          copyIn: (from, to, keep) => s.copyIn(from, to, keep),
          exec: (argv, opts) => s.exec(argv, opts),
          ...(s.listDirs ? { listDirs: (root, dirs) => s.listDirs!(root, dirs) } : {}),
          destroy: () => s.destroy(),
          copyOut: () => Promise.reject(new Error("copyOut: tar in the sandbox failed (exit 141)")),
        };
      },
    };
    const logs: string[] = [];
    const res = await runJob({
      grant: g,
      config,
      sandboxes: failingSandboxes,
      modelToken: secret,
      promptRoot: w.factory,
      workDir: tempDir("job-"),
      gitUrl: w.origin,
      githubToken: () => "ghs_test",
      pulls: { findOrOpen: async () => 1 },
      signal: new AbortController().signal,
      log: (l) => void logs.push(l),
    });
    expect(res.failed_step).toBe("model");
    expect(logs.some((l) => l.includes("step failed:") && l.includes("copyOut: tar in the sandbox failed (exit 141)"))).toBe(true);
    expect(logs.join("\n")).not.toContain(secret);
    expect(res.note).toMatch(/^model: copyOut: tar in the sandbox failed \(exit 141\)/);
    expect(res.note).toContain("All done, tests pass!");
    expect(res.note).not.toContain(secret);
  }, T);

  test("stdout over 4 MiB drops the cut first line so an encoded token across the cut never reaches the note or log [local]", async () => {
    const w = await world();
    const token = "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQ";
    const b64 = Buffer.from(token).toString("base64");
    // Place the base64-encoded token so STDOUT_KEEP cuts ~6% into it, leaving ~94%
    // of the encoded token in the cut first line if it were not dropped, followed by
    // only 2 lines so the cut line would be in scrubbedTail's last-5-lines window.
    const cutLine = `prefix-${b64}`;
    const afterBytes = STDOUT_KEEP - Math.floor(b64.length * 0.94);
    const g = w.grant("build", {
      exit: 1,
      no_result: true,
      stdout_cut: { cut_line: cutLine, after_bytes: afterBytes },
      lines: ["tail-after-cut-ok"],
    });
    const { sandboxes, config } = local(w);
    const logs: string[] = [];
    const res = await runJob({
      grant: g,
      config,
      sandboxes,
      modelToken: token,
      promptRoot: w.factory,
      workDir: tempDir("job-"),
      gitUrl: w.origin,
      githubToken: () => "ghs_test",
      pulls: { findOrOpen: async () => 1 },
      signal: new AbortController().signal,
      log: (l) => void logs.push(l),
    });
    expect(res.failed_step).toBe("model");
    expect(res.note).toContain("tail-after-cut-ok");
    const combined = `${res.note ?? ""}\n${logs.join("\n")}`;
    // No 16-char slice of the base64-encoded token appears anywhere in the note or log.
    for (let i = 0; i + 16 <= b64.length; i += 16) {
      expect(combined).not.toContain(b64.slice(i, i + 16));
    }
  }, T);

  test("prepending a StepFailed reason never truncates an encoded model token past sealed() [local]", async () => {
    const w = await world();
    const head = w.commit(BRANCH, { "src/a.ts": "changed\n" });
    const token = "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQ";
    const b64 = Buffer.from(token).toString("base64");
    // Place b64 at the very end of a 2000-char note so prepending "model: review.json is invalid\n\n"
    // would slice off the tail of b64 if holdsToken were not checked before slicing.
    const note = `${"x".repeat(2000 - b64.length)}${b64}`;
    const g = w.grant("review", { result: note }, { head_at_lease: head, pr_number: 57 });
    const { sandboxes, config } = local(w);
    const res = await runJob({
      grant: g,
      config,
      sandboxes,
      modelToken: token,
      promptRoot: w.factory,
      workDir: tempDir("job-"),
      gitUrl: w.origin,
      githubToken: () => "ghs_test",
      pulls: { findOrOpen: async () => 1 },
      signal: new AbortController().signal,
    });
    expect(res.leak).toBe(true);
    expect(res.note).toBe(LEAK_NOTE);
    expect(res.failed_step).toBe("model");
  }, T);

  test("a failing listDirs falls back to copyOut so valid archives still succeed [local]", async () => {
    const w = await world();
    const g = w.grant("build", { write: { "src/ok.ts": "export const ok = 1;\n" }, result: "done" });
    const { sandboxes: inner, config } = local(w);
    const listFailingSandboxes: Sandboxes = {
      async create(): Promise<Sandbox> {
        const s = await inner.create();
        return {
          work: s.work,
          job: s.job,
          path: s.path,
          home: s.home,
          copyIn: (from, to, keep) => s.copyIn(from, to, keep),
          copyOut: (from, to, keep, max) => s.copyOut(from, to, keep, max),
          exec: (argv, opts) => s.exec(argv, opts),
          listDirs: () => Promise.reject(new Error("ssh: more than 1048576 bytes of output")),
          destroy: () => s.destroy(),
        };
      },
    };
    const res = await runJob({
      grant: g,
      config,
      sandboxes: listFailingSandboxes,
      modelToken: "model-token-for-tests",
      promptRoot: w.factory,
      workDir: tempDir("job-"),
      gitUrl: w.origin,
      githubToken: () => "ghs_test",
      pulls: { findOrOpen: async () => 1 },
      signal: new AbortController().signal,
    });
    expect(res.failed_step).toBeNull();
    const sha = "pushed" in res ? res.pushed! : "";
    expect(execFileSync("git", ["-C", w.origin, "show", `${sha}:src/ok.ts`], { encoding: "utf8" })).toBe("export const ok = 1;\n");
  }, T);

  test("arbitrary subprocess error text in StepFailed is not persisted to log or note [local]", async () => {
    const w = await world();
    const g = w.grant("build", { write: { "src/a.ts": "changed\n" }, result: "done" });
    const { sandboxes: inner, config } = local(w);
    const logs: string[] = [];
    const freeformSandboxes: Sandboxes = {
      async create(): Promise<Sandbox> {
        const s = await inner.create();
        return {
          work: s.work,
          job: s.job,
          path: s.path,
          home: s.home,
          copyIn: (from, to, keep) => s.copyIn(from, to, keep),
          copyOut: () => Promise.reject(new Error("untrusted subprocess stderr: secret-path=/tmp/foo\nline2")),
          exec: (argv, opts) => s.exec(argv, opts),
          ...(s.listDirs ? { listDirs: (root: string, dirs: readonly string[]) => s.listDirs!(root, dirs) } : {}),
          destroy: () => s.destroy(),
        };
      },
    };
    const res = await runJob({
      grant: g,
      config,
      sandboxes: freeformSandboxes,
      modelToken: "model-token-for-tests",
      promptRoot: w.factory,
      workDir: tempDir("job-"),
      gitUrl: w.origin,
      githubToken: () => "ghs_test",
      pulls: { findOrOpen: async () => 1 },
      signal: new AbortController().signal,
      log: (m) => logs.push(m),
    });
    expect(res.failed_step).toBe("model");
    expect(logs.some((m) => m.includes("step failed: model: step error"))).toBe(true);
    expect(res.note).toContain("model: step error");
    const combined = `${res.note ?? ""}\n${logs.join("\n")}`;
    expect(combined).not.toContain("untrusted subprocess stderr");
    expect(combined).not.toContain("/tmp/foo");
  }, T);

  test("Lima archive size-limit error (ssh: output exceeds N bytes) is preserved in log and note [local]", async () => {
    const w = await world();
    const g = w.grant("build", { write: { "src/a.ts": "changed\n" }, result: "done" });
    const { sandboxes: inner, config } = local(w);
    const logs: string[] = [];
    const oversizedSandboxes: Sandboxes = {
      async create(): Promise<Sandbox> {
        const s = await inner.create();
        return {
          work: s.work,
          job: s.job,
          path: s.path,
          home: s.home,
          copyIn: (from, to, keep) => s.copyIn(from, to, keep),
          copyOut: () => Promise.reject(new Error("ssh: output exceeds 268435456 bytes")),
          exec: (argv, opts) => s.exec(argv, opts),
          ...(s.listDirs ? { listDirs: (root: string, dirs: readonly string[]) => s.listDirs!(root, dirs) } : {}),
          destroy: () => s.destroy(),
        };
      },
    };
    const res = await runJob({
      grant: g,
      config,
      sandboxes: oversizedSandboxes,
      modelToken: "model-token-for-tests",
      promptRoot: w.factory,
      workDir: tempDir("job-"),
      gitUrl: w.origin,
      githubToken: () => "ghs_test",
      pulls: { findOrOpen: async () => 1 },
      signal: new AbortController().signal,
      log: (m) => logs.push(m),
    });
    expect(res.failed_step).toBe("model");
    expect(logs.some((m) => m.includes("step failed: model: ssh: output exceeds 268435456 bytes"))).toBe(true);
    expect(res.note).toContain("model: ssh: output exceeds 268435456 bytes");
  }, T);

  test("known tar: errors with guest-provided archive text emit only fixed labels (never guest text) [local]", async () => {
    const w = await world();
    const g = w.grant("build", { write: { "src/a.ts": "changed\n" }, result: "done" });
    const { sandboxes: inner, config } = local(w);
    const logs: string[] = [];
    const tarSandboxes: Sandboxes = {
      async create(): Promise<Sandbox> {
        const s = await inner.create();
        return {
          work: s.work,
          job: s.job,
          path: s.path,
          home: s.home,
          copyIn: (from, to, keep) => s.copyIn(from, to, keep),
          copyOut: () => Promise.reject(new Error('tar: unsafe path "../../guest-injected-payload"')),
          exec: (argv, opts) => s.exec(argv, opts),
          ...(s.listDirs ? { listDirs: (root: string, dirs: readonly string[]) => s.listDirs!(root, dirs) } : {}),
          destroy: () => s.destroy(),
        };
      },
    };
    const res = await runJob({
      grant: g,
      config,
      sandboxes: tarSandboxes,
      modelToken: "model-token-for-tests",
      promptRoot: w.factory,
      workDir: tempDir("job-"),
      gitUrl: w.origin,
      githubToken: () => "ghs_test",
      pulls: { findOrOpen: async () => 1 },
      signal: new AbortController().signal,
      log: (m) => logs.push(m),
    });
    expect(res.failed_step).toBe("model");
    expect(logs.some((m) => m.includes("step failed: model: tar: unsafe path"))).toBe(true);
    expect(res.note).toMatch(/^model: tar: unsafe path\n\n/);
    const combined = `${res.note ?? ""}\n${logs.join("\n")}`;
    expect(combined).not.toContain("guest-injected-payload");
  }, T);
});
