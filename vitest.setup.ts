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

// In CI, scripts/hang-reporter.ts ends the run at this line: the test is over its limit and has failed
// already, so the tests after it would only wait their own limits out and the job's limit cut the run
// off unnamed. The signal is aborted as the limit passes, before any clean-up; a test.fails passes by it.
const error = console.error;
beforeEach(({ task, signal }) => {
  signal.addEventListener("abort", () => {
    const reason: unknown = signal.reason;
    if (task.fails || !(reason instanceof Error) || !reason.name.endsWith("TimeoutError")) return;
    error(`over its limit: ${task.file.name} > ${task.fullTestName}, ${task.timeout / 1000} s`);
  }, { once: true });
});
