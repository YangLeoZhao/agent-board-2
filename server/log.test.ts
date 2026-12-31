// What server/log.ts prints for an exception: one entry per error, its first line and its frames,
// never a query, a credential or the text a parser quoted.
import { afterEach, beforeEach, expect, test, vi, type MockInstance } from "vitest";
import { cpuMs } from "../core/test/load.ts";
import { logError, logged, scrubText } from "./log.ts";
import { ADDRESS, BASIC_VALUE, BEARER_VALUE, INSTALLATION, KEY_LINES, TOKEN, UNSEEN } from "./test/disguised.ts";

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

// Made-up keys, the same on every run: a first line, full lines of `width`, and a last line of `last`.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const keyLine = (i: number, width: number) => (ALPHABET.slice((5 * i) % 64) + ALPHABET.slice(0, (5 * i) % 64)).slice(0, width);
const madeUp = (full: number, last: number, width = 64): string[] =>
  ["-----BEGIN PRIVATE KEY-----", ...Array.from({ length: full }, (_, i) => keyLine(i, width)), keyLine(full, last)];
type Form = [string, (key: string[]) => string, string];

const GOES: Form[] = [
  ["whole", (k) => `key: ${[...k, "-----END PRIVATE KEY-----"].join("\n")} rotated`, "key: [redacted] rotated"],
  ["with no end", (k) => `key:\n${k.join("\n")}`, "key:\n[redacted]"],
  ["with CRLF", (k) => `key:\r\n${k.join("\r\n")}\r\n`, "key:\r\n[redacted]\r\n"],
  ["with words after it", (k) => `key:\n${k.join("\n")} and more words`, "key:\n[redacted] and more words"],
  ["with dots", (k) => `key:\n${k.join("\n")}...`, "key:\n[redacted]..."],
  ["after >", (k) => `${k.map((l) => `> ${l}`).join("\n")}\n>\n> please rotate it`, "> [redacted]\n>\n> please rotate it"],
  ["in strings joined by +", (k) => `const k = "${k.join('\\n" +\n  "')} (cut)";`, 'const k = "[redacted] (cut)";'],
  ["in a list", (k) => `keys = ['${k.join("',\n  '")}...']`, "keys = ['[redacted]...']"],
  ["joined by a written \\n", (k) => `got ${k.join("\\n")}, then stopped`, "got [redacted], then stopped"],
  ["encrypted", (k) => `was: ${["-----BEGIN RSA PRIVATE KEY-----", "Proc-Type: 4,ENCRYPTED",
    "DEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF", "", ...k.slice(1)].join("\n")}`, "was: [redacted]"],
];
test.each(GOES)("a private key %s goes, with 1, 2 or 3 full lines and a last line of 1 to 64", (_, make, cleaned) => {
  for (const full of [1, 2, 3]) for (let last = 1; last <= 64; last++) {
    expect(scrubText(make(madeUp(full, last))), `${full} full, last ${last}`).toBe(cleaned);
  }
});

const QUOTED: Form[] = [
  ["in JSON", (k) => `{"k": "${k.join("\\n")}"} sent`, '{"k": "[redacted]"} sent'],
  ["in a list", (k) => `keys = ["${k.join('",\n  "')}"]`, 'keys = ["[redacted]"]'],
  ["in single quotes", (k) => `k = '${k.join("\\n")}'.trim()`, "k = '[redacted]'.trim()"],
];
test.each(QUOTED)("a private key %s goes to its closing quote, also with lines of 32", (_, make, cleaned) => {
  for (const width of [32, 64]) for (const full of [1, 2, 3]) for (let last = 1; last <= width; last++) {
    expect(scrubText(make(madeUp(full, last, width))), `width ${width}, ${full} full, last ${last}`).toBe(cleaned);
  }
});

