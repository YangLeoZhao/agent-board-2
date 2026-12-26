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
  // Exact relative paths (e.g. "node_modules", "sub/dist") to omit at the
  // source without matching the same name elsewhere in the tree.
  readonly prunePaths?: readonly string[];
};

export interface DirEntry {
  readonly path: string; // relative path with `/` separators
  readonly dir: boolean; // true only for a real directory, never a symlink
}

export function isSafeRelPath(rel: string): boolean {
  if (rel === "" || rel.startsWith("/") || rel.endsWith("/") || rel.includes("\0")) return false;
  return rel.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

export interface ExecResult {
  code: number | null; // null when killed by a signal
  timedOut: boolean;
  stdout: string; // the last STDOUT_KEEP bytes
}

export interface ExecOptions {
  cwd: string;
  env: Record<string, string>; // the whole environment: nothing is inherited
  timeoutMs: number;
  onStdout?: (chunk: Buffer) => void;
}

export interface Sandbox {
  readonly work: string; // the tree, a path inside the sandbox
  readonly job: string; // the job's files: `${work}/../job`
  readonly path: string; // a plain PATH inside the sandbox
  readonly home: string; // an empty HOME inside the sandbox
  // Variables naming where the sandbox's image keeps a tool (TLA2TOOLS).
  // They never replace one of the runner's own (agentEnv).
  readonly env?: Readonly<Record<string, string>>;
  // These three reject once destroy has begun: a lost lease starts nothing more.
  copyIn(from: string, to: string, keep: Keep): Promise<void>;
  exec(argv: readonly string[], opts: ExecOptions): Promise<ExecResult>;
  // `max`: the most bytes `from`, one file, may hold. A sandbox may bound
  // what it reads by it; the caller still checks what arrives.
  copyOut(from: string, to: string, keep: Keep, max?: number): Promise<void>;
  // Lists direct entries of each relative directory in `dirs` ("" for `root`)
  // without following symlinks, so the host can decide which paths to prune
  // before copyOut.
  listDirs?(root: string, dirs: readonly string[]): Promise<DirEntry[]>;
  // Kills every process and removes everything. Safe to call twice.
  destroy(): Promise<void>;
}

export interface Sandboxes {
  // `signal` ends a start under way: nothing is left behind, and it rejects. One that
  // starts at once may ignore it, so the caller looks at the signal when it has the sandbox.
  create(signal?: AbortSignal): Promise<Sandbox>;
}

export const STDOUT_KEEP = 4 << 20;

// Keeps the last `limit` bytes of a process's stdout. When trimming cuts
// inside a line (the byte immediately before the retained window is not `\n`),
// finish() drops that cut first line (up to and including the first `\n`) so
// no downstream reader sees a partial line or partial encoded token.
export class StdoutTail {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  private cutFirstLine = false;
  private readonly limit: number;

  constructor(limit: number = STDOUT_KEEP) {
    this.limit = limit;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    if (this.bytes > this.limit) {
      let lastDropped = -1;
      while (this.chunks.length > 1 && this.bytes - this.chunks[0]!.length >= this.limit) {
        const dropped = this.chunks.shift()!;
        this.bytes -= dropped.length;
        lastDropped = dropped[dropped.length - 1]!;
      }
      if (this.bytes > this.limit) {
        const excess = this.bytes - this.limit;
        lastDropped = this.chunks[0]![excess - 1]!;
        this.chunks[0] = this.chunks[0]!.subarray(excess);
        this.bytes = this.limit;
      }
      this.cutFirstLine = lastDropped !== 0x0a;
    }
  }

  finish(): string {
    const buf = Buffer.concat(this.chunks, this.bytes);
    if (!this.cutFirstLine) return buf.toString("utf8");
    const nl = buf.indexOf(0x0a);
    return nl === -1 ? "" : buf.subarray(nl + 1).toString("utf8");
  }
}

export const rootIsLink = () => Object.assign(new Error("copy: the root is a link"), { code: "ENOTDIR" });

// A path that ends in `/`, `/.` or `/..` names what a link points at, so no look at it sees the link.
export function refuseTrailingSlash(from: string): void {
  if (/\/\.{0,2}$/.test(from)) throw new Error("copy: the root ends in a slash");
}

// Copies `from` to `to` without following a symlink on either side: a link is
// copied as a link (refused at the root), a FIFO or device is skipped, and a
// write into an existing link fails. Existing directories under `to` are merged into.
export async function copyTree(from: string, to: string, keep: Keep, rel = ""): Promise<void> {
  if (rel === "") refuseTrailingSlash(from);
  const st = await lstat(from);
  if (st.isSymbolicLink()) {
    if (rel === "") throw rootIsLink();
    return symlink(await readlink(from), to);
  }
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

  async listDirs(root: string, dirs: readonly string[]): Promise<DirEntry[]> {
    if (this.destroyed) throw new Error("sandbox destroyed");
    const out: DirEntry[] = [];
    for (const d of dirs) {
      if (d !== "" && !isSafeRelPath(d)) throw new Error(`listDirs: unsafe path ${JSON.stringify(d)}`);
      const full = d === "" ? root : join(root, d);
      let entries;
      try {
        entries = await readdir(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const rel = d === "" ? e.name : `${d}/${e.name}`;
        if (!isSafeRelPath(rel)) continue;
        out.push({ path: rel, dir: e.isDirectory() });
      }
    }
    return out;
  }

  exec(argv: readonly string[], opts: ExecOptions): Promise<ExecResult> {
    if (this.destroyed) return Promise.reject(new Error("sandbox destroyed"));
    const [cmd, ...args] = argv;
    if (cmd === undefined) return Promise.reject(new Error("empty command"));
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ["ignore", "pipe", "ignore"] });
      const pid = child.pid;
      if (pid !== undefined) this.groups.add(pid);
      const out = new StdoutTail();
      let timedOut = false;
      child.stdout.on("data", (b: Buffer) => {
        opts.onStdout?.(b);
        out.push(b);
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
        resolve({ code, timedOut, stdout: out.finish() });
      });
    });
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    for (const pid of this.groups) killGroup(pid);
    await rm(this.root, { recursive: true, force: true });
  }
}

export function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // the group has already exited
  }
}
