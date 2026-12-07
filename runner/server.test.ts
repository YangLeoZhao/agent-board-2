import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { LeaseGrant } from "../core/types.ts";
import { parseHeartbeatReply, parseLeaseGrant, parseReportReply } from "./replies.ts";
import { HttpServer } from "./server.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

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
  const server = () => new HttpServer(url, "credential");

  test("a lease grant missing a field the runner reads is no answer", async () => {
    body = withField("inputs.branch", undefined);
    await expect(server().lease({ limited: false })).rejects.toThrow(/inputs\.branch/);
  });

  test("a heartbeat reply with a field of the wrong type is no answer", async () => {
    body = { live: "false" };
    await expect(server().heartbeat({ job: 40, token: 91 })).rejects.toThrow(/live/);
  });

  test("a report reply missing a field the runner reads is no answer", async () => {
    body = { accepted: false };
    await expect(server().report({ job: 40, token: 91, result: { pushed: null, pr_number: null, failed_step: null, note: null, usage: null } }))
      .rejects.toThrow(/reason/);
  });

  test("well-formed replies come back exactly as sent", async () => {
    body = { ...grant(), head_at_lease: SHA, extra: 1 };
    expect(await server().lease({ limited: false })).toEqual(body);
    body = { live: true, github: { token: "ghs_y", expires: 1 } };
    expect(await server().heartbeat({ job: 40, token: 91 })).toEqual(body);
    body = { accepted: false, reason: "stale-token" };
    expect(await server().report({ job: 40, token: 91, result: { pushed: null, pr_number: null, failed_step: null, note: null, usage: null } }))
      .toEqual(body);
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
    ["inputs.context", { cause: "conflict", main_sha: SHA }],
    ["inputs.context", { cause: "ci-failed", sha: SHA, runs: [1] }],
    ["inputs.repo", "my-org/repo.js"],
    ["inputs.repo", "o/a_b"],
    ["inputs.repo", "owner/.github"],
    ["inputs.branch", "a.b/c_d-e"],
    ["inputs.branch", "factory/T1-2/x"],
    ["heartbeat_s", 0.2],
  ])("accepts %s = %j", (path, value) => {
    const g = withField(path, value);
    expect(parseLeaseGrant(g)).toBe(g);
  });

  test("returns a well-formed grant as it is", () => {
    const g = grant();
    expect(parseLeaseGrant(g)).toBe(g);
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
    ...[undefined, 5, "", "owner", "owner/name/x", "/name", "owner/", "-owner/name", "../name", "owner/..", "owner/.",
      "owner/na?me", "owner/name#x", "ow ner/name", "owner/na me", ["owner/name"]].map((v): [string, unknown] => ["inputs.repo", v]),
    ...[undefined, 5, "", "-f", "--upload-pack=x", ".hidden", "a/.b", "a..b", "a/../b", "a.", "a.lock", "a/b.lock/c",
      "/a", "a/", "a//b", "a b", "a~1", "a^", "a:b", "a\\b", "a@{1}", "a*", "a?", "a[b", ["factory/T12-1"]]
      .map((v): [string, unknown] => ["inputs.branch", v]),
    ["inputs.pr_number", undefined], ["inputs.pr_number", "57"], ["inputs.pr_number", 0], ["inputs.pr_number", 1.5],
    ["inputs.prompt", undefined], ["inputs.prompt.file", undefined], ["inputs.prompt.file", ""],
    ["inputs.prompt.hash", undefined], ["inputs.prompt.hash", 5], ["inputs.prompt.hash", ""],
    ["inputs.model", undefined], ["inputs.model", ""],
    ["inputs.limits", undefined],
    ...["wall_s", "max_turns", "max_files", "max_bytes"].flatMap((k): [string, unknown][] =>
      [[`inputs.limits.${k}`, undefined], [`inputs.limits.${k}`, "1"], [`inputs.limits.${k}`, 0], [`inputs.limits.${k}`, 1.5]]),
    ["inputs.context", undefined], ["inputs.context", "approve"], ["inputs.context.cause", undefined], ["inputs.context.cause", "deploy"],
    ...BAD_SHAS.map((v): [string, unknown] => ["inputs.context", { cause: "conflict", main_sha: v }]),
    ...BAD_SHAS.map((v): [string, unknown] => ["head_at_lease", v]),
    ...[null, ...BAD_SHAS].map((v): [string, unknown] => ["main_sha", v]),
    ["github", undefined], ["github", null], ["github.token", undefined], ["github.token", ""], ["github.token", 5],
    ["heartbeat_s", undefined], ["heartbeat_s", "30"], ["heartbeat_s", 0], ["heartbeat_s", -1],
  ])("refuses %s = %j", (path, value) => {
    const g = path === "" ? value : withField(path, value);
    const named = path === "inputs.context" && typeof value === "object" ? "inputs.context.main_sha" : path;
    expect(() => parseLeaseGrant(g)).toThrow(`lease${named === "" ? "" : `.${named}`} must be`);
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
