// Starts the agent program inside a sandbox and reads how the session ended.
// The command is data: a template from config whose four placeholders each
// fill one whole argument. The outcome is read from three mechanical things:
// the exit code, the `subtype` of the final `result` line, and the wall clock.
// The line's `is_error` too: Claude Code 2.1.337 ends a run refused for its
// token with `subtype: "success"` and `is_error: true`.
// The final message is recorded and decides nothing. Token counts and turns
// are summed over every `result` line: a session can print more than one.

import { sessionLine, type SessionFailure } from "../core/reasons.ts";
import type { Usage } from "../core/types.ts";
import { scrubText, TERMINAL_SEQUENCE } from "../server/log.ts";
import { holdsToken } from "./account.ts";
import { scrubSecrets } from "./git.ts";
import type { ExecResult, Sandbox } from "./sandbox.ts";
import { exitOf } from "./work.ts";

export const PLACEHOLDERS = ["{prompt}", "{model}", "{effort}", "{max_turns}"] as const;
type Placeholder = (typeof PLACEHOLDERS)[number];
export type Fill = Record<Placeholder, string>;

export const NOTE_MAX = 2000;
const TAIL_LINES = 5;
const TAIL_LINE_MAX = 160;

export function fillTemplate(template: readonly string[], fill: Fill): string[] {
  return template.map((arg) => {
    if ((PLACEHOLDERS as readonly string[]).includes(arg)) return fill[arg as Placeholder];
    if (/[{}]/.test(arg)) throw new Error(`agent template: ${arg} is not a placeholder`);
    return arg;
  });
}

// The Bash tool's limit of one command: `defaultMs` when the model names none, `maxMs` the most it may ask for.
export interface BashLimits { defaultMs: number; maxMs: number }
// A build: both below its wall limit (limits.build.wall_s, 2700 s).
export const BUILD_BASH: BashLimits = { defaultMs: 900_000, maxMs: 1_500_000 };
// A review: a full local test run fits, and one runaway command leaves most of
// its wall limit (limits.review.wall_s, 1200 s). CI runs conformance and the model check.
export const REVIEW_BASH: BashLimits = { defaultMs: 300_000, maxMs: 300_000 };

