// Host git: exactly what each git is given, and how it ends when the remote
// refuses, stalls, redirects, or the lease is lost.

import type * as ChildProcess from "node:child_process";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { AUTHOR, Git, GIT_TIMEOUT_MS, GITHUB_TIMEOUT_MS, GitHubPulls } from "./git.ts";
import { GitHttp } from "./test/git-http.ts";
import { REPO, world } from "./test/world.ts";
import { tempDir } from "../core/test/temp.ts";

const spawned = vi.hoisted(() => [] as { cmd: string; args: readonly string[]; opts: object; pid: number | undefined }[]);
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcess>();
  return {
    ...real,
    spawn: (cmd: string, args: readonly string[], opts: ChildProcess.SpawnOptions) => {
      const child = real.spawn(cmd, args, opts);
      spawned.push({ cmd, args, opts, pid: child.pid });
      return child;
    },
  };
});

// The git processes the runner started: not the agent, not the test's git server.
const hostGits = () => spawned.filter((s) => s.cmd === "git" && s.args[0] !== "http-backend");

const T = 30_000;

test("each host git gets exactly this argv, environment and nothing else of the host's", async () => {
  const w = await world();
  const saved = { ...process.env };
  onTestFinished(() => void (process.env = saved));
  Object.assign(process.env, {
    XDG_CONFIG_HOME: w.dir, GIT_AUTHOR_EMAIL: "host@h.invalid", GIT_COMMITTER_EMAIL: "host@h.invalid",
    GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "1", HOME: w.dir,
  });
  w.grant("build", { write: { "x.txt": "x\n" } });
  spawned.length = 0;
  await w.run();
  const sha = w.result.pushed!;
  const url = `${w.gitHttp.url}/${REPO}.git`;
  expect(hostGits().map((s) => s.args)).toEqual([
    ["init", "-q", "--template="],
    ["remote", "add", "origin", url],
    ["fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*"],
    ["cat-file", "-e", `${w.main_sha}^{commit}`],
    ["rev-parse", "refs/remotes/origin/main^{commit}"],
    ["checkout", "-q", "--no-track", "-B", "factory/T12-1", w.main_sha],
    ["ls-files", "-z"],
    ["check-ignore", "--no-index", "-z", "--stdin"],
    ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    ["add", "-A"],
    ["commit", "-q", "-F", "-"],
    ["rev-parse", "HEAD"],
    ["push", "-q", "--force", "origin", `${sha}:refs/heads/factory/T12-1`],
  ]);
  const env = {
    PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: AUTHOR.name,
    GIT_AUTHOR_EMAIL: AUTHOR.email,
    GIT_COMMITTER_NAME: AUTHOR.name,
    GIT_COMMITTER_EMAIL: AUTHOR.email,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from("x-access-token:ghs_first").toString("base64")}`,
    GIT_CONFIG_KEY_1: "http.followRedirects",
    GIT_CONFIG_VALUE_1: "false",
  };
  const cwd = join(w.work, "job-40-91", "clone");
  for (const s of hostGits()) expect(s.opts, s.args.join(" ")).toStrictEqual({ cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
}, T);

function hostGit(dir: string, url: string, signal = new AbortController().signal, timeoutMs = 60_000): Git {
  return new Git(dir, { url, token: () => "ghs_refused", signal, timeoutMs });
}

test("a refused token fails at once instead of asking on a terminal", async () => {
  const w = await world();
  w.gitHttp.refuse = true;
  await expect(hostGit(join(w.dir, "clone"), `${w.gitHttp.url}/${REPO}.git`).clone()).rejects.toThrow(/terminal prompts disabled/);
}, T);

test("the clone's .git has no hooks: the machine's template directory is not copied in", async () => {
  const w = await world();
  const dir = join(w.dir, "clone");
  await hostGit(dir, `${w.gitHttp.url}/${REPO}.git`).clone();
  expect(existsSync(join(dir, ".git", "HEAD"))).toBe(true);
  expect(existsSync(join(dir, ".git", "hooks"))).toBe(false);
}, T);

test("a remote that redirects is not followed, so the token never reaches another server", async () => {
  const w = await world();
  const target = await new GitHttp(join(w.dir, "remote")).listen();
  onTestFinished(() => target.close());
  const redirect = createHttpServer((req, res) => {
    res.writeHead(301, { location: `${target.url.replace("127.0.0.1", "localhost")}${req.url}` });
    res.end();
  });
  await new Promise<void>((r) => redirect.listen(0, "127.0.0.1", r));
  onTestFinished(() => void redirect.close());
  const url = `http://127.0.0.1:${(redirect.address() as AddressInfo).port}/${REPO}.git`;
  await expect(hostGit(join(w.dir, "clone"), url).clone()).rejects.toThrow(/git fetch/);
  expect(target.requests).toEqual([]);
}, T);

