// The deployed factory Worker's bindings (wrangler.toml), checked on every request
// (`bindings`) and when the object starts (`readSecrets`). A binding that is missing or malformed throws a
// BindingError that names it, and never quotes its value. A Secrets Store binding is an
// object whose `get()` resolves to the secret: reading it as a string is an error here.
import { createPrivateKey, sign } from "node:crypto";
import { accessKeys, keptKeys } from "../auth.ts";
import type { R2Like } from "../export.ts";
import type { OwnerAuth } from "../owner.ts";
import { wallClock } from "./clock.ts";

export interface StoreSecret {
  get(): Promise<string>;
}

export class BindingError extends Error {
  readonly binding: string;
  constructor(binding: string, problem: string) {
    super(`binding ${binding}: ${problem}`);
    this.name = "BindingError";
    this.binding = binding;
  }
}

type Env = Readonly<Record<string, unknown>>;

export function text(env: Env, name: string, shape: RegExp = /\S/, wanted = "a non-empty string"): string {
  const v = env[name];
  if (v === undefined) throw new BindingError(name, "missing");
  if (typeof v !== "string" || !shape.test(v)) throw new BindingError(name, `must be ${wanted}`);
  return v;
}

export const digits = (env: Env, name: string): string => text(env, name, /^[0-9]+$/, "a number");

export function storeSecret(env: Env, name: string): StoreSecret {
  const v = env[name];
  if (v === undefined) throw new BindingError(name, "missing");
  if (typeof v === "string") throw new BindingError(name, "is a plain string, not a Secrets Store binding ([[secrets_store_secrets]])");
  if (typeof v !== "object" || v === null || typeof (v as StoreSecret).get !== "function") {
    throw new BindingError(name, "is not a Secrets Store binding ([[secrets_store_secrets]])");
  }
  return v as StoreSecret;
}

export function bucket(env: Env, name: string): R2Like {
  const v = env[name] as Partial<R2Like> | undefined;
  if (v === undefined) throw new BindingError(name, "missing");
  if (typeof v !== "object" || v === null || typeof v.get !== "function" || typeof v.put !== "function" || typeof v.list !== "function") {
    throw new BindingError(name, "is not an R2 bucket binding ([[r2_buckets]])");
  }
  return v as R2Like;
}

export function service(env: Env, name: string): { fetch: typeof fetch } {
  const v = env[name] as { fetch?: unknown } | undefined;
  if (v === undefined) throw new BindingError(name, "missing");
  if (typeof v !== "object" || v === null || typeof v.fetch !== "function") throw new BindingError(name, "is not a service binding ([[services]])");
  return v as { fetch: typeof fetch };
}

// The secret's value, read once and kept. A failed or empty read throws, naming the binding;
// the store's own error is not passed on, in case it quotes anything.
export function cached(secret: StoreSecret, name: string, check: (value: string) => boolean = () => true, wanted = "a value"): () => Promise<string> {
  let value: Promise<string> | null = null;
  return () => {
    value ??= secret.get().then(
      (v) => {
        if (typeof v !== "string" || v.trim() === "" || !check(v)) throw new BindingError(name, `the stored secret is not ${wanted}`);
        return v;
      },
      () => {
        throw new BindingError(name, "the Secrets Store could not be read");
      },
    );
    value.catch(() => (value = null)); // a failed read is tried again on the next call
    return value;
  };
}

export function isPrivateKey(pem: string): boolean {
  try {
    const key = createPrivateKey(pem);
    return key.type === "private" && key.asymmetricKeyType === "rsa" && sign("sha256", Buffer.from("check"), key).length > 0;
  } catch {
    return false;
  }
}

export const appKey = (env: Env, name: string): (() => Promise<string>) => cached(storeSecret(env, name), name, isPrivateKey, "a PEM private key");

export interface App {
  readonly appId: string;
  readonly installationId: string;
  readonly key: () => Promise<string>;
}

export interface Bindings {
  readonly builder: App;
  readonly reviewer: App;
  readonly botLogin: string;
  readonly webhookSecret: () => Promise<string>;
  readonly exports: R2Like;
  readonly owner: OwnerAuth;
  readonly commit: string | null;
}

const app = (env: Readonly<Record<string, unknown>>, who: "BUILDER" | "REVIEWER"): App => ({
  appId: digits(env, `${who}_APP_ID`),
  installationId: digits(env, `${who}_INSTALLATION_ID`),
  key: appKey(env, `${who}_APP_KEY`),
});

// Cloudflare Access for the owner's browser is optional (walkthrough 3.5): with none of its three
// settings, an Access token is refused and the owner's bearer token still works; with one or two
// of them, the missing ones are refused by name.
const ACCESS = ["ACCESS_ISSUER", "ACCESS_AUD", "OWNER_EMAIL"] as const;

export function access(env: Readonly<Record<string, unknown>>): OwnerAuth["access"] {
  if (ACCESS.every((k) => env[k] === undefined)) return null;
  const issuer = text(env, "ACCESS_ISSUER", /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/, "https://<team>.cloudflareaccess.com");
  return {
    issuer,
    audience: text(env, "ACCESS_AUD", /^\S+$/, "the Access application's AUD tag"),
    email: text(env, "OWNER_EMAIL", /^[^@\s]+@[^@\s]+$/, "an email address"),
    keys: keptKeys(() => accessKeys(issuer, fetch), wallClock.now),
  };
}

// One Bindings per env object, so its secrets are read once. Only a built one is kept: a missing
// or malformed binding throws on every call. When the object's start fails, workerd builds a new
// object with the same env, and the reads the old one began may never settle: each new object
// calls `forget` first, so it reads its secrets anew and never waits for an earlier object's read.
const built = new WeakMap<object, Bindings>();

export function forget(env: object): void {
  built.delete(env);
}

export function bindings(env: Readonly<Record<string, unknown>>): Bindings {
  let b = built.get(env);
  if (b === undefined) built.set(env, (b = build(env)));
  return b;
}

function build(env: Readonly<Record<string, unknown>>): Bindings {
  return {
    builder: app(env, "BUILDER"),
    reviewer: app(env, "REVIEWER"),
    botLogin: text(env, "REVIEWER_BOT_LOGIN", /^[A-Za-z0-9-]+\[bot\]$/, "the reviewer App's bot login, <slug>[bot]"),
    webhookSecret: cached(storeSecret(env, "WEBHOOK_SECRET"), "WEBHOOK_SECRET"),
    exports: bucket(env, "EXPORTS"),
    owner: {
      access: access(env),
      token_hash: text(env, "OWNER_TOKEN_HASH", /^[0-9a-f]{64}$/, "the SHA-256 of the owner's token, 64 hex digits"),
    },
    commit: (() => {
      const c = text(env, "BUILD_COMMIT", /^([0-9a-f]{40}|dev)$/, "a 40-character git commit SHA or 'dev'");
      return c === "dev" ? null : c;
    })(),
  };
}

// Every Secrets Store secret, read once: a missing or malformed one stops the object at start.
export async function readSecrets(b: Bindings): Promise<void> {
  await Promise.all([b.builder.key(), b.reviewer.key(), b.webhookSecret()]);
}
