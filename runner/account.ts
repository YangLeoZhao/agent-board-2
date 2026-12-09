// The model account: the subscription token, the probe that tells a failing
// account from a failing session, and the search that keeps the token in.
//
// The token is a year-long login to the whole subscription, and it sits in
// the environment of a process that runs model-written code. A session that
// is tricked, by a ticket, a file or a CI log, could read it. So:
//   - the network: the sandbox reaches only the model API and the listed
//     package registries (runner/lima/template.yaml);
//   - a commit, the `note`, the findings: `holdsToken` searches them, raw,
//     URL-encoded, base64-encoded and JSON-escaped, before the host commits
//     and before anything is reported. A match fails the job as `model`;
//   - the disk: the token goes to the agent process only, and the sandbox is
//     destroyed after the job. Every job gets a new one.
// Still open: a registry that accepts uploads, and misuse of the
// subscription while a session runs. A suspected token is revoked; a token of
// an account used only by the factory limits what a leak exposes.
//
// Claude Code reports a usage limit, a rate limit or a refused token only as
// text. The runner does not read it. After a failed session it runs the
// `probe` command, one turn on the same token in the same sandbox: a pass
// means the session failed on its own (`model`), a fail that the account
// did (`account`), and the runner is then limited until a probe passes.

import { constants as C } from "node:fs";
import { open } from "node:fs/promises";
import type { Config } from "../core/types.ts";
import { runAgent, type Fill } from "./agent.ts";
import type { Sandbox, Sandboxes } from "./sandbox.ts";

// Each would silently replace the subscription token: Claude Code ranks an
// API key, another provider, or an apiKeyHelper above CLAUDE_CODE_OAUTH_TOKEN.
export const FORBIDDEN_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] as const;

export function envRefusals(env: Readonly<Record<string, string | undefined>>): string[] {
  const set = Object.keys(env).filter((k) => env[k] !== undefined && ((FORBIDDEN_ENV as readonly string[]).includes(k) || k.startsWith("CLAUDE_CODE_USE_")));
  return set.length === 0 ? [] : [`${set.sort().join(", ")} set: each would replace the subscription token`];
}

// An apiKeyHelper reaches the agent only through settings. The sandbox's
// HOME is empty and `--setting-sources user` leaves the tree's out, so the
// one way left is the command line.
export function templateRefusals(agent: Config["agent"]): string[] {
  const bad: string[] = [];
  for (const k of ["build", "review", "probe"] as const) {
    for (const arg of agent[k]) {
      if (/^--settings(=|$)/.test(arg) || /apiKeyHelper/i.test(arg)) bad.push(`config.agent.${k}: ${arg.slice(0, 40)} could give the agent an apiKeyHelper`);
    }
  }
  return bad;
}

// A regular file of the runner's own user, with no group or other permission.
// The checks are on the descriptor that is read, so the file cannot be
// swapped between them. No error quotes the file's contents.
export async function readToken(file: string, uid: number = process.getuid!()): Promise<string> {
  const f = await open(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK).catch((e: NodeJS.ErrnoException) => {
    throw new Error(`token_file: ${e.code === "ELOOP" ? "is a symlink" : `cannot be opened (${e.code})`}`);
  });
  try {
    const st = await f.stat();
    if (!st.isFile()) throw new Error("token_file: is not a regular file");
    if (st.uid !== uid) throw new Error(`token_file: is owned by uid ${st.uid}, not the runner's ${uid}`);
    if ((st.mode & 0o077) !== 0) throw new Error(`token_file: mode ${(st.mode & 0o777).toString(8)} gives group or others access; chmod 600 it`);
    const token = (await f.readFile("utf8")).trim();
    if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("token_file: must hold printable ASCII with no spaces");
    return token;
  } finally {
    await f.close();
  }
}

// The token as it would appear raw, URL-encoded, base64-encoded (at each of
// the three alignments in a longer stream, and in the URL-safe alphabet), and
// JSON-escaped.
export function tokenForms(token: string): string[] {
  const bytes = Buffer.from(token);
  const url = encodeURIComponent(token);
  const forms = [token, url, url.replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase()), JSON.stringify(token).slice(1, -1)];
  for (let k = 0; k < 3; k++) {
    const b64 = Buffer.concat([Buffer.alloc(k), bytes]).toString("base64");
    const inner = b64.slice(Math.ceil((8 * k) / 6), Math.floor((8 * (k + bytes.length)) / 6));
    forms.push(inner, inner.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  return [...new Set(forms)].filter((f) => f.length > 0);
}

export function holdsToken(data: string | Uint8Array, token: string): boolean {
  const buf = typeof data === "string" ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return tokenForms(token).some((f) => buf.includes(f));
}

// The note a job reports in place of one that held the token.
export const LEAK_NOTE = "the runner found the model token in what the session produced: nothing was committed or sent";

// The probe's own wall clock: one turn, no tools.
export const PROBE_WALL_MS = 120_000;

// One turn on the token in `sandbox`. True when the account works.
export async function probe(sandbox: Sandbox, config: Config, model: string, token: string, log: (l: string) => void): Promise<boolean> {
  const fill: Fill = { "{prompt}": "Reply with the single word ok.", "{model}": model, "{effort}": config.models.effort, "{max_turns}": "1" };
  const ok = (await runAgent(sandbox, config.agent.probe, fill, token, PROBE_WALL_MS)).ok;
  log(`runner: the probe ${ok ? "passed" : "failed"}`);
  return ok;
}

// The probe on the timer, in a fresh sandbox, on the model of the job that
// failed. A sandbox that cannot be made is a failed probe: the runner stays
// limited and tries again.
export async function probeFresh(sandboxes: Sandboxes, config: Config, model: string, token: string, log: (l: string) => void, stop: AbortSignal): Promise<boolean> {
  let sandbox: Sandbox | null = null;
  const kill = () => void sandbox?.destroy().catch(() => {});
  stop.addEventListener("abort", kill);
  try {
    sandbox = await sandboxes.create();
    if (stop.aborted) return false;
    return await probe(sandbox, config, model, token, log);
  } catch (e) {
    log(`runner: the probe could not run: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  } finally {
    stop.removeEventListener("abort", kill);
    await (sandbox as Sandbox | null)?.destroy().catch(() => {});
  }
}
