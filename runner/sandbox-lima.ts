// The Lima sandbox: one virtual machine per job on Leo's Mac, from the
// prepared image built by runner/lima/build-image. This is the sandbox the
// design's section 9.1 describes; LocalSandbox in sandbox.ts is the test
// stand-in that isolates nothing.
//
// Trust boundary: the host talks to the guest only through limactl and ssh.
// Nothing is mounted, so no host path exists inside. Files move as tar
// archives over ssh (runner/tar.ts on this side, GNU tar in the guest), and
// the host never reads the guest's .git. Every process the job runs is the
// guest user `agent`: no sudo, a locked password, the runner's ssh key as
// its only way in. That key, sshd's settings for the user, and its login
// shell are root's (runner/lima/sshd-agent.conf), so a session cannot
// change what a later ssh command from the host runs (issue #118), and no
// process of the session outlives its exec (END_SESSION). The network rule
// is root's, set by a systemd unit baked into the image before sshd starts
// (runner/lima/factory-net.sh); create() still checks the OUTPUT policy is
// DROP before it hands the sandbox out, so a machine whose fence did not
// come up is never used.

import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { lstat, mkdir, open, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { cpus, freemem, homedir, loadavg, totalmem, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { Readable, Writable } from "node:stream";
import { scrubSecrets } from "./git.ts";
import { isSafeRelPath, killGroup, refuseTrailingSlash, rootIsLink, StdoutTail, type DirEntry, type ExecOptions, type ExecResult, type Keep, type Sandbox, type Sandboxes } from "./sandbox.ts";
import { listTree, MAX_DATA, packTar, unpackTar, writeTree, type TarEntry } from "./tar.ts";
import { sleep } from "./timers.ts";

export const AGENT = "agent";
export const GUEST_WORK = "/home/agent/work";
export const GUEST_JOB = "/home/agent/job";
export const GUEST_HOME = "/home/agent/home";
export const GUEST_PATH = "/usr/local/bin:/usr/bin:/bin";
// Where runner/lima/provision-image.sh installs the model checker.
export const GUEST_TLA2TOOLS = "/opt/tla/tla2tools.jar";

const LIMA_DIR = fileURLToPath(new URL("./lima/", import.meta.url));

// A short command whose whole output is wanted: limactl, and ssh carrying a
// tar archive or a one-line question. Long-running work goes through exec().
export interface CmdResult {
  code: number | null;
  stdout: Buffer;
}
export interface RunOpts {
  input?: Buffer;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  maxStdout?: number; // the command is killed and rejected past this many bytes
  signal?: AbortSignal; // kills the command, as its timeout does
  stderrFile?: string; // the command's stderr goes here (mode 0600); default ignored
}
export type RunCmd = (argv: readonly string[], opts?: RunOpts) => Promise<CmdResult>;

// The most a copyOut archive may hold in the host's memory. The guest
// writes it, so its size is the guest's choice: without a bound a job
// could exhaust the runner before build() ever sees the change limits.
// A job's tree is the checkout plus the change; 256 MiB is far above both.
// defaultRun holds the archive in one buffer of this size, and unpacking
// it adds at most 0.9 times its size again (measured in PR #91).
export const MAX_ARCHIVE = MAX_DATA;

// Every ssh command but exec's is bounded in time, and one that returns
// text in what it may print: what it reads in the guest (a directory, a
// file) is the agent's to shape.
const SSH_MS = 300_000;
export const SSH_OUTPUT_MAX = 1 << 20;

// The most GNU tar writes for one file of at most `max` bytes: a header,
// an L record for a name past 100 bytes (two blocks for NAME_MAX, 255), the
// data in whole blocks, two end blocks, all padded to its 10240-byte record.
export function fileArchiveBound(max: number): number {
  const blocks = 3 * 512 + Math.ceil(max / 512) * 512 + 2 * 512;
  return Math.ceil(blocks / 10240) * 10240;
}

export interface LimaOptions {
  image?: string; // the prepared image; default ~/.factory/lima/factory-base.qcow2
  limactl?: string; // default "limactl"
  home?: string; // the runner user's home; default the account's home (below)
  run?: RunCmd; // tests substitute a fake
  name?: () => string; // tests substitute a counter
  log?: (line: string) => void; // default stderr
  alive?: (pid: number) => boolean; // tests substitute a fake
  maxArchive?: number; // default MAX_ARCHIVE
  startWaitMs?: number; // default START_WAIT_MS
  startLimitMs?: number; // default START_LIMIT_MS
  slowStartMs?: number; // default SLOW_START_MS
  readMs?: number; // default HOST_READ_MS
}

// The longest a machine's start waits for its turn (startTurn), then goes
// ahead without it, as every start did before the turn. The server ends a
// lease 300 s past the job's wall time (HARD_LIMIT_GRACE_MS); what clone and
// start take beyond START_MS (job.ts) comes off the session, and with less than
// half the wall time left the job fails in `clone`, so a longer wait could cost
// an attempt. A job (by its own limit) and a check (300 s in all) end their
// wait by their signal.
export const START_WAIT_MS = 120_000;
const START_RETRY_MS = 500;

// The longest one `limactl start` runs; past it the start is ended and has
// failed. A whole review, its start included, has taken 0.7 minutes, and a
// hung start ran to limactl's own ten (T373): the next start cured it. So a
// failed start is followed by one more machine (create), and two starts with
// their waits for the turn still leave a review over half of its wall time.
export const START_LIMIT_MS = 180_000;

// A limactl start that failed by its exit code or ran past START_LIMIT_MS.
// `gone`: its machine was removed after it, whole (delete).
export class StartFailed extends Error {
  gone = false;
}

// The account's home, from the passwd entry — never $HOME. os.homedir()
// trusts the environment, and the runner's environment is not the
// factory's to trust: the runner suite runs a job with HOME pointed at
// a hostile directory (the runner must ignore its user's configuration),
// and under that env the sandbox looked for its image and its Lima
// instances in the hostile home and every job failed at clone
// (lima-check, Dec 7, 2026). The factory's state lives in the account's
// home, so that is the only home this file resolves.
function accountHome(): string {
  try {
    return userInfo().homedir;
  } catch {
    return homedir();
  }
}

// The environment of every child this file spawns (limactl, ssh): the
// runner's own, except HOME and LIMA_HOME are pinned to the account
// home, so the children find the factory's instances whatever the
// runner process was started with.
function childEnv(home: string): NodeJS.ProcessEnv {
  return { ...process.env, HOME: home, LIMA_HOME: join(home, ".lima") };
}

// How long a killed command's output is still read: what was on its way
// when it died (an agent's last lines) arrives, and a process it left
// holding the output does not hold the call past it (T392).
export const KILLED_OUTPUT_MS = 2_000;

export function defaultRun(argv: readonly string[], opts: RunOpts = {}): Promise<CmdResult> {
  const [cmd, ...args] = argv;
  return new Promise((resolve, reject) => {
    // stderr to a file, not a pipe: the close below waits for every pipe,
    // and a process limactl leaves running could hold one open.
    const errFd = opts.stderrFile === undefined ? null : openSync(opts.stderrFile, "w", 0o600);
    let child: ChildProcessByStdio<Writable, Readable, null>;
    try {
      child = spawn(cmd!, args, { stdio: ["pipe", "pipe", errFd ?? "ignore"], env: opts.env }) as ChildProcessByStdio<Writable, Readable, null>;
    } finally {
      if (errFd !== null) closeSync(errFd);
    }
    let closer: NodeJS.Timeout | null = null;
    const kill = () => {
      child.kill("SIGKILL");
      closer ??= setTimeout(() => child.stdout.destroy(), KILLED_OUTPUT_MS);
    };
    const timer = opts.timeoutMs === undefined ? null : setTimeout(kill, opts.timeoutMs);
    opts.signal?.addEventListener("abort", kill);
    if (opts.signal?.aborted) kill();
    const settled = () => {
      if (timer !== null) clearTimeout(timer);
      if (closer !== null) clearTimeout(closer);
      opts.signal?.removeEventListener("abort", kill);
    };
    const fail = (e: Error) => {
      settled();
      child.kill("SIGKILL");
      reject(e);
    };
    // Under a bound the output goes into one buffer of that size, taken at
    // the first byte, so the peak is the bound and not chunks plus their
    // concatenation, twice it. Pages never written are never touched.
    const out: Buffer[] = [];
    let into: Buffer | null = null;
    let size = 0;
    child.stdout.on("data", (b: Buffer) => {
      const max = opts.maxStdout;
      if (max === undefined) return void out.push(b);
      if (size + b.length > max) {
        child.stdout.destroy();
        fail(new Error(`${cmd}: output exceeds ${max} bytes`));
        return;
      }
      into ??= Buffer.allocUnsafeSlow(max);
      size += b.copy(into, size);
    });
    child.on("error", fail);
    // A child that exits before reading all its input (ssh dropped mid
    // upload) raises EPIPE on stdin, not on the child. Unheard, that is an
    // uncaught exception and the runner dies without unwinding the job.
    child.stdin.on("error", fail);
    child.on("close", (code) => {
      settled();
      resolve({ code, stdout: into === null ? Buffer.concat(out) : into.subarray(0, size) });
    });
    child.stdin.end(opts.input);
  });
}

// POSIX single-quoting: the one safe way to put a string into a shell line.
export function quote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// The hosts file with its comments stripped: the list factory-net enforces,
// and the list lima-check tests reachability against.
export function allowedHosts(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
}

// The instance definition for one job: the template with the prepared
// image's URL in place. Anything else the template says is final.
export function renderTemplate(template: string, imageUrl: string): string {
  if (!template.includes("__IMAGE_URL__")) throw new Error("lima template: the __IMAGE_URL__ placeholder is missing");
  if (!template.includes("mounts: []")) throw new Error("lima template: mounts must stay empty: no host directory is mounted");
  return template.replaceAll("__IMAGE_URL__", imageUrl);
}

// The line of limactl's stderr worth logging when it fails: secrets and URLs
// out, its last error (else its last line), no control characters, at most
// 300 characters. limactl is given no credential; this keeps the log
// harmless if that changes. Null when there is no line.
export function limactlErrorLine(text: string): string | null {
  const lines = scrubSecrets(text, []).split("\n");
  const line = lines.findLast((l) => /level=(fatal|error)/.test(l)) ?? lines.findLast((l) => l.trim() !== "");
  if (line === undefined) return null;
  const clean = line.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"']*/gi, "[url]").replace(/\p{Cc}/gu, "").trim();
  return clean === "" ? null : Array.from(clean).slice(0, 300).join("");
}

// What the host looked like when a machine's start was slow or failed: one
// log line, so a stalled start (T218) has more than a guess behind it. Each
// read has HOST_READ_MS, and one that fails or is late is left out.
export const SLOW_START_MS = 60_000;
export const HOST_READ_MS = 2_000;

export interface HostFacts {
  instances: string | null; // limactl list: "<name> <status> ssh:<port>" per line
  ps: string | null; // ps -Axo comm=: every process's command, every account's
  memoryLevel: string | null; // sysctl -n kern.memorystatus_level
  serial: string | null; // the tail of the guest's serial.log
  freeMem: number;
  totalMem: number;
  load: readonly number[];
  cpus: number;
}

const MIB = 1 << 20;
// ANSI escapes: CSI (colour, cursor), OSC (to BEL or ST), and the two-byte rest.
const ANSI = /\u001b(?:\[[0-?]*[ -\/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-_])/g;

// A text's lines, each made harmless for the log: secrets, ANSI sequences
// and URLs out, white space and control characters one space. No empty line.
function cleanLines(text: string): string[] {
  const clean = scrubSecrets(text, []).replace(ANSI, "").replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"']*/gi, "[url]");
  return clean.split(/\r\n|\r|\n/).map((l) => l.replace(/[\s\p{Cc}]+/gu, " ").trim()).filter((l) => l !== "");
}

const cut = (s: string, max: number): string => Array.from(s).slice(0, max).join("");

export function hostLine(name: string, what: string, facts: HostFacts): string {
  const parts: string[] = [];
  const instances = facts.instances === null ? [] : cleanLines(facts.instances);
  if (instances.length > 0) parts.push(`instances ${cut(instances.join(", "), 400)}`);
  if (facts.ps !== null) {
    const qemu = facts.ps.split("\n").filter((l) => (l.trim().split("/").at(-1) ?? "").startsWith("qemu-system")).length;
    parts.push(`qemu processes ${qemu}`);
  }
  const level = facts.memoryLevel?.trim() ?? "";
  if (/^\d{1,3}$/.test(level)) parts.push(`memory level ${level}%`);
  // On macOS freemem() counts only free pages, not the inactive and purgeable
  // memory the system takes back at once, so it is low on a healthy Mac: the
  // memory level above is the measure, and this is named for what it is.
  parts.push(`free pages ${Math.round(facts.freeMem / MIB)} of ${Math.round(facts.totalMem / MIB)} MiB`);
  parts.push(`load ${facts.load.map((l) => l.toFixed(1)).join(" ")} on ${facts.cpus} CPUs`);
  const serial = facts.serial === null ? undefined : cleanLines(facts.serial).at(-1);
  if (serial !== undefined) parts.push(`serial: ${cut(serial, 200)}`);
  return `lima: limactl start of ${name} ${what}: ${parts.join("; ")}`;
}

// The promise's value, or null when it rejects or takes longer than `ms`.
async function bounded<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)));
  try {
    return await Promise.race([p.catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

// The last 8 KiB of a file as text; null when it cannot be read.
async function readTail(file: string, max = 8192): Promise<string | null> {
  try {
    const fh = await open(file, "r");
    try {
      const { size } = await fh.stat();
      const len = Math.min(size, max);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      return buf.toString("utf8");
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

export class LimaSandboxes implements Sandboxes {
  private readonly image: string;
  private readonly limactl: string;
  private readonly home: string;
  private readonly run: RunCmd;
  private readonly nextName: () => string;
  private readonly log: (line: string) => void;
  private readonly alive: (pid: number) => boolean;
  private readonly maxArchive: number;
  private readonly startWaitMs: number;
  private readonly startLimitMs: number;
  private readonly slowStartMs: number;
  private readonly readMs: number;
  private counter = 0;

  constructor(opts: LimaOptions = {}) {
    this.home = opts.home ?? accountHome();
    this.image = opts.image ?? join(this.home, ".factory", "lima", "factory-base.qcow2");
    this.limactl = opts.limactl ?? "limactl";
    // Every child (limactl, and ssh through the sandbox) runs with the
    // account home pinned — see childEnv. The env is built per call, so
    // a process env mutated after construction is still overridden.
    const run = opts.run ?? defaultRun;
    this.run = (argv, runOpts) => run(argv, { ...runOpts, env: childEnv(this.home) });
    this.nextName = opts.name ?? (() => `factory-${process.pid}-${++this.counter}-${randomBytes(3).toString("hex")}`);
    this.log = opts.log ?? ((l) => console.error(l));
    this.alive = opts.alive ?? pidAlive;
    this.maxArchive = opts.maxArchive ?? MAX_ARCHIVE;
    this.startWaitMs = opts.startWaitMs ?? START_WAIT_MS;
    this.startLimitMs = opts.startLimitMs ?? START_LIMIT_MS;
    this.slowStartMs = opts.slowStartMs ?? SLOW_START_MS;
    this.readMs = opts.readMs ?? HOST_READ_MS;
  }

  // Deletes the machines a dead runner left behind. A job's machine is
  // destroyed as the job unwinds, but a runner that is killed never
  // unwinds, and its machine and disk stay on the Mac. Every name this
  // class makes carries the pid of the process that made it, so an
  // instance is reclaimed only when that process is gone: a live
  // runner's (or lima-check's) machines are never touched, whatever
  // else runs on the Mac. A recycled pid errs the safe way — the
  // instance is kept until a later start. Returns the names deleted.
  async reclaim(): Promise<string[]> {
    const names = await this.instances();
    if (names === null) {
      this.log("lima: reclaim: limactl list failed; nothing reclaimed");
      return [];
    }
    const dead = names.filter((n) => {
      const m = /^factory-(\d+)-\d+-[0-9a-f]{6}$/.exec(n);
      return m !== null && Number(m[1]) !== process.pid && !this.alive(Number(m[1]));
    });
    const reclaimed: string[] = [];
    for (const name of dead) {
      if (await this.delete(name)) reclaimed.push(name);
    }
    if (dead.length > 0) this.log(`lima: reclaimed ${reclaimed.length} of ${dead.length} machines left by dead runners: ${dead.join(", ")}`);
    return reclaimed;
  }

  async create(signal?: AbortSignal): Promise<Sandbox> {
    let name = this.nextName();
    try {
      await lstat(this.image);
    } catch {
      throw new Error(`the prepared Lima image is missing: ${this.image} (run runner/lima/build-image on the Mac)`);
    }
    const template = await readFile(join(LIMA_DIR, "template.yaml"), "utf8");
    const yaml = renderTemplate(template, pathToFileURL(this.image).href);
    const dir = join(this.home, ".factory", "lima");
    await mkdir(dir, { recursive: true });
    const started = Date.now(); // startupMs counts the wait for the turn, and both tries
    try {
      await this.startMachine(name, yaml, dir, signal);
    } catch (e) {
      // A start that failed of itself is tried once more, on a new machine,
      // once the failed one is gone whole. Nothing else is: not a failed
      // create, not a start the caller's signal ended, not beside a machine
      // that is still there.
      if (!(e instanceof StartFailed) || !e.gone || signal?.aborted) throw e;
      const next = this.nextName();
      this.log(`lima: ${name} did not start; second and last try: ${next}`);
      name = next;
      await this.startMachine(name, yaml, dir, signal);
    }
    const sandbox = new LimaSandbox(name, {
      limactl: this.limactl,
      run: this.run,
      sshConfig: join(this.home, ".lima", name, "ssh.config"),
      hostHome: this.home,
      startupMs: Date.now() - started,
      maxArchive: this.maxArchive,
      cleanup: async () => void (await this.delete(name)),
    });
    const kill = () => void sandbox.destroy().catch(() => {});
    signal?.addEventListener("abort", kill);
    try {
      if (signal?.aborted) throw new Error("the sandbox's start was ended");
      // The fence check: the OUTPUT policy must already be DROP. The image's
      // unit sets it before sshd starts; this proves it, per job, rather
      // than trusting the boot order.
      const rules = await sandbox.rootShell("iptables -S OUTPUT | head -n 1");
      if (rules.trim() !== "-P OUTPUT DROP") throw new Error(`the sandbox's network fence is not up: OUTPUT policy is ${rules.trim() || "unknown"}`);
      await sandbox.ssh(`mkdir -p ${GUEST_WORK} ${GUEST_JOB} ${GUEST_HOME}`);
    } catch (e) {
      await sandbox.destroy();
      throw e;
    } finally {
      signal?.removeEventListener("abort", kill);
    }
    return sandbox;
  }

  // One machine, from its turn to its start. On any failure it is removed
  // inside the turn, so a machine being removed is not left running beside
  // the next start, and a failed start's error says whether it is gone.
  private async startMachine(name: string, yaml: string, dir: string, signal?: AbortSignal): Promise<void> {
    const endTurn = await this.startTurn(signal);
    try {
      const file = join(dir, `instance-${name}.yaml`);
      await writeFile(file, yaml);
      try {
        await this.must(name, [this.limactl, "create", "--name", name, file], 600_000, "create", signal);
        await this.start(name, signal);
      } catch (e) {
        const gone = await this.delete(name);
        if (e instanceof StartFailed) e.gone = gone;
        throw e;
      } finally {
        await rm(file, { force: true });
      }
    } finally {
      endTurn();
    }
  }

  // One machine created and started at a time per account home: two runners
  // on one Mac that start at once have failed each other's start (T177). The
  // turn is an SQLite write lock on a file, which the OS lets go when the
  // process ends however it ends, so there is no stale lock to judge and no
  // pid to trust; a runner killed mid-start frees its turn at once, and its
  // machine is reclaim()'s. Runners of two macOS users do not wait for each
  // other. No `timeout` on the database: a busy lock answers at once, as a
  // wait inside SQLite would block the event loop and its heartbeats. The
  // lock never stops a job: past START_WAIT_MS, or on any error but busy,
  // the start goes ahead without a turn. Returns the turn's end.
  private async startTurn(signal?: AbortSignal): Promise<() => void> {
    const ended = () => new Error("the sandbox's start was ended");
    if (signal?.aborted) throw ended();
    const none = () => {};
    let db: DatabaseSync | null = null;
    let held = false;
    const close = () => {
      try {
        db?.close();
      } catch {
        // already closed, or never opened: nothing to give up
      }
    };
    try {
      db = new DatabaseSync(join(this.home, ".factory", "lima", "start.lock"));
      const deadline = Date.now() + this.startWaitMs;
      const forever = new AbortController().signal;
      for (;;) {
        try {
          db.exec("BEGIN IMMEDIATE");
          held = true;
          return close;
        } catch (e) {
          if ((e as { errcode?: unknown }).errcode !== 5) throw e;
        }
        const left = deadline - Date.now();
        if (left <= 0) {
          this.log(`lima: no turn to start a machine after ${this.startWaitMs} ms; starting without one`);
          return none;
        }
        await sleep(Math.min(START_RETRY_MS, left), signal ?? forever);
        if (signal?.aborted) throw ended();
      }
    } catch (e) {
      if (signal?.aborted) throw ended();
      this.log(`lima: the start lock failed (${(e as Error).message}); starting without a turn`);
      return none;
    } finally {
      if (!held) close();
    }
  }

  // True when the machine is gone. Lima tracks an instance by its
  // directory, so the directory is removed only once limactl no longer
  // lists the instance: removing it after a failed stop or delete would
  // hide a still-running machine from Lima and from every check after.
  // A stop or delete can fail transiently (two lima-check runs on Dec 7,
  // 2026 left a step-1 machine Running), so it is retried. After the
  // last attempt the machine is left listed — and said so — for the next
  // start's reclaim() and lima-check's leftover report; it is not
  // thrown, because the runner's job loop must not wedge on cleanup.
  private async delete(name: string): Promise<boolean> {
    const dir = join(this.home, ".lima", name);
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1_000));
      await this.run([this.limactl, "stop", "--force", name], { timeoutMs: 120_000 }).catch(() => {});
      await this.run([this.limactl, "delete", "--force", name], { timeoutMs: 120_000 }).catch(() => {});
      if (await this.listed(name)) continue;
      await rm(dir, { recursive: true, force: true }); // residue only: Lima no longer tracks it
      if (await lstat(dir).then(() => false, () => true)) return true;
    }
    this.log(`lima: ${name} is still there after 5 stop/delete attempts; left for reclaim and lima-check`);
    return false;
  }

  private async instances(): Promise<string[] | null> {
    const r = await this.run([this.limactl, "list", "--format", "{{.Name}}"], { timeoutMs: 30_000 }).catch(() => null);
    if (r === null || r.code !== 0) return null;
    return r.stdout.toString("utf8").split("\n").map((s) => s.trim()).filter((s) => s !== "");
  }

  private async listed(name: string): Promise<boolean> {
    // An unreadable list proves nothing: treat the instance as still
    // there, so the caller keeps trying rather than declaring success.
    return (await this.instances())?.includes(name) ?? true;
  }

  // limactl start, within START_LIMIT_MS, with one line about the host when it has run
  // SLOW_START_MS (beside it, not awaited) and one when it fails. The failed
  // line is awaited, as the delete that comes next removes what it reads,
  // but not after the caller's signal: that removal must not wait.
  private async start(name: string, signal?: AbortSignal): Promise<void> {
    const started = Date.now();
    const timer = setTimeout(() => void this.logHost(name, `still running after ${Math.round(this.slowStartMs / 1000)} s`), this.slowStartMs);
    try {
      await this.must(name, [this.limactl, "start", name], this.startLimitMs, "start", signal, StartFailed);
    } catch (e) {
      clearTimeout(timer); // no slow line while the failed one is read
      if (!signal?.aborted) await this.logHost(name, `failed after ${Math.round((Date.now() - started) / 1000)} s`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  // The reads, all at once, each bounded by its own timer as well as by
  // timeoutMs (a killed command can leave a pipe open; a file read has no
  // timeout), then the line. Never rejects.
  private async logHost(name: string, what: string): Promise<void> {
    try {
      const ms = this.readMs;
      const cmd = async (argv: readonly string[]) => {
        const r = await this.run(argv, { timeoutMs: ms, maxStdout: 1 << 20 });
        return r.code === 0 ? r.stdout.toString("utf8") : null;
      };
      const [instances, ps, memoryLevel, serial] = await Promise.all([
        bounded(cmd([this.limactl, "list", "--format", "{{.Name}} {{.Status}} ssh:{{.SSHLocalPort}}"]), ms),
        bounded(cmd(["/bin/ps", "-Axo", "comm="]), ms),
        bounded(cmd(["/usr/sbin/sysctl", "-n", "kern.memorystatus_level"]), ms),
        bounded(readTail(join(this.home, ".lima", name, "serial.log")), ms),
      ]);
      this.log(hostLine(name, what, { instances, ps, memoryLevel, serial, freeMem: freemem(), totalMem: totalmem(), load: loadavg(), cpus: cpus().length }));
    } catch {
      // the line is a help, never an error
    }
  }

  // limactl's own last error line goes to the log only: the thrown text is
  // what the job's report and the server recognise. A command that was
  // killed (its time, the signal) has no exit code, and says 124, as
  // `timeout` does: the reason's hole takes a number only (core/reasons.ts).
  private async must(name: string, argv: readonly string[], timeoutMs: number, what: string, signal?: AbortSignal, failed: new (message: string) => Error = Error): Promise<void> {
    const stderrFile = join(this.home, ".factory", "lima", `limactl-${name}.err`);
    let r: CmdResult;
    try {
      r = await this.run(argv, { timeoutMs, stderrFile, ...(signal === undefined ? {} : { signal }) });
      if (r.code !== 0) {
        const text = await readTail(stderrFile);
        const line = text === null ? null : limactlErrorLine(text);
        if (line !== null) this.log(`lima: limactl ${what}: ${line}`);
      }
    } finally {
      await rm(stderrFile, { force: true }).catch(() => {});
    }
    if (r.code !== 0) throw new failed(`limactl ${what} failed (exit ${r.code ?? 124})`);
  }
}

interface LimaDeps {
  limactl: string;
  run: RunCmd;
  sshConfig: string;
  hostHome: string; // the account home on the host, for exec's ssh env
  startupMs: number;
  maxArchive: number; // copyOut's bound on the guest's archive
  cleanup: () => Promise<void>;
}

export class LimaSandbox implements Sandbox {
  readonly work = GUEST_WORK;
  readonly job = GUEST_JOB;
  readonly home = GUEST_HOME;
  readonly path = GUEST_PATH;
  readonly env = { TLA2TOOLS: GUEST_TLA2TOOLS };
  readonly startupMs: number; // create to ready: counts inside the job's limit
  private readonly name: string;
  private readonly deps: LimaDeps;
  private readonly groups = new Set<number>();
  private destroyed = false;
  private destroying: Promise<void> | null = null;

  constructor(name: string, deps: LimaDeps) {
    this.name = name;
    this.deps = deps;
    this.startupMs = deps.startupMs;
  }

  // ssh as the agent user, returning stdout. The command is one shell line;
  // callers build it from quoted parts.
  async ssh(command: string, input?: Buffer, timeoutMs = SSH_MS): Promise<string> {
    const r = await this.deps.run(this.sshArgv(command), { ...(input === undefined ? {} : { input }), timeoutMs, maxStdout: SSH_OUTPUT_MAX });
    if (r.code !== 0) throw new Error(`ssh to the sandbox failed (exit ${r.code}): ${command}`);
    return r.stdout.toString("utf8");
  }

  // Ends everything the session left in the guest before the host sends its
  // next ssh command (the copy-out, a clean-up): a process the agent left
  // running shares the uid of that command and could rewrite what it reads.
  // As root, through Lima's user, which the agent cannot touch.
  private async endSession(): Promise<void> {
    const r = await this.deps.run([this.deps.limactl, "shell", this.name, "--", "sudo", "-n", "sh", "-c", END_SESSION], { timeoutMs: 120_000 });
    if (r.code === OUTLIVED) throw new Error(`the agent's processes outlived its session in the sandbox (${END_KILLS} kills)`);
    if (r.code !== 0) throw new Error(`ending the agent's session in the sandbox failed (exit ${r.code})`);
  }

  // A command as root, through Lima's own shell (the instance user, whose
  // sudo is passwordless). create()'s fence check, the end of every exec,
  // and lima-check use this; a job's own commands never do.
  async rootShell(command: string): Promise<string> {
    const r = await this.deps.run([this.deps.limactl, "shell", this.name, "--", "sudo", "-n", "sh", "-c", command], { timeoutMs: 120_000 });
    if (r.code !== 0) throw new Error(`a root command in the sandbox failed (exit ${r.code}): ${command}`);
    return r.stdout.toString("utf8");
  }

  private sshArgv(command: string): string[] {
    return [
      "ssh", "-F", this.deps.sshConfig, "-l", AGENT,
      // Lima's ssh.config enables a ControlMaster opened as the default
      // user (passwordless sudo). Reusing it would run "agent" commands
      // as that user and void the sandbox boundary, so: never multiplex.
      "-o", "ControlMaster=no", "-o", "ControlPath=none",
      "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=yes",
      // Lima names the Host block in its ssh.config "lima-<instance>":
      // the bare instance name resolves nowhere (ssh exits 255).
      `lima-${this.name}`, command,
    ];
  }

  async copyIn(from: string, to: string, keep: Keep): Promise<void> {
    if (this.destroyed) throw new Error("sandbox destroyed");
    const st = await lstat(from);
    if (st.isDirectory()) {
      const buf = packTar(await listTree(from, keep));
      await this.ssh(`mkdir -p ${quote(to)} && tar -xp -f - -C ${quote(to)}`, buf);
    } else if (st.isSymbolicLink()) {
      await this.ssh(`mkdir -p ${quote(dirname(to))} && ln -s ${quote(await readlink(from))} ${quote(to)}`);
    } else if (st.isFile()) {
      const entry: TarEntry = { path: basename(to), type: "file", mode: st.mode, data: await readFile(from) };
      await this.ssh(`mkdir -p ${quote(dirname(to))} && tar -xp -f - -C ${quote(dirname(to))}`, packTar([entry]));
    }
  }

  async copyOut(from: string, to: string, keep: Keep, max?: number): Promise<void> {
    if (this.destroyed) throw new Error("sandbox destroyed");
    refuseTrailingSlash(from);
    // A bound on what is read, not a check of it: `from` can change after
    // the test below, so a directory in a file's place is cut off by the
    // same bound, and the caller still checks what arrives.
    const maxStdout = max === undefined ? this.deps.maxArchive : fileArchiveBound(max);
    const isDir = (await this.ssh(`test -d ${quote(from)} && ! test -L ${quote(from)} && echo dir || echo file`)).trim() === "dir";
    if (isDir) {
      const r = await this.deps.run(this.sshArgv(tarOut(from, keep.prune ?? [], keep.prunePaths ?? [])), { maxStdout, timeoutMs: SSH_MS });
      if (r.code !== 0) throw new Error(`copyOut: tar in the sandbox failed (exit ${r.code})`);
      const entries = unpackTar(r.stdout).filter((e) => e.path !== ".");
      await writeTree(entries, to, keep);
      return;
    }
    const r = await this.deps.run(this.sshArgv(`tar -cf - -C ${quote(dirname(from))} ${quote(basename(from))}`), { maxStdout, timeoutMs: SSH_MS });
    if (r.code !== 0) throw new Error(`copyOut: tar in the sandbox failed (exit ${r.code})`);
    const [entry] = unpackTar(r.stdout);
    if (entry === undefined) throw new Error(`copyOut: ${from} is not in the sandbox`);
    if (entry.type === "link") throw rootIsLink();
    entry.path = basename(to);
    await writeTree([entry], dirname(to), () => true);
  }

  async listDirs(root: string, dirs: readonly string[]): Promise<DirEntry[]> {
    if (this.destroyed) throw new Error("sandbox destroyed");
    if (dirs.length === 0) return [];
    const args: string[] = [];
    for (const d of dirs) {
      if (d === "") args.push(".");
      else if (isSafeRelPath(d)) args.push(`./${d}`);
      else throw new Error(`listDirs: unsafe path ${JSON.stringify(d)}`);
    }
    const out: DirEntry[] = [];
    const BATCH = 100;
    for (let i = 0; i < args.length; i += BATCH) {
      const batch = args.slice(i, i + BATCH).map(quote).join(" ");
      const cmd = `cd ${quote(root)} && find ${batch} -mindepth 1 -maxdepth 1 -printf '%y\\t%p\\0' 2>/dev/null || true`;
      const r = await this.deps.run(this.sshArgv(cmd), { timeoutMs: SSH_MS, maxStdout: SSH_OUTPUT_MAX });
      if (r.code !== 0) throw new Error(`listDirs: ssh to the sandbox failed (exit ${r.code})`);
      out.push(...parseFindEntries(r.stdout.toString("utf8")));
    }
    return out;
  }

  exec(argv: readonly string[], opts: ExecOptions): Promise<ExecResult> {
    if (this.destroyed) return Promise.reject(new Error("sandbox destroyed"));
    const [cmd, ...rest] = argv;
    if (cmd === undefined) return Promise.reject(new Error("empty command"));
    let remote: RemoteCommand;
    try {
      remote = remoteCommand([cmd, ...rest], opts);
    } catch (e) {
      return Promise.reject(e as Error);
    }
    return new Promise((resolve, reject) => {
      const child = spawn("ssh", this.sshArgv(remote.command).slice(1), { detached: true, stdio: ["pipe", "pipe", "ignore"], env: childEnv(this.deps.hostHome) });
      // An ssh that dies before it reads the environment raises EPIPE here;
      // its exit status is the answer, through "close" below.
      child.stdin.on("error", () => {});
      child.stdin.end(remote.input);
      const pid = child.pid;
      if (pid !== undefined) this.groups.add(pid);
      const out = new StdoutTail();
      let timedOut = false;
      child.stdout.on("data", (b: Buffer) => {
        opts.onStdout?.(b);
        out.push(b);
      });
      // The guest's `timeout` is the real limit; this timer is the backstop
      // for an ssh that never comes back.
      const timer = setTimeout(() => {
        timedOut = true;
        if (pid !== undefined) killGroup(pid);
      }, opts.timeoutMs + 30_000);
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (pid !== undefined) this.groups.delete(pid);
        const result = { code, timedOut: timedOut || code === 124 || code === 137, stdout: out.finish() };
        // A sandbox being destroyed is torn down whole: nothing to end.
        if (this.destroyed) return resolve(result);
        this.endSession().then(() => resolve(result), reject);
      });
    });
  }

  async destroy(): Promise<void> {
    // One cleanup, shared by every caller. runJob's abort listener
    // fires destroy without awaiting it, and runJob's finally awaits
    // destroy again — when the second call saw the flag and returned
    // at once, the finally stopped waiting and the process could exit
    // with the cleanup (stop, delete, verify) still in flight,
    // leaving the machine running: lima-check, Dec 7, 2026 — the
    // worlds passed and their machines were still listed minutes
    // later, though the same commands run by hand worked instantly.
    if (this.destroying) return this.destroying;
    this.destroyed = true;
    for (const pid of this.groups) killGroup(pid);
    this.groups.clear();
    // cleanup owns the stop: LimaSandboxes.delete stops, deletes, and
    // verifies the instance is actually gone, retrying — a second stop
    // here would just duplicate its first attempt.
    this.destroying = this.deps.cleanup();
    return this.destroying;
  }
}

// The guest command that archives a directory for copyOut, leaving out
// every component named in `prune` at any depth and every exact relative path
// in `prunePaths` (anchored with `./`). --no-wildcards makes each a literal
// name: `.git` drops `.git` and `sub/.git`, never `foo.git` or `.gitignore`,
// and `./sub/dist` drops only `sub/dist`, never `other/dist`. Leaving out is
// only ever narrower than the host's filter, which still judges every entry
// that arrives.
export function tarOut(from: string, prune: readonly string[], prunePaths: readonly string[] = []): string {
  for (const name of prune) {
    if (name === "" || name === "." || name === ".." || name.includes("/")) throw new Error(`copyOut: cannot prune ${JSON.stringify(name)}`);
  }
  for (const rel of prunePaths) {
    if (!isSafeRelPath(rel)) throw new Error(`copyOut: cannot prune path ${JSON.stringify(rel)}`);
  }
  const hasAny = prune.length > 0 || prunePaths.length > 0;
  const excludes = [
    ...prune.map((name) => `--exclude=${quote(name)} `),
    ...prunePaths.map((rel) => `--exclude=${quote(`./${rel}`)} `),
  ].join("");
  return `tar -cf - ${hasAny ? "--no-wildcards " : ""}${excludes}-C ${quote(from)} .`;
}

export function parseFindEntries(raw: string): DirEntry[] {
  const out: DirEntry[] = [];
  for (const rec of raw.split("\0")) {
    if (rec === "") continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const type = rec.slice(0, tab);
    const rawPath = rec.slice(tab + 1);
    const path = rawPath.startsWith("./") ? rawPath.slice(2) : rawPath;
    if (!isSafeRelPath(path)) continue;
    out.push({ path, dir: type === "d" });
  }
  return out;
}

// Ends a user's login sessions and kills every process of its uid until
// none is left: a session that keeps forking still ends, within END_KILLS
// rounds, or the script exits OUTLIVED. A zombie runs nothing and cannot be
// killed (the ssh session's own sshd lingers as one until root's sshd reaps
// it), so it does not count; threads are counted one by one (-L), since a
// process whose main thread has exited shows as a zombie while its other
// threads run. The image masks the agent's user manager and denies it cron
// and at, so nothing restarts. Run as root after every exec.
export const END_KILLS = 100;
export const OUTLIVED = 3;
export function endSessionScript(user: string): string {
  if (!/^[a-z_][a-z0-9_-]*$/.test(user)) throw new Error(`endSessionScript: ${JSON.stringify(user)} is not a user name`);
  return [
    `loginctl terminate-user ${user} 2>/dev/null || true`,
    `pkill -KILL -u ${user} || true`, // once whatever the count says: a zombie-led group is killed by its pid
    "i=0",
    `while ps -L -u ${user} -o stat= | grep -qv '^Z'; do`,
    `  [ "$i" -lt ${END_KILLS} ] || exit ${OUTLIVED}`,
    `  pkill -KILL -u ${user} || true`,
    "  i=$((i + 1))",
    "  sleep 0.05",
    "done",
    'echo "rounds $i"', // for the test of this script; the sandbox reads only the exit code
  ].join("\n");
}
export const END_SESSION = endSessionScript(AGENT);

// The guest shell that starts an exec's command. The environment comes in
// on its stdin as `export K='v'` lines, never in an argument, so no process
// list on the host or in the guest shows the token (issue #105). `env -i`
// leaves nothing of the login's environment, and dash exports a PWD of its
// own, so that goes unless given. The command's own stdin is /dev/null.
export const ENV_READER = `unset PWD; eval "$(/bin/cat)" && exec "$@" </dev/null`;

export interface RemoteCommand {
  command: string; // the ssh command line: no value of the environment is in it
  input: Buffer; // what ssh sends on stdin: the environment
}

// What an exec runs: enter the directory, set exactly the given environment,
// and let the guest's timeout enforce the wall clock. An error names a
// variable, never its value.
export function remoteCommand(argv: readonly string[], opts: ExecOptions): RemoteCommand {
  const lines = Object.entries(opts.env).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`exec: ${JSON.stringify(k)} is not an environment variable name`);
    if (v.includes("\0")) throw new Error(`exec: the value of ${k} holds a NUL byte, which no environment can carry`);
    return `export ${k}=${quote(v)}\n`;
  });
  const secs = Math.max(1, Math.ceil(opts.timeoutMs / 1000));
  return {
    command: `cd ${quote(opts.cwd)} && timeout -k 5 ${secs} env -i /bin/sh -c ${quote(ENV_READER)} sh ${argv.map(quote).join(" ")}`,
    input: Buffer.from(lines.join("")),
  };
}

// EPERM means the process exists under another user: alive.
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
