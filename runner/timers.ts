// Waiting that a signal ends at once.

export async function every(ms: number, signal: AbortSignal, fn: () => Promise<void>): Promise<void> {
  for (;;) {
    await sleep(ms, signal);
    if (signal.aborted) return;
    await fn();
  }
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

// `work` under a limit. At `ms` its signal ends whatever runs, a machine that is still starting included; `teardownMs`
// later it is waited for no more, and gives nothing. `stop` ends the work at once, but is waited for as long.
export async function within<T>(ms: number, teardownMs: number, stop: AbortSignal, say: (line: string) => void, work: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
  const late = new AbortController();
  const over = new AbortController();
  const limit = setTimeout(() => {
    say(`its limit of ${ms / 1000} s has passed: it is ended`);
    late.abort();
  }, ms);
  const leave = setTimeout(() => over.abort(), ms + teardownMs);
  const left = new Promise<null>((r) => over.signal.addEventListener("abort", () => {
    say("its machine is not gone yet: the runner goes on without waiting for it");
    r(null);
  }));
  try {
    return await Promise.race([work(AbortSignal.any([late.signal, stop])), left]);
  } finally {
    clearTimeout(limit);
    clearTimeout(leave);
  }
}
