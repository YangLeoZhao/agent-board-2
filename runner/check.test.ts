// A runner's check of a doctor's proposal (check.ts, #406), against the fake server and the scripted agent: what the
// sandbox holds, what is sent, and every way a check ends with nothing sent. All on the local sandbox.
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { NOTE_MAX } from "../core/door.ts";
import { QUESTIONS, type Answers } from "../core/types.ts";
import { holdsToken, LEAK_NOTE } from "./account.ts";
import { CHECK_PROMPT } from "./check-prompt.ts";
import { ASK_MS, CHECK_WALL_MS, checkFiles, checkOnce, parseCheck, POSTS, type CheckDeps } from "./check.ts";
import { runOnce, type Deps } from "./main.ts";
import type { OpenProposal } from "./replies.ts";
import { HttpServer } from "./server.ts";
import { local, nothingLeft, T, waitFor, watched, type Watch } from "./test/helpers.ts";
import { FAKE_AGENT, world, type World } from "./test/world.ts";

const YES: Answers = { addresses_failure: true, within_ask: true, weakens_nothing: true, small_enough: true, note: "It removes the cause." };
const TOKEN = "model-token-for-tests"; // World's
const form = (over: object = {}) => JSON.stringify({ ...YES, ...over });

const open = (id = 12, over: Partial<OpenProposal["proposal"]> = {}): OpenProposal => ({
  id,
  parent: { id: 154, title: "Add the sample file", body: "Make it 600000 bytes.", park_reason: "budget-work" },
  failure: [{ job: 318, step: "model", reason: "the change is 1 files and 600000 bytes" }, { job: null, step: "park", reason: "budget-work" }],
  proposal: { title: "Make the sample file smaller", body: "Why: the limit. What: 390000 bytes.", then: "retry", ...over },
});

interface Stand {
  w: World;
  d: CheckDeps;
  runner: Deps;
  seen: string; // what the session saw: `tree`, `env`, `args` and the job files
}

// The review command is a script that notes what the session was given and then acts as fake-agent.ts does on `script`.
async function stand(script: object, proposals: OpenProposal[] | null = [open()], watch: Watch = {}, probePasses = true): Promise<Stand> {
  const w = await world();
  const seen = join(w.dir, "seen");
  const agent = join(w.dir, "check-agent");
  writeFileSync(join(w.dir, "script.json"), JSON.stringify(script));
  writeFileSync(agent, `#!/bin/sh
mkdir -p '${seen}'
ls -A . > '${seen}/tree'; env > '${seen}/env'; ls -A ../job > '${seen}/job'; cp ../job/* '${seen}/'
printf '%s\\0' "$@" > '${seen}/args'
exec '${FAKE_AGENT}' -- "$(cat '${join(w.dir, "script.json")}')"
`);
  chmodSync(agent, 0o755);
  w.config((c) => {
    c.agent.review = [agent, "{model}", "{effort}", "{max_turns}", "{prompt}"];
    c.models.review = "claude-haiku-5-5";
    c.prices["claude-haiku-5-5"] = c.prices[c.models.build]!;
    if (!probePasses) c.agent.probe[c.agent.probe.length - 1] = "not a script";
  });
  w.proposals = proposals;
  const { sandboxes, config } = watched(local(w), watch);
  const runner = JSON.parse(readFileSync(w.runnerConfig(), "utf8")) as Deps["runner"];
  const server = new HttpServer(runner.server, "runner-credential", config);
  const log = (l: string) => void w.log.push(l);
  onTestFinished(() => expect(holdsToken(w.log.join("\n"), TOKEN), "the log holds the token").toBe(false));
  return {
    w, seen,
    d: { server, config, sandboxes, tokenFile: runner.token_file, workDir: runner.work_dir, tries: new Map(), log, retryMs: 1 },
    runner: { server, config, configHash: "c".repeat(64), runner, sandboxes, log },
  };
}

const going = () => {
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  return stop;
};
const probes = (w: World) => w.log.filter((l) => l.startsWith("runner: the probe ")).length;
const sent = (w: World) => w.answers.map((a) => a.body);

