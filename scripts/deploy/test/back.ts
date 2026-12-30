import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerId } from "../../../core/types.ts";
import { RECOVERY, type RecoveryStatus } from "../../../server/recovery.ts";
import { OWNER_TOKEN } from "../../../server/test/access.ts";
import { MemoryBucket } from "../../../server/test/bucket.ts";
import { Platform } from "../../../server/test/platform.ts";
import { pointOf, writePoint } from "../point.ts";
import { serve, type Served } from "./serve.ts";

export const OLD = "a".repeat(40);
export const NEW = "b".repeat(40);
export const PHRASE = "go back to commit aaaaaaa";
export const DEAD = "the Worker is dead, go back to commit aaaaaaa";
export const INSTALL = "scripts/runner-service/install.sh";
export const WRANGLER = ["--yes", "wrangler@4.116.0", "deploy", "--var", `BUILD_COMMIT:${OLD}`];
const DEPLOY = new URL("../deploy.sh", import.meta.url).pathname;
export const HEADERS = { authorization: `Bearer ${OWNER_TOKEN}`, "content-type": "application/json" };
// A wait a test sees met has room, below the 240 seconds of the run; one it sees run out leaves time for the reads before its end.
export const WAIT_S = "200";
export const RUNS_OUT_S = "3";

interface Command {
  tool: string;
  args: string[];
  cwd: string;
  failed?: true; // an install that `noInstall` failed
}

export class Back {
  readonly dir = mkdtempSync(join(tmpdir(), "rollback-test-"));
  readonly points = join(this.dir, "points");
  readonly file = join(this.points, "2026-07-20T00-00-00Z-aaaaaaa.json");
  readonly bucket = new MemoryBucket();
  readonly platform = new Platform({ commit: OLD }, this.bucket);
  readonly requests: string[] = [];
  readonly arrivals: Command[][] = [];
  readonly launchd = join(this.dir, "LaunchDaemons");
  private readonly log = join(this.dir, "commands");
  private readonly lookupLog = join(this.dir, "lookups");
  private readonly sudoV = join(this.dir, "passwords");
  private readonly token = join(this.dir, "owner-token");
  private readonly stub = join(this.dir, "stub");
  served?: Served;
  private key = 0;
  private seenDeploys = 0;
  private pendingReads = 0;
  private commit = OLD;
  private readonly newer = new Set<string>();
  private readonly installed = new Map<string, string>();
  arrive = true;
  arrivalDelay = 0;
  fail = false;
  missing = false;
  keep = false; // `git worktree remove` fails
  noInstall: string | undefined; // the installer's arguments, joined by spaces, that fail
  dead = false; // the newer Worker answers a 500 until the older one is there
  sudoMs = 0; // how long a password and an install take
  merged: string[] | null = []; // the titles `git log` gives of main, or null: it fails
  after?: ((request: Request, response: Response) => void | Promise<void>) | undefined;

