// What server/log.ts prints for an exception: one entry per error, its first line and its frames,
// never a query, a credential or the text a parser quoted.
import { afterEach, beforeEach, expect, test, vi, type MockInstance } from "vitest";
import { logError, logged } from "./log.ts";

let spy: MockInstance<typeof console.error>;
beforeEach(() => {
  spy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => spy.mockRestore());

const printed = (): string[] => spy.mock.calls.map((c) => {
  expect(c).toHaveLength(1);
  return c[0] as string;
});

test("a two-line message gives its first line and the frames, not the second line nor the rest of the stack", () => {
  const err = new Error("first line\nsecond line");
  logError("here", err);
  const [entry, ...more] = printed();
  expect(more).toEqual([]);
  const lines = entry!.split("\n");
  expect(lines[0]).toBe("here: Error: first line");
  expect(lines.length).toBeGreaterThan(1);
  for (const l of lines.slice(1)) expect(l).toMatch(/^\s+at /);
  expect(entry).not.toContain("second line");
});

test("at most 20 frames, each cut at 300 characters", () => {
  const err = new Error("deep");
  err.stack = ["Error: deep", ...Array.from({ length: 30 }, (_, i) => `    at f${i} (${"p".repeat(400)})`)].join("\n");
  logError("here", err);
  const lines = printed()[0]!.split("\n");
  expect(lines).toHaveLength(21);
  for (const l of lines) expect(l.length).toBeLessThanOrEqual(300);
});

test("an AggregateError of two gives two entries, none for itself", () => {
  logError("alarm", new AggregateError([new TypeError("one"), new RangeError("two")], "factory: work failed"));
  const out = printed();
  expect(out.map((e) => e.split("\n")[0])).toEqual(["alarm: TypeError: one", "alarm: RangeError: two"]);
  expect(out.join("\n")).not.toContain("factory: work failed");
});

test("a message loses an address's query and a bearer token", () => {
  logError("here", new Error("PUT https://x.example/a?sig=S1 Bearer abcdefghijklmnop1234 failed"));
  const entry = printed()[0]!;
  expect(entry.split("\n")[0]).toBe("here: Error: PUT https://x.example/a Bearer [redacted] failed");
  expect(entry).not.toContain("sig=S1");
  expect(entry).not.toContain("abcdefghijklmnop1234");
});

test("a SyntaxError's message is left out: the parser quotes the text it could not read", () => {
  let err: unknown;
  try {
    JSON.parse("secret words");
  } catch (e) {
    err = e;
  }
  logError("here", err);
  const entry = printed()[0]!;
  expect(entry.split("\n")[0]).toBe("here: SyntaxError");
  expect(entry).not.toMatch(/secret|words/);
});

test("a thrown value that is no Error is printed as its typeof alone", () => {
  logError("here", "Bearer abcdefghijklmnop1234 the thrown text");
  logError("here", null);
  expect(printed()).toEqual(["here: string", "here: object"]);
});

test("a message of 10,000 characters gives at most 300 of them", () => {
  logError("here", new Error("x".repeat(10_000)));
  expect(printed()[0]!.split("\n")[0]!.match(/x+/)![0].length).toBeLessThanOrEqual(300);
});

test("logged rejects with the very same error, printed once, and prints nothing when the work succeeds", async () => {
  expect(await logged("ok", async () => 7)).toBe(7);
  expect(spy).not.toHaveBeenCalled();
  const err = new Error("boom");
  const caught = await logged("bad", () => Promise.reject(err)).catch((e: unknown) => e);
  expect(caught).toBe(err);
  expect(printed().map((e) => e.split("\n")[0])).toEqual(["bad: Error: boom"]);
});
