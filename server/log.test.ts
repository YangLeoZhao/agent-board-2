// What server/log.ts prints for an exception: one entry per error, its first line and its frames,
// never a query, a credential or the text a parser quoted.
import { afterEach, beforeEach, expect, test, vi, type MockInstance } from "vitest";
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
    "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,\n", "-----END PRIVATE KEY-----",
    `-----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}\nA'`, `-----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}${" ".repeat(1000)}`,
    `-----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}\\n${" ".repeat(1000)}`, `-----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}\n${" ".repeat(1000)}`,
    "\u{200B}", "a\u{200B}", "\x1b[31m", "\x1b[0", "Bearer\u{200B}", "ghp_a\u{200B}", "x@a.co\u{AD}", "-----BEGIN PRIVATE KEY-----\rA\r",
    "cog_", "ghp_.", "ghs_1_eyJ.", "\u{FE0F}", "\x1b[ghp_"];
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

// A token known by how it begins (PREFIXED_TOKEN): to its end, whatever its form.
const PREFIXES = ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "sk-ant-", "cog_"];
const HELD = [".", "_", "~", "+", "=", "-"];
const PARTS = ["MadeUp0", "Rest1", "In2", "Parts3"];
const ENDS = ["", " then", ".", ". Then", "/path", ",", ":", ";", ")", "]", '"', "'", "`", "\n", "\t", "!", "?", "@", "#", "*", "\u{A0}"];

test.each(PREFIXES)("a token beginning %s, its parts joined by each character it may hold, goes to its end; a last full stop stays", (prefix) => {
  for (const held of HELD) for (const end of ENDS) {
    expect(scrubText(`key ${prefix}${PARTS.join(held)}${end}`), `${JSON.stringify(held)}, ${JSON.stringify(end)}`).toBe(`key [redacted]${end}`);
  }
});

test.each(PREFIXES)("a token beginning %s goes with 20 characters after it, and stays with 19", (prefix) => {
  expect(scrubText(`key ${prefix}${"a".repeat(20)} ok`)).toBe("key [redacted] ok");
  expect(scrubText(`key ${prefix}${"a".repeat(19)} ok`)).toBe(`key ${prefix}${"a".repeat(19)} ok`);
});

test("an installation token of the new form goes whole, after its words and before a sentence's full stop", () => {
  expect(scrubText(`token ${INSTALLATION}. Then`)).toBe("token [redacted]. Then");
  expect(scrubText(`https://x-access-token:${INSTALLATION}@github.com/o/r`)).toBe("https://x-access-token:[redacted]@github.com/o/r");
});

test.each(UNSEEN)("%s at every place inside an installation token of the new form: all of it goes, the character too", (_, c) => {
  for (let i = 1; i < INSTALLATION.length; i++) {
    expect(scrubText(`token ${INSTALLATION.slice(0, i)}${c}${INSTALLATION.slice(i)} ok`), `at ${i}`).toBe("token [redacted] ok");
  }
});

test.each([
  ["a name with dots", "document.documentElement.scrollWidth"],
  ["a prefix with too little after it", "ghs_token, github_pat_ and sk-ant-api"],
  ["a prefix inside a word", "mask-ant-colony-simulation-parameters and precog_model_with_a_long_enough_suffix"],
  ["emoji", "\u{2764}\u{FE0F} \u{1F44D}\u{1F3FD} \u{1F469}\u{200D}\u{1F4BB} \u{1F3F3}\u{FE0F}\u{200D}\u{1F308} \u{3164}"],
  ["colours", "\x1b[1;31mred\x1b[0m \x1b[mplain\x1b[38;5;196m done\x1b[0m"],
  ["a colour after x-access-token:", "x-access-token:\x1b[0m done"],
])("a text with %s comes back the same", (_, text) => {
  expect(scrubText(text)).toBe(text);
});

