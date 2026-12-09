// A stand-in for Cloudflare Access: a key pair the tests generate, its public key as
// Access publishes it, and tokens signed as Access signs them (RS256).
import type { webcrypto } from "node:crypto";
import type { JsonWebKey } from "../auth.ts";
import type { OwnerAuth } from "../owner.ts";

export const ISSUER = "https://team.cloudflareaccess.com";
export const AUDIENCE = "aud-tag";
export const EMAIL = "owner@example.com";
export const NOW = 1_700_000_000_000;

type CryptoKey = webcrypto.CryptoKey;
const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;
const utf8 = new TextEncoder();

export const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const b64json = (v: unknown): string => b64url(utf8.encode(JSON.stringify(v)));

export async function keyPair(kid: string): Promise<{ privateKey: CryptoKey; jwk: JsonWebKey }> {
  const pair = (await crypto.subtle.generateKey(
    { ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"],
  )) as webcrypto.CryptoKeyPair;
  return { privateKey: pair.privateKey, jwk: { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid } as JsonWebKey };
}

// Claims Access would put in the owner's token, valid at NOW for ten minutes.
export const CLAIMS = { iss: ISSUER, aud: [AUDIENCE], email: EMAIL, exp: NOW / 1000 + 600, iat: NOW / 1000, nbf: NOW / 1000 - 1, sub: "u1" };

export async function sign(key: CryptoKey, header: object, claims: object): Promise<string> {
  const input = `${b64json(header)}.${b64json(claims)}`;
  return `${input}.${b64url(new Uint8Array(await crypto.subtle.sign(RS256, key, utf8.encode(input))))}`;
}

// The owner's command-line token. Not shaped like any real credential.
export const OWNER_TOKEN = "owner-test-token";

export async function ownerAuth(keys: () => Promise<JsonWebKey[]>): Promise<OwnerAuth> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(OWNER_TOKEN)));
  return {
    access: { issuer: ISSUER, audience: AUDIENCE, email: EMAIL, keys },
    token_hash: Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join(""),
  };
}
