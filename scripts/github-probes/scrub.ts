// Removes credentials from anything that is written to disk or to the log:
// every secret the run knows, and anything shaped like a GitHub token, a JWT
// or a private key, in case GitHub echoes one the run did not mint.
const SHAPES = [
  // To the END line, or to the end of the text when a key was cut short.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g,
];

export const SCRUBBED = "[scrubbed]";

function text(s: string, secrets: readonly string[]): string {
  let out = s;
  for (const secret of secrets) if (secret) out = out.split(secret).join(SCRUBBED);
  for (const shape of SHAPES) out = out.replace(shape, SCRUBBED);
  out = out.replace(/([?&]token=)[^&"\s]+/gi, `$1${SCRUBBED}`);
  return out;
}

export function scrub<T>(value: T, secrets: readonly string[]): T {
  const walk = (v: unknown, key: string | null): unknown => {
    if (typeof v === "string") return key !== null && /(?:^|_)token$/i.test(key) ? SCRUBBED : text(v, secrets);
    if (Array.isArray(v)) return v.map((x) => walk(x, null));
    if (v && typeof v === "object")
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k, secrets), walk(x, k)]));
    return v;
  };
  return walk(value, null) as T;
}
