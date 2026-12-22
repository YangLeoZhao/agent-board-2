// isSafeRelPath guards the relative paths a sandbox lists back to the host:
// one that is absolute, empty, or climbs out with `.`/`..` must never be
// joined onto a host directory.

import { describe, expect, test } from "vitest";
import { isSafeRelPath } from "./sandbox.ts";

describe("isSafeRelPath", () => {
  test.each([
    ["a"],
    ["a/b/c"],
    [".gitignore"],
    ["..a"],
    ["a.."],
    ["a b"],
    ["café/日本語"],
  ])("accepts %j", (rel) => {
    expect(isSafeRelPath(rel)).toBe(true);
  });

  test.each([
    [""],
    ["/"],
    ["/etc/passwd"],
    ["a/"],
    ["a//b"],
    ["."],
    [".."],
    ["./a"],
    ["a/."],
    ["a/../b"],
    ["../a"],
    ["a\0b"],
  ])("refuses %j", (rel) => {
    expect(isSafeRelPath(rel)).toBe(false);
  });

  // Only `/` separates segments: the guest is POSIX, where a backslash is an
  // ordinary filename character, so these are single segments that are
  // neither `.` nor `..`.
  test.each([
    ["..\\a"],
    ["a\\..\\b"],
    ["\\"],
    [".\\"],
  ])("accepts %j, a backslash being an ordinary character", (rel) => {
    expect(isSafeRelPath(rel)).toBe(true);
  });
});
