import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { within } from "./timers.ts";

describe("within", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  test("around work that never ends: its signal fires at ms, and teardownMs later it gives null", async () => {
    const said: string[] = [];
    let signal: AbortSignal | undefined;
    let got: unknown = "nothing yet";
    void within(1_000, 500, new AbortController().signal, (l) => void said.push(l), (s) => {
      signal = s;
      return new Promise<never>(() => {});
    }).then((r) => (got = r));
    await vi.advanceTimersByTimeAsync(999);
    expect(signal!.aborted).toBe(false);
    expect(said).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal!.aborted).toBe(true);
    expect(said).toEqual(["its limit of 1 s has passed: it is ended"]);
    await vi.advanceTimersByTimeAsync(499);
    expect(got).toBe("nothing yet");
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toBeNull();
    expect(said).toEqual(["its limit of 1 s has passed: it is ended", "its machine is not gone yet: the runner goes on without waiting for it"]);
  });
});
