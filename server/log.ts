// What the Workers print, on the error channel, for an exception nothing else records: where it
// happened, the error's name, its message's first line, and its stack's frames. The platform keeps
// it (wrangler.toml's [observability.logs]), so nothing printed may hold a header, a body or a
// credential: every line loses an address's query and any token, and is cut short. Nothing here throws.
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  /\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi,
  // A JWT standing alone or after a hyphen or underscore: tried once per run of characters, so linear.
  /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*eyJ)[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /(x-access-token:)[^\s@]+/gi,
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, // an email address (the lookbehind keeps it linear)
];

export function scrubText(s: string): string {
  let out = s;
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat, (...args) => {
      const prefix = typeof args[1] === "string" ? args[1] : "";
      return `${prefix}[redacted]`;
    });
  }
  return out;
}

const LINE_MAX = 300;
const FRAMES_MAX = 20;

// A line as it may be printed: no address's query, no token, at most LINE_MAX characters.
const clean = (line: string): string => scrubText(line.replace(/\?\S*/g, "")).slice(0, LINE_MAX);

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

function print(where: string, err: unknown): void {
  try {
    console.error(entry(where, err));
  } catch {
    try {
      console.error(`${where}: an error that could not be printed`);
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
