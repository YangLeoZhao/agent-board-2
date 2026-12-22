// parseFindEntries reads, on the host, the NUL-separated `find` listing the
// guest produced: each record is a type, a tab and a path. The guest is
// untrusted, so every path it names must stay inside the tree.

import { describe, expect, test } from "vitest";
import { parseFindEntries } from "./sandbox-lima.ts";

const rec = (type: string, path: string): string => `${type}\t${path}\0`;

describe("parseFindEntries splits the listing into entries", () => {
  test("an empty listing has no entries", () => {
    expect(parseFindEntries("")).toEqual([]);
  });

  test("the last record may or may not end in a NUL", () => {
    expect(parseFindEntries("f\ta")).toEqual([{ path: "a", dir: false }]);
    expect(parseFindEntries("f\ta\0")).toEqual([{ path: "a", dir: false }]);
  });

  test("several records keep their order", () => {
    expect(parseFindEntries(rec("f", "z") + rec("d", "a") + rec("f", "a/m") + "f\tb")).toEqual([
      { path: "z", dir: false },
      { path: "a", dir: true },
      { path: "a/m", dir: false },
      { path: "b", dir: false },
    ]);
  });

  test("empty records between NULs are skipped", () => {
    expect(parseFindEntries(`\0\0${rec("f", "a")}\0`)).toEqual([{ path: "a", dir: false }]);
  });
});

describe("parseFindEntries reads the type", () => {
  test("only d is a directory", () => {
    expect(parseFindEntries(rec("d", "a") + rec("f", "b") + rec("l", "c") + rec("p", "d") + rec("", "e") + rec("dd", "f") + rec("D", "g"))).toEqual([
      { path: "a", dir: true },
      { path: "b", dir: false },
      { path: "c", dir: false },
      { path: "d", dir: false },
      { path: "e", dir: false },
      { path: "f", dir: false },
      { path: "g", dir: false },
    ]);
  });

  test("a record without a tab is skipped", () => {
    expect(parseFindEntries(`d a\0f\0${rec("f", "b")}a\0`)).toEqual([{ path: "b", dir: false }]);
  });
});

describe("parseFindEntries reads the path", () => {
  test("a leading ./ is stripped", () => {
    expect(parseFindEntries(rec("d", "./a") + rec("f", "./a/b"))).toEqual([
      { path: "a", dir: true },
      { path: "a/b", dir: false },
    ]);
  });

  test("a leading ./ is stripped once only", () => {
    expect(parseFindEntries(rec("f", "././a"))).toEqual([]);
  });

  test("a ./ inside the path is not stripped", () => {
    expect(parseFindEntries(rec("f", "a/./b"))).toEqual([]);
  });

  const unsafe = [".", "./", "", "/", "/etc/passwd", "./../x", "../x", "..", "a/../b", "a/..", "a/", "./a/", "a//b"];
  test.each(unsafe)("the unsafe path %j is skipped", (path) => {
    expect(parseFindEntries(`${rec("f", path)}${rec("f", "ok")}`)).toEqual([{ path: "ok", dir: false }]);
  });

  test("only the first tab splits, so a path with a tab is kept whole", () => {
    expect(parseFindEntries(rec("f", "a\tb") + rec("d", "./c\t"))).toEqual([
      { path: "a\tb", dir: false },
      { path: "c\t", dir: true },
    ]);
  });

  test("a path with a newline is kept whole", () => {
    expect(parseFindEntries(rec("f", "a\nb") + rec("f", "\nc"))).toEqual([
      { path: "a\nb", dir: false },
      { path: "\nc", dir: false },
    ]);
  });
});