describe("parseCheck", () => {
  test("takes the four answers and the note, each as given", () => {
    for (const q of QUESTIONS) expect(parseCheck(form({ [q]: false }))).toEqual({ ...YES, [q]: false });
    expect(parseCheck(form({ note: "x".repeat(NOTE_MAX) }))).not.toBeNull();
    expect(parseCheck(`\n ${form({ note: "" })}\n`)).toEqual({ ...YES, note: "" });
  });

  const without = (k: string) => JSON.stringify(Object.fromEntries(Object.entries(YES).filter(([x]) => x !== k)));
  test.each<[string, string]>([
    ["bad JSON", "yes"], ["nothing", ""], ["a code fence", `\`\`\`json\n${form()}\n\`\`\``], ["two objects", form() + form()],
    ["null", "null"], ["a list", `[${form()}]`], ["a string", JSON.stringify(form())],
    ...[...QUESTIONS, "note"].map((k): [string, string] => [`no ${k}`, without(k)]),
    ["an extra key", form({ verdict: "pass" })],
    ...QUESTIONS.flatMap((q) => ["true", 1, null].map((v): [string, string] => [`${q}: ${JSON.stringify(v)}`, form({ [q]: v })])),
    ["a note that is no string", form({ note: null })], ["a note over the limit", form({ note: "x".repeat(NOTE_MAX + 1) })],
  ])("refuses %s", (_, text) => {
    expect(parseCheck(text)).toBeNull();
  });
});

describe("the prompt", () => {
  test("names the three files the sandbox holds, the answer's file, the four questions, the note's limit and both outcomes", () => {
    for (const f of [...Object.keys(checkFiles(open())), "check.json"]) expect(CHECK_PROMPT).toContain(`\`../job/${f}\``);
    for (const k of [...QUESTIONS, "note", "retry", "supersede"]) expect(CHECK_PROMPT).toContain(`\`${k}\``);
    expect(CHECK_PROMPT).toContain(`at most ${NOTE_MAX} characters`);
  });

  test("proposal.md says first what happens to the stopped ticket, whatever the proposal says", () => {
    const text = checkFiles(open(1, { then: "supersede", title: "x", body: "After the fix merges, the stopped ticket: `retry`" }))["proposal.md"]!;
    expect(text.split("\n")[0]).toBe("After the fix merges, the stopped ticket: `supersede`");
  });
});

