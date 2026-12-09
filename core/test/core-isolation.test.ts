// Guards the CI conformance cache key (issue #98):
// conformance skips when its input hash (spec/, core/, TLC tooling, package/ts/vitest configs)
// already passed. If any file in core/ imported from outside core/ (e.g. server/ or runner/),
// the hash would silently stop covering that input.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, test } from "vitest";

const CORE_DIR = resolve(new URL("..", import.meta.url).pathname);

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkTs(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

const IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

describe("core/ import isolation", () => {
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
          const rel = relative(CORE_DIR, target);
          if (rel.startsWith("..") || rel.includes("/../")) {
            violations.push(`${relative(CORE_DIR, file)} -> ${spec}`);
          }
        } else {
          // Non-relative package imports are covered by package-lock.json in the conformance key,
          // except anything that is not a bare package (e.g. absolute path).
          if (spec.startsWith("/")) {
            violations.push(`${relative(CORE_DIR, file)} -> ${spec}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
