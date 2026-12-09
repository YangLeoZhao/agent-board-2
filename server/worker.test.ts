// The Worker of wrangler.toml's `main` in workerd itself, through miniflare: a
// request goes to the Worker, then to the Durable Object, then through a door.
// Here the Access token is checked by workerd's own Web Crypto, and a runner takes a
// lease, heartbeats and reports over HTTP.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseHeartbeatReply, parseLeaseGrant, parseReportReply } from "../runner/replies.ts";
import { SCHEMA } from "./test/harness.ts";
import { CLAIMS, NOW, OWNER_TOKEN, ownerAuth, keyPair, sign } from "./test/access.ts";
import { ENV } from "./test/world.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const TOML = readFileSync(join(ROOT, "wrangler.toml"), "utf8");
const toml = (key: string, section = ""): unknown =>
  JSON.parse(TOML.slice(TOML.indexOf(section)).match(new RegExp(`^${key} = (.*?)( #.*)?$`, "m"))![1]!);
const MAIN = toml("main") as string;
const CLASS = toml("class_name", "[[durable_objects.bindings]]") as string;

function modules(path: string, out = new Map<string, string>()): Map<string, string> {
  const js = stripTypeScriptTypes(readFileSync(join(ROOT, path), "utf8"));
  out.set(path, js);
  for (const [, spec] of js.matchAll(/from "(\.{1,2}\/[^"]+)"/g)) {
    const dep = relative(ROOT, join(ROOT, dirname(path), spec!));
    if (!out.has(dep)) modules(dep, out);
  }
  return out;
}

// The Worker as `main` builds it, wired to fakes, with one more path to feed the object an event.
const ENTRY = `
import { worker } from "./${MAIN}";
let now = ${NOW};
const unused = () => Promise.reject(new Error("not called here"));
const w = worker(
  (env) => ({
    github: {
      observePr: unused, observeMain: unused, mergePr: unused, updateBranch: unused, rerunCi: unused, postStatus: unused, changedLines: unused,
      mintToken: (kind) => Promise.resolve({ token: "gh-" + kind, expires: now + 3600000 }),
    },
    alerts: { notify: unused },
    clock: { now: () => now },
    env: { config: env.CONFIG, prompts: env.PROMPTS },
    schema: env.SCHEMA,
    config_hash: "c".repeat(64),
  }),
  (env) => ({ access: { issuer: env.ISSUER, audience: env.AUDIENCE, email: env.EMAIL, keys: async () => env.KEYS }, token_hash: env.OWNER_HASH }),
);
export default { fetch: w.fetch };
export class ${CLASS} extends w.FactoryObject {
  async fetch(req) {
    if (new URL(req.url).pathname !== "/test/submit") return super.fetch(req);
    now += 1000;
    return Response.json(await this.factory.submit({ ts: now, ...(await req.json()) }));
  }
}
`;

const RUNNER_CREDENTIAL = "runner-1-test-credential";
let mf: Miniflare;
let jwt: string;

async function send(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await mf.dispatchFetch(`http://factory${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as any) };
}
const owner = (method: string, path: string, body?: unknown, key = `k-${method}-${path}`) =>
  send(method, path, { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": key }, body);
const runner = (path: string, body: unknown) => send("POST", `/runner/${path}`, { authorization: `Bearer ${RUNNER_CREDENTIAL}` }, body);

// Miniflare's own directory goes in one of ours, which afterAll removes (server/workerd.test.ts).
const tmp = mkdtempSync(join(tmpdir(), "worker-test-"));

beforeAll(async () => {
  const { privateKey, jwk } = await keyPair("k1");
  jwt = await sign(privateKey, { alg: "RS256", kid: "k1" }, CLAIMS);
  const auth = await ownerAuth(async () => [jwk]);
  const outer = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    mf = new Miniflare({
      modules: [
        { type: "ESModule", path: join(ROOT, "entry.js"), contents: ENTRY },
        ...[...modules(MAIN)].map(([path, contents]) => ({ type: "ESModule" as const, path: join(ROOT, path), contents })),
      ],
      modulesRoot: ROOT,
      compatibilityDate: toml("compatibility_date") as string,
      compatibilityFlags: toml("compatibility_flags") as string[],
      durableObjects: { [toml("name", "[[durable_objects.bindings]]") as string]: { className: CLASS, useSQLite: true } },
      bindings: {
        CONFIG: ENV.config, PROMPTS: ENV.prompts, SCHEMA, KEYS: [jwk], OWNER_HASH: auth.token_hash,
        ISSUER: auth.access.issuer, AUDIENCE: auth.access.audience, EMAIL: auth.access.email,
      },
    });
  } finally {
    if (outer === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = outer;
  }
});

afterAll(async () => {
  await mf.dispose();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

test("the deployed module exports the class wrangler.toml binds", () => {
  expect(readFileSync(join(ROOT, MAIN), "utf8")).toMatch(new RegExp(`^export const ${CLASS} = `, "m"));
});

test("the owner signs in with Access or the bearer token, and a stranger does not", async () => {
  expect((await send("GET", "/factory", { "cf-access-jwt-assertion": jwt })).status).toBe(200);
  expect((await send("GET", "/factory", { "cf-access-jwt-assertion": `${jwt.slice(0, -4)}AAAA` })).status).toBe(401);
  expect((await send("GET", "/factory", { authorization: `Bearer ${OWNER_TOKEN}` })).status).toBe(200);
  expect((await send("GET", "/factory", {})).status).toBe(401);
});

test("a ticket goes from the owner to a runner and back, over HTTP", async () => {
  const hash = createHash("sha256").update(RUNNER_CREDENTIAL).digest("hex");
  expect((await owner("POST", "/runners", { name: "mac-1", token_hash: hash })).body).toMatchObject({ runner: 1 });
  expect((await owner("POST", "/tickets", { title: "Add a thing", body: "Make it so." })).body).toMatchObject({ ticket: 1 });
  const { spec_hash } = (await owner("GET", "/tickets/1")).body.ticket;
  expect((await owner("POST", "/tickets/1/approve", { spec_hash })).status).toBe(200);
  await mf.dispatchFetch("http://factory/test/submit", {
    method: "POST", body: JSON.stringify({ actor: "github", ticket_id: null, dedup: null, kind: "MainObserved", payload: { main_sha: "a".repeat(40), ci: "pass" } }),
  });

  const lease = await runner("lease", { limited: false });
  expect(lease.status).toBe(200);
  const g = parseLeaseGrant(lease.body, ENV.config);
  expect([g.kind, g.inputs.ticket.id, g.github.token]).toEqual(["build", 1, "gh-build"]);
  expect(parseHeartbeatReply((await runner("heartbeat", { job: g.job, token: g.token })).body)).toEqual({ live: true, github: null });
  const result = { pushed: null, pr_number: null, failed_step: "clone", note: null, usage: null };
  expect(parseReportReply((await runner("report", { job: g.job, token: g.token, result })).body)).toEqual({ accepted: true });
  expect(parseReportReply((await runner("report", { job: g.job, token: g.token, result })).body)).toEqual({ accepted: true });

  const events = (await owner("GET", "/tickets/1")).body.events.map((e: { kind: string; rejected: string | null }) => [e.kind, e.rejected]);
  expect(events.filter(([k]: [string]) => k === "JobReported")).toEqual([["JobReported", null]]);
  expect((await send("GET", "/tickets/1", { authorization: `Bearer ${RUNNER_CREDENTIAL}` })).status).toBe(401);
  expect((await send("POST", "/runner/lease", { authorization: `Bearer ${OWNER_TOKEN}` }, { limited: false })).status).toBe(401);
});
