// Runner end-to-end tests for the model account, token file, and leak scanning (see runner.test.ts).

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { isSealedLeak } from "../core/step.ts";
import type { Config } from "../core/types.ts";
import { holdsToken, LEAK_NOTE, readToken } from "./account.ts";
import { LeaseLost, runJob } from "./job.ts";
import { runOnce } from "./main.ts";
import type { Sandboxes } from "./sandbox.ts";
import { HttpServer } from "./server.ts";
import { FakeOs, PROBE_PASSES, world, world as makeWorld, type World } from "./test/world.ts";
import { tempDir } from "../core/test/temp.ts";
import { BOOT, BRANCH, jobDeps, LIMA, local, runLocal, T, waitFor, watched } from "./test/helpers.ts";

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