// The words after a key stay when its last line is under 64 or an empty line follows it.
const STAYS: [string, (key: string[]) => string, string, number][] = [
  ["on the next line", (k) => `key:\n${k.join("\n")}\nthe rest was cut`, "key:\n[redacted]\nthe rest was cut", 63],
  ["after a written \\n", (k) => `got ${k.join("\\n")}\\nthe rest was cut`, "got [redacted]\\nthe rest was cut", 63],
  ["after an empty line", (k) => `key:\n${k.join("\n")}\n\nthe rest was cut`, "key:\n[redacted]\n\nthe rest was cut", 64],
  ["after an empty CRLF line", (k) => `key:\r\n${k.join("\r\n")}\r\n\r\nthe rest`, "key:\r\n[redacted]\r\n\r\nthe rest", 64],
  ["after a written empty line", (k) => `got ${k.join("\\n")}\\n\\nthe rest`, "got [redacted]\\n\\nthe rest", 64],
  ["after an empty quoted line", (k) => `${k.map((l) => `> ${l}`).join("\n")}\n>\nthe rest`, "> [redacted]\n>\nthe rest", 64],
];
test.each(STAYS)("the words %s stay", (_, make, cleaned, max) => {
  for (const width of [32, 64]) for (const full of [1, 2, 3]) for (let last = 1; last <= Math.min(width, max); last++) {
    expect(scrubText(make(madeUp(full, last, width))), `width ${width}, ${full} full, last ${last}`).toBe(cleaned);
  }
});

test.each([
  ["look for -----BEGIN RSA PRIVATE KEY----- in the file", "look for [redacted] in the file"],
  ["-----BEGIN OPENSSH PRIVATE KEY-----\nwas found in the log", "[redacted]\nwas found in the log"],
  ["-----BEGIN PRIVATE KEY-----\ndon't log it", "[redacted]\ndon't log it"],
  ['"-----BEGIN PRIVATE KEY-----\\nisn\'t it?"', '"[redacted]\\nisn\'t it?"'],
])("only a key's first line named: %j keeps the words after it", (text, cleaned) => {
  expect(scrubText(text)).toBe(cleaned);
});

test("after a last line of 64, the next line's first word goes: the key may go on there", () => {
  for (const full of [1, 2, 3]) {
    const key = madeUp(full, 64);
    expect(scrubText(`key:\n${key.join("\n")}\nthe rest was cut`)).toBe("key:\n[redacted] rest was cut");
    expect(scrubText(`got ${key.join("\\n")}\\nthe rest was cut`)).toBe("got [redacted] rest was cut");
  }
});

// Both sides run on the same machine at the same moment, so the ratio holds however fast it is. The processor
// time, not the clock's: time spent waiting for the processor on a busy machine is in neither. That time is
// counted in ticks of some ms, so the plain words, which the others are held against and are quick, are cleaned
// again and again until 25 ms of it have passed. The others are cleaned once each time.
test("cleaning takes time in proportion to the length", async () => {
  const filled = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
  const repeated = async (s: string) => {
    for (let runs = 1; ; runs *= 2) {
      const ms = await cpuMs(() => {
        for (let i = 0; i < runs; i++) scrubText(s);
      });
      if (ms >= 25) return ms / runs;
    }
  };
  const bestOf3 = async (measure: () => Promise<number>) => {
    let min = Infinity;
    for (let i = 0; i < 3; i++) min = Math.min(min, await measure());
    return min;
  };
  const words = (n: number) => bestOf3(() => repeated(filled("word ", n)));
  const best = (s: string) => bestOf3(() => cpuMs(() => scrubText(s)));
  const units = ["ghp_", "github_pat_", "sk-ant-", "Bearer ", "Basic ", "eyJ-", "eyJ.", "x-access-token:", "a@", "x@a.", "a",
    "-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----\nA\n", "-----BEGIN PRIVATE KEY-----\\n> \"A\" +\\n",
    "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,\n", "-----END PRIVATE KEY-----",
    `-----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}\nA'`, `-----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}${" ".repeat(1000)}`,
    `-----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}\\n${" ".repeat(1000)}`, `-----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}\n${" ".repeat(1000)}`,
    "\u{200B}", "a\u{200B}", "\x1b[31m", "\x1b[0", "Bearer\u{200B}", "ghp_a\u{200B}", "x@a.co\u{AD}", "-----BEGIN PRIVATE KEY-----\rA\r",
    "xghp_", "xgithub_pat_", "ask-ant-", "recog_", `xghs_${"a".repeat(41)}`, `xghs_${"a".repeat(40)}1 `];
  for (const n of [128_000, 1_000_000]) {
    const plain = await words(n);
    for (const unit of units) expect(await best(filled(unit, n)), `${JSON.stringify(unit)} × ${n}`).toBeLessThanOrEqual(50 * plain);
  }
  for (const [name, text] of [
    ["repeated underscore and short token starts", filled("_cog_a", 1_000_000)],
    ["cog_ half a million times", "cog_".repeat(500_000)],
    ["a million CSI starts", "\x1b[".repeat(1_000_000)],
    ["a million CSI parameter digits", `\x1b[${"1".repeat(1_000_000)}ghs_${"a".repeat(20)}`],
    ["a million OSC starts", "\x1b]".repeat(500_000)],
    ["a million 8-bit OSC starts", "\x9d".repeat(1_000_000)],
    ["titles", filled("\x1b]0;t\x07", 1_000_000)],
    ["token starts between titles", filled("ghp_a\x1b]0;b\x07", 1_000_000)],
    ["titles with no end, one a line", filled("\x1b]0;t\n", 1_000_000)],
    ["a letter and ESC ( B", filled("a\x1b(B", 1_000_000)],
    ["8-bit colours", filled("\x9b1;31m", 1_000_000)],
    ["a title of a million letters with no end", `\x1b]0;${"a".repeat(1_000_000)}`],
    ["a million 8-bit CSI parameter digits", `\x9b${"1".repeat(1_000_000)}${GH}`],
  ] as const) {
    expect(await best(text), name).toBeLessThanOrEqual(50 * await words(text.length));
  }
});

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

