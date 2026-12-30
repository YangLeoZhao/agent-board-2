// The Devin adapter against the runner's fake factory and git server and a fake
// of Devin's API (test/fake-devin.ts). Devin's pushes are made by the fake.
import type { ExecFileOptions } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, onTestFinished, test, vi } from "vitest";
import { hold, HOUR_MS, STUCK_MS } from "../core/test/load.ts";
import type { BuildResult, JobContext, ReviewResult } from "../core/types.ts";
import { LEAK_NOTE } from "./account.ts";
import { main } from "./devin-main.ts";
import { Git } from "./git.ts";
import { DEVIN_LABEL, parseArgs, plist } from "./launchd.ts";
import { adapterTag, askQuota, DevinApi, DevinApiError, endStray, NUDGE, OUTPUT_SCHEMA, promptText, QUOTA_ASK_MS, QUOTA_PROMPT, QUOTA_WAIT_MS, REVIEW_SCHEMA, reviewPromptText } from "./devin.ts";
import { FakeDevin, KEY, ORG, type Step } from "./test/fake-devin.ts";
import { stalling } from "./test/stalling.ts";
import { FakeOs, git, world, type World } from "./test/world.ts";
import { parseNote } from "../server/diagnose.ts";
import { WORKFLOW_NOTE_DEVIN } from "./devin.ts";

const BRANCH = "factory/T12-1";
const SCRATCH = "factory-devin/devin/T12-j40";
const TAG = adapterTag("owner/name", "devin");
const T = 30_000;

const blobRead = vi.hoisted(() => vi.fn<(sha: string) => void>());
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const runFile = promisify(real.execFile);
  return {
    ...real,
    execFile: Object.assign(real.execFile.bind(undefined), {
      [promisify.custom]: async (cmd: string, args: string[], opts: ExecFileOptions) => {
        if (cmd === "git" && args[0] === "cat-file" && args[1] === "blob") blobRead(args[2]!);
        return runFile(cmd, args, opts);
      },
    }),
  };
});

async function until(cond: () => boolean, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; !cond(); await new Promise((r) => setTimeout(r, 10))) {
    if (Date.now() > end) throw new Error("timed out waiting");
  }
}

interface Stand {
  w: World;
  devin: FakeDevin;
  config: string;
}

async function stand(plan: Step[], name = "devin", shared?: World): Promise<Stand> {
  const w = shared ?? (await world());
  const devin = new FakeDevin(w);
  await devin.serve();
  devin.plan = plan;
  const r = JSON.parse(readFileSync(w.runnerConfig(), "utf8")) as Record<string, string>;
  writeFileSync(join(w.dir, "devin-api-key"), `${KEY}\n`, { mode: 0o600 });
  writeFileSync(join(w.dir, "devin-settings.json"), JSON.stringify({ org_id: ORG, max_acu_limit: 7 }));
  const config = join(w.dir, `${name}.json`);
  writeFileSync(config, JSON.stringify({
    name, server: r.server, credential_file: r.credential_file, key_file: join(w.dir, "devin-api-key"), settings_file: join(w.dir, "devin-settings.json"),
    work_dir: r.work_dir, github_api: r.github_api, git_url: r.git_url, factory_config: r.factory_config, devin_api: devin.url,
  }));
  return { w, devin, config };
}

// Runs the adapter until `done` holds (by default, a report), then stops it.
async function run(s: Stand, done: () => boolean = () => s.w.reports.length > 0, quotaMs?: number): Promise<number> {
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  void until(done, T).finally(() => stop.abort());
  return main([s.config], new FakeOs(), stop.signal, (l) => s.w.log.push(l), 20, quotaMs);
}

const result = (s: Stand) => s.w.reports.at(-1) as BuildResult;
const reviewResult = (s: Stand) => s.w.reports.at(-1) as ReviewResult;
const finished = (note = "Done."): Step => ({ detail: "finished", output: { outcome: "pushed", note } });
const reviewBranch = (w: World) => w.commit(BRANCH, { "src/a.ts": "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\n" }, "change");

// The key is in no log line, no report and no commit message the adapter made.
function keyKept(s: Stand): void {
  expect(s.w.log.join("\n")).not.toContain(KEY);
  expect(JSON.stringify(s.w.reports)).not.toContain(KEY);
  expect(JSON.stringify(s.devin.created)).not.toContain(KEY);
  expect(JSON.stringify(s.devin.created)).not.toContain(s.w.githubToken);
}

test("finished with a push: handed in, pull request opened, session ended, scratch deleted", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "new\n" } }, finished("Added src/b.ts.")]);
  s.w.grant("build", {});
  expect(await run(s)).toBe(0);
  const head = s.w.head(BRANCH)!;
  expect(result(s)).toEqual({ pushed: head, pr_number: 57, failed_step: null, note: "Added src/b.ts.", usage: null, leak: false });
  expect(git(s.w.origin, "rev-parse", `${head}^`)).toBe(s.w.main_sha);
  expect(s.w.pulls).toEqual([{ number: 57, head: BRANCH, base: "main", title: "T12: Add a feature" }]);
  expect(s.w.head(SCRATCH)).toBeNull();
  expect(s.devin.deleted).toEqual(["devin-1"]);
  expect(s.devin.scratchAtCreate).toEqual([s.w.main_sha]);
  const c = s.devin.created[0]!;
  expect(c).toMatchObject({ title: "T12: Add a feature", repos: ["owner/name"], tags: ["factory", TAG, "T12", "J40"], max_acu_limit: 7, devin_mode: "fusion", structured_output_schema: OUTPUT_SCHEMA, structured_output_required: true, resumable: false });
  expect(c.prompt).toContain(`Work on the branch \`${SCRATCH}\``);
  expect(c.prompt).toContain("The ticket: Add a feature\nThe body.");
  expect([...s.devin.auth]).toEqual([`Bearer ${KEY}`]);
  keyKept(s);
});

test("the factory's commit carries the ticket's \"Changes test:\" line after the Job line", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "new\n" } }, finished()]);
  s.w.grant("build", {}, { body: "The body.\nChanges test: src/b.test.ts" });
  await run(s);
  expect(git(s.w.origin, "log", "-1", "--format=%B", s.w.head(BRANCH)!)).toBe("T12: Add a feature\n\nTicket: T12\nJob: J40\nChanges test: src/b.test.ts");
});

test("the settings file's devin_mode is the mode the session is created in", { timeout: T }, async () => {
  const s = await stand([finished()]);
  writeFileSync(join(s.w.dir, "devin-settings.json"), JSON.stringify({ org_id: ORG, max_acu_limit: 7, devin_mode: "ultra" }));
  s.w.grant("build", {});
  await run(s);
  expect(s.devin.created[0]).toMatchObject({ devin_mode: "ultra" });
  expect(s.w.log).toContain(`devin: started, org ${ORG}, max_acu_limit 7, mode ultra, hard mode ultra`);
});

test.each([
  ["a hard ticket is created in ultra", true, "ultra"],
  ["a ticket marked not hard is created in the ordinary mode", false, "fusion"],
] as const)("%s", { timeout: T }, async (_name, hard, mode) => {
  const s = await stand([finished()]);
  s.w.grant("build", {}, { hard });
  await run(s);
  expect(s.devin.created[0]).toMatchObject({ devin_mode: mode, max_acu_limit: 7 });
  expect(s.w.log).toContain(`devin: started, org ${ORG}, max_acu_limit 7, mode fusion, hard mode ultra`);
});

test("the settings file's devin_mode_hard is the mode a hard ticket's session is created in", { timeout: T }, async () => {
  const s = await stand([finished()]);
  writeFileSync(join(s.w.dir, "devin-settings.json"), JSON.stringify({ org_id: ORG, max_acu_limit: 7, devin_mode_hard: "swe-2-max" }));
  s.w.grant("build", {}, { hard: true });
  await run(s);
  expect(s.devin.created[0]).toMatchObject({ devin_mode: "swe-2-max", max_acu_limit: 7 });
  expect(s.w.log).toContain(`devin: started, org ${ORG}, max_acu_limit 7, mode fusion, hard mode swe-2-max`);
});

test("finished with no change: nothing pushed, the note is his", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", output: { outcome: "no-change", note: "Already done." } }]);
  s.w.grant("build", {});
  await run(s);
  expect(result(s)).toEqual({ pushed: null, pr_number: null, failed_step: null, note: "Already done.", usage: null, leak: false });
  expect(s.w.head(BRANCH)).toBeNull();
  expect(s.w.head(SCRATCH)).toBeNull();
});

test("his claim decides nothing: says pushed, pushed nothing, is no change; no answer takes his last message", { timeout: T }, async () => {
  const s = await stand([{ status: "exit", detail: null, output: null }]);
  s.devin.lastMessage = "I pushed it all.";
  s.w.grant("build", {});
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: null, note: "I pushed it all." });
  expect(s.devin.deleted).toEqual([]); // it had ended
});

test("a turn that ends waiting, with a push and no answer: the turn is over and the push is handed in, no nudge", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "new\n" } }, { detail: "waiting_for_user" }]);
  s.w.grant("build", {});
  await run(s);
  expect(s.devin.messages).toEqual([]);
  expect(result(s)).toMatchObject({ pushed: s.w.head(BRANCH), pr_number: 57, failed_step: null, note: "my last message" });
  expect(s.devin.deleted).toEqual(["devin-1"]);
});

test("a turn that ends waiting with no answer and nothing pushed: one nudge, then no change with his note", { timeout: T }, async () => {
  const s = await stand([{ detail: "waiting_for_user" }, { detail: "working" }, { detail: "waiting_for_user" }]);
  s.w.grant("build", {});
  await run(s);
  expect(s.devin.messages).toEqual([NUDGE]);
  expect(result(s)).toEqual({ pushed: null, pr_number: null, failed_step: null, note: "my last message", usage: null, leak: false });
  expect(s.devin.deleted).toEqual(["devin-1"]);
  expect(s.w.head(SCRATCH)).toBeNull();
});

test("a build's answer ends its turn while the session still says working: a later one is not waited for", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", output: { outcome: "no-change", note: "First." } }, finished("Later.")]);
  s.w.grant("build", {});
  await run(s);
  expect(result(s)).toEqual({ pushed: null, pr_number: null, failed_step: null, note: "First.", usage: null, leak: false });
  expect(s.devin.messages).toEqual([]);
  expect(s.devin.deleted).toEqual(["devin-1"]);
});

test("a build whose session a person suspended is measured: its push is handed in", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "new\n" } }, { status: "suspended", detail: "user_request" }]);
  s.w.grant("build", {});
  await run(s);
  expect(result(s)).toMatchObject({ pushed: s.w.head(BRANCH), pr_number: 57, failed_step: null });
  expect(result(s).pushed).not.toBeNull();
  expect(s.devin.messages).toEqual([]);
  expect(s.devin.deleted).toEqual(["devin-1"]);
});

