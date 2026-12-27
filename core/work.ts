// What a job's time went to (T359): the parts, the long commands by a fixed word, the host's load. A fact for the
// log, carried by a build's or a review's result: nothing the factory decides reads it. The server checks it on a
// report (server/runner-api.ts) and the runner before it sends, with the same `isWork`. No text of a command, a file
// or a model passes: a command is named by one of WORK_LABELS.

export const WORK_LABELS = [
  "install", "check", "suite", "test-file", "types", "model-check", "conformance", "simulation", "other",
] as const;
export type WorkLabel = (typeof WORK_LABELS)[number];

export const WORK_COMMANDS_MAX = 20;
const SECONDS_MAX = 86_400;
const EXIT_MAX = 255;
const LOAD_MAX = 1_000;
const MORE_MAX = 10_000;

// A command over a minute, or the one that ran at the stop (`ended: false`). `exit`: null when it did not end.
export interface WorkCommand {
  what: WorkLabel;
  s: number;
  exit: number | null;
  ended: boolean;
}

export interface Work {
  clone_s: number | null; // null: not begun
  vm_s: number | null;
  session_s: number | null;
  load: [number, number]; // the host's one-minute load at the job's start and at its end
  more: number; // how many more commands there were than `commands` holds
  commands: WorkCommand[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const exactly = (v: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const whole = (max: number) => (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max;
const seconds = whole(SECONDS_MAX);
const secondsOrNull = (v: unknown) => v === null || seconds(v);
const load = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= LOAD_MAX;

const COMMAND_KEYS = ["what", "s", "exit", "ended"] as const;
const WORK_KEYS = ["clone_s", "vm_s", "session_s", "load", "more", "commands"] as const;

function isWorkCommand(v: unknown): v is WorkCommand {
  return isRecord(v) && exactly(v, COMMAND_KEYS) &&
    WORK_LABELS.includes(v.what as WorkLabel) && seconds(v.s) &&
    (v.exit === null || whole(EXIT_MAX)(v.exit)) && typeof v.ended === "boolean";
}

// Exactly these fields, each within its bounds. At the bounds, its JSON is under 1,500 characters.
export function isWork(v: unknown): v is Work {
  return isRecord(v) && exactly(v, WORK_KEYS) &&
    secondsOrNull(v.clone_s) && secondsOrNull(v.vm_s) && secondsOrNull(v.session_s) &&
    Array.isArray(v.load) && v.load.length === 2 && v.load.every(load) &&
    whole(MORE_MAX)(v.more) &&
    Array.isArray(v.commands) && v.commands.length <= WORK_COMMANDS_MAX && v.commands.every(isWorkCommand);
}

// What a result holds in place of a `work` that does not pass (T367): it is dropped, never stored, and the report is
// taken as it would be without it. A runner that knows a word the server does not yet must not lose its job's result.
export const WORK_DROPPED = "dropped";

export const workOr = (v: unknown): Work | typeof WORK_DROPPED => (isWork(v) ? v : WORK_DROPPED);
