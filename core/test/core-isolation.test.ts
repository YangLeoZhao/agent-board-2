// Guards the CI conformance cache key (issue #98):
// conformance skips when its input hash (spec/, core/, TLC tooling, package/ts/vitest configs)
// already passed. If any file in core/ imported from outside core/ (e.g. server/ or runner/),
// or if any conformance-loaded file read runtime files outside core/, spec/, or .tlc/graph/,
// the hash would silently stop covering that input.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, test } from "vitest";

const CORE_DIR = resolve(new URL("..", import.meta.url).pathname);
const REPO_ROOT = resolve(CORE_DIR, "..");
const SPEC_DIR = resolve(REPO_ROOT, "spec");
const GRAPH_DIR = resolve(REPO_ROOT, ".tlc/graph");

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

const IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
const RUNTIME_READ_RE = /\b(?:new\s+URL|readFileSync|createReadStream|createRequire|import\.meta\.resolve)\s*\(\s*["']([^"']+)["']/g;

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
      if (/\bcreateRequire\s*\(/.test(src)) {
        violations.push(`${relative(CORE_DIR, file)} -> createRequire`);
      }
      for (const m of src.matchAll(RUNTIME_READ_RE)) {
        const raw = m[1]!;
        if (raw.startsWith("http://") || raw.startsWith("https://")) continue;
        const target = raw.startsWith("/") ? raw : resolve(dirname(file), raw);
        if (target === REPO_ROOT) continue; // locating repo root to join .tlc/graph/ or spec/
        if (!inside(CORE_DIR, target) && !inside(SPEC_DIR, target) && !inside(GRAPH_DIR, target)) {
          violations.push(`${relative(CORE_DIR, file)} -> ${raw}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