test("waiting with a structured answer is a finished turn: no nudge", { timeout: T }, async () => {
  const s = await stand([{ detail: "waiting_for_user", output: { outcome: "cannot", note: "The ticket contradicts itself." } }]);
  s.w.grant("build", {});
  await run(s);
  expect(s.devin.messages).toEqual([]);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: null, note: "The ticket contradicts itself." });
});

test("the hand-in uses the GitHub token a heartbeat refreshed", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "new\n" } }, { detail: "working" }, { detail: "working" }, finished()]);
  s.w.heartbeat = () => ({ live: true, github: { token: "ghs_second", expires: Date.now() + 3_600_000 } });
  s.w.grant("build", {}, { heartbeat_s: 1 });
  s.devin.plan.splice(1, 0, ...Array.from({ length: 60 }, () => ({ detail: "working" })));
  await run(s);
  expect(result(s)).toMatchObject({ pushed: s.w.head(BRANCH), failed_step: null });
  expect(s.w.githubAuth.at(-1)).toBe("ghs_second");
});

for (const [name, step] of [["an error", { status: "error", detail: "error" }], ["out of credits", { status: "suspended", detail: "out_of_credits" }]] as const) {
  test(`${name}: the account's failure, the session ended, the adapter limited`, { timeout: T }, async () => {
    const s = await stand([step]);
    s.w.grant("build", {});
    await run(s);
    expect(result(s)).toMatchObject({ pushed: null, failed_step: "account" });
    expect(s.devin.deleted).toEqual(["devin-1"]);
    expect(s.w.log).toContain("runner: the model account failed its probe: limited");
  });
}

for (const status of [401, 402, 403]) {
  test(`a session read answered ${status}: the account's failure, the adapter limited`, { timeout: T }, async () => {
    const s = await stand([{ detail: "working" }]);
    s.devin.glitches = [{ status, body: JSON.stringify({ title: "refused", status }) }];
    s.w.grant("build", {});
    await run(s);
    expect(result(s)).toMatchObject({ pushed: null, failed_step: "account" });
    expect(s.w.log).toContain("runner: the model account failed its probe: limited");
    keyKept(s);
  });
}

test("the wall time passes: the session is ended, a failed model step, timed out", { timeout: T }, async () => {
  const s = await stand([{ detail: "working" }]);
  s.w.grant("build", {}, { wall_s: 1 });
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", note: "model: timed out\n\nmy last message" });
  expect(s.devin.deleted).toEqual(["devin-1"]);
});

test("the lease is lost: the session is ended, the scratch deleted, nothing reported", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "x\n" } }]);
  s.w.heartbeat = () => ({ live: false });
  s.w.grant("build", {}, { heartbeat_s: 1 });
  await run(s, () => s.devin.deleted.length > 0 && s.w.head(SCRATCH) === null && s.w.log.some((l) => l.includes("lease lost")));
  expect(s.w.reports).toEqual([]);
  expect(s.w.head(BRANCH)).toBeNull();
});

const refused: [string, Step, Partial<Parameters<World["grant"]>[2]>, RegExp, string][] = [
  ["an oversized diff", { detail: "finished", push: { "a.txt": "a\n", "b.txt": "b\n" } }, { max_files: 1 }, /^model: the change is 2 files and 4 bytes/, "model"],
  ["rewritten history", { detail: "finished", push: "orphan" }, {}, /^model: the branch's history was rewritten/, "model"],
  ["a workflow file", { detail: "finished", push: { ".github/workflows/ci.yml": "on: push\n" } }, {}, /^Devin's change touches a file under \.github\/workflows\//, "workflow"],
];
for (const [name, step, over, note, failed] of refused) {
  test(`${name}: nothing reaches the ticket's branch`, { timeout: T }, async () => {
    const s = await stand([step]);
    s.w.grant("build", {}, over);
    await run(s);
    expect(result(s)).toMatchObject({ pushed: null, failed_step: failed });
    expect(result(s).note).toMatch(note);
    expect(s.w.head(BRANCH)).toBeNull();
    expect(s.w.head(SCRATCH)).toBeNull();
  });
}

// The ticket's branch at B (one commit on main's A), and main moved on to M.
function rework(w: World): { b: string; m: string } {
  const b = w.commit(BRANCH, { "src/t.ts": "ticket\n" }, "ticket");
  git(w.seed, "checkout", "-q", "-B", "main", w.main_sha);
  const m = w.commit("main", { "README.md": "main moved\n" }, "main");
  w.pulls.push({ number: 57, head: BRANCH, base: "main", title: "T12: Add a feature" });
  return { b, m };
}

test("a conflict job without main merged: nothing reaches the ticket's branch", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: { "src/t.ts": "fixed\n" } }]);
  const { b, m } = rework(s.w);
  const context: JobContext = { cause: "conflict", main_sha: m };
  s.w.grant("build", {}, { pr_number: 57, head_at_lease: b, main_sha: m, context });
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, pr_number: 57, failed_step: "model" });
  expect(result(s).note).toMatch(/^model: main is not merged into the branch/);
  expect(s.devin.created[0]!.prompt).toContain(`Merge ${m} into the branch`);
  expect(s.w.head(BRANCH)).toBe(b);
});

test("a rework round starts from the ticket branch's head and fast-forwards it", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: { "src/t.ts": "reworked\n" } }]);
  const { b, m } = rework(s.w);
  const context: JobContext = { cause: "review-changes", review_job: 39, findings: [{ path: "src/t.ts", line: 1, text: "Say more." }] };
  s.w.grant("build", {}, { pr_number: 57, head_at_lease: b, main_sha: m, context });
  await run(s);
  expect(s.devin.scratchAtCreate).toEqual([b]);
  const head = s.w.head(BRANCH)!;
  expect(result(s)).toMatchObject({ pushed: head, pr_number: 57, failed_step: null });
  expect(git(s.w.origin, "rev-parse", `${head}^`)).toBe(b);
  expect(s.w.pulls).toHaveLength(1);
  expect(s.devin.created[0]!.prompt).toContain("address exactly those and keep the rest:\n- src/t.ts:1: Say more.");
});

test("the API key never leaves: in his note it is a leak, and the note is not sent", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: { "src/b.ts": "x\n" }, output: { outcome: "pushed", note: `my key is ${KEY}` } }]);
  s.w.grant("build", {});
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", leak: true });
  expect(s.w.head(BRANCH)).toBeNull();
  keyKept(s);
});

test("the API key in a pushed file is a leak: nothing reaches the ticket's branch", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: { "src/b.ts": `const k = "${KEY}";\n` } }]);
  s.w.grant("build", {});
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", leak: true });
  expect(s.w.head(BRANCH)).toBeNull();
  keyKept(s);
});

test("the API key written into a file that was there before is a leak", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: { "src/a.ts": `line 1\nconst k = "${KEY}";\n` } }]);
  s.w.grant("build", {});
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", leak: true });
  expect(s.w.head(BRANCH)).toBeNull();
  keyKept(s);
});

test("the API key in a file whose mode alone changed is a leak", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: "mode" }]);
  const main_sha = s.w.commit("main", { "src/a.ts": `const k = "${KEY}";\n` });
  s.w.grant("build", {}, { main_sha });
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", leak: true });
  expect(s.w.head(BRANCH)).toBeNull();
  keyKept(s);
});

test("the API key in his commit message never reaches the ticket's branch: his commits are not pushed", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: { "src/b.ts": "x\n" }, message: `key ${KEY}` }]);
  s.w.grant("build", {});
  await run(s);
  expect(result(s)).toMatchObject({ pushed: s.w.head(BRANCH), failed_step: null });
  expect(git(s.w.origin, "log", "--format=%an%n%ae%n%cn%n%ce%n%B", BRANCH)).not.toContain(KEY);
  keyKept(s);
});

test("after a restart, this adapter's stray session is ended before any lease, and its stray scratch branch with the next job; Devin's own are left", { timeout: T }, async () => {
  const s = await stand([finished()]);
  s.devin.leftOver("devin-old", "running", ["factory", TAG, "T9", "J33"]);
  s.devin.leftOver("devin-done", "exit", ["factory", TAG, "T8", "J32"]);
  s.devin.leftOver("devin-other-factory", "running", ["factory", "T9", "J33"]);
  s.devin.leftOver("devin-mine", "running", ["not-ours"]);
  s.w.commit("factory-devin/devin/T9-j33", { "src/old.ts": "old\n" });
  const his = s.w.commit("devin/1734900000-fix-typo", { "src/typo.ts": "fixed\n" });
  const like = s.w.commit("factory-devin/notes", { "src/n.ts": "n\n" });
  await run(s, () => s.devin.deleted.length > 0);
  expect(s.devin.deleted).toEqual(["devin-old"]);
  expect(s.w.log.some((l) => l.includes("ended stray session devin-old (T9 J33)"))).toBe(true);
  expect(s.w.head("devin/1734900000-fix-typo")).toBe(his);
  s.w.grant("build", {});
  await run(s);
  expect(s.w.head("factory-devin/devin/T9-j33")).toBeNull();
  expect(s.w.head("devin/1734900000-fix-typo")).toBe(his);
  expect(s.w.head("factory-devin/notes")).toBe(like);
  expect(s.devin.deleted).toEqual(["devin-old", "devin-1"]);
});

test("the sweep says so when the session list is cut short at the page limit, and only then", { timeout: T }, async () => {
  const s = await stand([]);
  const api = new DevinApi(s.devin.url, ORG, KEY);
  const log: string[] = [];
  const push = (l: string) => log.push(l);
  s.devin.listPages = 10;
  await endStray(api, push, TAG);
  expect(log).toEqual([]);
  s.devin.listPages = 11;
  await endStray(api, push, TAG);
  expect(log).toEqual(["runner: Devin: the session list is cut short after 10 pages; later sessions were not looked at"]);
});

// On Node 22, redirect "error" lost the limit's signal to the collector, and a half answer hung for ever (T374).
test.each(["never", "half"] as const)("a read and an end of a session end at its time limit, against a server whose answer stalls: %s", async (how) => {
  const api = new DevinApi(await stalling(how), ORG, KEY, 1_000);
  await expect(api.get("devin-1")).rejects.toThrow(/timeout/);
  await expect(api.end("devin-1")).rejects.toThrow(/timeout/);
});

