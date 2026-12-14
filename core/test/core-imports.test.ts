// Architecture rule (DESIGN.md: core/ is pure and self-contained): no file in core/ imports a
// module outside core/, other than node: built-ins and vitest. A courtesy check only: what keeps
// conformance's result a function of its key is scripts/keyed-run.sh (issue #169), not this.
import { readdirSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { parseAst } from "vitest/node";
import { expect, test } from "vitest";

const CORE = resolve(new URL("..", import.meta.url).pathname);
type Node = { type: string; [k: string]: unknown };

function walk(node: unknown, visit: (n: Node) => void): void {
  if (Array.isArray(node)) node.forEach((n) => walk(n, visit));
  else if (node !== null && typeof node === "object" && typeof (node as Node).type === "string") {
    visit(node as Node);
    for (const v of Object.values(node)) if (v !== null && typeof v === "object") walk(v, visit);
  }
}

export function outsideImports(file: string, src: string): string[] {
  const out: string[] = [];
  walk(parseAst(stripTypeScriptTypes(src)), (n) => {
    if (!["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration", "ImportExpression"].includes(n.type)) return;
    const source = n.source as Node | null;
    if (source === null || source === undefined) return;
    const spec = source.type === "Literal" && typeof source.value === "string" ? source.value : null;
    const ok = spec !== null && (spec.startsWith("node:") || spec === "vitest" || spec.startsWith("vitest/") ||
      (spec.startsWith(".") && !relative(CORE, resolve(dirname(file), spec)).startsWith("..")));
    if (!ok) out.push(`${relative(CORE, file)} -> ${spec ?? "computed import()"}`);
  });
  return out;
}

test("no file in core/ imports a module outside core/", () => {
  const files = readdirSync(CORE, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).map((f) => join(CORE, f));
  expect(files.length).toBeGreaterThan(0);
  expect(files.flatMap((f) => outsideImports(f, readFileSync(f, "utf8")))).toEqual([]);
});

test("the check sees quoted, commented and dynamic imports", () => {
  const f = join(CORE, "test/x.ts");
  expect(outsideImports(f, 'import { "a" as b } from "../../server/db.ts";')).toHaveLength(1);
  expect(outsideImports(f, 'import { x /* don\'t */ } from "better-sqlite3";')).toHaveLength(1);
  expect(outsideImports(f, 'await import /* c */ ("../../server/x.ts");')).toHaveLength(1);
  expect(outsideImports(f, "await import(p);")).toHaveLength(1);
  expect(outsideImports(f, 'export * from "../../runner/x.ts";')).toHaveLength(1);
  expect(outsideImports(f, 'import type { T } from "../../server/x.ts";\nimport { a } from "../step.ts";\nimport { b } from "node:fs";')).toEqual([]);
});
