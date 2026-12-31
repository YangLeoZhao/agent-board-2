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
// sentence's and stays. At least 20 characters follow the beginning. When one of the first 41 of them is a digit or a
// capital, as in a rest made at random, it goes wherever it stands: nothing before it, a letter, a digit, an escape or a
// colour of any kind or length, keeps it. With no digit and no capital there, it goes only where no letter or digit
// stands right before the beginning, and after `cog_` not at all, so the words `recog_`, `task-ant-` and `highs_`, and
// a long name in small letters, stay. The bound of 40 keeps this fast on a text that repeats a beginning.
const PREFIXED_TOKEN = /(?=[gsc])(?:(?<![A-Za-z0-9])(?:gh[pousr]_|github_pat_|sk-ant-)|(?:gh[pousr]_|github_pat_|sk-ant-|cog_)(?=[a-z._~+=-]{0,40}[0-9A-Z]))[A-Za-z0-9._~+=-]{19,}[A-Za-z0-9_~+=-]/g;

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

// A terminal's sequence, whole. A control sequence: `ESC [` or `\x9b`, its parameters, its final character. A string (a
// title, a link, a device's, an application's): `ESC ]`, `ESC P`, `ESC X`, `ESC ^`, `ESC _` or `\x9d`, `\x90`, `\x98`,
// `\x9e`, `\x9f`, to its end, which is BEL, `ESC \` or `\x9c`; with no end, to the end of its line or to the next escape
// character. Any other escape: `ESC`, any of blank to `/`, one character from `0` to `~`. The three stand in this order
// because the last would take the introducers of the first two. UNSEEN_WHOLE is UNSEEN with every such sequence whole.
export const TERMINAL_SEQUENCE = String.raw`(?:\x1b\[|\x9b)[0-?]*[ -\/]*[@-~]|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?|\x1b[ -\/]*[0-~]`;
const UNSEEN_WHOLE = new RegExp(String.raw`(?:${TERMINAL_SEQUENCE}|\r(?!\n)|[^\P{Cc}\t\n\r]|[\p{Cf}\p{Cs}\p{DI}\u{2028}\u{2029}])+`, "gu");

type Place = [start: number, end: number];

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

// The places, sorted, with places that overlap joined into one.
function merged(places: Place[]): Place[] {
  places.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  const out: Place[] = [];
  for (let i = 0; i < places.length; ) {
    const start = places[i]![0];
    let end = places[i]![1];
    for (i++; i < places.length && places[i]![0] < end; i++) end = Math.max(end, places[i]![1]);
    out.push([start, end]);
  }
  return out;
}

// The text with each place replaced by `mark`; places that overlap are one.
function cut(s: string, places: Place[], mark = "[redacted]"): string {
  let out = "";
  let done = 0;
  for (const [start, end] of merged(places)) {
    out += `${s.slice(done, start)}${mark}`;
    done = end;
  }
  return out + s.slice(done);
}

// The places of the tokens known by how they begin (PREFIXED_TOKEN), rising.
const tokens = (s: string): Place[] => Array.from(s.matchAll(PREFIXED_TOKEN), (m): Place => [m.index, m.index + m[0].length]);

// One reading of a text with the runs `unseen` takes: `spaced`, each run as spaces of the same length (a newline first,
// if a line break is in it); `gone`, each run gone; `back`, the places in the text of places found in `gone`. Null when
// `unseen` takes nothing.
type Reading = { readonly spaced: string; readonly gone: string; readonly back: (places: Place[]) => Place[] };
function reading(s: string, unseen: RegExp): Reading | null {
  const at: number[] = []; // where in the text with no run each run was
  const shift: number[] = []; // the length of the runs up to it, that one too
  let removed = 0;
  const spaced = s.replace(unseen, (run: string, index: number) => {
    at.push(index - removed);
    removed += run.length;
    shift.push(removed);
    return LINE_BREAK.test(run) ? `\n${" ".repeat(run.length - 1)}` : " ".repeat(run.length);
  });
  if (at.length === 0) return null;
  // The place in `s` of the character at `p` in `gone`. A pattern's places rise, so the map walks along with them,
  // and goes back to the start only for the next pattern's.
  let k = 0;
  const place = (p: number): number => {
    if (k > 0 && at[k - 1]! > p) k = 0;
    while (k < at.length && at[k]! <= p) k++;
    return p + (k === 0 ? 0 : shift[k - 1]!);
  };
  return { spaced, gone: s.replace(unseen, ""), back: (places) => places.map(([start, end]): Place => [place(start), place(end - 1) + 1]) };
}

// The places in the text of what `find` finds in its readings with something unseen in it: as today, a string's text is
// text and only a sequence that begins `ESC [` is whole (UNSEEN); and with every sequence whole (UNSEEN_WHOLE). Each
// reading is with the unseen as spaces and with it gone. Every run UNSEEN takes, UNSEEN_WHOLE takes too, so a `gone` of
// the same length is the same text, and is read once. Null when nothing is unseen.
function hidden(s: string, find: (text: string) => Place[]): Place[] | null {
  const kept = reading(s, UNSEEN);
  if (kept === null) return null;
  const found = [...find(kept.spaced), ...kept.back(find(kept.gone))];
  const whole = reading(s, UNSEEN_WHOLE);
  if (whole === null || whole.gone.length === kept.gone.length) return found;
  return [...found, ...find(whole.spaced), ...whole.back(find(whole.gone))];
}

// The text less what looks like a credential, also when unseen characters stand in it or before it: it is read with
// each run of them as spaces, which finds one after `Bearer` or a word joined by them, and with each run gone, which
// finds one they split (hidden). The original text is also read for tokens with a known beginning after a terminal
// sequence. Only the credential is cut, with what is unseen inside it; every other character stays. A text with
// nothing unseen is read once.
export function scrubText(s: string): string {
  const found = hidden(s, credentials);
  return found === null ? cut(s, credentials(s)) : cut(s, [...found, ...tokens(s)]);
}

// The places of the tokens known by how they begin, in the text and in the readings scrubText makes, merged.
export function tokenPlaces(s: string): Place[] {
  return merged([...tokens(s), ...(hidden(s, tokens) ?? [])]);
}

// The text with each token known by how it begins, as scrubText finds it, and what split it, replaced by `mark`.
export function scrubTokens(s: string, mark: string): string {
  return cut(s, tokenPlaces(s), mark);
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