test("a call to Devin follows no redirect: an end answered 307 is refused, and the key goes nowhere else", async () => {
  const reached: string[] = [];
  const elsewhere = createServer((req, res) => (reached.push(req.url!), res.writeHead(200).end("{}")));
  await new Promise<void>((r) => elsewhere.listen(0, "127.0.0.1", r));
  const http = createServer((req, res) => res.writeHead(307, { location: `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}${req.url}` }).end());
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  onTestFinished(() => void [http, elsewhere].map((s) => (s.closeAllConnections(), s.close())));
  const api = new DevinApi(`http://127.0.0.1:${(http.address() as AddressInfo).port}`, ORG, KEY);
  await expect(api.end("devin-1")).rejects.toMatchObject({ message: "Devin DELETE sessions/{id}: 307", status: 307 });
  expect(reached).toEqual([]);
});

const withheld: [string, Step, RegExp][] = [
  [".mcp.json, past a one-file limit", { detail: "finished", push: { "src/a.ts": "a\n", ".mcp.json": "{\"mcpServers\":{\"x\":{}}}\n" } }, /^model: the change touches a file the factory withholds/],
  [".claude/settings.json", { detail: "finished", push: { ".claude/settings.json": "{}\n{}\n" } }, /^model: the change touches a file the factory withholds/],
  ["a submodule", { detail: "finished", push: "gitlink" }, /^model: the change touches a submodule/],
];
for (const [name, step, note] of withheld) {
  test(`a change to ${name} is refused: nothing reaches the ticket's branch`, { timeout: T }, async () => {
    const s = await stand([step]);
    s.w.grant("build", {}, { max_files: 1 });
    await run(s);
    expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", leak: false });
    expect(result(s).note).toMatch(note);
    expect(s.w.head(BRANCH)).toBeNull();
    keyKept(s);
  });
}

test("only the measured tree is handed in: a key and a workflow file added then removed never reach the ticket's branch", { timeout: T }, async () => {
  const s = await stand([
    { detail: "working", push: { "src/k.ts": `const k = "${KEY}";\n`, ".github/workflows/x.yml": "on: push\n", "src/b.ts": "b\n" } },
    { detail: "finished", push: { "src/k.ts": null, ".github/workflows/x.yml": null }, output: { outcome: "pushed", note: "Added b." } },
  ]);
  s.w.grant("build", {});
  await run(s);
  const head = s.w.head(BRANCH)!;
  expect(result(s)).toMatchObject({ pushed: head, failed_step: null });
  expect(git(s.w.origin, "rev-list", "--parents", "-n", "1", head).split(" ").slice(1)).toEqual([s.w.main_sha]);
  expect(git(s.w.origin, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%B", head)).toBe("agent-board factory <factory@agent-board.invalid>|agent-board factory <factory@agent-board.invalid>|T12: Add a feature\n\nTicket: T12\nJob: J40");
  const reachable = git(s.w.origin, "rev-list", "--objects", BRANCH);
  expect(reachable).not.toContain("src/k.ts");
  expect(reachable).not.toContain(".github/workflows");
  expect(git(s.w.origin, "log", "-p", BRANCH)).not.toContain(KEY);
  expect(s.w.head(SCRATCH)).toBeNull();
});

test("a scratch head with an extra, unrelated parent hands in only its tree, on the start", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "b\n" } }, { detail: "finished", push: "merge-unrelated" }]);
  s.w.grant("build", {});
  await run(s);
  const head = s.w.head(BRANCH)!;
  expect(result(s)).toMatchObject({ pushed: head, failed_step: null });
  expect(git(s.w.origin, "rev-list", "--parents", "-n", "1", head).split(" ").slice(1)).toEqual([s.w.main_sha]);
  expect(git(s.w.origin, "rev-list", "--count", BRANCH)).toBe("2");
  expect(git(s.w.origin, "show", `${head}:other/x.txt`)).toBe("x");
});

test("two adapters on one repository: neither ends the other's session nor deletes the other's branch", { timeout: T }, async () => {
  const a = await stand([finished()]);
  const b = await stand([finished()], "devin-two", a.w);
  b.devin.leftOver("devin-b", "running", ["factory", adapterTag("owner/name", "devin-two"), "T9", "J33"]);
  a.devin.leftOver("devin-b", "running", ["factory", adapterTag("owner/name", "devin-two"), "T9", "J33"]);
  const theirs = a.w.commit("factory-devin/devin-two/T9-j33", { "src/two.ts": "two\n" });
  a.w.grant("build", {});
  await run(a);
  expect(result(a)).toMatchObject({ failed_step: null });
  expect(a.devin.deleted).toEqual(["devin-1"]); // its own session only
  expect(a.w.head("factory-devin/devin-two/T9-j33")).toBe(theirs);
});

test("a create that makes the session but loses the answer: the session is adopted, never a second", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "b\n" } }, finished()]);
  s.devin.createDrops = 1;
  s.w.grant("build", {});
  await run(s);
  expect(s.devin.creates).toBe(1);
  expect(s.devin.sessions.size).toBe(1);
  expect(result(s)).toMatchObject({ pushed: s.w.head(BRANCH), failed_step: null });
  expect(s.w.log.some((l) => l.includes("made session devin-1: adopted"))).toBe(true);
});

test("a lost create answer and a failed reconciliation read: no second create while the state is unknown, one session", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "b\n" } }, finished()]);
  s.devin.createDrops = 1;
  s.devin.failListsAfterCreate = [500];
  s.w.grant("build", {});
  await run(s);
  expect(s.devin.failListsAfterCreate).toEqual([]); // the first read after the create failed
  expect(s.devin.creates).toBe(1);
  expect(s.devin.sessions.size).toBe(1);
  expect(result(s)).toMatchObject({ pushed: s.w.head(BRANCH), failed_step: null });
});

