// What server/log.ts prints for an exception: one entry per error, its first line and its frames,
// never a query, a credential or the text a parser quoted.
import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi, type MockInstance } from "vitest";
import { logError, logged, scrubText } from "./log.ts";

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

test("a later line of the message that looks like a frame is not printed: frames come from after the message", () => {
  const token = `ghp_${"a".repeat(40)}`;
  logError("here", new Error(`x\n    at https://h/p?sig=SECRETSECRET ${token}`));
  const entry = printed()[0]!;
  expect(entry.split("\n")[0]).toBe("here: Error: x");
  for (const part of ["SECRETSECRET", token, "ghp_", "https://h/p"]) expect(entry).not.toContain(part);
});

test("a real frame whose file address carries a query is printed without it", () => {
  const thrower = new Function("throw new Error('boom');\n//# sourceURL=https://h.example/w.js?v=QUERYSECRET") as () => never;
  let err: unknown;
  try {
    thrower();
  } catch (e) {
    err = e;
  }
  expect((err as Error).stack).toContain("https://h.example/w.js?v=QUERYSECRET");
  logError("here", err);
  const entry = printed()[0]!;
  expect(entry).toMatch(/^\s+at .*https:\/\/h\.example\/w\.js/m);
  expect(entry).not.toContain("QUERYSECRET");
});

test("a message or stack that is not a string, or whose getter throws, counts as empty: no throw, one entry, the same rejection", async () => {
  const numbered = new Error("");
  (numbered as unknown as { message: unknown }).message = 42;
  const stacked = new Error("stacked");
  (stacked as unknown as { stack: unknown }).stack = { lines: ["    at secret-frame"] };
  const getter = new Error("getter");
  Object.defineProperty(getter, "stack", { get: () => { throw new Error("stack getter"); } });
  const heads = ["here: Error", "here: Error: stacked", "here: Error: getter"];
  for (const [i, err] of [numbered, stacked, getter].entries()) {
    spy.mockClear();
    expect(() => logError("here", err)).not.toThrow();
    const out = printed();
    expect(out).toHaveLength(1);
    expect(out[0]!.split("\n")[0]).toBe(heads[i]);
    expect(out[0]).not.toContain("secret-frame");
    spy.mockClear();
    expect(await logged("here", () => Promise.reject(err)).catch((e: unknown) => e)).toBe(err);
    expect(printed()).toHaveLength(1);
  }
});

test("what cannot be made into an entry or printed gives the fixed line, and logged still rejects with the same object", async () => {
  const proxy = new Proxy({}, { getPrototypeOf: () => { throw new Error("trap"); } });
  logError("here", proxy);
  expect(printed()).toEqual(["here: an error that could not be printed"]);

  spy.mockClear();
  spy.mockImplementationOnce(() => { throw new Error("channel"); });
  const err = new Error("boom");
  expect(await logged("there", () => Promise.reject(err)).catch((e: unknown) => e)).toBe(err);
  expect(spy.mock.calls.at(-1)).toEqual(["there: an error that could not be printed"]);

  spy.mockClear();
  spy.mockImplementation(() => { throw new Error("channel"); });
  expect(await logged("there", () => Promise.reject(proxy)).catch((e: unknown) => e)).toBe(proxy);
});

test("a lone JWT, a Basic value and an email address are redacted", () => {
  const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJvd25lciJ9.c2lnbmF0dXJlLXBhcnQ";
  logError("here", new Error(`token ${jwt} auth Basic dXNlcjpwYXNzd29yZA== from owner@example.com`));
  const head = printed()[0]!.split("\n")[0];
  expect(head).toBe("here: Error: token [redacted] auth Basic [redacted] from [redacted]");
});

const JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJvd25lciJ9.c2lnbmF0dXJlLXBhcnQ";
test.each([
  ["after token=", `token=${JWT}`, "token=[redacted]"],
  ["after x_", `x_${JWT}`, "[redacted]"],
  ["after a-", `a-${JWT}`, "[redacted]"],
  ["inside a path", `GET /api/${JWT}/me`, "GET /api/[redacted]/me"],
])("a JWT %s is redacted", (_, line, cleaned) => {
  expect(scrubText(line)).toBe(cleaned);
});

test("a private key goes: whole, with no end, quoted, joined by a written \\n, encrypted; only named, the words after it stay", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim();
  const encrypted = privateKey.export({ type: "pkcs1", format: "pem", cipher: "aes-128-cbc", passphrase: "p" }).toString().trim();
  const lines = pem.split("\n");
  const body = lines.filter((l) => !l.startsWith("-----"));
  expect(body.length).toBeGreaterThan(4);
  expect(encrypted.split("\n").slice(1, 3).map((l) => l.split(":")[0])).toEqual(["Proc-Type", "DEK-Info"]);
  const noEnd = lines.slice(0, -1); // its last line is the key's end
  const cases: [string, string][] = [
    [`key: ${pem} rotated`, "key: [redacted] rotated"],
    [`key:\n${noEnd.join("\n")}`, "key:\n[redacted]"],
    [`key:\n${noEnd.join("\n")}\nthe rest was cut`, "key:\n[redacted]\nthe rest was cut"],
    [`key:\n${noEnd.slice(0, -1).join("\n")} and more words`, "key:\n[redacted] and more words"],
    [`${noEnd.map((l) => `> ${l}`).join("\n")}\n>\n> please rotate it`, "> [redacted]\n>\n> please rotate it"],
    [`const k = ${noEnd.map((l) => `"${l}\\n"`).join(" +\n  ")};`, `const k = "[redacted]\\n";`],
    [`{"k": "${noEnd.join("\\n")}"} sent`, `{"k": "[redacted]"} sent`],
    [`in ${pem.replaceAll("\n", "\\n")} out`, "in [redacted] out"],
    [`was: ${encrypted.split("\n").slice(0, -1).join("\n")}`, "was: [redacted]"],
    ["look for -----BEGIN RSA PRIVATE KEY----- in the file", "look for [redacted] in the file"],
    ["-----BEGIN OPENSSH PRIVATE KEY-----\nwas found in the log", "[redacted]\nwas found in the log"],
  ];
  for (const [text, cleaned] of cases) {
    const out = scrubText(text);
    expect(out).toBe(cleaned);
    for (const l of [...body, ...encrypted.split("\n").slice(1)]) if (l.length >= 8) expect(out).not.toContain(l);
  }
});

