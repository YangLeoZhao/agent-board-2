import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { afterEach, describe, expect, test } from "vitest";
import { fakeGitHub } from "./fake-github.ts";
import { createServer } from "node:http";
import { type Exchange, GitHubError, appJwt, client, mint, must } from "./github.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
// GitHub hands out PKCS#1 keys.
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const TOKEN = "ghs_0123456789abcdefghijABCDEFGHIJ";

const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

function verifies(jwt: string): boolean {
  const [head, claims, sig] = jwt.split(".");
  return verify("sha256", Buffer.from(`${head}.${claims}`), createPublicKey(PEM), Buffer.from(sig!, "base64url"));
}

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
});

describe("appJwt", () => {
  test("is an RS256 JWT for the App, signed by its key, valid for ten minutes from a minute back", () => {
    const jwt = appJwt("6086318", PEM, 1_000_000);
    const [head, claims] = jwt.split(".");
    expect(decode(head!)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decode(claims!)).toEqual({ iat: 999_940, exp: 1_000_540, iss: "6086318" });
    expect(verifies(jwt)).toBe(true);
  });

  test("a signature from another key does not verify", () => {
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
    expect(verifies(appJwt("1", other.toString(), 1_000_000))).toBe(false);
  });
});

describe("mint", () => {
  test("asks for an installation token with the App's JWT, masks both, then uses the token", async () => {
    const events: string[] = [];
    const gh = await fakeGitHub((req) => {
      events.push(`request ${req.authorization}`);
      return req.path.endsWith("/access_tokens")
        ? { status: 201, body: { token: TOKEN, permissions: { contents: "read" }, repositories: [] } }
        : { status: 200, body: {} };
    });
    close = gh.close;
    const log: Exchange[] = [];
    const scope = { repositories: ["factory-sandbox"], permissions: { contents: "read" } };
    const m = await mint(gh.url, { name: "builder", id: "42", installation: "7", key: PEM }, scope, log, (s) => events.push(`mask ${s}`), Math.floor(Date.now() / 1000));
    await m.client.call("GET", "/repos/o/r");

    const [first, second] = gh.seen;
    expect(first).toMatchObject({ method: "POST", path: "/app/installations/7/access_tokens", body: scope });
    const jwt = first!.authorization!.replace(/^Bearer /, "");
    expect(verifies(jwt)).toBe(true);
    expect(decode(jwt.split(".")[1]!).iss).toBe("42");
    expect(second).toMatchObject({ method: "GET", path: "/repos/o/r", authorization: `Bearer ${TOKEN}` });
    expect(events).toEqual([`mask ${jwt}`, `request Bearer ${jwt}`, `mask ${TOKEN}`, `request Bearer ${TOKEN}`]);
    // On every request, with a body or without, the credential travels in one header only, and
    // nothing else is added.
    const base = ["accept", "accept-encoding", "accept-language", "authorization", "connection", "host", "sec-fetch-mode", "user-agent", "x-github-api-version"];
    expect(Object.keys(first!.headers).sort()).toEqual([...base, "content-length", "content-type"].sort());
    expect(Object.keys(second!.headers).sort()).toEqual(base);
    for (const [req, credential] of [[first!, jwt], [second!, TOKEN]] as const)
      for (const [name, value] of Object.entries(req.headers))
        expect(name === "authorization" || !value.includes(credential), name).toBe(true);
    expect(second!.headers).toMatchObject({
      accept: "application/vnd.github+json",
      "user-agent": "agent-board-2-github-probes",
      "x-github-api-version": "2022-11-28",
    });
    expect(first!.headers["content-type"]).toBe("application/json");
    // Recorded with no headers: an exchange carries exactly these six fields.
    for (const e of log) expect(Object.keys(e).sort()).toEqual(["as", "method", "path", "request", "response", "status"]);
    expect(m.grant).toEqual({ permissions: { contents: "read" }, repositories: [] });
    expect(log.map((e) => [e.as, e.method, e.path, e.status])).toEqual([
      ["builder", "POST", "/app/installations/7/access_tokens", 201],
      ["builder", "GET", "/repos/o/r", 200],
    ]);
  });

  test("a refusal stops with GitHub's answer", async () => {
    const gh = await fakeGitHub(() => ({ status: 401, body: { message: "A JSON web token could not be decoded" } }));
    close = gh.close;
    const masked: string[] = [];
    const minting = mint(gh.url, { name: "reviewer", id: "1", installation: "2", key: PEM }, { repositories: [] }, [], (s) => masked.push(s), 0);
    await expect(minting).rejects.toThrow(GitHubError);
    await expect(minting).rejects.toThrow(/answered 401, expected 201: .*could not be decoded/);
    expect(masked).toHaveLength(1);
  });
});

