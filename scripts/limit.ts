// Runs a command with a time limit (T434): in a process group of its own, which it stops as a whole,
// SIGTERM, then SIGKILL after GRACE_MS, when the command has not ended in time or when it is itself
// sent SIGHUP, SIGINT or SIGTERM. A process that left the group (a session of its own) is not reached.
//
//   node scripts/limit.ts <seconds> <command> [argument...]
//
// Exit code: the command's, but 124 means only that the limit stopped it (a command's own 124 is 1);
// 128 + n when a signal n ended it; 125 for a usage error; 127 when the command cannot start. Stopped
// by a signal, it ends by that signal, so that a shell waiting for it ends too.
import { spawn } from "node:child_process";
import { constants } from "node:os";

const GRACE_MS = 10_000;

const [seconds, command, ...args] = process.argv.slice(2);
if (seconds === undefined || !/^[1-9][0-9]{0,5}$/.test(seconds) || command === undefined) {
  process.stderr.write("usage: node scripts/limit.ts <seconds, 1 to 999999> <command> [argument...]\n");
  process.exit(125);
}

const SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
let stopped: "limit" | (typeof SIGNALS)[number] | undefined;
for (const signal of SIGNALS) process.on(signal, () => stop(signal));
const child = spawn(command, args, { detached: true, stdio: "inherit" });
const limit = setTimeout(() => stop("limit"), Number(seconds) * 1000);

function signalGroup(signal: "SIGTERM" | "SIGKILL"): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    /* the group has ended */
  }
}

function stop(why: NonNullable<typeof stopped>): void {
  if (stopped !== undefined) return;
  stopped = why;
  signalGroup("SIGTERM");
  setTimeout(() => signalGroup("SIGKILL"), GRACE_MS);
}

child.on("error", (err) => {
  process.stderr.write(`limit.ts: cannot start ${command}: ${err.message}\n`);
  process.exit(127);
});

child.on("exit", (code, signal) => {
  clearTimeout(limit);
  if (stopped === undefined) process.exit(signal !== null ? 128 + constants.signals[signal] : code === 124 ? 1 : (code ?? 1));
  signalGroup("SIGKILL");
  if (stopped === "limit") process.exit(124);
  process.removeAllListeners(stopped);
  process.kill(process.pid, stopped);
});
