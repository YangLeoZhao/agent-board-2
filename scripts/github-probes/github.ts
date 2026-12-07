// GitHub's REST API over fetch, signed in as a GitHub App. Every exchange is
// recorded, without headers, so that it can be saved as a fixture.
import { createPrivateKey, sign } from "node:crypto";

// A GitHub JSON body, read field by field where it is used.
export type Json = any;

export interface Exchange {
  as: string;
  method: string;
  path: string;
  request: unknown;
  status: number;
  response: Json;
}

export interface Res {
  as: string;
  method: string;
  path: string;
  status: number;
  body: Json;
}

export interface Client {
  as: string;
  call(method: string, path: string, body?: unknown): Promise<Res>;
}

export class GitHubError extends Error {
  constructor(res: Res, expected: number[]) {
    super(
      `${res.as} ${res.method} ${res.path} answered ${res.status}, expected ${expected.join(" or ")}: ` +
        JSON.stringify(res.body).slice(0, 2000),
    );
  }
}

// A setup step: anything but the expected status stops the probe, with GitHub's answer.
export function must(res: Res, ...expected: number[]): Res {
  if (!expected.includes(res.status)) throw new GitHubError(res, expected);
  return res;
}

// A stalled connection would hold the job, and its cleanup and token revocation, until the job's own timeout.
export function client(api: string, as: string, credential: string, log: Exchange[], timeoutMs = 60_000): Client {
  return {
    as,
    async call(method, path, body) {
      const headers: Record<string, string> = {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${credential}`,
        "user-agent": "agent-board-2-github-probes",
        "x-github-api-version": "2022-11-28",
      };
      if (body !== undefined) headers["content-type"] = "application/json";
      let r: Response;
      try {
        r = await fetch(api + path, {
          method,
          headers,
          body: body === undefined ? null : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        // Nothing is recorded: there was no answer to record.
        throw new Error(`${as} ${method} ${path} got no answer within ${timeoutMs} ms: ${(e as Error).message}`);
      }
      const text = await r.text();
      let parsed: Json = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }
      log.push({ as, method, path, request: body ?? null, status: r.status, response: parsed });
      return { as, method, path, status: r.status, body: parsed };
    },
  };
}

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

// The App's JWT: RS256, issued a minute back against clock drift, valid under GitHub's ten-minute cap.
export function appJwt(appId: string, pem: string, nowS: number): string {
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(
    JSON.stringify({ iat: nowS - 60, exp: nowS + 540, iss: appId }),
  )}`;
  return `${unsigned}.${b64url(sign("sha256", Buffer.from(unsigned), createPrivateKey(pem)))}`;
}

export interface App {
  name: string;
  id: string;
  installation: string;
  key: string;
}

export interface Scope {
  repositories: string[];
  permissions?: Record<string, string>;
}

export interface Minted {
  client: Client;
  token: string;
  grant: Json;
}

// Each credential is handed to `mask` before it is used for anything else.
export async function mint(
  api: string,
  app: App,
  scope: Scope,
  log: Exchange[],
  mask: (secret: string) => void,
  nowS: number,
): Promise<Minted> {
  const jwt = appJwt(app.id, app.key, nowS);
  mask(jwt);
  const res = must(
    await client(api, app.name, jwt, log).call("POST", `/app/installations/${app.installation}/access_tokens`, scope),
    201,
  );
  const token: unknown = res.body?.token;
  if (typeof token !== "string") throw new GitHubError({ ...res, body: "no token in the answer" }, [201]);
  mask(token);
  const { token: _, ...grant } = res.body;
  return { client: client(api, app.name, token, log), token, grant };
}