// A fixed key whose last line is shorter than a key's line: in JSON, a quote, comma or brace follows it, not a break.
test("a private key's short last line goes when its lines are joined by a written \\n before a quote, comma or brace", () => {
  const body = Buffer.from(Array.from({ length: 441 }, (_, i) => (i * 37 + 11) & 255)).toString("base64").match(/.{1,64}/g)!;
  expect(body.at(-1)).toBe("e6DF6g80WX6j");
  const joined = ["-----BEGIN PRIVATE KEY-----", ...body].join("\\n");
  const cases: [string, string][] = [
    [`{"k": "${joined}"} sent`, `{"k": "[redacted]"} sent`],
    [`{"k": "${joined}", "n": 1}`, `{"k": "[redacted]", "n": 1}`],
    [`{"k": ${joined}}`, `{"k": [redacted]}`],
    [`k: ${joined}, then words`, "k: [redacted], then words"],
    [`{"m": "-----BEGIN RSA PRIVATE KEY-----"} and words`, `{"m": "[redacted]"} and words`],
  ];
  for (const [text, cleaned] of cases) expect(scrubText(text)).toBe(cleaned);
});

// Both sides run on the same machine at the same moment, so the ratio holds however fast it is.
test("cleaning takes time in proportion to the length", () => {
  const filled = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
  const best = (s: string) => {
    let min = Infinity;
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      scrubText(s);
      min = Math.min(min, performance.now() - start);
    }
    return min;
  };
  const units = ["ghp_", "github_pat_", "sk-ant-", "Bearer ", "Basic ", "eyJ-", "eyJ.", "x-access-token:", "a@", "x@a.", "a",
    "-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----\nA\n", "-----BEGIN PRIVATE KEY-----\\n> \"A\" +\\n",
    "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,\n", "-----END PRIVATE KEY-----"];
  for (const n of [128_000, 1_000_000]) {
    const words = best(filled("word ", n));
    for (const unit of units) expect(best(filled(unit, n)), `${JSON.stringify(unit)} × ${n}`).toBeLessThanOrEqual(50 * words);
  }
}, 60_000);

test("the place loses its query, its fragment and a token, and is cut, in the entry and in the fixed line", () => {
  const token = `ghp_${"t".repeat(40)}`;
  const where = `GET /tickets/${token}?q=QUERYSECRET#FRAGMENTSECRET`;
  logError(where, new Error("boom"));
  logError(where, new Proxy({}, { getPrototypeOf: () => { throw new Error("trap"); } }));
  const out = printed();
  expect(out.map((e) => e.split("\n")[0])).toEqual(["GET /tickets/[redacted]: Error: boom", "GET /tickets/[redacted]: an error that could not be printed"]);
  for (const part of ["QUERYSECRET", "FRAGMENTSECRET", token, "ghp_", "#"]) expect(out.join("\n")).not.toContain(part);
  spy.mockClear();
  logError(`GET /${"p".repeat(400)}`, new Error("boom"));
  expect(printed()[0]!.split("\n")[0]).toBe(`GET /${"p".repeat(295)}: Error: boom`);
});

test("a line break in the name or a carriage return or line separator in the message gives one head line", () => {
  const named = new Error("boom");
  named.name = "Bad\nINJECTED: forged";
  logError("here", named);
  logError("here", new Error("one\rINJECTED: forged more"));
  logError("here", new Error("two\u2028INJECTED: forged again"));
  const heads = printed().map((e) => e.split("\n").filter((l) => !/^\s+at /.test(l)));
  expect(heads).toEqual([["here: Bad INJECTED: forged: boom"], ["here: Error: one INJECTED: forged more"], ["here: Error: two INJECTED: forged again"]]);
  for (const e of printed()) expect(e).not.toMatch(/[\r\u2028\u2029]/);
});

test.each([
  ["basic validation failed", "basic validation failed"],
  ["Basic validation failed", "Basic validation failed"],
  ["clone git@github.com:o/r.git", "clone git@github.com:o/r.git"],
  ["missing icon@2x.png", "missing icon@2x.png"],
  ["missing icon@3x.webp", "missing icon@3x.webp"],
  ["auth Basic dXNlcjpwYXNzd29yZA==", "auth Basic [redacted]"],
  ["auth basic Credentials", "auth basic [redacted]"],
  ["from owner@example.com", "from [redacted]"],
  ["from git.bot@example.com", "from [redacted]"],
  ["from owner@2x.example.com", "from [redacted]"],
  ["pkg@1.2.3-beta.rc", "[redacted]"],
])("%j is cleaned to %j", (line, cleaned) => {
  expect(scrubText(line)).toBe(cleaned);
});

test("a frame naming a private method keeps its #", () => {
  const err = new Error("boom");
  err.stack = "Error: boom\n    at Foo.#bar (file:///w.js:1:2)";
  logError("here", err);
  expect(printed()[0]).toBe("here: Error: boom\n    at Foo.#bar (file:///w.js:1:2)");
});