// Characters nobody sees (server/test/disguised.ts) in a credential or before it, and those that are seen.
const SEEN: readonly (readonly [name: string, char: string])[] = [["a tab", "\t"], ["CR LF", "\r\n"], ["a no-break space", "\u{A0}"]];

test.each([...UNSEEN, ...SEEN])("after %s: a bearer value, a basic value, a token and an address go, and what is before them stays", (_, c) => {
  expect(scrubText(`auth Bearer${c}${BEARER_VALUE} ok`)).toBe(`auth Bearer${c}[redacted] ok`);
  expect(scrubText(`auth${c}Bearer ${BEARER_VALUE} ok`)).toBe(`auth${c}Bearer [redacted] ok`);
  expect(scrubText(`auth Basic${c}${BASIC_VALUE} ok`)).toBe(`auth Basic${c}[redacted] ok`);
  expect(scrubText(`token${c}${TOKEN} ok`)).toBe(`token${c}[redacted] ok`);
  // A word joined to an address by an unseen character goes with it.
  const seen = SEEN.some(([, s]) => s === c);
  expect(scrubText(`from${c}${ADDRESS} ok`)).toBe(seen ? `from${c}[redacted] ok` : "[redacted] ok");
});

test.each(UNSEEN)("%s at every place inside a token or a bearer value: all of it goes, the character too", (_, c) => {
  for (let i = 1; i < TOKEN.length; i++) {
    expect(scrubText(`token ${TOKEN.slice(0, i)}${c}${TOKEN.slice(i)} ok`), `at ${i}`).toBe("token [redacted] ok");
  }
  for (let i = 1; i < BEARER_VALUE.length; i++) {
    expect(scrubText(`auth Bearer ${BEARER_VALUE.slice(0, i)}${c}${BEARER_VALUE.slice(i)} ok`), `at ${i}`).toBe("auth Bearer [redacted] ok");
  }
});

test.each(UNSEEN)("%s inside a private key with no end, in its first line, a full line or the last: the whole key goes", (_, c) => {
  const key = KEY_LINES.join("\n");
  const starts = KEY_LINES.map((_, n) => KEY_LINES.slice(0, n).join("\n").length + (n === 0 ? 0 : 1));
  const places = starts.flatMap((at, n) => [1, 12, KEY_LINES[n]!.length - 1].map((d) => at + d));
  for (const at of places) {
    expect(scrubText(`key:\n${key.slice(0, at)}${c}${key.slice(at)}`), `at ${at}`).toBe("key:\n[redacted]");
  }
});

