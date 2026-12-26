// The sign-in checks, tried as an attacker would: every way a token can be wrong.
import { createHash, createHmac, type webcrypto } from "node:crypto";
import { beforeAll, describe, expect, test } from "vitest";
import { KEYS_AGAIN_MS, KEYS_KEPT_MS, accessKeys, accessOwner, bearer, keptKeys, sameText, sha256Hex, type AccessConfig, type JsonWebKey } from "./auth.ts";
import { AUDIENCE, CLAIMS, EMAIL, ISSUER, NOW, b64json, b64url, keyPair, sign } from "./test/access.ts";

type CryptoKey = webcrypto.CryptoKey;
let key: CryptoKey;
let jwk: JsonWebKey;
let otherKey: CryptoKey;
let cfg: AccessConfig;

beforeAll(async () => {
  ({ privateKey: key, jwk } = await keyPair("k1"));
  ({ privateKey: otherKey } = await keyPair("k1")); // same kid, another key: a forger's
  cfg = { issuer: ISSUER, audience: AUDIENCE, email: EMAIL, keys: async () => [jwk] };
});

const HEADER = { alg: "RS256", kid: "k1", typ: "JWT" };
const ok = (jwt: string, now = NOW, c: AccessConfig = cfg) => accessOwner(jwt, c, now);