// A terminal's sequence cut short before its letter: the credential's first character would else end it.
const CUT_SHORT = ["\x1b[", "\x1b[1", "\x1b[1;31", "\x1b[38;5;196"];
const JWT_ALONE = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJvd25lciJ9.c2lnbmF0dXJlLXBhcnQ";
const AFTER_CUT: readonly (readonly [kind: string, text: string, cleaned: string])[] = [
  ["a private key", KEY_LINES.join("\n"), "[redacted]"],
  ...PREFIXES.map((p) => [`a token beginning ${p}`, `${p}${PARTS.join(".")}`, "[redacted]"] as const),
  ["an installation token", INSTALLATION, "[redacted]"],
  ["a bearer value", `Bearer ${BEARER_VALUE}`, "Bearer [redacted]"],
  ["a basic value", `Basic ${BASIC_VALUE}`, "Basic [redacted]"],
  ["an access token", "x-access-token:madeUpAccess0Value", "x-access-token:[redacted]"],
  ["a JWT", JWT_ALONE, "[redacted]"],
];

test.each(AFTER_CUT)("%s right after a colour cut short goes, and the colour stays", (_, text, cleaned) => {
  for (const colour of CUT_SHORT) {
    expect(scrubText(`log ${colour}${text}`), JSON.stringify(colour)).toBe(`log ${colour}${cleaned}`);
    expect(scrubText(`log ${colour}${text} ok`), JSON.stringify(colour)).toBe(`log ${colour}${cleaned} ok`);
  }
});

// After a colour cut short, a credential an unseen character also splits: in its rest, in its beginning, after Bearer.
const SPLIT_AFTER_CUT: readonly (readonly [kind: string, text: (u: string) => string, cleaned: string])[] = [
  ["a token split in its rest", (u) => `ghp_${"a".repeat(10)}${u}${"a".repeat(10)}`, "[redacted]"],
  ["a token split in its beginning", (u) => `gh${u}p_${"a".repeat(20)}`, "[redacted]"],
  ["an installation token split", (u) => `${INSTALLATION.slice(0, 20)}${u}${INSTALLATION.slice(20)}`, "[redacted]"],
  ["a bearer value split", (u) => `Bearer ${BEARER_VALUE.slice(0, 8)}${u}${BEARER_VALUE.slice(8)}`, "Bearer [redacted]"],
];

test.each(SPLIT_AFTER_CUT)("%s by an unseen character right after a colour cut short goes", (_, text, cleaned) => {
  for (const colour of [...CUT_SHORT, "\x1b[31 "]) {
    for (const [name, u] of UNSEEN) {
      if (u.startsWith("\x1b")) continue;
      expect(scrubText(`log ${colour}${text(u)} ok`), `${JSON.stringify(colour)} ${name}`).toBe(`log ${colour}${cleaned} ok`);
    }
  }
});

// After a colour cut short, a credential a whole sequence splits: the sequence goes with it, and the colour stays.
const WHOLE = ["\x1b[0m", "\x1b[1;31m", "\x1b[2K"];
const SPLIT_BY_WHOLE: readonly (readonly [kind: string, text: (w: string) => string, cleaned: string])[] = [
  ["a token split in its rest", (w) => `ghp_${"a".repeat(10)}${w}${"a".repeat(14)}`, "[redacted]"],
  ["a token split in its beginning", (w) => `gh${w}p_${"a".repeat(20)}`, "[redacted]"],
  ["an installation token split", (w) => `${INSTALLATION.slice(0, 20)}${w}${INSTALLATION.slice(20)}`, "[redacted]"],
  ["a bearer value split", (w) => `Bearer ${BEARER_VALUE.slice(0, 8)}${w}${BEARER_VALUE.slice(8)}`, "Bearer [redacted]"],
];

