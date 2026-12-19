// The factory Worker's bindings against wrangler.toml: each one the code reads is declared
// there (or is one of its listed Worker secrets), each missing or malformed one is refused
// by name, and no error quotes a value.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parseToml } from "../test/toml.ts";
import { BindingError, bindings, boundOnce, readSecrets, type StoreSecret } from "./bindings.ts";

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

test("one Bindings per env: the start's read of the secrets is the read its getters keep (#217)", async () => {
  const reads: string[] = [];
  const counted = (name: string, v: string): StoreSecret => ({ get: () => (reads.push(name), Promise.resolve(v)) });
  const env = { ...declared(), BUILDER_APP_KEY: counted("builder", PEM), REVIEWER_APP_KEY: counted("reviewer", PEM), WEBHOOK_SECRET: counted("webhook", "fake-webhook-secret") };
  expect(boundOnce(env)).toBe(boundOnce(env));
  await readSecrets(boundOnce(env));
  await Promise.all([boundOnce(env).builder.key(), boundOnce(env).reviewer.key(), boundOnce(env).webhookSecret()]);
  expect(reads.sort()).toEqual(["builder", "reviewer", "webhook"]);
  const missing = { ...declared() };
  delete missing.OWNER_TOKEN_HASH;
  expect(refusal(() => boundOnce(missing)).binding).toBe("OWNER_TOKEN_HASH");
  expect(refusal(() => boundOnce(missing)).binding).toBe("OWNER_TOKEN_HASH");
});