describe("an Access token", () => {
  test("signed by Access for this application and the owner is taken", async () => {
    expect(await ok(await sign(key, HEADER, CLAIMS))).toBe(true);
    expect(await ok(await sign(key, HEADER, { ...CLAIMS, aud: AUDIENCE }))).toBe(true); // aud as one string
    expect(await ok(await sign(key, HEADER, { ...CLAIMS, email: EMAIL.toUpperCase() }))).toBe(true);
    const { nbf: _, ...noNbf } = CLAIMS;
    expect(await ok(await sign(key, HEADER, noNbf))).toBe(true);
  });

  test.each([
    ["expired", { exp: NOW / 1000 }],
    ["with no expiry", { exp: undefined }],
    ["with a text expiry", { exp: String(NOW / 1000 + 600) }],
    ["not yet valid", { nbf: NOW / 1000 + 1 }],
    ["with a text nbf", { nbf: "0" }],
    ["for another audience", { aud: ["other"] }],
    ["for an audience that only contains this one", { aud: `x${AUDIENCE}x` }],
    ["for no audience", { aud: undefined }],
    ["from another issuer", { iss: "https://evil.cloudflareaccess.com" }],
    ["for someone else", { email: "intruder@example.com" }],
    ["with no email (a service token)", { email: undefined }],
  ])("%s is refused", async (_, change) => {
    expect(await ok(await sign(key, HEADER, { ...CLAIMS, ...change }))).toBe(false);
  });

  test("at the second it expires is refused, and the millisecond before is taken", async () => {
    const jwt = await sign(key, HEADER, CLAIMS);
    expect(await ok(jwt, CLAIMS.exp * 1000)).toBe(false);
    expect(await ok(jwt, CLAIMS.exp * 1000 - 1)).toBe(true);
  });

  test("signed by another key under the same kid is refused", async () => {
    expect(await ok(await sign(otherKey, HEADER, CLAIMS))).toBe(false);
  });

  test("whose claims were changed after signing is refused", async () => {
    const [h, , s] = (await sign(key, HEADER, CLAIMS)).split(".");
    expect(await ok(`${h}.${b64json({ ...CLAIMS, email: "intruder@example.com" })}.${s}`)).toBe(false);
  });

  test("naming a key Access does not publish, or no key, is refused", async () => {
    expect(await ok(await sign(key, { ...HEADER, kid: "k2" }, CLAIMS))).toBe(false);
    const { kid: _, ...unnamed } = jwk as JsonWebKey & { kid: string };
    expect(await ok(await sign(key, { alg: "RS256" }, CLAIMS), NOW, { ...cfg, keys: async () => [unnamed] })).toBe(false);
  });

  test("whose header names another algorithm is refused, even over a good RS256 signature", async () => {
    expect(await ok(await sign(key, { ...HEADER, alg: "RS512" }, CLAIMS))).toBe(false);
    expect(await ok(await sign(key, { ...HEADER, alg: "PS256" }, CLAIMS))).toBe(false);
  });

  test("valid from this very second is taken", async () => {
    expect(await ok(await sign(key, HEADER, { ...CLAIMS, nbf: NOW / 1000 }))).toBe(true);
  });

  test("is checked against the RSA key of its kid, past a symmetric key published under the same kid", async () => {
    const oct = { kty: "oct", kid: "k1", k: "c2VjcmV0" } as JsonWebKey;
    expect(await ok(await sign(key, HEADER, CLAIMS), NOW, { ...cfg, keys: async () => [oct, jwk] })).toBe(true);
  });

  test("whose signature is in base64 with padding, not base64url, is refused", async () => {
    const jwt = await sign(key, HEADER, CLAIMS);
    expect(await ok(`${jwt}==`)).toBe(false);
  });

  test("with alg none and no signature is refused", async () => {
    expect(await ok(`${b64json({ alg: "none", kid: "k1" })}.${b64json(CLAIMS)}.`)).toBe(false);
    expect(await ok(`${b64json({ alg: "none", kid: "k1" })}.${b64json(CLAIMS)}`)).toBe(false);
  });

  test("signed with HS256 using the public key as the secret is refused", async () => {
    const input = `${b64json({ alg: "HS256", kid: "k1" })}.${b64json(CLAIMS)}`;
    const forged = (secret: string) => `${input}.${b64url(createHmac("sha256", secret).update(input).digest())}`;
    expect(await ok(forged(JSON.stringify(jwk)))).toBe(false);
    expect(await ok(forged(jwk.n!))).toBe(false);
  });

  test("checked against a symmetric key published under its kid is refused", async () => {
    const secret = "shared-secret";
    const oct = { kty: "oct", kid: "k1", k: b64url(new TextEncoder().encode(secret)), alg: "HS256" } as JsonWebKey;
    const input = `${b64json({ alg: "RS256", kid: "k1" })}.${b64json(CLAIMS)}`;
    const jwt = `${input}.${b64url(createHmac("sha256", secret).update(input).digest())}`;
    expect(await ok(jwt, NOW, { ...cfg, keys: async () => [oct] })).toBe(false);
  });

  test("whose RSA key Web Crypto will not take for RS256 is refused, not thrown", async () => {
    expect(await ok(await sign(key, HEADER, CLAIMS), NOW, { ...cfg, keys: async () => [{ ...jwk, alg: "RS512" }] })).toBe(false);
  });

  test.each([
    ["empty", ""],
    ["two parts", "a.b"],
    ["four parts", "a.b.c.d"],
    ["a good token with a fourth part", "GOOD.AAAA"],
    ["not base64url", "a+b.c.d"],
    ["not JSON", `${b64url(new TextEncoder().encode("{"))}.${b64json(CLAIMS)}.AAAA`],
    ["a JSON array header", `${b64json([HEADER])}.${b64json(CLAIMS)}.AAAA`],
    ["a JSON null claim set", `${b64json(HEADER)}.${b64json(null)}.AAAA`],
    ["a JSON null header", `${b64json(null)}.${b64json(CLAIMS)}.AAAA`],
    ["not UTF-8", `${b64url(new Uint8Array([0xff, 0xfe]))}.${b64json(CLAIMS)}.AAAA`],
    ["not base64", `${b64json(HEADER)}.${b64json(CLAIMS)}.a`],
  ])("that is %s is refused", async (_, jwt) => {
    expect(await ok(jwt.replace("GOOD", await sign(key, HEADER, CLAIMS)))).toBe(false);
  });

  test("is checked against Access's keys only once its claims are good, and a failure to read them throws", async () => {
    let reads = 0;
    const failing: AccessConfig = { ...cfg, keys: async () => (reads++, Promise.reject(new Error("certs down"))) };
    expect(await ok(await sign(key, HEADER, { ...CLAIMS, aud: ["other"] }), NOW, failing)).toBe(false);
    expect(reads).toBe(0);
    await expect(ok(await sign(key, HEADER, CLAIMS), NOW, failing)).rejects.toThrow("certs down");
  });

  test("is checked against the keys asked for by its kid", async () => {
    const kids: string[] = [];
    const asking: AccessConfig = { ...cfg, keys: async (kid) => (kids.push(kid), [jwk]) };
    expect(await ok(await sign(key, HEADER, CLAIMS), NOW, asking)).toBe(true);
    expect(await ok(await sign(key, { ...HEADER, kid: "k2" }, CLAIMS), NOW, asking)).toBe(false);
    expect(kids).toEqual(["k1", "k2"]);
  });
});