test.each(SPLIT_BY_WHOLE)("%s by a whole colour right after a colour cut short goes, and with none cut short too", (_, text, cleaned) => {
  for (const colour of ["", ...CUT_SHORT, "\x1b[31 "]) for (const whole of WHOLE) {
    expect(scrubText(`log ${colour}${text(whole)} ok`), `${JSON.stringify(colour)} ${JSON.stringify(whole)}`).toBe(`log ${colour}${cleaned} ok`);
  }
});

// With the unseen character gone (the second reading), a JWT's pattern takes the digits before it: for one, the
// parameters end in `;`.
test.each(AFTER_CUT)("%s right after a colour cut short with an unseen character among its parameters goes", (_, text, cleaned) => {
  for (const [name, u] of UNSEEN) {
    if (u.startsWith("\x1b")) continue;
    for (const colour of [`\x1b[${u}`, `\x1b[1;${u}31;`, ...(text.includes("eyJ") ? [] : [`\x1b[3${u}1`, `\x1b[1;${u}31`])]) {
      expect(scrubText(`log ${colour}${text} ok`), `${JSON.stringify(colour)} ${name}`).toBe(`log ${colour}${cleaned} ok`);
    }
  }
});

test.each([
  ["a whole colour inside a word", "made\x1b[1mUp\x1b[0mWords and ghs_\x1b[0mtoken"],
  ["a colour cut short and whole ones", "\x1b[31 green\x1b[0m and \x1b[3\u{200B}1plain\x1b[0mtext"],
])("a text with %s comes back the same", (_, text) => {
  expect(scrubText(text)).toBe(text);
});

test.each([
  ["before Bearer", `\x1b[31mBearer ${BEARER_VALUE}`, "\x1b[31mBearer [redacted]"],
  ["after Bearer", `Bearer \x1b[33m${BEARER_VALUE}\x1b[0m`, "Bearer \x1b[33m[redacted]\x1b[0m"],
  ["before Basic", `\x1b[32mBasic ${BASIC_VALUE}`, "\x1b[32mBasic [redacted]"],
  ["before a token", `\x1b[1m${TOKEN}\x1b[0m`, "\x1b[1m[redacted]\x1b[0m"],
  ["before a JWT", `\x1b[1m${JWT_ALONE}`, "\x1b[1m[redacted]"],
  ["before an address", `\x1b[1m${ADDRESS}`, "\x1b[1m[redacted]"],
  ["before a private key", `\x1b[1m${KEY_LINES.join("\n")}`, "\x1b[1m[redacted]"],
])("a whole colour %s keeps its letter", (_, text, cleaned) => {
  expect(scrubText(`log ${text}`)).toBe(`log ${cleaned}`);
});

// Both sizes run on the same machine at the same moment. In proportion the ratio is about 550, by the square 65,536.
test("the reading of a terminal's sequences takes time in proportion to the length", () => {
  const filled = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
  const best = (s: string) => {
    let min = Infinity;
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      scrubText(s);
      min = Math.min(min, performance.now() - start);
    }
    return min;
  };
  const units = ["\x1b[", "\x1b[1", "\x1b[1;31m", `\x1b[${TOKEN} `, `\x1b[1Bearer ${BEARER_VALUE} `, `\x1b[1Basic ${BASIC_VALUE} `,
    "\x1b[-----BEGIN PRIVATE KEY-----", "\x1b[eyJ.", "\x1b[eyJ-", "\x1b[1x-access-token:", "\x1b[1x-access-token:a ", "\x1b[ghp_", "\x1b[ghp_.",
    "\x1b[1Bearer ", "\x1b[1mBearer ", `\x1b[${JWT_ALONE} `, "a\x1b[0m", "ghp_a\x1b[0m", "\x1b[3\u{200B}", "\x1b[3\u{200B}1ghp_a"];
  for (const unit of units) {
    const small = best(filled(unit, 4_000));
    expect(best(filled(unit, 1_024_000)), JSON.stringify(unit)).toBeLessThanOrEqual(10_000 * small);
  }
}, 60_000);
