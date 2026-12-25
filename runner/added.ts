// The bytes a change adds to one file, for the build's size limit: the bytes
// of each line `now` holds that `old` did not, each with its newline. Lines
// match one for one, so a line held once and now three times counts twice; a
// removed or moved line counts nothing, a changed one counts whole. A file
// with a NUL byte, before or after, counts its whole size. Bytes, not text:
// `\r\n` is not `\n`.
export function addedBytes(old: Buffer, now: Buffer): number {
  if (old.includes(0) || now.includes(0)) return now.length;
  const held = new Map<string, number>();
  for (const line of lines(old)) held.set(line, (held.get(line) ?? 0) + 1);
  let bytes = 0;
  for (const line of lines(now)) {
    const n = held.get(line) ?? 0;
    if (n > 0) held.set(line, n - 1);
    else bytes += line.length;
  }
  return bytes;
}

// Each line with its newline, the last without one if the file does not end
// in one. latin1 keeps one character per byte.
function lines(b: Buffer): string[] {
  const out: string[] = [];
  const text = b.toString("latin1");
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf("\n", start);
    const stop = end === -1 ? text.length : end + 1;
    out.push(text.slice(start, stop));
    start = stop;
  }
  return out;
}
