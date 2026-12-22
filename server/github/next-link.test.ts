import { describe, expect, test } from "vitest";
import { nextLink } from "./auth.ts";

const API = "https://api.github.com/repos/o/r/pulls";

function link(value: string): Headers {
  return new Headers({ link: value });
}

describe("server/github/auth nextLink", () => {
  test("null without a link header", () => {
    expect(nextLink(new Headers())).toBeNull();
  });

  test("null for an empty link header", () => {
    expect(nextLink(link(""))).toBeNull();
  });

  test("a single next part gives its URL", () => {
    expect(nextLink(link(`<${API}?page=2>; rel="next"`))).toBe(`${API}?page=2`);
  });

  test("GitHub's usual header in several orders gives only the next URL", () => {
    const prev = `<${API}?page=1>; rel="prev"`;
    const next = `<${API}?page=3>; rel="next"`;
    const last = `<${API}?page=9>; rel="last"`;
    const first = `<${API}?page=1>; rel="first"`;
    const orders = [
      [prev, next, last, first],
      [next, last, first, prev],
      [first, prev, last, next],
      [last, first, next, prev],
    ];
    for (const parts of orders) {
      expect(nextLink(link(parts.join(", ")))).toBe(`${API}?page=3`);
    }
  });

  test("null when only prev and last parts are present", () => {
    expect(nextLink(link(`<${API}?page=1>; rel="prev", <${API}?page=9>; rel="last"`))).toBeNull();
  });

  test("tolerates extra or no whitespace around the semicolon", () => {
    expect(nextLink(link(`<${API}?page=2>;rel="next"`))).toBe(`${API}?page=2`);
    expect(nextLink(link(`<${API}?page=2>   ;   rel="next"`))).toBe(`${API}?page=2`);
    expect(nextLink(link(`<${API}?page=1>;rel="prev",<${API}?page=2>;rel="next"`))).toBe(`${API}?page=2`);
  });

  test("returns a URL with a query string unchanged", () => {
    const url = `${API}?state=open&per_page=100&page=2`;
    expect(nextLink(link(`<${url}>; rel="next"`))).toBe(url);
  });

  test("null for malformed parts", () => {
    expect(nextLink(link(`${API}?page=2; rel="next"`))).toBeNull();
    expect(nextLink(link(`<>; rel="next"`))).toBeNull();
    expect(nextLink(link(`<${API}?page=2>; rel=next`))).toBeNull();
  });

  // The header is split on every comma, so a next URL that contains one loses
  // its opening `<` and is not found: pagination would stop early.
  test("a next URL containing a comma gives null (current behaviour)", () => {
    const url = `${API}?labels=bug,ui&page=2`;
    expect(nextLink(link(`<${url}>; rel="next"`))).toBeNull();
    expect(nextLink(link(`<${API}?page=1>; rel="prev", <${url}>; rel="next"`))).toBeNull();
  });

  test("a comma in another part's URL does not hide the next URL", () => {
    expect(nextLink(link(`<${API}?labels=bug,ui&page=1>; rel="prev", <${API}?page=3>; rel="next"`))).toBe(
      `${API}?page=3`,
    );
  });
});