test("a private key whose lines end in a carriage return alone goes, with 1, 2 or 3 full lines and a last line of 1 to 64", () => {
  for (const full of [1, 2, 3]) for (let last = 1; last <= 64; last++) {
    expect(scrubText(`key:\r${madeUp(full, last).join("\r")}\r`), `${full} full, last ${last}`).toBe("key:\r[redacted]\r");
  }
});

test("several in one text, disguised or not, each go, and every other character stays", () => {
  const text = [
    `\x1b[32mBearer\u{200B} ${BEARER_VALUE}\x1b[0m\tfrom ${ADDRESS.slice(0, 5)}\u{AD}${ADDRESS.slice(5)},`,
    `${TOKEN.slice(0, 10)}\u{200D}${TOKEN.slice(10)} and Basic\x85${BASIC_VALUE}\r\n\u{1F469}\u{200D}\u{1F4BB}\u{200F} ${TOKEN}`,
  ].join(" ");
  expect(scrubText(text)).toBe(
    "\x1b[32mBearer\u{200B} [redacted]\x1b[0m\tfrom [redacted], [redacted] and Basic\x85[redacted]\r\n\u{1F469}\u{200D}\u{1F4BB}\u{200F} [redacted]",
  );
});

test.each([
  ["tabs, CR LF and colours", "a\tb\r\n\x1b[1;31mred\x1b[0m done\r\n"],
  ["a joined emoji and right-to-left marks", "\u{1F469}\u{200D}\u{1F4BB} \u{200F}\u{5E9}\u{5DC}\u{5D5}\u{5DD}\u{200F} ok"],
  ["each unseen character", UNSEEN.map(([, c]) => `w${c}w`).join(" ")],
  ["what only looks like the start of one", "Bearer\u{200B}short, basic\u{200B}validation\rand -----BEGIN\u{200B}PRIVATE"],
  ["half an emoji at the end", "half \u{D83D}"],
])("a text with no credential, with %s, comes back the same", (_, text) => {
  expect(scrubText(text)).toBe(text);
});

// A token known by how it begins goes to where a token ends, whatever its rest is made of (PREFIXED_TOKEN).
const BEGINNINGS = ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "sk-ant-", "cog_"];
const HELD = [".", "_", "~", "+", "=", "-"];
const PARTS = ["Ab3", "dE4f", "G5hIj", "k6LmN", "o7Pq"]; // 21 characters, 25 with what joins them
const ENDS: readonly (readonly [name: string, after: string])[] = [
  ["the text's end", ""], ["a space", " then"], ["a newline", "\nthen"], ["a tab", "\tthen"], ["a slash", "/path"],
  ["a full stop at the very end", "."], ["a full stop and a space", ". Then"], ["a comma", ", then"], ["a colon", ":1"],
  ["a quote", '" then'], ["a single quote", "' then"], ["a bracket", ") then"], ["a question mark", "?q=1"], ["an ampersand", "&x"],
];
test.each(BEGINNINGS)("a token beginning %s, its rest in parts joined by each character a token holds, goes to its end", (begin) => {
  for (const join of HELD) for (const [name, after] of ENDS) {
    expect(scrubText(`token ${begin}${PARTS.join(join)}${after}`), `joined by ${join}, before ${name}`).toBe(`token [redacted]${after}`);
  }
});

test.each(BEGINNINGS)("a token beginning %s goes with 20 characters after it, and stays with 19", (begin) => {
  expect(scrubText(`token ${begin}${"a1".repeat(10)} ok`)).toBe("token [redacted] ok");
  expect(scrubText(`token ${begin}${"a1".repeat(9)}a ok`)).toBe(`token ${begin}${"a1".repeat(9)}a ok`);
});

test.each(BEGINNINGS)("a token beginning %s goes after a terminal sequence, which stays", (begin) => {
  for (const sequence of ["\x1b[1;31m", "\x1b[1", "\x1b(B"]) {
    expect(scrubText(`token${sequence}${begin}${PARTS.join("")} ok`), JSON.stringify(sequence)).toBe(`token${sequence}[redacted] ok`);
  }
});