// The agent's whole environment. Nothing is inherited from the host.
// The sandbox's own variables come first, so none can replace the runner's.
export function agentEnv(token: string, sandbox: Sandbox, bash: BashLimits = BUILD_BASH): Record<string, string> {
  return {
    ...sandbox.env,
    CLAUDE_CODE_OAUTH_TOKEN: token,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    BASH_DEFAULT_TIMEOUT_MS: String(bash.defaultMs),
    BASH_MAX_TIMEOUT_MS: String(bash.maxMs),
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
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
  failure: string | null; // why the session was judged failed (scrubbed), null when ok
}

export async function runAgent(
  sandbox: Sandbox,
  template: readonly string[],
  fill: Fill,
  token: string,
  wallMs: number,
  timing?: (name: string, ms: number) => void,
  long?: LongCommand,
  bash: BashLimits = BUILD_BASH,
  secrets: () => readonly string[] = () => [token],
): Promise<Outcome> {
  const startedAt = Date.now();
  const commands = timing === undefined && long === undefined ? null : new CommandTimings(timing ?? (() => {}), long ?? (() => {}));
  const run = await sandbox.exec(fillTemplate(template, fill), {
    cwd: sandbox.work,
    env: agentEnv(token, sandbox, bash),
    timeoutMs: wallMs,
    ...(commands === null ? {} : { onStdout: (chunk: Buffer) => { try { commands.push(chunk); } catch {} } }),
  });
  try { commands?.flush(); } catch {}
  const durationMs = Math.max(0, Date.now() - startedAt);
  const result = lastResult(run.stdout);
  const results = resultLines(run.stdout);
  const ok = !run.timedOut && run.code === 0 && result?.["subtype"] === "success" && result["is_error"] !== true;
  const rawNote = typeof result?.["result"] === "string" ? result["result"] : null;
  const diag = ok ? null : formatFailure(run, result, results.length, wallMs, durationMs, token);
  // A session its limit ended, or that ended with no result line, says which commands it had run.
  const account = diag === null || commands === null || !(run.timedOut || result === null)
    ? null
    : accountOf(commands, run.timedOut, secrets, token);
  const failure = diag === null ? null : `${diag.summary}\n${account === null ? "" : `${account}\n`}${diag.tailBlock}`;
  const note = ok
    ? (rawNote === null ? null : rawNote.slice(0, NOTE_MAX))
    : formatFailedNote(diag!.summary, account, diag!.tailBlock, rawNote);
  return {
    ok,
    note,
    usage: summedUsage(results),
    result,
    failure,
  };
}

export const TIMING_LINE_MAX = 64 * 1024;
export const TIMING_PENDING_MAX = 128;

// One command that ended or was cut off: `n` its place in that order, `at` when, in ms from the session's start.
interface Ran { readonly n: number; readonly command: string; readonly ms: number; readonly exit: number | null; readonly ended: boolean; readonly at: number }
// What `CommandTimings` kept: the last KEEP_LAST and the KEEP_LONGEST longest before them, each in the order it ended.
export interface CommandsRan {
  readonly count: number;
  readonly busyMs: number; // with one command or more running
  readonly sessionMs: number;
  readonly longest: readonly Ran[];
  readonly last: readonly Ran[];
}
const KEEP_LAST = 2;
const KEEP_LONGEST = 3;

// Each Bash command as it ends: its exit code, or null when it is not known (core/work.ts). `ended` is false for
// one still running when the session ended.
export type LongCommand = (command: string, ms: number, ended: boolean, exit: number | null) => void;

// A command ends at its answer. One whose answer is not read (longer than TIMING_LINE_MAX) ends when the model's next
// message comes: an assistant line with another message `id`, of the same agent (`parent_tool_use_id`: a subagent's
// lines carry the Task call's, and two subagents may run at once). Two commands of one message are both open.
class CommandTimings {
  private text = "";
  private dropping = false;
  private readonly started = new Map<string, { at: number; name: string; command: string; message: unknown; agent: unknown }>();
  private readonly emit: (name: string, ms: number) => void;
  private readonly long: LongCommand;
  private readonly from = performance.now();
  private to: number | null = null;
  private count = 0;
  private busyMs = 0;
  private busySince = 0;
  private last: Ran[] = [];
  private longest: Ran[] = [];

  constructor(emit: (name: string, ms: number) => void, long: LongCommand) {
    this.emit = emit;
    this.long = long;
  }

  ran(): CommandsRan {
    const sessionMs = Math.max(0, (this.to ?? performance.now()) - this.from);
    return { count: this.count, busyMs: this.busyMs, sessionMs, longest: [...this.longest].sort((a, b) => a.n - b.n), last: [...this.last] };
  }

  private kept(command: string, ms: number, ended: boolean, exit: number | null, now: number): void {
    this.last.push({ n: this.count++, command, ms, exit, ended, at: now - this.from });
    if (this.last.length <= KEEP_LAST) return;
    this.longest.push(this.last.shift()!);
    this.longest.sort((a, b) => b.ms - a.ms || a.n - b.n);
    this.longest.length = Math.min(this.longest.length, KEEP_LONGEST);
  }

  push(chunk: Buffer): void {
    let part = chunk.toString("utf8");
    for (;;) {
      const nl = part.indexOf("\n");
      if (nl === -1) {
        if (!this.dropping) {
          if (this.text.length + part.length > TIMING_LINE_MAX) {
            this.text = "";
            this.dropping = true;
          } else {
            this.text += part;
          }
        }
        return;
      }
      const head = part.slice(0, nl);
      part = part.slice(nl + 1);
      if (this.dropping) {
        this.dropping = false;
        this.text = "";
        continue;
      }
      if (this.text.length + head.length <= TIMING_LINE_MAX) {
        this.line(this.text + head);
      }
      this.text = "";
    }
  }

  flush(): void {
    if (!this.dropping && this.text !== "") this.line(this.text);
    this.text = "";
    this.dropping = false;
    const now = performance.now();
    if (this.started.size > 0) this.busyMs += now - this.busySince;
    for (const start of this.started.values()) {
      const ms = Math.round(Math.max(0, now - start.at));
      this.kept(start.command, ms, false, null, now);
      this.long(start.command, ms, false, null);
    }
    this.started.clear();
    this.to = now;
  }

  private end(id: string, exit: number | null): void {
    const start = this.started.get(id);
    if (start === undefined) return;
    this.started.delete(id);
    const now = performance.now();
    const ms = Math.round(Math.max(0, now - start.at));
    if (this.started.size === 0) this.busyMs += now - this.busySince;
    this.kept(start.command, ms, true, exit, now);
    this.emit(start.name, ms);
    this.long(start.command, ms, true, exit);
  }

  private line(line: string): void {
    let event: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(line);
      if (!isRecord(value)) return;
      event = value;
    } catch {
      return;
    }
    const message = event["message"];
    if (!isRecord(message)) return;
    const messageId = message["id"];
    const agent = event["parent_tool_use_id"] ?? null;
    if (event["type"] === "assistant" && typeof messageId === "string") {
      for (const [id, start] of [...this.started]) {
        if (typeof start.message === "string" && start.message !== messageId && start.agent === agent) this.end(id, null);
      }
    }
    if (!Array.isArray(message["content"])) return;
    for (const item of message["content"]) {
      if (!isRecord(item)) continue;
      if (event["type"] === "assistant" && item["type"] === "tool_use" && item["name"] === "Bash") {
        const id = item["id"];
        const input = item["input"];
        if (typeof id === "string" && isRecord(input) && typeof input["command"] === "string") {
          if (!this.started.has(id) && this.started.size >= TIMING_PENDING_MAX) {
            const oldest = this.started.keys().next().value;
            if (oldest !== undefined) this.started.delete(oldest);
          }
          if (this.started.size === 0) this.busySince = performance.now();
          this.started.set(id, { at: performance.now(), name: bashName(input["command"]), command: input["command"], message: messageId, agent });
        }
      }
      if (event["type"] === "user" && item["type"] === "tool_result" && typeof item["tool_use_id"] === "string") {
        this.end(item["tool_use_id"], exitOf(item["is_error"], item["content"]));
      }
    }
  }
}

