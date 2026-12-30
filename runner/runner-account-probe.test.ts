// Runner end-to-end tests for repeated account probes while limited (split from runner-account.test.ts, #248).

import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import type { Config } from "../core/types.ts";
import { waits } from "../core/test/load.ts";
import { holdsToken } from "./account.ts";
import { LIMITED_PAUSE_MS, runOnce } from "./main.ts";
import type { Sandboxes } from "./sandbox.ts";
import { HttpServer } from "./server.ts";
import { PROBE_PASSES, world as makeWorld, type World } from "./test/world.ts";
import { BRANCH, local, runLocal, waitFor } from "./test/helpers.ts";

describe("the model account (probe timer)", () => {
  const TOKENS = ["model-token-for-tests", "new-model-token"];
  const world = async () => {
    const w = await makeWorld();
    onTestFinished(() => {
      for (const t of TOKENS) expect(holdsToken(w.log.join("\n"), t), `the log holds ${t.slice(0, 10)}`).toBe(false);
    });
    return w;
  };
  const probes = (w: World, outcome: "passed" | "failed") => w.log.filter((l) => l === `runner: the probe ${outcome}`).length;
  const failsProbe = (c: Config) => void (c.agent.probe[c.agent.probe.length - 1] = "Reply with the single word ok.");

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
      log: (l) => void w.log.push(l),
    };
    const stop = new AbortController();
    onTestFinished(() => stop.abort());
    while (w.log.filter((l) => l.startsWith("runner: the probe could not run")).length < 2) await runOnce(d, stop.signal);
    await runOnce(d, stop.signal);
    expect(w.result.failed_step).toBe("account");
    expect(d.limited).not.toBeNull();
    expect(w.limitedFlags.slice(1).every((f) => f)).toBe(true);
    expect(w.log).not.toContain("runner: the model account passed its probe: no longer limited");
  });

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
  });

  test("while limited, the probe repeats on the timer with the token file read again and the failed job's model, and the first pass clears the limit on the next lease request", async () => {
    const asked = waits();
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
    // A limited runner pauses no longer than the time left to its probe (probe_s of 1).
    expect(asked.filter((ms) => ms >= 10_000 && ms <= LIMITED_PAUSE_MS)).toEqual([]);
  });
});
