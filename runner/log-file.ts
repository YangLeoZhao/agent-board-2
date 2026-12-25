// The runner's log under launchd stays under a fixed size: over LOG_MAX, its content is copied to
// <log>.1 and the file is emptied in place. Not the Mac's rotation, which renames the file: the
// runner holds it open and would go on writing to the renamed one, and launchd cannot open it again
// without ending the runner and its job. launchd opens it O_APPEND, so after the emptying every
// write, the runner's and launchd's own, goes to the new end. Node writes to a file synchronously
// and this runs on one thread, so no line falls between the copy and the emptying. No copyFile or
// rename: the directory is root's, and the runner's user can only write the two files in it.
import { fstatSync, ftruncateSync, readFileSync, statSync, writeFileSync } from "node:fs";

export const LOG_MAX = 10 * 1024 * 1024;

export function boundedLog(path: string | undefined, max = LOG_MAX, fd = 1, out = (l: string) => console.log(l)): (line: string) => void {
  if (path === undefined) return out;
  let told = false;
  return (line) => {
    try {
      const held = fstatSync(fd), named = statSync(path);
      if (held.dev === named.dev && held.ino === named.ino && held.size > max) {
        writeFileSync(`${path}.1`, readFileSync(path), { mode: 0o600 });
        ftruncateSync(fd, 0);
      }
    } catch (e) {
      if (!told) out(`runner: the log could not be cut: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
      told = true;
    }
    out(line);
  };
}
