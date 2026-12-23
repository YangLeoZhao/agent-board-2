// attemptsFromJson reads attempts back from a stored fault: it must skip malformed
// items, bound every field, and keep only the last MAX_ATTEMPTS. formatAttemptLine
// must fence a reason past its longest backtick run.
import { describe, expect, test } from "vitest";
import { MAX_ATTEMPTS, attemptsFromJson, formatAttemptLine } from "./diagnose.ts";

function item(job: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { job, failed_step: "model", reason: null, duration: null, turns: null, ...extra };
}

describe("attemptsFromJson", () => {
  test("skips items without a numeric job and a string failed_step", () => {
    expect(attemptsFromJson([{ failed_step: "model" }, { job: 2 }, null, 3, []])).toEqual([]);
  });

  test("clamps duration to 32 characters", () => {
    const duration = "0123456789abcdefghijABCDEFGHIJ0123456789";
    expect(duration).toHaveLength(40);
    const [a] = attemptsFromJson([item(1, { duration })]);
    expect(a?.duration).toBe(duration.slice(0, 32));
  });

  test("refuses negative or fractional turns", () => {
    const out = attemptsFromJson([item(1, { turns: -1 }), item(2, { turns: 1.5 }), item(3, { turns: 4 })]);
    expect(out.map((a) => a.turns)).toEqual([null, null, 4]);
  });

  test("keeps only the last MAX_ATTEMPTS items", () => {
    expect(MAX_ATTEMPTS).toBe(10);
    const raw = Array.from({ length: 12 }, (_, i) => item(i + 1));
    const out = attemptsFromJson(raw);
    expect(out.map((a) => a.job)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
});

describe("formatAttemptLine", () => {
  test("fences a reason past its longest backtick run, not its last", () => {
    const line = formatAttemptLine({ job: 1, failed_step: "model", reason: "a``b`c", duration: null, turns: null }, true);
    expect(line).toBe("- J1 (model): ```a``b`c```");
  });
});
