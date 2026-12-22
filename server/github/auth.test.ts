import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, test } from "vitest";
import { AppAuth, GitHubApiError, signAppJwt } from "./auth.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("server/github/auth", () => {
  test("signAppJwt produces a verifiable RS256 JWT with GitHub claims", () => {
    const jwt = signAppJwt("6086491", privateKey, 1_700_000_000);
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload).toEqual({ iat: 1_700_000_000 - 60, exp: 1_700_000_000 + 540, iss: "6086491" });
    const ok = verify(
      "sha256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      publicKey,
      Buffer.from(parts[2]!, "base64url"),
    );
    expect(ok).toBe(true);
  });

  test("AppAuth caches the installation token, deduplicates concurrent refreshes, and refreshes near expiry", async () => {
    let now = Date.parse("2026-12-08T00:00:00Z");
    let mints = 0;
    const seenHeaders: Headers[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seenHeaders.push(new Headers(init?.headers));
      if (url.endsWith("/app/installations/42/access_tokens")) {
        mints++;
        const exp = new Date(now + 60 * 60_000).toISOString();
        return jsonResponse({ token: `ghs_tok_${mints}`, expires_at: exp }, 201);
      }
      return jsonResponse({ ok: true });
    };

    const auth = new AppAuth(
      { appId: "100", installationId: "42", privateKeyPem: privateKey },
      { api: "https://api.example", clock: { now: () => now }, fetch: fakeFetch },
    );

    // Concurrent calls share one mint.
    const [t1, t2] = await Promise.all([auth.token(), auth.token()]);
    expect(t1).toBe("ghs_tok_1");
    expect(t2).toBe("ghs_tok_1");
    expect(mints).toBe(1);

    // Cached 54 minutes later (still outside 5-minute refresh margin).
    now += 54 * 60_000;
    expect(await auth.token()).toBe("ghs_tok_1");
    expect(mints).toBe(1);

    // Refreshes at 55 minutes (within 5-minute margin).
    now += 60_000;
    expect(await auth.token()).toBe("ghs_tok_2");
    expect(mints).toBe(2);

    // Authenticated request carries the cached token and standard GitHub headers.
    const res = await auth.call<{ ok: boolean }>("GET", "/repos/o/r");
    expect(res).toEqual({ ok: true });
    const h = seenHeaders.at(-1)!;
    expect(h.get("authorization")).toBe("Bearer ghs_tok_2");
    expect(h.get("x-github-api-version")).toBe("2022-11-28");
    expect(h.get("accept")).toBe("application/vnd.github+json");
  });

  test("request runs beforeSend after its own token lookup, refresh included, and a throw from it sends nothing (#216)", async () => {
    let now = Date.parse("2026-12-08T00:00:00Z");
    let mints = 0;
    const sent: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/access_tokens")) {
        mints++;
        return jsonResponse({ token: `ghs_tok_${mints}`, expires_at: new Date(now + 60 * 60_000).toISOString() }, 201);
      }
      sent.push(url);
      return jsonResponse({ ok: true });
    };
    const auth = new AppAuth({ appId: "100", installationId: "42", privateKeyPem: privateKey }, { api: "https://api.example", clock: { now: () => now }, fetch: fakeFetch });
    await auth.token();
    now += 55 * 60_000; // the cached token is now inside the refresh margin
    const halted = new Error("halted");
    const beforeSend = () => {
      expect(mints).toBe(2);
      throw halted;
    };
    await expect(auth.request("POST", "/repos/o/r/merges", {}, { beforeSend })).rejects.toBe(halted);
    expect(sent).toEqual([]);
  });

  test("mint(scope) sends scope and does not overwrite the cached token", async () => {
    const now = Date.parse("2026-12-08T00:00:00Z");
    const bodies: unknown[] = [];
    let n = 0;
    const fakeFetch: typeof fetch = async (_input, init) => {
      bodies.push(init?.body ? JSON.parse(String(init.body)) : null);
      n++;
      return jsonResponse({ token: `ghs_${n}`, expires_at: new Date(now + 3600_000).toISOString() }, 201);
    };
    const auth = new AppAuth(
      { appId: "100", installationId: "42", privateKeyPem: privateKey },
      { api: "https://api.example", clock: { now: () => now }, fetch: fakeFetch },
    );
    expect(await auth.token()).toBe("ghs_1");
    const scoped = await auth.mint({ repositories: ["r"], permissions: { contents: "read" } });
    expect(scoped.token).toBe("ghs_2");
    expect(bodies[1]).toEqual({ repositories: ["r"], permissions: { contents: "read" } });
    expect(await auth.token()).toBe("ghs_1");
  });

  test("non-expected status throws GitHubApiError without leaking credentials", async () => {
    const now = Date.parse("2026-12-08T00:00:00Z");
    const fakeFetch: typeof fetch = async (input) => {
      if (String(input).includes("/access_tokens")) {
        return jsonResponse({ token: "ghs_super_secret", expires_at: new Date(now + 3600_000).toISOString() }, 201);
      }
      return jsonResponse({ message: "Not Found" }, 404);
    };
    const auth = new AppAuth(
      { appId: "100", installationId: "42", privateKeyPem: privateKey },
      { api: "https://api.example", clock: { now: () => now }, fetch: fakeFetch },
    );
    let err: unknown;
    try {
      await auth.call("GET", "/repos/o/r/pulls/999");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GitHubApiError);
    expect((err as GitHubApiError).status).toBe(404);
    expect((err as Error).message).not.toContain("ghs_super_secret");
    expect((err as Error).message).not.toContain("PRIVATE KEY");
  });

  test("requests time out past timeoutMs via AbortSignal.timeout", async () => {
    const fakeFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    const auth = new AppAuth(
      { appId: "100", installationId: "42", privateKeyPem: privateKey },
      { api: "https://api.example", timeoutMs: 30, fetch: fakeFetch, clock: { now: () => Date.now() } },
    );
    await expect(auth.token()).rejects.toThrow();
  });

  test("mint error does not leak the App JWT", async () => {
    let seenJwt = "";
    const fakeFetch: typeof fetch = async (_input, init) => {
      const h = init?.headers as Record<string, string>;
      seenJwt = (h.authorization ?? "").replace(/^Bearer /, "");
      return new Response(JSON.stringify({ message: "bad jwt" }), { status: 401 });
    };
    const auth = new AppAuth(
      { appId: "100", installationId: "42", privateKeyPem: privateKey },
      { api: "https://api.example", fetch: fakeFetch, clock: { now: () => Date.now() } },
    );
    let err: Error | null = null;
    try {
      await auth.mint({ repositories: ["r"], permissions: { contents: "read" } });
    } catch (e) {
      err = e as Error;
    }
    expect(err).not.toBe(null);
    expect(seenJwt.split(".")).toHaveLength(3);
    expect(err!.message).not.toContain(seenJwt);
    expect(err!.message).not.toContain(seenJwt.split(".")[2]!);
  });

  test("AppAuth caches parsed key for the same PEM and reparses when privateKeyPem changes", async () => {
    const second = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const now = Date.parse("2026-12-08T00:00:00Z");
    const jwts: string[] = [];
    const fakeFetch: typeof fetch = async (_input, init) => {
      const h = init?.headers as Record<string, string>;
      jwts.push((h.authorization ?? "").replace(/^Bearer /, ""));
      return jsonResponse({ token: `ghs_${jwts.length}`, expires_at: new Date(now + 3600_000).toISOString() }, 201);
    };

    let currentPem = privateKey;
    let reads = 0;
    const auth = new AppAuth(
      {
        appId: "100",
        installationId: "42",
        privateKeyPem: async () => {
          reads++;
          return currentPem;
        },
      },
      { api: "https://api.example", clock: { now: () => now }, fetch: fakeFetch },
    );

    const verifyJwt = (jwt: string, pub: string): boolean => {
      const [h, p, s] = jwt.split(".");
      return verify("sha256", Buffer.from(`${h}.${p}`), pub, Buffer.from(s!, "base64url"));
    };

    await auth.mint();
    await auth.mint();
    expect(reads).toBe(2);
    expect(verifyJwt(jwts[0]!, publicKey)).toBe(true);
    expect(verifyJwt(jwts[1]!, publicKey)).toBe(true);

    // Invalid PEM throws and is not cached.
    currentPem = "not a pem";
    await expect(auth.mint()).rejects.toThrow();
    expect(reads).toBe(3);

    // Changed valid PEM is picked up on the next mint.
    currentPem = second.privateKey;
    await auth.mint();
    expect(reads).toBe(4);
    expect(verifyJwt(jwts[2]!, second.publicKey)).toBe(true);
    expect(verifyJwt(jwts[2]!, publicKey)).toBe(false);
  });
});
