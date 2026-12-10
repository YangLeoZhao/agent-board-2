// The production Clock: the one reader of the wall clock in the server. server/clock.test.ts
// forbids it in every server/*.ts file and allows it here only.
import type { Clock } from "../../core/ports.ts";

export const wallClock: Clock = { now: () => Date.now() };
