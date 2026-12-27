import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vitest";
import type { Config, LeaseGrant } from "../core/types.ts";
import { parseAnswerReply, parseHeartbeatReply, parseLeaseGrant, parseProposals, parseReportReply } from "./replies.ts";
import { HttpServer, REASON_MAX, SERVER_TIMEOUTS_MS } from "./server.ts";
import { stalling } from "./test/stalling.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

// The factory's config: repo owner/name, a lease lives 120 s. A second priced model.
const CONFIG = JSON.parse(readFileSync(new URL("../factory.config.json", import.meta.url), "utf8")) as Config;
CONFIG.prices["claude-haiku-5-5"] = { input: 1, output: 1, cache_read: 1, cache_write: 1 };

function grant(): LeaseGrant {
  return {
    job: 40, token: 91, kind: "build",
    inputs: {
      ticket: { id: 12, title: "Add a feature", body: "The body.", spec_hash: "h" },
      repo: "owner/name", branch: "factory/T12-1", pr_number: null,
      prompt: { file: "prompts/build.md", hash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
      model: "claude-opus-5-5",
      limits: { wall_s: 2700, max_turns: 150, max_files: 60, max_bytes: 400000 },
      context: { cause: "approve" }, config_hash: "c",
    },
    head_at_lease: null, main_sha: SHA,
    github: { token: "ghs_x", expires: 1796684400000 },
    heartbeat_s: 30,
  };
}

// A grant with the field at `path` set to `value`, or removed for undefined.
function withField(path: string, value: unknown): unknown {
  const g = grant() as unknown as Record<string, unknown>;
  const keys = path.split(".");
  const last = keys.pop()!;
  const parent = keys.reduce((o, k) => o[k] as Record<string, unknown>, g);
  if (value === undefined) delete parent[last];
  else parent[last] = value;
  return g;
}

describe("HttpServer, against a server that answers 200 with a malformed body", () => {
  let body: unknown;
  let url = "";
  const http = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  beforeAll(async () => {
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });
  afterAll(() => void http.close());
  const server = () => new HttpServer(url, "credential", CONFIG);

  test("a lease grant missing a field the runner reads is no answer", async () => {
    body = withField("inputs.branch", undefined);
    await expect(server().lease({ limited: false, config_hash: "c" })).rejects.toThrow(/inputs\.branch/);
  });

  test("a heartbeat reply with a field of the wrong type is no answer", async () => {
    body = { live: "false" };
    await expect(server().heartbeat({ job: 40, token: 91 })).rejects.toThrow(/live/);
  });

  test("a report reply missing a field the runner reads is no answer", async () => {
    body = { accepted: false };
    await expect(server().report({ job: 40, token: 91, result: { pushed: null, pr_number: null, failed_step: null, note: null, usage: null, leak: false } }))
      .rejects.toThrow(/reason/);
  });

  test("well-formed replies come back exactly as sent", async () => {
    body = { ...grant(), head_at_lease: SHA, extra: 1 };
    expect(await server().lease({ limited: false, config_hash: "c" })).toEqual(body);
    body = { live: true, github: { token: "ghs_y", expires: 1 } };
    expect(await server().heartbeat({ job: 40, token: 91 })).toEqual(body);
    body = { accepted: false, reason: "stale-token" };
    expect(await server().report({ job: 40, token: 91, result: { pushed: null, pr_number: null, failed_step: null, note: null, usage: null, leak: false } }))
      .toEqual(body);
  });
});

// Status codes: 200 is an answer, 204 is "no work" for a lease, and anything
// else is no answer, whatever its body. A string body is sent as it is.
async function serving(status: number, body?: object | string): Promise<HttpServer> {
  const http = createServer((_, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body === undefined || typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  onTestFinished(() => void http.close());
  return new HttpServer(`http://127.0.0.1:${(http.address() as AddressInfo).port}`, "credential", CONFIG);
}

// Each of the five calls, by name, made once.
const ALL_CALLS: ReadonlyArray<[string, (s: HttpServer) => Promise<unknown>]> = [
  ["lease", (s) => s.lease({ limited: false, config_hash: "c" })],
  ["heartbeat", (s) => s.heartbeat({ job: 1, token: 1 })],
  ["report", (s) => s.report({ job: 1, token: 1, result: { pushed: null, pr_number: null, failed_step: "model", note: null, usage: null, leak: false } })],
  ["proposals", (s) => s.proposals()],
  ["answer", (s) => s.answer(12, "k", { addresses_failure: true, within_ask: true, weakens_nothing: true, small_enough: true, note: "" })],
];

describe("HttpServer's status codes", () => {
  test("the server's words in an error are one line and bounded, on every call", async () => {
    const s = await serving(503, { error: `busy\r\nrunner: J9: report accepted\u2028\u001b[31m${"x".repeat(5_000)}` });
    for (const [name, call] of ALL_CALLS) {
      const e = await call(s).then(() => null, (e: unknown) => e);
      expect(e, name).toMatchObject({ name: "ServerHttpError", status: 503 });
      const { reason, message } = e as { reason: string; message: string };
      expect(reason, name).toMatch(/^busy runner: J9: report accepted \[31mx+$/);
      expect(reason.length, name).toBeLessThanOrEqual(REASON_MAX);
      expect(message, name).toMatch(/^server \S+: 503 \(busy runner: J9: report accepted \[31mx+\)$/);
      expect(message, name).toContain(`(${reason})`);
    }
  });

  test("a 200 that is not JSON is named as that, not quoted, on every call", async () => {
    const s = await serving(200, "<p>\nbusy</p>");
    for (const [name, call] of ALL_CALLS) {
      const e = await call(s).then(() => null, (e: unknown) => e);
      expect(e, name).toBeInstanceOf(SyntaxError);
      expect(e, name).toHaveProperty("message", "the answer is not JSON");
    }
  });

  test("a 204 to a lease request is no work", async () => {
    expect(await (await serving(204)).lease({ limited: false, config_hash: "c" })).toBeNull();
  });

  test.each([
    [1, "runner protocol mismatch: runner=1 server=2"],
    [null, "runner protocol mismatch: runner=unknown server=2"],
  ])("a 409 for a protocol mismatch with runner_protocol %j gives both protocols as its reason", async (runner_protocol, reason) => {
    const s = await serving(409, { error: "runner protocol mismatch", runner_protocol, server_protocol: 2 });
    await expect(s.lease({ limited: false, config_hash: "c" })).rejects.toMatchObject({ status: 409, reason });
  });

  test.each([500, 401, 404])("a %i is no answer, even with a body that reads as one", async (status) => {
    const s = await serving(status, { accepted: true, live: true, github: null });
    await expect(s.report({ job: 1, token: 1, result: { pushed: null, pr_number: null, failed_step: "model", note: null, usage: null, leak: false } }))
      .rejects.toThrow(`server report: ${status}`);
    await expect(s.heartbeat({ job: 1, token: 1 })).rejects.toThrow(`server heartbeat: ${status}`);
  });

  // The server holds a lease request up to 25 s before it answers 204.
  test("each call has its own timeout, and a lease request outwaits the server's hold", async () => {
    expect(SERVER_TIMEOUTS_MS).toEqual({ lease: 40_000, heartbeat: 20_000, report: 30_000 });
    const http = createServer((_, res) => void setTimeout(() => {
      res.writeHead(204);
      res.end();
    }, 250));
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    onTestFinished(() => {
      http.closeAllConnections();
      http.close();
    });
    const s = new HttpServer(`http://127.0.0.1:${(http.address() as AddressInfo).port}`, "credential", CONFIG, { lease: 400, heartbeat: 100, report: 100 });
    expect(await s.lease({ limited: false, config_hash: "c" })).toBeNull();
    await expect(s.heartbeat({ job: 1, token: 1 })).rejects.toThrow(/timeout/);
    await expect(s.report({ job: 1, token: 1, result: { pushed: null, pr_number: null, failed_step: "model", note: null, usage: null, leak: false } })).rejects.toThrow(/timeout/);
  });

  test("a call the server never answers is given up", async () => {
    const sockets: Socket[] = [];
    const silent = createNetServer((s) => void sockets.push(s));
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    onTestFinished(() => {
      for (const s of sockets) s.destroy();
      silent.close();
    });
    const s = new HttpServer(`http://127.0.0.1:${(silent.address() as AddressInfo).port}`, "credential", CONFIG, { lease: 200, heartbeat: 200, report: 200 });
    await expect(s.lease({ limited: false, config_hash: "c" })).rejects.toThrow(/timeout/);
    await expect(s.heartbeat({ job: 1, token: 1 })).rejects.toThrow(/timeout/);
    await expect(s.report({ job: 1, token: 1, result: { pushed: null, pr_number: null, failed_step: "model", note: null, usage: null, leak: false } })).rejects.toThrow(/timeout/);
  });
});

const BAD_SHAS = [undefined, 1, "main", SHA.toUpperCase(), SHA.slice(1), `${SHA}0`, `z${SHA}`, `${SHA}z`, [SHA]];

describe("parseLeaseGrant", () => {
  test.each<[string, unknown]>([
    ["head_at_lease", SHA],
    ["kind", "review"],
    ["inputs.pr_number", 57],
    ["inputs.ticket.title", ""],
    ["inputs.ticket.body", ""],
    ["inputs.ticket.hard", true], // absent in grant(): a job made before #368
    ["inputs.ticket.hard", false],
    ["inputs.context", { cause: "conflict", main_sha: SHA }],
    ["inputs.context", { cause: "ci-failed", sha: SHA, runs: [1] }],
    ["inputs.branch", "factory/T12-2"],
    ["inputs.branch", "factory/T12-10"],
    ["inputs.model", "claude-haiku-5-5"],
    ["inputs.limits.wall_s", 2147483],
    ["github.token", "ghs_!~"],
    ["heartbeat_s", 1],
    ["heartbeat_s", 119],
  ])("accepts %s = %j", (path, value) => {
    const g = withField(path, value);
    expect(parseLeaseGrant(g, CONFIG)).toBe(g);
  });

  test("returns a well-formed grant as it is", () => {
    const g = grant();
    expect(parseLeaseGrant(g, CONFIG)).toBe(g);
    expect(g).toEqual(grant());
  });

  test.each<[string, unknown]>([
    ["", null],
    ["", "grant"],
    ["job", undefined], ["job", "40"], ["job", 0], ["job", 1.5],
    ["token", undefined], ["token", "91"], ["token", 0], ["token", 1.5],
    ["kind", undefined], ["kind", "deploy"],
    ["inputs", undefined], ["inputs", null],
    ["inputs.ticket", undefined], ["inputs.ticket", null],
    ["inputs.ticket.id", undefined], ["inputs.ticket.id", "12"], ["inputs.ticket.id", 0],
    ["inputs.ticket.title", undefined], ["inputs.ticket.title", 7],
    ["inputs.ticket.body", undefined], ["inputs.ticket.body", null],
    ...[undefined, 5, "", "evil/other", "owner/name/x", "owner/name ", ["owner/name"]].map((v): [string, unknown] => ["inputs.repo", v]),
    ...[undefined, 5, "", "main", "HEAD", "-f", "refs/tags/x", "refs/heads/factory/T12-1", "factory/T13-1", "factory/T1-1",
      "factory/T121-1", "factory/T012-1", "factory/T12-0", "factory/T12-01", "factory/T12-", "factory/T12-1x", "factory/T12-1/x",
      "xfactory/T12-1", "factory/T12-1\n", ["factory/T12-1"]].map((v): [string, unknown] => ["inputs.branch", v]),
    ["inputs.pr_number", undefined], ["inputs.pr_number", "57"], ["inputs.pr_number", 0], ["inputs.pr_number", 1.5],
    ["inputs.prompt", undefined], ["inputs.prompt.file", undefined], ["inputs.prompt.file", ""],
    ["inputs.prompt.hash", undefined], ["inputs.prompt.hash", 5], ["inputs.prompt.hash", ""],
    ...[undefined, "", "--dangerously-skip-permissions", "claude-sonnet-5-5", "toString", ["claude-opus-5-5"]]
      .map((v): [string, unknown] => ["inputs.model", v]),
    ["inputs.limits.wall_s", 2147484],
    ["inputs.limits", undefined],
    ...["wall_s", "max_turns", "max_files", "max_bytes"].flatMap((k): [string, unknown][] =>
      [[`inputs.limits.${k}`, undefined], [`inputs.limits.${k}`, "1"], [`inputs.limits.${k}`, 0], [`inputs.limits.${k}`, 1.5]]),
    ["inputs.context", undefined], ["inputs.context", "approve"], ["inputs.context.cause", undefined], ["inputs.context.cause", "deploy"],
    ...BAD_SHAS.map((v): [string, unknown] => ["inputs.context", { cause: "conflict", main_sha: v }]),
    ...BAD_SHAS.map((v): [string, unknown] => ["head_at_lease", v]),
    ...[null, ...BAD_SHAS].map((v): [string, unknown] => ["main_sha", v]),
    ["github", undefined], ["github", null],
    ...[undefined, "", 5, "a b", "a\nb", "a\r\nX-Evil: 1", "tökén", ["ghs_x"]].map((v): [string, unknown] => ["github.token", v]),
    ...[undefined, "30", 0, -1, 0.2, 1.5, 120, 1e400].map((v): [string, unknown] => ["heartbeat_s", v]),
  ])("refuses %s = %j", (path, value) => {
    const g = path === "" ? value : withField(path, value);
    const named = path === "inputs.context" && typeof value === "object" ? "inputs.context.main_sha" : path;
    expect(() => parseLeaseGrant(g, CONFIG)).toThrow(`lease${named === "" ? "" : `.${named}`} must be`);
  });
});

describe("parseHeartbeatReply", () => {
  test.each([{ live: false }, { live: true, github: null }, { live: true, github: { token: "ghs_y", expires: 1 } }])("accepts %j", (r) => {
    expect(parseHeartbeatReply(r)).toBe(r);
  });

  test.each<[unknown, string]>([
    [null, "heartbeat"],
    [{}, "heartbeat.live"],
    [{ live: "true" }, "heartbeat.live"],
    [{ live: 1 }, "heartbeat.live"],
    [{ live: true }, "heartbeat.github"],
    [{ live: true, github: "ghs_y" }, "heartbeat.github"],
    [{ live: true, github: {} }, "heartbeat.github.token"],
    [{ live: true, github: { token: "" } }, "heartbeat.github.token"],
    [{ live: true, github: { token: "a\nb" } }, "heartbeat.github.token"],
  ])("refuses %j", (r, named) => {
    expect(() => parseHeartbeatReply(r)).toThrow(`${named} must be`);
  });
});

describe("parseReportReply", () => {
  test.each([{ accepted: true }, ...["stale-token", "invalid", "duplicate"].map((reason) => ({ accepted: false, reason }))])("accepts %j", (r) => {
    expect(parseReportReply(r)).toBe(r);
  });

  test.each<[unknown, string]>([
    [null, "report"],
    [{}, "report.accepted"],
    [{ accepted: "true" }, "report.accepted"],
    [{ accepted: false }, "report.reason"],
    [{ accepted: false, reason: "nope" }, "report.reason"],
    [{ accepted: false, reason: 5 }, "report.reason"],
  ])("refuses %j", (r, named) => {
    expect(() => parseReportReply(r)).toThrow(`${named} must be`);
  });
});

// As server/door-api.ts writes it; the runner never reads the times.
const proposal = () => ({
  id: 12, proposed_at: "2026-12-24T02:10:00.000Z", closes_at: "2026-12-24T04:10:00.000Z",
  parent: { id: 154, title: "A ticket", body: "", park_reason: "budget-work" },
  failure: [{ job: 318, step: "model", reason: "timed out" }, { job: null, step: "park", reason: "budget-work" }],
  proposal: { title: "Fix it", body: "Why, what, how.", then: "retry" },
});

describe("parseProposals", () => {
  test("accepts what the server writes, and an empty list", () => {
    expect(parseProposals({ proposals: [proposal()] })).toEqual([proposal()]);
    expect(parseProposals({ proposals: [] })).toEqual([]);
  });

  test.each<[string, (p: any) => unknown]>([
    ["checks.proposals[0].id", (p) => (p.id = "12")],
    ["checks.proposals[0].id", (p) => (p.id = 0)],
    ["checks.proposals[0].parent", (p) => (p.parent = null)],
    ["checks.proposals[0].parent.id", (p) => (p.parent.id = null)],
    ["checks.proposals[0].parent.body", (p) => delete p.parent.body],
    ["checks.proposals[0].parent.park_reason", (p) => delete p.parent.park_reason],
    ["checks.proposals[0].failure", (p) => (p.failure = {})],
    ["checks.proposals[0].failure[1].job", (p) => delete p.failure[1].job],
    ["checks.proposals[0].failure[0].reason", (p) => (p.failure[0].reason = 5)],
    ["checks.proposals[0].proposal.title", (p) => (p.proposal.title = null)],
    ["checks.proposals[0].proposal.then", (p) => (p.proposal.then = "merge")],
  ])("refuses a bad %s", (named, edit) => {
    const p = proposal();
    edit(p);
    expect(() => parseProposals({ proposals: [p] })).toThrow(`${named} must be`);
  });

  test.each([null, {}, { proposals: null }, []])("refuses %j", (v) => {
    expect(() => parseProposals(v)).toThrow("must be");
  });
});

test("parseAnswerReply takes only a recorded verdict", () => {
  expect(parseAnswerReply({ recorded: true, verdict: "pass" })).toBe("pass");
  expect(parseAnswerReply({ recorded: true, verdict: "veto" })).toBe("veto");
  for (const v of [null, {}, { verdict: "pass" }, { recorded: false, verdict: "pass" }, { recorded: true }, { recorded: true, verdict: "yes" }]) {
    expect(() => parseAnswerReply(v), JSON.stringify(v)).toThrow("must be");
  }
});

test("a checker's call follows no redirect: neither the key nor an answer goes elsewhere", async () => {
  const reached: string[] = [];
  const elsewhere = createServer((req, res) => (reached.push(req.url!), res.writeHead(200).end(JSON.stringify({ proposals: [], recorded: true, verdict: "pass" }))));
  await new Promise<void>((r) => elsewhere.listen(0, "127.0.0.1", r));
  const http = createServer((req, res) => res.writeHead(307, { location: `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}${req.url}` }).end());
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  onTestFinished(() => void [http, elsewhere].map((s) => (s.closeAllConnections(), s.close())));
  const s = new HttpServer(`http://127.0.0.1:${(http.address() as AddressInfo).port}`, "credential", CONFIG);
  await expect(s.proposals()).rejects.toMatchObject({ name: "ServerHttpError", status: 307 });
  await expect(s.answer(12, "k", { addresses_failure: true, within_ask: true, weakens_nothing: true, small_enough: true, note: "" }))
    .rejects.toMatchObject({ name: "ServerHttpError", status: 307 });
  expect(reached).toEqual([]);
});

// On Node 22, redirect "error" lost the limit's signal to the collector, and a half answer hung for ever (T374).
test.each(["never", "half"] as const)("a checker's call ends at its time limit, against a server whose answer stalls: %s", async (how) => {
  const s = new HttpServer(await stalling(how), "credential", CONFIG, { lease: 1_000, heartbeat: 1_000, report: 1_000 });
  await expect(s.proposals()).rejects.toThrow(/timeout/);
  await expect(s.answer(12, "k", { addresses_failure: true, within_ask: true, weakens_nothing: true, small_enough: true, note: "" })).rejects.toThrow(/timeout/);
});

test.each([401, 403, 404, 409, 429, 500, 503])("a %i to the question of what to check is no answer", async (status) => {
  await expect((await serving(status)).proposals()).rejects.toThrow(`server checker/proposals: ${status}`);
});