describe("mint with a token that is not text", () => {
  for (const [what, token] of [["null", null], ["a number", 12345], ["an object", { a: 1 }]] as const)
    test(`refuses a 201 whose token is ${what}, before masking or using it`, async () => {
      const gh = await fakeGitHub(() => ({ status: 201, body: { token, permissions: {} } }));
      close = gh.close;
      const masked: string[] = [];
      await expect(
        mint(gh.url, { name: "builder", id: "1", installation: "2", key: PEM }, { repositories: [] }, [], (s) => masked.push(s), 0),
      ).rejects.toThrow(/answered 201, expected 201: "no token in the answer"/);
      expect(masked).toHaveLength(1); // the JWT only
      expect(gh.seen).toHaveLength(1);
    });
});

describe("client and must", () => {
  test("records every answer, refusals and non-JSON bodies included", async () => {
    const answers = [
      { status: 405, body: { message: "Pull Request is not mergeable" } },
      { status: 502, raw: "<html>Bad gateway</html>" },
    ];
    const gh = await fakeGitHub(() => answers.shift()!);
    close = gh.close;
    const log: Exchange[] = [];
    const c = client(gh.url, "reviewer", "t", log);
    expect((await c.call("PUT", "/a", { sha: "s" })).status).toBe(405);
    expect((await c.call("GET", "/b")).body).toBe("<html>Bad gateway</html>");
    expect(log).toEqual([
      { as: "reviewer", method: "PUT", path: "/a", request: { sha: "s" }, status: 405, response: { message: "Pull Request is not mergeable" } },
      { as: "reviewer", method: "GET", path: "/b", request: null, status: 502, response: "<html>Bad gateway</html>" },
    ]);
  });

  test("gives up on a request GitHub never answers", async () => {
    const server = createServer(() => {});
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const { port } = server.address() as { port: number };
    close = () => {
      server.closeAllConnections();
      return new Promise<void>((done) => server.close(() => done()));
    };
    const log: Exchange[] = [];
    await expect(client(`http://127.0.0.1:${port}`, "builder", "t", log, 50).call("GET", "/x")).rejects.toThrow(
      /^builder GET \/x got no answer within 50 ms: .*(timeout|aborted)/i,
    );
    expect(log).toEqual([]);
  });

  test("an error carries GitHub's answer, cut to a readable length", () => {
    const res = { as: "b", method: "GET", path: "/x", status: 500, body: { message: "x".repeat(10_000) } };
    const message = new GitHubError(res, [200]).message;
    expect(message).toMatch(/^b GET \/x answered 500, expected 200: \{"message":"xxx/);
    expect(message.length).toBeLessThan(2100);
  });

  test("must accepts only the statuses named, not any success", () => {
    const res = { as: "b", method: "PUT", path: "/x", status: 200, body: {} };
    expect(must(res, 200)).toBe(res);
    expect(() => must(res, 201)).toThrow(/answered 200, expected 201/);
    expect(() => must({ ...res, status: 204 }, 200, 201)).toThrow(GitHubError);
  });

  test("mint refuses a 201 that holds no token", async () => {
    const gh = await fakeGitHub(() => ({ status: 201, body: { permissions: {} } }));
    close = gh.close;
    await expect(mint(gh.url, { name: "builder", id: "1", installation: "2", key: PEM }, { repositories: [] }, [], () => {}, 0)).rejects.toThrow(
      /answered 201, expected 201: "no token in the answer"/,
    );
  });
});
