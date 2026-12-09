// Git's smart HTTP protocol for the runner's tests: `git http-backend` behind
// a local server that records each request's URL and Authorization header.
// With `refuse`, every request is answered 401 and never reaches git. A
// backend that fails to start, or exits non-zero with no output, is answered
// 500, so the client sees the failure.

import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export class GitHttp {
  readonly requests: { url: string; auth: string }[] = [];
  refuse = false;
  url = "";
  private readonly root: string;
  private readonly server: Server;
  private readonly backend: readonly string[];

  // `backend` is the CGI program; only the helper's own tests replace it.
  constructor(root: string, backend: readonly string[] = ["git", "http-backend"]) {
    this.root = root;
    this.backend = backend;
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async listen(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.server.unref();
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((r) => this.server.close(() => r()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    this.requests.push({ url: req.url ?? "", auth: req.headers.authorization ?? "" });
    if (this.refuse) {
      res.writeHead(401, { "www-authenticate": "Basic realm=\"test\"" });
      return void res.end();
    }
    const url = new URL(req.url ?? "/", this.url);
    const cgi = spawn(this.backend[0]!, this.backend.slice(1), {
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        GIT_PROJECT_ROOT: this.root,
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        // GitHub serves a commit by its id after a force-push has left it on no branch.
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "uploadpack.allowAnySHA1InWant",
        GIT_CONFIG_VALUE_0: "true",
        REMOTE_USER: "x-access-token", // lets http-backend accept a push
        REQUEST_METHOD: req.method ?? "GET",
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        ...(req.headers["content-encoding"] === undefined ? {} : { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] }),
        ...(req.headers["git-protocol"] === undefined ? {} : { GIT_PROTOCOL: String(req.headers["git-protocol"]) }),
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    // The exit code, or null if the backend never started.
    const exited = new Promise<number | null>((done) => {
      cgi.on("error", () => done(null));
      cgi.on("close", (code) => done(code));
    });
    // Only the write: the backend may answer and exit before it reads the body.
    cgi.stdin.on("error", () => {});
    cgi.stdin.end(Buffer.concat(chunks));
    const out: Buffer[] = [];
    for await (const c of cgi.stdout) out.push(c as Buffer);
    const all = Buffer.concat(out);
    const code = await exited;
    if (code !== 0 && all.length === 0) {
      res.writeHead(500);
      return void res.end(code === null ? "the backend did not start" : `the backend exited ${code} with no output`);
    }
    const split = all.indexOf("\r\n\r\n");
    const head = all.subarray(0, split).toString("latin1").split("\r\n");
    let status = 200;
    const headers: Record<string, string> = {};
    for (const line of head) {
      const i = line.indexOf(":");
      const [k, v] = [line.slice(0, i).trim(), line.slice(i + 1).trim()];
      if (k.toLowerCase() === "status") status = Number.parseInt(v, 10);
      else headers[k] = v;
    }
    res.writeHead(status, headers);
    res.end(all.subarray(split + 4));
  }
}
