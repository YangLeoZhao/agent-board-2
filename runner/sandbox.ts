// The sandbox a job's agent runs in. The host moves file contents in and out
// and starts processes inside; it never runs anything the sandbox wrote.
// `LocalSandbox` is a plain directory and subprocess on the host, for tests:
// it isolates nothing, so it refuses to start unless RUNNER_UNSAFE_LOCAL=1.

import { spawn } from "node:child_process";
import { constants as C } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readlink, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";

// Which paths to copy, relative to the copy's root with `/` separators.
export type Keep = ((rel: string) => boolean) & {
  // Path components the filter rejects wherever they occur. A sandbox may
  // leave them out at the source, so they never cross its boundary; it
  // still asks the filter about every entry that does.
  readonly prune?: readonly string[];
};

export interface ExecResult {
  code: number | null; // null when killed by a signal
  timedOut: boolean;
  stdout: string; // the last STDOUT_KEEP bytes
}

export interface ExecOptions {
  cwd: string;
  env: Record<string, string>; // the whole environment: nothing is inherited
  timeoutMs: number;
}

export interface Sandbox {
  readonly work: string; // the tree, a path inside the sandbox
  readonly job: string; // the job's files: `${work}/../job`
  readonly path: string; // a plain PATH inside the sandbox
  readonly home: string; // an empty HOME inside the sandbox
  // These three reject once destroy has begun: a lost lease starts nothing more.
  copyIn(from: string, to: string, keep: Keep): Promise<void>;
  exec(argv: readonly string[], opts: ExecOptions): Promise<ExecResult>;
  // `max`: the most bytes `from`, one file, may hold. A sandbox may bound
  // what it reads by it; the caller still checks what arrives.
  copyOut(from: string, to: string, keep: Keep, max?: number): Promise<void>;
  // Kills every process left running inside, keeping the files: nothing a
  // session started outlives it into the next command (account.ts's probe).
  stop(): Promise<void>;
  // Kills every process and removes everything. Safe to call twice.
  destroy(): Promise<void>;
}

export interface Sandboxes {
  create(): Promise<Sandbox>;
}

export const STDOUT_KEEP = 4 << 20;

// Copies `from` to `to` without following a symlink on either side: a link is
// copied as a link, a FIFO or device is skipped, and a write into an existing
// link fails. Existing directories under `to` are merged into.
export async function copyTree(from: string, to: string, keep: Keep, rel = ""): Promise<void> {
  const st = await lstat(from);
  if (st.isSymbolicLink()) return symlink(await readlink(from), to);
  if (st.isFile()) {
    const flags = C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW;
    const src = await open(from, C.O_RDONLY | C.O_NOFOLLOW);
    try {
      const dst = await open(to, flags, st.mode & 0o111 ? 0o755 : 0o644);
      try {
        await dst.writeFile(await src.readFile());
      } finally {
        await dst.close();
      }
    } finally {
      await src.close();
    }
    return;
  }
  if (!st.isDirectory()) return;
  await mkdir(to).catch(async (e: NodeJS.ErrnoException) => {
    if (e.code !== "EEXIST" || !(await lstat(to)).isDirectory()) throw e;
  });
  for (const name of (await readdir(from)).sort()) {
    const r = rel === "" ? name : `${rel}/${name}`;
    if (keep(r)) await copyTree(join(from, name), join(to, name), keep, r);
  }
}

export class LocalSandboxes implements Sandboxes {
  private readonly base: string;

  constructor(base: string, env: Readonly<Record<string, string | undefined>>) {
    this.base = base;
    if (env["RUNNER_UNSAFE_LOCAL"] !== "1") {
      throw new Error("LocalSandbox runs the agent on the host with no isolation: set RUNNER_UNSAFE_LOCAL=1 to allow it");
    }
  }

  async create(): Promise<Sandbox> {
    await mkdir(this.base, { recursive: true });
    const root = await mkdtemp(join(this.base, "sandbox-"));
    for (const d of ["work", "job", "home"]) await mkdir(join(root, d));
    return new LocalSandbox(root);
  }
}

class LocalSandbox implements Sandbox {
  readonly work: string;
  readonly job: string;
  readonly home: string;
  readonly path = [dirname(process.execPath), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"].join(":");
  private readonly groups = new Set<number>();
  private destroyed = false;

  private readonly root: string;

  constructor(root: string) {
    this.root = root;
    this.work = join(root, "work");
    this.job = join(root, "job");
    this.home = join(root, "home");
  }

  copyIn(from: string, to: string, keep: Keep): Promise<void> {
    return this.destroyed ? Promise.reject(new Error("sandbox destroyed")) : copyTree(from, to, keep);
  }

  copyOut(from: string, to: string, keep: Keep): Promise<void> {
    return this.destroyed ? Promise.reject(new Error("sandbox destroyed")) : copyTree(from, to, keep);
  }

  exec(argv: readonly string[], opts: ExecOptions): Promise<ExecResult> {
    if (this.destroyed) return Promise.reject(new Error("sandbox destroyed"));
    const [cmd, ...args] = argv;
    if (cmd === undefined) return Promise.reject(new Error("empty command"));
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ["ignore", "pipe", "ignore"] });
      const pid = child.pid;
      if (pid !== undefined) this.groups.add(pid);
      let out = Buffer.alloc(0);
      let timedOut = false;
      child.stdout.on("data", (b: Buffer) => {
        out = Buffer.concat([out, b]);
        if (out.length > STDOUT_KEEP) out = out.subarray(out.length - STDOUT_KEEP);
      });
      const timer = setTimeout(() => {
        timedOut = true;
        if (pid !== undefined) killGroup(pid);
      }, opts.timeoutMs);
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (pid !== undefined) {
          killGroup(pid); // whatever the agent left running in its group
          this.groups.delete(pid);
        }
        resolve({ code, timedOut, stdout: out.toString("utf8") });
      });
    });
  }

  // The agent's groups, and on Linux any process working inside the sandbox
  // that left them (setsid). The local sandbox isolates nothing: this is for
  // tests, which run it on Linux.
  async stop(): Promise<void> {
    if (this.destroyed) throw new Error("sandbox destroyed");
    for (const pid of this.groups) killGroup(pid);
    for (let round = 0; round < 50; round++) {
      const left = await insideProcs(this.root);
      if (left.length === 0) return;
      for (const pid of left) killPid(pid);
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("processes in the sandbox would not die");
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    for (const pid of this.groups) killGroup(pid);
    await rm(this.root, { recursive: true, force: true });
  }
}

// Processes whose working directory is under `root`, from /proc (none elsewhere).
async function insideProcs(root: string): Promise<number[]> {
  const entries = await readdir("/proc").catch(() => [] as string[]);
  const found: number[] = [];
  for (const e of entries) {
    if (!/^\d+$/.test(e) || Number(e) === process.pid) continue;
    const cwd = await readlink(`/proc/${e}/cwd`).catch(() => "");
    if (cwd === root || cwd.startsWith(`${root}/`)) found.push(Number(e));
  }
  return found;
}

function killPid(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // the group has already exited
  }
}
