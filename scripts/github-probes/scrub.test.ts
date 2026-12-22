import { generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "vitest";
import { SCRUBBED, scrub } from "./scrub.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PKCS1 = privateKey.export({ type: "pkcs1", format: "pem" }).toString().trim();
const PKCS8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim();

describe("scrub", () => {
  test("removes each known secret wherever it appears", () => {
    const out = scrub({ a: ["x secret-one y"], b: { c: "secret-two" } }, ["secret-one", "secret-two"]);
    expect(out).toEqual({ a: [`x ${SCRUBBED} y`], b: { c: SCRUBBED } });
  });

  test("removes anything shaped like a GitHub token, a JWT or a private key, known or not", () => {
    const shapes = [
      "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
      "gho_16C7e42F292c6912E7710c838347Ae178B4a",
      "ghu_16C7e42F292c6912E7710c838347Ae178B4a",
      "ghs_16C7e42F292c6912E7710c838347Ae178B4a",
      "ghr_16C7e42F292c6912E7710c838347Ae178B4a",
      "github_pat_11ABCDEFG0123456789_abcdefghijklmnop",
      "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxIn0.c2lnbmF0dXJl",
      PKCS1,
      PKCS8,
      // A key stored with literal backslash-n instead of line breaks.
      PKCS1.replaceAll("\n", "\\n"),
    ];
    for (const s of shapes) expect(scrub({ m: `before ${s} after` }, [])).toEqual({ m: `before ${SCRUBBED} after` });
  });

  test("removes a private key cut short, from its BEGIN line to the end of the text", () => {
    const cut = PKCS1.slice(0, 900);
    expect(scrub({ m: `answer: ${cut}` }, [])).toEqual({ m: `answer: ${SCRUBBED}` });
    expect(scrub(`x ${PKCS8.slice(0, 400)}`, [])).toBe(`x ${SCRUBBED}`);
  });

  test("blanks every field named token or *_token, at any depth, and token query params in URLs", () => {
    expect(scrub({ token: "anything", temp_clone_token: "clone-secret", expires_at: "2026-12-06T00:00:00Z" }, [])).toEqual({
      token: SCRUBBED,
      temp_clone_token: SCRUBBED,
      expires_at: "2026-12-06T00:00:00Z",
    });
    expect(scrub({ a: [{ b: { token: "deep" } }] }, [])).toEqual({ a: [{ b: { token: SCRUBBED } }] });
    expect(
      scrub(
        {
          download_url: "https://raw.githubusercontent.com/o/r/main/f?token=ABC123XYZ",
          other: "https://example.test/x?a=1&token=SECRET999&b=2",
        },
        [],
      ),
    ).toEqual({
      download_url: `https://raw.githubusercontent.com/o/r/main/f?token=${SCRUBBED}`,
      other: `https://example.test/x?a=1&token=${SCRUBBED}&b=2`,
    });
  });

  test("scrubs object keys too", () => {
    expect(scrub({ "Bearer secret-one": 1 }, ["secret-one"])).toEqual({ [`Bearer ${SCRUBBED}`]: 1 });
  });

  test("an empty secret removes nothing", () => {
    expect(scrub({ m: "abc" }, [""])).toEqual({ m: "abc" });
  });

  test("leaves everything else alone", () => {
    const v = { sha: "a".repeat(40), n: 3, ok: true, none: null, list: ["ghs_short", "main"] };
    expect(scrub(v, [])).toEqual(v);
  });
});
