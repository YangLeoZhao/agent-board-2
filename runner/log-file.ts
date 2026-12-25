// The runner's log under launchd stays under a fixed size: over LOG_MAX, its last LOG_MAX bytes are
// copied to <log>.1 and the file is emptied in place. Not the Mac's rotation, which renames the file: the
// runner holds it open and would go on writing to the renamed one, and launchd cannot open it again
// without ending the runner and its job. launchd opens it O_APPEND, so after the emptying every
// write, the runner's and launchd's own, goes to the new end. Node writes to a file synchronously
// and this runs on one thread, so no line falls between the copy and the emptying. No copyFile or
// rename: the directory is root's, and the runner's user can only write the two files in it. The
// copy reads in chunks and never more than LOG_MAX, so a log of any size is cut in bounded time.
import { closeSync, fstatSync, ftruncateSync, openSync, readSync, statSync, writeSync } from "node:fs";

export const LOG_MAX = 10 * 1024 * 1024;
const CHUNK = 64 * 1024;

// Copies bytes [from, to) of the file at `src` to `dest`, made or emptied with mode 600.
function copyTail(src: string, dest: string, from: number, to: number): void {
  const input = openSync(src, "r");
  try {
    const output = openSync(dest, "w", 0o600);
    try {
      const buf = Buffer.alloc(CHUNK);
      for (let at = from; at < to; ) {
        const n = readSync(input, buf, 0, Math.min(CHUNK, to - at), at);
        if (n === 0) break;
        for (let w = 0; w < n; ) w += writeSync(output, buf, w, n - w);
        at += n;
      }
    } finally {
      closeSync(output);
    }
  } finally {
    closeSync(input);
  }
}

export function boundedLog(path: string | undefined, max = LOG_MAX, fd = 1, out = (l: string) => console.log(l)): (line: string) => void {
  if (path === undefined) return out;
  let told = false;
  return (line) => {
    try {
      const held = fstatSync(fd), named = statSync(path);
      if (held.dev === named.dev && held.ino === named.ino && held.size > max) {
        copyTail(path, `${path}.1`, Math.max(0, held.size - max), held.size);
        ftruncateSync(fd, 0);
      }
    } catch (e) {
      if (!told) out(`runner: the log could not be cut: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
      told = true;
    }
    out(line);
  };
}