test("a git asked for after the lease is lost never starts", async () => {
  const w = await world();
  const lost = new AbortController();
  lost.abort();
  spawned.length = 0;
  await expect(hostGit(join(w.dir, "clone"), await stalled(), lost.signal).run(["ls-remote", "origin"])).rejects.toThrow(/aborted/);
  expect(hostGits()).toEqual([]);
}, T);

test("a PR GitHub answers with is used only if its number is a whole number of at least 1", async () => {
  let number: unknown = 0;
  const github = createHttpServer((req, res) => {
    res.writeHead(req.method === "GET" ? 200 : 201, { "content-type": "application/json" });
    res.end(JSON.stringify(req.method === "GET" ? [] : { number }));
  });
  await new Promise<void>((r) => github.listen(0, "127.0.0.1", r));
  onTestFinished(() => void github.close());
  const pulls = new GitHubPulls(`http://127.0.0.1:${(github.address() as AddressInfo).port}`, REPO, "main", () => "ghs_t", new AbortController().signal, 60_000);
  for (number of [0, 1.5, "5", null]) await expect(pulls.findOrOpen("b", "t"), String(number)).rejects.toThrow(/without a number/);
  number = 5;
  expect(await pulls.findOrOpen("b", "t")).toBe(5);
});

test("a pull request's title is sent to GitHub scrubbed by the server's rule", async () => {
  const key = `sk-ant-${"a".repeat(24)}`;
  const posted: string[] = [];
  const github = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      if (req.method === "POST") posted.push(body);
      res.writeHead(req.method === "GET" ? 200 : 201, { "content-type": "application/json" });
      res.end(JSON.stringify(req.method === "GET" ? [] : { number: 5 }));
    });
  });
  await new Promise<void>((r) => github.listen(0, "127.0.0.1", r));
  onTestFinished(() => void github.close());
  const pulls = new GitHubPulls(`http://127.0.0.1:${(github.address() as AddressInfo).port}`, REPO, "main", () => "ghs_t", new AbortController().signal, 60_000);
  expect(await pulls.findOrOpen("b", `T1: Use ${key} here`)).toBe(5);
  expect(posted.map((b) => JSON.parse(b) as unknown)).toEqual([{ title: "T1: Use [redacted] here", head: "b", base: "main", body: "" }]);
});

// A server that accepts connections and never answers.
async function stalled(): Promise<string> {
  const sockets: Socket[] = [];
  const server = createServer((s) => void sockets.push(s));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  onTestFinished(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/${REPO}.git`;
}

test("git gets 10 minutes per command, and GitHub 30 s per call", () => {
  expect(GIT_TIMEOUT_MS).toBe(600_000);
  expect(GITHUB_TIMEOUT_MS).toBe(30_000);
});

test("a GitHub call that gets no answer is given up", async () => {
  const api = (await stalled()).replace(`/${REPO}.git`, "");
  await expect(new GitHubPulls(api, REPO, "main", () => "ghs_t", new AbortController().signal, 300).findOrOpen("b", "t")).rejects.toThrow(/aborted due to timeout/);
});

// Whether every live process of the group led by `pid` is gone.
async function groupGone(pid: number): Promise<boolean> {
  for (let i = 0; i < 500; i++) {
    const live = execFileSync("ps", ["-eo", "pgid=,stat="], { encoding: "utf8" }).split("\n")
      .map((l) => l.trim().split(/\s+/)).filter(([g, stat]) => Number(g) === pid && !stat!.startsWith("Z"));
    if (live.length === 0) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

test.each([
  ["the time runs out", /no answer in 500 ms/, (_: AbortController) => 500],
  ["the lease is lost", /aborted/, (c: AbortController) => (setTimeout(() => c.abort(), 500), 60_000)],
])("a stalled fetch is ended, with git's HTTP helper, when %s", async (_, reason, arm) => {
  const w = await world();
  const url = await stalled();
  const lost = new AbortController();
  const git = hostGit(join(w.dir, "clone"), url, lost.signal, arm(lost));
  spawned.length = 0;
  await expect(git.clone()).rejects.toThrow(reason);
  const fetch = hostGits().find((s) => s.args[0] === "fetch")!;
  expect(await groupGone(fetch.pid!)).toBe(true);
}, T);

test("a git whose output passes 64 MiB is ended", async () => {
  const w = await world();
  const dir = join(w.dir, "big");
  execFileSync("git", ["init", "-q", dir]);
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: Buffer.alloc((64 << 20) + 1, 0x61), encoding: "utf8" }).trim();
  await expect(hostGit(dir, "unused").run(["cat-file", "blob", blob])).rejects.toThrow(/more than 67108864 bytes of output/);
}, T);

test("stderr counts toward the 64 MiB", async () => {
  const w = await world();
  const dir = join(w.dir, "big");
  execFileSync("git", ["init", "-q", dir]);
  // One error line on stderr for each path that matches nothing.
  const paths = Array.from({ length: 23_000 }, (_, i) => `${"p".repeat(3000)}${i}\n`).join("");
  await expect(hostGit(dir, "unused").run(["checkout", "--pathspec-from-file=-"], paths)).rejects.toThrow(/more than 67108864 bytes of output/);
}, T);

// The group id of a git that has ended may belong to another process by now.
test("no git's group is killed after the git has ended: not by its timer, nor by a later lease loss", async () => {
  const w = await world();
  const kill = vi.spyOn(process, "kill");
  onTestFinished(() => kill.mockRestore());
  const lost = new AbortController();
  spawned.length = 0;
  await hostGit(w.dir, "unused", lost.signal, 100).run(["--version"]);
  const pid = hostGits()[0]!.pid!;
  await new Promise((r) => setTimeout(r, 300));
  lost.abort();
  expect(kill.mock.calls.filter(([p]) => p === -pid)).toEqual([]);
}, T);

test("a CI log asked for with no signal of its own is given up when the job's lease is lost", async () => {
  const sockets: Socket[] = [];
  const silent = createServer((s) => void sockets.push(s));
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
  onTestFinished(() => {
    for (const s of sockets) s.destroy();
    silent.close();
  });
  const lost = new AbortController();
  const pulls = new GitHubPulls(`http://127.0.0.1:${(silent.address() as AddressInfo).port}`, REPO, "main", () => "ghs_t", lost.signal, 60_000);
  setTimeout(() => lost.abort(), 200);
  await expect(pulls.jobLog(1, { timeoutMs: 60_000 })).rejects.toThrow(/abort/);
}, T);