describe("the kept keys", () => {
  // A clock and a read the test sets: each read answers with the keys `next` names, or fails.
  const kept = () => {
    const t = { now: NOW, reads: 0, next: ["k1"] as string[] | Error };
    const keys = keptKeys(async () => {
      t.reads++;
      const next = t.next;
      if (next instanceof Error) throw next;
      return next.map((kid) => ({ kty: "RSA", kid, n: "n", e: "AQAB" }) as JsonWebKey);
    }, () => t.now);
    const kids = async (kid: string) => (await keys(kid)).map((k) => (k as { kid?: string }).kid);
    return { t, kids };
  };

  test("are read once for five minutes, by checks at once too, and read again at five minutes", async () => {
    const { t, kids } = kept();
    expect(await Promise.all([kids("k1"), kids("k1")])).toEqual([["k1"], ["k1"]]);
    expect(t.reads).toBe(1);
    t.next = ["k1", "k2"];
    t.now = NOW + KEYS_KEPT_MS - 1;
    expect([await kids("k1"), t.reads]).toEqual([["k1"], 1]);
    t.now = NOW + KEYS_KEPT_MS;
    expect([await kids("k1"), t.reads]).toEqual([["k1", "k2"], 2]);
  });

  test("take a withdrawn key until five minutes after the read", async () => {
    let now = NOW;
    let next = [jwk];
    const keys = keptKeys(async () => next, () => now);
    const jwt = await sign(key, HEADER, { ...CLAIMS, exp: NOW / 1000 + 86_400 });
    const check = () => accessOwner(jwt, { ...cfg, keys }, now);

    expect(await check()).toBe(true);
    next = [];
    now = NOW + 299_999;
    expect(await check()).toBe(true);
    now = NOW + 300_000;
    expect(await check()).toBe(false);
  });

  test.each([
    { entry: "null before the good key", list: () => [null, jwk], throws: true },
    { entry: 'the text "k1"', list: () => ["k1"] },
    { entry: "an RSA key without n", list: () => {
      const { n: _, ...withoutN } = jwk;
      return [withoutN];
    } },
    { entry: "an RSA key with a number as e", list: () => [{ ...jwk, e: 65537 }] },
  ])("are not kept with $entry", async ({ list, throws }) => {
    let next = list() as JsonWebKey[];
    const keys = keptKeys(async () => next, () => NOW);
    const jwt = await sign(key, HEADER, CLAIMS);
    const check = () => accessOwner(jwt, { ...cfg, keys }, NOW);

    await Promise.all([check(), check()].map(async (result) => {
      if (throws) await expect(result).rejects.toThrow(TypeError);
      else expect(await result).toBe(false);
    }));
    next = [jwk];
    expect(await check()).toBe(true);
  });

  test("are kept with an EC key beside the good key", async () => {
    let reads = 0;
    const ec = { kty: "EC", kid: "ec" } as JsonWebKey;
    const keys = keptKeys(async () => (reads++, [ec, jwk]), () => NOW);
    const jwt = await sign(key, HEADER, CLAIMS);
    const check = () => accessOwner(jwt, { ...cfg, keys }, NOW);

    expect(await check()).toBe(true);
    expect(await check()).toBe(true);
    expect(reads).toBe(1);
  });

  test("lacking a token's kid answer as kept within 30 seconds of the read, and are read anew from then on", async () => {
    const { t, kids } = kept();
    await kids("k1");
    t.next = ["k1", "k2"];
    t.now = NOW + KEYS_AGAIN_MS - 1;
    expect([await kids("k2"), await kids("made-up"), t.reads]).toEqual([["k1"], ["k1"], 1]);
    t.now = NOW + KEYS_AGAIN_MS;
    expect([await kids("k2"), t.reads]).toEqual([["k1", "k2"], 2]);
    t.next = ["k3"];
    expect([await kids("made-up"), await kids("k1"), t.reads]).toEqual([["k1", "k2"], ["k1", "k2"], 2]);
  });

  test("are not kept from a failed read: it throws, and the next check reads again", async () => {
    const { t, kids } = kept();
    t.next = new Error("certs down");
    await expect(kids("k1")).rejects.toThrow("certs down");
    t.next = ["k1"];
    expect([await kids("k1"), t.reads]).toEqual([["k1"], 2]);
  });
});