  async start(newer = false, before?: (b: Back) => void | Promise<void>): Promise<void> {
    writeFileSync(this.token, OWNER_TOKEN, { mode: 0o600 });
    mkdirSync(this.launchd);
    writeFileSync(this.stub, `#!/usr/bin/env node
const { appendFileSync, mkdirSync, rmSync } = require("node:fs");
const { basename } = require("node:path");
const tool = basename(process.argv[1]);
const args = process.argv.slice(2);
const version = "00000000-0000-0000-0000-000000000001";
if (tool === "npx" && (args[2] === "deployments" || args[2] === "versions")) appendFileSync(process.env.BACK_LOOKUPS, args[2] + "\\n");
if (tool === "npx" && args.slice(2).join(" ") === "deployments status --json") {
  console.log(JSON.stringify({ versions: [{ version_id: version, percentage: 100 }] }));
  process.exit(0);
}
if (tool === "npx" && args.slice(2).join(" ") === "versions view " + version + " --json") {
  const commit = process.env.BACK_DEPLOYED_COMMIT;
  const bindings = commit ? [{ type: "plain_text", name: "BUILD_COMMIT", text: commit }] : [];
  console.log(JSON.stringify({ resources: { bindings } }));
  process.exit(0);
}
const wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.BACK_SUDO_MS));
if (tool === "sudo" && args.join(" ") === "-v") {
  appendFileSync(process.env.BACK_PASSWORDS, "-v\\n");
  wait();
  process.exit(0);
}
const failed = tool === "sudo" && args.join(" ") === process.env.BACK_NO_INSTALL;
appendFileSync(process.env.BACK_LOG, JSON.stringify({ tool, args, cwd: process.cwd(), ...(failed ? { failed } : {}) }) + "\\n");
if (tool === "sudo") wait();
if (failed) process.exit(1);
if (tool === "git" && args[0] === "log") {
  const titles = JSON.parse(process.env.BACK_MERGED);
  if (titles === null) process.exit(1);
  console.log(titles.join("\\n"));
  process.exit(0);
}
if (tool === "git" && args[0] === "cat-file") process.exit(Number(process.env.BACK_MISSING));
if (tool === "git" && args[0] === "worktree" && args[1] === "add") mkdirSync(args[3]);
if (tool === "git" && args[0] === "worktree" && args[1] === "remove") {
  if (process.env.BACK_KEEP === "1") process.exit(1);
  rmSync(args.at(-1), { recursive: true });
}
if (tool === "npx") process.exit(Number(process.env.BACK_FAIL));
`, { mode: 0o700 });
    for (const name of ["git", "npx", "sudo"]) symlinkSync(this.stub, join(this.dir, name));
    await this.post("/factory/halt");
    await before?.(this);
    await this.rolloutTo(NEW, newer, this.file);
    this.served = await serve(this.platform, async (request, answer) => {
      if (new URL(request.url).pathname === "/factory" && answer.ok) {
        const commands = this.commands;
        for (const cmd of commands.filter((c) => c.tool === "sudo" && !c.failed)) {
          const name = this.installed.get(cmd.args.join(" "));
          const commit = commands.find((c) => c.tool === "git" && c.args[1] === "add" && c.args[3] === cmd.cwd)?.args[4];
          if (name !== undefined && commit !== undefined) this.report(name, commit);
        }
      }
      await this.after?.(request, answer);
    }, (request) => {
      this.platform.clock.advance(1);
      const path = new URL(request.url).pathname;
      this.requests.push(`${request.method} ${path}`);
      const commands = this.commands;
      const deploys = commands.filter((c) => c.tool === "npx");
      if (deploys.length > this.seenDeploys) {
        this.seenDeploys = deploys.length;
        this.pendingReads = this.arrive && !this.fail ? this.arrivalDelay + 1 : 0;
      }
      if ((path === RECOVERY || this.arrivalDelay === 0) && this.pendingReads > 0 && --this.pendingReads === 0) {
        this.arrivals.push(commands);
        const commit = deploys.at(-1)!.args.find((a) => a.startsWith("BUILD_COMMIT:"))!.slice("BUILD_COMMIT:".length);
        this.deploy(commit);
      }
      if (this.dead && this.commit !== OLD) return new Response("internal error", { status: 500 });
    });
  }

  async rolloutTo(commit: string, newer: boolean, file: string): Promise<void> {
    const point = pointOf(await this.status(), commit);
    if (typeof point === "string") throw new Error(point);
    writePoint(file, point);
    if (newer) this.newer.add(commit);
    this.deploy(commit);
    await this.status();
  }

  private deploy(commit: string): void {
    this.commit = commit;
    this.platform.deploy({ commit, newer: this.newer.has(commit) });
  }

  get commands(): Command[] {
    return existsSync(this.log) ? readFileSync(this.log, "utf8").split("\n").slice(0, -1).map((s) => JSON.parse(s) as Command) : [];
  }

  // What Wrangler was asked (`deployments`, `versions`), apart from `commands`, which counts each `npx` as a deploy.
  get lookups(): string[] {
    return existsSync(this.lookupLog) ? readFileSync(this.lookupLog, "utf8").split("\n").slice(0, -1) : [];
  }

  // How often `sudo -v` ran.
  get passwords(): number {
    return existsSync(this.sudoV) ? readFileSync(this.sudoV, "utf8").trimEnd().split("\n").length : 0;
  }

