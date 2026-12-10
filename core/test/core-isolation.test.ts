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

const FROM_IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?[^;"']*?\s+from\s+["']([^"']+)["']/g;
const SIDE_EFFECT_IMPORT_RE = /\bimport\s+["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
const ANY_DYNAMIC_IMPORT_RE = /\bimport\s*\(/g;
const VALUE_FROM_IMPORT_RE = /\b(?:import|export)\s+(?!type\b)([^;"']*?)\s+from\s+["']([^"']+)["']/g;
const ALLOWED_FS_NAMES = new Set(["existsSync", "readFileSync", "createReadStream"]);
const ALLOWED_MODULES = new Set(["node:fs", "node:readline", "node:crypto", "vitest"]);
const URL_BINDING_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+URL\s*\(\s*["']([^"'\\]*)["']\s*,\s*import\.meta\.url\s*\)/g;
const CALL_RE = /\b(new\s+URL|readFileSync|createReadStream|createRequire|import\.meta\.resolve)\s*\(/g;

// Checks every runtime path read and fs/dynamic-import boundary in a conformance-loaded file.
// Allowlist for conformance-loaded files (#141):
// - External modules: only `node:fs`, `node:readline`, `node:crypto`, and `vitest` (all other modules,
//   including bare specifiers and other `node:*` modules such as `node:sqlite`, are rejected).
// - Relative imports: only inside `core/`.
// - `node:fs`: only named imports `existsSync`, `readFileSync`, `createReadStream`, with no aliases.
// - No dynamic `import(`.
// - Bare string paths in fs calls resolve against REPO_ROOT (Node's cwd).
// - `new URL(arg0, base)` requires `base` to be `import.meta.url` or a file-local `const x = new URL("...", import.meta.url)`.
// - Rejects backslash escapes, percent-encoded escapes, template escapes, and computed path arguments
//   (except `createReadStream(path, ...)` in core/test/graph.ts).
export function checkRuntimeReads(file: string, src: string): string[] {
  const relFile = relative(CORE_DIR, file);
  const violations: string[] = [];

  // 0a. Forbid dynamic `import(` in conformance-loaded files so helpers cannot bypass the static walk.
  for (const _ of src.matchAll(ANY_DYNAMIC_IMPORT_RE)) {
    violations.push(`${relFile} -> dynamic import()`);
  }

  // 0b. Enforce module allowlist (relative inside core/, or in ALLOWED_MODULES).
  const valueMods = [
    ...[...src.matchAll(SIDE_EFFECT_IMPORT_RE)].map((m) => m[1]!),
    ...[...src.matchAll(VALUE_FROM_IMPORT_RE)].map((m) => m[2]!),
  ];
  for (const mod of valueMods) {
    if (mod.startsWith(".")) {
      const target = resolve(dirname(file), mod);
      if (!inside(CORE_DIR, target)) {
        violations.push(`${relFile} -> disallowed relative import ${mod}`);
      }
      continue;
    }
    if (!ALLOWED_MODULES.has(mod)) {
      violations.push(`${relFile} -> disallowed module import ${mod}`);
    }
  }

  // 0c. Enforce named-import allowlist on `node:fs`.
  for (const m of src.matchAll(VALUE_FROM_IMPORT_RE)) {
    const clause = m[1]!.trim();
    const mod = m[2]!;
    if (mod === "node:fs") {
      const named = /^\{([\s\S]*)\}$/.exec(clause);
      if (named === null) {
        violations.push(`${relFile} -> non-named fs import (${clause})`);
        continue;
      }
      const specs = named[1]!.split(",").map((s) => s.trim()).filter((s) => s !== "");
      for (const spec of specs) {
        if (spec.startsWith("type ")) continue;
        if (/\bas\b/.test(spec) || !ALLOWED_FS_NAMES.has(spec)) {
          violations.push(`${relFile} -> disallowed fs import ${spec}`);
        }
      }
    }
  }

  // Collect file-local `const root = new URL("...", import.meta.url)` base URLs.
  const urlBases = new Map<string, URL>();
  const fileUrl = pathToFileURL(file);
  for (const m of src.matchAll(URL_BINDING_RE)) {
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
      const specifiers = [
        ...[...src.matchAll(FROM_IMPORT_RE)].map((m) => m[1]!),
        ...[...src.matchAll(SIDE_EFFECT_IMPORT_RE)].map((m) => m[1]!),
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
      for (const spec of [
        ...[...src.matchAll(FROM_IMPORT_RE)].map((m) => m[1]!),
        ...[...src.matchAll(SIDE_EFFECT_IMPORT_RE)].map((m) => m[1]!),
      ]) {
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
