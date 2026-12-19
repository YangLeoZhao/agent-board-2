// The command line: `node scripts/github-probes/main.ts [all | <probe name>]`.
// The ids are not secret; they are in research/setup-record.md.
import type { Probe } from "./sandbox.ts";
import { rehearsalRunning, runProbes, select } from "./run.ts";

export interface Io {
  api: string;
  out: string;
  log(line: string): void;
  mask(secret: string): void;
}

const key = (env: Record<string, string | undefined>, name: string): string => {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

// Returns the exit code: 0 when every probe passed or answered, 1 otherwise.
export async function cli(
  args: readonly string[],
  env: Record<string, string | undefined>,
  probes: readonly Probe[],
  io: Io,
): Promise<number> {
  const chosen = select(probes, args[0] ?? "all");
  const cfg = {
    ...io,
    repo: "YangLeoZhao/factory-sandbox",
    run: Date.now().toString(36),
    apps: {
      builder: { name: "builder", id: "6086318", installation: "189734175", key: key(env, "PROBE_BUILDER_APP_KEY") },
      reviewer: { name: "reviewer", id: "6086491", installation: "189738916", key: key(env, "PROBE_REVIEWER_APP_KEY") },
    },
  };
  const busy = await rehearsalRunning(cfg);
  if (busy !== null) {
    io.log(`refused: ${busy}`);
    return 1;
  }
  const results = await runProbes(cfg, chosen);
  return results.every((r) => r.status === "pass" || r.status === "answered") ? 0 : 1;
}
