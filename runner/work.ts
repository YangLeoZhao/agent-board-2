// What a job's time went to, for its report (core/work.ts): the clone, the machine's start and the session, the
// commands that ran long, each by a word chosen here and never by its text, and the host's load. A fact for the log:
// nothing of it may cost a report, so a fault here gives the word `dropped`, never an error.

import { loadavg } from "node:os";
import { WORK_COMMANDS_MAX, WORK_DROPPED, workOr, type Work, type WorkLabel } from "../core/work.ts";

// A finished command is kept from this long; an unfinished one always.
export const WORK_COMMAND_MS = 60_000;
// The most of a command that is read: the patterns below can take time that grows with the square of the length.
export const WORK_READ_MAX = 2_000;

// Where a command may begin: the start, after `;`, `&`, `|`, `(` or a newline, then any of `time`, `timeout 60`,
// `env` and `A=b`. A name is followed by a blank, the end, or what ends a command.
const START = String.raw`(?:^|[;&|(\n])[ \t]*(?:(?:time|env|timeout[ \t]+\d+(?:\.\d+)?[smhd]?|[A-Za-z_][A-Za-z0-9_]*=[^\s;&|()]*)[ \t]+)*`;
const END = String.raw`(?=[ \t;&|)\n]|$)`;
const ARGS = String.raw`[^;&|\n]*`; // the rest of the same command
const NPM_TEST = String.raw`npm[ \t]+(?:run[ \t]+)?test`;
const TEST_SH = String.raw`(?:\./)?scripts/test\.sh`;
const VITEST = String.raw`(?:npx[ \t]+)?vitest`;
const at = (name: string, rest = "") => new RegExp(`${START}(?:${name})${END}${rest}`);

// In order: the first that fits names the command.
const LABELS: readonly (readonly [WorkLabel, RegExp])[] = [
  ["check", at(`${NPM_TEST}|${TEST_SH}`, `${ARGS}--changed`)],
  ["model-check", at(String.raw`(?:\./)?scripts/tlc(?:-graphs?)?\.sh`)],
  ["conformance", new RegExp(`${START}(?:(?:\\./)?scripts/conformance\\.sh${END}|npm[ \\t]+run[ \\t]+conformance${END}|${VITEST}${END}${ARGS}conform)`)],
  ["simulation", new RegExp(`${START}(?:npm[ \\t]+run[ \\t]+sim${END}|node[ \\t]+(?:\\./)?server/sim/|${VITEST}${END}${ARGS}(?:server/sim|sim\\.test))`)],
  ["test-file", at(`${NPM_TEST}|${VITEST}`, String.raw`${ARGS}\.test\.ts`)],
  ["suite", at(`${NPM_TEST}|${TEST_SH}|${VITEST}`)],
  ["types", at(String.raw`(?:npx[ \t]+)?tsc`)],
  ["install", at(String.raw`npm[ \t]+(?:ci|install|i)`)],
];

export function workLabel(command: string): WorkLabel {
  const head = command.slice(0, WORK_READ_MAX);
  for (const [label, pattern] of LABELS) if (pattern.test(head)) return label;
  return "other";
}

// A Bash tool result's exit code: 0 when it is no error; the number when the answer begins with `Exit code <n>`,
// as Claude Code writes it; else null.
export function exitOf(isError: unknown, content: unknown): number | null {
  if (isError !== true) return 0;
  let text: unknown = content;
  if (Array.isArray(content)) {
    const first: unknown = content[0];
    text = typeof first === "object" && first !== null ? (first as Record<string, unknown>)["text"] : null;
  }
  if (typeof text !== "string") return null;
  const m = /^Exit code (\d{1,3})(?!\d)/.exec(text);
  if (m === null) return null;
  const n = Number(m[1]);
  return n <= 255 ? n : null;
}

export type WorkPart = "clone" | "vm" | "session";

interface Kept {
  what: WorkLabel;
  ms: number;
  exit: number | null;
  ended: boolean;
  n: number; // its place in the order the commands ended
}

export interface WorkClock {
  now?: () => number;
  load?: () => number;
}

const tenths = (v: number) => Math.round(v * 10) / 10;

export class WorkLog {
  private readonly now: () => number;
  private readonly load: () => number;
  private readonly startLoad: number;
  private readonly parts = new Map<WorkPart, { ms: number; open: Set<{ at: number }> }>();
  private readonly kept: Kept[] = [];
  private seen = 0;
  private more = 0;

  constructor(clock: WorkClock = {}) {
    this.now = clock.now ?? (() => performance.now());
    this.load = clock.load ?? (() => loadavg()[0]!);
    let load = Number.NaN; // does not pass: the report says `dropped`
    try {
      load = tenths(this.load());
    } catch {
      // A fault of the runner's, seen in the report.
    }
    this.startLoad = load;
  }

  async part<T>(name: WorkPart, fn: () => Promise<T>): Promise<T> {
    let part = this.parts.get(name);
    if (part === undefined) this.parts.set(name, (part = { ms: 0, open: new Set() }));
    const run = { at: this.now() };
    part.open.add(run);
    try {
      return await fn();
    } finally {
      part.open.delete(run);
      part.ms += Math.max(0, this.now() - run.at);
    }
  }

  // Keeps a command that ran `longMs` or more, and any unfinished one. Of more than WORK_COMMANDS_MAX, the
  // unfinished and the longest.
  command(command: string, ms: number, ended: boolean, exit: number | null, longMs: number = WORK_COMMAND_MS): void {
    try {
      if (ended && !(ms >= longMs)) return;
      this.kept.push({ what: workLabel(command), ms, exit: ended ? exit : null, ended, n: this.seen++ });
      if (this.kept.length <= WORK_COMMANDS_MAX) return;
      let least = 0;
      for (let i = 1; i < this.kept.length; i++) if (below(this.kept[i]!, this.kept[least]!)) least = i;
      this.kept.splice(least, 1);
      this.more++;
    } catch {
      // What the job's time went to must not change its result.
    }
  }

  // The Work as it stands, a part still running included; `dropped` if it would not pass isWork.
  report(): Work | typeof WORK_DROPPED {
    try {
      const t = this.now();
      const seconds = (name: WorkPart): number | null => {
        const part = this.parts.get(name);
        if (part === undefined) return null;
        let ms = part.ms;
        for (const run of part.open) ms += Math.max(0, t - run.at);
        return Math.round(ms / 1000);
      };
      return workOr({
        clone_s: seconds("clone"),
        vm_s: seconds("vm"),
        session_s: seconds("session"),
        load: [this.startLoad, tenths(this.load())],
        more: this.more,
        commands: [...this.kept].sort((a, b) => a.n - b.n)
          .map((c) => ({ what: c.what, s: Math.round(c.ms / 1000), exit: c.exit, ended: c.ended })),
      });
    } catch {
      return WORK_DROPPED;
    }
  }
}

// Whether `a` is the one to leave out before `b`: a finished one before an unfinished one, then the shorter.
function below(a: Kept, b: Kept): boolean {
  if (a.ended !== b.ended) return a.ended;
  return a.ms <= b.ms; // of two as long, the later
}
