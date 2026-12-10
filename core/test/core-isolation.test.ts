// Guards the CI conformance cache key (issue #98, hardened in #122):
// conformance skips when its input hash (spec/, core/, TLC tooling, package/ts/vitest configs)
// already passed. If any file in core/ imported from outside core/ (e.g. server/ or runner/),
// or if any conformance-loaded file read runtime files outside core/, spec/, or .tlc/graph/,
// the hash would silently stop covering that input.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";

const CORE_DIR = resolve(new URL("..", import.meta.url).pathname);
const REPO_ROOT = resolve(CORE_DIR, "..");
const SPEC_DIR = resolve(REPO_ROOT, "spec");
const GRAPH_DIR = resolve(REPO_ROOT, ".tlc/graph");
const GRAPH_READER_FILE = resolve(CORE_DIR, "test/graph.ts");

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkTs(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function allowedTarget(target: string): boolean {
  return inside(CORE_DIR, target) || inside(SPEC_DIR, target) || inside(GRAPH_DIR, target);
}

// Extract balanced arguments of a call starting at the opening `(`.
function readCallArgs(src: string, openParenIdx: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = openParenIdx + 1;
  let quote: string | null = null;
  for (let i = openParenIdx + 1; i < src.length; i++) {
    const ch = src[i]!;
    if (quote !== null) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0 && ch === ")") {
        const arg = src.slice(start, i).trim();
        if (arg !== "") args.push(arg);
        return args;
      }
      depth--;
    } else if (ch === "," && depth === 0) {
      args.push(src.slice(start, i).trim());
      start = i + 1;
    }
  }
  return args;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  "return", "case", "throw", "in", "of", "typeof", "void", "delete", "new", "yield", "await", "else", "do",
]);

function readRegexLiteral(src: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\\" && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (c === "[") {
      inClass = true;
    } else if (c === "]") {
      inClass = false;
    } else if (c === "/" && !inClass) {
      i++;
      while (i < src.length && /[a-z]/i.test(src[i]!)) i++;
      return i;
    } else if (c === "\n") {
      return i;
    }
    i++;
  }
  return i;
}

function canStartRegexAfter(token: string): boolean {
  if (token === "" || token === "{" || token === "(" || token === "[" || token === "," || token === ";" || token === ":" ||
      token === "=" || token === "?" || token === "!" || token === "&" || token === "|" || token === "^" || token === "~" ||
      token === "+" || token === "-" || token === "*" || token === "%" || token === "<" || token === ">") {
    return true;
  }
  return REGEX_PREFIX_KEYWORDS.has(token);
}

// Strip JS/TS comments (`//...` and `/*...*/`) while preserving string, template, and regex literals
// and replacing comments with spaces/newlines so token and line boundaries stay intact.
function stripComments(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  const tmplExprDepths: number[] = [];
  let canStartRegex = true;

  const consumeTemplateBody = () => {
    while (i < n) {
      const c = src[i]!;
      if (c === "\\" && i + 1 < n) {
        out += c + src[i + 1]!;
        i += 2;
      } else if (c === "$" && src[i + 1] === "{") {
        out += "${";
        i += 2;
        tmplExprDepths.push(1);
        canStartRegex = true;
        return;
      } else if (c === "`") {
        out += c;
        i++;
        canStartRegex = false;
        return;
      } else {
        out += c;
        i++;
      }
    }
  };

  while (i < n) {
    const ch = src[i]!;
    const next = src[i + 1];

    // Single- or double-quoted string literal
    if (ch === "'" || ch === '"') {
      const q = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = src[i]!;
        out += c;
        i++;
        if (c === "\\" && i < n) {
          out += src[i]!;
          i++;
        } else if (c === q) {
          break;
        }
      }
      canStartRegex = false;
      continue;
    }

    // Template literal start
    if (ch === "`") {
      out += ch;
      i++;
      consumeTemplateBody();
      continue;
    }

    // Track `{` / `}` inside template `${...}` expressions so closing `}` resumes template body.
    if (tmplExprDepths.length > 0) {
      if (ch === "{") {
        tmplExprDepths[tmplExprDepths.length - 1]!++;
        out += ch;
        i++;
        canStartRegex = true;
        continue;
      }
      if (ch === "}") {
        const d = --tmplExprDepths[tmplExprDepths.length - 1]!;
        out += ch;
        i++;
        if (d === 0) {
          tmplExprDepths.pop();
          consumeTemplateBody();
        } else {
          canStartRegex = false;
        }
        continue;
      }
    }

    // Line comment
    if (ch === "/" && next === "/") {
      out += " ";
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }

    // Block comment (preserve newlines so newline-delimited statements stay separated)
    if (ch === "/" && next === "*") {
      out += " ";
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i++;
      }
      if (i < n) i += 2;
      continue;
    }

    // Regex literal
    if (ch === "/" && canStartRegex) {
      const end = readRegexLiteral(src, i);
      out += src.slice(i, end);
      i = end;
      canStartRegex = false;
      continue;
    }

    // Identifier/keyword token (tracks whether a following `/` can start a regex literal)
    if (isIdentChar(ch)) {
      const start = i;
      while (i < n && isIdentChar(src[i])) i++;
      const word = src.slice(start, i);
      out += word;
      canStartRegex = canStartRegexAfter(word);
      continue;
    }

    if (!/\s/.test(ch)) {
      canStartRegex = canStartRegexAfter(ch);
    }
    out += ch;
    i++;
  }
  return out;
}

