// The model-check configs, pinned (T172): one line per .cfg directly under spec/ and core/test/,
// with its path, the expect: text of line 1 (read as scripts/tlc.sh does) and the rest of the
// config without comments and with whitespace made one space. scripts/configs.test.ts fails
// unless these lines equal scripts/configs.pin, so a dropped config, a weakened invariant, a
// smaller constant or an edited expect: line is a visible second edit.
// Regenerate for a meant change: node scripts/configs.ts > scripts/configs.pin
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DIRS = ["spec", "core/test"];
const EXPECT = "\\* expect: ";

export function configLine(file: string, text: string): string {
  const lines = text.split(/\r?\n/);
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

if (import.meta.url === `file://${process.argv[1]}`) {
  for (const line of configLines(process.cwd())) console.log(line);
}
