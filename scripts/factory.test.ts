// scripts/factory against a local HTTP server that records what it is sent.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { defaultAnHour, HOUR_MS, STUCK_MS } from "../core/test/load.ts";

const CLI = new URL("factory", import.meta.url).pathname;
const TOKEN = "owner-test-token";

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}
let seen: Seen[] = [];
let status = 200;
let answer: string = JSON.stringify({ seq: 1 });
let cutOff = false; // send the headers and half the body, then drop the connection
// Answers by "METHOD url": one, or several given in turn. "drop" ends the connection unanswered.
type Canned = [number, unknown] | "drop";
let routes: Record<string, Canned | Canned[]> | null = null;
let slow: Record<string, number[]> = {}; // "METHOD url": answer this many ms late, call by call (the last repeats)
let server: Server;
let url: string;
let dir: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      if (cutOff) {
        res.writeHead(200, { "content-type": "application/json", "content-length": "100" }).write("{\"seq\"");
        setImmediate(() => res.destroy());
        return;
      }
      const route = routes?.[`${req.method} ${req.url}`];
      const turns = Array.isArray(route) && typeof route[0] !== "number" ? (route as Canned[]) : null; // several, in turn
      const own = turns === null ? (route as Canned | undefined) : turns.length > 1 ? turns.shift()! : turns[0]!;
      if (own === "drop") return void res.destroy();
      const delays = slow[`${req.method} ${req.url}`];
      const late = delays === undefined ? 0 : delays.length > 1 ? delays.shift()! : delays[0]!;
      if (own !== undefined && late > 0) return void setTimeout(() => res.writeHead(own[0], { "content-type": "application/json" }).end(JSON.stringify(own[1])), late);
      if (own !== undefined) return void res.writeHead(own[0], { "content-type": "application/json" }).end(JSON.stringify(own[1]));
      res.writeHead(status, { "content-type": "application/json" }).end(answer);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  dir = mkdtempSync(join(tmpdir(), "factory-cli-"));
  writeFileSync(join(dir, "token"), `${TOKEN}\n`);
  writeFileSync(join(dir, "body.md"), "Make it so.");
  writeFileSync(join(dir, "expects.json"), JSON.stringify([{ path: "a.ts", text: "one line" }, { path: "b.ts" }]));
  writeFileSync(join(dir, "object.json"), JSON.stringify({ path: "a.ts" }));
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  seen = [];
  status = 200;
  answer = JSON.stringify({ seq: 1 });
  cutOff = false;
  routes = null;
  slow = {};
});

function run(args: string[], env: Record<string, string | undefined> = {}, stdin?: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], { maxBuffer: 1 << 26, env: { PATH: process.env.PATH!, FACTORY_URL: url, FACTORY_TOKEN_FILE: join(dir, "token"), ...env } },
      (e, out, err) => resolve({ code: e === null ? 0 : (e.code as number), out, err }));
    child.stdin!.end(stdin ?? "");
  });
}

