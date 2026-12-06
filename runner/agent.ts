// Starts the agent program inside a sandbox and reads how the session ended.
// The command is data: a template from config whose four placeholders each
// fill one whole argument. The outcome is read from three mechanical things:
// the exit code, the `subtype` of the final `result` line, and the wall clock.
// The line's `is_error` too: Claude Code 2.1.337 ends a run refused for its
// token with `subtype: "success"` and `is_error: true`.
// The final message and its token counts are recorded and decide nothing.

import type { Usage } from "../core/types.ts";
import type { Sandbox } from "./sandbox.ts";

export const PLACEHOLDERS = ["{prompt}", "{model}", "{effort}", "{max_turns}"] as const;
type Placeholder = (typeof PLACEHOLDERS)[number];
export type Fill = Record<Placeholder, string>;

// Each would silently replace the subscription token (§9 of the design, as built).
export const FORBIDDEN_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] as const;

export const NOTE_MAX = 2000;

export function fillTemplate(template: readonly string[], fill: Fill): string[] {
  return template.map((arg) => {
    if ((PLACEHOLDERS as readonly string[]).includes(arg)) return fill[arg as Placeholder];
    if (/[{}]/.test(arg)) throw new Error(`agent template: ${arg} is not a placeholder`);
    return arg;
  });
}

// The agent's whole environment. Nothing is inherited from the host.
export function agentEnv(token: string, sandbox: Sandbox): Record<string, string> {
  return {
    CLAUDE_CODE_OAUTH_TOKEN: token,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    PATH: sandbox.path,
    HOME: sandbox.home,
    LANG: "C.UTF-8",
    TERM: "dumb",
  };
}

export interface Outcome {
  ok: boolean;
  note: string | null;
  usage: Usage | null;
  result: Record<string, unknown> | null; // the final `result` line, for the hand check
}

export async function runAgent(
  sandbox: Sandbox,
  template: readonly string[],
  fill: Fill,
  token: string,
  wallMs: number,
): Promise<Outcome> {
  const run = await sandbox.exec(fillTemplate(template, fill), {
    cwd: sandbox.work,
    env: agentEnv(token, sandbox),
    timeoutMs: wallMs,
  });
  const result = lastResult(run.stdout);
  return {
    ok: !run.timedOut && run.code === 0 && result?.["subtype"] === "success" && result["is_error"] !== true,
    note: typeof result?.["result"] === "string" ? result["result"].slice(0, NOTE_MAX) : null,
    usage: result === null ? null : usage(result),
    result,
  };
}

// The last non-empty line of output, if it is a `result` message.
function lastResult(stdout: string): Record<string, unknown> | null {
  const line = stdout.trimEnd().split("\n").at(-1) ?? "";
  try {
    const v: unknown = JSON.parse(line);
    return isRecord(v) && v["type"] === "result" ? v : null;
  } catch {
    return null;
  }
}

function usage(result: Record<string, unknown>): Usage | null {
  const u = result["usage"];
  if (!isRecord(u)) return null;
  const counts = [
    u["input_tokens"], u["output_tokens"], u["cache_read_input_tokens"],
    u["cache_creation_input_tokens"], result["num_turns"],
  ];
  if (!counts.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)) return null;
  const [input, output, cache_read, cache_write, turns] = counts as number[];
  return { input: input!, output: output!, cache_read: cache_read!, cache_write: cache_write!, turns: turns! };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