// A command that ran this long is named in the runner's log, by its first COMMAND_WORDS_MAX characters.
export const LONG_COMMAND_MS = 120_000;
export const COMMAND_WORDS_MAX = 120;

// A command's first words, for the runner's log: scrubbed before the cut, since
// a secret cut in half is no longer recognised. Each cleaning is the runner's rule,
// then the server's (scrubText), so the log is cleaned as the doctor's text is.
// Cleaned twice: as it is, which finds what stands right after a terminal sequence,
// or a token that one splits; then again with the sequences out, which finds a
// secret one split. What is left holding a job's secret in a form holdsToken knows
// is redacted whole; the check is on what is left, so a secret written plainly
// loses only its place.
export function commandWords(command: string, secrets: readonly string[], token: string): string {
  if (holdsToken(command, token)) return "[redacted]";
  const clean = (text: string) => scrubText(scrubSecrets(text, secrets));
  const plain = clean(clean(command).replace(TERMINAL_JUNK, ""));
  if (secrets.some((s) => holdsToken(plain, s))) return "[redacted]";
  const words = Array.from(plain.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim()).slice(0, COMMAND_WORDS_MAX).join("");
  return holdsToken(words, token) ? "[redacted]" : words;
}

export function bashName(command: string): string {
  const names: string[] = [];
  const add = (name: string, pattern: RegExp) => {
    if (pattern.test(command) && !names.includes(name)) names.push(name);
  };
  add("npm-ci", /(^|[;&|]\s*)npm\s+ci(?:\s|$)/);
  add("npm-install", /(^|[;&|]\s*)npm\s+(?:install|i)(?:\s|$)/);
  add("npm-test", /(^|[;&|]\s*)npm\s+(?:run\s+)?test(?:\s|$)/);
  add("tsc", /(^|[;&|]\s*)(?:npx\s+)?tsc(?:\s|$)/);
  add("tlc", /(^|[;&|]\s*)(?:\.\/)?scripts\/tlc\.sh(?:\s|$)/);
  add("text-budget", /(^|[;&|]\s*)(?:\.\/)?scripts\/text-budget\.sh(?:\s|$)/);
  add("conformance", /(^|[;&|]\s*)(?:(?:\.\/)?scripts\/conformance\.sh|(?:npx\s+)?vitest\b[^\n;&|]*conform)/);
  add("simulation", /(^|[;&|]\s*)(?:npx\s+)?vitest\b[^\n;&|]*(?:server\/sim|sim\.test)/);
  if (!names.includes("simulation") && !names.includes("conformance")) {
    add("vitest", /(^|[;&|]\s*)(?:npx\s+)?vitest(?:\s|$)/);
  }
  return names.length === 0 ? "bash-other" : names.join("+");
}

