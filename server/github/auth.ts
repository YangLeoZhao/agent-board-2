// GitHub App authentication: RS256 JWTs and cached installation access tokens
// over `fetch`, with a 60-second per-request deadline (core/ports.ts).

import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import type { Clock } from "../../core/ports.ts";
import type { GitHubGrant } from "../../core/types.ts";
import { scrubJson } from "../log.ts";

export const DEFAULT_API = "https://api.github.com";
export const GITHUB_TIMEOUT_MS = 60_000;
const REFRESH_MARGIN_MS = 5 * 60_000;
const USER_AGENT = "agent-board-2";
const API_VERSION = "2022-11-28";

export interface AppCredentials {
  readonly appId: string;
  readonly installationId: string;
  // A Secrets Store binding gives the key only through an awaited `get()` (server/prod/bindings.ts).
  readonly privateKeyPem: string | (() => Promise<string>);
}

export interface TokenScope {
  readonly repositories?: readonly string[];
  readonly permissions?: Readonly<Record<string, string>>;
}

export interface AuthOptions {
  readonly api?: string;
  // Required: the server's time is its Clock's alone (server/clock.test.ts), here as everywhere.
  readonly clock: Clock;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

export class GitHubApiError extends Error {
  readonly method: string;
  readonly path: string;
  readonly status: number;

  constructor(method: string, path: string, status: number, detail?: string) {
    super(`GitHub ${method} ${path}: ${status}${detail ? ` (${detail})` : ""}`);
    this.name = "GitHubApiError";
    this.method = method;
    this.path = path;
    this.status = status;
  }
}

const b64url = (data: string | Buffer): string => Buffer.from(data).toString("base64url");

// RS256 App JWT: backdated 60s against clock skew, valid for 9 minutes (under GitHub's 10-minute cap).
export function signAppJwt(appId: string, privateKey: string | KeyObject, nowS: number): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: nowS - 60, exp: nowS + 540, iss: appId }));
  const unsigned = `${header}.${payload}`;
  const key = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const sig = sign("sha256", Buffer.from(unsigned), key);
  return `${unsigned}.${b64url(sig)}`;
}

export interface GitHubResponse<T = unknown> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
}

export class AppAuth {
  private readonly creds: AppCredentials;
  private readonly api: string;
  readonly clock: Clock; // also the observer's (observe.ts)
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private cached: { token: string; expiresAt: number } | null = null;
  private inflight: Promise<string> | null = null;
  private parsedKey: { pem: string; key: KeyObject } | null = null;

  constructor(creds: AppCredentials, opts: AuthOptions) {
    this.creds = creds;
    this.api = (opts.api ?? DEFAULT_API).replace(/\/+$/, "");
    this.clock = opts.clock;
    this.timeoutMs = opts.timeoutMs ?? GITHUB_TIMEOUT_MS;
    // workerd refuses its global fetch called as a method of another object ("Illegal invocation").
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  // Returns a cached installation token, refreshing when within 5 minutes of expiry.
  async token(): Promise<string> {
    const now = this.clock.now();
    if (this.cached !== null && now < this.cached.expiresAt - REFRESH_MARGIN_MS) {
      return this.cached.token;
    }
    if (this.inflight === null) {
      this.inflight = this.mint()
        .then((grant) => {
          this.cached = { token: grant.token, expiresAt: grant.expires };
          return grant.token;
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    return this.inflight;
  }

  private async signingKey(): Promise<KeyObject> {
    const src = this.creds.privateKeyPem;
    const pem = typeof src === "string" ? src : await src();
    if (this.parsedKey === null || this.parsedKey.pem !== pem) {
      const key = createPrivateKey(pem);
      this.parsedKey = { pem, key };
    }
    return this.parsedKey.key;
  }

  // Mints a fresh installation token (optionally scoped to repositories/permissions).
  async mint(scope?: TokenScope): Promise<GitHubGrant> {
    const nowS = Math.floor(this.clock.now() / 1000);
    const jwt = signAppJwt(this.creds.appId, await this.signingKey(), nowS);
    const path = `/app/installations/${encodeURIComponent(this.creds.installationId)}/access_tokens`;
    const res = await this.raw("POST", path, jwt, scope);
    if (res.status !== 201) throw new GitHubApiError("POST", path, res.status);
    const body = res.body as { token?: unknown; expires_at?: unknown } | null;
    if (typeof body?.token !== "string" || typeof body?.expires_at !== "string") {
      throw new GitHubApiError("POST", path, res.status, "malformed token response");
    }
    const expiresAt = Date.parse(body.expires_at);
    if (!Number.isFinite(expiresAt)) {
      throw new GitHubApiError("POST", path, res.status, "invalid expires_at");
    }
    return { token: body.token, expires: expiresAt };
  }

  // Authenticated GitHub REST call using the cached installation token. `beforeSend` runs after the
  // token lookup (a refresh included) with no await before the request is sent; a throw from it sends nothing.
  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts?: { accept?: string; beforeSend?: (() => void) | undefined },
  ): Promise<GitHubResponse<T>> {
    const tok = await this.token();
    opts?.beforeSend?.();
    return this.raw<T>(method, path, tok, body, opts);
  }

  // Authenticated call that throws GitHubApiError unless status is in `expected` (default [200]).
  async call<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    expected: readonly number[] = [200],
    opts?: { accept?: string },
  ): Promise<T> {
    const res = await this.request<T>(method, path, body, opts);
    if (!expected.includes(res.status)) throw new GitHubApiError(method, path, res.status);
    return res.body;
  }

  // Follows `Link: <...>; rel="next"` across all pages for a GET endpoint.
  async paginate<T>(
    path: string,
    extract: (body: unknown) => readonly T[] = (body) => (Array.isArray(body) ? (body as T[]) : []),
  ): Promise<T[]> {
    const items: T[] = [];
    let url: string | null = path;
    while (url !== null) {
      const res = await this.request<unknown>("GET", url);
      if (res.status !== 200) throw new GitHubApiError("GET", url, res.status);
      items.push(...extract(res.body));
      url = nextLink(res.headers);
    }
    return items;
  }

  private async raw<T = unknown>(
    method: string,
    path: string,
    bearer: string,
    body?: unknown,
    opts?: { accept?: string },
  ): Promise<GitHubResponse<T>> {
    const url = path.startsWith("http://") || path.startsWith("https://")
      ? path
      : `${this.api}${path.startsWith("/") ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      accept: opts?.accept ?? "application/vnd.github+json",
      authorization: `Bearer ${bearer}`,
      "user-agent": USER_AGENT,
      "x-github-api-version": API_VERSION,
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    // Every request to GitHub leaves here: each string of its body loses what a log line would (server/log.ts).
    if (body !== undefined) init.body = JSON.stringify(scrubJson(body));
    const res = await this.fetchFn(url, init);
    const text = await res.text();
    let parsed: unknown = null;
    if (text !== "") {
      const ct = res.headers.get("content-type") ?? "";
      if (ct.includes("json") || opts?.accept === undefined) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      } else {
        parsed = text;
      }
    }
    return { status: res.status, headers: res.headers, body: parsed as T };
  }
}

export function nextLink(headers: Headers): string | null {
  const link = headers.get("link");
  if (!link) return null;
  for (const part of link.split(",")) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (m?.[1]) return m[1];
  }
  return null;
}