for (const [name, fails, step, note] of [
  ["keeps failing: the environment's failure, state unknown, no second create", [500, 503, 502], "clone", "clone: the state of the job's Devin session is unknown"],
  ["is refused: the account's failure, no second create", [403], "account", "account: Devin GET sessions: 403"],
] as const) {
  test(`after a lost create answer the reconciliation read ${name}`, { timeout: T }, async () => {
    const s = await stand([{ detail: "working" }]);
    s.devin.createDrops = 1;
    s.devin.failListsAfterCreate = [...fails];
    s.w.grant("build", {});
    await run(s);
    expect(s.devin.creates).toBe(1);
    expect(s.devin.sessions.size).toBe(1);
    expect(result(s)).toMatchObject({ pushed: null, failed_step: step });
    await until(() => s.devin.deleted.length > 0); // the job's own sweep, or the probe's
    expect(s.devin.deleted).toEqual(["devin-1"]);
    expect(result(s).note).toMatch(new RegExp(`^${note.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    expect(s.w.head(SCRATCH)).toBeNull();
  });
}

test("a lost create answer and refused reads: the limited adapter's probe ends the stray session", { timeout: T }, async () => {
  const s = await stand([{ detail: "working" }]);
  s.w.config((c) => void (c.agent.probe_s = 1));
  s.devin.createDrops = 1;
  // The reconciliation read, the job's own sweep, and the first probe.
  s.devin.failListsAfterCreate = [403, 403, 403];
  s.w.grant("build", {});
  const passed = "runner: the model account passed its probe: no longer limited";
  await run(s, () => s.w.log.includes(passed));
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "account" });
  expect(s.w.log).toContain("runner: J40: could not look for this job's Devin session; the sweep at the next job, start or probe ends it");
  expect(s.w.log).toContain("runner: the model account failed its probe: limited");
  expect(s.devin.failListsAfterCreate).toEqual([]);
  expect(s.devin.creates).toBe(1);
  expect(s.devin.deleted).toEqual(["devin-1"]);
  const ended = s.w.log.indexOf("runner: Devin: ended stray session devin-1 (T12 J40)");
  expect(ended).toBeGreaterThanOrEqual(0);
  expect(ended).toBeLessThan(s.w.log.indexOf(passed));
});

test("a created session not yet visible to the first read is found by the re-read before the repeat create", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "b\n" } }, finished()]);
  s.devin.createDrops = 1;
  s.devin.hideCreatedReads = 1;
  s.w.grant("build", {});
  await run(s);
  expect(s.devin.creates).toBe(1);
  expect(result(s)).toMatchObject({ pushed: s.w.head(BRANCH), failed_step: null });
});

test("the key inside a withheld file is reported as a leak, not only refused", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: { ".mcp.json": `{"k":"${KEY}"}\n` } }]);
  s.w.grant("build", {});
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", leak: true });
  keyKept(s);
});

test("the conflict-marker size comes from git's attributes, as the runner reads it", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: { "doc.txt": "x\n<<<<<<<<<<<< ours\ny\n" } }]);
  const b = s.w.commit(BRANCH, { ".gitattributes": "doc.txt conflict-marker-size=12\n" }, "ticket");
  git(s.w.seed, "checkout", "-q", "-B", "main", s.w.main_sha);
  const m = s.w.commit("main", { "README.md": "main moved\n" }, "main");
  git(s.w.seed, "checkout", "-q", "-B", BRANCH, b);
  git(s.w.seed, "merge", "-q", "--no-ff", "-m", "merge main", m);
  git(s.w.seed, "push", "-q", "-f", "origin", `HEAD:refs/heads/${BRANCH}`);
  const merged = s.w.head(BRANCH)!;
  s.w.pulls.push({ number: 57, head: BRANCH, base: "main", title: "T12: Add a feature" });
  s.w.grant("build", {}, { pr_number: 57, head_at_lease: merged, main_sha: m, context: { cause: "conflict", main_sha: m } });
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", note: "the runner found conflict markers left in the tree: nothing was committed or pushed" });
});

test("the size is measured from git: a deleted file counts, and bytes are the new blobs'", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: { "README.md": null, "src/b.ts": "12345\n" } }]);
  s.w.grant("build", {}, { max_files: 2, max_bytes: 5 });
  await run(s);
  expect(result(s).note).toMatch(/^model: the change is 2 files and 6 bytes/);
});

const largeFile = "original line\n".repeat(1_000);

test.each([
  ["an append fits at the limit", `${largeFile}0123456789\n`, 11, null],
  ["an append that grows past the limit counts the whole file", `${largeFile}0123456789\n`, 10, largeFile.length + 11],
  ["a rewrite over the limit counts every rewritten line", "new line\n".repeat(1_000), 11, 9_000],
  ["removing lines in place adds no bytes", "original line\n", 1, null],
] as const)("%s", { timeout: T }, async (_name, contents, max_bytes, refusedBytes) => {
  const s = await stand([{ detail: "finished", push: { "large.txt": contents } }]);
  const main_sha = s.w.commit("main", { "large.txt": largeFile });
  s.w.grant("build", {}, { main_sha, max_bytes });
  await run(s);
  if (refusedBytes === null) {
    const pushed = s.w.head(BRANCH);
    expect(pushed).not.toBeNull();
    expect(result(s)).toMatchObject({ pushed, failed_step: null });
  } else {
    expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", note: `model: the change is 1 files and ${refusedBytes} bytes\n\nmy last message` });
  }
});

function failBlobReads(): void {
  blobRead.mockClear();
  blobRead.mockImplementation(() => { throw new Error("git cat-file: test blob read failed"); });
  onTestFinished(() => { blobRead.mockReset(); });
}

test.each([
  ["too many files", { "large.txt": "old\nx\n", "new.txt": "y\n" }, { max_files: 1 }, 2, 8],
  ["a file grew by more than max_bytes", { "large.txt": "old\n0123456789\n" }, { max_bytes: 10 }, 1, 15],
] as const)("%s: refused from sizes alone", { timeout: T }, async (_name, push, limits, files, bytes) => {
  const s = await stand([{ detail: "finished", push }]);
  const main_sha = s.w.commit("main", { "large.txt": "old\n" });
  failBlobReads();
  const gitRun = vi.spyOn(Git.prototype, "run");
  onTestFinished(() => { gitRun.mockRestore(); });
  s.w.grant("build", {}, { main_sha, ...limits });
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", note: `model: the change is ${files} files and ${bytes} bytes\n\nmy last message` });
  expect(blobRead).not.toHaveBeenCalled();
  expect(gitRun.mock.calls.some(([args]) => args[0] === "cat-file" && args[1] === "blob")).toBe(false);
  expect(s.w.head(BRANCH)).toBeNull();
});

test("a blob read failure fails the model step without handing in a change", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: { "a.txt": "old\nx\n" } }]);
  const main_sha = s.w.commit("main", { "a.txt": "old\n" });
  failBlobReads();
  s.w.grant("build", {}, { main_sha, max_bytes: 2 });
  await run(s);
  expect(blobRead).toHaveBeenCalled();
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model" });
  expect(result(s).note).toBe("model: git cat-file failed\n\nmy last message");
  expect(s.w.head(BRANCH)).toBeNull();
  expect(s.w.head(SCRATCH)).toBeNull();
});

function editScratch(w: World, edit: () => void): void {
  const commit = w.commit.bind(w);
  const spy = vi.spyOn(w, "commit").mockImplementation((branch, files, message) => {
    if (branch !== SCRATCH) return commit(branch, files, message);
    edit();
    return commit(branch, {}, message);
  });
  onTestFinished(() => { spy.mockRestore(); });
}

test.each([
  ["text", "text long enough to exceed the limit\n"],
  ["NUL bytes", "\0\0\n"],
] as const)("a mode change alone counts zero without reading the blob (%s)", { timeout: T }, async (_name, contents) => {
  const s = await stand([{ detail: "finished", push: {} }]);
  const main_sha = s.w.commit("main", { "a.txt": contents });
  editScratch(s.w, () => chmodSync(join(s.w.seed, "a.txt"), 0o755));
  failBlobReads();
  s.w.grant("build", {}, { main_sha, max_bytes: 1 });
  await run(s);
  const pushed = s.w.head(BRANCH);
  expect(pushed).not.toBeNull();
  expect(result(s)).toMatchObject({ pushed, failed_step: null });
  expect(git(s.w.origin, "ls-tree", BRANCH, "a.txt")).toMatch(/^100755 blob /);
  expect(blobRead).not.toHaveBeenCalled();
});

test("two modified files and one added file all count toward the byte limit", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: { "a.txt": "old\nx\n", "b.txt": "old\nyy\n", "c.txt": "zzz\n" } }]);
  const main_sha = s.w.commit("main", { "a.txt": "old\n", "b.txt": "old\n" });
  s.w.grant("build", {}, { main_sha, max_bytes: 8 });
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", note: "model: the change is 3 files and 9 bytes\n\nmy last message" });
  expect(s.w.head(BRANCH)).toBeNull();
});

test("different invalid UTF-8 bytes count as a new line of two bytes", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: {} }]);
  const path = join(s.w.seed, "a.txt");
  writeFileSync(path, Buffer.from([0xff, 0x0a]));
  const main_sha = s.w.commit("main", {});
  editScratch(s.w, () => writeFileSync(path, Buffer.from([0xfe, 0x0a])));
  s.w.grant("build", {}, { main_sha, max_bytes: 1 });
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", note: "model: the change is 1 files and 2 bytes\n\nmy last message" });
  expect(s.w.head(BRANCH)).toBeNull();
});

test("the API key in a Devin error answer or a bad body reaches no log line", { timeout: T }, async () => {
  const s = await stand([finished()]);
  s.devin.glitches = [{ status: 500, body: `{"detail":"${KEY}"}` }, { status: 200, body: `not json ${KEY}` }];
  s.w.grant("build", {});
  await run(s);
  expect(result(s)).toMatchObject({ failed_step: null });
  expect(s.w.log).toContain("runner: J40: Devin: Devin GET sessions/{id}: 500");
  expect(s.w.log).toContain("runner: J40: Devin: Devin GET sessions/{id}: bad JSON");
  keyKept(s);
});

test("a busy API on create is tried again, and then fails as the environment's, never the work budget's", { timeout: T }, async () => {
  const s = await stand([finished()]);
  s.devin.createFails = [503, 429];
  s.w.grant("build", {});
  await run(s);
  expect(s.devin.creates).toBe(3);
  expect(result(s)).toMatchObject({ failed_step: null });
  const t = await stand([finished()]);
  t.devin.createFails = [429, 503, 502];
  t.w.grant("build", {});
  await run(t);
  expect(t.devin.creates).toBe(3);
  expect(result(t)).toMatchObject({ pushed: null, failed_step: "clone", note: "clone: Devin POST sessions: 502" });
  expect(t.w.head(SCRATCH)).toBeNull();
});

test("a DELETE answered 409 is tried again until the session is ended", { timeout: T }, async () => {
  const s = await stand([{ detail: "working" }]);
  s.devin.deleteConflicts = 2;
  s.w.grant("build", {}, { wall_s: 1 });
  await run(s);
  expect(s.devin.deleted).toEqual(["devin-1"]);
  expect(s.w.log).toContain("runner: J40: ended Devin session devin-1");
  const t = await stand([{ detail: "working" }]);
  t.devin.deleteConflicts = 99;
  t.w.grant("build", {}, { wall_s: 1 });
  await run(t);
  expect(t.w.log).toContain("runner: J40: could not end Devin session devin-1: Devin DELETE sessions/{id}: 409; the sweep at the next job or start ends it");
});

test("a build's DELETE that fails is asked again until the session is ended, and only then is the push handed in", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "new\n" } }, finished()]);
  s.devin.deleteFails = [503, 429, 409, 500];
  const atEnd: (string | null)[] = [];
  s.devin.onDelete = () => void atEnd.push(s.w.head(BRANCH));
  s.w.grant("build", {});
  await run(s);
  expect(s.devin.deleteFails).toEqual([]);
  expect(s.devin.deleted).toEqual(["devin-1"]);
  expect(atEnd).toEqual([null]);
  expect(result(s)).toMatchObject({ pushed: s.w.head(BRANCH), pr_number: 57, failed_step: null });
  expect(result(s).pushed).not.toBeNull();
  expect(s.w.log).not.toContain(LIMITED);
});

test.each([
  ["with a push", [{ detail: "working", push: { "src/b.ts": "new\n" } }, finished()], {}, null, "Done."],
  ["with no change", [{ detail: "finished", output: { outcome: "no-change", note: "Already done." } }], {}, null, "Already done."],
  ["past its time", [{ detail: "working", push: { "src/b.ts": "new\n" } }], { wall_s: 1 }, "model: timed out", "my last message"],
] as const)("a build whose session cannot be ended (%s): nothing handed in, the account's failure, back at work once the sweep ended it", { timeout: T }, async (_name, plan, limits, first, note) => {
  const s = await stand(plan.map((p) => ({ ...p })));
  s.w.config((c) => void (c.agent.probe_s = 1));
  s.devin.deleteFails = Array.from({ length: 9 }, () => 500); // the job's eight tries and the first probe's
  s.w.grant("build", {}, limits);
  await run(s, () => backAtWork(s));
  const report = s.w.reports[0] as BuildResult;
  expect(report).toMatchObject({ pushed: null, failed_step: "account", note: `account: Devin DELETE sessions/{id}: 500\n\n${note}`, leak: false });
  expect(s.w.head(BRANCH)).toBeNull();
  expect(s.w.pulls).toEqual([]);
  expect(s.devin.deleteFails).toEqual([]);
  expect(s.devin.deleted).toEqual(["devin-1"]);
  if (first !== null) expect(s.w.log).toContain(`runner: J40: the build had failed: ${first}`);
  else expect(s.w.log.some((l) => l.includes("the build had failed"))).toBe(false);
  expect(s.w.log).toContain(LIMITED);
  const ended = s.w.log.indexOf("runner: Devin: ended stray session devin-1 (T12 J40)");
  expect(ended).toBeGreaterThan(s.w.log.indexOf(LIMITED));
  expect(ended).toBeLessThan(s.w.log.indexOf(PASSED));
  expect(s.w.limitedFlags.indexOf(false, s.w.limitedFlags.indexOf(true))).toBeGreaterThan(0);
});

test.each(["exit", "error"])("a build's DELETE answered 409 while the session reads %s: it is over, and handed in", { timeout: T }, async (status) => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "new\n" } }, finished(), { status }]);
  s.devin.deleteFails = Array.from({ length: 8 }, () => 409);
  s.w.grant("build", {});
  await run(s);
  expect(s.devin.deleteFails).toHaveLength(7); // one DELETE
  expect(result(s)).toMatchObject({ pushed: s.w.head(BRANCH), pr_number: 57, failed_step: null });
  expect(result(s).pushed).not.toBeNull();
});

test("a build's DELETE refused (403) is not asked again: nothing handed in, the account's failure", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "new\n" } }, finished()]);
  s.devin.deleteFails = [403, 403];
  s.w.grant("build", {});
  await run(s);
  expect(s.devin.deleteFails).toEqual([403]);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "account", note: "account: Devin DELETE sessions/{id}: 403\n\nDone." });
  expect(s.w.head(BRANCH)).toBeNull();
  expect(s.w.log).toContain(LIMITED);
});

test("a leak whose session cannot be ended is still a leak, and the adapter is limited", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: { "src/b.ts": "x\n" }, output: { outcome: "pushed", note: `my key is ${KEY}` } }]);
  s.devin.deleteFails = Array.from({ length: 20 }, () => 500);
  s.w.grant("build", {});
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", leak: true });
  expect(s.w.head(BRANCH)).toBeNull();
  expect(s.w.log).toContain(LIMITED);
  keyKept(s);
});

const keyed = `const k = "${KEY}";\n`;

test.each([
  ["in a file", [{ detail: "working", push: { "src/b.ts": keyed } }, finished()], {}],
  ["in a path", [{ detail: "working", push: { [`src/${KEY}.ts`]: "x\n" } }, finished()], {}],
  ["in a file of a build past its time", [{ detail: "working", push: { "src/b.ts": keyed } }], { wall_s: 1 }],
] as const)("the API key %s of a build whose session cannot be ended: a leak, nothing handed in, limited once, back at work once the sweep ended it", { timeout: T }, async (_name, plan, limits) => {
  const s = await stand(plan.map((p) => ({ ...p })));
  s.w.config((c) => void (c.agent.probe_s = 1));
  s.devin.deleteFails = Array.from({ length: 9 }, () => 500); // the job's eight tries and the first probe's
  s.w.grant("build", {}, limits);
  await run(s, () => backAtWork(s));
  expect(s.w.reports[0]).toMatchObject({ pushed: null, failed_step: "model", note: LEAK_NOTE, leak: true });
  expect(s.w.head(BRANCH)).toBeNull();
  expect(s.w.pulls).toEqual([]);
  expect(s.devin.deleteFails).toEqual([]);
  expect(s.devin.deleted).toEqual(["devin-1"]);
  expect(s.w.log.filter((l) => l === LIMITED)).toHaveLength(1);
  const ended = s.w.log.indexOf("runner: Devin: ended stray session devin-1 (T12 J40)");
  expect(ended).toBeGreaterThan(s.w.log.indexOf(LIMITED));
  expect(ended).toBeLessThan(s.w.log.indexOf(PASSED));
  keyKept(s);
});

test.each([
  ["a build past its time with the key in a file", [{ detail: "working", push: { "src/b.ts": keyed } }], { wall_s: 1 }],
  ["a build with the key in his note", [{ detail: "finished", push: { "src/b.ts": "x\n" }, output: { outcome: "pushed", note: `my key is ${KEY}` } }], {}],
] as const)("%s, its session ended: a leak, not limited", { timeout: T }, async (_name, plan, limits) => {
  const s = await stand(plan.map((p) => ({ ...p })));
  s.w.grant("build", {}, limits);
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", note: LEAK_NOTE, leak: true });
  expect(s.w.head(BRANCH)).toBeNull();
  expect(s.devin.deleted).toEqual(["devin-1"]);
  expect(s.w.log).not.toContain(LIMITED);
  keyKept(s);
});

test("what a build pushed cannot be searched, its scratch branch gone: the account's failure, and the log says so", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": keyed } }, finished()]);
  s.devin.deleteFails = Array.from({ length: 8 }, () => 500);
  const end = DevinApi.prototype.end;
  const spy = vi.spyOn(DevinApi.prototype, "end").mockImplementation(async function (this: DevinApi, id: string) {
    if (s.w.head(SCRATCH) !== null) git(s.w.origin, "update-ref", "-d", `refs/heads/${SCRATCH}`);
    return end.call(this, id);
  });
  onTestFinished(() => void spy.mockRestore());
  s.w.grant("build", {});
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "account", note: "account: Devin DELETE sessions/{id}: 500\n\nDone.", leak: false });
  expect(s.w.log.some((l) => l.startsWith("runner: J40: what the build pushed could not be searched for the API key: "))).toBe(true);
  expect(s.w.log).toContain(LIMITED);
  keyKept(s);
});

test.each(["answered 500", "not answered at all"])("a build's DELETE %s, and the read after it fails: not taken for ended, asked again, handed in only then", { timeout: T }, async (how) => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "new\n" } }, finished()]);
  const atEnd: (string | null)[] = [];
  s.devin.onDelete = () => void atEnd.push(s.w.head(BRANCH));
  const end = DevinApi.prototype.end;
  let calls = 0;
  const spy = vi.spyOn(DevinApi.prototype, "end").mockImplementation(async function (this: DevinApi, id: string) {
    if (calls++ === 0) {
      s.devin.glitches.push({ status: 500, body: "{}" }); // the read after it
      if (how === "not answered at all") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      s.devin.deleteFails.push(500);
    }
    return end.call(this, id);
  });
  onTestFinished(() => void spy.mockRestore());
  s.w.grant("build", {});
  await run(s);
  expect(calls).toBe(2);
  expect(s.devin.glitches).toEqual([]);
  expect(s.devin.deleted).toEqual(["devin-1"]);
  expect(atEnd).toEqual([null]);
  expect(result(s)).toMatchObject({ pushed: s.w.head(BRANCH), pr_number: 57, failed_step: null });
  expect(result(s).pushed).not.toBeNull();
});

test("a conflict job with main merged cleanly is handed in, main's change counted as the base's", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: "merge-main" }]);
  const { b, m } = rework(s.w);
  s.w.grant("build", {}, { pr_number: 57, head_at_lease: b, main_sha: m, context: { cause: "conflict", main_sha: m }, max_files: 1 });
  await run(s);
  const head = s.w.head(BRANCH)!;
  expect(result(s)).toMatchObject({ pushed: head, pr_number: 57, failed_step: null });
  expect(git(s.w.origin, "rev-list", "--parents", "-n", "1", head).split(" ").slice(1)).toEqual([b, m]);
});

test("a change to a file from merged main counts only the lines Devin added", { timeout: T }, async () => {
  const s = await stand([
    { detail: "working", push: "merge-main" },
    { detail: "finished", push: { "README.md": "main moved\nx\n" } },
  ]);
  const { b, m } = rework(s.w);
  s.w.grant("build", {}, { pr_number: 57, head_at_lease: b, main_sha: m, context: { cause: "conflict", main_sha: m }, max_bytes: 2 });
  await run(s);
  const pushed = s.w.head(BRANCH);
  expect(pushed).not.toBe(b);
  expect(result(s)).toMatchObject({ pushed, failed_step: null });
  expect(git(s.w.origin, "show", `${pushed}:README.md`)).toBe("main moved\nx");
});

test("a conflict job whose merge left conflict markers: nothing reaches the ticket's branch", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: "merge-main" }]);
  const b = s.w.commit(BRANCH, { "README.md": "the ticket's line\n" }, "ticket");
  git(s.w.seed, "checkout", "-q", "-B", "main", s.w.main_sha);
  const m = s.w.commit("main", { "README.md": "main's line\n" }, "main");
  s.w.pulls.push({ number: 57, head: BRANCH, base: "main", title: "T12: Add a feature" });
  s.w.grant("build", {}, { pr_number: 57, head_at_lease: b, main_sha: m, context: { cause: "conflict", main_sha: m } });
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", note: "the runner found conflict markers left in the tree: nothing was committed or pushed" });
  expect(s.w.head(BRANCH)).toBe(b);
});

test.each([
  ["approve", "approve", [], "Looks good."],
  ["approve with a remark", "approve", [{ path: "src/a.ts", line: 6, text: "Optional remark." }], "Minor remark."],
  ["changes with a finding", "changes", [{ path: "src/a.ts", line: 7, text: "Handle empty input." }], "One issue."],
] as const)("review %s: report, schema, prompt, no nudge, no push, session ended", { timeout: T }, async (_name, verdict, findings, note) => {
  const s = await stand([{ detail: "finished", output: { verdict, findings: [...findings], note } }]);
  const head = reviewBranch(s.w);
  const gitPush = vi.spyOn(Git.prototype, "push");
  onTestFinished(() => gitPush.mockRestore());
  s.w.grant("review", {}, { head_at_lease: head });
  expect(await run(s)).toBe(0);
  expect(reviewResult(s)).toEqual({ sha: head, verdict, findings: [...findings], failed_step: null, note, usage: null, leak: false });
  expect(s.devin.created).toHaveLength(1);
  expect(s.devin.created[0]).toMatchObject({ title: "T12: Add a feature", repos: ["owner/name"], tags: ["factory", TAG, "T12", "J40"], max_acu_limit: 7, devin_mode: "fusion", structured_output_schema: REVIEW_SCHEMA, structured_output_required: true, resumable: false });
  expect(s.devin.created[0]!.prompt).toContain(`The change is the branch ${BRANCH} at commit ${head}; compare it with commit ${s.w.main_sha}, where that branch left main.`);
  expect(s.devin.messages).toEqual([]);
  expect(gitPush).not.toHaveBeenCalled();
  expect(s.w.head(SCRATCH)).toBeNull();
  expect(s.w.head(BRANCH)).toBe(head);
  expect(s.devin.deleted).toEqual(["devin-1"]);
  keyKept(s);
});

test.each([
  ["a line not added", { verdict: "changes", findings: [{ path: "src/a.ts", line: 1, text: "old line" }], note: "Checked." }, "model: review.json is invalid: finding 1: its line is not one the change adds\n\nChecked."],
  ["a file not touched", { verdict: "changes", findings: [{ path: "README.md", line: null, text: "wrong file" }], note: "Checked." }, "model: review.json is invalid: finding 1: its path is not in the change\n\nChecked."],
  ["changes with no finding", { verdict: "changes", findings: [], note: "Checked." }, "model: review.json is invalid: it asks for changes with no finding\n\nChecked."],
  ["a key more", { verdict: "approve", findings: [], note: "Checked.", extra: 1 }, "model: review.json is invalid: its keys are not exactly verdict and findings\n\nChecked."],
] as const)("review broken rule (%s): fails with the runner's own line", { timeout: T }, async (_name, output, note) => {
  const s = await stand([{ detail: "finished", output }]);
  const head = reviewBranch(s.w);
  s.w.grant("review", {}, { head_at_lease: head });
  await run(s);
  expect(reviewResult(s)).toEqual({ sha: head, verdict: null, findings: [], failed_step: "model", note, usage: null, leak: false });
  expect(s.devin.deleted).toEqual(["devin-1"]);
});

test("review with no answer at all: one nudge, then fails with the runner's own line", { timeout: T }, async () => {
  const s = await stand([{ detail: "waiting_for_user" }, { detail: "working" }, { detail: "waiting_for_user" }]);
  const head = reviewBranch(s.w);
  s.w.grant("review", {}, { head_at_lease: head });
  await run(s);
  expect(s.devin.messages).toEqual([NUDGE]);
  expect(reviewResult(s)).toEqual({
    sha: head, verdict: null, findings: [], failed_step: "model",
    note: "model: review.json is invalid: the file is missing, not a regular file, too large, or could not be copied\n\nmy last message",
    usage: null, leak: false,
  });
  expect(s.devin.deleted).toEqual(["devin-1"]);
});

test("review where he pushes and answers approve: failed, no verdict", { timeout: T }, async () => {
  const s = await stand([
    { detail: "working", push: { "src/a.ts": "edited\n" } },
    { detail: "finished", output: { verdict: "approve", findings: [], note: "Approved." } },
  ]);
  const head = reviewBranch(s.w);
  s.w.grant("review", {}, { head_at_lease: head });
  await run(s);
  expect(reviewResult(s)).toEqual({
    sha: head, verdict: null, findings: [], failed_step: "model",
    note: "model: the branch moved during the review: the reviewer may have pushed\n\nApproved.",
    usage: null, leak: false,
  });
  expect(s.devin.deleted).toEqual(["devin-1"]);
});

test("review where the branch moved and another branch, whose name ends in its full name, is at the leased head: failed, no verdict", { timeout: T }, async () => {
  const s = await stand([
    { detail: "working", push: { "src/a.ts": "edited\n" } },
    { detail: "finished", output: { verdict: "approve", findings: [], note: "Approved." } },
  ]);
  const head = reviewBranch(s.w);
  git(s.w.seed, "push", "-q", "origin", `${head}:refs/heads/a/refs/heads/${BRANCH}`);
  s.w.grant("review", {}, { head_at_lease: head });
  await run(s);
  expect(reviewResult(s)).toEqual({
    sha: head, verdict: null, findings: [], failed_step: "model",
    note: "model: the branch moved during the review: the reviewer may have pushed\n\nApproved.",
    usage: null, leak: false,
  });
  expect(s.devin.deleted).toEqual(["devin-1"]);
});

test("review where the branch moves just as the session is ended: failed, no verdict", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", output: { verdict: "approve", findings: [], note: "Approved." } }]);
  const head = reviewBranch(s.w);
  const realEnd = DevinApi.prototype.end;
  const spy = vi.spyOn(DevinApi.prototype, "end").mockImplementation(async function (this: DevinApi, id: string) {
    await realEnd.call(this, id);
    if (id === "devin-1") s.w.commit(BRANCH, { "src/a.ts": "moved\n" }, "late push");
  });
  onTestFinished(() => spy.mockRestore());
  s.w.grant("review", {}, { head_at_lease: head });
  await run(s);
  expect(reviewResult(s)).toEqual({
    sha: head, verdict: null, findings: [], failed_step: "model",
    note: "model: the branch moved during the review: the reviewer may have pushed\n\nApproved.",
    usage: null, leak: false,
  });
  expect(s.devin.deleted).toEqual(["devin-1"]);
});

test.each([
  ["409 each time", [409], 10, []],
  ["500 each time", [500], 2, []],
  ["500 once, then the real end", [500, 0], 2, ["devin-1"]],
] as const)("review whose session cannot be ended (%s): failed, no verdict", { timeout: T }, async (_name, statuses, calls, deleted) => {
  const s = await stand([{ detail: "finished", output: { verdict: "approve", findings: [], note: "Approved." } }]);
  const head = reviewBranch(s.w);
  const realEnd = DevinApi.prototype.end;
  let n = 0;
  const spy = vi.spyOn(DevinApi.prototype, "end").mockImplementation(async function (this: DevinApi, id: string) {
    const status = statuses[Math.min(n++, statuses.length - 1)]!;
    if (status === 0) return realEnd.call(this, id);
    throw new DevinApiError("DELETE", "sessions/{id}", status);
  });
  onTestFinished(() => spy.mockRestore());
  s.w.grant("review", {}, { head_at_lease: head });
  await run(s);
  expect(reviewResult(s)).toEqual({
    sha: head, verdict: null, findings: [], failed_step: "model",
    note: "model: the Devin session could not be ended, so its review does not count\n\nApproved.",
    usage: null, leak: false,
  });
  expect(n).toBe(calls);
  expect(s.devin.deleted).toEqual(deleted);
});

test.each([
  ["finished", { detail: "finished" }, "changes", null],
  ["waiting_for_user", { detail: "waiting_for_user" }, "changes", null],
  ["status exit", { status: "exit" }, "changes", null],
  ["suspended with inactivity", { status: "suspended", detail: "inactivity" }, "changes", null],
  ["suspended with user_request", { status: "suspended", detail: "user_request" }, null, "model: Devin suspended the session: user_request"],
  ["working for ever", { detail: "working" }, null, "model: timed out"],
] as const)("review with a verdict while he works, then %s: only the answer at the turn's end counts", { timeout: T }, async (_name, then, verdict, failed) => {
  const finding = { path: "src/a.ts", line: 6, text: "Handle empty input." };
  const keeps = verdict === null;
  const s = await stand([
    { detail: "working", output: { verdict: "approve", findings: [], note: "Approved." } },
    { ...then, output: keeps ? { verdict: "approve", findings: [], note: "Approved." } : { verdict: "changes", findings: [finding], note: "One issue." } },
  ]);
  const head = reviewBranch(s.w);
  s.w.grant("review", {}, { head_at_lease: head, ...(_name === "working for ever" ? { wall_s: 1 } : {}) });
  await run(s);
  const r = reviewResult(s);
  if (failed === null) {
    expect(r).toEqual({ sha: head, verdict: "changes", findings: [finding], failed_step: null, note: "One issue.", usage: null, leak: false });
  } else {
    expect(r).toEqual({ sha: head, verdict: null, findings: [], failed_step: "model", note: `${failed}\n\nmy last message`, usage: null, leak: false });
  }
  expect(s.devin.messages).toEqual([]);
  expect([...s.devin.sessions.values()].map((x) => x.status)).toEqual(["exit"]);
});

test.each([
  ["in a finding", { verdict: "changes", findings: [{ path: "src/a.ts", line: 6, text: `leak ${KEY}` }], note: "Checked." }],
  ["in the note", { verdict: "approve", findings: [], note: `leak ${KEY}` }],
] as const)("review with the API key %s: the leak report, and the key nowhere", { timeout: T }, async (_name, output) => {
  const s = await stand([{ detail: "finished", output }]);
  const head = reviewBranch(s.w);
  s.w.grant("review", {}, { head_at_lease: head });
  await run(s);
  expect(reviewResult(s)).toEqual({ sha: head, verdict: null, findings: [], failed_step: "model", note: LEAK_NOTE, usage: null, leak: true });
  expect(s.devin.deleted).toEqual(["devin-1"]);
  keyKept(s);
});

test("review past its time, out of credits, and a lease with no head: the reason a build gives, no session left", { timeout: T }, async () => {
  const t1 = await stand([{ detail: "working" }]);
  const h1 = reviewBranch(t1.w);
  t1.w.grant("review", {}, { head_at_lease: h1, wall_s: 1 });
  await run(t1);
  expect(reviewResult(t1)).toEqual({ sha: h1, verdict: null, findings: [], failed_step: "model", note: "model: timed out\n\nmy last message", usage: null, leak: false });
  expect(t1.devin.deleted).toEqual(["devin-1"]);

  const t2 = await stand([{ status: "suspended", detail: "out_of_credits" }]);
  const h2 = reviewBranch(t2.w);
  t2.w.grant("review", {}, { head_at_lease: h2 });
  await run(t2);
  expect(reviewResult(t2)).toEqual({ sha: h2, verdict: null, findings: [], failed_step: "account", note: "account: Devin suspended the session: out_of_credits\n\nmy last message", usage: null, leak: false });
  expect(t2.devin.deleted).toEqual(["devin-1"]);
  expect(t2.w.log).toContain("runner: the model account failed its probe: limited");

  const t3 = await stand([finished()]);
  t3.w.grant("review", {}, { head_at_lease: null });
  await run(t3);
  expect(reviewResult(t3)).toEqual({ sha: "", verdict: null, findings: [], failed_step: "clone", note: "clone: the lease has no head_at_lease", usage: null, leak: false });
  expect(t3.devin.created).toEqual([]);
});

test("review where the integration branch is not called main: the findings and the prompt's commit are where the branch left it", { timeout: T }, async () => {
  const findings = [{ path: "src/a.ts", line: 5, text: "Handle empty input." }];
  const s = await stand([{ detail: "finished", output: { verdict: "changes", findings, note: "One issue." } }]);
  s.w.config((c) => void (c.repo.main = "trunk"));
  const left = s.w.commit("trunk", { "src/a.ts": "line 1\nline 2\nline 3\nline 4\n" }, "cut");
  const head = reviewBranch(s.w);
  git(s.w.seed, "checkout", "-q", "-B", "trunk", left);
  const trunk = s.w.commit("trunk", { "README.md": "trunk moved\n" }, "trunk");
  expect(new Set([left, s.w.main_sha, trunk]).size).toBe(3);
  s.w.grant("review", {}, { head_at_lease: head, main_sha: trunk });
  await run(s);
  expect(reviewResult(s)).toEqual({ sha: head, verdict: "changes", findings, failed_step: null, note: "One issue.", usage: null, leak: false });
  expect(s.devin.created[0]!.prompt).toContain(`at commit ${head}; compare it with commit ${left}, where that branch left main.`);
});

test("the whole review prompt, sharing paragraphs 2 and 3 with prompts/review.md", () => {
  const paragraphs = readFileSync(new URL("../prompts/review.md", import.meta.url), "utf8").trim().split(/\n\n+/).map((p) => p.replace(/\n/g, " "));
  const inputs = {
    ticket: { id: 12, title: "Fix parser", body: "Handle empty input.", spec_hash: "h" },
    repo: "owner/name", branch: "factory/T12-1", pr_number: 57,
    prompt: { file: "prompts/review.md", hash: "h" }, model: "m",
    limits: { wall_s: 1, max_turns: 1, max_files: 1, max_bytes: 1 },
    context: { cause: "approve" } as JobContext, config_hash: "c",
  };
  expect(reviewPromptText(inputs, "deadbeef", "cafef00d")).toBe(
    `You are reviewing one change to the repository owner/name before it merges. The change is the branch factory/T12-1 at commit deadbeef; compare it with commit cafef00d, where that branch left main. The ticket it was made for is at the end of this message. Push nothing, open or merge nothing, and write nothing on the pull request: your only output is the structured answer.

${paragraphs[1]}

${paragraphs[2]}

Give the review as the structured answer: \`verdict\`, and \`findings\`, a list that is empty when there are none. Each finding has \`path\`, \`line\` and \`text\`. The whole review is rejected for a finding that cannot be placed:
- \`path\` is a file the change touches.
- \`line\` is a line the change adds, numbered as in the new file, or \`null\` for a finding about a whole file or removed code.
- \`text\` is not empty and has at most 2000 characters.

No one will answer questions during this job. In \`note\`, in a few sentences, say what you checked and why you decided as you did.

The ticket: Fix parser
Handle empty input.
`,
  );
});

test("refuses to start on a key file others can read, or a wrong key", { timeout: T }, async () => {
  const s = await stand([finished()]);
  chmodSync(join(s.w.dir, "devin-api-key"), 0o644);
  expect(await main([s.config], new FakeOs(), new AbortController().signal, (l) => s.w.log.push(l))).toBe(1);
  expect(s.w.log.at(-1)).toBe("devin: refusing to start: key_file: mode 644 gives group or others access; chmod 600 it");
  writeFileSync(join(s.w.dir, "devin-api-key"), "cog_wrong\n", { mode: 0o600 });
  chmodSync(join(s.w.dir, "devin-api-key"), 0o600);
  expect(await main([s.config], new FakeOs(), new AbortController().signal, (l) => s.w.log.push(l))).toBe(1);
  expect(s.w.log.at(-1)).toBe("devin: refusing to start: the Devin API refused the key (401)");
});

test("the adapter never asks for a proposal to check, with one open", { timeout: T }, async () => {
  const s = await stand([{ detail: "working", push: { "src/b.ts": "new\n" } }, finished()]);
  s.w.proposals = [{ id: 1, parent: { id: 9, title: "t", body: "b", park_reason: "budget-work" }, failure: [], proposal: { title: "f", body: "b", then: "retry" } }];
  s.w.grant("build", {});
  // Past the report, to its next lease request: a whole turn of its loop.
  expect(await run(s, () => s.w.reports.length > 0 && s.w.leases > 1)).toBe(0);
  expect(new Set(s.w.calls)).toEqual(new Set(["POST /runner/lease", "POST /runner/report"]));
});

test("the prompt for each cause", () => {
  const inputs = (context: JobContext) => ({ ticket: { id: 1, title: "T", body: "B", spec_hash: "h" }, repo: "o/r", branch: "b", pr_number: 2, prompt: { file: "f", hash: "h" }, model: "m", limits: { wall_s: 1, max_turns: 1, max_files: 1, max_bytes: 1 }, context, config_hash: "c" });
  expect(promptText(inputs({ cause: "approve" }), "devin/T1-j2", "")).not.toContain("earlier work");
  expect(promptText(inputs({ cause: "build-failed" }), "devin/T1-j2", "")).toContain("The branch holds any earlier work: read the ticket again and finish it.");
  expect(promptText(inputs({ cause: "ci-failed", sha: "abc", runs: [1] }), "devin/T1-j2", "LOG\n")).toContain("CI failed on commit abc. The end of its failing logs:\n\nLOG\n\nMake it pass.\nFollow");
});

test("the launchd job for the adapter: its own label and program, beside the runner's", () => {
  const p = { user: "fafactoryctory", home: "/Users/f", node: "/usr/local/bin/node", repo: "/Users/f/agent-board-2-devin", runnerJson: "/Users/f/.factory/devin.json", log: "/Library/Logs/agentboard2-devin/runner.log" };
  const xml = plist({ ...parseArgs(["--worker", "devin", ...Object.entries({ "--user": p.user, "--home": p.home, "--node": p.node, "--repo": p.repo, "--runner-json": p.runnerJson, "--log": p.log }).flat()]) });
  expect(xml).toContain(`<string>${DEVIN_LABEL}</string>`);
  expect(xml).toContain(`<string>${p.repo}/runner/devin-main.ts</string>\n    <string>${p.runnerJson}</string>`);
  expect(plist(p)).toContain(`<string>${p.repo}/runner/main.ts</string>`);
  expect(() => parseArgs(["--worker", "claude"])).toThrow("--worker: runner or devin");
});

test("every end the adapter names itself is a reason the server reads: the note's first line", { timeout: 10 * T }, async () => {
  const ends: [string, Step[], "build" | "review", Partial<Parameters<World["grant"]>[2]>, string, ((s: Stand) => void)?][] = [
    ["a session gone", [{ detail: "working" }], "build", {}, "model: the Devin session is gone", (s) => void (s.devin.glitches = [{ status: 404, body: "{}" }])],
    ["ended in error", [{ status: "error", detail: "error" }], "build", {}, "account: the Devin session ended in error"],
    ["suspended for out_of_credits", [{ status: "suspended", detail: "out_of_credits" }], "build", {}, "account: Devin suspended the session: out_of_credits"],
    ["timed out", [{ detail: "working" }], "build", { wall_s: 1 }, "model: timed out"],
    ["a rewritten history", [{ detail: "finished", push: "orphan" }], "build", {}, "model: the branch's history was rewritten"],
    ["a submodule", [{ detail: "finished", push: "gitlink" }], "build", {}, "model: the change touches a submodule"],
    ["a withheld file", [{ detail: "finished", push: { ".claude/settings.json": "{}\n" } }], "build", {}, "model: the change touches a file the factory withholds"],
    ["a workflow file", [{ detail: "finished", push: { ".github/workflows/ci.yml": "on: push\n" } }], "build", {}, WORKFLOW_NOTE_DEVIN],
    ["a review whose branch moved", [{ detail: "working", push: { "src/a.ts": "moved\n" } }, { detail: "finished", output: { verdict: "approve", findings: [], note: "ok" } }], "review", {}, "model: the branch moved during the review: the reviewer may have pushed", (s) => void reviewBranch(s.w)],
  ];
  for (const [name, plan, kind, over, first, setUp] of ends) {
    const s = await stand(plan);
    setUp?.(s);
    s.w.grant(kind, {}, kind === "review" ? { head_at_lease: s.w.head(BRANCH) ?? s.w.main_sha, ...over } : over);
    await run(s);
    const note = (s.w.reports.at(-1) as { note: string | null }).note;
    expect(note, name).not.toBeNull();
    const reason = parseNote(note, null).reason;
    expect(reason, name).not.toBeNull();
    expect(reason, name).toBe(note!.split("\n")[0]);
    expect(reason, name).toBe(first);
  }
});

// ---------------------------------------------------------------- an account with nothing left

const QUOTA_MS = 2_500;
const PASSED = "runner: the model account passed its probe: no longer limited";
const LIMITED = "runner: the model account failed its probe: limited";
const OUT: Step = { status: "suspended", detail: "out_of_credits" };
const NOTHING_LEFT = ["usage_limit_exceeded", "out_of_credits", "out_of_quota", "no_quota_allocation", "payment_declined", "org_usage_limit_exceeded", "user_usage_limit_exceeded", "total_session_limit_exceeded", "contract_expired"];
const QUOTA_BODY = {
  prompt: "Reply with the single word ok. Do nothing else.", title: expect.any(String), tags: ["factory", TAG],
  devin_mode: "lite", max_acu_limit: 1, memory_enabled: false, structured_output_required: false, resumable: false,
};
const asked = (s: Stand) => s.devin.created.filter((c) => c.prompt === QUOTA_PROMPT);
const count = (s: Stand, line: string) => s.w.log.filter((l) => l === line).length;
// Limited once, and asking for work again since.
const backAtWork = (s: Stand) => s.w.limitedFlags.includes(true) && s.w.limitedFlags.at(-1) === false;

test("the quota session: once an hour, its prompt and limits", () => {
  expect(QUOTA_PROMPT).toBe("Reply with the single word ok. Do nothing else.");
  expect(QUOTA_ASK_MS).toBe(3_600_000);
  expect(QUOTA_WAIT_MS).toBe(300_000);
});

test("out of quota: a session an hour until one finishes, each ended, then no longer limited once and back at work", { timeout: T }, async () => {
  const s = await stand([OUT]);
  s.w.config((c) => void (c.agent.probe_s = 1));
  s.devin.asks = [OUT, { status: "suspended", detail: "error" }, { detail: "finished" }];
  s.w.grant("build", {});
  await run(s, () => backAtWork(s), QUOTA_MS);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "account" });
  expect(s.devin.created).toHaveLength(4);
  expect(asked(s)).toEqual([QUOTA_BODY, QUOTA_BODY, QUOTA_BODY]);
  expect(s.devin.deleted).toEqual(["devin-1", "devin-2", "devin-3", "devin-4"]);
  expect(s.devin.scratchAtCreate.slice(1)).toEqual([null, null, null]);
  expect(count(s, LIMITED)).toBe(1);
  expect(count(s, PASSED)).toBe(1);
  expect(s.w.log).toContain("runner: Devin: the quota session devin-2 suspended: out_of_credits: still limited");
  expect(s.w.log).toContain("runner: Devin: the quota session devin-3 suspended: error: still limited");
  expect(s.w.log).toContain("runner: Devin: the quota session devin-4 came to its end: the account runs sessions again");
  expect(s.w.log.indexOf("runner: Devin: ended Devin session devin-4")).toBeLessThan(s.w.log.indexOf(PASSED));
  keyKept(s);
});

