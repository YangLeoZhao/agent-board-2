// What the Worker prints in workerd when a request throws (server/log.ts): one entry, with the
// method, the path and the frames, and never the request's credential or a ticket's text. A
// refusal prints nothing. The clock starts in 2100, so no alarm fires and prints its own. Below, the
// deployed object's own entries: its secrets read at the start, its construction, its background work.
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { RUNNER_PROTOCOL } from "../core/types.ts";
import { parseLeaseGrant } from "../runner/replies.ts";
import { OWNER_TOKEN, keyPair, ownerAuth } from "./test/access.ts";
import { SCHEMA } from "./test/harness.ts";
import { parseToml } from "./test/toml.ts";
import { ENV } from "./test/world.ts";
import { MAIN, ROOT, WORKERD_CONFIG_HASH, modules, startWorker, stdio, toml } from "./test/workerd.ts";

const NOW = 4_102_444_800_000;
const CREDENTIAL = "runner-log-test-credential";
const TITLE = "Title-of-the-logged-ticket";
const BODY = "Body-of-the-logged-ticket";
const tmp = mkdtempSync(join(tmpdir(), "worker-log-test-"));
let mf: Miniflare;
let stderr = "";

async function send(method: string, path: string, token: string, body?: unknown, key?: string) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) };
  const res = await mf.dispatchFetch(`http://factory${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) : text };
}
const count = (text: string, part: string) => text.split(part).length - 1;
// The first line of each entry server/log.ts printed; workerd's own lines on the stream are not entries.
const entries = () => stderr.match(/^(?:[A-Z]+ \/\S*|worker|object|secrets|start|alarm|background|export): .*/gm) ?? [];

beforeAll(async () => {
  const { jwk } = await keyPair("k1");
  mf = startWorker({ now: NOW, auth: await ownerAuth(async () => [jwk]), keys: [jwk], tmp, stderr: (t) => void (stderr += t) });
});

afterAll(async () => {
  await mf.dispose();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

test("a request that throws prints one entry, with its path and frames and no credential or ticket text; a refusal prints none", { timeout: 30_000 }, async () => {
  const hash = createHash("sha256").update(CREDENTIAL).digest("hex");
  expect((await send("POST", "/runners", OWNER_TOKEN, { name: "mac-1", token_hash: hash }, "add")).status).toBe(200);
  expect((await send("POST", "/tickets", OWNER_TOKEN, { title: TITLE, body: BODY }, "create")).status).toBe(200);
  const { spec_hash } = (await send("GET", "/tickets/1", OWNER_TOKEN)).body.ticket;
  expect((await send("POST", "/tickets/1/approve", OWNER_TOKEN, { spec_hash }, "approve")).status).toBe(200);
  await mf.dispatchFetch("http://factory/test/submit", {
    method: "POST", body: JSON.stringify({ actor: "github", ticket_id: null, dedup: null, kind: "MainObserved", payload: { main_sha: "a".repeat(40), ci: "pass" } }),
  });
  const lease = await send("POST", "/runner/lease", CREDENTIAL, { limited: false, config_hash: WORKERD_CONFIG_HASH, protocol: RUNNER_PROTOCOL });
  const g = parseLeaseGrant(lease.body, ENV.config);

  // A push comes with a reading of its PR, and the stand-in's observePr rejects.
  const result = { pushed: "c".repeat(40), pr_number: 5, failed_step: null, note: null, usage: null, leak: false };
  expect((await send("POST", "/runner/report", CREDENTIAL, { job: g.job, token: g.token, result })).status).toBe(500);
  await expect.poll(() => entries().length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(entries()).toEqual(["POST /runner/report: Error: not called here"]);
  expect(count(stderr, "not called here")).toBe(1);
  expect(stderr).toMatch(/^ {4}at /m);
  for (const secret of [CREDENTIAL, TITLE, BODY]) expect(stderr).not.toContain(secret);

  // A refusal adds no entry: a stranger (401), no such call (404), an approval of another spec (409).
  // The same report again throws again: its entry comes after any theirs would have, on the one stream.
  expect((await send("POST", "/runner/heartbeat", "a-stranger", { job: g.job, token: g.token })).status).toBe(401);
  expect((await send("POST", "/runner/nothing", CREDENTIAL, {})).status).toBe(404);
  expect((await send("POST", "/tickets/1/approve", OWNER_TOKEN, { spec_hash: "0".repeat(64) }, "approve-other")).status).toBe(409);
  expect((await send("POST", "/runner/report", CREDENTIAL, { job: g.job, token: g.token, result })).status).toBe(500);
  await expect.poll(() => entries().length, { timeout: 10_000 }).toBeGreaterThan(1);
  expect(entries()).toEqual(["POST /runner/report: Error: not called here", "POST /runner/report: Error: not called here"]);
});

test("the 500 of a failed request is the error main rethrows, as miniflare renders it, and no print holds the request's body", { timeout: 30_000 }, async () => {
  const before = stderr.length;
  const credential = "runner-log-test-credential-2";
  const note = "Note-of-the-logged-report";
  expect((await send("POST", "/runners", OWNER_TOKEN, { name: "mac-2", token_hash: createHash("sha256").update(credential).digest("hex") }, "add-2")).status).toBe(200);
  expect((await send("POST", "/tickets", OWNER_TOKEN, { title: "second", body: "second" }, "create-2")).status).toBe(200);
  const { spec_hash } = (await send("GET", "/tickets/2", OWNER_TOKEN)).body.ticket;
  expect((await send("POST", "/tickets/2/approve", OWNER_TOKEN, { spec_hash }, "approve-2")).status).toBe(200);
  const lease = await send("POST", "/runner/lease", credential, { limited: false, config_hash: WORKERD_CONFIG_HASH, protocol: RUNNER_PROTOCOL });
  const g = parseLeaseGrant(lease.body, ENV.config);

  const result = { pushed: "d".repeat(40), pr_number: 6, failed_step: null, note, usage: null, leak: false };
  const res = await mf.dispatchFetch("http://factory/runner/report", {
    method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body: JSON.stringify({ job: g.job, token: g.token, result }),
  });
  expect(res.status).toBe(500);
  // The Worker answers nothing of its own: it rethrows, and miniflare (the platform, deployed) writes the 500.
  // Its only frame is miniflare's: nothing printed here, nor the request, reaches it.
  expect(await res.text()).toMatch(/^Error: not called here\n {4}at async Object\.fetch \(file:\/\/\S+\/node_modules\/miniflare\/dist\/src\/workers\/core\/entry\.worker\.js:\d+:\d+\)$/);
  await expect.poll(() => count(stderr.slice(before), "not called here"), { timeout: 10_000 }).toBeGreaterThan(0);
  const printed = stderr.slice(before);
  expect(count(printed, "POST /runner/report: Error: not called here")).toBe(1);
  for (const part of [note, credential, "d".repeat(40), '"pushed"']) expect(printed).not.toContain(part);
});

// The deployed FactoryObject (server/worker.ts's export), given the bindings by the object classes
// below: each one breaks one entry. A fake-wired object's alarm, whose background work rejects.
const VARS = parseToml(readFileSync(join(ROOT, "wrangler.toml"), "utf8")).vars as Record<string, string>;
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
const STORE_MARK = "Store-failure-text";
const BACKGROUND_MARK = "Background-work-failure";
const THROWN_MARK = "Object-fetch-failure";
const DEPLOYED_ENTRY = `
import deployedWorker, { FactoryObject as Deployed, worker } from "./${MAIN}";
const secret = (v) => ({ get: async () => v });
const bucket = { get: async () => null, put: async () => ({}), list: async () => ({ objects: [], truncated: false }), delete: async () => {} };
const bound = (env) => ({
  ...env.VARS, OWNER_TOKEN_HASH: "0".repeat(64), EXPORTS: bucket,
  BUILDER_APP_KEY: secret(env.PEM), REVIEWER_APP_KEY: secret(env.PEM), WEBHOOK_SECRET: secret("fake-webhook-secret"),
});
export class SecretsObject extends Deployed {
  constructor(ctx, env) { super(ctx, { ...bound(env), BUILDER_APP_KEY: { get: () => Promise.reject(new Error(${JSON.stringify(STORE_MARK)})) } }); }
}
export class BrokenObject extends Deployed {
  constructor(ctx, env) { const b = bound(env); delete b.EXPORTS; super(ctx, b); }
}
// A table named factory and nothing else: the start migrates a database without the schema, and throws.
export class StartObject extends Deployed {
  constructor(ctx, env) { ctx.storage.sql.exec("CREATE TABLE factory (id INTEGER)"); super(ctx, bound(env)); }
}
export class ThrowingObject extends Deployed {
  constructor(ctx, env) { super(ctx, bound(env)); }
  async fetch() { throw new Error(${JSON.stringify(THROWN_MARK)}); }
}
const unused = () => Promise.reject(new Error("not called here"));
const fake = worker(
  (env) => ({
    github: { observePr: unused, observeMain: unused, mergePr: unused, updateBranch: unused, rerunCi: unused, postStatus: unused, changedLines: unused, mintToken: unused },
    alerts: { notify: unused }, clock: { now: () => ${NOW} }, env: { config: env.CONFIG, prompts: env.PROMPTS }, schema: env.SCHEMA,
    config_hash: ${JSON.stringify(WORKERD_CONFIG_HASH)}, commit: null,
  }),
  () => ({ access: null, token_hash: ${JSON.stringify(createHash("sha256").update(OWNER_TOKEN).digest("hex"))} }),
  () => () => Promise.resolve("fake-webhook-secret"),
);
export class BackgroundObject extends fake.FactoryObject {
  async fetch() {
    this.factory.settled = () => Promise.reject(new Error(${JSON.stringify(BACKGROUND_MARK)}));
    await this.alarm().catch(() => {});
    return new Response("alarm run");
  }
}
// A halt sent while an import runs: Factory.submit refuses its event.
export class ImportingObject extends fake.FactoryObject {
  fetch() {
    this.factory.importing = true;
    return super.fetch(new Request("http://factory/factory/halt", {
      method: "POST", body: "{}",
      headers: { authorization: "Bearer " + ${JSON.stringify(OWNER_TOKEN)}, "idempotency-key": "halt-while-importing", "content-type": "application/json" },
    }));
  }
}
export default {
  async fetch(req, env) {
    // The deployed Worker, routing to ThrowingObject: whether its fetch threw, not what miniflare made of it.
    if (new URL(req.url).pathname === "/DeployedWorker") {
      try {
        const res = await deployedWorker.fetch(req, { ...bound(env), FACTORY: env.ThrowingObject });
        return new Response("answered " + res.status);
      } catch (err) {
        return new Response("threw: " + (err instanceof Error ? err.message : typeof err));
      }
    }
    const ns = env[new URL(req.url).pathname.slice(1)];
    return ns.get(ns.idFromName("factory")).fetch(req);
  },
};
`;

describe("the deployed object's own entries", () => {
  let deployed: Miniflare;
  let printed = "";
  const entriesOf = (where: string) => printed.match(new RegExp(`^${where}: .*`, "gm")) ?? [];

  beforeAll(() => {
    const outer = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      deployed = new Miniflare({
        ...stdio((t) => void (printed += t)),
        modules: [{ type: "ESModule", path: join(ROOT, "entry.js"), contents: DEPLOYED_ENTRY }, ...modules(MAIN)],
        modulesRoot: ROOT,
        compatibilityDate: toml("compatibility_date") as string,
        compatibilityFlags: toml("compatibility_flags") as string[],
        durableObjects: Object.fromEntries(["SecretsObject", "BrokenObject", "BackgroundObject", "ImportingObject", "StartObject", "ThrowingObject"].map((c) => [c, { className: c, useSQLite: true }])),
        bindings: { VARS, PEM, CONFIG: ENV.config, PROMPTS: ENV.prompts, SCHEMA },
        outboundService: () => new Response("no network here", { status: 599 }),
      });
    } finally {
      if (outer === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = outer;
    }
  });

  afterAll(async () => {
    await deployed.dispose();
  });

  test("a secrets read that fails at the start is printed once, naming the binding", { timeout: 30_000 }, async () => {
    expect((await deployed.dispatchFetch("http://factory/SecretsObject")).status).toBe(500);
    await expect.poll(() => entriesOf("secrets").length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(entriesOf("secrets")).toEqual(["secrets: BindingError: binding BUILDER_APP_KEY: the Secrets Store could not be read"]);
    expect(printed).not.toContain(STORE_MARK);
    expect(printed).not.toContain(PEM.split("\n")[1]);
  });

  test("an object that cannot be built is printed once, naming the binding", { timeout: 30_000 }, async () => {
    expect((await deployed.dispatchFetch("http://factory/BrokenObject")).status).toBe(500);
    await expect.poll(() => entriesOf("object").length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(entriesOf("object")).toEqual(["object: BindingError: binding EXPORTS: missing"]);
  });

  test("the alarm's background work that rejects is printed once", { timeout: 30_000 }, async () => {
    expect(await (await deployed.dispatchFetch("http://factory/BackgroundObject")).text()).toBe("alarm run");
    await expect.poll(() => entriesOf("background").length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(entriesOf("background")).toEqual([`background: Error: ${BACKGROUND_MARK}`]);
    expect(count(printed, BACKGROUND_MARK)).toBe(1);
  });

  test("a start that fails is printed once", { timeout: 30_000 }, async () => {
    expect((await deployed.dispatchFetch("http://factory/StartObject")).status).toBe(500);
    await expect.poll(() => entriesOf("start").length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(entriesOf("start")).toHaveLength(1);
  });

  test("a command refused while an import runs is a 503 with the reason, and prints nothing", { timeout: 30_000 }, async () => {
    const before = entriesOf("background").length;
    const res = await deployed.dispatchFetch("http://factory/ImportingObject");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "an import is running: wait for it to end" });
    // The alarm's entry comes after any the halt would have printed, on the one stream.
    expect(await (await deployed.dispatchFetch("http://factory/BackgroundObject")).text()).toBe("alarm run");
    await expect.poll(() => entriesOf("background").length, { timeout: 10_000 }).toBe(before + 1);
    expect(entriesOf("POST /factory/halt")).toEqual([]);
  });

  test("the deployed Worker throws again an error from the object it does not know", { timeout: 30_000 }, async () => {
    expect(await (await deployed.dispatchFetch("http://factory/DeployedWorker")).text()).toBe(`threw: ${THROWN_MARK}`);
  });
});
