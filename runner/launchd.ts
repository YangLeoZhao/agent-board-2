// The runner as a launchd job: a LaunchDaemon run as the runner's macOS user, so it
// starts when the Mac boots, before and without anyone logging in, and launchd starts it
// again whenever it exits (KeepAlive). It holds no secret: the runner reads its
// credential and the model token from the files runner.json names (runner/main.ts).
//   node runner/launchd.ts --user U --home H --node N --repo R --runner-json J --log L [--name N]
// prints the plist (--name: a second runner on the same Mac, labelled LABEL-N); scripts/runner-service/install.sh writes it to /Library/LaunchDaemons.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const LABEL = "com.agentboard2.runner";
// The Devin adapter (runner/devin-main.ts), beside the runner: `--worker devin`.
export const DEVIN_LABEL = "com.agentboard2.devin";
export const PLIST = `/Library/LaunchDaemons/${LABEL}.plist`;
// Homebrew's on an Intel Mac first: node and limactl (setup record 2.1).
export const PATH = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export interface Params {
  readonly user: string;
  readonly home: string;
  readonly node: string;
  readonly repo: string;
  readonly runnerJson: string;
  readonly log: string;
  readonly worker?: "runner" | "devin";
  readonly name?: string;
}

const TEMPLATE = readFileSync(new URL("launchd/runner.plist", import.meta.url), "utf8");
const KEYS = { USER: "user", HOME: "home", NODE: "node", REPO: "repo", RUNNER_JSON: "runnerJson", LOG: "log" } as const;

export function plist(p: Params): string {
  if (!/^[a-z_][a-z0-9_-]*$/.test(p.user)) throw new Error(`--user: not a macOS user name: ${p.user}`);
  for (const field of Object.values(KEYS)) {
    const v = p[field];
    if (field !== "user" && !/^\/[\w./ -]*$/.test(v)) throw new Error(`--${field.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}: must be an absolute path: ${v}`);
  }
  const devin = p.worker === "devin";
  if (p.name !== undefined && (devin || !/^[a-z][a-z0-9-]{0,31}$/.test(p.name) || p.name === "devin")) throw new Error(`--name: a runner's name, [a-z][a-z0-9-]{0,31}, not devin, without --worker devin: ${p.name}`);
  const vars: Record<string, string> = { LABEL: devin ? DEVIN_LABEL : p.name !== undefined ? `${LABEL}-${p.name}` : LABEL, PROGRAM: devin ? "runner/devin-main.ts" : "runner/main.ts", PATH, ...Object.fromEntries(Object.entries(KEYS).map(([k, f]) => [k, p[f]])) };
  return TEMPLATE.replace(/\{\{(\w+)\}\}/g, (_, k: string) => {
    if (!(k in vars)) throw new Error(`runner/launchd/runner.plist: no value for {{${k}}}`);
    return vars[k]!.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  });
}

const FLAGS = { "--user": "user", "--home": "home", "--node": "node", "--repo": "repo", "--runner-json": "runnerJson", "--log": "log" } as const;

export function parseArgs(args: readonly string[]): Params {
  const out: Partial<Record<keyof Params, string>> = {};
  const w = args.indexOf("--worker");
  if (w >= 0) {
    if (args[w + 1] !== "runner" && args[w + 1] !== "devin") throw new Error("--worker: runner or devin");
    out.worker = args[w + 1] as "runner" | "devin";
    args = [...args.slice(0, w), ...args.slice(w + 2)];
  }
  const n = args.indexOf("--name");
  if (n >= 0) {
    out.name = args[n + 1] ?? "";
    args = [...args.slice(0, n), ...args.slice(n + 2)];
  }
  for (let i = 0; i < args.length; i += 2) {
    const f = FLAGS[args[i] as keyof typeof FLAGS];
    if (f === undefined || args[i + 1] === undefined) throw new Error(`usage: launchd.ts ${Object.keys(FLAGS).map((k) => `${k} <value>`).join(" ")}`);
    out[f] = args[i + 1]!;
  }
  const missing = Object.entries(FLAGS).filter(([, f]) => out[f] === undefined).map(([k]) => k);
  if (missing.length > 0) throw new Error(`missing ${missing.join(", ")}`);
  return out as Params;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(plist(parseArgs(process.argv.slice(2))));
  } catch (e) {
    console.error(`launchd.ts: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 2;
  }
}
