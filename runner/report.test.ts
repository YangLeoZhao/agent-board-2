// How leaseOnce delivers a job's report (T271): each failed try it repeats is in the log,
// and the report is sent as it is, or, refused for what it says, not at all.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parseConfig } from "../core/config.ts";
import type { BuildResult, LeaseGrant, ReportReply, ReportRequest } from "../core/types.ts";
import { leaseOnce, type Worker } from "./main.ts";
import { ServerHttpError, type Server } from "./server.ts";

const parsed = parseConfig(JSON.parse(readFileSync(join(import.meta.dirname, "..", "factory.config.json"), "utf8")));
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const config = parsed.config;

const grant: LeaseGrant = {
  job: 9, token: 3, kind: "build",
  inputs: {
    ticket: { id: 12, title: "Add a feature", body: "The body.", spec_hash: "h" },
    repo: "o/r", branch: "factory/T12-1", pr_number: null,
    prompt: { file: "prompts/build.md", hash: "0".repeat(64) },
    model: "claude-opus-5-5",
    limits: { wall_s: 60, max_turns: 150, max_files: 60, max_bytes: 400000 },
    context: { cause: "approve" }, config_hash: "c",
  },
  head_at_lease: null, main_sha: "b".repeat(40),
  github: { token: "gh-token", expires: Date.now() + 3_600_000 },
  heartbeat_s: 30,
};

const result: BuildResult = {
  pushed: "a".repeat(40), pr_number: 57, failed_step: null, note: null, usage: null, leak: false, base: "b".repeat(40),
};

// One lease of job 9 whose report is answered, try by try, with `answers`: an error is thrown.
async function deliver(answers: (ReportReply | Error)[]) {
  const sent: ReportRequest["result"][] = [];
  const leases: { job: number; token: number }[] = [];
  const logs: string[] = [];
  const server: Server = {
    lease: async () => grant,
    heartbeat: async () => ({ live: true, github: null }),
    report: async (req) => {
      sent.push(req.result);
      leases.push({ job: req.job, token: req.token });
      const a = answers.shift();
      if (a === undefined) throw new Error("no answer left");
      if (a instanceof Error) throw a;
      return a;
    },
  };
  const worker: Worker = { run: async () => result, probe: async () => true };
  const done = await leaseOnce({ server, config, configHash: "c".repeat(64), log: (l) => void logs.push(l), version: null }, worker, new AbortController().signal);
  return { done, sent, leases, lines: logs.filter((l) => l.startsWith("runner: J9: report")) };
}

describe("a job's report (T271)", () => {
  test("a 503 and a failed fetch are each logged and tried again with the same result, until accepted", async () => {
    const { done, sent, lines } = await deliver([new ServerHttpError("report", 503, ""), new TypeError("fetch failed"), { accepted: true }]);
    expect(done).toBe(false);
    expect(sent).toStrictEqual([result, result, result]);
    expect(lines).toStrictEqual([
      "runner: J9: report: ServerHttpError: server report: 503",
      "runner: J9: report: TypeError: fetch failed",
      "runner: J9: report accepted",
    ]);
  }, 20_000);

  test("each try names the same job and lease token", async () => {
    const { leases } = await deliver([new TypeError("fetch failed"), { accepted: true }]);
    expect(leases).toStrictEqual([{ job: 9, token: 3 }, { job: 9, token: 3 }]);
  }, 20_000);

  test("a try that is repeated has one line, with the status and nothing of the answer's own text", async () => {
    let notJson: unknown;
    try { JSON.parse("<p>\nbusy</p>"); } catch (e) { notJson = e; }
    if (!(notJson instanceof SyntaxError)) throw new Error("JSON.parse did not throw a SyntaxError");
    const reason = `busy\nrunner: J9: report accepted ${"x".repeat(5_000)}`;
    const { lines } = await deliver([new ServerHttpError("report", 503, reason), notJson, { accepted: true }]);
    expect(lines).toStrictEqual([
      "runner: J9: report: ServerHttpError: server report: 503",
      "runner: J9: report: SyntaxError: the answer is not JSON",
      "runner: J9: report accepted",
    ]);
  }, 20_000);

  test("a 400 is final: the report is sent once, base included", async () => {
    const { sent, lines } = await deliver([new ServerHttpError("report", 400, "bad")]);
    expect(sent).toStrictEqual([result]);
    expect(sent[0]).toHaveProperty("base", "b".repeat(40));
    expect(lines).toStrictEqual(["runner: J9: report rejected (400: bad); not retrying"]);
  });
});
