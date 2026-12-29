// The Devin adapter: a worker registered with `build:devin` and `review` (issue #338).
// It leases, heartbeats and reports through the runner's own loop (main.ts
// leaseOnce) and drives one Devin session per job (devin.ts). Usage:
//   node runner/devin-main.ts devin.json
// devin.json: {name (as registered: runner-add <name>), server, credential_file, key_file, settings_file, work_dir,
// github_api, git_url, factory_config, devin_api ("https://api.devin.ai")}.
// key_file holds the Devin API key: a regular file of the adapter's user,
// mode 600, read once at start and never from the environment or a flag.
// settings_file: {"org_id": "org-...", "max_acu_limit": n, "devin_mode"?: one of DEVIN_MODES, default fusion,
// "devin_mode_hard"?: one of DEVIN_MODES, for a hard ticket, default ultra}.
// After a job fails as `account` the adapter is limited, as the runner is; its
// probe is one sweep of its sessions (endStray), which passes once the API takes the key.
// A session suspended because the account has nothing left needs more: the probe
// passes only once a tiny session has run (Quota, askQuota), asked once an hour.
// A file in work_dir, quota-<name>, keeps that across a restart.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../core/config.ts";
import { holdsToken, readToken } from "./account.ts";
import { ADAPTER_NAME, adapterTag, askQuota, DevinApi, DevinApiError, endStray, Quota, runDevinJob } from "./devin.ts";
import { GITHUB_TIMEOUT_MS, GitHubPulls } from "./git.ts";
import { boundedLog } from "./log-file.ts";
import { clearLeft, leaseOnce, limit, readCommit, type LeaseDeps, type Os, type Worker } from "./main.ts";
import { HttpServer } from "./server.ts";

const KEYS = ["name", "server", "credential_file", "key_file", "settings_file", "work_dir", "github_api", "git_url", "factory_config", "devin_api"] as const;
type AdapterConfig = Record<(typeof KEYS)[number], string>;

export const KEY_IN_LOG = "runner: a log line held the Devin API key; it is not written";

export interface Adapter {
  deps: LeaseDeps;
  worker: Worker;
}

