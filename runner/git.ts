// Git on the host, in the host's own clone. Its environment is built from
// nothing, so no global config, hook path or fsmonitor of the runner's user
// can reach it. `init --template=` keeps the machine's template directory out,
// so the clone's own .git is written only by this code. The GitHub token goes
// to git in its environment, never in argv or a file.
//
// Each git runs in a process group of its own, killed whole when the lease is
// lost or GIT_TIMEOUT_MS passes: killing git alone leaves its HTTP helper
// running, with the token in its environment.

import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scrubJson, scrubTokens, tokenPlaces } from "../server/log.ts";

export const AUTHOR = { name: "agent-board factory", email: "factory@agent-board.invalid" };

export interface GitOptions {
  url: string; // the remote, e.g. https://github.com/owner/name.git
  token: () => string; // the current GitHub token: a heartbeat may replace it
  signal: AbortSignal;
  timeoutMs: number;
}

// A stalled connection would otherwise hold the job, and its live lease, forever.
export const GIT_TIMEOUT_MS = 10 * 60_000;
export const GITHUB_TIMEOUT_MS = 30_000;
const OUTPUT_MAX = 64 << 20;

export class Git {
  readonly dir: string;
  private readonly opts: GitOptions;

  constructor(dir: string, opts: GitOptions) {
    this.dir = dir;
    this.opts = opts;
  }

  run(args: readonly string[], input?: string): Promise<string> {
    return this.runRaw(args, input, [0]);
  }

  // Returns the subset of `paths` ignored by the checkout's own ignore rules
  // (using --no-index so the host's base-commit .gitignore rules apply even to
  // paths that do not exist in the host tree yet).
  async checkIgnored(paths: readonly string[]): Promise<Set<string>> {
    if (paths.length === 0) return new Set();
    const input = `${paths.join("\0")}\0`;
    // git check-ignore exits 0 when any path is ignored, 1 when none are.
    const stdout = await this.runRaw(["check-ignore", "--no-index", "-z", "--stdin"], input, [0, 1]);
    const ignored = new Set<string>();
    for (const p of stdout.split("\0")) if (p !== "") ignored.add(p);
    return ignored;
  }

  private runRaw(args: readonly string[], input: string | undefined, okCodes: readonly number[]): Promise<string> {
    const basic = Buffer.from(`x-access-token:${this.opts.token()}`).toString("base64");
    const env = {
      PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
      // The machine's own config: on the Mac, Xcode's names the keychain as a
      // credential helper. Untested here: CI cannot write a system config.
      GIT_CONFIG_NOSYSTEM: "1",
      // A refused token would otherwise ask for a password on the terminal
      // the runner was started from, and wait there.
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: AUTHOR.name,
      GIT_AUTHOR_EMAIL: AUTHOR.email,
      GIT_COMMITTER_NAME: AUTHOR.name,
      GIT_COMMITTER_EMAIL: AUTHOR.email,
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
      // Git sends the header on to wherever a redirect points, scoped to the
      // remote's URL or not, so it follows none.
      GIT_CONFIG_KEY_1: "http.followRedirects",
      GIT_CONFIG_VALUE_1: "false",
    };
    return new Promise((resolve, reject) => {
      const { signal, timeoutMs } = this.opts;
      if (signal.aborted) return reject(new Error(`git ${args[0]}: aborted`));
      const child = spawn("git", args, { cwd: this.dir, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      let why: string | null = null;
      const kill = (reason: string) => {
        why ??= reason;
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // the group has already exited
        }
      };
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      const keep = (into: Buffer[]) => (b: Buffer) => {
        into.push(b);
        if ((size += b.length) > OUTPUT_MAX) kill(`more than ${OUTPUT_MAX} bytes of output`);
      };
      child.stdout.on("data", keep(out));
      child.stderr.on("data", keep(err));
      const onAbort = () => kill("aborted");
      signal.addEventListener("abort", onAbort);
      const timer = setTimeout(() => kill(`no answer in ${timeoutMs} ms`), timeoutMs);
      const done = (e: Error | null, code: number | null) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        const stderr = Buffer.concat(err).toString("utf8").trim();
        if (e === null && why === null && code !== null && okCodes.includes(code)) resolve(Buffer.concat(out).toString("utf8"));
        else reject(new Error(`git ${args[0]}: ${why ?? (stderr || e?.message || `exit ${code}`)}`));
      };
      child.on("error", (e) => done(e, null));
      child.on("close", (code) => done(null, code));
      child.stdin.on("error", () => {}); // git may exit before reading it all
      child.stdin.end(input);
    });
  }