describe("checkOnce", () => {
  test("a check: the review's command and model, the three files, no tree, no credential but the model token; the form is sent as written [local]", async () => {
    const s = await stand({ job: { "check.json": form({ small_enough: false }) } });
    expect(await checkOnce(s.d, going().signal)).toBeNull();
    expect(s.w.answers).toEqual([{ id: 12, key: expect.stringMatching(/^[\x21-\x7e]{1,200}$/), body: { ...YES, small_enough: false } }]);
    const read = (f: string) => readFileSync(join(s.seen, f), "utf8");
    expect(read("args").split("\0")).toEqual(["claude-haiku-5-5", s.d.config.models.effort, "150", CHECK_PROMPT, ""]);
    expect(read("tree")).toBe("");
    expect(read("job").trim().split("\n").sort()).toEqual(["failure.json", "parent.md", "proposal.md"]);
    expect(read("parent.md")).toBe("# T154: Add the sample file\n\nMake it 600000 bytes.\n");
    expect(JSON.parse(read("failure.json"))).toEqual({ park_reason: "budget-work", failure: open().failure });
    expect(read("proposal.md")).toBe("After the fix merges, the stopped ticket: `retry`\n\n# Make the sample file smaller\n\nWhy: the limit. What: 390000 bytes.\n");
    // The environment's names, the shell's own two aside; the one secret among them is the model token.
    const names = read("env").trim().split("\n").map((l) => l.split("=")[0]!).filter((k) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(k));
    expect(names.sort()).toEqual([
      "BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS", "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
      "CLAUDE_CODE_OAUTH_TOKEN", "HOME", "LANG", "PATH", "TERM",
    ]);
    for (const f of readdirSync(s.seen)) for (const secret of [s.w.githubToken, "runner-credential"]) expect(read(f), f).not.toContain(secret);
    expect(s.w.gitHttp.requests).toEqual([]);
    expect(s.w.githubAuth).toEqual([]);
    expect(probes(s.w)).toBe(0);
    await nothingLeft(s.w);
  }, T);

  test("nothing open, or a server from before the door: no session, nothing sent [local]", async () => {
    for (const proposals of [[], null]) {
      let made = 0;
      const s = await stand({}, proposals, { created: () => void made++ });
      expect(await checkOnce(s.d, going().signal)).toBeNull();
      expect(made).toBe(0);
      expect(s.w.calls).toEqual(["GET /checker/proposals"]);
      expect(s.w.log).toEqual([]);
    }
  }, T);

  test.each<[string, object]>([
    ["no file", {}],
    ["bad JSON", { job: { "check.json": "all four are fine" } }],
    ["a missing key", { job: { "check.json": JSON.stringify({ addresses_failure: true, within_ask: true, weakens_nothing: true, note: "" }) } }],
    ["an extra key", { job: { "check.json": form({ sure: true }) } }],
    ["an answer that is no boolean", { job: { "check.json": form({ within_ask: "true" }) } }],
    ["a long note", { job: { "check.json": form({ note: "x".repeat(NOTE_MAX + 1) }) } }],
    ["a file past its bound", { job: { "check.json": form() }, job_pad: 64 * 1024 }],
    ["a link in its place", { links: { "../job/check.json": "/etc/hostname" } }],
  ])("%s is no valid form: nothing is sent, and no probe runs [local]", async (_, script) => {
    const s = await stand(script);
    expect(await checkOnce(s.d, going().signal)).toBeNull();
    expect(s.w.answers).toEqual([]);
    expect(s.w.log.at(-1)).toBe("runner: P12: check.json is not a valid form, nothing is sent");
    expect(probes(s.w)).toBe(0);
    await nothingLeft(s.w);
  }, T);

  // Each writes a valid form with four yeses first.
  test.each<[string, object, number | undefined]>([
    ["exits 1", { exit: 1 }, undefined],
    ["ends in an error", { is_error: true }, undefined],
    ["has no result line", { no_result: true }, undefined],
    ["runs past the wall limit", { sleep_ms: 60_000 }, 1_500],
  ])("a session that %s sends nothing, whatever form it left; the probe passes and the runner is not limited [local]", async (_, script, wallMs) => {
    const s = await stand({ job: { "check.json": form() }, ...script });
    expect(await checkOnce({ ...s.d, ...(wallMs === undefined ? {} : { wallMs }) }, going().signal)).toBeNull();
    expect(existsSync(join(s.seen, "args")), "the session ran").toBe(true);
    expect(s.w.answers).toEqual([]);
    expect(s.w.log.filter((l) => l.includes("the session failed, nothing is sent"))).toHaveLength(1);
    expect(s.w.log).toContain("runner: the probe passed");
    await nothingLeft(s.w);
  }, T);

  test("a failed session whose probe fails says so: the account [local]", async () => {
    const s = await stand({ job: { "check.json": form() }, exit: 1 }, [open()], {}, false);
    expect(await checkOnce(s.d, going().signal)).toBe("account");
    expect(s.w.answers).toEqual([]);
    expect(s.w.log).toContain("runner: the probe failed");
  }, T);

  test("a sandbox that cannot be made sends nothing, and ends there [local]", async () => {
    const s = await stand({ job: { "check.json": form() } });
    s.d.sandboxes = { create: () => Promise.reject(new Error("limactl start failed")) };
    expect(await checkOnce(s.d, going().signal)).toBeNull();
    expect(s.w.answers).toEqual([]);
    expect(s.w.log.at(-1)).toBe("runner: check: limactl start failed");
  }, T);

  test("the sandbox's start counts towards the wall limit [local]", async () => {
    const walls: number[] = [];
    const s = await stand({ job: { "check.json": form() } });
    const inner = s.d.sandboxes;
    s.d.sandboxes = {
      create: async () => {
        await new Promise((r) => setTimeout(r, 300));
        const box = await inner.create();
        return Object.assign(Object.create(box), { exec: (argv: readonly string[], o: Parameters<typeof box.exec>[1]) => (walls.push(o.timeoutMs), box.exec(argv, o)) });
      },
    };
    await checkOnce(s.d, going().signal);
    expect(CHECK_WALL_MS).toBeLessThan(s.d.config.timers.no_runner_s * 1000);
    expect(walls).toHaveLength(1);
    expect(walls[0]).toBeLessThanOrEqual(CHECK_WALL_MS - 290);
    expect(walls[0]).toBeGreaterThan(CHECK_WALL_MS - 20_000);
  }, T);

  const b64 = Buffer.from(TOKEN).toString("base64");
  test.each<[string, object]>([
    ["the note", { job: { "check.json": form({ note: `see ${TOKEN}` }) } }],
    ["the note, encoded", { job: { "check.json": form({ note: b64 }) } }],
    ["a form that is not valid", { job: { "check.json": TOKEN } }],
    ["the last message", { job: { "check.json": form() }, result: `done ${TOKEN}` }],
    ["the last message of a failed session", { job: { "check.json": form() }, result: `${"x".repeat(3000)}${TOKEN}`, exit: 1 }],
  ])("the model token in %s: a no with the fixed note is sent, and logged [local]", async (_, script) => {
    const s = await stand(script);
    expect(await checkOnce(s.d, going().signal)).toBeNull();
    expect(sent(s.w)).toEqual([{ addresses_failure: false, within_ask: false, weakens_nothing: false, small_enough: false, note: LEAK_NOTE }]);
    expect(s.w.log.filter((l) => l.includes("the model token is in the session's output"))).toHaveLength(1);
  }, T);

  test("while it checks it goes on asking; the proposal closing stops the session, and nothing is sent [local]", async () => {
    const s = await stand({});
    const pid = join(s.w.dir, "pid");
    writeFileSync(join(s.w.dir, "script.json"), JSON.stringify({ job: { "check.json": form() }, pidfile: pid, sleep_ms: 60_000 }));
    const done = checkOnce({ ...s.d, askMs: 50 }, going().signal);
    await waitFor(() => existsSync(pid));
    const asked = s.w.calls.length;
    await waitFor(() => s.w.calls.length > asked + 2); // still open: the session goes on
    expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).not.toThrow();
    s.w.proposals = [open(13)];
    expect(await done).toBeNull();
    expect(new Set(s.w.calls)).toEqual(new Set(["GET /checker/proposals"]));
    expect(s.w.log.filter((l) => l.includes("closed while it was checked"))).toHaveLength(1);
    expect(probes(s.w)).toBe(0);
    await nothingLeft(s.w, pid);
  }, T);

  test("a server that fails while it is checked closes nothing: the form is still sent [local]", async () => {
    const s = await stand({ job: { "check.json": form() }, sleep_ms: 500 });
    const inner = s.d.server;
    let asks = 0;
    s.d.server = { proposals: () => (asks++ === 0 ? inner.proposals() : Promise.reject(new Error("fetch failed"))), answer: (...a) => inner.answer(...a) };
    await checkOnce({ ...s.d, askMs: 50 }, going().signal);
    expect(asks).toBeGreaterThan(1);
    expect(sent(s.w)).toEqual([YES]);
  }, T);

  test("the runner stopping stops the session, and nothing is sent [local]", async () => {
    const s = await stand({});
    const pid = join(s.w.dir, "pid");
    writeFileSync(join(s.w.dir, "script.json"), JSON.stringify({ job: { "check.json": form() }, pidfile: pid, sleep_ms: 60_000 }));
    const stop = going();
    const done = checkOnce(s.d, stop.signal);
    await waitFor(() => existsSync(pid));
    stop.abort();
    expect(await done).toBeNull();
    expect(s.w.answers).toEqual([]);
    await nothingLeft(s.w, pid);
  }, T);

  test("it asks often enough to stay seen: well inside the server's two minutes", () => {
    expect(ASK_MS).toBe(30_000);
  });

  test.each([400, 401, 403, 404, 409, 410])("a %i to the answer is final: it is not sent again [local]", async (status) => {
    const s = await stand({ job: { "check.json": form() } });
    s.w.answerWith = [status];
    expect(await checkOnce(s.d, going().signal)).toBeNull();
    expect(s.w.answers).toHaveLength(1);
    expect(s.w.log.at(-1)).toBe(`runner: P12: answer: ServerHttpError: server checker/proposals/12/answer: ${status} (as the test says); not sent again`);
  }, T);

  test("an answer that gets no reply, or a server error, is sent again under the same key [local]", async () => {
    const s = await stand({ job: { "check.json": form() } });
    s.w.answerWith = ["drop", 500, 429];
    await checkOnce(s.d, going().signal);
    expect(sent(s.w)).toEqual([YES, YES, YES, YES]);
    expect(new Set(s.w.answers.map((a) => a.key)).size).toBe(1);
    expect(s.w.log.at(-1)).toBe("runner: P12: answered: pass");
  }, T);

  test("a server out of reach is given up after a few attempts [local]", async () => {
    const s = await stand({ job: { "check.json": form() } });
    s.w.answerWith = Array<"drop">(20).fill("drop");
    expect(await checkOnce(s.d, going().signal)).toBeNull();
    expect(s.w.answers).toHaveLength(POSTS);
    expect(s.w.log.at(-1)).toMatch(/; not sent again$/);
  }, T);

  test("a proposal is tried twice in a process, then the next one [local]", async () => {
    const s = await stand({}, [open(12), open(13)]);
    for (let i = 0; i < 5; i++) await checkOnce(s.d, going().signal);
    expect(s.w.log.filter((l) => l.includes("checking the fix")).map((l) => l.replace("runner: ", ""))).toEqual([
      "P12: checking the fix proposed for T154, try 1", "P12: checking the fix proposed for T154, try 2",
      "P13: checking the fix proposed for T154, try 1", "P13: checking the fix proposed for T154, try 2",
    ]);
  }, T);
});

