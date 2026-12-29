// The runner: ask for a lease, run the job, heartbeat throughout, report until
// answered. It keeps the Mac awake while it runs. Usage:
//   RUNNER_UNSAFE_LOCAL=1 node runner/main.ts runner.json
//   RUNNER_SANDBOX=lima node runner/main.ts runner.json
// The second is production: one Lima VM per job (sandbox-lima.ts). The first
// is the test stand-in, which isolates nothing and so must be asked for.
// runner.json: {server, credential_file, token_file, work_dir, github_api,
// git_url ("https://github.com/{repo}.git"), factory_config}.
// After a job fails as `account` the runner is limited: it takes no work,
// says so on a lease request every LIMITED_PAUSE_MS, and probes the account
// every `probe_s` seconds until a probe passes (account.ts). Each probe reads
// the token file again, so a token replaced meanwhile is the one tried.
// After a lease request that brought no work, and after a job whose report the
// server took, a runner that is not limited checks at most one open proposal of
// the doctor's (check.ts), then asks for work again.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseConfig } from "../core/config.ts";
import { RUNNER_PROTOCOL, type BuildResult, type Config, type Hash, type LeaseGrant, type ReviewResult } from "../core/types.ts";
import { shown } from "../server/log.ts";
import { envRefusals, probe, readToken, templateRefusals } from "./account.ts";
import { CheckMemory, checkOnce } from "./check.ts";
import { oldImage } from "./image.ts";
import { GITHUB_TIMEOUT_MS, GitHubPulls } from "./git.ts";
import { LeaseLost, runJob } from "./job.ts";
import { boundedLog } from "./log-file.ts";
import { LocalSandboxes, type Sandboxes } from "./sandbox.ts";
import { LimaSandboxes } from "./sandbox-lima.ts";
import { HttpServer, isFinal, ServerHttpError, type Checker, type Server } from "./server.ts";
import { every, sleep } from "./timers.ts";

export { sleep };

const execFileAsync = promisify(execFile);