test("a token at the start goes, and after a word character, which stays", () => {
  const token = `ghp_${PARTS.join("")}`;
  expect(scrubText(token)).toBe("[redacted]");
  for (const before of ["x", "1"]) {
    expect(scrubText(before + token)).toBe(`${before}[redacted]`);
  }
  expect(scrubText(`recog_${PARTS.join("")}`)).toBe("re[redacted]");
});

test.each(BEGINNINGS)("a token beginning %s goes after a written escape or underscore, which stays", (begin) => {
  const token = begin + PARTS.join("");
  for (const before of ["_", ...[..."bfnrt"].map((letter) => `\\${letter}`), "%20", "%aF"]) {
    expect(scrubText(`token${before}${token} ok`), JSON.stringify(before)).toBe(`token${before}[redacted] ok`);
  }
  for (const escape of ["\\u001b", "\\u001B", "\\x1b", "\\x1B", "\\033", "\\e"]) {
    for (const end of ["m", ""]) {
      const before = `${escape}[1;32${end}`;
      expect(scrubText(`token${before}${token} ok`), JSON.stringify(before)).toBe(`token${before}[redacted] ok`);
    }
  }
});

test("a token goes after an incomplete percent escape or an unrelated written escape, which stays", () => {
  const token = `ghp_${PARTS.join("")}`;
  for (const before of ["%2", "%2G", "\\v"]) {
    expect(scrubText(`token${before}${token} ok`)).toBe(`token${before}[redacted] ok`);
  }
  expect(scrubText(`task-ant-${PARTS.join("")}`)).toBe("ta[redacted]");
});

test("written newlines, colours and encoded spaces stay when their tokens go", () => {
  const token = `ghp_${PARTS.join("")}`;
  expect(scrubText(JSON.stringify({ text: `line\n${token} \x1b[32m${token}` })))
    .toBe(JSON.stringify({ text: "line\n[redacted] \x1b[32m[redacted]" }));
  expect(scrubText(encodeURIComponent(`space ${token}`))).toBe(`${encodeURIComponent("space ")}[redacted]`);
});

// A rest made at random has a digit or a capital among its first 41 characters: the token goes whatever stands before it.
const LONG = `${"1;".repeat(20)}32m`; // a colour longer than a window
const BEFORE_ANY: readonly string[] = [
  "x", "Z", "7",
  "\x1bc", "\x1b7", "\x1bM", "\x1b*B", "\x1b(0", "\x9b31m", "\x9b1;32m", "\x9b1",
  "\x1b]0;t", "\x1b]0;a title", "\x1b]8;;https://h.example/a", "\x9d0;t", "\x1bPq", "\x90q", "\x1bXa", "\x98a", "\x1b^a",
  "\x9ea", "\x1b_a", "\x9fa",
  "\\u000a", "\\u0020", "\\u000A", "\\x0a", "\\x2F", "\\u00a", "\\u00g0", "\\x0", "\\xg0", "\\N", "%2g",
  "[32m", "[m", "[1;32m", "^[[32m", "%1b[32m", "\\E[32m", "[32", "[3m2", "2m", "32m", "1;32m", "0;t",
  `\x1b[${LONG}`, `\\u001b[${LONG}`, `\x9b${LONG}`, `[${LONG}`, LONG.slice(7), `\x1b[${"1;".repeat(2500)}32m`,
];
test.each(BEGINNINGS)("a token beginning %s with a rest made at random goes after anything, which stays", (begin) => {
  const token = begin + PARTS.join("");
  for (const before of BEFORE_ANY) for (const after of ["", "\x07", "\x1b\\", "\x9c"]) {
    const name = `${JSON.stringify(before.slice(0, 40))} ${JSON.stringify(after)}`;
    expect(scrubText(`token${before}${token}${after} ok`), name).toBe(`token${before}[redacted]${after} ok`);
  }
});

