// The one limit on a test and a hook. It ends a test that hangs, and measures nothing: a correct test
// on a busy machine must not fail for being slow, so no test sets a shorter one. 2 x 300 s fits in a
// CI shard's 10 minutes (scripts/limits.test.ts). By hand, for a fault that hangs: --testTimeout=10000.
// expect.poll waits 60 s here and vi.waitFor in vitest.setup.ts, for vitest has no setting for it.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 300_000,
    hookTimeout: 300_000,
    expect: { poll: { timeout: 60_000 } },
    setupFiles: ["./vitest.setup.ts"],
  },
});
