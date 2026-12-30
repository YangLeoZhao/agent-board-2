import { onTestFinished, vi } from "vitest";

// What a test may hold of time on a machine that may be busy. Not that something is quick by the clock:
// that what must not be waited for takes an hour, or for ever, and the wait was over within STUCK_MS;
// or that code takes no more of the processor than its input is worth.
export const STUCK_MS = 100_000;
export const HOUR_MS = 3_600_000;

// The processor time `work` takes, in ms, user and system, of this process. Time spent waiting for the
// processor is not in it, nor time asleep.
export async function cpuMs(work: () => unknown): Promise<number> {
  const before = process.cpuUsage();
  await work();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
}

// Until the test ends, a setTimeout of exactly `ms`, a wait of the code's own, ends only when the function
// returned is called; from then on, such a wait is as it was.
export function hold(ms: number): () => void {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  type Handle = Parameters<typeof clearTimeout>[0];
  const held = new Map<Handle, () => void>();
  const moved = new Map<Handle, Handle>(); // a held wait, let go: its real timer
  let released = false;
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (released || delay !== ms) return realSet(fn, delay, ...args);
    const handle = realSet(() => {}, 2 ** 31 - 1);
    handle.unref();
    held.set(handle, () => fn(...args));
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: Handle) => {
    held.delete(handle);
    realClear(moved.get(handle));
    realClear(handle);
  }) as typeof clearTimeout;
  const restore = () => {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
    for (const handle of held.keys()) realClear(handle);
    held.clear();
  };
  onTestFinished(restore);
  return () => {
    released = true;
    for (const [handle, fn] of held) {
      realClear(handle);
      moved.set(handle, realSet(fn, 0));
    }
    held.clear();
  };
}

// Until the test ends, Date.now() stands still.
export function stopClock(): void {
  const spy = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  onTestFinished(() => spy.mockRestore());
}