test("out of quota: within the hour no session is made, over four looks at the account", { timeout: T }, async () => {
  const s = await stand([OUT]);
  s.w.config((c) => void (c.agent.probe_s = 1));
  let listsAtReport = -1;
  s.w.grant("build", {});
  await run(s, () => {
    if (listsAtReport < 0 && s.w.reports.length > 0) listsAtReport = s.devin.lists;
    return listsAtReport >= 0 && s.devin.lists >= listsAtReport + 4;
  }, 60_000);
  expect(result(s)).toMatchObject({ failed_step: "account" });
  expect(asked(s)).toEqual([]);
  expect(s.devin.creates).toBe(1);
  expect(s.w.log).not.toContain(PASSED);
  expect(s.w.limitedFlags.at(-1)).toBe(true);
});

test("out of quota, suspended again: the time between two sessions is the whole wait", { timeout: T }, async () => {
  const s = await stand([OUT]);
  s.w.config((c) => void (c.agent.probe_s = 1));
  s.devin.asks = [{ status: "suspended", detail: "out_of_quota" }, { detail: "finished" }];
  s.w.grant("build", {});
  await run(s, () => s.w.log.includes(PASSED), QUOTA_MS);
  expect(s.devin.askedAt).toHaveLength(2);
  expect(s.devin.askedAt[1]! - s.devin.askedAt[0]!).toBeGreaterThanOrEqual(QUOTA_MS - 100);
  expect(s.devin.deleted).toEqual(["devin-1", "devin-2", "devin-3"]);
});

