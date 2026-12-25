// The bytes a change adds to one file, for the build's size limit: the bytes
// of each line `now` holds that `old` did not, each with its newline. Lines
// match one for one, so a line held once and now three times counts twice; a
// removed or moved line counts nothing, a changed one counts whole. A file
// with a NUL byte, before or after, counts its whole size. Bytes, not text:
// `\r\n` is not `\n`.
//
// Only `old`, the repository's file, is held as lines; `now`, the session's,
// is walked one line at a time.
export function addedBytes(old: Buffer, now: Buffer): number {
  if (old.includes(0) || now.includes(0)) return now.length;
  const held = new Map<string, number>();
  const lengths = new Set<number>();
  eachLine(old, (start, stop) => {
    const line = old.toString("latin1", start, stop);
    held.set(line, (held.get(line) ?? 0) + 1);
    lengths.add(stop - start);
  });
  let bytes = 0;
  eachLine(now, (start, stop) => {
    // A line of a length `old` has none of cannot match: no need to read it.
    const line = lengths.has(stop - start) ? now.toString("latin1", start, stop) : null;
    const n = line === null ? 0 : (held.get(line) ?? 0);
    if (n > 0) held.set(line!, n - 1);
    else bytes += stop - start;
  });
  return bytes;
}

// Each line's bounds, with its newline, the last without one if the file
// does not end in one. latin1 keeps one character per byte.
function eachLine(b: Buffer, fn: (start: number, stop: number) => void): void {
  let start = 0;
  while (start < b.length) {
    const end = b.indexOf(10, start);
    const stop = end === -1 ? b.length : end + 1;
    fn(start, stop);
    start = stop;
  }
}