describe("Access's keys", () => {
  test("are read from the team's certificate endpoint", async () => {
    const asked: string[] = [];
    const get = (async (url: string) => (asked.push(url), Response.json({ keys: [jwk] }))) as typeof fetch;
    expect(await accessKeys(ISSUER, get)).toEqual([jwk]);
    expect(asked).toEqual([`${ISSUER}/cdn-cgi/access/certs`]);
  });

  test("throw when the endpoint fails or answers without keys", async () => {
    await expect(accessKeys(ISSUER, (async () => new Response("", { status: 502 })) as typeof fetch)).rejects.toThrow("502");
    await expect(accessKeys(ISSUER, (async () => Response.json({})) as typeof fetch)).rejects.toThrow("no keys");
  });
});

describe("secrets", () => {
  test("sha256Hex is SHA-256 in hex", async () => {
    expect(await sha256Hex("abc")).toBe(createHash("sha256").update("abc").digest("hex"));
  });

  test("sameText compares in full", () => {
    expect(sameText("abc", "abc")).toBe(true);
    expect(sameText("abc", "abd")).toBe(false);
    expect(sameText("abc", "ab")).toBe(false);
    expect(sameText("", "a")).toBe(false);
    expect(sameText("a", "")).toBe(false);
    expect(sameText("", "")).toBe(true);
    expect(sameText("a\u0000", "a")).toBe(false);
    expect(sameText("a", "a\u0000")).toBe(false);
  });

  test("sameText reads every character, even when the first differs: its time does not say where", () => {
    const read: number[] = [];
    const watched = new (class extends String {
      override charCodeAt(i: number): number {
        read.push(i);
        return super.charCodeAt(i);
      }
    })("b".repeat(64)) as unknown as string;
    expect(sameText(watched, "a".repeat(64))).toBe(false);
    expect(read).toEqual([...Array(64).keys()]);
  });

  test.each([
    ["Bearer abc", "abc"],
    ["Bearer a.b-c_d~e", "a.b-c_d~e"],
    ["bearer abc", null],
    ["Bearer  abc", null],
    ["Bearer ", null],
    ["Basic abc", null],
    ["abc", null],
    ["Token Bearer abc", null],
    ["Bearer abé", null],
  ])("the Authorization header %j gives %j", (header, token) => {
    expect(bearer(new Request("http://f/", { headers: { authorization: header } }))).toBe(token);
  });

  test("no Authorization header gives no token", () => {
    expect(bearer(new Request("http://f/"))).toBe(null);
  });
});
