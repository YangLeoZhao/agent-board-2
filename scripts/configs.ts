// The model-check configs, pinned (T172): one line per .cfg directly under spec/ and core/test/,
// with its path, the expect: text of line 1 (read as scripts/tlc.sh does) and the rest of the
// config without comments and with whitespace made one space. scripts/configs.test.ts fails
// unless these lines equal scripts/configs.pin, so a dropped config, a weakened invariant, a
// smaller constant or an edited expect: line is a visible second edit.
// The definitions of what the configs check, pinned (T190): for each spec/<Module>.tla, its
// EXTENDS and the definitions its configs list and those they use, actions apart, as the spec has them.
// scripts/configs.test.ts fails unless these lines equal scripts/properties.pin.
// Regenerate for a meant change: node scripts/configs.ts > scripts/configs.pin
//                           and: node scripts/configs.ts properties > scripts/properties.pin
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
  const { expect, body } = configWords(file, text);
  return `${file} | ${expect} | ${body}`;
}

function configWords(file: string, text: string): { expect: string; body: string } {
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
  return { expect, body };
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

// Config sections whose names are pinned; the first four are followed to the definitions they use.
const FOLLOWED = new Set(["INVARIANT", "INVARIANTS", "PROPERTY", "PROPERTIES"]);
const LISTED = new Set([...FOLLOWED, "SPECIFICATION", "SYMMETRY"]);
const KEYWORDS = new Set([...LISTED, "CONSTANT", "CONSTANTS", "INIT", "NEXT", "VIEW", "CONSTRAINT", "CONSTRAINTS",
  "ACTION_CONSTRAINT", "ACTION_CONSTRAINTS", "CHECK_DEADLOCK", "POSTCONDITION", "ALIAS"]);
const DEFINITION = /^([A-Za-z_][A-Za-z0-9_]*)(\([^)]*\))?\s*==/;

// The text with each comment character made a space, line ends kept: \* to the end of the line
// and (* *), which nest; neither starts inside a "..." string. With strings, their text too.
export function blank(text: string, strings: boolean): string {
  let out = "";
  let depth = 0;
  let line = false;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const two = text.slice(i, i + 2);
    if (c === "\n" || c === "\r") {
      line = false;
      quoted = false;
      out += c;
    } else if (line) out += " ";
    else if (depth > 0) {
      if (two === "(*" || two === "*)") {
        depth += two === "(*" ? 1 : -1;
        out += "  ";
        i++;
      } else out += " ";
    } else if (quoted) {
      if (c === "\\") {
        out += strings ? "  " : two;
        i++;
      } else if (c === '"') {
        quoted = false;
        out += c;
      } else out += strings ? " " : c;
    } else if (two === "\\*") {
      line = true;
      out += "  ";
      i++;
    } else if (two === "(*") {
      depth = 1;
      out += "  ";
      i++;
    } else {
      if (c === '"') quoted = true;
      out += c;
    }
  }
  return out;
}

interface Definition { name: string; lines: string[]; uses: Set<string>; primed: boolean }

// What may start a line at column 0 between the header and the closing line, besides a definition.
const TOP = /^(EXTENDS|CONSTANTS?|VARIABLES?|ASSUME)\b|^----/;
// Line 1, whole: the model checker reads text after the header on it, and a ==== there ends the module.
const HEADER = /^-{4,}\s*MODULE\s+\w+\s*-{4,}\s*$/;

