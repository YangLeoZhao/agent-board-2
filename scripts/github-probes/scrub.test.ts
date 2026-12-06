import { generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "vitest";
import { SCRUBBED, scrub } from "./scrub.ts";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();

describe("scrub", () => {
  test("removes each known secret wherever it appears", () => {
    const out = scrub({ a: ["x secret-one y"], b: { c: "secret-two" } }, ["secret-one", "secret-two"]);
    expect(out).toEqual({ a: [`x ${SCRUBBED} y`], b: { c: SCRUBBED } });
  });

  test("removes anything shaped like a GitHub token, a JWT or a private key, known or not", () => {
    const shapes = [
      "ghs_16C7e42F292c6912E7710c838347Ae178B4a",
      "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
      "github_pat_11ABCDEFG0123456789_abcdefghijklmnop",
      "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxIn0.c2lnbmF0dXJl",
      PEM.trim(),
    ];
    for (const s of shapes) expect(scrub({ m: `before ${s} after` }, [])).toEqual({ m: `before ${SCRUBBED} after` });
  });

  test("blanks every field named token", () => {
    expect(scrub({ token: "anything", expires_at: "2026-12-06T00:00:00Z" }, [])).toEqual({
      token: SCRUBBED,
      expires_at: "2026-12-06T00:00:00Z",
    });
  });

  test("leaves everything else alone", () => {
    const v = { sha: "a".repeat(40), n: 3, ok: true, none: null, list: ["ghs_short", "main"] };
    expect(scrub(v, [])).toEqual(v);
  });
});
