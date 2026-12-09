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

const IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
const CALL_RE = /\b(new\s+URL|readFileSync|createReadStream|createRequire|import\.meta\.resolve)\s*\(/g;

// Checks every runtime path read in a conformance-loaded file.
// - Resolves literals used with `root` (or any base other than `import.meta.url`) against REPO_ROOT.
// - Rejects template literals unless they start with `core/`, `spec/`, or `.tlc/graph/` and contain no `..`.
// - Rejects computed path arguments (except `createReadStream(path, ...)` in core/test/graph.ts).
export function checkRuntimeReads(file: string, src: string): string[] {
  const relFile = relative(CORE_DIR, file);
  const violations: string[] = [];

  for (const m of src.matchAll(CALL_RE)) {
    const callee = m[1]!.replace(/\s+/g, " ");
    if (callee === "createRequire") {
      violations.push(`${relFile} -> createRequire`);
      continue;
    }
    const openIdx = m.index! + m[0].length - 1;
    const args = readCallArgs(src, openIdx);
    const arg0 = args[0] ?? "";
    const arg1 = args[1] ?? "";

    // `readFileSync(new URL(...))` — the inner `new URL(...)` is inspected on its own match.
    if (callee !== "new URL" && arg0.startsWith("new URL(")) continue;
    // `core/test/graph.ts` streams the graph path passed in by the conformance specs.
    if (file === GRAPH_READER_FILE && callee === "createReadStream" && arg0 === "path") continue;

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
        // Resolve with WHATWG URL semantics so percent-encoded dot/slash segments (%2e%2e, %2f)
        // and file:// URLs are normalized identically to Node's runtime `new URL(...)`.
        const base =
          arg1 !== "" && arg1 !== "import.meta.url"
            ? pathToFileURL(`${REPO_ROOT}/`)
            : pathToFileURL(file);
        let target: string;
        try {
          const parsed = new URL(raw, base);
          if (parsed.protocol !== "file:") {
            violations.push(`${relFile} -> ${callee}(${arg0}${arg1 ? `, ${arg1}` : ""})`);
            continue;
          }
          target = resolve(fileURLToPath(parsed));
        } catch {
          violations.push(`${relFile} -> ${callee}(${arg0}${arg1 ? `, ${arg1}` : ""})`);
          continue;
        }
        if (target === REPO_ROOT) continue; // locating repo root
        if (!allowedTarget(target)) {
          violations.push(`${relFile} -> ${callee}(${arg0}${arg1 ? `, ${arg1}` : ""})`);
        }
      } else {
        const target = raw.startsWith("/") ? raw : resolve(dirname(file), raw);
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
      // Reject traversal (`..`), percent-encoding (`%2e%2e`, `%2f`), and backslashes.
      if (!allowedPrefix || body.includes("..") || body.includes("%") || body.includes("\\")) {
        violations.push(`${relFile} -> ${callee}(${arg0})`);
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
      const specifiers = [
        ...[...src.matchAll(IMPORT_RE)].map((m) => m[1]!),
        ...[...src.matchAll(DYNAMIC_IMPORT_RE)].map((m) => m[1]!),
      ];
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
      for (const m of src.matchAll(IMPORT_RE)) {
        const spec = m[1]!;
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
    // Plant 1: root-relative read outside core/ and spec/
    expect(checkRuntimeReads(fakeFile, `
      const root = new URL("../../", import.meta.url);
      readFileSync(new URL("server/schema.sql", root), "utf8");
    `)).toHaveLength(1);

    // Plant 2: template-literal escape via import.meta.url
    expect(checkRuntimeReads(fakeFile, "new URL(`../../server/${x}`, import.meta.url);")).toHaveLength(1);

    // Plant 3: template literal with traversal after allowed prefix
    expect(checkRuntimeReads(fakeFile, "new URL(`core/../../server/${x}`, root);")).toHaveLength(1);

    // Plant 4: computed path argument
    expect(checkRuntimeReads(fakeFile, "readFileSync(somePath, 'utf8');")).toHaveLength(1);

    // Plant 5: WHATWG URL percent-encoded traversal (%2e%2e) and backslash/JS escapes in literals
    expect(checkRuntimeReads(fakeFile, 'new URL("core/%2e%2e/server/schema.sql", root);')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'new URL("spec/%2e%2e/server/schema.sql", root);')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, "new URL(`core/%2e%2e/${x}`, root);")).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'new URL("file:///etc/passwd", root);')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'new URL("core\\\\..\\\\server\\\\schema.sql", root);')).toHaveLength(1);
    expect(checkRuntimeReads(fakeFile, 'new URL("core/\\x2e\\x2e/server/schema.sql", root);')).toHaveLength(1);

    // Allowed conformance patterns still pass
    expect(checkRuntimeReads(fakeFile, `
      const root = new URL("../../", import.meta.url);
      new URL(".tlc/graph/Lease.dot", root);
      readFileSync(new URL("spec/Lease.cfg", root), "utf8");
      readFileSync(new URL(\`core/test/\${name}.cfg\`, root), "utf8");
    `)).toEqual([]);
  });
});