  async clone(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await this.run(["init", "-q", "--template="]);
    // Override any in-tree .gitattributes before `git add`: working-tree-encoding
    // would transcode bytes after treeHoldsToken scans the working tree (#204).
    await mkdir(join(this.dir, ".git", "info"), { recursive: true });
    await writeFile(join(this.dir, ".git", "info", "attributes"), "* -working-tree-encoding -ident -filter -text -eol\n");
    await this.run(["remote", "add", "origin", this.opts.url]);
    await this.run(["fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
  }

  // Makes sure a commit is present, fetching it by id if no branch holds it.
  async need(sha: string): Promise<void> {
    if (await this.has(sha)) return;
    await this.run(["fetch", "-q", "origin", sha]);
  }

  // The main this clone fetched, unless it is an ancestor of `known`, the one
  // the lease names: then git lags behind GitHub's API, and `known` is the
  // safe choice. Not proven: if git lags, `known` can itself be older than
  // main at the grant (spec/Lease.tla's FreshBase assumes no lag).
  async main(branch: string, known: string): Promise<{ sha: string; lags: boolean }> {
    await this.need(known);
    const fetched = (await this.run(["rev-parse", `refs/remotes/origin/${branch}^{commit}`])).trim();
    if (fetched === known) return { sha: fetched, lags: false };
    // merge-base exits 1 when the two have no common history.
    const base = (await this.runRaw(["merge-base", fetched, known], undefined, [0, 1])).trim();
    if (base === fetched) return { sha: known, lags: true };
    return { sha: fetched, lags: false };
  }

  has(sha: string): Promise<boolean> {
    return this.run(["cat-file", "-e", `${sha}^{commit}`]).then(() => true, () => false);
  }

  // Pushes `sha` to `branch`. With `expect`, only if the branch is exactly
  // there (a compare-and-swap); without, it overwrites whatever is there.
  async push(sha: string, branch: string, expect: string | null): Promise<void> {
    const ref = `refs/heads/${branch}`;
    const lease = expect === null ? ["--force"] : [`--force-with-lease=${ref}:${expect}`];
    await this.run(["push", "-q", ...lease, "origin", `${sha}:${ref}`]);
  }
}

export interface JobLogOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxReadBytes?: number;
  readonly tailBytes?: number;
  readonly secrets?: readonly string[];
}

export class JobLogError extends Error {
  readonly reason: "status" | "timeout" | "unavailable";
  readonly status: number | undefined;

  constructor(reason: "status" | "timeout" | "unavailable", status?: number) {
    super(status !== undefined ? `HTTP ${status}` : reason === "timeout" ? "timed out" : "unavailable");
    this.reason = reason;
    this.status = status;
  }
}

export const CI_LOG_READ_MAX_BYTES = 4 * 1024 * 1024;
export const CI_LOG_DEFAULT_TIMEOUT_MS = 30_000;

// A private key, a token known by how it begins (GitHub's, the model account's, the Devin service's) and a JWT. A token
// is read as the server reads it (scrubTokens): also when a terminal sequence or an unseen character splits it, which
// goes with it; it is cut before these shapes. Nothing else of the server's rule (scrubText): an address or a word after
// `Bearer` stays, since a test may have failed on it and the builder must read it in the CI log. A token split across
// lines (e.g. by a newline or Actions timestamp prefix) cannot be detected by text search.
const SECRET_SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g,
];

export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s.length > 0) out = out.split(s).join("[REDACTED]");
  out = scrubTokens(out, "[REDACTED]");
  for (const shape of SECRET_SHAPES) out = out.replace(shape, "[REDACTED]");
  return out;
}

export function tailUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

