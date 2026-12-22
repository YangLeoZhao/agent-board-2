import { describe, expect, test } from "vitest";
import type { FaultRow } from "../../core/types.ts";
import { formatRepeatComment, formatResolveComment } from "./alerts.ts";

function fault(overrides: Partial<FaultRow> = {}): FaultRow {
  return {
    id: 7,
    class: "stuck",
    subject: "T42",
    detail: { ticket: 42 },
    raised_seq: 12,
    acked_seq: null,
    resolved_seq: null,
    notified_at: null,
    notify_count: 0,
    issue_number: 31,
    ...overrides,
  };
}

describe("formatRepeatComment", () => {
  test("holds class, subject, #id, and alert number notify_count + 1", () => {
    const first = formatRepeatComment(fault(), "owner");
    expect(first).toContain("`stuck`");
    expect(first).toContain("`T42`");
    expect(first).toContain("fault `#7`");
    expect(first).toContain("alert #1)");
    expect(first).toBe(
      "@owner Alert still active for `stuck` `T42` (fault `#7`, alert #1). Close this issue to acknowledge.",
    );

    const later = formatRepeatComment(fault({ notify_count: 14 }), "owner");
    expect(later).toContain("alert #15)");
    expect(later).not.toContain("alert #14)");
  });

  test("mention with or without a leading @ yields the same single-@ prefix", () => {
    expect(formatRepeatComment(fault(), "owner")).toMatch(/^@owner Alert still active /);
    expect(formatRepeatComment(fault(), "@owner")).toMatch(/^@owner Alert still active /);
    expect(formatRepeatComment(fault(), "  @owner  ")).toMatch(/^@owner Alert still active /);
  });

  test("empty or blank mention: no leading space, starts with `Alert still active`", () => {
    for (const mention of ["", "   ", "\t\n"]) {
      const text = formatRepeatComment(fault(), mention);
      expect(text.startsWith("Alert still active")).toBe(true);
      expect(text).not.toContain("@");
    }
  });
});

describe("formatResolveComment", () => {
  test("holds resolved_seq, class, subject, and #id", () => {
    expect(formatResolveComment(fault({ resolved_seq: 99 }))).toBe(
      "Resolved at event `#99` for `stuck` `T42` (fault `#7`). Closing alert issue.",
    );
  });

  test("resolved_seq null: documents the current output (renders `#null`)", () => {
    // Current behaviour, not a requirement: the function does not guard against an
    // unresolved fault and interpolates `null` into the event number.
    expect(formatResolveComment(fault({ resolved_seq: null }))).toBe(
      "Resolved at event `#null` for `stuck` `T42` (fault `#7`). Closing alert issue.",
    );
  });
});