export async function readCommit(repoRoot: string): Promise<string | null> {
  try {
    const raw = (await readFile(join(repoRoot, ".commit"), "utf8")).trim();
    if (/^[0-9a-f]{40}$/.test(raw)) return raw;
  } catch {
    // Not installed via install.sh; fall back to git HEAD.
  }
  try {
    const { stdout } = await execFileAsync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
      timeout: 5_000,
      env: {
        PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    const sha = stdout.trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

export interface Os {
  keepAwake(pid: number): Promise<{ stop(): void }>;
  launchdLoaded(label: string): Promise<boolean>;
}

// V1's runner kills every process of its job user after each job, which
// would include this runner. The two must not be loaded on one Mac.
export const V1_SERVICE = "com.agentboard.runner";

const RUNNER_KEYS = ["server", "credential_file", "token_file", "work_dir", "github_api", "git_url", "factory_config"] as const;
type RunnerConfig = Record<(typeof RUNNER_KEYS)[number], string>;

export interface Deps {
  server: Server & Checker;
  config: Config;
  configHash: Hash;
  runner: RunnerConfig;
  sandboxes: Sandboxes;
  log: (line: string) => void;
  limited?: Limited | null;
  checks?: CheckMemory;
  version?: string | null;
  oldImage?: () => Promise<string | null>;
  saidOfImage?: string | null;
  // Why the last look at the image failed, or null after one that did not.
  imageUnread?: string | null;
}

// When the next probe is due, and the model it probes: the failed session's.
interface Limited {
  probeAt: number;
  model: string;
}

// The server answers a limited lease request at once, and counts a runner
// not seen for 2 minutes as offline.
export const LIMITED_PAUSE_MS = 25_000;

// Returns the exit code. Every reason not to start is printed, and is 1.
export async function main(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  os: Os,
  stop: AbortSignal,
  log: (line: string) => void = (l) => console.log(l),
): Promise<number> {
  let deps: Deps;
  try {
    deps = await start(args, env, os, log);
  } catch (e) {
    log(`runner: refusing to start: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const awake = await os.keepAwake(process.pid);
  try {
    while (!stop.aborted) await runOnce(deps, stop);
  } finally {
    awake.stop();
  }
  return 0;
}

async function start(args: readonly string[], env: Readonly<Record<string, string | undefined>>, os: Os, log: (l: string) => void): Promise<Deps> {
  const refused = envRefusals(env);
  if (refused.length > 0) throw new Error(refused.join("; "));
  if (await os.launchdLoaded(V1_SERVICE)) throw new Error(`launchd has ${V1_SERVICE} loaded: V1's runner kills this one after each job`);
  if (args.length !== 1) throw new Error("usage: main.ts <runner.json>");
  const runner = runnerConfig(JSON.parse(await readFile(args[0]!, "utf8")));
  const rawConfig = await readFile(runner.factory_config, "utf8");
  const parsed = parseConfig(JSON.parse(rawConfig));
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const configHash = createHash("sha256").update(rawConfig).digest("hex");
  const helpers = templateRefusals(parsed.config.agent);
  if (helpers.length > 0) throw new Error(helpers.join("; "));
  await readToken(runner.token_file);
  const limaMode = env["RUNNER_SANDBOX"] === "lima";
  let sandboxes: Sandboxes;
  if (limaMode) {
    const lima = new LimaSandboxes({ log });
    // Before any lease: a runner killed mid-job left its machine behind.
    await lima.reclaim();
    sandboxes = lima;
  } else {
    sandboxes = new LocalSandboxes(join(runner.work_dir, "sandboxes"), env);
  }
  await clearLeft(runner.work_dir, Date.now(), log);
  const credential = (await readFile(runner.credential_file, "utf8")).trim();
  // Anything else fails in the header, and the error would quote it.
  if (!/^[\x21-\x7e]+$/.test(credential)) throw new Error("credential_file: must hold printable ASCII with no spaces");
  const version = await readCommit(fileURLToPath(new URL("..", import.meta.url)));
  return {
    server: new HttpServer(runner.server, credential, parsed.config), config: parsed.config, configHash, runner, sandboxes, log, version,
    ...(limaMode ? { oldImage, saidOfImage: null, imageUnread: null } : {}),
  };
}

// A job's folder, or a check's, that a killed runner left in work_dir. One not changed for a day is no live job's.
const LEFT = /^(?:job|check)-\d+-\d+$/;
export const LEFT_MS = 24 * 3_600_000;

export async function clearLeft(workDir: string, now: number, log: (l: string) => void): Promise<void> {
  const names = (await readdir(workDir).catch(() => [] as string[])).filter((n) => LEFT.test(n)).sort();
  for (const name of names) {
    const path = join(workDir, name);
    try {
      if (now - (await lstat(path)).mtimeMs < LEFT_MS) continue;
      await rm(path, { recursive: true, force: true });
      log(`runner: removed ${name}, left by a runner that was killed`);
    } catch (e) {
      log(`runner: ${name} could not be removed: ${(e as { code?: string }).code ?? "unknown"}`);
    }
  }
}

function runnerConfig(v: unknown): RunnerConfig {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const bad = [
    ...RUNNER_KEYS.filter((k) => typeof o[k] !== "string" || o[k] === "").map((k) => `${k}: must be a non-empty string`),
    ...Object.keys(o).filter((k) => !(RUNNER_KEYS as readonly string[]).includes(k)).map((k) => `${k}: unknown key`),
  ];
  if (bad.length > 0) throw new Error(`runner config: ${bad.join("; ")}`);
  return o as RunnerConfig;
}

// What a worker does with a leased job, and how it tells that its account works
// again after a job failed as `account`. The runner's is a model in a sandbox
// (runnerWorker); the Devin adapter's drives a Devin session (devin.ts). The
// lease, the heartbeat and the report around it are the same code: leaseOnce.
export interface Worker {
  run(job: LeasedJob): Promise<BuildResult | ReviewResult>;
  probe(model: string, stop: AbortSignal): Promise<boolean | null>;
}

export interface LeasedJob {
  grant: LeaseGrant;
  githubToken: () => string; // the current one: a heartbeat may replace it
  githubTokens: () => string[]; // every one seen during the job, for scrubbing
  signal: AbortSignal; // aborted when the lease is lost or the worker stops
}

// No Checker: what only leases (the Devin adapter) checks nothing.
export type LeaseDeps = { server: Server } & Pick<Deps, "config" | "configHash" | "log" | "limited" | "version" | "oldImage" | "saidOfImage" | "imageUnread">;

// One lease request, and the job it brings. Then one check at most, if the
// server took the request and the report of any job it brought: it has just
// seen this runner and its version and holds the same config and protocol.
// The next lease request follows the check, so a full queue does not starve it.
export async function runOnce(d: Deps, stop: AbortSignal): Promise<void> {
  if (!(await leaseOnce(d, runnerWorker(d), stop)) || stop.aborted) return;
  const { server, config, sandboxes, log } = d;
  const memory = (d.checks ??= new CheckMemory());
  const failed = await checkOnce({ server, config, sandboxes, log, memory, tokenFile: d.runner.token_file, workDir: d.runner.work_dir }, stop);
  if (failed === "account") limit(d, config.models.review);
}

export function runnerWorker(d: Deps): Worker {
  return {
    run: async ({ grant: g, githubToken, githubTokens, signal }) => {
      // Re-read token_file at each job's start and use that same token for the job and its search (#204).
      const modelToken = await readToken(d.runner.token_file);
      return runJob({
        grant: g,
        config: d.config,
        sandboxes: d.sandboxes,
        modelToken,
        promptRoot: dirname(d.runner.factory_config),
        workDir: join(d.runner.work_dir, `job-${g.job}-${g.token}`),
        gitUrl: d.runner.git_url.replace("{repo}", g.inputs.repo),
        githubToken,
        githubTokens,
        pulls: new GitHubPulls(d.runner.github_api, g.inputs.repo, d.config.repo.main, githubToken, signal, GITHUB_TIMEOUT_MS),
        signal,
        log: d.log,
      });
    },
    probe: async (model, stop) => {
      const token = await readToken(d.runner.token_file).catch((e: unknown) => (d.log(`runner: ${String(e)}`), null));
      return token === null ? null : probe(d.sandboxes, d.config, model, token, d.log, stop);
    },
  };
}

export function limit(d: LeaseDeps, model: string): void {
  d.limited = { probeAt: Date.now() + d.config.agent.probe_s * 1000, model };
  d.log("runner: the model account failed its probe: limited");
}

async function leaseRequest(d: LeaseDeps, limited: boolean): Promise<LeaseGrant | null> {
  const last = d.saidOfImage ?? null;
  let old: string | null = null;
  if (d.oldImage !== undefined) {
    let unread: string | null = null;
    try {
      old = await d.oldImage();
    } catch (e) {
      unread = shown(String(e), 300, " ").text;
      old = last;
    }
    if (unread !== null && unread !== (d.imageUnread ?? null)) {
      d.log(`runner: the Lima image could not be compared with this commit's runner/lima: ${unread}`);
    }
    d.imageUnread = unread;
  }
  if (old !== last) {
    d.log(`runner: ${old ?? "the Lima image is the one this commit's runner/lima makes"}`);
    d.saidOfImage = old;
  }
  return d.server.lease({
    limited, config_hash: d.configHash, version: d.version ?? null, protocol: RUNNER_PROTOCOL,
    ...(old !== null ? { old_image: true } : {}),
  });
}

// True if the server took the request, and the report of any job it brought, and the worker is not limited.
export async function leaseOnce(d: LeaseDeps, worker: Worker, stop: AbortSignal): Promise<boolean> {
  if (d.limited) return limitedOnce(d, d.limited, worker, stop).then(() => false);
  let grant: LeaseGrant | null;
  try {
    grant = await leaseRequest(d, false);
  } catch (e) {
    d.log(`runner: lease: ${String(e)}`);
    return sleep(5_000, stop).then(() => false);
  }
  if (grant === null) return true;
  const g = grant;
  const lost = new AbortController();
  const signal = AbortSignal.any([lost.signal, stop]);
  let github = g.github;
  const seenGithubTokens = new Set<string>([g.github.token]);
  const beating = new AbortController();
  const beats = every(g.heartbeat_s * 1000, beating.signal, async () => {
    const r = await d.server.heartbeat({ job: g.job, token: g.token }).catch((e: unknown) => {
      d.log(`runner: J${g.job}: heartbeat: ${String(e)}`);
      return null;
    });
    if (r === null) return;
    if (!r.live) {
      d.log(`runner: J${g.job}: lease lost, killing the sandbox`);
      lost.abort();
      beating.abort(); // the lease is dead; stop beating it
    } else if (r.github !== null) {
      github = r.github;
      seenGithubTokens.add(r.github.token);
    }
  });
  try {
    d.log(`runner: J${g.job}: ${g.kind} for T${g.inputs.ticket.id}`);
    const result = await worker.run({ grant: g, githubToken: () => github.token, githubTokens: () => [...seenGithubTokens], signal });
    d.log(`runner: J${g.job}: failed_step ${result.failed_step ?? "none"}`);
    if (result.failed_step === "account") limit(d, g.inputs.model);
    for (let wait = 1_000; !signal.aborted;) {
      try {
        const reply = await d.server.report({ job: g.job, token: g.token, result });
        d.log(`runner: J${g.job}: report ${reply.accepted ? "accepted" : `refused: ${reply.reason}`}`);
        return reply.accepted && !d.limited;
      } catch (err) {
        if (isFinal(err)) {
          d.log(`runner: J${g.job}: report rejected (${err.status}${err.reason === "" ? "" : `: ${err.reason}`}); not retrying`);
          return false;
        }
        d.log(`runner: J${g.job}: report: ${undelivered(err)}`);
      }
      await sleep(wait, signal);
      wait = Math.min(wait * 2, 30_000);
    }
  } catch (e) {
    if (!(e instanceof LeaseLost)) d.log(`runner: J${g.job}: ${String(e)}`);
  } finally {
    beating.abort();
    await beats;
  }
  return false;
}

// Why a report is sent again, in one line of our own: never the answer's text, which has no bound and may hold a line break.
function undelivered(err: unknown): string {
  if (err instanceof ServerHttpError) return `${err.name}: server report: ${err.status}`;
  return err instanceof SyntaxError ? "SyntaxError: the answer is not JSON" : String(err);
}

// A limited runner takes no work, even if offered: the lease expires.
async function limitedOnce(d: LeaseDeps, limited: Limited, worker: Worker, stop: AbortSignal): Promise<void> {
  const grant = await leaseRequest(d, true).catch((e: unknown) => (d.log(`runner: lease: ${String(e)}`), null));
  if (grant !== null) d.log(`runner: J${grant.job}: offered while limited, not taken`);
  if (Date.now() >= limited.probeAt) {
    if ((await worker.probe(limited.model, stop)) === true) {
      d.limited = null;
      return d.log("runner: the model account passed its probe: no longer limited");
    }
    limited.probeAt = Date.now() + d.config.agent.probe_s * 1000;
  }
  await sleep(Math.min(LIMITED_PAUSE_MS, Math.max(0, limited.probeAt - Date.now())), stop);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { mac } = await import("./mac.ts");
  const stop = new AbortController();
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => stop.abort());
  process.exitCode = await main(process.argv.slice(2), process.env, mac, stop.signal, boundedLog(process.env["RUNNER_LOG"]));
}