export async function main(
  args: readonly string[],
  os: Os,
  stop: AbortSignal,
  log: (line: string) => void = (l) => console.log(l),
  pollMs?: number,
  quotaMs?: number,
): Promise<number> {
  let a: Adapter;
  try {
    a = await start(args, log, pollMs, quotaMs);
  } catch (e) {
    log(`devin: refusing to start: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const awake = await os.keepAwake(process.pid);
  try {
    while (!stop.aborted) await leaseOnce(a.deps, a.worker, stop);
  } finally {
    awake.stop();
  }
  return 0;
}

export async function start(args: readonly string[], rawLog: (l: string) => void, pollMs?: number, quotaMs?: number): Promise<Adapter> {
  if (args.length !== 1) throw new Error("usage: devin-main.ts <devin.json>");
  const c = adapterConfig(JSON.parse(await readFile(args[0]!, "utf8")));
  if (!ADAPTER_NAME.test(c.name)) throw new Error("devin config: name: lowercase letters, digits and hyphens, at most 32");
  const apiKey = await readToken(c.key_file, process.getuid!(), "key_file");
  // Every line is searched for the key before it is written.
  const log = (l: string) => rawLog(holdsToken(l, apiKey) ? KEY_IN_LOG : l);
  const settings = parseSettings(JSON.parse(await readFile(c.settings_file, "utf8")));
  const rawConfig = await readFile(c.factory_config, "utf8");
  const parsed = parseConfig(JSON.parse(rawConfig));
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const config = parsed.config;
  await clearLeft(c.work_dir, Date.now(), log);
  const credential = (await readFile(c.credential_file, "utf8")).trim();
  if (!/^[\x21-\x7e]+$/.test(credential)) throw new Error("credential_file: must hold printable ASCII with no spaces");
  const devin = new DevinApi(c.devin_api, settings.org_id, apiKey);
  // Before any lease: an adapter killed mid-job left its session running.
  const tag = adapterTag(config.repo.name, c.name);
  await endStray(devin, log, tag).catch((e: unknown) => {
    if (e instanceof DevinApiError && (e.status === 401 || e.status === 403)) throw new Error(`the Devin API refused the key (${e.status})`);
    log(`devin: could not look for stray sessions: ${e instanceof Error ? e.message : String(e)}`);
  });
  // While the account has nothing left, this file says so: a restart is limited from its first lease request.
  const quota = new Quota(quotaMs, join(c.work_dir, `quota-${c.name}`), log);
  const version = await readCommit(fileURLToPath(new URL("..", import.meta.url)));
  const deps: LeaseDeps = {
    server: new HttpServer(c.server, credential, config),
    config,
    configHash: createHash("sha256").update(rawConfig).digest("hex"),
    log,
    version,
    ...(quota.out ? { limited: { probeAt: 0, model: config.models.build } } : {}),
  };
  if (quota.out) log(`devin: the account had nothing left: limited, asking ${Date.now() < quota.askAt ? `at ${new Date(quota.askAt).toISOString()}` : "at once"}`);
  const worker: Worker = {
    run: ({ grant, githubToken, githubTokens, signal }) => runDevinJob({
      grant, config, devin, apiKey, maxAcu: settings.max_acu_limit, mode: settings.devin_mode ?? DEFAULT_DEVIN_MODE,
      modeHard: settings.devin_mode_hard ?? DEFAULT_DEVIN_MODE_HARD, name: c.name,
      workDir: join(c.work_dir, `job-${grant.job}-${grant.token}`),
      gitUrl: c.git_url.replace("{repo}", grant.inputs.repo),
      githubToken, githubTokens, quota,
      // A leak whose session may still be alive: limited as after an `account` failure, so the probe's sweep ends it.
      unended: () => limit(deps, grant.inputs.model),
      pulls: new GitHubPulls(c.github_api, grant.inputs.repo, config.repo.main, githubToken, signal, GITHUB_TIMEOUT_MS),
      signal, log, ...(pollMs === undefined ? {} : { pollMs }),
    }),
    // The probe's read is also a sweep: a limited adapter still ends a stray session.
    // It runs before any quota session is made, so it never ends that one.
    probe: async (_model, stop) => {
      const swept = await endStray(devin, log, tag).then(() => true, (e: unknown) => (e instanceof DevinApiError && (e.status === 401 || e.status === 403) ? false : null));
      if (swept !== true || !quota.out) return swept;
      if (Date.now() < quota.askAt) return false;
      quota.gone();
      const back = await askQuota({ devin, log, tag, ...(pollMs === undefined ? {} : { pollMs }) }, stop);
      if (back === true) quota.back();
      return back;
    },
  };
  log(`devin: started, org ${settings.org_id}, max_acu_limit ${settings.max_acu_limit}, mode ${settings.devin_mode ?? DEFAULT_DEVIN_MODE}, hard mode ${settings.devin_mode_hard ?? DEFAULT_DEVIN_MODE_HARD}`);
  return { deps, worker };
}

function adapterConfig(v: unknown): AdapterConfig {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const bad = [
    ...KEYS.filter((k) => typeof o[k] !== "string" || o[k] === "").map((k) => `${k}: must be a non-empty string`),
    ...Object.keys(o).filter((k) => !(KEYS as readonly string[]).includes(k)).map((k) => `${k}: unknown key`),
  ];
  if (bad.length > 0) throw new Error(`devin config: ${bad.join("; ")}`);
  return o as AdapterConfig;
}

// The session modes Devin's API documents for devin_mode.
export const DEVIN_MODES = ["normal", "fast", "fusion", "lite", "ultra", "fast-ultra", "swe-2-medium", "swe-2-high", "swe-2-max"] as const;
export type DevinMode = (typeof DEVIN_MODES)[number];
export const DEFAULT_DEVIN_MODE: DevinMode = "fusion";
export const DEFAULT_DEVIN_MODE_HARD: DevinMode = "ultra";

type Settings = { org_id: string; max_acu_limit: number; devin_mode?: DevinMode; devin_mode_hard?: DevinMode };
const SETTINGS_KEYS = ["org_id", "max_acu_limit", "devin_mode", "devin_mode_hard"];

export function parseSettings(v: unknown): Settings {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const bad = [
    ...(typeof o.org_id === "string" && /^org-[A-Za-z0-9_-]+$/.test(o.org_id) ? [] : ["org_id: must be the organization id, org-..."]),
    ...(Number.isSafeInteger(o.max_acu_limit) && (o.max_acu_limit as number) > 0 ? [] : ["max_acu_limit: must be a positive integer"]),
    ...(!("devin_mode" in o) || (DEVIN_MODES as readonly unknown[]).includes(o.devin_mode) ? [] : [`devin_mode: must be one of ${DEVIN_MODES.join(", ")}`]),
    ...(!("devin_mode_hard" in o) || (DEVIN_MODES as readonly unknown[]).includes(o.devin_mode_hard) ? [] : [`devin_mode_hard: must be one of ${DEVIN_MODES.join(", ")}`]),
    ...Object.keys(o).filter((k) => !SETTINGS_KEYS.includes(k)).map((k) => `${k}: unknown key`),
  ];
  if (bad.length > 0) throw new Error(`settings_file: ${bad.join("; ")}`);
  return o as Settings;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { mac } = await import("./mac.ts");
  const stop = new AbortController();
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => stop.abort());
  process.exitCode = await main(process.argv.slice(2), mac, stop.signal, boundedLog(process.env["RUNNER_LOG"]));
}
