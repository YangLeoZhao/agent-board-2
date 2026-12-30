// The real world's outside commands, checked without running them: each one the scenarios
// would make on the Mac, against GitHub and launchd, is recorded and compared here.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, test } from "vitest";
import { checkDependencies, parseArgs } from "./main.ts";
import { LABEL as INSTALLED } from "../../runner/launchd.ts";
import { LABEL, PLIST, RealWorld, SANDBOX_REPO, checkDeployedRepo, checkRehearsalRepo } from "./real.ts";

const clone = mkdtempSync(join(tmpdir(), "real-test-"));
afterAll(() => rmSync(clone, { recursive: true, force: true }));
const calls: string[] = [];
const callOpts: ({ cwd?: string; input?: string; env?: NodeJS.ProcessEnv } | undefined)[] = [];
const w = new RealWorld({
  url: "https://factory.example", token: "fake-owner-token", repo: "YangLeoZhao/factory-sandbox", clone, checkout: "/checkout", configText: "{}",
  exec: (cmd, args, opts) => (calls.push([cmd, ...args].join(" ")), callOpts.push(opts), "abc"), log: () => {},
});

test("GitHub: a person's push, approval, close and merge, as Leo through gh and git", async () => {
  calls.length = 0;
  await w.push("factory/T3-1", { "a.txt": "a\n", "b.txt": null }, "a person's commit");
  expect(readFileSync(join(clone, "a.txt"), "utf8")).toBe("a\n");
  await w.approvePr(7, "c0ffee");
  await w.closePr(7);
  await w.updatePr(7, "c0ffee");
  await w.mergePr(7, "c0ffee");
  expect(calls).toEqual([
    `git -C ${clone} fetch -q origin +refs/heads/factory/T3-1:refs/remotes/origin/factory/T3-1`,
    `git -C ${clone} checkout -q -B factory/T3-1 origin/factory/T3-1`,
    `git -C ${clone} add -A`,
    `git -C ${clone} commit -q -m a person's commit`,
    `git -C ${clone} push -q origin HEAD:refs/heads/factory/T3-1`,
    `git -C ${clone} rev-parse HEAD`,
    "gh api -X POST repos/YangLeoZhao/factory-sandbox/pulls/7/reviews -f event=APPROVE -f commit_id=c0ffee",
    "gh api -X PATCH repos/YangLeoZhao/factory-sandbox/pulls/7 -f state=closed",
    "gh api -X PUT repos/YangLeoZhao/factory-sandbox/pulls/7/update-branch -f expected_head_sha=c0ffee",
    "gh api -X PUT repos/YangLeoZhao/factory-sandbox/pulls/7/merge -f merge_method=squash -f sha=c0ffee --jq .sha",
  ]);
});

