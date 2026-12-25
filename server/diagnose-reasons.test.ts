// The server accepts exactly the lines core/reasons.ts can make (T226): every reason on every step, and
// every whole-line note, reads back as itself from a note and from a stored fault; a line one word off does not.
import { describe, expect, test } from "vitest";
import { BUILD_FAILED_STEPS } from "../core/types.ts";
import { HOLES, SENTENCES, STEP_REASONS, stepLine, type StepReasonId } from "../core/reasons.ts";
import { attemptsFromJson, parseNote } from "./diagnose.ts";

// A value for each kind of hole.
const SAMPLE: Record<keyof typeof HOLES, string | number> = {
  sub: "fetch", n: 4096, exit: -1, status: 502, cmd: "limactl", code: "ENOENT", field: "main_sha", word: "out_of_credits",
  path: "/repos/o/r/pulls", method: "PUT", call: "sessions/{id}",
};

const IDS = Object.keys(STEP_REASONS) as StepReasonId[];
const lineOf = (id: StepReasonId, step: (typeof BUILD_FAILED_STEPS)[number]): string => {
  const holes = [...STEP_REASONS[id].matchAll(/<([a-z]+)>/g)].map((m) => SAMPLE[m[1] as keyof typeof HOLES]);
  return stepLine(step, { id, args: holes });
};
// Each line with its template, word by word: a word with a hole in it is a value.
const LINES: (readonly [name: string, line: string, template: string])[] = [
  ...IDS.flatMap((id) => BUILD_FAILED_STEPS.map((step) => [`${id} on ${step}`, lineOf(id, step), `${step}: ${STEP_REASONS[id]}`] as const)),
  ...Object.entries(SENTENCES).map(([k, s]) => [`sentence ${k}`, s, s] as const),
];
const stored = (reason: string) => attemptsFromJson([{ job: 1, failed_step: "model", reason, duration: null, turns: null }])[0]!.reason;

describe("the reasons the server accepts", () => {
  test.each(LINES)("%s reads back as itself", (_, line) => {
    expect(parseNote(line, null).reason).toBe(line);
    expect(parseNote(`${line}\n\nthe session's own words`, null).reason).toBe(line);
    expect(stored(line)).toBe(line);
  });

  test("each reason's line is its own, not a step error", () => {
    for (const id of IDS) if (id !== "step-error") expect(lineOf(id, "model")).not.toBe("model: step error");
  });

  test.each(LINES)("%s one word off reads as null", (_, line, template) => {
    const words = line.split(" ");
    const fixed = template.split(" ").map((w) => !w.includes("<"));
    expect(fixed).toHaveLength(words.length);
    for (let i = 0; i < words.length; i++) {
      if (!fixed[i]) continue;
      const off = words.map((w, j) => (j === i ? "Zq#" : w)).join(" ");
      expect(parseNote(off, null).reason).toBeNull();
      expect(stored(off)).toBeNull();
    }
  });
});
