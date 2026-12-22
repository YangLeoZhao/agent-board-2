import { describe, expect, test } from "vitest";
import { signWebhook, verifyWebhookSignature } from "./webhook.ts";

const SECRET = "fake-webhook-secret";
const enc = new TextEncoder();
const BODY = enc.encode('{"action":"opened","number":7}');

function hexOf(header: string): string {
  return header.slice("sha256=".length);
}

describe("server/github/webhook verifyWebhookSignature", () => {
  test("a valid signature passes", () => {
    expect(verifyWebhookSignature(BODY, signWebhook(BODY, SECRET), SECRET)).toBe(true);
  });

  test("a valid signature passes for an empty body", () => {
    const empty = new Uint8Array(0);
    expect(verifyWebhookSignature(empty, signWebhook(empty, SECRET), SECRET)).toBe(true);
    expect(verifyWebhookSignature(empty, signWebhook("", SECRET), SECRET)).toBe(true);
  });

  test("a valid signature passes for non-ASCII bytes", () => {
    const utf8 = enc.encode('{"title":"Grüße – 日本語 🚀"}');
    expect(verifyWebhookSignature(utf8, signWebhook(utf8, SECRET), SECRET)).toBe(true);
    const raw = Uint8Array.from([0x00, 0x80, 0xfe, 0xff, 0xc3, 0x28]);
    expect(verifyWebhookSignature(raw, signWebhook(raw, SECRET), SECRET)).toBe(true);
  });

  test("upper-case hex digits still pass", () => {
    const upper = `sha256=${hexOf(signWebhook(BODY, SECRET)).toUpperCase()}`;
    expect(verifyWebhookSignature(BODY, upper, SECRET)).toBe(true);
  });

  test("an upper-case SHA256= prefix fails", () => {
    const header = `SHA256=${hexOf(signWebhook(BODY, SECRET))}`;
    expect(verifyWebhookSignature(BODY, header, SECRET)).toBe(false);
  });

  test("false for a null or empty header", () => {
    expect(verifyWebhookSignature(BODY, null, SECRET)).toBe(false);
    expect(verifyWebhookSignature(BODY, "", SECRET)).toBe(false);
  });

  test("false for a sha1= prefix or a missing prefix", () => {
    const hex = hexOf(signWebhook(BODY, SECRET));
    expect(verifyWebhookSignature(BODY, `sha1=${hex}`, SECRET)).toBe(false);
    expect(verifyWebhookSignature(BODY, hex, SECRET)).toBe(false);
  });

  test("false for 63 or 65 hex digits", () => {
    const hex = hexOf(signWebhook(BODY, SECRET));
    expect(hex).toHaveLength(64);
    expect(verifyWebhookSignature(BODY, `sha256=${hex.slice(0, 63)}`, SECRET)).toBe(false);
    expect(verifyWebhookSignature(BODY, `sha256=${hex}0`, SECRET)).toBe(false);
  });

  test("false for non-hex characters", () => {
    const hex = hexOf(signWebhook(BODY, SECRET));
    expect(verifyWebhookSignature(BODY, `sha256=${hex.slice(0, 63)}g`, SECRET)).toBe(false);
    expect(verifyWebhookSignature(BODY, `sha256=${"z".repeat(64)}`, SECRET)).toBe(false);
  });

  test("false for a trailing space or newline", () => {
    const header = signWebhook(BODY, SECRET);
    expect(verifyWebhookSignature(BODY, `${header} `, SECRET)).toBe(false);
    expect(verifyWebhookSignature(BODY, `${header}\n`, SECRET)).toBe(false);
  });

  test("false when one hex digit is changed", () => {
    const hex = hexOf(signWebhook(BODY, SECRET));
    const last = hex.slice(-1);
    const changed = `${hex.slice(0, 63)}${last === "0" ? "1" : "0"}`;
    expect(verifyWebhookSignature(BODY, `sha256=${changed}`, SECRET)).toBe(false);
  });

  test("false when the body differs by one byte", () => {
    const header = signWebhook(BODY, SECRET);
    const other = Uint8Array.from(BODY);
    other[0] = (other[0] ?? 0) ^ 0x01;
    expect(verifyWebhookSignature(other, header, SECRET)).toBe(false);
  });

  test("false when the secret differs", () => {
    const header = signWebhook(BODY, "fake-other-secret");
    expect(verifyWebhookSignature(BODY, header, SECRET)).toBe(false);
  });
});

describe("server/github/webhook signWebhook", () => {
  test("matches a fixed known-answer vector", () => {
    expect(signWebhook("hello webhook", "fake-kat-secret")).toBe(
      "sha256=69f858f2506d3555e156367a21141452d167b4d7fe1c2d225133264707e36262",
    );
    expect(signWebhook(enc.encode("hello webhook"), "fake-kat-secret")).toBe(
      "sha256=69f858f2506d3555e156367a21141452d167b4d7fe1c2d225133264707e36262",
    );
  });
});
