// The Devin adapter against the runner's fake factory and git server and a fake
// of Devin's API (test/fake-devin.ts). Devin's pushes are made by the fake.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import type { BuildResult, JobContext } from "../core/types.ts";
import { main } from "./devin-main.ts";
import { DEVIN_LABEL, parseArgs, plist } from "./launchd.ts";
import { NUDGE, OUTPUT_SCHEMA, promptText } from "./devin.ts";
import { FakeDevin, KEY, ORG, type Step } from "./test/fake-devin.ts";
import { FakeOs, git, world, type World } from "./test/world.ts";

const BRANCH = "factory/T12-1";
const SCRATCH = "devin/T12-j40";
const T = 30_000;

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

async function stand(plan: Step[]): Promise<Stand> {
  const w = await world();
  const devin = new FakeDevin(w);
  await devin.serve();
  devin.plan = plan;
  const r = JSON.parse(readFileSync(w.runnerConfig(), "utf8")) as Record<string, string>;
  writeFileSync(join(w.dir, "devin-api-key"), `${KEY}\n`, { mode: 0o600 });
  writeFileSync(join(w.dir, "devin-settings.json"), JSON.stringify({ org_id: ORG, max_acu_limit: 7 }));
  const config = join(w.dir, "devin.json");
  writeFileSync(config, JSON.stringify({
    server: r.server, credential_file: r.credential_file, key_file: join(w.dir, "devin-api-key"), settings_file: join(w.dir, "devin-settings.json"),
    work_dir: r.work_dir, github_api: r.github_api, git_url: r.git_url, factory_config: r.factory_config, devin_api: devin.url,
  }));
  return { w, devin, config };
}

// Runs the adapter until `done` holds (by default, a report), then stops it.
async function run(s: Stand, done: () => boolean = () => s.w.reports.length > 0): Promise<number> {
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  void until(done, T).finally(() => stop.abort());
  return main([s.config], new FakeOs(), stop.signal, (l) => s.w.log.push(l), 20);
}

const result = (s: Stand) => s.w.reports.at(-1) as BuildResult;
const finished = (note = "Done."): Step => ({ detail: "finished", output: { outcome: "pushed", note } });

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
  expect(c).toMatchObject({ title: "T12: Add a feature", repos: ["owner/name"], tags: ["factory", "T12", "J40"], max_acu_limit: 7, structured_output_schema: OUTPUT_SCHEMA, structured_output_required: true });
  expect(c.prompt).toContain(`Work on the branch \`${SCRATCH}\``);
  expect(c.prompt).toContain("The ticket: Add a feature\nThe body.");
  expect([...s.devin.auth]).toEqual([`Bearer ${KEY}`]);
  keyKept(s);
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

test("the API key in a commit message is a leak: nothing reaches the ticket's branch", { timeout: T }, async () => {
  const s = await stand([{ detail: "finished", push: { "src/b.ts": "x\n" }, message: `key ${KEY}` }]);
  s.w.grant("build", {});
  await run(s);
  expect(result(s)).toMatchObject({ pushed: null, failed_step: "model", leak: true });
  expect(s.w.head(BRANCH)).toBeNull();
  keyKept(s);
});

test("after a restart, a stray session is ended before any lease, and a stray scratch branch with the next job", { timeout: T }, async () => {
  const s = await stand([finished()]);
  s.devin.leftOver("devin-old", "running", ["factory", "T9", "J33"]);
  s.devin.leftOver("devin-done", "exit", ["factory", "T8", "J32"]);
  s.devin.leftOver("devin-mine", "running", ["not-ours"]);
  s.w.commit("devin/T9-j33", { "src/old.ts": "old\n" });
  await run(s, () => s.devin.deleted.length > 0);
  expect(s.devin.deleted).toEqual(["devin-old"]);
  expect(s.w.log.some((l) => l.includes("ended stray session devin-old (T9 J33)"))).toBe(true);
  s.w.grant("build", {});
  await run(s);
  expect(s.w.head("devin/T9-j33")).toBeNull();
});

test("a review job is refused as a failure, and no session is started", { timeout: T }, async () => {
  const s = await stand([finished()]);
  s.w.grant("review", {}, { head_at_lease: s.w.main_sha });
  await run(s);
  expect(s.w.reports.at(-1)).toMatchObject({ verdict: null, failed_step: "clone" });
  expect(s.devin.created).toEqual([]);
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
