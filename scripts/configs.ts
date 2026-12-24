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
export function configLine(file: string, text: string): string {
  if (text.includes("(*")) throw new Error(`${file}: a config may not use (* *) comments; use \\*`);
  const lines = text.split(/\r\n|\r|\n/);
  const first = lines[0] ?? "";
  const expect = first.startsWith(EXPECT) ? `expect: ${first.slice(EXPECT.length)}` : "no expect line";
  const body = lines.map((l) => {
    const at = l.indexOf("\\*");
    return at < 0 ? l : l.slice(0, at);
  }).join(" ").replace(/\s+/g, " ").trim();
  return `${file} | ${expect} | ${body}`;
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
