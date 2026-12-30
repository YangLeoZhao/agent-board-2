// spec/Halt.tla, action for action: who ends a halt. Each action is a pure
// function from a state to the next state, or null when its guard is false.
// The state is the factory's: its last verdict on main, whether that was read on
// the newest commit it has seen, whether main was read red and not green since, and
// why it is halted. Main on GitHub and what the
// factory has seen of it are the world's, and who ended what is the spec's history;
// neither is the code's. Whether the owner has pressed Halt since is the log's
// (server/owner.ts), given to RolloutEnds. Read and See guard only on the world, so
// here they have no guard. A rollout halts as the owner: its Halt is Press.
import type { FactoryRow, HaltReason } from "./types.ts";

export type Ci = "pending" | "pass" | "fail"; // main's checks on its newest commit
export type Base = "unknown" | "pass" | "fail"; // a verdict on main

export interface HaltState {
  readonly base: Base; // the last verdict on main
  readonly at: boolean; // it was read on the newest commit the factory has seen
  readonly red: boolean; // main was read red, and not green since: a new commit does not clear it
  readonly reason: "none" | HaltReason; // why the factory is halted
}

export function Init(): HaltState {
  return { base: "unknown", at: false, red: false, reason: "none" };
}

// Green: the last verdict passed and was read on the newest commit seen.
function green(s: HaltState): boolean {
  return s.base === "pass" && s.at;
}

// The owner presses Halt: the factory halts, or a red-main halt becomes the owner's. Over the owner's halt it
// changes nothing.
export function Press(s: HaltState): HaltState | null {
  if (s.reason !== "none" && s.reason !== "baseline" && s.reason !== "owner") return null;
  return { ...s, reason: "owner" };
}

// The owner resumes: any halt ends.
export function Resume(s: HaltState): HaltState | null {
  if (s.reason === "none") return null;
  return { ...s, reason: "none" };
}

// The owner resumes unless main is red: main not red, the owner's halt ends; main red, it becomes a halt
// because main is red, which the factory ends by itself once main is green. Only the owner's halt.
export function ResumeUnlessRed(s: HaltState): HaltState | null {
  if (s.reason !== "owner") return null;
  return { ...s, reason: s.red ? "baseline" : "none" };
}

// A rollout's resume at its last step: the owner's resume unless main is red, only while the owner has pressed no
// Halt since (`asked`, the log's).
export function RolloutEnds(s: HaltState, asked: boolean): HaltState | null {
  if (asked) return null;
  return ResumeUnlessRed(s);
}

// The factory reads main's checks on its newest commit, and halts if main is red. Pending leaves red as it was.
export function Read(s: HaltState, ci: Ci): HaltState {
  return {
    base: ci === "pending" ? "unknown" : ci,
    at: true,
    red: ci === "pending" ? s.red : ci === "fail",
    reason: ci === "fail" && s.reason === "none" ? "baseline" : s.reason,
  };
}

// A pull request's reading: it shows main's newest commit and not its checks.
export function See(s: HaltState): HaltState {
  return { ...s, at: false };
}

// Ticket.tla's Baseline: a failure while main is read red halts the factory.
export function Blame(s: HaltState): HaltState | null {
  if (!(s.reason === "none" && s.base === "fail" && s.at)) return null;
  return { ...s, reason: "baseline" };
}

// A broken invariant halts the factory, whatever halted it before.
export function Trip(s: HaltState): HaltState | null {
  if (s.reason === "invariant") return null;
  return { ...s, reason: "invariant" };
}

// The factory ends a red-main halt by itself once main reads green. No other halt.
export function Go(s: HaltState): HaltState | null {
  if (!(s.reason === "baseline" && green(s))) return null;
  return { ...s, reason: "none" };
}

// The factory row as this spec's state: its last verdict on main, whether that was read on the
// newest commit it has seen, whether main was read red and not green since (`main_red`, not `baseline`,
// which a new commit clears), and why it is halted.
export function haltOf(f: FactoryRow): HaltState {
  const base: Base = f.baseline === "green" ? "pass" : f.baseline === "red" ? "fail" : "unknown";
  return { base, at: f.main_sha !== null && f.baseline_sha === f.main_sha, red: f.main_red, reason: f.halt_reason ?? "none" };
}