type ParsedImport =
  | { readonly kind: "dynamic"; readonly spec: string | null }
  | { readonly kind: "side-effect"; readonly spec: string; readonly isTypeOnly: false }
  | { readonly kind: "from"; readonly clause: string; readonly spec: string; readonly isTypeOnly: boolean };

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function skipWs(code: string, i: number): number {
  while (i < code.length && /\s/.test(code[i]!)) i++;
  return i;
}

function readQuoted(code: string, i: number): { value: string; end: number } | null {
  const q = code[i];
  if (q !== "'" && q !== '"') return null;
  let value = "";
  let j = i + 1;
  while (j < code.length) {
    const c = code[j]!;
    if (c === "\\" && j + 1 < code.length) {
      value += c + code[j + 1]!;
      j += 2;
    } else if (c === q) {
      return { value, end: j + 1 };
    } else {
      value += c;
      j++;
    }
  }
  return null;
}

// Parse static `import`, `export ... from`, and dynamic `import(` statements from comment-stripped code.
// Handles quoted export names inside `{ "openSync" as o }`, regex literals, and `${...}` template expressions.
function parseImports(code: string): ParsedImport[] {
  const out: ParsedImport[] = [];
  const n = code.length;
  let i = 0;
  const tmplExprDepths: number[] = [];
  let canStartRegex = true;

  const skipTemplateBody = () => {
    while (i < n) {
      const c = code[i]!;
      if (c === "\\" && i + 1 < n) {
        i += 2;
      } else if (c === "$" && code[i + 1] === "{") {
        i += 2;
        tmplExprDepths.push(1);
        canStartRegex = true;
        return;
      } else if (c === "`") {
        i++;
        canStartRegex = false;
        return;
      } else {
        i++;
      }
    }
  };

  while (i < n) {
    const ch = code[i]!;
    if (ch === "'" || ch === '"') {
      const q = readQuoted(code, i);
      i = q ? q.end : i + 1;
      canStartRegex = false;
      continue;
    }
    if (ch === "`") {
      i++;
      skipTemplateBody();
      continue;
    }
    if (tmplExprDepths.length > 0) {
      if (ch === "{") {
        tmplExprDepths[tmplExprDepths.length - 1]!++;
        i++;
        canStartRegex = true;
        continue;
      }
      if (ch === "}") {
        const d = --tmplExprDepths[tmplExprDepths.length - 1]!;
        i++;
        if (d === 0) {
          tmplExprDepths.pop();
          skipTemplateBody();
        } else {
          canStartRegex = false;
        }
        continue;
      }
    }
    if (ch === "/" && canStartRegex) {
      i = readRegexLiteral(code, i);
      canStartRegex = false;
      continue;
    }

    if (
      (code.startsWith("import", i) || code.startsWith("export", i)) &&
      !isIdentChar(code[i - 1]) &&
      code[i - 1] !== "." &&
      !isIdentChar(code[i + 6])
    ) {
      const kw = code.slice(i, i + 6);
      let j = skipWs(code, i + 6);

      if (kw === "import" && code[j] === ".") {
        i = j + 1;
        canStartRegex = false;
        continue;
      }

      if (kw === "import" && code[j] === "(") {
        const argStart = skipWs(code, j + 1);
        const lit = readQuoted(code, argStart);
        out.push({ kind: "dynamic", spec: lit?.value ?? null });
        i = j + 1;
        canStartRegex = true;
        continue;
      }

      if (kw === "import" && (code[j] === '"' || code[j] === "'")) {
        const lit = readQuoted(code, j);
        if (lit) {
          out.push({ kind: "side-effect", spec: lit.value, isTypeOnly: false });
          i = lit.end;
          canStartRegex = false;
          continue;
        }
      }

      // Scan an import/re-export clause up to `from "..."` while tracking `{ ... }` depth.
      // Quotes are allowed inside `{ ... }` (e.g. `import { "openSync" as o } from "node:fs"`).
      const clauseStart = j;
      let braceDepth = 0;
      let foundFrom: { clauseEnd: number; spec: string; end: number } | null = null;
      while (j < n) {
        const c = code[j]!;
        if (c === "{") {
          braceDepth++;
          j++;
          continue;
        }
        if (c === "}") {
          if (braceDepth > 0) braceDepth--;
          j++;
          continue;
        }
        if (c === "'" || c === '"') {
          if (braceDepth === 0) break;
          const lit = readQuoted(code, j);
          if (!lit) break;
          j = lit.end;
          continue;
        }
        if (braceDepth === 0 && c === ";") break;
        if (
          braceDepth === 0 &&
          code.startsWith("from", j) &&
          !isIdentChar(code[j - 1]) &&
          !isIdentChar(code[j + 4])
        ) {
          const afterFrom = skipWs(code, j + 4);
          const lit = readQuoted(code, afterFrom);
          if (lit) {
            foundFrom = { clauseEnd: j, spec: lit.value, end: lit.end };
            break;
          }
        }
        j++;
      }

      if (foundFrom !== null) {
        const rawClause = code.slice(clauseStart, foundFrom.clauseEnd).trim();
        const isTypeOnly = /^type(?:\s+\{|\s+\*|\s+[A-Za-z_$])/.test(rawClause);
        out.push({ kind: "from", clause: rawClause, spec: foundFrom.spec, isTypeOnly });
        i = foundFrom.end;
        canStartRegex = false;
        continue;
      }

      i += 6;
      canStartRegex = false;
      continue;
    }

    if (isIdentChar(ch)) {
      const start = i;
      while (i < n && isIdentChar(code[i])) i++;
      canStartRegex = canStartRegexAfter(code.slice(start, i));
      continue;
    }

    if (!/\s/.test(ch)) {
      canStartRegex = canStartRegexAfter(ch);
    }
    i++;
  }

  return out;
}

const ALLOWED_FS_NAMES = new Set(["existsSync", "readFileSync", "createReadStream"]);
const ALLOWED_MODULES = new Set(["node:fs", "node:readline", "node:crypto", "vitest"]);
const URL_BINDING_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+URL\s*\(\s*["']([^"'\\]*)["']\s*,\s*import\.meta\.url\s*\)/g;
const CALL_RE = /\b(new\s+URL|existsSync|readFileSync|createReadStream|createRequire|import\.meta\.resolve)\s*(?:\?\.\s*)?\(/g;
const FORBIDDEN_ESCAPE_RE =
  /\b(?:vi\s*(?:\??\.\s*(?:importActual|importMock|mock|doMock|hoisted)\b|(?:\?\.)?\[\s*["'`][^"'`]*(?:importActual|importMock|mock|doMock))|process\s*(?:\??\.\s*(?:getBuiltinModule|binding|_linkedBinding|dlopen)\b|(?:\?\.)?\[\s*["'`][^"'`]*(?:getBuiltinModule|binding|_linkedBinding|dlopen))|globalThis\s*(?:\?\.)?\[\s*["'`]process["'`]\s*\])/g;

// Checks every runtime path read and fs/dynamic-import boundary in a conformance-loaded file.
// Allowlist for conformance-loaded files (#141, #169):
// - Comments are stripped before parsing so `/* ... */` or `//` cannot split `import(` or hide quotes.
// - External modules: only `node:fs`, `node:readline`, `node:crypto`, and `vitest` (all other modules,
//   including bare specifiers and other `node:*` modules such as `node:sqlite`, are rejected).
// - Relative imports: only inside `core/`.
// - `node:fs`: only named imports `existsSync`, `readFileSync`, `createReadStream`, with no aliases or quoted names.
// - No dynamic `import(`, `vi.importActual`/`vi.importMock`, `process.getBuiltinModule`/`process.binding`, or `createRequire`.
// - Bare string paths in fs calls (`existsSync`, `readFileSync`, `createReadStream`) resolve against REPO_ROOT (Node's cwd).
// - `new URL(arg0, base)` requires `base` to be `import.meta.url` or a file-local `const x = new URL("...", import.meta.url)`.
// - Rejects backslash escapes, percent-encoded escapes, template escapes, and computed path arguments
//   (except `createReadStream(path, ...)` and `existsSync(path)` in core/test/graph.ts).
export function checkRuntimeReads(file: string, src: string): string[] {
  const relFile = relative(CORE_DIR, file);
  const violations: string[] = [];
  const code = stripComments(src);
  const imports = parseImports(code);

  // 0a. Forbid dynamic `import(` and runtime module-loader escape hatches.
  for (const imp of imports) {
    if (imp.kind === "dynamic") violations.push(`${relFile} -> dynamic import()`);
  }
  for (const m of code.matchAll(FORBIDDEN_ESCAPE_RE)) {
    violations.push(`${relFile} -> forbidden loader ${m[0].replace(/\s+/g, " ")}`);
  }

  // 0b. Enforce module allowlist (relative inside core/, or in ALLOWED_MODULES)
  // and named-import allowlist on `node:fs`.
  for (const imp of imports) {
    if (imp.kind === "dynamic" || imp.isTypeOnly) continue;
    const mod = imp.spec;
    if (mod.startsWith(".")) {
      const target = resolve(dirname(file), mod);
      if (!inside(CORE_DIR, target)) {
        violations.push(`${relFile} -> disallowed relative import ${mod}`);
      }
      continue;
    }
    if (!ALLOWED_MODULES.has(mod)) {
      violations.push(`${relFile} -> disallowed module import ${mod}`);
      continue;
    }
    if (mod === "node:fs") {
      if (imp.kind !== "from") {
        violations.push(`${relFile} -> side-effect fs import`);
        continue;
      }
      const named = /^\{([\s\S]*)\}$/.exec(imp.clause);
      if (named === null) {
        violations.push(`${relFile} -> non-named fs import (${imp.clause})`);
        continue;
      }
      const specs = named[1]!.split(",").map((s) => s.trim()).filter((s) => s !== "");
      for (const spec of specs) {
        if (/^type\s+/.test(spec)) continue;
        if (/["']/.test(spec) || /\bas\b/.test(spec) || !ALLOWED_FS_NAMES.has(spec)) {
          violations.push(`${relFile} -> disallowed fs import ${spec}`);
        }
      }
    }
  }

  // Collect file-local `const root = new URL("...", import.meta.url)` base URLs.
  const urlBases = new Map<string, URL>();
  const fileUrl = pathToFileURL(file);
  for (const m of code.matchAll(URL_BINDING_RE)) {
    const name = m[1]!;
    const raw = m[2]!;
    try {
      const parsed = new URL(raw, fileUrl);
      if (parsed.protocol === "file:") urlBases.set(name, parsed);
    } catch {
      // Invalid URL will be flagged when the `new URL(...)` call itself is checked below.
    }
  }

  const resolveUrlBase = (baseArg: string): URL | null => {
    if (baseArg === "import.meta.url") return fileUrl;
    if (/^[A-Za-z_$][\w$]*$/.test(baseArg)) return urlBases.get(baseArg) ?? null;
    return null;
  };

  for (const m of code.matchAll(CALL_RE)) {
    const callee = m[1]!.replace(/\s+/g, " ");
    if (callee === "createRequire") {
      violations.push(`${relFile} -> createRequire`);
      continue;
    }
    const openIdx = m.index! + m[0].length - 1;
    const args = readCallArgs(code, openIdx);
    const arg0 = args[0] ?? "";
    const arg1 = args[1] ?? "";

    // `readFileSync(new URL(...))` — the inner `new URL(...)` is inspected on its own match.
    if (callee !== "new URL" && arg0.startsWith("new URL(")) continue;
    // `core/test/graph.ts` reads/checks the graph path passed in by the conformance specs.
    if (file === GRAPH_READER_FILE && (callee === "createReadStream" || callee === "existsSync") && arg0 === "path") continue;

    // 1. String literal: "..." or '...'
    const strMatch = /^["']([^"']*)["']$/.exec(arg0);
    if (strMatch !== null) {
      const raw = strMatch[1]!;
      if (raw.startsWith("http://") || raw.startsWith("https://")) continue;
      // Reject any backslash escape (`\\`, `\x2e`, `\u002e`) in path literals.
      if (raw.includes("\\")) {
        violations.push(`${relFile} -> ${callee}(${arg0}${arg1 ? `, ${arg1}` : ""})`);
        continue;
      }
      if (callee === "new URL") {
        // Base must be `import.meta.url` or a file-local binding to `new URL("...", import.meta.url)`.
        const base = resolveUrlBase(arg1);
        if (base === null) {
          violations.push(`${relFile} -> ${callee}(${arg0}${arg1 ? `, ${arg1}` : ""})`);
          continue;
        }
        let target: string;
        try {
          const parsed = new URL(raw, base);
          if (parsed.protocol !== "file:") {
            violations.push(`${relFile} -> ${callee}(${arg0}, ${arg1})`);
            continue;
          }
          target = resolve(fileURLToPath(parsed));
        } catch {
          violations.push(`${relFile} -> ${callee}(${arg0}, ${arg1})`);
          continue;
        }
        if (target === REPO_ROOT) continue; // locating repo root
        if (!allowedTarget(target)) {
          violations.push(`${relFile} -> ${callee}(${arg0}, ${arg1})`);
        }
      } else {
        // Bare string paths in fs calls resolve against Node's cwd (REPO_ROOT).
        const target = raw.startsWith("/") ? raw : resolve(REPO_ROOT, raw);
        if (!allowedTarget(target)) {
          violations.push(`${relFile} -> ${callee}(${arg0})`);
        }
      }
      continue;
    }

    // 2. Template literal: `...`
    const tmplMatch = /^`([\s\S]*)`$/.exec(arg0);
    if (tmplMatch !== null) {
      const body = tmplMatch[1]!;
      const allowedPrefix =
        body.startsWith("core/") || body.startsWith("spec/") || body.startsWith(".tlc/graph/");
      const baseOk =
        callee !== "new URL" ||
        (resolveUrlBase(arg1) !== null && resolve(fileURLToPath(resolveUrlBase(arg1)!)) === REPO_ROOT);
      // Reject traversal (`..`), percent-encoding (`%2e%2e`, `%2f`), backslashes, and untrusted bases.
      if (!allowedPrefix || !baseOk || body.includes("..") || body.includes("%") || body.includes("\\")) {
        violations.push(`${relFile} -> ${callee}(${arg0}${arg1 ? `, ${arg1}` : ""})`);
      }
      continue;
    }

    // 3. Any other computed expression
    violations.push(`${relFile} -> ${callee}(${arg0})`);
  }

  return violations;
}

describe("core/ import and runtime-read isolation", () => {
  test("no file in core/ imports a module outside core/", () => {
    const files = walkTs(CORE_DIR);
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      const specifiers = parseImports(stripComments(src))
        .map((imp) => imp.spec)
        .filter((s): s is string => s !== null);
      for (const spec of specifiers) {
        if (spec.startsWith("node:") || spec === "vitest") continue;
        if (spec.startsWith(".")) {
          const target = resolve(dirname(file), spec);
          if (!inside(CORE_DIR, target)) {
            violations.push(`${relative(CORE_DIR, file)} -> ${spec}`);
          }
        } else if (spec.startsWith("/")) {
          violations.push(`${relative(CORE_DIR, file)} -> ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("no conformance-loaded file reads runtime paths outside core/, spec/, or .tlc/graph/", () => {
    // Walk the exact transitive import graph starting from core/test/*.conformance.ts.
    const roots = walkTs(CORE_DIR).filter((f) => f.endsWith(".conformance.ts"));
    expect(roots.length).toBeGreaterThan(0);

    const visited = new Set<string>();
    const queue = [...roots];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const src = readFileSync(file, "utf8");
      for (const imp of parseImports(stripComments(src))) {
        if (imp.kind === "dynamic") continue;
        const spec = imp.spec;
        if (spec.startsWith(".")) {
          const target = resolve(dirname(file), spec);
          if (inside(CORE_DIR, target) && !visited.has(target)) queue.push(target);
        }
      }
    }

    const violations: string[] = [];
    for (const file of visited) {
      const src = readFileSync(file, "utf8");
      violations.push(...checkRuntimeReads(file, src));
    }
    expect(violations).toEqual([]);
  });

  test("guard catches root-relative outside reads, template-literal escapes, and computed paths (#122)", () => {
    const fakeFile = resolve(CORE_DIR, "test/fake.conformance.ts");
    const withRoot = (body: string) => `const root = new URL("../../", import.meta.url);\n${body}`;

    // Plant 1: root-relative read outside core/ and spec/
    expect(checkRuntimeReads(fakeFile, withRoot('readFileSync(new URL("server/schema.sql", root), "utf8");'))).toHaveLength(1);

    // Plant 2: template-literal escape via import.meta.url
    expect(checkRuntimeReads(fakeFile, "new URL(`../../server/${x}`, import.meta.url);")).toHaveLength(1);

    // Plant 3: template literal with traversal after allowed prefix
    expect(checkRuntimeReads(fakeFile, withRoot("new URL(`core/../../server/${x}`, root);"))).toHaveLength(1);

    // Plant 4: computed path argument
    expect(checkRuntimeReads(fakeFile, "readFileSync(somePath, 'utf8');")).toHaveLength(1);

    // Plant 5: WHATWG URL percent-encoded traversal (%2e%2e) and backslash/JS escapes in literals
    expect(checkRuntimeReads(fakeFile, withRoot('new URL("core/%2e%2e/server/schema.sql", root);'))).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, withRoot('new URL("spec/%2e%2e/server/schema.sql", root);'))).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, withRoot("new URL(`core/%2e%2e/${x}`, root);"))).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, withRoot('new URL("file:///etc/passwd", root);'))).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, withRoot('new URL("core\\\\..\\\\server\\\\schema.sql", root);'))).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, withRoot('new URL("core/\\x2e\\x2e/server/schema.sql", root);'))).toHaveLength(1);

    // Plant 6 (M1): bare string fs path resolves against REPO_ROOT (Node's cwd), not dirname(file)
    expect(checkRuntimeReads(fakeFile, 'readFileSync("server/schema.sql", "utf8");')).toHaveLength(1);

    // Plant 7 (M1 + #141): disallowed modules (allowlist), aliased/disallowed fs imports, and dynamic import()
    expect(checkRuntimeReads(fakeFile, 'import { readFile } from "node:fs/promises";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'import { DatabaseSync } from "node:sqlite";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'import { writeHeapSnapshot } from "node:v8";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'import Database from "better-sqlite3";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'import "node:sqlite";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'import "node:sqlite";\nimport { existsSync } from "node:fs";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'import "node:sqlite"\nimport { existsSync } from "node:fs"')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'import { readFileSync as rf } from "node:fs";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'import { openSync } from "node:fs";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'import * as fs from "node:fs";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'await import("./zzhelper.ts");')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'await import(`../../server/${n}.ts`);')).toHaveLength(1);

    // Plant 8 (M1): untrusted `new URL` base (literal URL or pathToFileURL)
    expect(checkRuntimeReads(fakeFile, 'new URL("spec/x.json", "file:///home/user/other-repo/");')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'new URL("spec/x.json", pathToFileURL("/tmp"));')).toHaveLength(1);

    // Plant 9 (#169): quoted import clauses, apostrophe in comment, commented dynamic import,
    // vi.importActual/importMock, process.getBuiltinModule/binding, and existsSync outside allowed roots.
    expect(checkRuntimeReads(fakeFile, 'import { "openSync" as o } from "node:fs";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'import { existsSync /* don\'t */, openSync } from "node:fs";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'import { "readFileSync" as rf } from "node:fs"; rf("server/schema.sql");')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'import { "DatabaseSync" as D } from "node:sqlite";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'import { "readFileSync" as r } from "../../server/schema.sql";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'await vi.importActual("node:fs/promises");')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'await vi.importMock("node:sqlite");')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'process.getBuiltinModule("node:fs");')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'process.binding("fs");')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'await import/*x*/("./z.ts");')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'existsSync("server/schema.sql");')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'existsSync(somePath);')).toHaveLength(1);

    // Plant 10 (#174 review): regex literals containing quotes/comment markers and template `${...}` expressions
    expect(checkRuntimeReads(fakeFile, 'const re = /"/; import { openSync } from "node:fs";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'const re = /"/; import { DatabaseSync } from "node:sqlite";')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'const re = /"/; await import("node:sqlite");')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'const s = `${import("node:sqlite")}`;')).toHaveLength(1);

    // Allowed conformance patterns still pass
    expect(checkRuntimeReads(fakeFile, `
      import { existsSync, readFileSync } from "node:fs";
      const root = new URL("../../", import.meta.url);
      new URL(".tlc/graph/Lease.dot", root);
      readFileSync(new URL("spec/Lease.cfg", root), "utf8");
      readFileSync(new URL(\`core/test/\${name}.cfg\`, root), "utf8");
      existsSync(".tlc/graph/Lease.dot");
    `)).toEqual([]);
  });
});
