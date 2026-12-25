// What the Workers print, on the error channel, for an exception nothing else records: where it
// happened, the error's name, its message's first line, and its stack's frames. The platform keeps
// it (wrangler.toml's [observability.logs]), so nothing printed may hold a header, a body or a
// credential: the message loses an address's query and any token, and is cut short.
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  /(x-access-token:)[^\s@]+/gi,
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

// A SyntaxError's message quotes the text the JSON parser could not read: it is left out.
function entry(where: string, err: unknown): string {
  if (!(err instanceof Error)) return `${where}: ${typeof err}`;
  const head = err instanceof SyntaxError
    ? `${where}: ${err.name}`
    : `${where}: ${err.name}: ${scrubText(err.message.split("\n")[0]!.replace(/\?\S*/g, "")).slice(0, LINE_MAX)}`;
  const frames = (err.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l)).slice(0, FRAMES_MAX).map((l) => l.slice(0, LINE_MAX));
  return [head, ...frames].join("\n");
}

// One entry per error: an AggregateError's members, else the error itself.
export function logError(where: string, err: unknown): void {
  const each = err instanceof AggregateError && err.errors.length > 0 ? err.errors : [err];
  for (const e of each) console.error(entry(where, e));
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