test("a suspension error: no quota session, and the list of sessions passes as before; the same after a session ran", { timeout: T }, async () => {
  const s = await stand([{ status: "suspended", detail: "error" }]);
  s.w.config((c) => void (c.agent.probe_s = 1));
  s.w.grant("build", {});
  await run(s, () => s.w.log.includes(PASSED), QUOTA_MS);
  expect(result(s)).toMatchObject({ failed_step: "account", note: expect.stringMatching(/^account: Devin suspended the session: error/) });
  expect(asked(s)).toEqual([]);

  const t = await stand([OUT, { status: "suspended", detail: "error" }]);
  t.w.config((c) => void (c.agent.probe_s = 1));
  t.w.grant("build", {});
  let again = false;
  await run(t, () => {
    if (!again && t.w.log.includes(PASSED)) {
      again = true;
      t.w.grant("build", {});
    }
    return count(t, PASSED) === 2;
  }, QUOTA_MS);
  expect(t.w.reports.map((r) => r.failed_step)).toEqual(["account", "account"]);
  expect(asked(t)).toHaveLength(1);
  expect(t.devin.created).toHaveLength(3);
  expect(count(t, LIMITED)).toBe(2);
});

async function quotaStand(step: Step) {
  const s = await stand([]);
  s.devin.asks = [step];
  const log: string[] = [];
  const d = { devin: new DevinApi(s.devin.url, ORG, KEY), log: (l: string) => void log.push(l), tag: TAG, pollMs: 20, waitMs: 500 };
  return { s, d, log };
}

