// The guards on both doors: a body is read as a JSON object, an event is checked against
// its shape, and a path's id is a plain positive integer, or the request is refused.
import { describe, expect, test } from "vitest";
import { MAX_BODY, count, idOf, json, list, maybe, objectBody, oneOf, positive, shaped, text } from "./http.ts";

const post = (body: string) => new Request("https://board.test/", { method: "POST", body });

// A JSON object written in exactly `n` characters.
const objectOf = (n: number) => {
  const raw = `{"a":"${"x".repeat(n - 8)}"}`;
  expect(raw.length).toBe(n);
  return raw;
};

async function refused(body: string, status: number, error: string) {
  const r = await objectBody(post(body));
  expect(r).toBeInstanceOf(Response);
  const res = r as Response;
  expect(res.status).toBe(status);
  expect(await res.json()).toEqual({ error });
}

describe("json", () => {
  test("answers with the status and body given, never stored and read as JSON only", async () => {
    for (const [status, body] of [[200, { ok: true, n: [1, 2] }], [409, { error: "conflict" }]] as const) {
      const res = json(status, body);
      expect(res.status).toBe(status);
      expect([...res.headers]).toEqual([
        ["cache-control", "no-store"],
        ["content-type", "application/json"],
        ["x-content-type-options", "nosniff"],
      ]);
      expect(await res.json()).toEqual(body);
    }
  });
});

describe("objectBody", () => {
  test("returns the object for a JSON object", async () => {
    expect(await objectBody(post('{"a":1,"b":[true]}'))).toEqual({ a: 1, b: [true] });
    expect(await objectBody(post("{}"))).toEqual({});
  });

  test("takes a body of exactly MAX_BODY characters", async () => {
    const r = await objectBody(post(objectOf(MAX_BODY)));
    expect(r).not.toBeInstanceOf(Response);
    expect((r as Record<string, unknown>).a).toHaveLength(MAX_BODY - 8);
  });

  test("answers 413 past MAX_BODY characters", async () => {
    await refused(objectOf(MAX_BODY + 1), 413, "body too large");
  });

  test("answers 400 to a body that is not JSON", async () => {
    for (const body of ["", "{", "{a:1}", "not json"]) await refused(body, 400, "body is not JSON");
  });

  test("answers 400 to JSON that is not an object", async () => {
    for (const body of ["[]", "[1,2]", "null", "1", "0", '"a"', "true"]) await refused(body, 400, "body is not an object");
  });
});

describe("shaped", () => {
  const ev = shaped({ id: positive, note: text, tag: maybe(text) }, ["tag"]);

  test("accepts exactly the keys, each of its kind", () => {
    expect(ev({ id: 1, note: "n", tag: "t" })).toBe(true);
    expect(ev({ id: 1, note: "n", tag: null })).toBe(true);
  });

  test("accepts a missing optional key", () => {
    expect(ev({ id: 1, note: "n" })).toBe(true);
  });

  test("refuses a missing required key", () => {
    expect(ev({ id: 1 })).toBe(false);
    expect(ev({ note: "n", tag: "t" })).toBe(false);
    expect(ev({})).toBe(false);
  });

  test("refuses an unknown key", () => {
    expect(ev({ id: 1, note: "n", extra: 0 })).toBe(false);
    expect(ev({ id: 1, note: "n", extra: undefined })).toBe(false);
  });

  test("refuses a key of the wrong kind, an optional one included", () => {
    expect(ev({ id: 0, note: "n" })).toBe(false);
    expect(ev({ id: 1, note: 1 })).toBe(false);
    expect(ev({ id: 1, note: "n", tag: 1 })).toBe(false);
    expect(ev({ id: 1, note: "n", tag: undefined })).toBe(false);
  });

  test("refuses what is not an object", () => {
    for (const v of [null, undefined, [], [1], "s", 1, true]) expect(ev(v)).toBe(false);
  });
});

describe("checks at their boundaries", () => {
  test("count takes 0 up to the largest safe integer", () => {
    for (const v of [0, 1, Number.MAX_SAFE_INTEGER]) expect(count(v)).toBe(true);
    for (const v of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "1", null, undefined]) expect(count(v)).toBe(false);
  });

  test("positive takes 1 up to the largest safe integer", () => {
    for (const v of [1, 2, Number.MAX_SAFE_INTEGER]) expect(positive(v)).toBe(true);
    for (const v of [0, -1, 0.5, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "1", null, undefined]) expect(positive(v)).toBe(false);
  });

  test("maybe takes null or what its check takes, and not undefined", () => {
    const c = maybe(positive);
    expect(c(null)).toBe(true);
    expect(c(1)).toBe(true);
    expect(c(0)).toBe(false);
    expect(c(undefined)).toBe(false);
  });

  test("oneOf takes only the listed strings", () => {
    const c = oneOf(["a", "b"]);
    expect(c("a")).toBe(true);
    expect(c("b")).toBe(true);
    for (const v of ["", "A", "c", "ab", ["a"], null, undefined, 1]) expect(c(v)).toBe(false);
    expect(oneOf([])("a")).toBe(false);
  });

  test("list takes an array whose every item passes, the empty one included", () => {
    const c = list(count);
    expect(c([])).toBe(true);
    expect(c([0, 1, 2])).toBe(true);
    expect(c([0, -1])).toBe(false);
    expect(c([null])).toBe(false);
    for (const v of [{}, { 0: 1, length: 1 }, "01", null, undefined, 0]) expect(c(v)).toBe(false);
  });
});

describe("idOf", () => {
  test("accepts a positive integer written plainly, up to 15 digits", () => {
    expect(idOf("1")).toBe(1);
    expect(idOf("42")).toBe(42);
    expect(idOf("999999999999999")).toBe(999999999999999);
    expect(idOf("100000000000000")).toBe(100000000000000);
  });

  test("refuses anything else", () => {
    for (const s of ["0", "01", "-1", "+1", "1.5", "1e3", " 1", "1 ", "0x1", "a", "1000000000000000", ""]) expect(idOf(s)).toBeNull();
    expect(idOf(undefined)).toBeNull();
  });
});