// The EXTENDS lines and the top-level definitions from the ---- MODULE line to the first ====
// line, in the spec's order. A definition or an EXTENDS runs to the next line with text at column
// 0; the model checker reads a formula on at column 0 or after a tab, so a spec is refused, with
// its file and line, unless it holds only line feeds and printable ASCII and, comments and strings
// blanked, every line with text at column 0 starts a definition or one of TOP. The model checker
// also takes a header or a closing line away from column 0 and a module inside the module, so the
// only ---- MODULE must be line 1, alone on it, and ==== may stand only at column 0.
function definitions(file: string, text: string): { extending: string[]; defs: Definition[] } {
  const odd = /[^\n\x20-\x7e]/.exec(text);
  if (odd) {
    const code = odd[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    const at = text.slice(0, odd.index).split("\n").length;
    throw new Error(`${file}:${at}: a spec may hold only line feeds and printable ASCII; found U+${code}`);
  }
  const shown = blank(text, false).split("\n");
  const code = blank(text, true).split("\n");
  if (!/^-{4,}\s*MODULE\b/.test(code[0]!)) throw new Error(`${file}:1: a spec must start with its ---- MODULE line at column 0`);
  if (!HEADER.test(text.split("\n", 1)[0]!)) {
    throw new Error(`${file}:1: line 1 must be the ---- MODULE line and nothing else`);
  }
  const end = code.findIndex((l, i) => i > 0 && l.startsWith("===="));
  if (end < 0) throw new Error(`${file}: no ==== line at column 0 after the ---- MODULE line`);
  for (let i = 1; i < end; i++) {
    const line = code[i]!;
    if (/-{4,}\s*MODULE\b/.test(line)) throw new Error(`${file}:${i + 1}: a second ---- MODULE line`);
    if (line.includes("====")) throw new Error(`${file}:${i + 1}: ==== away from column 0`);
    if (line !== "" && !line.startsWith(" ") && !DEFINITION.test(line) && !TOP.test(line)) {
      throw new Error(`${file}:${i + 1}: text at column 0 that starts no definition, EXTENDS, CONSTANTS, VARIABLES, ASSUME or ----`);
    }
  }
  // The lines of the block that starts at line i: to the next line with text at column 0.
  const block = (i: number): number => {
    let j = i + 1;
    while (j < end && (code[j] === "" || code[j]!.startsWith(" "))) j++;
    return j;
  };
  const kept = (i: number, j: number): string[] => shown.slice(i, j).map((l) => l.trimEnd()).filter((l) => l !== "");
  const extending: string[] = [];
  const defs: Definition[] = [];
  for (let i = 1; i < end; i++) {
    if (/^EXTENDS\b/.test(code[i]!)) extending.push(...kept(i, block(i)));
    const name = DEFINITION.exec(code[i]!)?.[1];
    if (name === undefined) continue;
    const j = block(i);
    if (defs.some((d) => d.name === name)) throw new Error(`${file}: two definitions of ${name}`);
    const body = code.slice(i, j).join("\n");
    const uses = new Set<string>();
    // A word after a backslash is an operator (\in); after one dot, a record field. WF_vars uses vars.
    for (const m of body.matchAll(/[A-Za-z0-9_]+/g)) {
      const before = body.slice(Math.max(0, m.index - 2), m.index);
      if (before.endsWith("\\") || (before.endsWith(".") && before !== "..")) continue;
      const word = m[0].replace(/^[WS]F_/, "").replace(/^_+/, "");
      if (word !== name && word !== "") uses.add(word);
    }
    const primed = body.includes("'") || /\bUNCHANGED\b/.test(body);
    defs.push({ name, lines: kept(i, j), uses, primed });
    i = j - 1;
  }
  return { extending, defs };
}

// The names a config lists, each with whether the definitions it uses are pinned too.
function listedNames(file: string, text: string): { name: string; uses: boolean }[] {
  const names: { name: string; uses: boolean }[] = [];
  let section = "";
  for (const word of configWords(file, text).body.split(" ")) {
    if (KEYWORDS.has(word)) section = word;
    else if (LISTED.has(section)) names.push({ name: word, uses: FOLLOWED.has(section) });
  }
  return names;
}

// For each spec/<Module>.tla, its path, its EXTENDS lines and then, in the spec's order, each
// definition its configs list and each that a listed invariant or property uses, directly or through others, unless it
// is an action: it has a prime or UNCHANGED, or uses an action. Comments are spaces; trailing
// spaces and empty lines are cut; indentation, which carries meaning in TLA+, is kept.
export function propertyLines(root: string): string[] {
  const configs = DIRS.flatMap((d) => readdirSync(join(root, d)).filter((f) => f.endsWith(".cfg")).map((f) => `${d}/${f}`)).sort();
  const specs = readdirSync(join(root, "spec")).filter((f) => f.endsWith(".tla")).sort();
  return specs.flatMap((f) => {
    const file = `spec/${f}`;
    const module = f.slice(0, -".tla".length);
    const { extending, defs } = definitions(file, readFileSync(join(root, file), "utf8"));
    const byName = new Map(defs.map((d) => [d.name, d]));
    const actions = new Set(defs.filter((d) => d.primed).map((d) => d.name));
    for (let grew = true; grew;) {
      grew = false;
      for (const d of defs) {
        if (!actions.has(d.name) && [...d.uses].some((u) => actions.has(u))) {
          actions.add(d.name);
          grew = true;
        }
      }
    }
    const chosen = new Set<string>();
    const followed = new Set<string>();
    const follow = (d: Definition): void => {
      if (followed.has(d.name)) return;
      followed.add(d.name);
      for (const u of d.uses) {
        const used = byName.get(u);
        if (used === undefined || actions.has(u)) continue;
        chosen.add(u);
        follow(used);
      }
    };
    for (const p of configs.filter((c) => c.slice(c.lastIndexOf("/") + 1).split(".")[0] === module)) {
      for (const { name, uses } of listedNames(p, readFileSync(join(root, p), "utf8"))) {
        const d = byName.get(name);
        if (d === undefined) throw new Error(`${file}: no definition of ${name}, which ${p} lists`);
        chosen.add(name);
        if (uses) follow(d);
      }
    }
    return [file, ...extending, ...defs.filter((d) => chosen.has(d.name)).flatMap((d) => d.lines)];
  });
}

// Compared as real file URLs, so a path through a symbolic link or with a space still prints.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "properties")) {
    console.error("usage: node scripts/configs.ts [properties]");
    process.exit(2);
  }
  for (const line of args.length === 0 ? configLines(process.cwd()) : propertyLines(process.cwd())) console.log(line);
}
