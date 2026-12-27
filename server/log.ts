// What the Workers print, on the error channel, for an exception nothing else records: where it
// happened, the error's name, its message's first line, and its stack's frames. The platform keeps
// it (wrangler.toml's [observability.logs]), so nothing printed may hold a header, a body or a
// credential: every line loses an address's query and any token, and is cut short. Nothing here throws.

// A private key (PEM, OpenSSH, PGP): its block to its end; with no end, its lines, each a run of base64 or
// one of an encrypted key's two headers, also when they are quoted (`>`, `"`, `'`, `+`, `,`) or joined by a
// written `\n`. A run shorter than a key's line, or a header, counts only when a line break, a closing quote
// (one no letter or digit follows, so not `don't`) or the text's end follows it: a text that only names the
// first line keeps the words after it. After a full line (64 or more), the next line's first run goes whatever
// follows it, so a key cut off there and words on the very next line lose the first word; a shorter last line
// or an empty line ends the key. No group captures, so nothing of it is kept as a prefix.
const KEY_BEGIN = String.raw`-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----`;
const KEY_END = String.raw`-----END (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----`;
const BREAK = String.raw`(?:\\r)?\\n|\r?\n`;
const GAP = String.raw`(?:[ \t"'+,>]*(?:${BREAK}))+[ \t"'>]*`;
// To the next line with no empty one between: a written `\n`, a real one, or the first and then the second.
// No two starred sets side by side, which would be slow on a long run of spaces.
const NEXT = String.raw`[ \t"'+,>]*(?:(?:\\r)?\\n(?:[ \t"'+,]*\r?\n)?|\r?\n)[ \t"'>]*`;
const FULL_LINE = String.raw`[A-Za-z0-9+/=]{64,}(?:${NEXT}[A-Za-z0-9+/=]{1,15}(?![A-Za-z0-9+/=]))?`;
const LINE_END = String.raw`(?=[ \t]*(?:["'][ \t]*[+,]?[ \t]*)?(?:${BREAK}|$)|["'](?![A-Za-z0-9]))`;
const KEY_LINE = String.raw`(?:[A-Za-z0-9+/=]{16,}|(?:(?:Proc-Type|DEK-Info):[ \t]*[A-Za-z0-9,-]+|[A-Za-z0-9+/=]+)${LINE_END})`;
const PRIVATE_KEY = new RegExp(
  String.raw`${KEY_BEGIN}(?:(?:(?!-----(?:BEGIN|END) )[\s\S])*?${KEY_END}|(?:${GAP}(?:${FULL_LINE}|${KEY_LINE}))*(?:${GAP}${KEY_END})?)`,
  "g",
);

// A token that begins with a fixed prefix: GitHub's (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), the model
// account's (`sk-ant-`) and the Devin service's key (`cog_`), at least 20 characters after it. What follows the prefix is
// not described, for its form changes (an installation token is now `ghs_<app id>_` and a JWT, its parts joined by
// dots): the token goes to its end, the first character that is not a letter, a digit or one of `. _ ~ + = -`. A full
// stop at the very end stays, for it is the sentence's; a slash ends a token.
export const PREFIXED_TOKEN = /\b(?:gh[pousr]_|github_pat_|sk-ant-|cog_)[A-Za-z0-9._~+=-]{19,}[A-Za-z0-9_~+=-]/g;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi;
// A value all in small letters after "Basic" is a word ("basic validation"); an encoded credential almost never is.
const BASIC = /\b([Bb][Aa][Ss][Ii][Cc]\s+)(?=[a-z]*[A-Z0-9+=])[A-Za-z0-9+/=]{8,}/g;
const ACCESS_TOKEN = /(x-access-token:)[^\s@]+/gi;

const SECRET_PATTERNS: readonly RegExp[] = [
  PRIVATE_KEY,
  PREFIXED_TOKEN,
  BEARER,
  BASIC,
  // A JWT standing alone or after a hyphen or underscore: tried once per run of characters, so linear.
  /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*eyJ)[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  ACCESS_TOKEN,
  // An email address (the lookbehind keeps it linear), not `git@host` nor an image's `@2x.png`.
  /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]+@(?!\d+x\.(?:png|jpe?g|gif|webp|svg)\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
];

// For the reading of a terminal's sequences as `]` (scrubText): only what has a fixed beginning, which the letter of a
// whole sequence cannot be taken into. An address has none; a JWT here begins with `eyJ`; a value after
// `x-access-token:` does not begin with a `]`.
const FIXED_PATTERNS: readonly RegExp[] = [
  PRIVATE_KEY,
  PREFIXED_TOKEN,
  BEARER,
  BASIC,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /(x-access-token:)(?!\])[^\s@]+/gi,
];

