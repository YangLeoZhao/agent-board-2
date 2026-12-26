// Runner end-to-end tests for leases, startup, Lima local-sandbox audit, copy-out, and #243/#203/#90 (see runner.test.ts).

import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import type { Config } from "../core/types.ts";
import { LEAK_NOTE } from "./account.ts";
import { runAgent } from "./agent.ts";
import { isWorkflowPushRefusal, LeaseLost, REVIEW_MAX, runJob, WORKFLOW_NOTE } from "./job.ts";
import { main, runOnce } from "./main.ts";
import { HttpServer } from "./server.ts";
import { STDOUT_KEEP, type Keep, type Sandbox, type Sandboxes } from "./sandbox.ts";
import { fileArchiveBound, LimaSandbox, MAX_ARCHIVE, tarOut, type RunCmd } from "./sandbox-lima.ts";
import { packTar, unpackTar, writeTree } from "./tar.ts";
import { FAKE_AGENT, FakeOs, git, LIMA_FAKE_AGENT, REPO, world, world as makeWorld, type World } from "./test/world.ts";
import { tempDir } from "../core/test/temp.ts";
import { BRANCH, commitOf, dies, FACTORY, jobDeps, LIMA, local, LOCAL_MARK, MESSAGE, nothingLeft, type Local, runLocal, show, T, waitFor, watched } from "./test/helpers.ts";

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
      log: (l) => void w.log.push(l),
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

  test("a heartbeat that fails is logged with its error, and the job runs on", async () => {
    const w = await world();
    w.failHeartbeats = true;
    const g = w.grant("build", { write: { "x.txt": "x\n" }, sleep_ms: 2500 }, { heartbeat_s: 1 });
    await w.run();
    expect(w.result.failed_step).toBeNull();
    const beats = w.log.filter((l) => l.startsWith(`runner: J${g.job}: heartbeat: `));
    expect(beats.length).toBeGreaterThan(0);
    // the error alone: no request body, no token
    expect(new Set(beats)).toEqual(new Set([`runner: J${g.job}: heartbeat: ServerHttpError: server heartbeat: 500`]));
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

  // A job whose lease is lost neither waits for a turn to start its machine nor goes on starting it.
  test("runJob gives create a signal that the job's own aborts [local]", async () => {
    const w = await world();
    const grant = w.grant("build", {});
    const { sandboxes: inner, config } = local(w);
    const given: (AbortSignal | undefined)[] = [];
    const sandboxes: Sandboxes = {
      create(signal) {
        given.push(signal);
        return inner.create(signal);
      },
    };
    const job = new AbortController();
    expect(await runJob(jobDeps(w, grant, { sandboxes, config }, job.signal))).toMatchObject({ failed_step: null });
    expect(given.length).toBeGreaterThan(0);
    for (const s of given) expect(s?.aborted).toBe(false);
    job.abort();
    for (const s of given) expect(s?.aborted).toBe(true);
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

  // A machine that does not start: the report carries the runner's one-line reason, never the error's own text.
  const url = "https://internal.example.com/owner/repo.git";
  const token = `ghp_${"Zq7".repeat(12)}`;
  const path = "/Users/someone/.lima/factory-image/disk.img";
  const unstarted: [string, string][] = [
    ["limactl start failed (exit 1)", "clone: limactl start failed (exit 1)"],
    [`could not reach ${url} with ${token} for ${path}`, "clone: step error"],
    [`the prepared Lima image is missing: ${path} (run runner/lima/build-image on the Mac)`, "clone: the prepared Lima image is missing"],
    ["the sandbox's network fence is not up: OUTPUT policy is unknown", "clone: the sandbox's network fence is not up"],
    [`a root command in the sandbox failed (exit 2): iptables -P OUTPUT DROP && cat ${path}`, "clone: a root command in the sandbox failed (exit 2)"],
  ];
  const noMachine = (w: World, message: string): Local => ({
    config: local(w).config,
    sandboxes: { create: () => Promise.reject(new Error(message)) },
  });
  for (const kind of ["build", "review"] as const) {
    test.each(unstarted.map(([message, note]) => [note, message]))(`clone: a ${kind} whose machine does not start is reported as %s [local]`, async (note, message) => {
      const w = await world();
      const grant = kind === "build"
        ? w.grant("build", { write: { "x.txt": "x\n" } })
        : w.grant("review", { job: { "review.json": "{}" } }, { head_at_lease: w.commit(BRANCH, { "src/a.ts": "x\n" }), pr_number: 57 });
      const result = await runJob(jobDeps(w, grant, noMachine(w, message), new AbortController().signal));
      expect(result).toMatchObject({ failed_step: "clone", note, usage: null, leak: false });
      const text = JSON.stringify(result);
      for (const secret of [url, "internal.example.com", token, path, "disk.img", "iptables", "OUTPUT policy", "build-image"]) {
        expect(text).not.toContain(secret);
      }
    }, T);
  }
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

  const RUNNER_TEST_FILES = ["runner.test.ts", "runner-account.test.ts", "runner-account-probe.test.ts", "runner-lease.test.ts"] as const;

  test("no test in runner.test.ts makes LocalSandboxes but through the helper, or hands a host path to dump_job", () => {
    const testSrcs = RUNNER_TEST_FILES.map((f) => readFileSync(new URL(`./${f}`, import.meta.url), "utf8"));
    const helperSrc = readFileSync(new URL("./test/helpers.ts", import.meta.url), "utf8");
    expect([...helperSrc.matchAll(/new LocalSandboxes\(/g)]).toHaveLength(1);
    for (const src of testSrcs) {
      expect([...src.matchAll(/new LocalSandboxes\(/g)]).toHaveLength(0);
      for (const m of src.matchAll(/dump_job:\s*\{[^}]*to:\s*([^},\s]+)/g)) {
        expect(m[1]).toMatch(/^"[^/]/);
      }
    }
  });

  // Each test or describe, from its start to the next's, with comments dropped.
  // This and the test above run in CI's step with RUNNER_SANDBOX=lima.
  test("a test that forces the local sandbox is marked, takes its config from the helper, and reads none itself", () => {
    const parts: string[] = [];
    for (const f of RUNNER_TEST_FILES) {
      const src = readFileSync(new URL(`./${f}`, import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
      const starts = [...src.matchAll(/^ *(?:test(?:\.each)?|describe)\(/gm)].map((m) => m.index);
      for (let i = 0; i < starts.length; i++) parts.push(src.slice(starts[i], starts[i + 1]));
    }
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
    expect(result).toMatchObject({ verdict: null, failed_step: "model", note: "model: review.json is invalid: the file is missing, not a regular file, too large, or could not be copied\n\nreviewed" });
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
        log: (l) => void logs.push(l),
        version: "a".repeat(40),
      }, new AbortController().signal);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    // The build has a base: sent once more without it, and that 400 is final.
    expect(reportCalls).toBe(2);
    expect(logs.filter((l) => l.includes("report refused with its base; sending it once more without"))).toHaveLength(1);
    expect(logs.some((l) => l.includes("report rejected (400: body does not have this call's fields); not retrying"))).toBe(true);
  }, T);

  // Runs one lease of `g` against a server whose /runner/report answers with
  // `answer` for each report it is sent; returns the reports and the log.
  const reportTo = async (w: World, g: ReturnType<World["grant"]>, answer: (result: Record<string, unknown>) => number) => {
    const { createServer } = await import("node:http");
    const reports: Record<string, unknown>[] = [];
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
        let body = "";
        req.on("data", (c: Buffer) => (body += c.toString()));
        req.on("end", () => {
          const result = (JSON.parse(body) as { result: Record<string, unknown> }).result;
          reports.push(result);
          const status = answer(result);
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(status === 200 ? { accepted: true } : { error: "body does not have this call's fields" }));
        });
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
        log: (l) => void logs.push(l),
        version: "a".repeat(40),
      }, new AbortController().signal);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    return { reports, logs };
  };

  test("a server from before base refuses a report with it and accepts it without: sent twice, accepted, logged once [local]", async () => {
    const w = await world();
    const g = w.grant("build", { write: { "x.txt": "hello\n" }, result: "ok" });
    const { reports, logs } = await reportTo(w, g, (r) => ("base" in r ? 400 : 200));
    expect(reports).toHaveLength(2);
    const [first, second] = reports as [Record<string, unknown>, Record<string, unknown>];
    expect(first).toMatchObject({ failed_step: null, base: w.main_sha });
    const { base: _base, ...rest } = first;
    expect(second).toStrictEqual(rest);
    expect(logs.filter((l) => l === `runner: J${g.job}: report refused with its base; sending it once more without`)).toHaveLength(1);
    expect(logs).toContain(`runner: J${g.job}: report accepted`);
  }, T);

  test("a failed build has no base: its report is sent once and a 400 is final [local]", async () => {
    const w = await world();
    const g = w.grant("build", { write: { "x.txt": "hello\n" }, result: "ok" });
    g.inputs.prompt.hash = "0".repeat(64);
    const { reports, logs } = await reportTo(w, g, () => 400);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ failed_step: "clone" });
    expect(reports[0]).not.toHaveProperty("base");
    expect(logs.some((l) => l.includes("report refused with its base"))).toBe(false);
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
