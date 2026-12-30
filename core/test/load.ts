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

type Handle = Parameters<typeof clearTimeout>[0];
interface Held { ms: number; asked: boolean; released: boolean; waiting: Map<Handle, () => void> }
interface Timers { holds: Held[]; lists: number[][]; moved: Map<Handle, Handle>; realSet: typeof setTimeout; realClear: typeof clearTimeout }
let timers: Timers | undefined;

// One setTimeout of the tests' own until the test ends, whatever hold and waits ask of it.
function ownTimers(): Timers {
  if (timers !== undefined) return timers;
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const t: Timers = { holds: [], lists: [], moved: new Map(), realSet, realClear }; // moved: a held wait, let go: its real timer
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    for (const list of t.lists) list.push(delay ?? 0);
    const same = t.holds.filter((h) => h.ms === delay);
    const h = same.find((h) => !h.released && !h.asked) ?? same.find((h) => !h.released) ?? same[0];
    if (h !== undefined) h.asked = true;
    if (h === undefined || h.released) return realSet(fn, delay, ...args);
    const handle = realSet(() => {}, 2 ** 31 - 1);
    handle.unref();
    h.waiting.set(handle, () => fn(...args));
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: Handle) => {
    for (const h of t.holds) h.waiting.delete(handle);
    realClear(t.moved.get(handle));
    realClear(handle);
  }) as typeof clearTimeout;
  onTestFinished(() => {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
    for (const h of t.holds) for (const handle of h.waiting.keys()) realClear(handle);
    timers = undefined;
  });
  timers = t;
  return t;
}

// Until the test ends, a setTimeout of exactly `ms`, a wait of the code's own, ends only when the function
// returned is called; from then on, such a wait is as it was. A test in which the code asked for no such
// wait fails when it ends. Of holds of one delay, a wait goes to the first not let go that has had none,
// else to the first not let go, else to the first.
export function hold(ms: number): () => void {
  const t = ownTimers();
  const h: Held = { ms, asked: false, released: false, waiting: new Map() };
  t.holds.push(h);
  onTestFinished(() => {
    if (!h.asked) throw new Error(`hold(${ms}): the code asked for no such wait`);
  });
  return () => {
    h.released = true;
    for (const [handle, fn] of h.waiting) {
      t.realClear(handle);
      t.moved.set(handle, t.realSet(fn, 0));
    }
    h.waiting.clear();
  };
}

// Until the test ends, the ms that setTimeout was asked for, in order.
export function waits(): number[] {
  const list: number[] = [];
  ownTimers().lists.push(list);
  return list;
}

// Until the test ends, Date.now() stands still; the function returned puts it forward by `ms`.
export function stopClock(): (ms: number) => void {
  let now = Date.now();
  const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
  onTestFinished(() => spy.mockRestore());
  return (ms) => void (now += ms);
}

// The environment for a command of node in which an AbortSignal.timeout of exactly `ms` is one of an hour:
// a limit that was set and is not used, and leaves that default, hangs.
export function defaultAnHour(ms: number): { NODE_OPTIONS: string } {
  const code = `const t = AbortSignal.timeout.bind(AbortSignal); AbortSignal.timeout = (ms) => t(ms === ${ms} ? ${HOUR_MS} : ms);`;
  return { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(code)}` };
}