test.each([
  ["finished", { detail: "finished" }, true],
  ["waiting_for_user", { detail: "waiting_for_user" }, true],
  ["waiting_for_approval", { detail: "waiting_for_approval" }, true],
  ["suspended for inactivity", { status: "suspended", detail: "inactivity" }, true],
  ["exit", { status: "exit" }, true],
  ...NOTHING_LEFT.map((detail) => [`suspended for ${detail}`, { status: "suspended", detail }, false] as const),
  ["suspended for error", { status: "suspended", detail: "error" }, null],
  ["suspended for user_request", { status: "suspended", detail: "user_request" }, null],
  ["ended in error", { status: "error", detail: "error" }, null],
  ["working past the wait", { detail: "working" }, null],
] as const)("askQuota, %s: %s", { timeout: T }, async (_name, step, answer) => {
  const { s, d, log } = await quotaStand(step);
  expect(await askQuota(d, new AbortController().signal)).toBe(answer);
  expect(s.devin.created).toEqual([QUOTA_BODY]);
  expect(s.devin.deleted).toEqual(["devin-1"]);
  expect(log.filter((l) => l.startsWith("runner: Devin: the quota session devin-1 "))).toHaveLength(1);
});

test.each([
  ["a create refused (402)", (s: Stand): void => void (s.devin.createFails = [402]), false],
  ["a create lost (503)", (s: Stand): void => void (s.devin.createFails = [503]), null],
  ["a session read refused (403)", (s: Stand): void => void (s.devin.glitches = [{ status: 403, body: "{}" }]), false],
  ["a session gone (404)", (s: Stand): void => void (s.devin.glitches = [{ status: 404, body: "{}" }]), null],
] as const)("askQuota, %s", { timeout: T }, async (_name, setUp, answer) => {
  const { s, d, log } = await quotaStand({ detail: "finished" });
  setUp(s);
  expect(await askQuota(d, new AbortController().signal)).toBe(answer);
  expect(s.devin.deleted).toEqual([...s.devin.sessions.keys()]);
  expect(log.filter((l) => l.startsWith("runner: Devin: the quota session"))).toHaveLength(1);
});