test("a CI log redirect to a data: URL is not followed, so it cannot supply the log text", async () => {
  const github = createHttpServer((_req, res) => {
    res.writeHead(302, { location: "data:text/plain,hello" });
    res.end();
  });
  await new Promise<void>((r) => github.listen(0, "127.0.0.1", r));
  onTestFinished(() => void github.close());
  const pulls = new GitHubPulls(`http://127.0.0.1:${(github.address() as AddressInfo).port}`, REPO, "main", () => "ghs_x", new AbortController().signal, 5_000);
  await expect(pulls.jobLog(1)).rejects.toMatchObject({ reason: "unavailable" });
});

test("GitHub is not called, or not answered, once the lease is lost", async () => {
  const seen: string[] = [];
  const lost = new AbortController();
  const github = createHttpServer((req, res) => {
    seen.push(req.method!);
    lost.abort(); // the loss comes while the lookup is out
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  await new Promise<void>((r) => github.listen(0, "127.0.0.1", r));
  onTestFinished(() => void github.close());
  const pulls = new GitHubPulls(`http://127.0.0.1:${(github.address() as AddressInfo).port}`, REPO, "main", () => "ghs_t", lost.signal, 60_000);
  await expect(pulls.findOrOpen("b", "t")).rejects.toThrow(/abort/);
  await expect(pulls.findOrOpen("b", "t")).rejects.toThrow(/abort/);
  expect(seen).toEqual(["GET"]);
});

// The test git server itself (issue #109): a backend that ignores its input,
// never starts, or fails silently, each answered as a visible failure.
describe("the test git server", () => {
  const post = (url: string, bytes: number) =>
    fetch(`${url}/r.git/git-upload-pack`, { method: "POST", headers: { "content-type": "application/x-git-upload-pack-request" }, body: Buffer.alloc(bytes) });
  const serve = async (backend: string[]) => {
    const server = await new GitHttp(tempDir("git-http-"), backend).listen();
    onTestFinished(() => server.close());
    return server;
  };

  test("a backend that exits without reading its 8 MiB input: no unhandled error, and the request fails", async () => {
    const res = await post((await serve(["sh", "-c", "exit 3"])).url, 8 << 20);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("the backend exited 3 with no output");
  });

  test("a backend that fails to start: the request fails", async () => {
    const res = await post((await serve(["/nonexistent/http-backend"])).url, 10);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("the backend did not start");
  });

  test("a backend that reads its input and exits non-zero with no output: the request fails", async () => {
    const res = await post((await serve(["sh", "-c", "cat >/dev/null; exit 1"])).url, 10);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("the backend exited 1 with no output");
  });

  test("a backend that answers and exits non-zero is answered from what it wrote, as before", async () => {
    const res = await post((await serve(["sh", "-c", "printf 'Status: 404 Not Found\\r\\n\\r\\ngone'; exit 1"])).url, 10);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("gone");
  });
});