  async close(): Promise<void> {
    await this.served?.close();
    this.platform.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  async post(path: string, body: unknown = {}, method = "POST"): Promise<void> {
    const r = await this.platform.fetch(new Request(`http://factory${path}`, {
      method, headers: { ...HEADERS, "idempotency-key": `back-${++this.key}` }, body: JSON.stringify(body),
    }));
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  }

  async status(): Promise<RecoveryStatus> {
    const response = await this.platform.fetch(new Request(`http://factory${RECOVERY}`, { headers: HEADERS }));
    if (!response.ok) throw new Error(`GET ${RECOVERY}: ${response.status}`);
    return await response.json() as RecoveryStatus;
  }

  report(name: string, commit = OLD): void {
    const id = this.platform.rows("SELECT id FROM runners WHERE name = ?", name)[0]?.id as RunnerId | undefined;
    if (id === undefined) throw new Error(`no runner ${name}`);
    this.platform.clock.advance(1);
    this.platform.running()!.seen(id, commit);
  }

  async runner(name: string, options: { flags?: string[]; can?: string[]; disabled?: boolean } = {}): Promise<void> {
    await this.post("/runners", { name, token_hash: String(this.key + 1).padStart(64, "0"), ...(options.can ? { can: options.can } : {}) });
    if (options.flags !== undefined) {
      const [flag, arg] = options.flags;
      if (flag === undefined) writeFileSync(join(this.launchd, "com.agentboard2.runner.plist"), "");
      if (flag === "--devin") writeFileSync(join(this.launchd, "com.agentboard2.devin.plist"), "");
      if (flag === "--name") writeFileSync(join(this.launchd, `com.agentboard2.runner-${arg}.plist`), "");
      this.installed.set([INSTALL, ...options.flags].join(" "), name);
    }
    this.report(name, NEW);
    if (options.disabled) {
      const id = this.platform.rows("SELECT id FROM runners WHERE name = ?", name)[0]!.id;
      await this.post(`/runners/${id}`, {}, "DELETE");
    }
  }

  // `typed`: given the output since the last line it typed, the line to type now, or null. Without it, `input` is
  // typed at once, or at a terminal at the prompt.
  async run({ args = [], terminal = false, input = PHRASE, env = {}, typed }: {
    args?: string[]; terminal?: boolean; input?: string | null; env?: Record<string, string>; typed?: (out: string) => string | null;
  } = {}): Promise<{ status: number | null; out: string; err: string }> {
    const argv = ["bash", DEPLOY, "rollback", ...args];
    const [command, commandArgs] = terminal
      ? ["script", ["-qefc", `exec ${argv.map((s) => "'" + s.replaceAll("'", "'\\''") + "'").join(" ")}`, "/dev/null"]] as const
      : [argv[0]!, argv.slice(1)] as const;
    const child = spawn(command, commandArgs, {
      env: {
        ...process.env, PATH: `${this.dir}:${process.env.PATH}`, HOME: this.dir, TMPDIR: this.dir,
        BACK_LOG: this.log, BACK_LOOKUPS: this.lookupLog, BACK_FAIL: String(Number(this.fail)), BACK_MISSING: String(Number(this.missing)),
        BACK_DEPLOYED_COMMIT: this.commit,
        BACK_KEEP: String(Number(this.keep)), BACK_NO_INSTALL: this.noInstall ?? "",
        BACK_PASSWORDS: this.sudoV, BACK_MERGED: JSON.stringify(this.merged), BACK_SUDO_MS: String(this.sudoMs),
        FACTORY_URL: this.served!.url, FACTORY_TOKEN_FILE: this.token, FACTORY_RECOVERY_DIR: this.points,
        DEPLOY_WAIT_S: WAIT_S, ROLLOUT_POLL_S: "0.025", ROLLOUT_RUNNER_WAIT_S: WAIT_S,
        ROLLOUT_DEVIN_PLIST: join(this.launchd, "com.agentboard2.devin.plist"), ROLLOUT_LAUNCHD_DIR: this.launchd,
        ROLLBACK_DEAD_S: "0.1", ROLLBACK_LEASE_S: WAIT_S, ROLLBACK_DATABASE_S: WAIT_S, ROLLBACK_RUNNER_S: RUNS_OUT_S, ...env,
      },
      timeout: 240_000,
    });
    let out = "", err = "", since = 0;
    const type = typed ?? (terminal ? (o: string) => o.includes("to confirm:") ? input ?? "" : null : undefined);
    child.stdout.on("data", (d) => {
      out += String(d);
      const line = type?.(out.slice(since));
      if (line !== null && line !== undefined) {
        since = out.length;
        child.stdin.write(`${line}\n`);
      }
    });
    child.stderr.on("data", (d) => { err += String(d); });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") throw error;
    });
    if (!terminal && typed === undefined) child.stdin.end(input === null ? undefined : `${input}\n`);
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return { status, out: out.replaceAll("\r\n", "\n"), err };
  }
}
