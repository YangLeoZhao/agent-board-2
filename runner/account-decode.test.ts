// The decoders behind holdsToken's views of a haystack, and the base64 forms
// it searches for. holdsToken is tested whole in units.test.ts; these pin each
// helper's edges, so a change to one cannot hide behind the others.

import { describe, expect, test } from "vitest";
import { base64Forms, holdsToken, jsonUnescape, percentDecode, TOKEN_WINDOW } from "./account.ts";

describe("percentDecode", () => {
  test("leaves the empty string and plain text unchanged", () => {
    expect(percentDecode("")).toBe("");
    expect(percentDecode("plain text, no escapes")).toBe("plain text, no escapes");
  });

  test("decodes escapes in upper and lower case", () => {
    expect(percentDecode("%41%42%43")).toBe("ABC");
    expect(percentDecode("%2F%2f")).toBe("//");
    expect(percentDecode("a%3Db%3db")).toBe("a=b=b");
  });

  test.each(["%", "%4", "%zz", "x%", "%g1", "%4%"])("leaves the truncated or invalid escape %j unchanged", (s) => {
    expect(percentDecode(s)).toBe(s);
  });

  test("decodes one pass only", () => {
    expect(percentDecode("%2541")).toBe("%41");
    expect(percentDecode(percentDecode("%2541"))).toBe("A");
  });
});

describe("jsonUnescape", () => {
  test.each([
    [String.raw`\"`, '"'],
    [String.raw`\\`, "\\"],
    [String.raw`\/`, "/"],
    [String.raw`\b`, "\b"],
    [String.raw`\f`, "\f"],
    [String.raw`\n`, "\n"],
    [String.raw`\r`, "\r"],
    [String.raw`\t`, "\t"],
    [String.raw`\u0041`, "A"],
    [String.raw`\u004a\u004A`, "JJ"],
    [String.raw`\u00e9\u00E9`, "\u00e9\u00e9"],
  ])("decodes %s", (s, want) => {
    expect(jsonUnescape(s)).toBe(want);
  });

  test("decodes escapes inside text", () => {
    expect(jsonUnescape(String.raw`a\tb\nc\u0044`)).toBe("a\tb\ncD");
  });

  test("reads left to right: a doubled backslash before u0041 is one backslash and the text", () => {
    expect(jsonUnescape(String.raw`\\u0041`)).toBe(String.raw`\u0041`);
  });

  test.each([String.raw`\x`, String.raw`\a`, String.raw`\U0041`, String.raw`\u`, String.raw`\u004`, String.raw`\u00zz`, "\\", "abc\\"])(
    "leaves %s unchanged",
    (s) => {
      expect(jsonUnescape(s)).toBe(s);
    },
  );
});

describe("base64Forms", () => {
  // Its base64 holds `+` and `/` at every offset, so the two alphabets differ.
  const token = "fake-token>>>???~~~";

  test("an empty token has no forms", () => {
    expect(base64Forms("")).toEqual([]);
  });

  test.each([0, 1, 2])("a stream with the token at offset %i holds a form in each alphabet", (k) => {
    const forms = base64Forms(token);
    const standard = Buffer.concat([Buffer.alloc(k, 0x61), Buffer.from(token), Buffer.from("tail")]).toString("base64");
    const urlSafe = Buffer.concat([Buffer.alloc(k, 0x61), Buffer.from(token), Buffer.from("tail")]).toString("base64url");
    expect(standard).toMatch(/[+/]/);
    expect(urlSafe).not.toBe(standard);
    expect(forms.some((f) => standard.includes(f))).toBe(true);
    expect(forms.some((f) => urlSafe.includes(f))).toBe(true);
  });

  test("the forms of the current code", () => {
    expect(base64Forms(token)).toEqual([
      "ZmFrZS10b2tlbj4+Pj8/P35+f",
      "ZmFrZS10b2tlbj4-Pj8_P35-f",
      "Zha2UtdG9rZW4+Pj4/Pz9+fn",
      "Zha2UtdG9rZW4-Pj4_Pz9-fn",
      "mYWtlLXRva2VuPj4+Pz8/fn5+",
      "mYWtlLXRva2VuPj4-Pz8_fn5-",
    ]);
  });

  test.each([token, "a", "ab", "abc", "sk-ant-oat01-xyz"])("the forms of %j hold no duplicate, no empty string and no padding", (t) => {
    const forms = base64Forms(t);
    expect(new Set(forms).size).toBe(forms.length);
    for (const f of forms) {
      expect(f).not.toBe("");
      expect(f).not.toContain("=");
    }
  });
});

describe("holdsToken at the shortest token it searches parts of", () => {
  const token = "AbCdEfGhIjKlMnOpQrStUvWxY";

  test("finds each part of TOKEN_WINDOW characters, and not a shorter one", () => {
    expect(token.length).toBe(TOKEN_WINDOW + 1);
    const among = (part: string) => `some words ${part} more words`;
    expect(holdsToken(among(token.slice(0, TOKEN_WINDOW)), token)).toBe(true);
    expect(holdsToken(among(token.slice(1)), token)).toBe(true);
    expect(holdsToken(among(token.slice(0, TOKEN_WINDOW - 1)), token)).toBe(false);
  });
});