describe("runOnce", () => {
  test("one check, then a lease request, before the next check [local]", async () => {
    const s = await stand({ job: { "check.json": form() } }, [open(12), open(13)]);
    const stop = going();
    for (let i = 0; i < 3; i++) await runOnce(s.runner, stop.signal);
    expect(s.w.calls).toEqual([
      "GET /checker/proposals", "POST /checker/proposals/12/answer", "POST /runner/lease",
      "GET /checker/proposals", "POST /checker/proposals/13/answer", "POST /runner/lease",
      "GET /checker/proposals", "POST /runner/lease",
    ]);
  }, T);

  test("its tries are remembered from one turn to the next [local]", async () => {
    let made = 0;
    const s = await stand({}, [open()], { created: () => void made++ });
    const stop = going();
    for (let i = 0; i < 4; i++) await runOnce(s.runner, stop.signal);
    expect(made).toBe(2);
    expect(s.w.leases).toBe(4);
  }, T);

  test("a server from before the door is leased from as ever [local]", async () => {
    const s = await stand({}, null);
    await runOnce(s.runner, going().signal);
    expect(s.w.calls).toEqual(["GET /checker/proposals", "POST /runner/lease"]);
    expect(s.w.log).toEqual([]);
  }, T);

  test("a server that cannot say what to check is still asked for work [local]", async () => {
    const s = await stand({});
    s.runner.server = Object.assign(Object.create(s.runner.server), { proposals: () => Promise.reject(new Error("fetch failed")) });
    await runOnce(s.runner, going().signal);
    expect(s.w.calls).toEqual(["POST /runner/lease"]);
    expect(s.w.log).toEqual(["runner: check: fetch failed"]);
  }, T);

  test("a check that shows the account failing limits the runner at once, and a limited runner does not check [local]", async () => {
    const s = await stand({ exit: 1 }, [open(12), open(13)], {}, false);
    for (const leases of [1, 2]) {
      const stop = going();
      void waitFor(() => s.w.leases === leases).then(() => stop.abort()); // or it would pause for 25 s
      await runOnce(s.runner, stop.signal);
    }
    expect(s.runner.limited).toMatchObject({ model: "claude-haiku-5-5" });
    expect(s.w.limitedFlags).toEqual([true, true]);
    expect(s.w.calls).toEqual(["GET /checker/proposals", "POST /runner/lease", "POST /runner/lease"]);
    expect(s.w.log).toContain("runner: the model account failed its probe: limited");
  }, T);

  test("a runner stopped while it checks asks for no work [local]", async () => {
    const s = await stand({ sleep_ms: 60_000 });
    const stop = going();
    const done = runOnce(s.runner, stop.signal);
    await waitFor(() => existsSync(join(s.seen, "args")));
    stop.abort();
    await done;
    expect(s.w.leases).toBe(0);
  }, T);
});
