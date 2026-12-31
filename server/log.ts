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

// A token known by how it begins: GitHub's (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), the model account's
// (`sk-ant-`) and the Devin service's (`cog_`). The rest is not described, because its form changes (an installation
// token is now `ghs_<app id>_` and a JWT, three parts with dots): it goes to where a token ends, the first character
// that is not a letter, a digit or one of `. _ ~ + = -`, so a slash ends it. A full stop at its very end is the
// sentence's and stays. At least 20 characters follow the beginning. After `cog_`, one of the first 41 is a digit or a
// capital, as in a key made at random, so a long name in small letters stays; the bound of 40 before it keeps this fast
// on a text that repeats the beginning.
// It may start after a non-letter/digit (including `_`), a terminal sequence (`ESC [`, with or without its final
// character), any other terminal escape (`ESC`, blanks to `/`, one character from `0` to `~`: `ESC c`, `ESC (B`), a
// written control escape (`\n`, etc.), a written `\u` with four hex digits or `\x` with two, a percent-encoded byte, a
// written terminal colour with or without its final letter, or a colour whose escape is gone or written in another
// way (`[`, digits and semicolons, `m`). A terminal sequence may also begin with its 8-bit introducer (`\x9b`).
export const PREFIXED_TOKEN = /(?=[gsc])(?<=^|[^A-Za-z0-9]|(?:\x1b\[|\x9b)[0-?]*[ -\/]*[@-~]?|\x1b[ -\/]*[0-~]|\\[bfnrt]|\\u[0-9A-Fa-f]{4}|\\x[0-9A-Fa-f]{2}|%[0-9A-Fa-f]{2}|\\(?:u001[bB]|x1[bB]|033|e)\[[0-9;]*[A-Za-z]?|\[[0-9;]*m)(?:gh[pousr]_|github_pat_|sk-ant-|cog_(?=[a-z._~+=-]{0,40}[0-9A-Z]))[A-Za-z0-9._~+=-]{19,}[A-Za-z0-9_~+=-]/g;

// A terminal's string (OSC, a window's title or a link; DCS, SOS, PM, APC), with its 7- or 8-bit introducer, to BEL, ST
// or the text's end. Its text runs straight into a token, so one may begin anywhere in it: STRING_TOKEN, which is
// PREFIXED_TOKEN with nothing asked of what stands before, is looked for in each string. A look-back alternative
// could not do this in time in proportion to the length.
// A string may also split a token whose beginning stands right before it: BEGINNING_AT, PREFIXED_TOKEN's look-back and
// beginning, is tried at each place of the run of a token's characters before the string, and the first that is one is
// read on with the string's first run of them, after its introducer and its numbers and semicolons (`0;` of a title).
const TERMINAL_STRING = /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*/g;
const STRING_TOKEN = new RegExp(PREFIXED_TOKEN.source.slice(PREFIXED_TOKEN.source.indexOf("(?:gh[")), "g");
const TOKEN_AT_START = new RegExp(`^${STRING_TOKEN.source}`);
const BEGINNING_AT = new RegExp(`${PREFIXED_TOKEN.source.slice(0, PREFIXED_TOKEN.source.indexOf("(?:gh["))}(?:gh[pousr]_|github_pat_|sk-ant-|cog_)`, "y");
const STRING_RUN = /^(?:\x1b.|[\x80-\x9f])(?:[0-9]*;)*([A-Za-z0-9._~+=-]*)/;
const TOKEN_CHAR = /[A-Za-z0-9._~+=-]/;

const SECRET_PATTERNS: readonly RegExp[] = [
  PRIVATE_KEY,
  PREFIXED_TOKEN,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  // A value all in small letters after "Basic" is a word ("basic validation"); an encoded credential almost never is.
  /\b([Bb][Aa][Ss][Ii][Cc]\s+)(?=[a-z]*[A-Z0-9+=])[A-Za-z0-9+/=]{8,}/g,
  // A JWT standing alone or after a hyphen or underscore: tried once per run of characters, so linear.
  /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*eyJ)[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /(x-access-token:)[^\s@]+/gi,
  // An email address (the lookbehind keeps it linear), not `git@host` nor an image's `@2x.png`.
  /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]+@(?!\d+x\.(?:png|jpe?g|gif|webp|svg)\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
];

// What is not seen: a terminal's colour or cursor sequence, whole; a carriage return not before a newline; every other
// control, format (zero-width, bidirectional) and lone surrogate character; one Unicode calls default-ignorable (an
// emoji's variation selector, a Hangul filler); a line or paragraph separator. A tab, a newline and CR LF are seen. A
// run of them is one match.
const UNSEEN = /(?:\x1b\[[0-?]*[ -\/]*[@-~]|\r(?!\n)|[^\P{Cc}\t\n\r]|[\p{Cf}\p{Cs}\p{DI}\u{2028}\u{2029}])+/gu;
const LINE_BREAK = /[\r\v\f\x85\u{2028}\u{2029}]/u;

type Place = [start: number, end: number];

// The places of the tokens in each terminal string of the text, and of a token one splits: its part before the string
// and its part in it, so the introducer stays. The runs before two strings do not overlap, so this is linear.
function stringTokens(s: string): Place[] {
  const found: Place[] = [];
  for (const str of s.matchAll(TERMINAL_STRING)) {
    for (const m of str[0].matchAll(STRING_TOKEN)) found.push([str.index + m.index, str.index + m.index + m[0].length]);
    let from = str.index;
    while (from > 0 && TOKEN_CHAR.test(s[from - 1]!)) from--;
    for (let p = from; p < str.index; p++) {
      BEGINNING_AT.lastIndex = p;
      if (!BEGINNING_AT.test(s)) continue;
      const [head, run] = STRING_RUN.exec(str[0])!;
      const before = s.slice(p, str.index);
      const token = TOKEN_AT_START.exec(before + run!)?.[0];
      if (token !== undefined && token.length > before.length) {
        const start = str.index + head.length - run!.length;
        found.push([p, str.index], [start, start + token.length - before.length]);
      }
      break;
    }
  }
  return found;
}

// The text with each token in or split by a terminal string replaced by `mark`; the runner's rule reads them so too.
export function cutStringTokens(s: string, mark: string): string {
  return cut(s, stringTokens(s), mark);
}

// The places of what looks like a credential, a pattern's prefix group no part of one: SECRET_PATTERNS in turn, the
// places of each rising. Each match is masked by as many `]`, so that the next pattern sees places of the same text.
function credentials(s: string): Place[] {
  const found: Place[] = [];
  let text = s;
  for (const pat of SECRET_PATTERNS) {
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
function cut(s: string, places: Place[], mark = "[redacted]"): string {
  places.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  let out = "";
  let done = 0;
  for (let i = 0; i < places.length; ) {
    const start = places[i]![0];
    let end = places[i]![1];
    for (i++; i < places.length && places[i]![0] < end; i++) end = Math.max(end, places[i]![1]);
    out += `${s.slice(done, start)}${mark}`;
    done = end;
  }
  return out + s.slice(done);
}

// The text less what looks like a credential, also when unseen characters stand in it or before it: it is read with
// each run of them as spaces of the same length (a newline first, if a line break is in it), which finds one after
// `Bearer` or a word joined by them, and with each run gone, which finds one they split. The original text is also read
// for tokens with a known beginning after a terminal sequence or in a terminal string. Only the credential is cut, with
// what is unseen inside it; every other character stays. A text with nothing unseen is read once.
export function scrubText(s: string): string {
  const at: number[] = []; // where in the text with no run each run was
  const shift: number[] = []; // the length of the runs up to it, that one too
  let removed = 0;
  const spaced = s.replace(UNSEEN, (run: string, index: number) => {
    at.push(index - removed);
    removed += run.length;
    shift.push(removed);
    return LINE_BREAK.test(run) ? `\n${" ".repeat(run.length - 1)}` : " ".repeat(run.length);
  });
  if (at.length === 0) return cut(s, credentials(s));
  const gone = s.replace(UNSEEN, "");
  // The place in `s` of the character at `p` in `gone`. A pattern's places rise, so the map walks along with them,
  // and goes back to the start only for the next pattern's.
  let k = 0;
  const back = (p: number): number => {
    if (k > 0 && at[k - 1]! > p) k = 0;
    while (k < at.length && at[k]! <= p) k++;
    return p + (k === 0 ? 0 : shift[k - 1]!);
  };
  const mapped = credentials(gone).map(([start, end]): Place => [back(start), back(end - 1) + 1]);
  const prefixed = Array.from(s.matchAll(PREFIXED_TOKEN), (m): Place => [m.index, m.index + m[0].length]);
  return cut(s, [...credentials(spaced), ...mapped, ...prefixed, ...stringTokens(s)]);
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
// sequence, whole; every other control, format, lone surrogate and default-ignorable character.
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
