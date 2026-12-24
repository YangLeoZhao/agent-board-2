// The model-check configs, pinned (T172): one line per .cfg directly under spec/ and core/test/,
// with its path, the expect: text of line 1 (read as scripts/tlc.sh does) and the rest of the
// config without comments and with whitespace made one space. scripts/configs.test.ts fails
// unless these lines equal scripts/configs.pin, so a dropped config, a weakened invariant, a
// smaller constant or an edited expect: line is a visible second edit.
// Regenerate for a meant change: node scripts/configs.ts > scripts/configs.pin
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DIRS = ["spec", "core/test"];
const EXPECT = "\\* expect: ";

// The model checker ends a \* comment at CR LF, a bare CR or LF, and skips a (* *) block;
// the pin would show such a block's text as if it counted, so a config with (* is refused.
// It stops reading at a character it does not know (a form feed, a no-break space, U+2028)
// and still passes, while the pin reads it as a space: only tab, CR, LF and printable ASCII.
// A \* inside a quoted string would hide the rest of its line from the pin: refused, not guessed.
export function configLine(file: string, text: string): string {
  if (text.includes("(*")) throw new Error(`${file}: a config may not use (* *) comments; use \\*`);
  const odd = /[^\t\r\n\x20-\x7e]/.exec(text);
  if (odd) {
    const code = odd[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    throw new Error(`${file}: a config may hold only tabs, line ends and printable ASCII; found U+${code}`);
  }
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.some(quotedComment)) throw new Error(`${file}: a config may not put a comment marker inside a quoted string`);
  const first = lines[0] ?? "";
  const expect = first.startsWith(EXPECT) ? `expect: ${first.slice(EXPECT.length)}` : "no expect line";
  const body = lines.map((l) => {
    const at = l.indexOf("\\*");
    return at < 0 ? l : l.slice(0, at);
  }).join(" ").replace(/\s+/g, " ").trim();
  return `${file} | ${expect} | ${body}`;
}

// True when the text before a line's first \* is inside a quoted string or holds a backslash
// in one, so that the marker might be string text to the model checker.
function quotedComment(line: string): boolean {
  const at = line.indexOf("\\*");
  if (at < 0) return false;
  let quoted = false;
  for (const c of line.slice(0, at)) {
    if (c === '"') quoted = !quoted;
    else if (quoted && c === "\\") return true;
  }
  return quoted;
}

export function configLines(root: string): string[] {
  return DIRS.flatMap((d) => readdirSync(join(root, d)).filter((f) => f.endsWith(".cfg")).map((f) => `${d}/${f}`))
    .sort()
    .map((p) => configLine(p, readFileSync(join(root, p), "utf8")));
}

// Compared as real file URLs, so a path through a symbolic link or with a space still prints.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  for (const line of configLines(process.cwd())) console.log(line);
}
