// The deployed Workers in workerd, through miniflare, bound as wrangler.toml and
// wrangler.health.toml bind them: the real server/worker.ts and server/health-worker.ts,
// with fake values in the Secrets Store, a local R2 bucket, the health Worker's service
// binding to the factory, and GitHub's API faked outside workerd. Nothing here is a real key.
import { createHash, createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { signWebhook } from "./github/webhook.ts";
import healthWorker from "./health-worker.ts";
import { RECOVERY, pointOf } from "./recovery.ts";
import { parseToml, type Toml } from "./test/toml.ts";
import { ROOT, modules, stdio } from "./test/workerd.ts";

const FACTORY = parseToml(readFileSync(join(ROOT, "wrangler.toml"), "utf8"));
const HEALTH = parseToml(readFileSync(join(ROOT, "wrangler.health.toml"), "utf8"));
const CONFIG_TEXT = readFileSync(join(ROOT, "factory.deploy.json"), "utf8");
const CONFIG = JSON.parse(CONFIG_TEXT);
const OWNER_TOKEN = "fake-owner-token";
const WEBHOOK_SECRET = "fake-webhook-secret";
const rsa = () => generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const BUILDER = rsa();
const REVIEWER = rsa();
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const WORKER_SECRETS = {
  ACCESS_ISSUER: "https://fake-team.cloudflareaccess.com", ACCESS_AUD: "fake-aud", OWNER_EMAIL: "owner@example.com", OWNER_TOKEN_HASH: sha256(OWNER_TOKEN),
};

type Binding = { binding: string; store_id?: string; secret_name?: string; bucket_name?: string; service?: string };
const list = (t: Toml, key: string) => (t[key] ?? []) as Binding[];

// The calls GitHub's API was sent, and its answers: a token for any installation, no open issues.
const calls: { method: string; path: string; jwt: string | null }[] = [];
async function github(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const auth = req.headers.get("authorization") ?? "";
  calls.push({ method: req.method, path: url.pathname + url.search, jwt: url.pathname.endsWith("/access_tokens") ? auth.slice(7) : null });
  if (url.hostname !== "api.github.com") return new Response("not here", { status: 599 });
  if (req.method === "POST" && url.pathname.endsWith("/access_tokens")) {
    return Response.json({ token: "fake-installation-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
  }
  if (req.method === "GET" && url.pathname.endsWith("/issues")) return Response.json([]);
  return Response.json({ message: "Not Found" }, { status: 404 });
}

const common = (t: Toml) => ({
  modulesRoot: ROOT,
  compatibilityDate: t.compatibility_date as string,
  compatibilityFlags: t.compatibility_flags as string[],
  secretsStoreSecrets: Object.fromEntries(list(t, "secrets_store_secrets").map((s) => [s.binding, { store_id: s.store_id!, secret_name: s.secret_name! }])),
  outboundService: github,
});

// Both Workers as wrangler would deploy them, less any binding named in `drop`. `stderr` gets what workerd prints there.
// `entry`, a module's text, stands before the factory's own as its main, `entry.js`.
function start(tmp: string, drop: readonly string[] = [], stderr?: (text: string) => void, entry?: string): Miniflare {
  const keep = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([k]) => !drop.includes(k)));
  const outer = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    const durable = list(FACTORY, "durable_objects.bindings") as unknown as { name: string; class_name: string }[];
    return new Miniflare({
      ...(stderr !== undefined ? stdio(stderr) : {}),
      workers: [
        {
          name: FACTORY.name as string,
          modules: [
            ...(entry !== undefined ? [{ type: "ESModule" as const, path: join(ROOT, "entry.js"), contents: entry }] : []),
            ...modules(FACTORY.main as string),
          ],
          ...common(FACTORY),
          durableObjects: Object.fromEntries(durable.map((d) => [d.name, { className: d.class_name, useSQLite: true }])),
          r2Buckets: list(FACTORY, "r2_buckets").map((b) => b.binding).filter((b) => !drop.includes(b)),
          bindings: keep({ ...(FACTORY.vars as object), ...WORKER_SECRETS }),
        },
        {
          name: HEALTH.name as string,
          modules: modules(HEALTH.main as string),
          ...common(HEALTH),
          serviceBindings: Object.fromEntries(list(HEALTH, "services").map((s) => [s.binding, s.service!])),
          bindings: keep(HEALTH.vars as object),
        },
      ],
    });
  } finally {
    if (outer === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = outer;
  }
}

// The values in the Secrets Store, as each Worker's binding names them: the health Worker's key is the reviewer App's.
async function store(mf: Miniflare, values: Record<string, string>): Promise<void> {
  for (const [binding, value] of Object.entries(values)) await (await mf.getSecretsStoreSecretAPI(binding, FACTORY.name as string))().create(value);
  const reviewer = (await mf.getSecretsStoreSecretAPI("REVIEWER_APP_KEY", HEALTH.name as string))();
  if ((await reviewer.list()).length === 0) await reviewer.create(values.REVIEWER_APP_KEY!);
}

const tmp = mkdtempSync(join(tmpdir(), "deploy-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));

describe("deployed as wrangler.toml binds it", () => {
  let mf: Miniflare;
  beforeAll(async () => {
    mf = start(tmp);
    await store(mf, { BUILDER_APP_KEY: BUILDER.privateKey, REVIEWER_APP_KEY: REVIEWER.privateKey, WEBHOOK_SECRET });
  });
  afterAll(() => mf?.dispose());

  const send = (path: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) => mf.dispatchFetch(`http://factory${path}`, init);
  const hook = (event: string, body: object, signature?: string) => {
    const text = JSON.stringify(body);
    return send("/github/webhook", { method: "POST", body: text, headers: { "x-github-event": event, "x-hub-signature-256": signature ?? signWebhook(text, WEBHOOK_SECRET) } });
  };

  test("the status page", async () => {
    const res = await send("/");
    expect([res.status, res.headers.get("content-type")]).toEqual([200, "text/html; charset=utf-8"]);
    await res.text();
  });

  test("the owner's interface, on the config and prompts bundled as text", async () => {
    expect((await send("/factory")).status).toBe(401);
    const res = await send("/factory", { headers: { authorization: `Bearer ${OWNER_TOKEN}` } });
    expect(res.status).toBe(200);
    expect((await res.json() as { factory: { config_hash: string } }).factory.config_hash).toBe(sha256(CONFIG_TEXT));
  });

  test("the runner API", async () => {
    const credential = "fake-runner-credential";
    const add = await send("/runners", {
      method: "POST", body: JSON.stringify({ name: "mac-1", token_hash: sha256(credential) }),
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": "add-mac-1" },
    });
    expect(add.status).toBe(200);
    await add.text();
    const beat = (who: string) => send("/runner/heartbeat", { method: "POST", body: JSON.stringify({ job: 1, token: 1 }), headers: { authorization: `Bearer ${who}` } });
    expect((await beat("fake-stranger")).status).toBe(401);
    const res = await beat(credential);
    expect([res.status, await res.json()]).toEqual([200, { live: false }]);
  });

  test("an approval makes the alarm read main from GitHub, as the reviewer App signed with the stored key", async () => {
    const owner = async (method: string, path: string, body?: object) => {
      const res = await send(path, { method, headers: { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": `${method}-${path}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: (await res.json()) as any };
    };
    calls.length = 0;
    expect((await owner("POST", "/tickets", { title: "A fake ticket", body: "Nothing real." })).status).toBe(200);
    const { spec_hash } = (await owner("GET", "/tickets/1")).body.ticket;
    expect((await owner("POST", "/tickets/1/approve", { spec_hash })).status).toBe(200);
    const install = (FACTORY.vars as Record<string, string>).REVIEWER_INSTALLATION_ID;
    await expect.poll(() => calls.find((c) => c.path === `/app/installations/${install}/access_tokens`)).toBeDefined();
    const [h, p, s] = calls.find((c) => c.jwt !== null)!.jwt!.split(".");
    expect(JSON.parse(Buffer.from(p!, "base64url").toString()).iss).toBe((FACTORY.vars as Record<string, string>).REVIEWER_APP_ID);
    expect(createVerify("sha256").update(`${h}.${p}`).verify(createPublicKey(REVIEWER.publicKey), Buffer.from(s!, "base64url"))).toBe(true);
    await expect.poll(() => calls.some((c) => c.path.startsWith(`/repos/${CONFIG.repo.name}/`))).toBe(true);
  });

  test("the health Worker reads the factory through its service binding, as the reviewer App signed with the stored key", async () => {
    const health = (await mf.getWorker(HEALTH.name as string)) as unknown as { scheduled(o: { scheduledTime: Date; cron: string }): Promise<{ outcome: string }> };
    calls.length = 0;
    const r = await health.scheduled({ scheduledTime: new Date(), cron: (HEALTH.triggers as { crons: string[] }).crons[0]! });
    expect([r.outcome, calls.map((c) => c.method + " " + c.path)]).toEqual(["ok", expect.anything()]);
    const mint = calls.find((c) => c.jwt !== null)!;
    expect(mint.path).toBe(`/app/installations/${(HEALTH.vars as Record<string, string>).REVIEWER_INSTALLATION_ID}/access_tokens`);
    const [h, p, s] = mint.jwt!.split(".");
    expect(createVerify("sha256").update(`${h}.${p}`).verify(createPublicKey(REVIEWER.publicKey), Buffer.from(s!, "base64url"))).toBe(true);
    expect(calls.map((c) => c.method + " " + c.path.split("?")[0])).toContain(`GET /repos/${CONFIG.alerts.repo}/issues`);
  });

  test("the webhook: a signed delivery for the repository is taken, any other is not", async () => {
    const repository = { full_name: CONFIG.repo.name };
    const ok = await hook("push", { ref: "refs/heads/main", repository });
    expect([ok.status, await ok.json()]).toEqual([200, { ok: true, matched: 0 }]);
    const issues = await hook("issues", { action: "closed", repository: { full_name: CONFIG.alerts.repo } });
    expect(issues.status).toBe(200);
    await issues.text();
    for (const signature of [undefined, "", signWebhook("{}", WEBHOOK_SECRET), signWebhook(JSON.stringify({ repository }), "fake-other-secret")]) {
      const text = JSON.stringify({ repository });
      const res = await send("/github/webhook", { method: "POST", body: text, headers: { "x-github-event": "push", ...(signature === undefined ? {} : { "x-hub-signature-256": signature }) } });
      expect([res.status, await res.json()]).toEqual([401, { error: "invalid signature" }]);
    }
    const other = await hook("push", { ref: "refs/heads/main", repository: { full_name: "someone/else" } });
    expect(other.status).toBe(202);
    await other.text();
  });

  test("halted, the way back gives a point proven with the webhook secret", async () => {
    const owner = { authorization: `Bearer ${OWNER_TOKEN}` };
    const halt = await send("/factory/halt", { method: "POST", body: "{}", headers: { ...owner, "idempotency-key": "halt-for-a-point" } });
    expect(halt.status).toBe(200);
    await halt.text();
    const res = await send(RECOVERY, { headers: owner });
    const { halted, last_seq, point } = (await res.json()) as { halted: boolean; last_seq: number; point: { bookmark: string } };
    expect([res.status, halted]).toEqual([200, true]);
    expect(point).toEqual(pointOf(WEBHOOK_SECRET, last_seq, point.bookmark));
  });
});

describe("with no Access application yet (walkthrough 3.5 not done)", () => {
  let mf: Miniflare;
  beforeAll(async () => {
    mf = start(tmp, ["ACCESS_ISSUER", "ACCESS_AUD", "OWNER_EMAIL"]);
    await store(mf, { BUILDER_APP_KEY: BUILDER.privateKey, REVIEWER_APP_KEY: REVIEWER.privateKey, WEBHOOK_SECRET });
  });
  afterAll(() => mf?.dispose());
  const send = (path: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) => mf.dispatchFetch(`http://factory${path}`, init);

  test("the owner's token, the runner API and the webhook all work; an Access token is refused", async () => {
    const page = await send("/");
    expect(page.status).toBe(200);
    await page.text();
    const read = async (headers: Record<string, string>) => {
      const r = await send("/factory", { headers });
      await r.text();
      return r.status;
    };
    expect(await read({ authorization: `Bearer ${OWNER_TOKEN}` })).toBe(200);
    expect(await read({ "cf-access-jwt-assertion": "a.b.c" })).toBe(401);
    const lease = await send("/runner/heartbeat", { method: "POST", body: JSON.stringify({ job: 1, token: 1 }), headers: { authorization: "Bearer fake-stranger" } });
    expect(lease.status).toBe(401);
    await lease.text();
    const text = JSON.stringify({ ref: "refs/heads/main", repository: { full_name: CONFIG.repo.name } });
    const hook = await send("/github/webhook", { method: "POST", body: text, headers: { "x-github-event": "push", "x-hub-signature-256": signWebhook(text, WEBHOOK_SECRET) } });
    expect(hook.status).toBe(200);
    await hook.text();
  });

  test("a wrong owner token whose SHA-256 shares a prefix with the right one's is refused", async () => {
    const want = sha256(OWNER_TOKEN);
    let near = "";
    for (let i = 0; near === ""; i++) if (sha256(`fake-near-${i}`).slice(0, 4) === want.slice(0, 4)) near = `fake-near-${i}`;
    const r = await send("/factory", { headers: { authorization: `Bearer ${near}` } });
    await r.text();
    expect(r.status).toBe(401);
  });
});

// The first line of each entry server/log.ts printed, among workerd's own lines.
const entries = (text: string) => text.match(/^(?:[A-Z]+ \/\S*|worker|object|secrets|start|alarm|background|export): .*/gm) ?? [];

describe("refused at start, by name", () => {
  test("a binding wrangler.toml leaves out: every request is a 500 that names it, printed once", async () => {
    let stderr = "";
    const mf = start(tmp, ["EXPORTS"], (t) => void (stderr += t));
    try {
      const paths = ["/", "/factory", "/github/webhook"];
      for (const path of paths) {
        const res = await mf.dispatchFetch(`http://factory${path}`);
        expect([res.status, await res.json()]).toEqual([500, { error: "binding EXPORTS: missing" }]);
        expect([res.headers.get("cache-control"), res.headers.get("x-content-type-options")]).toEqual(["no-store", "nosniff"]);
      }
      await expect.poll(() => entries(stderr).length).toBeGreaterThanOrEqual(paths.length);
      expect(entries(stderr)).toEqual(paths.map(() => "worker: BindingError: binding EXPORTS: missing"));
    } finally {
      await mf.dispose();
    }
  });

  test("a stored App key that is not a key stops the object, naming the binding and not the value", async () => {
    // The platform may start the object again, for the alarm it set: each start prints its line once.
    const mark = "deploy-test: the object starts";
    const entry = `
import worker, { FactoryObject as Real } from "./server/worker.ts";
export class FactoryObject extends Real { constructor(ctx, env) { console.error(${JSON.stringify(mark)}); super(ctx, env); } }
export default worker;
`;
    let stderr = "";
    const mf = start(tmp, [], (t) => void (stderr += t), entry);
    try {
      await store(mf, { BUILDER_APP_KEY: "fake-not-a-key", REVIEWER_APP_KEY: REVIEWER.privateKey, WEBHOOK_SECRET });
      const res = await mf.dispatchFetch("http://factory/factory", { headers: { authorization: `Bearer ${OWNER_TOKEN}` } });
      const body = await res.text();
      expect([res.status, JSON.parse(body)]).toEqual([500, { error: "binding BUILDER_APP_KEY: the stored secret is not a PEM private key" }]);
      expect(body).not.toContain("fake-not-a-key");
      await expect.poll(() => entries(stderr).length).toBeGreaterThan(0);
    } finally {
      await mf.dispose();
    }
    const [before, ...starts] = stderr.split(mark).map(entries);
    expect(before).toEqual([]);
    expect(starts.length).toBeGreaterThan(0);
    expect(starts[0]).toHaveLength(1);
    // Only the last start may have printed nothing: the Worker may be gone before it failed.
    const printed = starts.length > 1 && starts.at(-1)!.length === 0 ? starts.slice(0, -1) : starts;
    expect(printed).toEqual(printed.map(() => ["secrets: BindingError: binding BUILDER_APP_KEY: the stored secret is not a PEM private key"]));
    expect(stderr).not.toContain("fake-not-a-key");
  });

  test("a secret read that fails once at start: the next request is answered", async () => {
    const entry = `
import worker, { FactoryObject as Real } from "./server/worker.ts";
let reads = 0;
const seen = new WeakMap();
const envOf = (env) => {
  let e = seen.get(env);
  if (e === undefined) seen.set(env, e = { ...env, WEBHOOK_SECRET: { get: () => reads++ === 0 ? Promise.reject(new Error("down")) : env.WEBHOOK_SECRET.get() } });
  return e;
};
export class FactoryObject extends Real { constructor(ctx, env) { super(ctx, envOf(env)); } }
export default { fetch: (req, env) => worker.fetch(req, envOf(env)) };
`;
    const outer = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    let mf: Miniflare;
    try {
      const durable = list(FACTORY, "durable_objects.bindings") as unknown as { name: string; class_name: string }[];
      mf = new Miniflare({
        name: FACTORY.name as string,
        modules: [{ type: "ESModule", path: join(ROOT, "entry.js"), contents: entry }, ...modules(FACTORY.main as string)],
        ...common(FACTORY),
        durableObjects: Object.fromEntries(durable.map((d) => [d.name, { className: d.class_name, useSQLite: true }])),
        r2Buckets: list(FACTORY, "r2_buckets").map((b) => b.binding),
        bindings: { ...(FACTORY.vars as object), ...WORKER_SECRETS },
      });
    } finally {
      if (outer === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = outer;
    }
    try {
      for (const [binding, value] of Object.entries({ BUILDER_APP_KEY: BUILDER.privateKey, REVIEWER_APP_KEY: REVIEWER.privateKey, WEBHOOK_SECRET })) {
        await (await mf.getSecretsStoreSecretAPI(binding))().create(value);
      }
      const get = () => mf.dispatchFetch("http://factory/factory", { headers: { authorization: `Bearer ${OWNER_TOKEN}` } });
      const first = await get();
      expect([first.status, await first.json()]).toEqual([500, { error: "binding WEBHOOK_SECRET: the Secrets Store could not be read" }]);
      const second = await get();
      await second.text();
      expect(second.status).toBe(200);
    } finally {
      await mf.dispose();
    }
  });

  test("the health Worker refuses a key bound as a plain string, and each missing binding, by name", async () => {
    const env = {
      FACTORY: { fetch: () => Promise.reject(new Error("not reached")) }, ...(HEALTH.vars as object),
      REVIEWER_APP_KEY: { get: () => Promise.resolve(REVIEWER.privateKey) },
    } as Record<string, unknown>;
    const run = (e: Record<string, unknown>) => healthWorker.scheduled({ scheduledTime: 0 }, e as never);
    await expect(run({ ...env, REVIEWER_APP_KEY: REVIEWER.privateKey })).rejects.toThrow(
      /^binding REVIEWER_APP_KEY: is a plain string, not a Secrets Store binding \(\[\[secrets_store_secrets\]\]\)$/,
    );
    for (const name of Object.keys(env)) {
      const { [name]: _, ...rest } = env;
      await expect(run(rest)).rejects.toThrow(name === "REVIEWER_BOT_LOGIN" ? "HealthCheckConfig.botLogin must be non-empty" : `binding ${name}: missing`);
    }
  });

  test("the health Worker refuses a blank variable, a FACTORY that is not a service binding, and a Secrets Store that gives no key, by name", async () => {
    const env = {
      FACTORY: { fetch: () => Promise.reject(new Error("not reached")) }, ...(HEALTH.vars as object),
      REVIEWER_APP_KEY: { get: () => Promise.resolve(REVIEWER.privateKey) },
    } as Record<string, unknown>;
    const run = (e: Record<string, unknown>) => healthWorker.scheduled({ scheduledTime: 0 }, e as never);
    for (const name of ["ALERTS_REPO", "ALERTS_MENTION", "REVIEWER_APP_ID", "REVIEWER_INSTALLATION_ID"]) {
      await expect(run({ ...env, [name]: "  " })).rejects.toThrow(`binding ${name}: must be a non-empty string`);
    }
    await expect(run({ ...env, FACTORY: {} })).rejects.toThrow("binding FACTORY: is not a service binding ([[services]])");
    for (const get of [() => Promise.resolve("  "), () => Promise.reject(new Error("no such secret"))]) {
      await expect(run({ ...env, REVIEWER_APP_KEY: { get } })).rejects.toThrow("binding REVIEWER_APP_KEY: the Secrets Store gave no key");
    }
  });
});

test("scripts/deploy/key-check.ts in workerd verifies PKCS#1/CRLF keys and rejects quoted/truncated keys by name without printing them (#188)", async () => {
  const pkcs8 = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
  const cases: readonly [string, string, string, boolean, boolean][] = [
    ["PKCS#1 + CRLF", BUILDER.privateKey, pkcs8.replace(/\n/g, "\r\n"), true, true],
    ["quoted paste", `"${pkcs8}"`, pkcs8, false, true],
    ["truncated value", pkcs8, pkcs8.slice(0, 200), true, false],
  ];
  const tmp = mkdtempSync(join(tmpdir(), "deploy-key-check-"));
  try {
    for (const [label, bPem, rPem, bOk, rOk] of cases) {
      const outer = process.env.TMPDIR;
      process.env.TMPDIR = tmp;
      let mf: Miniflare;
      try {
        mf = new Miniflare({
          modulesRoot: ROOT,
          compatibilityDate: FACTORY.compatibility_date as string,
          compatibilityFlags: FACTORY.compatibility_flags as string[],
          modules: modules("scripts/deploy/key-check.ts"),
          secretsStoreSecrets: {
            BUILDER_APP_KEY: { store_id: "test-store", secret_name: "builder-app-key" },
            REVIEWER_APP_KEY: { store_id: "test-store", secret_name: "reviewer-app-key" },
          },
        });
      } finally {
        if (outer === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = outer;
      }
      try {
        await (await mf.getSecretsStoreSecretAPI("BUILDER_APP_KEY"))().create(bPem);
        await (await mf.getSecretsStoreSecretAPI("REVIEWER_APP_KEY"))().create(rPem);
        const res = await mf.dispatchFetch("http://key-check/");
        const text = await res.text();
        expect(res.status, label).toBe(200);
        expect(text, label).not.toContain("PRIVATE KEY");
        const json = JSON.parse(text) as Record<string, { ok: boolean; problem: string | null }>;
        expect(json["builder-app-key"]?.ok, label).toBe(bOk);
        expect(json["reviewer-app-key"]?.ok, label).toBe(rOk);
      } finally {
        await mf.dispose();
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("both Workers store only what they print, and neither declares a route or a workers.dev address", () => {
  for (const t of [FACTORY, HEALTH]) {
    expect(t["observability.logs"]).toEqual({ enabled: true, head_sampling_rate: 1, invocation_logs: false });
    for (const key of ["routes", "route", "workers_dev"]) expect(t).not.toHaveProperty(key);
  }
});

test("every Secrets Store name is one the store accepts (wrangler 4.116.0: letters, digits, - and _)", () => {
  for (const t of [FACTORY, HEALTH]) {
    for (const s of list(t, "secrets_store_secrets")) expect(s.secret_name).toMatch(/^[A-Za-z0-9_-]+$/);
  }
});

test("factory.deploy.json is factory.config.json with the placeholders filled in, and the health Worker alerts where it does", () => {
  const template = JSON.parse(readFileSync(join(ROOT, "factory.config.json"), "utf8"));
  const fill = {
    ...template,
    repo: { ...template.repo, name: CONFIG.repo.name, required_checks: CONFIG.repo.required_checks },
    alerts: { ...template.alerts, repo: CONFIG.alerts.repo, mention: CONFIG.alerts.mention },
  };
  expect(CONFIG).toEqual(fill);
  expect([template.repo.name, template.alerts.repo]).toEqual(["owner/name", "owner/name"]);
  for (const v of [CONFIG.repo.name, CONFIG.alerts.repo]) expect(v).not.toBe("owner/name");
  expect(CONFIG.repo.name).toBe("YangLeoZhao/agent-board-2");
  expect(CONFIG.repo.required_checks).toEqual(["model-check", "conformance", "test"]);
  expect(CONFIG.alerts.repo).toBe("YangLeoZhao/factory-sandbox");
  expect(CONFIG.alerts.mention).toMatch(/^[A-Za-z0-9-]+$/);
  const vars = HEALTH.vars as Record<string, string>;
  expect([vars.ALERTS_REPO, vars.ALERTS_MENTION]).toEqual([CONFIG.alerts.repo, CONFIG.alerts.mention]);
  for (const k of ["REVIEWER_APP_ID", "REVIEWER_INSTALLATION_ID", "REVIEWER_BOT_LOGIN"]) expect(vars[k]).toBe((FACTORY.vars as Record<string, string>)[k]);
});
