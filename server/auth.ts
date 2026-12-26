// Who is asking: the owner's browser, by the token Cloudflare Access signs; the
// owner's command line, by a bearer token; a runner, by its credential. A secret
// is kept only as its SHA-256, and is read only from a header, never a URL. Web
// Crypto only: no library.
import type { webcrypto } from "node:crypto"; // the type only: the Worker's own Web Crypto runs
import type { Ts } from "../core/types.ts";

export type JsonWebKey = webcrypto.JsonWebKey;

const utf8 = new TextEncoder();

export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Equal strings, in a time that depends on their lengths only: every character is read.
export function sameText(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) | 0) ^ (b.charCodeAt(i) | 0);
  return diff === 0;
}

// The token of an `Authorization: Bearer <token>` header: printable ASCII, no spaces.
export function bearer(req: Request): string | null {
  const m = /^Bearer ([\x21-\x7e]+)$/.exec(req.headers.get("authorization") ?? "");
  return m === null ? null : m[1]!;
}

// The Access application the owner signs in through (walkthrough step 3.5), and its signing keys.
export interface AccessConfig {
  readonly issuer: string; // https://<team>.cloudflareaccess.com
  readonly audience: string; // the application's AUD tag
  readonly email: string; // the owner's
  keys(kid: string): Promise<JsonWebKey[]>; // <issuer>/cdn-cgi/access/certs, for a token naming `kid`. A failure to read them throws
}

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

function base64url(part: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) return null;
  try {
    return Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function claims(part: string): Record<string, unknown> | null {
  const bytes = base64url(part);
  if (bytes === null) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown> | null; // JSON null is no claims
  } catch {
    return null;
  }
}

// True if `jwt` is an Access token for this application, for the owner, valid at `now`
// and signed with RS256 by one of Access's keys. Any other algorithm is refused, `none`
// and HS256 among them, so a public key can never be used as a shared secret.
export async function accessOwner(jwt: string, cfg: AccessConfig, now: Ts): Promise<boolean> {
  const parts = jwt.split(".");
  if (parts.length !== 3) return false;
  const [h, p, s] = parts as [string, string, string];
  const header = claims(h);
  const c = claims(p);
  const signature = base64url(s);
  if (header === null || c === null || signature === null) return false;
  if (header.alg !== "RS256" || typeof header.kid !== "string") return false;
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  const sec = now / 1000;
  if (c.iss !== cfg.issuer || !aud.includes(cfg.audience)) return false;
  if (typeof c.exp !== "number" || c.exp <= sec || (c.nbf !== undefined && !(typeof c.nbf === "number" && c.nbf <= sec))) return false;
  if (typeof c.email !== "string" || c.email.toLowerCase() !== cfg.email.toLowerCase()) return false;
  const jwk = (await cfg.keys(header.kid)).find((k) => (k as { kid?: unknown }).kid === header.kid && k.kty === "RSA");
  if (jwk === undefined) return false;
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, RS256, false, ["verify"]);
    return await crypto.subtle.verify(RS256, key, signature, utf8.encode(`${h}.${p}`));
  } catch {
    return false; // a key Web Crypto will not take as an RS256 verifying key
  }
}

// Access's signing keys, read from the team's certificate endpoint. It rotates them rarely,
// so `keptKeys` keeps one read for the sign-in checks.
export async function accessKeys(issuer: string, get: typeof fetch): Promise<JsonWebKey[]> {
  const res = await get(`${issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Access keys: ${res.status}`);
  const body = (await res.json()) as { keys?: unknown };
  if (!Array.isArray(body.keys)) throw new Error("Access keys: no keys");
  return body.keys as JsonWebKey[];
}

export const KEYS_KEPT_MS = 5 * 60_000;
export const KEYS_AGAIN_MS = 30_000; // a key the kept read lacks is looked for at most this often

// Whether every entry is an object, and every RSA key has the text of its numbers: what a check reads.
const wellFormed = (keys: readonly unknown[]): boolean => keys.every((k) =>
  typeof k === "object" && k !== null && ((k as JsonWebKey).kty !== "RSA" || (typeof (k as JsonWebKey).n === "string" && typeof (k as JsonWebKey).e === "string")));

// One good read of the keys, kept for KEYS_KEPT_MS and shared by the checks made meanwhile. A
// token naming a key the kept read lacks reads again, but at most once in KEYS_AGAIN_MS.
// A failed read, or a list with a malformed entry, is not kept: the next check reads again.
export function keptKeys(read: () => Promise<JsonWebKey[]>, now: () => Ts): AccessConfig["keys"] {
  let kept: { readonly at: Ts; readonly keys: Promise<JsonWebKey[]> } | null = null;
  const fresh = () => {
    const mine = { at: now(), keys: read() };
    kept = mine;
    const drop = () => {
      if (kept === mine) kept = null;
    };
    mine.keys.then((keys) => wellFormed(keys) || drop(), drop);
    return mine.keys;
  };
  return async (kid) => {
    if (kept === null || now() - kept.at >= KEYS_KEPT_MS) return fresh();
    const keys = await kept.keys;
    if (keys.some((k) => (k as { kid?: unknown }).kid === kid) || kept === null || now() - kept.at < KEYS_AGAIN_MS) return keys;
    return fresh();
  };
}
