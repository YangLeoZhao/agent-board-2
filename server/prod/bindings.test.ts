// The factory Worker's bindings against wrangler.toml: each one the code reads is declared
// there (or is one of its listed Worker secrets), each missing or malformed one is refused
// by name, and no error quotes a value.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, onTestFinished, test, vi } from "vitest";
import { parseToml } from "../test/toml.ts";
import { BindingError, bindings, forget, readSecrets, type StoreSecret } from "./bindings.ts";

const ROOT = new URL("../../", import.meta.url);
const toml = parseToml(readFileSync(new URL("wrangler.toml", ROOT), "utf8"));
// The Worker secrets of wrangler.toml's header, set with `wrangler secret put`.
const WORKER_SECRETS = ["ACCESS_ISSUER", "ACCESS_AUD", "OWNER_EMAIL", "OWNER_TOKEN_HASH"];

const { privateKey: PEM } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const stored = (v: string): StoreSecret => ({ get: () => Promise.resolve(v) });
const FAKE: Record<string, unknown> = {
  ACCESS_ISSUER: "https://fake-team.cloudflareaccess.com", ACCESS_AUD: "fake-aud", OWNER_EMAIL: "owner@example.com", OWNER_TOKEN_HASH: "0".repeat(64),
  BUILDER_APP_KEY: stored(PEM), REVIEWER_APP_KEY: stored(PEM), WEBHOOK_SECRET: stored("fake-webhook-secret"),
  EXPORTS: { get: async () => null, put: async () => undefined, list: async () => ({ objects: [] }) },
};
const declared = (): Record<string, unknown> => ({
  ...(toml.vars as Record<string, unknown>),
  ...Object.fromEntries(WORKER_SECRETS.map((k) => [k, FAKE[k]])),
  ...Object.fromEntries((toml.secrets_store_secrets as { binding: string }[]).map((s) => [s.binding, FAKE[s.binding]])),
  ...Object.fromEntries((toml.r2_buckets as { binding: string }[]).map((b) => [b.binding, FAKE[b.binding]])),
});

const refusal = (f: () => unknown): BindingError => {
  try {
    f();
  } catch (e) {
    if (e instanceof BindingError) return e;
    throw e;
  }
  throw new Error("not refused");
};

test("every binding the code reads is declared in wrangler.toml, and every one declared is read", () => {
  const read = new Set<string>();
  const env = new Proxy(declared(), { get: (t, k: string) => (read.add(k), t[k]) });
  bindings(env);
  expect([...read].sort()).toEqual(Object.keys(declared()).sort());
});

test.each(Object.keys(declared()))("a missing %s is refused by name", (name) => {
  const env = declared();
  delete env[name];
  const e = refusal(() => bindings(env));
  expect([e.binding, e.message]).toEqual([name, `binding ${name}: missing`]);
});

test("a Secrets Store secret bound as a plain string is refused, without its value", () => {
  for (const name of ["BUILDER_APP_KEY", "REVIEWER_APP_KEY", "WEBHOOK_SECRET"]) {
    const e = refusal(() => bindings({ ...declared(), [name]: PEM }));
    expect(e.message).toBe(`binding ${name}: is a plain string, not a Secrets Store binding ([[secrets_store_secrets]])`);
  }
});

test("malformed values are refused by name, and the message quotes none of them", () => {
  const cases: [string, unknown][] = [
    ["BUILDER_APP_ID", "app-6086318"], ["REVIEWER_INSTALLATION_ID", ""], ["REVIEWER_BOT_LOGIN", "factory-reviewer-ylz"],
    ["ACCESS_ISSUER", "http://fake-team.cloudflareaccess.com"], ["OWNER_TOKEN_HASH", "fake-owner-token"], ["OWNER_EMAIL", "owner"],
    ["EXPORTS", "agent-board-2-exports"], ["WEBHOOK_SECRET", { value: "fake-webhook-secret" }],
  ];
  for (const [name, value] of cases) {
    const e = refusal(() => bindings({ ...declared(), [name]: value }));
    expect(e.binding).toBe(name);
    if (typeof value === "string" && value !== "") expect(e.message).not.toContain(value);
  }
});