test.each(BEGINNINGS)("after a word character, a written newline or a colour, %s goes with a digit or a capital at place 1 or 41, and stays with it at 42", (begin) => {
  for (const before of ["x", "7", "\\n", "[32m"]) for (const mark of ["1", "A"]) {
    const token = (place: number) => `${begin}${"a".repeat(place - 1)}${mark}${"a".repeat(20)}`;
    for (const place of [1, 41]) {
      expect(scrubText(`key ${before}${token(place)} ok`), `${before} ${mark} at ${place}`).toBe(`key ${before}[redacted] ok`);
    }
    expect(scrubText(`key ${before}${token(42)} ok`), `${before} ${mark} at 42`).toBe(`key ${before}${token(42)} ok`);
  }
});

test.each([
  "highs_and_lows_per_day_count", "weighs_more_than_the_expected_value", "desk-ant-farm-observation-notes", "incog_mode_is_off_by_default_here",
  ...BEGINNINGS.flatMap((begin) => ["\\n", "%20", "[32m"].map((before) => `token${before}${begin}${"a".repeat(30)}`)),
])("%s, with no digit and no capital after its beginning, comes back the same", (text) => {
  expect(scrubText(text)).toBe(text);
});

test.each(["cog_teeth_per_revolution_max", "is_cog_wheel_diameter_in_millimetres"])("the name %s, in small letters, stays", (name) => {
  expect(scrubText(`set ${name} to 4`)).toBe(`set ${name} to 4`);
});

test("a cog_ token goes with a digit or a capital among its first 41 characters, and stays with the first at place 42", () => {
  for (const mark of ["1", "A"]) {
    const token = (place: number) => `cog_${"a".repeat(place - 1)}${mark}${"a".repeat(20)}`;
    for (const place of [1, 41]) expect(scrubText(`key ${token(place)} ok`), `${mark} at ${place}`).toBe("key [redacted] ok");
    expect(scrubText(`key ${token(42)} ok`), `${mark} at 42`).toBe(`key ${token(42)} ok`);
  }
  expect(scrubText(`key cog_${"0123456789abcdef".repeat(4)} ok`)).toBe("key [redacted] ok");
});

test("an installation token of today's form goes whole, its last full stop the sentence's", () => {
  expect(scrubText(`token ${INSTALLATION}`)).toBe("token [redacted]");
  expect(scrubText(`push with ${INSTALLATION}. Then`)).toBe("push with [redacted]. Then");
  expect(scrubText(`https://x.example/${INSTALLATION}/git`)).toBe("https://x.example/[redacted]/git");
});

test.each(UNSEEN)("%s at every place inside an installation token: all of it goes, the character too", (_, c) => {
  for (let i = 1; i < INSTALLATION.length; i++) {
    expect(scrubText(`token ${INSTALLATION.slice(0, i)}${c}${INSTALLATION.slice(i)} ok`), `at ${i}`).toBe("token [redacted] ok");
  }
});

test.each([
  ["a dotted name", "document.documentElement.scrollWidth"],
  ["a short name with a beginning", "ghs_token"],
  ["a beginning inside a word", "recog_model_weights_version_two and task-ant-colony-simulation-results"],
  ["a beginning after a letter", "xghp_aaaaaaaaaaaaaaaaaaaaaaaa"],
  ["emoji", "\u{2764}\u{FE0F} \u{1F44D}\u{1F3FD} \u{1F469}\u{200D}\u{1F4BB} \u{1F3F3}\u{FE0F}\u{200D}\u{1F308}"],
  ["colours", "\x1b[1;31mred\x1b[0m \x1b[38;5;208morange\x1b[0m \x1b[48;2;10;20;30mbg\x1b[0m"],
  ["right-to-left marks", "\u{200F}\u{5E9}\u{5DC}\u{5D5}\u{5DD}\u{200F}"],
])("%s stays", (_, text) => {
  expect(scrubText(text)).toBe(text);
});

