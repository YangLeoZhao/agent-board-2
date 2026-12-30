// vi.waitFor waits 60 s unless a test says otherwise, as expect.poll does in vitest.config.ts.
import { beforeEach, vi } from "vitest";

const waitFor = vi.waitFor;
vi.waitFor = ((callback, options) =>
  waitFor(callback, typeof options === "number" ? options : { timeout: 60_000, ...options })) as typeof vi.waitFor;

// No test ends sooner than the run's limit (vitest.config.ts, or --testTimeout by hand): that limit ends a
// test that hangs, and a shorter one fails a correct test on a busy machine. It is read from vitest's own
// record of the run, so that a vitest that keeps it elsewhere fails every test, not none.
beforeEach(({ task }) => {
  const run = (globalThis as { __vitest_worker__?: { config?: { testTimeout?: unknown } } }).__vitest_worker__?.config?.testTimeout;
  if (typeof run !== "number") throw new Error("vitest.setup.ts: no testTimeout in globalThis.__vitest_worker__.config");
  if (task.timeout < run) {
    throw new Error(`this test has its own limit of ${task.timeout} ms, under the run's ${run} ms: take it out, for the run's limit is the one (vitest.config.ts)`);
  }
});
