// addedBytes: the bytes one file's change adds, for the build's size limit.

import { describe, expect, test } from "vitest";
import { addedBytes } from "./added.ts";

const b = (s: string) => Buffer.from(s, "latin1");
const added = (old: string, now: string) => addedBytes(b(old), b(now));

describe("addedBytes", () => {
  test("a line appended counts it with its newline", () => {
    expect(added("a\nb\n", "a\nb\nccc\n")).toBe(4);
  });

  test("a line changed counts the new line whole", () => {
    expect(added("one\ntwo\nthree\n", "one\nTWO!\nthree\n")).toBe(5);
  });

  test("lines removed count nothing", () => {
    expect(added("one\ntwo\nthree\n", "two\n")).toBe(0);
  });

  test("lines moved count nothing", () => {
    expect(added("one\ntwo\nthree\n", "three\none\ntwo\n")).toBe(0);
  });

  test("a line the file held once, added twice more, counts twice", () => {
    expect(added("x\nyy\n", "yy\nx\nyy\nyy\n")).toBe(6);
  });

  test("a last line without a newline is not the same line with one", () => {
    expect(added("a\nb", "a\nb\n")).toBe(2);
    expect(added("a\nb\n", "a\nb\nc")).toBe(1);
    expect(added("a\nb", "a\nb")).toBe(0);
  });

  test("\\r\\n is not \\n", () => {
    expect(added("a\nb\n", "a\r\nb\r\n")).toBe(6);
  });

  test("a NUL byte before counts the whole file", () => {
    expect(added("a\0\nb\n", "a\0\nb\nc\n")).toBe(7);
    expect(added("a\0\nb\n", "b\n")).toBe(2);
  });

  test("a NUL byte after counts the whole file", () => {
    expect(added("a\nb\n", "a\nb\n\0")).toBe(5);
  });

  test("nothing before counts the whole file", () => {
    expect(added("", "a\nbb\nccc")).toBe(8);
  });

  test("nothing after counts nothing", () => {
    expect(added("a\nb\n", "")).toBe(0);
  });

  test("works on bytes, not decoded text", () => {
    const old = Buffer.from([0xff, 0x0a, 0xc3, 0x0a]);
    expect(addedBytes(old, Buffer.from([0xc3, 0x0a, 0xff, 0x0a, 0xfe, 0x0a]))).toBe(2);
  });
});