describe("each command sends its request", () => {
  test.each([
    [["create", "Add a thing", "BODY"], "POST", "/tickets", { title: "Add a thing", body: "Make it so." }],
    [["create", "Add a thing", "-"], "POST", "/tickets", { title: "Add a thing", body: "from stdin" }],
    [["edit", "3", "2", "New title", "BODY"], "PUT", "/tickets/3", { version: 2, title: "New title", body: "Make it so." }],
    [["create", "--lane", "devin", "Add a thing", "BODY"], "POST", "/tickets", { title: "Add a thing", body: "Make it so.", lane: "devin" }],
    [["edit", "3", "2", "New title", "BODY", "--lane", "factory"], "PUT", "/tickets/3", { version: 2, title: "New title", body: "Make it so.", lane: "factory" }],
    [["create", "Add a thing", "BODY", "--hard", "true"], "POST", "/tickets", { title: "Add a thing", body: "Make it so.", hard: true }],
    [["edit", "3", "2", "New title", "BODY", "--hard", "false", "--lane", "devin"], "PUT", "/tickets/3", { version: 2, title: "New title", body: "Make it so.", lane: "devin", hard: false }],
    [["create", "Add a thing", "BODY", "--after", "4, 12"], "POST", "/tickets", { title: "Add a thing", body: "Make it so.", after: [4, 12] }],
    [["edit", "3", "2", "New title", "BODY", "--after", "none", "--lane", "devin"], "PUT", "/tickets/3", { version: 2, title: "New title", body: "Make it so.", lane: "devin", after: [] }],
    [["edit", "3", "2", "New title", "BODY", "--after", "7"], "PUT", "/tickets/3", { version: 2, title: "New title", body: "Make it so.", after: [7] }],
    [["create", "Add a thing", "BODY", "--expects", "EXPECTS"], "POST", "/tickets", { title: "Add a thing", body: "Make it so.", expects: [{ path: "a.ts", text: "one line" }, { path: "b.ts" }] }],
    [["edit", "3", "2", "New title", "BODY", "--expects", "none"], "PUT", "/tickets/3", { version: 2, title: "New title", body: "Make it so.", expects: [] }],
    [["approve", "3", "abc"], "POST", "/tickets/3/approve", { spec_hash: "abc" }],
    [["stop", "3"], "POST", "/tickets/3/stop", {}],
    [["archive", "3"], "POST", "/tickets/3/archive", {}],
    [["ack", "4"], "POST", "/faults/4/ack", {}],
    [["halt", "out", "for", "lunch"], "POST", "/factory/halt", { note: "out for lunch" }],
    [["halt"], "POST", "/factory/halt", {}],
    [["resume"], "POST", "/factory/resume", {}],
    [["resume", "unless-red"], "POST", "/factory/resume", { unless_red: true }],
    [["resume", "unless-red", "42"], "POST", "/factory/resume", { unless_red: true, if_halt: 42 }],
    [["door", "open"], "POST", "/factory/door", { open: true }],
    [["door", "close"], "POST", "/factory/door", { open: false }],
    [["door", "6"], "POST", "/factory/door", { proposals_a_day: 6 }],
    [["door", "12"], "POST", "/factory/door", { proposals_a_day: 12 }],
    [["seats", "claude,instinct"], "POST", "/factory/seats", { seats: ["claude", "instinct"] }],
    [["seats", " claude "], "POST", "/factory/seats", { seats: ["claude"] }],
    [["pause", "devin"], "PUT", "/runners/devin", { paused: true }],
    [["unpause", "2"], "PUT", "/runners/2", { paused: false }],
    [["pause", "the mac/2"], "PUT", "/runners/the%20mac%2F2", { paused: true }],
    [["runner-disable", "2"], "DELETE", "/runners/2", undefined],
  ])("%j", async (args, method, path, body) => {
    const r = await run(args.map((a) => (a === "BODY" ? join(dir, "body.md") : a === "EXPECTS" ? join(dir, "expects.json") : a)), {}, "from stdin");
    expect(r).toMatchObject({ code: 0, out: '{"seq":1}\n' });
    expect(seen.map((s) => s.url)).toEqual(args[0] === "door" ? [path, "/factory"] : [path]); // a door command is followed by its read
    const s = seen[0]!;
    expect([s.method, s.url]).toEqual([method, path]);
    expect(s.body === "" ? undefined : JSON.parse(s.body)).toEqual(body);
    expect(s.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(s.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("a read sends no Idempotency-Key and no body", async () => {
    expect((await run(["get", "events?after=4"])).code).toBe(0);
    expect(seen[0]).toMatchObject({ method: "GET", url: "/events?after=4", body: "" });
    expect(seen[0]!.headers["idempotency-key"]).toBe(undefined);
  });

  test("each run makes a new key, and FACTORY_KEY sends one again", async () => {
    await run(["resume"]);
    await run(["resume"]);
    await run(["resume"], { FACTORY_KEY: "again-1" });
    const keys = seen.map((s) => s.headers["idempotency-key"]);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[2]).toBe("again-1");
  });

  test("the token goes in the header only: never in the URL or out", async () => {
    const r = await run(["get", "factory"]);
    expect(seen[0]!.url).not.toContain(TOKEN);
    expect(r.out + r.err).not.toContain(TOKEN);
  });
});

describe("runner-add", () => {
  test("makes a credential in the file, readable only by its owner, and sends only its SHA-256", async () => {
    const file = join(dir, "r1.credential");
    expect((await run(["runner-add", "mac-1", file])).code).toBe(0);
    const credential = readFileSync(file, "utf8");
    expect(credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(seen[0]!.body)).toEqual({ name: "mac-1", token_hash: createHash("sha256").update(credential).digest("hex") });
    expect(seen[0]!.body).not.toContain(credential);
  });

  test("--can is repeatable or comma-separated, and sent only when given", async () => {
    await run(["runner-add", "devin", join(dir, "d.credential"), "--can", "build:devin,build:claude", "--can", "review"]);
    expect(JSON.parse(seen[0]!.body).can).toEqual(["build:devin", "build:claude", "review"]);
  });

  test.each(["propose", "check", "review:instinct"])("--can %s alone is sent", async (can) => {
    await run(["runner-add", "doctor", join(dir, `${can}.credential`), "--can", can]);
    expect(JSON.parse(seen[0]!.body).can).toEqual([can]);
  });

  // A flag dropped silently would register the default capabilities, review included (#337).
  test.each([
    [["runner-add", "r", "CRED", "--can", ""]],
    [["runner-add", "r", "CRED", "--can", ","]],
    [["runner-add", "r", "CRED", "--can", "review,"]],
    [["runner-add", "r", "CRED", "--can"]],
    [["runner-add", "r", "CRED", "--can=review"]],
    [["runner-add", "r", "CRED", "--cap", "review"]],
    [["runner-add", "r", "CRED", "extra"]],
    [["runner-add", "r", "CRED", "--lane", "devin"]],
    [["create", "T", "-", "--lane", ""]],
    [["create", "T", "-", "--lane"]],
    [["create", "T", "-", "--lane=devin"]],
    [["create", "T", "-", "--lane", "devin", "--lane", "claude"]],
    [["create", "T", "-", "--lane", "devin,claude"]],
    [["create", "T", "-", "--can", "review"]],
    [["edit", "3", "1", "T", "-", "--lane", ""]],
    [["edit", "3", "1", "T", "-", "extra"]],
    [["approve", "3", "abc", "--lane", "devin"]],
    [["create", "T", "-", "--lane", "--can"]],
    [["runner-add", "r", "CRED", "--can", "--lane"]],
    [["runner-add", "r", "CRED", "--can", "review", "--can", "review"]],
    [["runner-add", "r", "CRED", "--can", "review,review"]],
    [["runner-add", "r", "CRED", "--can", "build:Devin"]],
    [["runner-add", "r", "CRED", "--can", "deploy"]],
    [["runner-add", "r", "CRED", "--can", "propose,check"]],
    [["runner-add", "r", "CRED", "--can", "review,propose"]],
    [["runner-add", "r", "CRED", "--can", "check", "--can", "build:devin"]],
    [["runner-add", "r", "CRED", "--can", "review,review:instinct"]],
    [["runner-add", "r", "CRED", "--can", "review:other"]],
    [["runner-add", "r", "CRED", "--can", "review:"]],
    [["create", "T", "-", "--lane", "Devin"]],
    [["create", "T", "-", "--hard"]],
    [["create", "T", "-", "--hard", "yes"]],
    [["create", "T", "-", "--hard", "True"]],
    [["create", "T", "-", "--hard", "true", "--hard", "false"]],
    [["create", "T", "-", "--hard", "true,false"]],
    [["edit", "3", "1", "T", "-", "--hard", ""]],
    [["runner-add", "r", "CRED", "--hard", "true"]],
    [["approve", "3", "abc", "--hard", "true"]],
    [["create", "T", "-", "--after"]],
    [["create", "T", "-", "--after", "--lane", "devin"]],
    [["create", "T", "-", "--after", "first"]],
    [["create", "T", "-", "--after", "0"]],
    [["create", "T", "-", "--after", "1,,2"]],
    [["create", "T", "-", "--after", "1,"]],
    [["create", "T", "-", "--after", ""]],
    [["edit", "3", "1", "T", "-", "--after", "2,2"]],
    [["create", "T", "-", "--after", "none,2"]],
    [["create", "T", "-", "--after", "none,none"]],
    [["create", "T", "-", "--after", "1", "--after", "2"]],
    [["edit", "3", "1", "T", "-", "--after", "none", "--after", "none"]],
    [["approve", "3", "abc", "--after", "1"]],
    [["runner-add", "r", "CRED", "--after", "1"]],
    [["create", "T", "-", "--expects", "MISSING"]],
    [["edit", "3", "1", "T", "-", "--expects", "OBJECT"]],
    [["create", "T", "-", "--expects", "EXPECTS,none"]],
    [["create", "T", "-", "--expects"]],
    [["create", "T", "-", "--expects", "--lane", "devin"]],
    [["create", "T", "-", "--expects", "EXPECTS", "--expects", "EXPECTS"]],
    [["approve", "3", "abc", "--expects", "EXPECTS"]],
    [["runner-add", "r", "CRED", "--expects", "none"]],
    [["halt", "--now"]],
  ])("%j is refused: exit 2, nothing sent, no credential made", async (args) => {
    const file = join(dir, "refused.credential");
    const named: Record<string, string> = { CRED: file, MISSING: join(dir, "missing.json"), OBJECT: join(dir, "object.json"), EXPECTS: join(dir, "expects.json") };
    const r = await run(args.map((a) => a.split(",").map((x) => named[x] ?? x).join(",")));
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/usage:/);
    expect(seen).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  test("pieces are trimmed before they are checked and sent", async () => {
    await run(["runner-add", "devin", join(dir, "t.credential"), "--can", " build:devin , review"]);
    expect(JSON.parse(seen[0]!.body).can).toEqual(["build:devin", "review"]);
  });

  test("a credential made by this run is removed when the server refuses it; one already there is kept", async () => {
    status = 400;
    answer = JSON.stringify({ error: "body does not have this command's fields" });
    const fresh = join(dir, "refused-by-server.credential");
    expect((await run(["runner-add", "r", fresh])).code).toBe(1);
    expect(seen).toHaveLength(1);
    expect(existsSync(fresh)).toBe(false);
    const kept = join(dir, "kept.credential");
    writeFileSync(kept, "runner-kept-test-credential\n", { mode: 0o600 });
    expect((await run(["runner-add", "r", kept])).code).toBe(1);
    expect(existsSync(kept)).toBe(true);
    status = 503;
    const unknown = join(dir, "server-failed.credential");
    expect((await run(["runner-add", "r", unknown])).code).toBe(1);
    expect(existsSync(unknown)).toBe(true); // it may have been registered: kept, to send again
  });

  test("run again, sends the hash of the credential already in the file", async () => {
    const file = join(dir, "r2.credential");
    writeFileSync(file, "runner-2-test-credential\n", { mode: 0o600 });
    await run(["runner-add", "mac-2", file], { FACTORY_KEY: "k" });
    await run(["runner-add", "mac-2", file], { FACTORY_KEY: "k" });
    const hash = createHash("sha256").update("runner-2-test-credential").digest("hex");
    expect(seen.map((s) => JSON.parse(s.body).token_hash)).toEqual([hash, hash]);
    expect(readFileSync(file, "utf8")).toBe("runner-2-test-credential\n");
  });

  test("a file it cannot write stops it before any request", async () => {
    expect((await run(["runner-add", "mac-3", join(dir, "missing", "c")])).code).toBe(1);
    expect(seen).toEqual([]);
  });
});

describe("the answer", () => {
  test("a refusal exits 1, and prints the server's answer", async () => {
    status = 409;
    expect(await run(["stop", "3"])).toMatchObject({ code: 1, out: '{"seq":1}\n', err: "" });
  });

  test.each(["pause", "unpause"])("a refused %s sends one request, prints the answer, and exits 1", async (command) => {
    status = 409;
    answer = JSON.stringify({ seq: 1, rejected: "not-enabled", why: "already" });
    expect(await run([command, "devin"])).toMatchObject({ code: 1, out: `${answer}\n`, err: "" });
    expect(seen).toHaveLength(1);
  });

  test("a server failure exits 1 and says how to send it again", async () => {
    status = 503;
    const r = await run(["resume"], { FACTORY_KEY: "k-503" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("FACTORY_KEY=k-503");
  });

  test("no answer exits 1 and says how to send it again", async () => {
    const r = await run(["resume"], { FACTORY_URL: "http://127.0.0.1:1", FACTORY_KEY: "k-down" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("FACTORY_KEY=k-down");
  });

  test("an answer cut off mid-body is no answer, and says how to send the command again", async () => {
    cutOff = true;
    const r = await run(["create", "a", "-"], { FACTORY_KEY: "k-cut" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("FACTORY_KEY=k-cut");
  });

  test("a large answer reaches a pipe whole", async () => {
    answer = JSON.stringify({ events: "e".repeat(8 << 20) });
    const r = await run(["get", "events"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe(`${answer}\n`);
  });

  test.each([["a space", "owner test token"], ["a line break", "owner-test\ntoken"], ["a non-ASCII character", "owner-t\u00e9st"]])(
    "a token file with %s is refused before any request, and the token is not printed", async (_, token) => {
      const file = join(dir, "bad-token");
      writeFileSync(file, token);
      const r = await run(["resume"], { FACTORY_TOKEN_FILE: file });
      expect(r.code).toBe(2);
      expect(r.err).toContain("not a bearer token");
      expect(r.err + r.out).not.toContain(token.slice(6));
      expect(seen).toEqual([]);
    });

  test("a URL's trailing slash is not doubled", async () => {
    await run(["get", "factory"], { FACTORY_URL: `${url}//` });
    expect(seen[0]!.url).toBe("/factory");
  });

  test.each([
    ["no command", [], {}],
    ["an unknown command", ["merge", "3"], {}],
    ["a command from Object's prototype", ["toString"], {}],
    ["too few arguments", ["approve", "3"], {}],
    ["a door neither opened nor closed", ["door", "ajar"], {}],
    ["a door with a number not whole", ["door", "1.5"], {}],
    ["seats with no name", ["seats"], {}],
    ["seats with two arguments", ["seats", "claude", "instinct"], {}],
    ["pause with no runner", ["pause"], {}],
    ["pause with two arguments", ["pause", "devin", "2"], {}],
    ["unpause with a time option", ["unpause", "devin", "--at", "10:00"], {}],
    ["resume with a word other than unless-red", ["resume", "now"], {}],
    ["resume unless-red with another word", ["resume", "unless-red", "now"], {}],
    ["resume unless-red of a halt that is no event", ["resume", "unless-red", "0"], {}],
    ["resume unless-red of a halt whose number is not whole", ["resume", "unless-red", "1.5"], {}],
    ["resume unless-red of a halt whose number is past the safe integers", ["resume", "unless-red", "9007199254740992"], {}],
    ["resume unless-red of a halt with another word", ["resume", "unless-red", "42", "now"], {}],
    ["no URL", ["resume"], { FACTORY_URL: undefined }],
    ["no token file", ["resume"], { FACTORY_TOKEN_FILE: undefined }],
  ] as [string, string[], Record<string, string | undefined>][])("%s prints the usage and exits 2", async (_, args, env) => {
    const r = await run(args, env);
    expect(r.code).toBe(2);
    expect(r.err).toContain("usage: scripts/factory");
    expect(seen).toEqual([]);
  });
});

describe("door: what is so now, read back (T377)", () => {
  const SEND = "POST /factory/door", READ = "GET /factory";
  const UNREAD = "The change was made, but what is so now could not be read. To read it: scripts/factory get factory\n";
  const now = (state: string, open: boolean, n: number) => ({ repo: "o/r", factory: { door: state, halted: false }, door: { open, why: open ? null : "x", proposals_a_day: n, proposals_left: n } });
  const sent = () => seen.map((s) => `${s.method} ${s.url}`);

  // The server says something else than was asked for, in its state and in its number: the line is the server's.
  test.each([
    [["door", "close"], now("open", true, 1), "The door is open; the doctor may make 1 proposal in any 24 hours."],
    [["door", "5"], now("open", true, 3), "The door is open; the doctor may make 3 proposals in any 24 hours."],
    [["door", "open"], now("owner", false, 1), "The door is shut; once it is open, the doctor may make 1 proposal in any 24 hours."],
    [["door", "2"], now("owner", false, 6), "The door is shut; once it is open, the doctor may make 6 proposals in any 24 hours."],
    [["door", "open"], now("breaker", false, 1), "The door is shut by its breaker; once it is open, the doctor may make 1 proposal in any 24 hours."],
    [["door", "7"], now("breaker", false, 12), "The door is shut by its breaker; once it is open, the doctor may make 12 proposals in any 24 hours."],
    [["door", "close"], now("open", false, 1), "The door is open, but held while the factory is halted, main is red or builds keep failing; the doctor may make 1 proposal in any 24 hours."],
    [["door", "4"], now("open", false, 9), "The door is open, but held while the factory is halted, main is red or builds keep failing; the doctor may make 9 proposals in any 24 hours."],
  ])("%j, and the server says %j", async (args, state, line) => {
    routes = { [SEND]: [200, { seq: 5 }], [READ]: [200, state] };
    expect(await run(args)).toEqual({ code: 0, out: '{"seq":5}\n', err: `${line}\n` });
    expect(sent()).toEqual([SEND, READ]);
    expect(seen.map((s) => s.headers.authorization)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
  });

  test.each([
    ["dropped", "drop"],
    ["a 500", [500, { error: "boom" }]],
    ["a state it does not know", [200, now("ajar", false, 3)]],
    ["a shut door the server calls open", [200, now("owner", true, 3)]],
    ["no number", [200, { factory: { door: "open" }, door: { open: true } }]],
    ["a number that is not one", [200, now("open", true, 0)]],
    ["no door at all", [200, { factory: { door: "open" } }]],
    ["no factory at all", [200, { door: { open: true, proposals_a_day: 3 } }]],
    ["null", [200, null]],
  ] as [string, Canned][])("a read back that is %s: the change was made, and it says how to read it", async (_, read) => {
    routes = { [SEND]: [200, { seq: 5 }], [READ]: read };
    const r = await run(["door", "open"]);
    expect(r).toEqual({ code: 0, out: '{"seq":5}\n', err: UNREAD });
    expect(r.err).not.toContain("ajar");
    expect(sent()).toEqual([SEND, READ]);
  });

  test("a read back that is not JSON: the same", async () => {
    routes = { [SEND]: [200, { seq: 5 }] };
    answer = "<html>not json</html>";
    expect(await run(["door", "3"])).toEqual({ code: 0, out: '{"seq":5}\n', err: UNREAD });
  });

  test("a read back that never comes: it ends at FACTORY_TIMEOUT_MS, the same", async () => {
    routes = { [SEND]: [200, { seq: 5 }], [READ]: [200, now("open", true, 3)] };
    slow = { [READ]: [HOUR_MS] };
    const started = Date.now();
    expect(await run(["door", "open"], { FACTORY_TIMEOUT_MS: "300", ...defaultAnHour(10_000) })).toEqual({ code: 0, out: '{"seq":5}\n', err: UNREAD }); // its default hangs
    expect(Date.now() - started).toBeLessThan(STUCK_MS);
  });

  test.each([
    ["a 409", [409, { seq: 5, rejected: "not-enabled", why: "already" }], 1],
    ["a 400", [400, { error: "proposals_a_day: a whole number from 1 to 12" }], 1],
    ["a lost answer", "drop", 1],
  ] as [string, Canned, number][])("%s: one request, and no line", async (_, answered, code) => {
    routes = { [SEND]: answered, [READ]: [200, now("open", true, 3)] };
    const r = await run(["door", "open"]);
    expect(r.code).toBe(code);
    expect(sent()).toEqual([SEND]);
    expect(r.out + r.err).not.toMatch(/The door|what is so now/);
    if (answered !== "drop") expect(r).toMatchObject({ out: `${JSON.stringify(answered[1])}\n`, err: "" });
  });

  test("other commands read nothing back", async () => {
    routes = { "POST /factory/resume": [200, { seq: 5 }], [READ]: [200, now("open", true, 3)] };
    expect(await run(["resume"])).toEqual({ code: 0, out: '{"seq":5}\n', err: "" });
    expect(sent()).toEqual(["POST /factory/resume"]);
  });

  test("the usage names the three forms of door and what the number does", async () => {
    const { err } = await run(["door", "ajar"]);
    expect(err).toContain("door open | door close | door <n>");
    expect(err).toContain("<n>, 1 to 12, opens nothing");
    expect(err).toContain("the most proposals the doctor may make in any 24 hours");
  });
});

describe("fresh-start", () => {
  const PHRASE = "discard 40 events and 2 tickets of owner/sandbox";
  const PLAN = "GET /factory/fresh-start", LOG = "GET /events?after=0", SEND = "POST /factory/fresh-start";
  const plan = (refusals: string[] = [], running = false): Canned => [200, { factory: "owner/sandbox", events: 40, last_seq: 40, tickets: 2, confirm: PHRASE, refusals, running }];
  const RUNNING = plan(["a fresh start is running: wait for it to end"], true);
  const log = (archive: string | null): Canned => [200, { events: [archive === null ? { seq: 1, kind: "RunnerRegistered", payload: {} } : { seq: 1, kind: "HistoryStarted", payload: { archive } }] }];
  const DONE = { seq: 1, discarded: { last_seq: 40, events: 40, tickets: 2 }, archive: "archive/2026-12-14T02-03-04Z-seq40/", export_prefix: "history/2026-12-14T02-03-04Z/" };
  const sent = () => seen.map((s) => `${s.method} ${s.url}`);

  test("a Worker without the route: deploy first, and nothing more is sent", async () => {
    routes = { [PLAN]: [404, { error: "no such read" }] };
    const r = await run(["fresh-start"], {}, `${PHRASE}\n`);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Deploy the current main first:\n  scripts/deploy/deploy.sh deploy");
    expect(sent()).toEqual([PLAN]);
  });

  test("not halted and idle: it lists why, and sends nothing more", async () => {
    routes = { [PLAN]: plan(["the factory is not halted: run `scripts/factory halt` first"]) };
    const r = await run(["fresh-start"], {}, `${PHRASE}\n`);
    expect(r.code).toBe(1);
    expect(r.err).toContain("  - the factory is not halted");
    expect(r.err).toContain("Nothing was changed.");
    expect(sent()).toEqual([PLAN]);
  });

  test.each([["another line", "yes\n"], ["no line", ""]])("%s typed: not confirmed, and nothing sent", async (_, typed) => {
    routes = { [PLAN]: plan() };
    const r = await run(["fresh-start"], {}, typed);
    expect(r.out).toContain(`To go on, type:\n  ${PHRASE}`);
    expect(r.err).toContain("Not confirmed. Nothing was changed.");
    expect([r.code, sent()]).toEqual([1, [PLAN]]);
  });

  test("the phrase typed: it sends it, and prints where the old history went and the steps after", async () => {
    routes = { [PLAN]: plan(), [LOG]: log(null), [SEND]: [200, DONE] };
    const r = await run(["fresh-start"], {}, `${PHRASE}\n`);
    expect(r.code).toBe(0);
    expect(sent()).toEqual([PLAN, LOG, SEND]);
    expect(JSON.parse(seen[2]!.body)).toEqual({ confirm: PHRASE });
    expect(seen[2]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[2]!.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen[2]!.headers["content-type"]).toBe("application/json");
    expect(seen[0]!.headers["idempotency-key"]).toBe(undefined);
    expect(r.out).toContain(`archived under ${DONE.archive}; the new one exports under ${DONE.export_prefix}.\nNext:
  1. scripts/factory get "events?after=0"   one event, HistoryStarted; the factory halted by owner
  2. the runner, through POST /factory/sql: SELECT id, name, last_seen_at FROM runners
     (the same id as before, seen within the last minute). If runner/ changed between the installed
     runner's commit and this deploy's, install the runner again first (scripts/runner-service/install.sh)
  3. scripts/factory resume
  4. one rehearsal round (scripts/e2e/main.ts): its replay check runs on the new history`);
    expect(r.out).toContain("install the runner again first (scripts/runner-service/install.sh)");
    expect(r.out).not.toContain("deploy.sh");
    expect(r.out).not.toContain("get tickets");
  });

  test("the phrase typed with FACTORY_KEY set: the POST carries that key", async () => {
    routes = { [PLAN]: plan(), [LOG]: log(null), [SEND]: [200, DONE] };
    expect((await run(["fresh-start"], { FACTORY_KEY: "fresh-again" }, `${PHRASE}\n`)).code).toBe(0);
    expect(seen[2]!.headers["idempotency-key"]).toBe("fresh-again");
    expect(seen[2]!.headers["content-type"]).toBe("application/json");
  });

  test("refused when sent: the reasons, and nothing changed", async () => {
    routes = { [PLAN]: plan(), [LOG]: log(null), [SEND]: [409, { refused: ["job 9 (T2, build) is leased: wait for it to finish, or stop its ticket"] }] };
    const r = await run(["fresh-start"], {}, `${PHRASE}\n`);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Refused:\n  - job 9 (T2, build) is leased");
    expect(r.err).toContain("Nothing was changed.");
  });

  // A lost answer is judged once no fresh start runs, by the log's first event: a new HistoryStarted, not the one there before.
  test.each([
    ["first fresh start, done", null, "archive/new/", 0, "It was done: the log begins with HistoryStarted, archive archive/new/."],
    ["first fresh start, not done", null, null, 1, "It was not done"],
    ["repeat fresh start, done", "archive/old/", "archive/new/", 0, "It was done"],
    ["repeat fresh start, not done", "archive/old/", "archive/old/", 1, "It was not done"],
  ] as const)("a lost answer on a %s", async (_, was, now, code, says) => {
    for (const lost of ["drop", [500, { error: "boom" }]] as const) {
      seen = [];
      routes = { [PLAN]: [plan(), plan()], [LOG]: [log(was), log(now)], [SEND]: lost as Canned };
      const r = await run(["fresh-start"], {}, `${PHRASE}\n`);
      expect(sent()).toEqual([PLAN, LOG, SEND, PLAN, LOG]);
      expect(r.err).toContain("The answer was lost");
      expect(r.code).toBe(code);
      expect(r.out + r.err).toContain(says);
    }
  });

  test("a lost answer while it still runs: it waits, and the old log first read is not taken for a failure", async () => {
    routes = { [PLAN]: [plan(), RUNNING, RUNNING, plan()], [LOG]: [log("archive/old/"), log("archive/old/"), log("archive/old/"), log("archive/new/")], [SEND]: "drop" };
    const r = await run(["fresh-start"], { FACTORY_WAIT_MS: "5000" }, `${PHRASE}\n`);
    expect(r.err).not.toContain("It was not done");
    expect(r.out).toContain("It was done: the log begins with HistoryStarted, archive archive/new/.");
    expect([r.code, sent()]).toEqual([0, [PLAN, LOG, SEND, PLAN, LOG, PLAN, LOG, PLAN, LOG]]);
  });

  test("a recovery read slower than the wait: it ends at the deadline, unknown", async () => {
    routes = { [PLAN]: [plan(), plan()], [LOG]: log("archive/old/"), [SEND]: "drop" };
    slow = { [PLAN]: [0, HOUR_MS] }; // only the recovery read is late
    const started = Date.now();
    const r = await run(["fresh-start"], { FACTORY_WAIT_MS: "300" }, `${PHRASE}\n`);
    expect(Date.now() - started).toBeLessThan(STUCK_MS);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Unknown: it may still finish.");
  });

  test("a lost answer that is still running when the wait ends: unknown, and not to be run again", async () => {
    routes = { [PLAN]: [plan(), RUNNING], [LOG]: log("archive/old/"), [SEND]: "drop" };
    const r = await run(["fresh-start"], { FACTORY_WAIT_MS: "300" }, `${PHRASE}\n`);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Unknown: it may still finish. Do not run fresh-start again.");
    expect(r.err).not.toContain("run fresh-start again.\n");
  });
});

describe("import", () => {
  const PREFIX = "history/2026-12-15T21-47-23Z/";
  const PHRASE = `load seq 40, 40 events and 2 tickets, from ${PREFIX} into owner/sandbox`;
  const NOTE = `restored from ${PREFIX} at seq 40, exported 2026-12-17T21-00-00Z`;
  const PLAN = `GET /factory/import?prefix=${encodeURIComponent(PREFIX)}`, LOG = "GET /events?after=40", SEND = "POST /factory/import";
  const plan = (refusals: string[] = [], running = false): Canned => [200, {
    factory: "owner/sandbox", prefix: PREFIX, seq: 40, exported_at: Date.parse("2026-12-17T21:00:00Z"), migration: 2, events: 40, tickets: 2,
    confirm: PHRASE, note: NOTE, refusals, running,
  }];
  const log = (halted: boolean): Canned => [200, { events: halted ? [{ seq: 41, kind: "Halted", rejected: null, payload: { reason: "owner", note: NOTE } }] : [] }];
  const sent = () => seen.map((s) => `${s.method} ${s.url}`);

  test("a Worker without the route: deploy first, and nothing more is sent", async () => {
    routes = { [PLAN]: [404, { error: "no such read" }] };
    const r = await run(["import", PREFIX], {}, `${PHRASE}\n`);
    expect(r.err).toContain("Deploy the current main first:\n  scripts/deploy/deploy.sh deploy");
    expect(r.err).toContain("Send it nothing before the import (no halt, no runner registration)");
    expect([r.code, sent()]).toEqual([1, [PLAN]]);
  });

  test("a factory that is not empty: it says why, and sends nothing more", async () => {
    routes = { [PLAN]: plan(["this factory is not empty (3 events): an import never writes over a history"]) };
    const r = await run(["import", PREFIX], {}, `${PHRASE}\n`);
    expect(r.err).toContain("  - this factory is not empty (3 events)");
    expect(r.err).toContain("Nothing was loaded.");
    expect([r.code, sent()]).toEqual([1, [PLAN]]);
  });

  test.each([["another line", "yes\n"], ["no line", ""]])("%s typed: not confirmed, and nothing sent", async (_, typed) => {
    routes = { [PLAN]: plan() };
    const r = await run(["import", PREFIX], {}, typed);
    expect(r.out).toContain(`seq 40 at migration 2, exported 2026-12-17T21:00:00.000Z`);
    expect(r.out).toContain(`logs Halted\n(owner, "${NOTE}")`);
    expect(r.out).toContain("a pending Notify or PostStatus may post a second time");
    expect(r.out).toContain(`To go on, type:\n  ${PHRASE}`);
    expect(r.err).toContain("Not confirmed. Nothing was loaded.");
    expect([r.code, sent()]).toEqual([1, [PLAN]]);
  });

  test("the phrase typed: it sends the prefix and the phrase, and prints the steps to resume", async () => {
    routes = { [PLAN]: plan(), [SEND]: [200, { seq: 41, restored: 40, note: NOTE, exports_to: PREFIX }] };
    const r = await run(["import", PREFIX], {}, `${PHRASE}\n`);
    expect([r.code, sent()]).toEqual([0, [PLAN, SEND]]);
    expect(JSON.parse(seen[1]!.body)).toEqual({ prefix: PREFIX, confirm: PHRASE });
    expect(seen[1]!.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen[1]!.headers["content-type"]).toBe("application/json");
    expect(seen[0]!.headers["idempotency-key"]).toBe(undefined);
    expect(r.out).toContain(`Done: seq 40 loaded.\nNext, before anything acts on it:\n  1. scripts/factory get "events?after=40"`);
    expect(r.out).toContain("4. scripts/factory resume");
    expect(r.out).toContain(`it exports under ${PREFIX}.`);
  });

  test("the phrase typed with FACTORY_KEY set: the POST carries that key", async () => {
    routes = { [PLAN]: plan(), [SEND]: [200, { seq: 41, restored: 40, note: NOTE, exports_to: PREFIX }] };
    expect((await run(["import", PREFIX], { FACTORY_KEY: "import-again" }, `${PHRASE}\n`)).code).toBe(0);
    expect(seen[1]!.headers["idempotency-key"]).toBe("import-again");
    expect(seen[1]!.headers["content-type"]).toBe("application/json");
  });

  test("refused when sent: the reasons", async () => {
    routes = { [PLAN]: plan(), [SEND]: [409, { refused: ["the import stopped: chunk abc (events from 1) is missing; the factory is still empty, run it again"] }] };
    const r = await run(["import", PREFIX], {}, `${PHRASE}\n`);
    expect(r.err).toContain("Refused:\n  - the import stopped: chunk abc");
    expect(r.code).toBe(1);
  });

  test.each([
    ["done", true, 0, `It was done: the log holds Halted at seq 41, "${NOTE}".`],
    ["not done", false, 1, "It was not done: no import is running"],
  ] as const)("a lost answer, %s: read back from the log once no import runs", async (_, halted, code, says) => {
    for (const lost of ["drop", [500, { error: "boom" }]] as const) {
      seen = [];
      routes = { [PLAN]: [plan(), plan()], [LOG]: log(halted), [SEND]: lost as Canned };
      const r = await run(["import", PREFIX], {}, `${PHRASE}\n`);
      expect(sent()).toEqual([PLAN, SEND, PLAN, LOG]);
      expect(r.err).toContain("The answer was lost");
      expect([r.code, r.out + r.err]).toEqual([code, expect.stringContaining(says)]);
    }
  });

  test("a lost answer whose Halted was refused is not taken for done", async () => {
    routes = { [PLAN]: [plan(), plan()], [LOG]: [200, { events: [{ seq: 41, kind: "Halted", rejected: "not-enabled", payload: { reason: "owner", note: NOTE } }] }], [SEND]: "drop" };
    const r = await run(["import", PREFIX], { FACTORY_WAIT_MS: "300" }, `${PHRASE}\n`);
    expect(r.code).toBe(1);
    expect(r.out + r.err).not.toContain("It was done");
  });

  test("a lost answer still running at the deadline: unknown, and not to be run again", async () => {
    routes = { [PLAN]: [plan(), plan(["an import is running: wait for it to end"], true)], [LOG]: log(false), [SEND]: "drop" };
    const r = await run(["import", PREFIX], { FACTORY_WAIT_MS: "300" }, `${PHRASE}\n`);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Unknown: it may still finish. Do not run import again.");
  });
});

describe("diagnose (#251)", () => {
  test("prints the fix-ticket body, outside-fix line, or not-parked message from GET /tickets/:id/diagnose", async () => {
    routes = {
      "GET /tickets/7/diagnose": [200, { outcome: "ticket", text: "T7 (Fix foo) failed to build 2 times.\n\nFind the cause and fix it; change nothing else; say in the pull request what to file again." }],
    };
    const r1 = await run(["diagnose", "7"]);
    expect(r1.code).toBe(0);
    expect(r1.out).toContain("T7 (Fix foo) failed to build 2 times.");
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual(["GET /tickets/7/diagnose"]);

    seen = [];
    routes = {
      "GET /tickets/8/diagnose": [200, { outcome: "outside", text: "A factory ticket would fail the same way: fix this outside the factory (runner step)." }],
    };
    const r2 = await run(["diagnose", "8"]);
    expect(r2.code).toBe(0);
    expect(r2.out.trim()).toBe("A factory ticket would fail the same way: fix this outside the factory (runner step).");

    seen = [];
    routes = {
      "GET /tickets/9/diagnose": [200, { outcome: "not-parked", message: "T9 (Idle) is in phase hold, not parked; nothing to diagnose." }],
    };
    const r3 = await run(["diagnose", "9"]);
    expect(r3.code).toBe(0);
    expect(r3.out.trim()).toBe("T9 (Idle) is in phase hold, not parked; nothing to diagnose.");

    seen = [];
    routes = { "GET /tickets/999/diagnose": [404, { error: "no such ticket" }] };
    const r4 = await run(["diagnose", "999"]);
    expect(r4.code).toBe(1);
    expect(r4.err).toContain("no such ticket");
  });
});