test("the secrets are read at start: a key that is not a private key, or a store that fails, is refused by name", async () => {
  await expect(readSecrets(bindings(declared()))).resolves.toBeUndefined();
  const bad = async (name: string, secret: StoreSecret) => {
    const err = await readSecrets(bindings({ ...declared(), [name]: secret })).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(BindingError);
    return (err as BindingError).message;
  };
  expect(await bad("BUILDER_APP_KEY", stored("-----BEGIN RSA PRIVATE KEY-----\\nfake\\n-----END RSA PRIVATE KEY-----"))).toBe(
    "binding BUILDER_APP_KEY: the stored secret is not a PEM private key",
  );
  expect(await bad("REVIEWER_APP_KEY", { get: () => Promise.reject(new Error(`store said ${PEM}`)) })).toBe(
    "binding REVIEWER_APP_KEY: the Secrets Store could not be read",
  );
  expect(await bad("WEBHOOK_SECRET", stored("  "))).toBe("binding WEBHOOK_SECRET: the stored secret is not a value");
});

test("a secret is read once, and a failed read is tried again", async () => {
  let reads = 0;
  let fail = true;
  const b = bindings({ ...declared(), WEBHOOK_SECRET: { get: async () => (reads++, fail ? Promise.reject(new Error("down")) : "fake-webhook-secret") } });
  await expect(b.webhookSecret()).rejects.toThrow("binding WEBHOOK_SECRET");
  fail = false;
  expect([await b.webhookSecret(), await b.webhookSecret(), reads]).toEqual(["fake-webhook-secret", "fake-webhook-secret", 2]);
});

test("Access is optional: with none of its three settings it is off; with some, the missing ones are refused by name", () => {
  const env = declared();
  for (const k of ["ACCESS_ISSUER", "ACCESS_AUD", "OWNER_EMAIL"]) delete env[k];
  expect(bindings(env).owner.access).toBe(null);
  expect(refusal(() => bindings({ ...env, ACCESS_ISSUER: "https://fake-team.cloudflareaccess.com" })).message).toBe("binding ACCESS_AUD: missing");
  expect(refusal(() => bindings({ ...env, OWNER_EMAIL: "owner@example.com" })).message).toBe("binding ACCESS_ISSUER: missing");
});

test("one env gets one Bindings, so each secret is read once; another env gets its own", async () => {
  const reads: Record<string, number> = {};
  const counted = (name: string, v: string): StoreSecret => ({ get: async () => ((reads[name] = (reads[name] ?? 0) + 1), v) });
  const fresh = () => ({ ...declared(), BUILDER_APP_KEY: counted("BUILDER_APP_KEY", PEM), REVIEWER_APP_KEY: counted("REVIEWER_APP_KEY", PEM), WEBHOOK_SECRET: counted("WEBHOOK_SECRET", "fake-webhook-secret") });
  const env = fresh();
  const b = bindings(env);
  expect(bindings(env)).toBe(b);
  await readSecrets(bindings(env));
  await bindings(env).webhookSecret();
  expect(reads).toEqual({ BUILDER_APP_KEY: 1, REVIEWER_APP_KEY: 1, WEBHOOK_SECRET: 1 });
  expect(bindings(fresh())).not.toBe(b);
});

test("after forget, an env gets a new Bindings, which does not wait for a read the old one began", async () => {
  let reads = 0;
  const env = { ...declared(), WEBHOOK_SECRET: { get: () => (reads++ === 0 ? new Promise<string>(() => {}) : Promise.resolve("fake-webhook-secret")) } };
  const old = bindings(env);
  void readSecrets(old);
  forget(env);
  const b = bindings(env);
  expect(b).not.toBe(old);
  await expect(readSecrets(b)).resolves.toBeUndefined();
  expect(reads).toBe(2);
});

test("a missing binding is refused on every call, not only the first", () => {
  const env = declared();
  delete env.EXPORTS;
  expect(refusal(() => bindings(env)).binding).toBe("EXPORTS");
  expect(refusal(() => bindings(env)).binding).toBe("EXPORTS");
});

test("Access's keys are kept by the Bindings: two checks ask the endpoint once", async () => {
  onTestFinished(() => void vi.unstubAllGlobals());
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => (asked.push(url), Response.json({ keys: [{ kty: "RSA", kid: "k1", n: "n", e: "AQAB" }] })));
  const b = bindings(declared());
  await b.owner.access!.keys("k1");
  await b.owner.access!.keys("k1");
  expect(asked).toEqual(["https://fake-team.cloudflareaccess.com/cdn-cgi/access/certs"]);
});
