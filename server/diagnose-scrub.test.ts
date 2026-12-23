// How `parseNote` cuts and cleans a long or odd first-line reason (#251): never inside a
// surrogate pair, without control characters, and no result subtype longer than REASON_MAX.
import { describe, expect, test } from "vitest";
import { REASON_MAX, parseNote } from "./diagnose.ts";

describe("parseNote scrubs a reason line", () => {
  test("a cut never splits a surrogate pair", () => {
    const prefix = "model: GitHub GET /";
    const line = `${prefix}${"a".repeat(REASON_MAX - 1 - prefix.length)}\u{1F600}/more/path/after: 500`;
    expect(line.charCodeAt(REASON_MAX - 1)).toBe(0xd83d);
    const { reason } = parseNote(line, null);
    expect(reason).toBe(line.slice(0, REASON_MAX - 1));
    expect(reason).toHaveLength(239);
  });

  test("control characters are dropped", () => {
    expect(parseNote("model: GitHub GET /a\u0001b\u007f: 500", null).reason).toBe("model: GitHub GET /ab: 500");
  });

  test("a result subtype of REASON_MAX characters is unknown, one longer is refused", () => {
    const note = (n: number) => `session failed: result subtype ${"x".repeat(n)}; duration 1.0s; turns 1`;
    expect(parseNote(note(REASON_MAX), null).reason).toContain("result subtype unknown");
    expect(parseNote(note(REASON_MAX + 1), null).reason).toBeNull();
  });
});
