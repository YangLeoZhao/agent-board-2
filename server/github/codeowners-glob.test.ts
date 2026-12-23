import { describe, expect, test } from "vitest";
import { isOwnerLane, parseCodeowners } from "./codeowners.ts";

function owns(pattern: string, path: string): boolean {
  return isOwnerLane(parseCodeowners(`${pattern} @o`), [path]);
}

describe("server/github/codeowners glob", () => {
  test("`?` matches one non-slash character and a `?` last segment covers no files below it", () => {
    expect(owns("docs/a?", "docs/ab")).toBe(true);
    expect(owns("docs/a?", "docs/a/")).toBe(false);
    expect(owns("docs/a?", "docs/ab/c")).toBe(false);
    expect(owns("docs/a?c", "docs/a/c")).toBe(false);
  });

  test("`**` not bounded by slashes does not cross `/`", () => {
    expect(owns("a**b", "axxb")).toBe(true);
    expect(owns("a**b", "ax/xb")).toBe(false);
  });

  test("a tab ends the pattern", () => {
    const rules = parseCodeowners("*.ts\t@o");
    expect(rules[0]!.owners).toEqual(["@o"]);
    expect(isOwnerLane(rules, ["x.ts"])).toBe(true);
  });
});