test("the rehearsal does not start while the probes run in the same sandbox, and names what is stale (#207)", () => {
  const now = Date.parse("2026-12-17T12:00:00Z");
  const answers = (runs: unknown[], prs: unknown[]) => new RealWorld({
    url: "u", token: "t", repo: "YangLeoZhao/factory-sandbox", clone, checkout: "/checkout", configText: "{}", log: () => {},
    exec: (_cmd, args) => (calls.push(args.join(" ")), JSON.stringify(args.some((a) => a.includes("workflow_runs")) ? runs : prs)),
  });
  calls.length = 0;
  expect(answers([], []).probesRunning(now)).toEqual({ refuse: null, stale: null });
  expect(calls).toEqual([
    'api repos/YangLeoZhao/agent-board-2/actions/workflows/probes.yml/runs?per_page=20 --jq [.workflow_runs[] | select(.status != "completed") | {id, status, created_at, run_started_at, updated_at}]',
    'api repos/YangLeoZhao/factory-sandbox/pulls?state=open&per_page=100 --jq [.[] | select(.head.ref | startswith("probe/")) | {number, ref: .head.ref, updated_at}]',
  ]);
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const live = answers([{ id: 51, status: "in_progress", created_at: at(30), run_started_at: at(30) }], [{ number: 9, ref: "probe/x/04", updated_at: at(10) }]).probesRunning(now);
  expect(live.refuse).toBe(`e2e: the probes are running against the sandbox: run 51 (in progress since ${at(30)}; clear: gh run cancel 51 -R YangLeoZhao/agent-board-2); `
    + `#9 probe/x/04 (updated ${at(10)}; clear: gh api -X PATCH repos/YangLeoZhao/factory-sandbox/pulls/9 -f state=closed). Start the rehearsal once they end.`);
  // Queued behind another run for hours: not started, so live. Started 149 minutes ago (inside the timeout and margin): live.
  // Yesterday's run re-run now: its created_at is old, its attempt started a minute ago: live.
  for (const r of [{ id: 52, status: "queued", created_at: at(400) }, { id: 53, status: "in_progress", created_at: at(300), run_started_at: at(149) },
    { id: 49, status: "in_progress", created_at: at(1500), run_started_at: at(1) }]) {
    expect(answers([r], []).probesRunning(now).refuse, `run ${r.id}`).toMatch(new RegExp(`^e2e: the probes are running against the sandbox: run ${r.id} `));
  }
  // Started 4 hours ago and never finished, and a pull request a cancelled run left open a day ago: stale, not running.
  const old = answers([{ id: 50, status: "in_progress", created_at: at(240), run_started_at: at(240) }], [{ number: 8, ref: "probe/y/06", updated_at: at(1440) }]).probesRunning(now);
  expect(old.refuse).toBeNull();
  expect(old.stale).toMatch(/^e2e: left over from probes runs over 3 hours old, not counted as running: run 50 \(in progress since .*; clear: gh run cancel 50 .*; #8 probe\/y\/06 .*-f state=closed\)$/);
});

test("main's review rules are read as Leo, for the run's log (#207)", () => {
  calls.length = 0;
  expect(w.reviewRules()).toBe("classic abc; ruleset abc");
  expect(calls).toEqual([
    "gh api repos/YangLeoZhao/factory-sandbox/branches/main/protection/required_pull_request_reviews --jq {dismiss_stale_reviews, require_code_owner_reviews, require_last_push_approval, required_approving_review_count}",
    'gh api repos/YangLeoZhao/factory-sandbox/rules/branches/main --jq [.[] | select(.type == "pull_request") | .parameters]',
  ]);
  // Protected by a ruleset alone: classic review protection answers 404, and the rehearsal still starts.
  const rulesetOnly = new RealWorld({
    url: "u", token: "t", repo: "YangLeoZhao/factory-sandbox", clone, checkout: "/checkout", configText: "{}", log: () => {},
    exec: (_cmd, args) => {
      if (args.some((a) => a.includes("/protection/"))) throw new Error("Command failed: gh api (HTTP 404: Not Found)");
      return '[{"dismiss_stale_reviews_on_push":true}]';
    },
  });
  expect(rulesetOnly.reviewRules()).toBe('classic unread (Command failed: gh api (HTTP 404: Not Found)); ruleset [{"dismiss_stale_reviews_on_push":true}]');
});

test("the runner is killed and started as the job scripts/runner-service installs; the server is redeployed via deploy.sh (#232)", async () => {
  calls.length = 0;
  callOpts.length = 0;
  const prevTokenFile = process.env.FACTORY_TOKEN_FILE;
  const prevWait = process.env.DEPLOY_WAIT_S;
  process.env.FACTORY_TOKEN_FILE = "./owner-token";
  delete process.env.DEPLOY_WAIT_S;
  try {
    await w.killRunner();
    await w.startRunner();
    await w.restartServer();
    expect(w.checkoutCommit()).toBe("abc");
  } finally {
    if (prevTokenFile === undefined) delete process.env.FACTORY_TOKEN_FILE;
    else process.env.FACTORY_TOKEN_FILE = prevTokenFile;
    if (prevWait === undefined) delete process.env.DEPLOY_WAIT_S;
    else process.env.DEPLOY_WAIT_S = prevWait;
  }
  expect(LABEL).toBe(INSTALLED);
  expect(calls).toEqual([
    `sudo -n launchctl kill SIGKILL system/${LABEL}`,
    `sudo -n launchctl bootout system/${LABEL}`,
    `sudo -n launchctl bootstrap system ${PLIST}`,
    "bash scripts/deploy/deploy.sh deploy https://factory.example",
    "git -C /checkout rev-parse HEAD",
  ]);
  expect(callOpts[3]?.cwd).toBe("/checkout");
  expect(callOpts[3]?.env?.FACTORY_TOKEN_FILE).toBe(resolve("./owner-token"));
  expect(callOpts[3]?.env?.DEPLOY_WAIT_S).toBe("600");
});

test("the real model is given the words, and where its CI rule goes; nothing else of the scripted plan", () => {
  expect(w.body("Add a file.", { build: [{ write: { "e2e/a.txt": "a\n" }, ci: "fail" }] })).toBe(
    'Add a file.\n\n- Create `.e2e/ci/T<n>`, where <n> is this ticket\'s number (the first line of ../job/ticket.md reads "# T<n>: ..."), containing exactly the line `fail`.\n',
  );
  expect(w.body("Add a file.", { build: [{ write: { "e2e/a.txt": "a\n" } }] })).toBe("Add a file.\n\n");
  // A first build told to write another rule than the one asked for, which the last build writes (§6.6, #207).
  expect(w.body("Add a file.", { build: [{ write: { "e2e/a.txt": "a\n" }, ci: "fail" }, { ci: "pass" }] })).toBe(
    'Add a file.\n\n- Create `.e2e/ci/T<n>`, where <n> is this ticket\'s number (the first line of ../job/ticket.md reads "# T<n>: ..."), containing exactly the line `pass`.\n' +
      "- Builder: when the `cause` in ../job/context.json is `approve`, write `fail` in it instead. CI is expected to fail on that; the build after it, with cause `ci-failed`, writes `pass`.\n",
  );
});

test("the command line picks scenarios and rounds", () => {
  expect(parseArgs(["all", "--times", "3"])).toEqual({ ids: ["6.1", "6.2", "6.3", "6.4", "6.5", "6.6", "6.7", "6.8", "6.9"], times: 3 });
  expect(parseArgs(["6.1", "6.8"])).toEqual({ ids: ["6.1", "6.8"], times: 1 });
  expect(() => parseArgs(["6.10"])).toThrow("unknown: 6.10");
  expect(() => parseArgs(["all", "bogus"])).toThrow("unknown: bogus");
});

test("main.ts stops with one clear line when node_modules is missing (#188)", () => {
  const bare = mkdtempSync(join(tmpdir(), "e2e-bare-"));
  try {
    expect(checkDependencies(bare)).toBe("e2e: node_modules is missing; run `npm ci` first");
    mkdirSync(join(bare, "scripts"), { recursive: true });
    cpSync(new URL(".", import.meta.url).pathname, join(bare, "scripts", "e2e"), { recursive: true });
    const r = spawnSync(process.execPath, [join(bare, "scripts", "e2e", "main.ts")], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    const lines = r.stderr.trim().split("\n");
    expect(lines).toEqual(["e2e: node_modules is missing; run `npm ci` first"]);
  } finally {
    rmSync(bare, { recursive: true, force: true });
  }
});
// #237: the password is asked for once, on the terminal, and the credential kept fresh without a prompt until stopped.
test("sudo is asked for once and kept fresh with sudo -n -v until stopped, which leaves no timer", async () => {
  const seen: string[] = [];
  const logged: string[] = [];
  let fail = false;
  const s = new RealWorld({
    url: "u", token: "t", repo: SANDBOX_REPO, clone, checkout: "/checkout", configText: "{}", log: (l) => logged.push(l),
    exec: (cmd, args) => {
      seen.push([cmd, ...args].join(" "));
      if (fail) throw new Error("Command failed: sudo -n -v\nsudo: a password is required");
      return "";
    },
  });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const held = s.holdSudo(20);
  expect(seen).toEqual(["sudo -v"]);
  while (seen.length < 3) await sleep(10);
  expect(new Set(seen.slice(1))).toEqual(new Set(["sudo -n -v"]));
  fail = true;
  while (logged.length === 0) await sleep(10);
  await sleep(70);
  held.stop();
  expect(logged.filter((l) => l.includes("sudo: the credential was not kept fresh")).length).toBe(1);
  const n = seen.length;
  await sleep(70);
  expect(seen.length).toBe(n);
});

test("killRunner and startRunner fail fast with sudo -n when the credential has expired (#237)", async () => {
  const seen: string[] = [];
  const expired = new RealWorld({
    url: "u", token: "t", repo: SANDBOX_REPO, clone, checkout: "/checkout", configText: "{}", log: () => {},
    exec: (cmd, args) => {
      seen.push([cmd, ...args].join(" "));
      throw new Error("Command failed: sudo -n launchctl\nsudo: a password is required");
    },
  });
  await expect(expired.killRunner()).rejects.toThrow(/sudo: a password is required/);
  await expect(expired.startRunner()).rejects.toThrow(/sudo: a password is required/);
  expect(seen).toEqual([
    `sudo -n launchctl kill SIGKILL system/${LABEL}`,
    `sudo -n launchctl bootstrap system ${PLIST}`,
  ]);
});

test("the rehearsal refuses any repository except the sandbox (#240)", () => {
  expect(checkRehearsalRepo(SANDBOX_REPO)).toBeNull();
  const msg = checkRehearsalRepo("YangLeoZhao/agent-board-2");
  expect(msg).toBe(
    `e2e: refusing to run the rehearsal against YangLeoZhao/agent-board-2 (only ${SANDBOX_REPO} is allowed); the rehearsal is retired until a sandbox deployment exists again`,
  );
  expect(() => new RealWorld({
    url: "https://factory.example", token: "t", repo: "YangLeoZhao/agent-board-2", clone, checkout: "/checkout", configText: "{}", log: () => {},
  })).toThrow(msg!);
  // Running main.ts against the deployed factory.deploy.json (now pointing at agent-board-2) exits 1 with the refusal.
  const r = spawnSync(process.execPath, [new URL("./main.ts", import.meta.url).pathname], { encoding: "utf8" });
  expect(r.status).toBe(1);
  expect(r.stdout).toBe("");
  expect(r.stderr.trim()).toBe(msg);
});

test("the rehearsal fails closed if GET /factory reports a non-sandbox repo or cannot be verified (#240)", async () => {
  expect(await checkDeployedRepo({ info: async () => ({ repo: SANDBOX_REPO, commit: "abc" }) })).toEqual({ refuse: null, commit: "abc" });
  expect((await checkDeployedRepo({ info: async () => ({ repo: "YangLeoZhao/agent-board-2", commit: "abc" }) })).refuse)
    .toMatch(/refusing to run the rehearsal against YangLeoZhao\/agent-board-2/);
  expect((await checkDeployedRepo({ info: async () => ({ repo: null, commit: "abc" }) })).refuse)
    .toMatch(/GET \/factory did not report a repo/);
  expect((await checkDeployedRepo({ info: async () => { throw new Error("GET /factory: 500"); } })).refuse)
    .toMatch(/could not verify the Worker's repo from GET \/factory/);

  // A sandbox checkout pointed at a cutover Worker at FACTORY_URL refuses after GET /factory with no mutations.
  const seen: string[] = [];
  const srv = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ repo: "YangLeoZhao/agent-board-2", commit: "abc" }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as AddressInfo).port;
  const fakeRoot = mkdtempSync(join(tmpdir(), "e2e-sandbox-checkout-"));
  const repoRoot = resolve(new URL("../..", import.meta.url).pathname);
  try {
    symlinkSync(join(repoRoot, "node_modules"), join(fakeRoot, "node_modules"));
    symlinkSync(join(repoRoot, "core"), join(fakeRoot, "core"));
    symlinkSync(join(repoRoot, "server"), join(fakeRoot, "server"));
    mkdirSync(join(fakeRoot, "scripts"), { recursive: true });
    cpSync(join(repoRoot, "scripts", "e2e"), join(fakeRoot, "scripts", "e2e"), { recursive: true });
    writeFileSync(join(fakeRoot, "factory.deploy.json"), JSON.stringify({ repo: { name: SANDBOX_REPO } }));
    const tok = join(fakeRoot, "owner-token");
    writeFileSync(tok, "fake-owner-token\n");
    const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done, fail) => {
      const child = spawn(process.execPath, [join(fakeRoot, "scripts", "e2e", "main.ts")], {
        env: {
          ...process.env,
          HOME: fakeRoot,
          FACTORY_URL: `http://127.0.0.1:${port}`,
          FACTORY_TOKEN_FILE: tok,
          E2E_SANDBOX_CLONE: fakeRoot,
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
      child.on("error", fail);
      child.on("close", (status) => done({ status, stdout, stderr }));
    });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toMatch(/refusing to run the rehearsal against YangLeoZhao\/agent-board-2/);
    expect(seen).toEqual(["GET /factory"]);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    rmSync(fakeRoot, { recursive: true, force: true });
  }
});