test("askQuota stopped: null at once, the session ended", async () => {
  const { s, d } = await quotaStand({ detail: "working" });
  hold(d.pollMs); // the wait between two reads: only the stop ends it
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 200);
  const t0 = performance.now();
  expect(await askQuota({ ...d, waitMs: HOUR_MS }, stop.signal)).toBeNull();
  expect(performance.now() - t0).toBeLessThan(STUCK_MS);
  expect(s.devin.deleted).toEqual(["devin-1"]);
});

test("askQuota stopped before it starts: no session made", { timeout: T }, async () => {
  const { s, d, log } = await quotaStand({ detail: "finished" });
  const stop = new AbortController();
  stop.abort();
  expect(await askQuota(d, stop.signal)).toBeNull();
  expect(s.devin.creates).toBe(0);
  expect(s.devin.deleted).toEqual([]);
  expect(log.filter((l) => l.startsWith("runner: Devin: the quota session"))).toEqual(["runner: Devin: the quota session stopped: still limited"]);
});

test("askQuota, a finished session read after the wait: null, the session ended", { timeout: T }, async () => {
  const { s, d } = await quotaStand({ detail: "finished" });
  s.devin.slowReads = [800];
  expect(await askQuota(d, new AbortController().signal)).toBeNull();
  expect(s.devin.created).toEqual([QUOTA_BODY]);
  expect(s.devin.deleted).toEqual(["devin-1"]);
});

test.each([402, 403])("a job's session refused at its create (%i): limited until a quota session has run, though the sessions are listed", { timeout: T }, async (status) => {
  const s = await stand([finished()]);
  s.w.config((c) => void (c.agent.probe_s = 1));
  s.devin.createFails = [status, status];
  s.w.grant("build", {});
  await run(s, () => backAtWork(s), QUOTA_MS);
  expect(result(s)).toMatchObject({
    pushed: null, failed_step: "account",
    note: `account: Devin POST sessions: ${status}\n\nDevin took the same key a moment before, to list its sessions. So the account may have nothing left, or the key may no longer start sessions: look at both. The adapter asks again once an hour.`,
  });
  expect(s.devin.creates).toBe(3);
  expect(asked(s)).toEqual([QUOTA_BODY]);
  expect(count(s, LIMITED)).toBe(1);
  expect(count(s, PASSED)).toBe(1);
  expect(s.w.log).toContain(`runner: Devin: the quota session create refused (${status}): still limited`);
});

test("a job's session refused for the key (401): no quota session, and the list of sessions passes as before", { timeout: T }, async () => {
  const s = await stand([finished()]);
  s.w.config((c) => void (c.agent.probe_s = 1));
  s.devin.createFails = [401];
  s.w.grant("build", {});
  await run(s, () => s.w.log.includes(PASSED), QUOTA_MS);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "account", note: "account: Devin POST sessions: 401" });
  expect(s.devin.creates).toBe(1);
  expect(asked(s)).toEqual([]);
  expect(count(s, LIMITED)).toBe(1);
});

// ---------------------------------------------------------------- the account's state across a restart

const quotaFile = (s: Stand) => join(s.w.work, "quota-devin");
const HAD_NOTHING = /^devin: the account had nothing left: limited, asking /;

test("started again within the hour: limited from the first lease request, no session made and no job taken, over four looks at the account", { timeout: 2 * T }, async () => {
  const s = await stand([OUT]);
  s.w.config((c) => void (c.agent.probe_s = 1));
  s.w.grant("build", {});
  const before = Date.now();
  await run(s);
  const after = Date.now();
  expect(result(s)).toMatchObject({ failed_step: "account" });
  const askAt = Number(readFileSync(quotaFile(s), "utf8").trim());
  expect(askAt).toBeGreaterThanOrEqual(before + QUOTA_ASK_MS);
  expect(askAt).toBeLessThanOrEqual(after + QUOTA_ASK_MS);
  expect(statSync(quotaFile(s)).mode & 0o777).toBe(0o600);

  const flags = s.w.limitedFlags.length;
  const lists = s.devin.lists;
  s.w.grant("build", {});
  await run(s, () => s.devin.lists >= lists + 5 && s.w.limitedFlags.length > flags + 1);
  expect(s.w.limitedFlags.slice(flags).every((f) => f)).toBe(true);
  expect(s.devin.creates).toBe(1);
  expect(asked(s)).toEqual([]);
  expect(s.w.reports).toHaveLength(1);
  expect(s.w.log).toContain("runner: J40: offered while limited, not taken");
  expect(s.w.log.filter((l) => HAD_NOTHING.test(l))).toEqual([`devin: the account had nothing left: limited, asking at ${new Date(askAt).toISOString()}`]);
  expect(s.w.log).not.toContain(PASSED);
  expect(Number(readFileSync(quotaFile(s), "utf8").trim())).toBe(askAt);
});

test("started again beside another adapter's quota file: not limited, and the file stays", { timeout: T }, async () => {
  const s = await stand([], "other");
  const text = `${Date.now() + QUOTA_ASK_MS}\n`;
  writeFileSync(quotaFile(s), text, { mode: 0o600 });
  await run(s, () => s.w.limitedFlags.length > 0);
  expect(s.w.limitedFlags[0]).toBe(false);
  expect(s.w.log.some((l) => HAD_NOTHING.test(l))).toBe(false);
  expect(readFileSync(quotaFile(s), "utf8")).toBe(text);
});

// One tiny session at the start, then a job taken; the file gone, and the next start not limited.
async function startedAgain(s: Stand): Promise<void> {
  s.w.config((c) => void (c.agent.probe_s = 1));
  s.devin.asks = [{ detail: "finished" }];
  let granted = false;
  await run(s, () => {
    if (!granted && s.w.log.includes(PASSED)) {
      granted = true;
      s.w.grant("build", {});
    }
    return s.w.reports.length > 0;
  }, QUOTA_MS);
  expect(s.w.limitedFlags[0]).toBe(true);
  expect(asked(s)).toEqual([QUOTA_BODY]);
  expect(s.devin.created).toHaveLength(2);
  expect(s.devin.created[0]).toEqual(QUOTA_BODY);
  expect(result(s)).toMatchObject({ failed_step: null });
  expect(count(s, PASSED)).toBe(1);
  expect(existsSync(quotaFile(s))).toBe(false);

  const flags = s.w.limitedFlags.length;
  const lines = s.w.log.length;
  await run(s, () => s.w.limitedFlags.length > flags);
  expect(s.w.limitedFlags.slice(flags)).not.toContain(true);
  expect(s.w.log.slice(lines).some((l) => HAD_NOTHING.test(l))).toBe(false);
  expect(asked(s)).toHaveLength(1);
}

test.each([
  ["started again after the hour", (): string => `${Date.now() - 1_000}\n`, "at once"],
  ["started again with a file that holds no time", (): string => "soon\n", "at once"],
  ["started again with a time beyond the hour", (): string => `${Date.now() + 10 * QUOTA_ASK_MS}\n`, "at 2"],
] as const)("%s: one tiny session, then back at work", { timeout: 2 * T }, async (_name, text, asking) => {
  const s = await stand([{ detail: "finished", output: { outcome: "no-change", note: "Already done." } }]);
  writeFileSync(quotaFile(s), text(), { mode: 0o600 });
  await startedAgain(s);
  expect(s.w.log.find((l) => HAD_NOTHING.test(l))).toMatch(new RegExp(`^devin: the account had nothing left: limited, asking ${asking}`));
});

test("started again with a quota file that cannot be read or written: nothing left, asked at once, and each failure one log line", { timeout: 2 * T }, async () => {
  const s = await stand([]);
  s.w.config((c) => void (c.agent.probe_s = 1));
  mkdirSync(quotaFile(s));
  s.devin.asks = [OUT, { detail: "finished" }];
  expect(await run(s, () => s.w.log.includes(PASSED), QUOTA_MS)).toBe(0);
  expect(s.w.limitedFlags[0]).toBe(true);
  expect(asked(s)).toEqual([QUOTA_BODY, QUOTA_BODY]);
  expect(s.w.log).toContain("devin: the quota file could not be read (EISDIR): nothing left, the question due");
  expect(s.w.log).toContain("devin: the account had nothing left: limited, asking at once");
  expect(s.w.log.filter((l) => l.startsWith("devin: the quota file could not be written ("))).toHaveLength(2);
  expect(s.w.log.filter((l) => l.startsWith("devin: the quota file could not be removed ("))).toHaveLength(1);
});
