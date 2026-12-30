// A runner's check of a doctor's proposal (check.ts, #406), against the fake server and the scripted agent: what the
// sandbox holds, what is sent, and every way a check ends with nothing sent. All on the local sandbox.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { NOTE_MAX } from "../core/door.ts";
import { QUESTIONS, type Answers } from "../core/types.ts";
import { holdsToken, LEAK_NOTE } from "./account.ts";
import { CHECK_PROMPT } from "./check-prompt.ts";
import {
  CHECK_WALL_MS, CheckMemory, checkFiles, checkOnce, COPY_MS, parseCheck, POSTS, PROBE_LIMIT_MS, RETRY_MS, TEARDOWN_MS, UNSEEN_MAX_MS, type CheckDeps,
} from "./check.ts";
import { runOnce, type Deps } from "./main.ts";
import type { OpenProposal } from "./replies.ts";
import type { Sandbox } from "./sandbox.ts";
import { HttpServer, SERVER_TIMEOUTS_MS, ServerHttpError } from "./server.ts";
import { local, nothingLeft, T, waitFor, watched, type Watch } from "./test/helpers.ts";
import { FAKE_AGENT, world, type World } from "./test/world.ts";
import { HOUR_MS, STUCK_MS, waits } from "../core/test/load.ts";
import { tempDir } from "../core/test/temp.ts";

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
    d: { server, config, sandboxes, tokenFile: runner.token_file, workDir: runner.work_dir, memory: new CheckMemory(), log, retryMs: 1 },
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
    // Words that look like keys are the note's, and newlines and tabs are the server's to take.
    const note = 'a "within_ask": false, \\" and {"note": 1}\n\t: end';
    expect(parseCheck(form({ note }))).toEqual({ ...YES, note });
  });

  const without = (k: string) => JSON.stringify(Object.fromEntries(Object.entries(YES).filter(([x]) => x !== k)));
  test.each<[string, string]>([
    ["bad JSON", "yes"], ["nothing", ""], ["a code fence", `\`\`\`json\n${form()}\n\`\`\``], ["two objects", form() + form()],
    ["null", "null"], ["a list", `[${form()}]`], ["a string", JSON.stringify(form())],
    ...[...QUESTIONS, "note"].map((k): [string, string] => [`no ${k}`, without(k)]),
    ["an extra key", form({ verdict: "pass" })],
    ...[...QUESTIONS, "note"].map((k): [string, string] => [`${k} twice`, form().replace("{", `{${JSON.stringify(k)}: false, `)]),
    ["a no after its yes", form().replace(/}$/, ', "within_ask": false}')],
    ["a key twice, once with an escape", form().replace("{", '{"within\\u005fask": false, ')],
    ["the same answer twice", form().replace("{", '{"small_enough" : true, ')],
    ["a note with a control character", form({ note: "a\rb" })], ["a note with an escape code", form({ note: "\u001b[31mno" })],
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
    // The whole log: nothing the model wrote is in it.
    expect(s.w.log).toEqual(["runner: P12: checking the fix proposed for T154, try 1", "runner: P12: check.json is not a valid form, nothing is sent"]);
    expect(probes(s.w)).toBe(0);
    await nothingLeft(s.w);
  }, T);

  test("a form that is a link once copied out is no valid form: nothing is sent, and its target is not read [local]", async () => {
    const outside = tempDir("check-outside-");
    const target = join(outside, "check.json");
    writeFileSync(target, form());
    const old = new Date("2001-01-01T00:00:00Z");
    utimesSync(target, old, statSync(target).mtime);
    const s = await stand({ job: { "check.json": form() } }, [open()], {
      copiedOut: (to) => {
        rmSync(to);
        symlinkSync(target, to);
      },
    });
    expect(await checkOnce(s.d, going().signal)).toBeNull();
    expect(s.w.answers).toEqual([]);
    expect(s.w.log.at(-1)).toBe("runner: P12: check.json is not a valid form, nothing is sent");
    expect(statSync(target).atimeMs).toBe(old.getTime());
  }, T);

  // Each writes a valid form with four yeses first.
  test.each<[string, object, number | undefined]>([
    ["exits 1", { exit: 1 }, undefined],
    ["ends in an error", { is_error: true }, undefined],
    ["has no result line", { no_result: true }, undefined],
    ["runs past the wall limit", { sleep_ms: HOUR_MS }, 3_000],
  ])("a session that %s sends nothing, whatever form it left; the probe passes and the runner is not limited [local]", async (_, script, wallMs) => {
    const s = await stand({ job: { "check.json": form() }, result: "THE MODEL'S WORDS", ...script });
    expect(await checkOnce({ ...s.d, ...(wallMs === undefined ? {} : { wallMs, copyMs: 2_000 }) }, going().signal)).toBeNull();
    expect(existsSync(join(s.seen, "args")), "the session ran").toBe(true);
    expect(s.w.answers).toEqual([]);
    expect(s.w.log.filter((l) => /^runner: P12: nothing is sent: session failed: .*$/.test(l))).toHaveLength(1);
    expect(s.w.log.join("\n")).not.toMatch(/THE MODEL'S WORDS|removes the cause/);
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
    expect(walls).toHaveLength(1);
    expect(walls[0]).toBeLessThanOrEqual(CHECK_WALL_MS - COPY_MS - 290);
    expect(walls[0]).toBeGreaterThan(CHECK_WALL_MS - COPY_MS - 20_000);
  }, T);

  test("a machine that starts too slowly for a session gets none, and no probe [local]", async () => {
    let made = 0;
    const s = await stand({ job: { "check.json": form() } }, [open()], { created: () => void made++ });
    const inner = s.d.sandboxes;
    s.d.sandboxes = { create: () => new Promise((r) => setTimeout(r, 300)).then(() => inner.create()) };
    expect(await checkOnce({ ...s.d, wallMs: 5_000, copyMs: 4_800 }, going().signal)).toBeNull();
    expect(made).toBe(1);
    expect(existsSync(s.seen)).toBe(false);
    expect(s.w.log.at(-1)).toBe("runner: P12: its machine took too long to start: no session");
    await nothingLeft(s.w);
  }, T);

  test("a machine whose start hangs is ended at the limit; one that does not even end is left behind [local]", async () => {
    const asked = waits();
    for (const ends of [true, false]) {
      const s = await stand({});
      let told = false;
      s.d.sandboxes = {
        create: (signal) => new Promise((_, reject) => signal!.addEventListener("abort", () => {
          told = true;
          if (ends) reject(new Error("limactl start failed"));
        })),
      };
      const started = performance.now();
      expect(await checkOnce({ ...s.d, wallMs: 300, teardownMs: 300 }, going().signal)).toBeNull();
      expect(told).toBe(true);
      expect(performance.now() - started).toBeLessThan(STUCK_MS);
      expect(s.w.log).toContain("runner: check: its limit of 0.3 s has passed: it is ended");
      expect(probes(s.w)).toBe(0);
      expect(s.w.log.filter((l) => l.includes("goes on without waiting"))).toHaveLength(ends ? 0 : 1);
      expect(asked).toContain(600); // wallMs + teardownMs
      asked.splice(0);
    }
  });

  test("a probe's machine whose start hangs is ended at the probe's limit [local]", async () => {
    const s = await stand({ exit: 1 });
    const inner = s.d.sandboxes;
    let made = 0;
    let ended = false;
    s.d.sandboxes = {
      create: (signal) => (made++ === 0 ? inner.create() : new Promise((_, reject) => signal?.addEventListener("abort", () => ((ended = true), reject(new Error("limactl start failed")))))),
    };
    expect(await checkOnce({ ...s.d, probeMs: 300, teardownMs: 300 }, going().signal)).toBeNull();
    expect(ended).toBe(true);
    expect(s.w.log.filter((l) => l.includes("without waiting for it"))).toEqual([]);
  }, T);

  test("a probe is ended at its own limit, and then says nothing of the account [local]", async () => {
    const s = await stand({ exit: 1 });
    const inner = s.d.sandboxes;
    let made = 0;
    s.d.sandboxes = {
      create: async () => {
        const box = await inner.create();
        const hangs = made++ === 1;
        return Object.assign(Object.create(box) as Sandbox, hangs ? { exec: (_: unknown, o: Parameters<Sandbox["exec"]>[1]) => box.exec(["sleep", String(HOUR_MS / 1000)], o) } : {});
      },
    };
    const started = performance.now();
    expect(await checkOnce({ ...s.d, probeMs: 500 }, going().signal)).toBeNull();
    expect(performance.now() - started).toBeLessThan(STUCK_MS);
    expect(made).toBe(2);
    await nothingLeft(s.w);
  });

  // From one lease request, the last time the server saw the runner, to the next: every limit in between, one after another.
  test("the longest a checking runner goes unseen is 510 s, well under the 600 s that raise `no-runner`", () => {
    const posts = POSTS * SERVER_TIMEOUTS_MS.report + RETRY_MS + 2 * RETRY_MS;
    expect(UNSEEN_MAX_MS).toBe(SERVER_TIMEOUTS_MS.lease + SERVER_TIMEOUTS_MS.heartbeat + CHECK_WALL_MS + TEARDOWN_MS + Math.max(PROBE_LIMIT_MS + TEARDOWN_MS, posts));
    expect(UNSEEN_MAX_MS).toBe(510_000);
    for (const f of ["factory.config.json", "factory.deploy.json"]) {
      const { timers } = JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));
      expect(UNSEEN_MAX_MS, f).toBeLessThanOrEqual(timers.no_runner_s * 1000 - 60_000);
      // After a job: from its last heartbeat, through its report, to the check's end.
      const afterJob = UNSEEN_MAX_MS - SERVER_TIMEOUTS_MS.lease + timers.heartbeat_s * 1000 + SERVER_TIMEOUTS_MS.report;
      expect(afterJob, f).toBe(530_000);
      expect(afterJob, f).toBeLessThanOrEqual(timers.no_runner_s * 1000 - 60_000);
    }
  });

  const b64 = Buffer.from(TOKEN).toString("base64");
  test.each<[string, object]>([
    ["the note", { job: { "check.json": form({ note: `see ${TOKEN}` }) } }],
    ["the note, encoded", { job: { "check.json": form({ note: b64 }) } }],
    ["a form that is not valid", { job: { "check.json": TOKEN } }],
    ["the last message", { job: { "check.json": form() }, result: `done ${TOKEN}` }],
    ["the file of a failed session", { job: { "check.json": form({ note: TOKEN }) }, exit: 1 }],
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
    writeFileSync(join(s.w.dir, "script.json"), JSON.stringify({ job: { "check.json": form() }, pidfile: pid, sleep_ms: HOUR_MS }));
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
    writeFileSync(join(s.w.dir, "script.json"), JSON.stringify({ job: { "check.json": form() }, pidfile: pid, sleep_ms: HOUR_MS }));
    const stop = going();
    const done = checkOnce(s.d, stop.signal);
    await waitFor(() => existsSync(pid));
    stop.abort();
    expect(await done).toBeNull();
    expect(s.w.answers).toEqual([]);
    await nothingLeft(s.w, pid);
  }, T);

  test("a proposal that closes while the form is copied out: the form is not sent [local]", async () => {
    const s = await stand({ job: { "check.json": form() } });
    const inner = s.d.sandboxes;
    s.d.sandboxes = {
      create: async () => {
        const box = await inner.create();
        return Object.assign(Object.create(box) as Sandbox, { copyOut: async (...a: Parameters<Sandbox["copyOut"]>) => {
          await box.copyOut(...a);
          s.w.proposals = [];
          await waitFor(() => s.w.log.some((l) => l.includes("closed while it was checked")));
        } });
      },
    };
    expect(await checkOnce({ ...s.d, askMs: 20 }, going().signal)).toBeNull();
    expect(s.w.answers).toEqual([]);
  }, T);

  // Asking marks no runner as seen (server/door-api.ts), so it has no use once the session is over.
  test("a failed session's machine is gone, and the asking over, before the probe's machine is made [local]", async () => {
    const events: string[] = [];
    const s = await stand({ exit: 1 }, [open()], {
      created: () => void events.push("made"),
      destroyed: () => void events.push("destroyed"),
      exec: (_, n) => (n === 1 && events.push(`asked ${s.w.calls.length}`), undefined),
    });
    const inner = s.d.sandboxes;
    let made = 0;
    s.d.sandboxes = { create: async () => (made++ === 1 && await new Promise((r) => setTimeout(r, 300)), inner.create()) };
    let asked = 0;
    const server = s.d.server;
    s.d.server = { proposals: () => (made > 1 && asked++, server.proposals()), answer: (...a) => server.answer(...a) };
    await checkOnce({ ...s.d, askMs: 20 }, going().signal);
    expect(events.slice(0, 3)).toEqual(["made", "destroyed", "made"]);
    expect(asked).toBe(0);
  }, T);

  test("what an earlier runner left in the check's directory does not reach the sandbox [local]", async () => {
    const s = await stand({ job: { "check.json": form({ small_enough: false }) } });
    const left = join(s.d.workDir, "check-12-1");
    mkdirSync(join(left, "job"), { recursive: true });
    for (const f of ["job/old.md", "check.json"]) writeFileSync(join(left, f), form());
    await checkOnce(s.d, going().signal);
    expect(readFileSync(join(s.seen, "job"), "utf8")).not.toContain("old.md");
    expect(sent(s.w)).toEqual([{ ...YES, small_enough: false }]);
    await nothingLeft(s.w);
  }, T);

  test("a sandbox that cannot be removed does not lose the form [local]", async () => {
    const s = await stand({ job: { "check.json": form() } });
    const inner = s.d.sandboxes;
    s.d.sandboxes = { create: async () => Object.assign(Object.create(await inner.create()) as Sandbox, { destroy: () => Promise.reject(new Error("limactl delete failed")) }) };
    await checkOnce(s.d, going().signal);
    expect(sent(s.w)).toEqual([YES]);
    expect(existsSync(join(s.d.workDir, "check-12-1"))).toBe(false);
  }, T);

  // The reviewer's two sequences: the first session says no and it cannot be delivered; the second would have said yes.
  test.each<[string, (number | "drop")[], number]>([
    ["five 503s", [503, 503, 503, 503, 503], POSTS], ["one 400", [400], 1], ["no reply at all", ["drop", "drop", "drop"], POSTS],
  ])("a no that is not delivered (%s) is never judged again: no pass follows [local]", async (_, statuses, posts) => {
    let sessions = 0;
    const s = await stand({ job: { "check.json": form({ weakens_nothing: false }) } }, [open()], { created: () => void sessions++ });
    s.w.answerWith = statuses;
    await checkOnce(s.d, going().signal);
    writeFileSync(join(s.w.dir, "script.json"), JSON.stringify({ job: { "check.json": form() } }));
    for (let i = 0; i < 3; i++) await checkOnce(s.d, going().signal);
    expect(sessions).toBe(1);
    expect(s.w.answers).toHaveLength(posts);
    for (const a of sent(s.w)) expect(a).toEqual({ ...YES, weakens_nothing: false });
    expect(s.w.proposals).toHaveLength(1); // still open, without this runner's pass
  }, T);

  // The check's own limit takes the form away after it was read: the machine is slow to go, or the limit passes in the copy.
  test.each(["destroy", "copyOut"] as const)("a no read just before the limit, with a %s that outlasts it, is never judged again: nothing is sent [local]", async (slow) => {
    let sessions = 0;
    const s = await stand({ job: { "check.json": form({ weakens_nothing: false }) } });
    const inner = s.d.sandboxes;
    s.d.sandboxes = {
      create: async () => {
        const box = await inner.create();
        if (sessions++ > 0) return box;
        const wait = () => waitFor(() => s.w.log.some((l) => l.includes(slow === "destroy" ? "without waiting for it" : "limit of")));
        return Object.assign(Object.create(box) as Sandbox, slow === "destroy"
          ? { destroy: () => wait().then(() => box.destroy()) }
          : { copyOut: (...a: Parameters<Sandbox["copyOut"]>) => box.copyOut(...a).then(wait) });
      },
    };
    expect(await checkOnce({ ...s.d, wallMs: 2_500, copyMs: 0, teardownMs: 200 }, going().signal)).toBeNull();
    expect(readFileSync(join(s.seen, "args"), "utf8")).not.toBe(""); // the session ran
    writeFileSync(join(s.w.dir, "script.json"), JSON.stringify({ job: { "check.json": form() } }));
    for (let i = 0; i < 2; i++) await checkOnce(s.d, going().signal);
    expect(s.w.answers).toEqual([]);
    expect(sessions).toBe(1);
  }, T);

  test("the token's no, not delivered, is never judged again either [local]", async () => {
    const s = await stand({ job: { "check.json": TOKEN } });
    s.w.answerWith = [400];
    await checkOnce(s.d, going().signal);
    writeFileSync(join(s.w.dir, "script.json"), JSON.stringify({ job: { "check.json": form() } }));
    await checkOnce(s.d, going().signal);
    expect(sent(s.w).map((a) => a.note)).toEqual([LEAK_NOTE]);
  }, T);

  test("a runner without `review` checks nothing and says so once; a server from before the door is no news [local]", async () => {
    for (const [status, lines] of [[403, 1], [401, 0], [404, 0]] as const) {
      const s = await stand({});
      s.w.checkerStatus = status;
      for (let i = 0; i < 3; i++) await checkOnce(s.d, going().signal);
      expect(s.w.log).toEqual(Array(lines).fill("runner: check: the server refuses this runner's key (403): it is registered without `review`, so it checks no proposal"));
    }
  }, T);

  test.each([400, 401, 403, 404, 409, 410])("a %i to the answer is final: it is not sent again [local]", async (status) => {
    const s = await stand({ job: { "check.json": form() } });
    s.w.answerWith = [status];
    expect(await checkOnce(s.d, going().signal)).toBeNull();
    expect(s.w.answers).toHaveLength(1);
    expect(s.w.log.at(-1)).toBe(`runner: P12: answer: ServerHttpError: server checker/proposals/12/answer: ${status} (as the test says); not sent again`);
  }, T);

  test.each<[(number | "drop")[]]>([[["drop", 500]], [[429, 408]]])("an answer that gets %j is sent again, the same under the same key [local]", async (statuses) => {
    const s = await stand({ job: { "check.json": form() } });
    s.w.answerWith = [...statuses];
    await checkOnce(s.d, going().signal);
    expect(sent(s.w)).toEqual([YES, YES, YES]);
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
  test("a lease request first, then one check, then the next lease request [local]", async () => {
    const s = await stand({ job: { "check.json": form() } }, [open(12), open(13)]);
    const stop = going();
    for (let i = 0; i < 3; i++) await runOnce(s.runner, stop.signal);
    expect(s.w.calls).toEqual([
      "POST /runner/lease", "GET /checker/proposals", "POST /checker/proposals/12/answer",
      "POST /runner/lease", "GET /checker/proposals", "POST /checker/proposals/13/answer",
      "POST /runner/lease", "GET /checker/proposals",
    ]);
  }, T);

  // A full queue would otherwise leave every proposal to run out of time.
  test("a job each time: one check follows each, and the next lease request comes before the next check [local]", async () => {
    const s = await stand({ job: { "check.json": form() } }, [open(12), open(13)]);
    for (let i = 0; i < 3; i++) s.w.grant("build", {}); // each changes nothing
    const stop = going();
    for (let i = 0; i < 3; i++) await runOnce(s.runner, stop.signal);
    expect(s.w.calls).toEqual([
      "POST /runner/lease", "POST /runner/report", "GET /checker/proposals", "POST /checker/proposals/12/answer",
      "POST /runner/lease", "POST /runner/report", "GET /checker/proposals", "POST /checker/proposals/13/answer",
      "POST /runner/lease", "POST /runner/report", "GET /checker/proposals",
    ]);
  }, T);

  test.each([
    ["a reply that refuses it", () => Promise.resolve({ accepted: false, reason: "duplicate" })],
    ["a final error", () => Promise.reject(new ServerHttpError("report", 409, "stale"))],
  ] as const)("no check follows a job whose report was refused: %s [local]", async (_, report) => {
    const s = await stand({ job: { "check.json": form() } });
    s.w.grant("build", {});
    s.runner.server = Object.assign(Object.create(s.runner.server), { report });
    await runOnce(s.runner, going().signal);
    expect(s.w.log.some((l) => /report (refused|rejected)/.test(l))).toBe(true);
    expect(s.w.calls).toEqual(["POST /runner/lease"]);
  }, T);

  test("no check follows a job that failed for the account [local]", async () => {
    const s = await stand({ exit: 1 }, [open()], {}, false);
    s.w.grant("build", { exit: 1 });
    await runOnce(s.runner, going().signal);
    expect(s.w.reports.map((r) => r.failed_step)).toEqual(["account"]);
    expect(s.runner.limited).toMatchObject({ model: s.runner.config.models.build });
    expect(s.w.calls).toEqual(["POST /runner/lease", "POST /runner/report"]);
  }, T);

  // Its last word from the server was that it holds nothing: neither its config nor its version is known to be right.
  test("no check follows a job whose lease was lost [local]", async () => {
    const s = await stand({ job: { "check.json": form() } });
    s.w.heartbeat = () => ({ live: false });
    s.w.grant("build", { sleep_ms: HOUR_MS }, { heartbeat_s: 1 });
    await runOnce(s.runner, going().signal);
    expect(s.w.log.some((l) => l.includes("lease lost"))).toBe(true);
    expect(s.w.calls).toEqual(["POST /runner/lease"]);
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
    expect(s.w.calls).toEqual(["POST /runner/lease", "GET /checker/proposals"]);
    expect(s.w.log).toEqual([]);
  }, T);

  test("a server that cannot say what to check is still asked for work [local]", async () => {
    const s = await stand({});
    s.runner.server = Object.assign(Object.create(s.runner.server), { proposals: () => Promise.reject(new Error("fetch failed")) });
    for (let i = 0; i < 2; i++) await runOnce(s.runner, going().signal);
    expect(s.w.leases).toBe(2);
    expect(s.w.log).toEqual(["runner: check: fetch failed", "runner: check: fetch failed"]);
  }, T);

  // The server answers 409 to a runner whose config or protocol is not its own (server/runner-api.ts).
  test.each([
    { error: "config_hash mismatch", runner_config_hash: "a", server_config_hash: "b" },
    { error: "runner protocol mismatch", runner_protocol: 1, server_protocol: 2 },
  ])("a runner refused for a mismatch does not check: $error [local]", async (body) => {
    const s = await stand({ job: { "check.json": form() } });
    s.w.refuseLease = body;
    await runOnce(s.runner, going().signal); // a whole turn, with its pause of 5 s
    expect(s.w.calls).toEqual(["POST /runner/lease"]);
    expect(s.w.log).toEqual([expect.stringContaining("409")]);
  }, T);

  test("a check that shows the account failing limits the runner, and a limited runner does not check [local]", async () => {
    const s = await stand({ exit: 1 }, [open(12), open(13)], {}, false);
    await runOnce(s.runner, going().signal);
    expect(s.runner.limited).toMatchObject({ model: "claude-haiku-5-5" });
    expect(s.w.log).toContain("runner: the model account failed its probe: limited");
    s.runner.limited!.probeAt = Date.now(); // its pause ends with a probe, which passes: a whole turn, and still no check
    s.runner.config.agent.probe[s.runner.config.agent.probe.length - 1] = "0";
    s.w.calls = [];
    await runOnce(s.runner, going().signal);
    expect(s.w.calls).toEqual(["POST /runner/lease"]);
    expect(s.w.limitedFlags).toEqual([false, true]);
  }, T);

  test("a runner stopped while it asks for work does not check [local]", async () => {
    const s = await stand({});
    const stop = going();
    s.runner.server = Object.assign(Object.create(s.runner.server), { lease: () => (stop.abort(), Promise.resolve(null)) });
    await runOnce(s.runner, stop.signal);
    expect(s.w.calls).toEqual([]);
  }, T);
});