export const ACCOUNT_MAX = 1000;
// At its limit the guest's `timeout` ends the session and kills its command, whose answer is often still
// `Exit code 137` (or 143): one that came this near the end of a session that ran out of time was running at the end.
const CUT_EXITS: readonly (number | null)[] = [137, 143];
const CUT_MS = 30_000;

// The account of a session's commands: none of what they printed, and each by its first words (`commandWords`).
export function commandsAccount(ran: CommandsRan, timedOut: boolean, words: (command: string) => string): string {
  const s = (ms: number) => Math.round(ms / 1000);
  if (ran.count === 0) return `commands: none ran in ${s(ran.sessionMs)} s`;
  const kept = [...ran.longest, ...ran.last];
  // A cut-off answer is the kill only when no kept command ended after it: one that did ran past it.
  const running = (r: Ran) => !r.ended || (timedOut && CUT_EXITS.includes(r.exit) && ran.sessionMs - r.at <= CUT_MS
    && !kept.some((o) => o.ended && o.at > r.at));
  const lines = kept.map((r) => {
    const how = running(r) ? "running at the end" : r.exit === null ? "exit code unknown" : `exit code ${r.exit}`;
    return `- ${s(r.ms)} s, ${how}: ${words(r.command)}`;
  });
  const which = ran.longest.length === 0 ? `the last ${ran.last.length}` : `the ${ran.longest.length} longest and the last ${ran.last.length}`;
  let head = `commands: ${ran.count} ran, for ${s(ran.busyMs)} s of ${s(ran.sessionMs)} s; ${which}`;
  if (!kept.some(running)) head += `; none was running at the end, the last ended ${s(ran.sessionMs - ran.last.at(-1)!.at)} s before`;
  while (lines.length > 0 && [head, ...lines].join("\n").length > ACCOUNT_MAX) lines.shift();
  return [head, ...lines].join("\n").slice(0, ACCOUNT_MAX);
}

function accountOf(commands: CommandTimings, timedOut: boolean, secrets: () => readonly string[], token: string): string | null {
  try {
    const held = secrets();
    const account = commandsAccount(commands.ran(), timedOut, (command) => commandWords(command, held, token));
    return holdsToken(account, token) ? "commands: [redacted]" : account;
  } catch {
    return null;
  }
}

// The least of the model's message kept beside the raw output: with less room, the raw output goes.
const MESSAGE_MIN = 500;

// Places the short failure summary first, then the model's message (so 500-char
// account-alert notes keep reset times), then the account of the session's commands,
// then the scrubbed stdout tail, all within NOTE_MAX.
function formatFailedNote(summary: string, account: string | null, tailBlock: string, rawNote: string | null): string {
  const commands = account === null ? "" : `${account}\n`;
  if (rawNote === null || rawNote === "") return `${summary}\n${commands}${tailBlock}`.slice(0, NOTE_MAX);
  const budget = NOTE_MAX - summary.length - commands.length - tailBlock.length - 4;
  if (budget >= Math.min(MESSAGE_MIN, rawNote.length)) return `${summary}\n\n${rawNote.slice(0, budget)}\n\n${commands}${tailBlock}`.slice(0, NOTE_MAX);
  const rest = account === null ? "" : `\n\n${account}`;
  return `${summary}\n\n${rawNote.slice(0, Math.max(0, NOTE_MAX - summary.length - rest.length - 2))}${rest}`.slice(0, NOTE_MAX);
}

