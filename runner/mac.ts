// The two calls the runner makes to macOS. Each is one line the tests cannot
// run on Linux; main.ts takes them as an argument and the tests pass fakes.

import { execFile, spawn } from "node:child_process";
import type { Os } from "./main.ts";

// `launchctl print` exits 0 for a loaded service and 113 for an unknown one.
// Anything else is an answer we cannot read, so the runner does not start.
export function loadedFromExit(code: number): boolean {
  if (code === 0) return true;
  if (code === 113) return false;
  throw new Error(`launchctl print exited ${code}`);
}

export const mac: Os = {
  // `-i` stops idle sleep, `-s` system sleep on power, `-w` ends with the runner.
  keepAwake(pid) {
    return new Promise((resolve, reject) => {
      const c = spawn("/usr/bin/caffeinate", ["-i", "-s", "-w", String(pid)], { stdio: "ignore" });
      c.once("error", reject).once("spawn", () => resolve({ stop: () => void c.kill() }));
    });
  },
  launchdLoaded(label) {
    return new Promise((resolve, reject) => {
      execFile("/bin/launchctl", ["print", `system/${label}`], (err) => {
        try {
          resolve(loadedFromExit(err === null ? 0 : typeof err.code === "number" ? err.code : -1));
        } catch (e) {
          reject(e);
        }
      });
    });
  },
};
