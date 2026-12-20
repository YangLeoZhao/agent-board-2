import { describe, expect, test } from "vitest";
import type { Ts } from "../../core/types.ts";
import { awaitPollWork } from "./world.ts";

class InvariantError extends Error {
  readonly invariant: string;
  constructor(invariant: string, detail: string) {
    super(`${invariant}: ${detail}`);
    this.invariant = invariant;
  }
}

describe("awaitPollWork (#229)", () => {
  test("an acknowledged-leak runner that waits briefly and then receives a lease succeeds and clears its post-ack check", async () => {
    const pendingPostAck = new Set([2]);
    let onWait: ((until: Ts) => void) | null = null;
    let alarms = 0;

    // First poll waits once (one alarm) and then grants a lease: must not fail.
    let release!: () => void;
    const g = await awaitPollWork({
      runnerId: 2,
      limited: false,
      pendingPostAck,
      canPollWork: () => true,
      setOnWait: (fn) => { onWait = fn; },
      startPoll: () => new Promise<{ job: number } | null>((resolve) => {
        onWait?.(1000);
        release = () => resolve({ job: 7 });
      }),
      advanceAndAlarm: async () => {
        alarms++;
        release();
      },
      onFail: (inv, detail) => { throw new InvariantError(inv, detail); },
    });
    expect(g).toEqual({ job: 7 });
    expect(alarms).toBe(1);
    expect(pendingPostAck.has(2)).toBe(false);

    // Later wait after the runner has already resumed work must not blame the old leak.
    const g2 = await awaitPollWork({
      runnerId: 2,
      limited: false,
      pendingPostAck,
      canPollWork: () => true,
      setOnWait: (fn) => { onWait = fn; },
      startPoll: () => Promise.resolve(null),
      advanceAndAlarm: async () => {},
      onFail: (inv, detail) => { throw new InvariantError(inv, detail); },
    });
    expect(g2).toBeNull();
  });

  test("an acknowledged-leak runner that stays eligible with work available and gets no lease raises PauseLifted", async () => {
    const pendingPostAck = new Set([2]);
    let onWait: ((until: Ts) => void) | null = null;
    let finishNull!: () => void;

    await expect(awaitPollWork({
      runnerId: 2,
      limited: false,
      pendingPostAck,
      canPollWork: () => true,
      setOnWait: (fn) => { onWait = fn; },
      startPoll: () => new Promise<null>((resolve) => {
        onWait?.(1000);
        finishNull = () => resolve(null);
      }),
      advanceAndAlarm: async () => {
        finishNull();
      },
      onFail: (inv, detail) => { throw new InvariantError(inv, detail); },
    })).rejects.toThrow(/^PauseLifted: runner 2 got no lease after its token-leak fault was acknowledged$/);
    expect(pendingPostAck.has(2)).toBe(true);
  });

  test("an acknowledged-leak runner that becomes ineligible before poll ends does not raise PauseLifted and stays armed", async () => {
    const pendingPostAck = new Set([2]);
    const g = await awaitPollWork({
      runnerId: 2,
      limited: false,
      pendingPostAck,
      canPollWork: () => false,
      setOnWait: () => {},
      startPoll: () => Promise.resolve(null),
      advanceAndAlarm: async () => {},
      onFail: (inv, detail) => { throw new InvariantError(inv, detail); },
    });
    expect(g).toBeNull();
    expect(pendingPostAck.has(2)).toBe(true);
  });
});