// Formats why a failed session was judged not ok, with duration, turn count,
// and the last few stdout lines scrubbed of anything that could hold the token.
function formatFailure(
  run: ExecResult,
  result: Record<string, unknown> | null,
  resultCount: number,
  wallMs: number,
  durationMs: number,
  token: string,
): { readonly summary: string; readonly tailBlock: string } {
  const resultOk = result !== null && result["subtype"] === "success" && result["is_error"] !== true;
  const earlierOk = resultOk ? null : lastSuccessfulResult(run.stdout);
  let timedOutS: string | null = null;
  if (run.timedOut) timedOutS = wallMs % 1000 === 0 ? String(wallMs / 1000) : (wallMs / 1000).toFixed(1);
  let exit: SessionFailure["exit"] = null;
  if (run.code !== 0) {
    if (run.code !== null) exit = run.code;
    else if (!run.timedOut) exit = "signal";
  }
  let res: SessionFailure["result"] = "none";
  if (result !== null) {
    let subtype: string | null = null;
    if (result["subtype"] !== "success") {
      const raw = typeof result["subtype"] === "string" ? result["subtype"] : String(result["subtype"]);
      subtype = holdsToken(raw, token) ? "[redacted]" : scrubSecrets(raw, [token]).slice(0, 80);
    }
    res = { subtype, isError: result["is_error"] === true };
  }
  const suffix: SessionFailure["suffix"] = resultOk
    ? (run.timedOut ? "process outlived successful result" : "after successful result")
    : (earlierOk !== null ? "earlier successful result before trailing output" : null);
  const turns = readTurns(result ?? earlierOk);
  const durationS = (durationMs / 1000).toFixed(1);
  const tail = scrubbedTail(run.stdout, token);
  const summary = sessionLine({ timedOutS, exit, result: res, suffix, durationS, turns, results: resultCount > 1 ? resultCount : null });
  const tailBlock = tail === null ? "last stdout: (empty)" : `last stdout:\n${tail}`;
  return {
    summary,
    tailBlock: holdsToken(`${summary}\n${tailBlock}`, token) ? "last stdout: [redacted]" : tailBlock,
  };
}

function readTurns(result: Record<string, unknown> | null): number | null {
  const n = result?.["num_turns"];
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function lastSuccessfulResult(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line === "") continue;
    try {
      const v: unknown = JSON.parse(line);
      if (isRecord(v) && v["type"] === "result" && v["subtype"] === "success" && v["is_error"] !== true) return v;
    } catch {
      // ignore non-JSON lines
    }
  }
  return null;
}

// A terminal's sequence, whole, as the server defines it (TERMINAL_SEQUENCE), then
// every control character except tab and newline.
const TERMINAL_JUNK = new RegExp(String.raw`${TERMINAL_SEQUENCE}|[\x00-\x08\x0b-\x1f\x7f-\x9f]`, "g");

// Cleaned before the sequences are taken out, so a token whose first letter would
// end one, or that one splits, is found; each line is cleaned again below.
function scrubbedTail(stdout: string, token: string): string | null {
  const plain = scrubSecrets(stdout, [token]).replace(TERMINAL_JUNK, "");
  const lines = plain.split("\n").filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  // Check the full untruncated stdout, raw and stripped, before slicing lines or
  // line lengths so wrapped, truncated or escape-split fragments of the model
  // token cannot escape redaction.
  if (holdsToken(stdout, token) || holdsToken(stdout.replace(TERMINAL_JUNK, ""), token)) return "[redacted]";
  const safe = lines.slice(-TAIL_LINES).map((line) => {
    const cleaned = scrubSecrets(line, [token]);
    const bounded = cleaned.length > TAIL_LINE_MAX ? `${cleaned.slice(0, TAIL_LINE_MAX)}...` : cleaned;
    return holdsToken(bounded, token) ? "[redacted]" : bounded;
  });
  const joined = safe.join("\n");
  return holdsToken(joined, token) ? "[redacted]" : joined;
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

// Every line that parses as a `result` object, in order. Anything else, such
// as a first line cut where the kept stdout begins, is skipped.
function resultLines(stdout: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line === "") continue;
    try {
      const v: unknown = JSON.parse(line);
      if (isRecord(v) && v["type"] === "result") found.push(v);
    } catch {
      // ignore non-JSON lines
    }
  }
  return found;
}

// The sum of every result line's usage; null when there is none, or when any
// one of them cannot be read, since then the sum is not known.
function summedUsage(results: readonly Record<string, unknown>[]): Usage | null {
  if (results.length === 0) return null;
  const sum: Usage = { input: 0, output: 0, cache_read: 0, cache_write: 0, turns: 0 };
  for (const r of results) {
    const u = usage(r);
    if (u === null) return null;
    sum.input += u.input;
    sum.output += u.output;
    sum.cache_read += u.cache_read;
    sum.cache_write += u.cache_write;
    sum.turns += u.turns;
  }
  return sum;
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
