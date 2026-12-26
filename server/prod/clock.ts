// The production Clock: the one reader of the wall clock in the server, and its one real timer.
// server/clock.test.ts forbids both in every server/*.ts file and allows them here only.
import type { Clock } from "../../core/ports.ts";

export const wallClock: Clock = { now: () => Date.now() };

// Resolves `ms` of wall time later: do.ts `pastOf` waits RESTART_MS with it before the restart.
export const wallWait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
