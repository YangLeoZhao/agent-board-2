// Made-up credentials, the same on every run, the characters nobody sees that may stand in one or before it, and
// credentials disguised by them, for what server/log.ts scrubText must still find. Nothing here is made at run time.

export const TOKEN = "ghs_MadeUp0Token1For2Tests3Only4Abcdef";
// An installation token of today's form: `ghs_`, the app's id, `_` and a JWT, three parts with dots.
export const INSTALLATION = "ghs_1234567_eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxMjM0NTY3In0.TWFkZVVwU2lnbmF0dXJl-Rm9yVGVzdHM_T25seQ";
export const BEARER_VALUE = "madeUpBearer0Value1234";
export const BASIC_VALUE = "dXNlcjpwYXNzd29yZA==";
export const ADDRESS = "owner.person@example.org";
// A private key with no end: its first line, three full lines and a last one of 24.
export const KEY_LINES: readonly string[] = [
  "-----BEGIN PRIVATE KEY-----",
  "DEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/ABC",
  "KLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/ABCDEFGHIJ",
  "RSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/ABCDEFGHIJKLMNOPQ",
  "YZabcdefghijklmnopqrstuv",
];

// One of each kind nobody sees: a terminal's sequences, controls, format characters, separators, half an emoji, and
// characters Unicode calls default-ignorable.
export const UNSEEN: readonly (readonly [name: string, char: string])[] = [
  ["a colour", "\x1b[1;31m"],
  ["a cursor sequence", "\x1b[2K"],
  ["NUL", "\x00"],
  ["a bell", "\x07"],
  ["a vertical tab", "\v"],
  ["a form feed", "\f"],
  ["a lone carriage return", "\r"],
  ["DEL", "\x7f"],
  ["U+0085", "\x85"],
  ["a soft hyphen", "\u{AD}"],
  ["a zero-width space", "\u{200B}"],
  ["a zero-width joiner", "\u{200D}"],
  ["a right-to-left mark", "\u{200F}"],
  ["a byte order mark", "\u{FEFF}"],
  ["a line separator", "\u{2028}"],
  ["a paragraph separator", "\u{2029}"],
  ["a lone surrogate", "\u{D83D}"],
  ["an emoji's variation selector", "\u{FE0F}"],
  ["a combining grapheme joiner", "\u{34F}"],
  ["a Hangul filler", "\u{3164}"],
];

export interface Disguised {
  readonly kind: string;
  readonly text: string; // what is planted
  readonly secrets: readonly string[]; // what must be in nothing shown or sent
  readonly cleaned: string; // what is shown or sent in its place
}

export const DISGUISED: readonly Disguised[] = [
  {
    kind: "token split by a zero-width space",
    text: "ghs_MadeUp0Token1\u{200B}For2Tests3Only4Abcdef",
    secrets: ["ghs_MadeUp0Token1", "For2Tests3Only4Abcdef"],
    cleaned: "[redacted]",
  },
  {
    kind: "Bearer in colours",
    text: "\x1b[1mBearer\x1b[0m\x1b[33mmadeUpBearer0Value1234\x1b[0m",
    secrets: ["madeUpBearer0Value1234"],
    cleaned: "\x1b[1mBearer\x1b[0m\x1b[33m[redacted]\x1b[0m",
  },
  {
    kind: "email with soft hyphens",
    text: "owner.per\u{AD}son@exam\u{AD}ple.org",
    secrets: ["owner.per", "son@exam", "ple.org"],
    cleaned: "[redacted]",
  },
  {
    kind: "installation token of today's form",
    text: INSTALLATION,
    secrets: ["ghs_1234567_eyJ", "eyJpc3MiOiIxMjM0NTY3In0", "TWFkZVVwU2lnbmF0dXJl-Rm9yVGVzdHM_T25seQ"],
    cleaned: "[redacted]",
  },
];