// What is not seen: a terminal's colour or cursor sequence, whole; a carriage return not before a newline; every other
// control, format (zero-width, bidirectional), default-ignorable (a variation selector, a Hangul filler) and lone
// surrogate character; a line or paragraph separator. A tab, a newline and CR LF are seen. A run of them is one match.
const UNSEEN = /(?:\x1b\[[0-?]*[ -\/]*[@-~]|\r(?!\n)|[^\P{Cc}\t\n\r]|[\p{Cf}\p{Cs}\p{DI}\u{2028}\u{2029}])+/gu;
// A terminal's sequence up to its parameters: what is left of one cut short before its letter.
const SEQUENCE_START = /\x1b\[[0-?]*/g;
// The same, with what is unseen among the parameters too; but a whole sequence right after a character a credential
// holds, which is inside one, in the group.
const IN_WORD = /(?<=[A-Za-z0-9._~+=\/-])(\x1b\[[0-?]*[ -\/]*[@-~])|\x1b\[(?:[0-?\p{Cf}\p{Cs}\p{DI}\u{2028}\u{2029}]|[^\P{Cc}\t\n\r\x1b]|\r(?!\n))*/gu;
const LINE_BREAK = /[\r\v\f\x85\u{2028}\u{2029}]/u;

type Place = [start: number, end: number];

// The places of what looks like a credential, a pattern's prefix group no part of one: SECRET_PATTERNS in turn, the
// places of each rising (or `patterns` in their place). Each match is masked by as many `]`, so that the next pattern
// sees places of the same text.
function credentials(s: string, patterns: readonly RegExp[] = SECRET_PATTERNS): Place[] {
  const found: Place[] = [];
  let text = s;
  for (const pat of patterns) {
    let masked = "";
    let done = 0;
    for (const m of text.matchAll(pat)) {
      const start = m.index + (m[1]?.length ?? 0);
      const end = m.index + m[0].length;
      found.push([start, end]);
      masked += `${text.slice(done, start)}${"]".repeat(end - start)}`;
      done = end;
    }
    text = masked + text.slice(done);
  }
  return found;
}

// The text with each place replaced by `[redacted]`; places that overlap are one.
function cut(s: string, places: Place[]): string {
  places.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  let out = "";
  let done = 0;
  for (let i = 0; i < places.length; ) {
    const start = places[i]![0];
    let end = places[i]![1];
    for (i++; i < places.length && places[i]![0] < end; i++) end = Math.max(end, places[i]![1]);
    out += `${s.slice(done, start)}[redacted]`;
    done = end;
  }
  return out + s.slice(done);
}

// The places in `s` of what `patterns` find in it read with each run of unseen characters gone, which finds a
// credential they split. A pattern's places rise, so the map back walks along with them, and goes back to the start
// only for the next pattern's.
function joined(s: string, patterns: readonly RegExp[]): Place[] {
  const at: number[] = []; // where in the text with no run each run was
  const shift: number[] = []; // the length of the runs up to it, that one too
  let removed = 0;
  const gone = s.replace(UNSEEN, (run: string, index: number) => {
    at.push(index - removed);
    removed += run.length;
    shift.push(removed);
    return "";
  });
  let k = 0;
  const back = (p: number): number => {
    if (k > 0 && at[k - 1]! > p) k = 0;
    while (k < at.length && at[k]! <= p) k++;
    return p + (k === 0 ? 0 : shift[k - 1]!);
  };
  return credentials(gone, patterns).map(([start, end]): Place => [back(start), back(end - 1) + 1]);
}

const asSpaces = (run: string): string => (LINE_BREAK.test(run) ? `\n${" ".repeat(run.length - 1)}` : " ".repeat(run.length));

// The text less what looks like a credential, also when unseen characters stand in it or before it: it is read with
// each run of them as spaces of the same length (a newline first, if a line break is in it), which finds one after
// `Bearer` or a word joined by them, and with each run gone (joined). Only the credential is cut, with what is unseen
// inside it; every other character stays. A text with nothing unseen is read once.
// A text with a terminal's sequence is read again, for a credential right after one cut short, whose letter would else
// be the credential's first: each sequence's `ESC [` and parameters as as many `]`, its letter kept, and that text read
// both ways, every other run as spaces and gone, so that a credential an unseen character also splits is found; and
// once more with every run gone, but a whole sequence inside a word kept whole, so that it goes too, and the unseen
// characters among a cut-short sequence's parameters masked with them (IN_WORD). A `]`, not a space, so that after
// `Bearer` a whole sequence's letter begins no value. That reading looks only for what has a fixed beginning
// (FIXED_PATTERNS).
export function scrubText(s: string): string {
  const spaced = s.replace(UNSEEN, asSpaces);
  if (spaced === s) return cut(s, credentials(s));
  const places = [...credentials(spaced), ...joined(s, SECRET_PATTERNS)];
  if (s.includes("\x1b[")) {
    const mask = (start: string): string => "]".repeat(start.length);
    const opened = s.replace(SEQUENCE_START, mask);
    const inWord = s.replace(IN_WORD, (m: string, whole: string | undefined) => (whole === undefined ? mask(m) : m));
    const more = [credentials(opened.replace(UNSEEN, asSpaces), FIXED_PATTERNS), joined(opened, FIXED_PATTERNS), joined(inWord, FIXED_PATTERNS)];
    return cut(s, places.concat(...more));
  }
  return cut(s, places);
}

// The same JSON value with each string in it, a key or a value at any depth, scrubbed.
export function scrubJson(v: unknown): unknown {
  if (typeof v === "string") return scrubText(v);
  if (typeof v !== "object" || v === null) return v;
  const json = (v as { toJSON?: unknown }).toJSON;
  if (typeof json === "function") return scrubJson((json as () => unknown).call(v));
  if (Array.isArray(v)) return v.map(scrubJson);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrubText(k), scrubJson(x)]));
}

// A line break of any kind (CR LF one), a tab, and what is not seen, each one match: a terminal's colour or cursor
// sequence, whole; every other control, format, default-ignorable and lone surrogate character.
const SHOWN_CHARS = /(\r\n|[\n\r\v\f\x85\u{2028}\u{2029}])|(\t)|\x1b\[[0-?]*[ -\/]*[@-~]|[\p{Cc}\p{Cf}\p{Cs}\p{DI}]/gu;

// What an agent wrote, wherever it is shown, in this order: scrubbed (scrubText); with `lineBreak`, each line break
// becomes it, a tab a space, and what is not seen goes; then cut to `max` characters, never between an emoji's halves.
// `cut` characters were left out. Scrubbed first, so a credential that unseen characters disguise, or that the cut
// would cut short, is still found. With no `lineBreak` the text keeps its shape.
export function shown(s: string, max: number, lineBreak?: string): { readonly text: string; readonly cut: number } {
  let text = scrubText(s);
  if (lineBreak !== undefined) {
    text = text.replace(SHOWN_CHARS, (_: string, br: string | undefined, tab: string | undefined) => (br !== undefined ? lineBreak : tab !== undefined ? " " : ""));
  }
  if (text.length <= max) return { text, cut: 0 };
  const high = text.charCodeAt(max - 1);
  const end = high >= 0xd800 && high <= 0xdbff ? max - 1 : max;
  return { text: text.slice(0, end), cut: text.length - end };
}

const LINE_MAX = 300;
const FRAMES_MAX = 20;

// A line as it may be printed: no address's query, no token, one line (`shown`, each line break a space),
// at most LINE_MAX characters. A `#` stays: a frame can name a private method (`Foo.#bar`).
const clean = (line: string): string => shown(line.replace(/\?\S*/g, ""), LINE_MAX, " ").text;

// A property that is a string, else empty: one that is not, or whose getter throws, counts as empty.
function text(err: Error, key: "name" | "message" | "stack"): string {
  try {
    const v: unknown = err[key];
    return typeof v === "string" ? v : "";
  } catch {
    return "";
  }
}

// The frames come only from the stack after the message, which V8's `stack` begins with: a later
// line of the message that looks like a frame is not one. A SyntaxError's message is left out: the
// JSON parser quotes the text it could not read.
function entry(where: string, err: unknown): string {
  if (!(err instanceof Error)) return `${where}: ${typeof err}`;
  const name = text(err, "name") || "Error";
  const message = text(err, "message").split("\n");
  const head = err instanceof SyntaxError || message[0] === "" ? `${where}: ${clean(name)}` : `${where}: ${clean(`${name}: ${message[0]}`)}`;
  let stack = text(err, "stack").split("\n");
  if (stack[0]!.endsWith(message[0]!) && message.slice(1).every((l, i) => stack[i + 1] === l)) stack = stack.slice(message.length);
  const frames = stack.filter((l) => /^\s+at /.test(l)).slice(0, FRAMES_MAX).map(clean);
  return [head, ...frames].join("\n");
}

// `where` holds the request's path, which the caller chose: it loses a fragment and is cleaned too.
function print(where: string, err: unknown): void {
  const at = clean(where.replace(/#\S*/g, ""));
  try {
    console.error(entry(at, err));
  } catch {
    try {
      console.error(`${at}: an error that could not be printed`);
    } catch {
      // the error channel itself failed: nothing more can be done here
    }
  }
}

// One entry per error: an AggregateError's members, else the error itself.
export function logError(where: string, err: unknown): void {
  let each: readonly unknown[] = [err];
  try {
    if (err instanceof AggregateError && Array.isArray(err.errors) && err.errors.length > 0) each = [...(err.errors as unknown[])];
  } catch {
    // an AggregateError whose members cannot be read is printed as itself
  }
  for (const e of each) print(where, e);
}

// The work's own result or rejection, the rejection printed first.
export async function logged<T>(where: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    logError(where, err);
    throw err;
  }
}