// Reads a byte stream up to `maxReadBytes`, scrubbing secrets with an overlap
// window before trimming to a rolling `tailBytes` buffer so memory stays
// bounded even on huge logs and secrets across chunk or tail boundaries are
// still redacted.
export async function readScrubbedTail(
  body: ReadableStream<Uint8Array> | null,
  opts: { maxReadBytes: number; tailBytes: number; secrets: readonly string[] },
): Promise<string> {
  if (body === null || opts.tailBytes <= 0) {
    if (body !== null) await body.cancel().catch(() => {});
    return "";
  }
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const maxSecret = opts.secrets.reduce((m, s) => Math.max(m, s.length), 0);
  const overlap = Math.max(maxSecret - 1, 256);
  const tailChunks: Buffer[] = [];
  let tailLen = 0;
  const pushTail = (s: string) => {
    if (s.length === 0) return;
    const b = Buffer.from(s, "utf8");
    tailChunks.push(b);
    tailLen += b.length;
    while (tailChunks.length > 1 && tailLen - tailChunks[0]!.length >= opts.tailBytes) {
      tailLen -= tailChunks.shift()!.length;
    }
  };
  let pending = "";
  let swallow = false;
  let totalRead = 0;
  let truncated = false;
  const lineHoldMax = 64 * 1024;
  // Never slice between a UTF-16 high/low surrogate pair when flushing `pending`.
  const safeSlice = (s: string, idx: number): number => {
    if (idx > 0 && idx < s.length) {
      const code = s.charCodeAt(idx - 1);
      if (code >= 0xd800 && code <= 0xdbff) return idx - 1;
    }
    return idx;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let chunk = value;
      const remaining = opts.maxReadBytes - totalRead;
      const hitCap = chunk.byteLength > remaining;
      if (hitCap) chunk = chunk.subarray(0, remaining);
      totalRead += chunk.byteLength;
      pending += decoder.decode(chunk, { stream: !hitCap });
      if (swallow) {
        pending = pending.replace(/^[A-Za-z0-9._~+=-]+/, "");
        swallow = pending.length === 0;
      }
      if (hitCap) {
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      // Only scrub complete lines so a token split across chunks (e.g. a 40-char
      // ghs_ token or a long JWT) is never partially matched and truncated by a
      // shape regex before the rest of the line arrives. Also hold an unclosed
      // PEM private key block (up to 64 KiB) until its END line arrives.
      const pemRe = /-----BEGIN [A-Z ]*PRIVATE KEY-----(?![\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)/;
      const pemMatch = pemRe.exec(pending);
      if (pemMatch !== null && pending.length - pemMatch.index < lineHoldMax) {
        if (pemMatch.index > 0) {
          pushTail(scrubSecrets(pending.slice(0, pemMatch.index), opts.secrets));
          pending = pending.slice(pemMatch.index);
        }
      } else {
        const lastNl = pending.lastIndexOf("\n");
        if (lastNl !== -1) {
          pushTail(scrubSecrets(pending.slice(0, lastNl + 1), opts.secrets));
          pending = pending.slice(lastNl + 1);
        } else if (pending.length > lineHoldMax) {
          // Bound memory on pathological newline-free streams: back up to a
          // non-token character (space, =, ", :, etc.), however far back, so a
          // JWT or GitHub token crossing the boundary is never cut in half. If
          // that place falls inside a token the rule finds in the text read so
          // far, cut after that token. A token that has not ended where that
          // text ends goes out whole as [REDACTED] here, and what comes of it
          // later is dropped up to the first character no token has.
          const target = safeSlice(pending, pending.length - overlap);
          let cut = target;
          for (let i = target - 1; i >= 0; i--) {
            if (/[^A-Za-z0-9_.-]/.test(pending[i]!)) {
              cut = i + 1;
              break;
            }
          }
          for (const [start, end] of tokenPlaces(pending)) {
            if (start >= cut) break;
            if (end === pending.length) {
              cut = start;
              swallow = true;
            } else if (end > cut) cut = end;
          }
          pushTail(scrubSecrets(pending.slice(0, cut), opts.secrets) + (swallow ? "[REDACTED]" : ""));
          pending = swallow ? "" : pending.slice(cut);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  pending += decoder.decode();
  pushTail(scrubSecrets(pending, opts.secrets));
  if (truncated) pushTail("\n[CI log truncated at read limit]");
  const combined = Buffer.concat(tailChunks);
  if (combined.length <= opts.tailBytes) return combined.toString("utf8");
  let start = combined.length - opts.tailBytes;
  while (start < combined.length && (combined[start]! & 0xc0) === 0x80) start++;
  return combined.subarray(start).toString("utf8");
}

export interface PullRequests {
  // The number of the open PR from `branch`, opening one if there is none.
  findOrOpen(branch: string, title: string): Promise<number>;
  // Plain-text log of one Actions job (check-run id), if available.
  jobLog?(jobId: number, opts?: JobLogOptions): Promise<string>;
}

export class GitHubPulls implements PullRequests {
  private readonly api: string; // https://api.github.com
  private readonly repo: string;
  private readonly base: string;
  private readonly token: () => string;
  private readonly signal: AbortSignal; // the job's: no call is made, or finished, once the lease is lost
  private readonly timeoutMs: number;

  constructor(api: string, repo: string, base: string, token: () => string, signal: AbortSignal, timeoutMs: number) {
    this.api = api;
    this.repo = repo;
    this.base = base;
    this.token = token;
    this.signal = signal;
    this.timeoutMs = timeoutMs;
  }

  async findOrOpen(branch: string, title: string): Promise<number> {
    const owner = this.repo.split("/")[0]!;
    const head = encodeURIComponent(`${owner}:${branch}`);
    const open = await this.call("GET", `pulls?head=${head}&per_page=100`); // GitHub lists open PRs unless asked otherwise
    if (Array.isArray(open) && open.length > 0) return number(open[0]);
    return number(await this.call("POST", "pulls", { title, head: branch, base: this.base, body: "" }));
  }

  async jobLog(jobId: number, opts: JobLogOptions = {}): Promise<string> {
    const timeoutMs = opts.timeoutMs ?? CI_LOG_DEFAULT_TIMEOUT_MS;
    const maxReadBytes = opts.maxReadBytes ?? CI_LOG_READ_MAX_BYTES;
    const tailBytes = opts.tailBytes ?? 64 * 1024;
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const sig = AbortSignal.any([this.signal, ...(opts.signal ? [opts.signal] : []), timeoutSig]);
    const currentToken = this.token();
    const secrets = opts.secrets ? [...opts.secrets, currentToken] : [currentToken];
    const classify = (e: unknown): never => {
      if (e instanceof JobLogError) throw e;
      if (this.signal.aborted || opts.signal?.aborted) throw e;
      if (timeoutSig.aborted || (e instanceof DOMException && e.name === "TimeoutError")) {
        throw new JobLogError("timeout");
      }
      throw new JobLogError("unavailable");
    };
    try {
      const res = await fetch(`${this.api}/repos/${this.repo}/actions/jobs/${jobId}/logs`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${currentToken}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
        },
        redirect: "manual",
        signal: sig,
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location) throw new JobLogError("unavailable");
        // Reject malformed or non-HTTP(S) redirect targets without leaking the URL.
        let target: URL;
        try {
          target = new URL(location);
        } catch {
          throw new JobLogError("unavailable");
        }
        if (target.protocol !== "https:" && target.protocol !== "http:") {
          throw new JobLogError("unavailable");
        }
        // Follow the signed log URL without forwarding the GitHub token.
        const blob = await fetch(target.href, { signal: sig });
        if (!blob.ok) {
          await blob.body?.cancel().catch(() => {});
          throw new JobLogError("status", blob.status);
        }
        return await readScrubbedTail(blob.body, { maxReadBytes, tailBytes, secrets });
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new JobLogError("status", res.status);
      }
      return await readScrubbedTail(res.body, { maxReadBytes, tailBytes, secrets });
    } catch (e) {
      return classify(e);
    }
  }

  private async call(method: string, path: string, body?: object): Promise<unknown> {
    const res = await fetch(`${this.api}/repos/${this.repo}/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token()}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(scrubJson(body)) }), // public: every string scrubbed as the server's are
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(this.timeoutMs)]),
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status}`);
    return res.json();
  }
}

function number(pr: unknown): number {
  const n = (pr as { number?: unknown } | null)?.number;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) throw new Error("GitHub: a pull request without a number");
  return n;
}