// A terminal's sequences other than `ESC [` (TERMINAL_SEQUENCE), each with a character no token has.
const SEQUENCES: readonly string[] = [
  "\x9b1;31m", "\x1b(B", "\x1b>", "\x1b]0;window title\x07", "\x1b]8;;https://h.example/a\x1b\\", "\x9d0;t\x9c", "\x1bPq#0;2;0\x1b\\",
  "\x90q#0\x9c", "\x1bXa b\x1b\\", "\x1b^a b\x07", "\x1b_Ga=q;\x1b\\", "\x9fa;\x9c",
];
const GH = `ghp_${"Ab9".repeat(12)}`;

test.each(SEQUENCES)("after the terminal sequence %j: a bearer value, a basic value and a token go, and the sequence stays; with an address, all go", (c) => {
  expect(scrubText(`auth Bearer${c}${BEARER_VALUE} ok`)).toBe(`auth Bearer${c}[redacted] ok`);
  expect(scrubText(`auth${c}Bearer ${BEARER_VALUE} ok`)).toBe(`auth${c}Bearer [redacted] ok`);
  expect(scrubText(`auth Basic${c}${BASIC_VALUE} ok`)).toBe(`auth Basic${c}[redacted] ok`);
  expect(scrubText(`token${c}${TOKEN} ok`)).toBe(`token${c}[redacted] ok`);
  expect(scrubText(`from${c}${ADDRESS} ok`)).toBe("[redacted] ok");
});

test.each(SEQUENCES)("the terminal sequence %j at every place inside a token or a bearer value: all of it goes, the sequence too", (c) => {
  for (let i = 1; i < TOKEN.length; i++) {
    expect(scrubText(`token ${TOKEN.slice(0, i)}${c}${TOKEN.slice(i)} ok`), `at ${i}`).toBe("token [redacted] ok");
  }
  for (let i = 1; i < BEARER_VALUE.length; i++) {
    expect(scrubText(`auth Bearer ${BEARER_VALUE.slice(0, i)}${c}${BEARER_VALUE.slice(i)} ok`), `at ${i}`).toBe("auth Bearer [redacted] ok");
  }
});

test("a terminal string with no end ends at its line's end or at the next escape", () => {
  expect(scrubText(`\x1b]0;t\nsee ${GH.slice(0, 10)}\x1b(B${GH.slice(10)} ok`)).toBe("\x1b]0;t\nsee [redacted] ok");
  for (let i = 1; i < GH.length; i++) {
    expect(scrubText(`see ${GH.slice(0, i)}\x1b]0;t\x1b[0m${GH.slice(i)} ok`), `at ${i}`).toBe("see [redacted] ok");
  }
  expect(scrubText(`\x9d0;title ${GH} ok`)).toBe("\x9d0;title [redacted] ok");
  expect(scrubText(`\x9d0;title ${GH}\n${GH} ok`)).toBe("\x9d0;title [redacted]\n[redacted] ok");
  const parted = `${GH.slice(0, 12)}\x1b]0;t\n${GH.slice(12)} ok`;
  expect(scrubText(parted)).toBe(parted);
});

test("a credential in a terminal string's text is found as before", () => {
  expect(scrubText(`\x1b]0;mail ${ADDRESS}\x07 ok`)).toBe("\x1b]0;mail [redacted]\x07 ok");
  expect(scrubText(`\x1b]8;;https://x-access-token:${GH}@github.com/o/r\x1b\\link\x1b]8;;\x1b\\`))
    .toBe("\x1b]8;;https://x-access-token:[redacted]@github.com/o/r\x1b\\link\x1b]8;;\x1b\\");
  expect(scrubText(`\x1b]0;see ${GH.slice(0, 10)}\u{200B}${GH.slice(10)}\x07 ok`)).toBe("\x1b]0;see [redacted]\x07 ok");
  expect(scrubText(`\x1b]0;auth Bearer\u{200B}${BEARER_VALUE}\x07 ok`)).toBe("\x1b]0;auth Bearer\u{200B}[redacted]\x07 ok");
});

test("a text with no credential, with each terminal sequence, a title after Bearer and a title with no end, comes back the same", () => {
  const text = `${SEQUENCES.map((c) => `w${c}w`).join(" ")} Bearer\x1b]0;t\x07short \x1b]0;no end`;
  expect(scrubText(text)).toBe(text);
});
