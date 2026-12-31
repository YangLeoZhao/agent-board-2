// The limit that ends a hanging test is set once, in vitest.config.ts, and the waits of expect.poll and
// vi.waitFor (vitest.setup.ts) outlast what a busy machine makes slow.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";
import config from "../vitest.config.ts";

const ROOT = resolve(new URL("..", import.meta.url).pathname);

// The timeout-minutes of the test-shard job in .github/workflows/ci.yml.
function shardMinutes(): number {
  const ci = readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8");
  const job = /^ {2}test-shard:\n((?: {4}.*\n|\n)*)/m.exec(ci);
  const minutes = job && /^ {4}timeout-minutes: (\d+)$/m.exec(job[1]!);
  if (!minutes) throw new Error("ci.yml: no timeout-minutes in the test-shard job");
  return Number(minutes[1]);
}

describe("vitest.config.ts", () => {
  test("the limit is one for every test and hook, at least 5 minutes, and twice it fits in a CI shard", () => {
    const { testTimeout, hookTimeout } = config.test ?? {};
    expect(testTimeout).toBeTypeOf("number");
    expect(hookTimeout).toBe(testTimeout);
    expect(testTimeout).toBeGreaterThanOrEqual(300_000);
    expect(2 * testTimeout!).toBeLessThanOrEqual(shardMinutes() * 60_000);
  });

  test("a wait on what comes after 1.5 seconds is met by expect.poll", async () => {
    const at = Date.now() + 1_500;
    await expect.poll(() => Date.now() >= at).toBe(true);
  });

  test("a wait on what comes after 1.5 seconds is met by vi.waitFor", async () => {
    const at = Date.now() + 1_500;
    await vi.waitFor(() => {
      if (Date.now() < at) throw new Error("not yet");
    });
  });
});

describe("vitest.setup.ts", () => {
  test.fails("a test with a shorter limit of its own fails", () => {}, 100);
});
