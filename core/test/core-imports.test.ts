// Architecture rule (DESIGN.md: core/ is pure and self-contained): no file in core/ refers to a
// module outside core/, other than node: built-ins and vitest, type-only references included.
// A courtesy check only: what keeps conformance's result a function of its key is
// scripts/keyed-run.sh (issue #169), not this.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { parseAst } from "vitest/node";
import { expect, test } from "vitest";

const CORE = resolve(new URL("..", import.meta.url).pathname);
const LANG: Record<string, "ts" | "tsx" | "js" | "jsx"> = { ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx", ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx" };
const VI_LOADERS = new Set(["importActual", "importMock", "mock", "doMock", "unmock", "doUnmock"]);
type Node = { type: string; [k: string]: unknown };

function walk(node: unknown, visit: (n: Node) => void): void {
  if (Array.isArray(node)) node.forEach((n) => walk(n, visit));
  else if (node !== null && typeof node === "object" && typeof (node as Node).type === "string") {
    visit(node as Node);
    for (const v of Object.values(node)) if (v !== null && typeof v === "object") walk(v, visit);
  }
}

const literal = (n: unknown): string | null => {
  const x = n as Node | undefined;
  return x?.type === "Literal" && typeof x.value === "string" ? x.value : null;
};
const name = (n: unknown): string | undefined => (n as Node | undefined)?.name as string | undefined;

export function outsideImports(file: string, src: string): string[] {
  const out: string[] = [];
  const check = (what: string, arg: unknown) => {
    const spec = literal(arg);
    const ok = spec !== null && (spec.startsWith("node:") || spec === "vitest" || spec.startsWith("vitest/") ||
      (spec.startsWith(".") && !relative(CORE, resolve(dirname(file), spec)).startsWith("..")));
    if (!ok) out.push(`${relative(CORE, file)} -> ${what} ${spec ?? "(computed)"}`);
  };
  walk(parseAst(src, { lang: LANG[extname(file)] ?? "ts" }), (n) => {
    if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(n.type) && n.source) check("import", n.source);
    else if (n.type === "ImportExpression") check("import()", n.source);
    else if (n.type === "TSImportType") check("import type()", (n.argument as Node)?.type === "TSLiteralType" ? (n.argument as Node).literal : n.argument ?? n.source);
    else if (n.type === "TSExternalModuleReference") check("import = require()", n.expression);
    else if (n.type === "CallExpression") {
      const callee = n.callee as Node;
      const args = n.arguments as unknown[];
      if (callee.type === "Identifier" && callee.name === "require") check("require()", args[0]);
      else if (name(callee) === "createRequire" || name(callee.property) === "createRequire") out.push(`${relative(CORE, file)} -> createRequire`);
      else if (callee.type === "MemberExpression" && name(callee.object) === "vi" && VI_LOADERS.has(name(callee.property) ?? "")) check(`vi.${name(callee.property)}()`, args[0]);
      else if (callee.type === "MemberExpression" && name(callee.property) === "resolve" && (callee.object as Node).type === "MetaProperty") check("import.meta.resolve()", args[0]);
    }
  });
  return out;
}

test("no file in core/ refers to a module outside core/", () => {
  const all = readdirSync(CORE, { recursive: true, encoding: "utf8" });
  const files = all.filter((f) => extname(f) in LANG).map((f) => join(CORE, f));
  expect(files.length).toBeGreaterThan(0);
  expect(files.flatMap((f) => outsideImports(f, readFileSync(f, "utf8")))).toEqual([]);
});

test("the check sees every form of reference", () => {
  const f = join(CORE, "test/x.ts");
  const plants = [
    'import { "a" as b } from "../../server/db.ts";',
    'import { x /* don\'t */ } from "better-sqlite3";',
    'import type { T } from "../../server/x.ts";',
    'export type { T } from "../../server/x.ts";',
    'export * from "../../runner/x.ts";',
    'await import /* c */ ("../../server/x.ts");',
    "await import(p);",
    'type T = import("../../server/x.ts").T;',
    'import db = require("../../server/x.ts");',
    'const m = require("../../server/x.ts");',
    'import { createRequire } from "node:module"; createRequire(import.meta.url)("../../server/x.ts");',
    'await vi.importActual("../../server/x.ts");',
    'await vi.importMock("../../server/x.ts");',
    'vi.mock("../../server/x.ts");',
    'import.meta.resolve("../../server/x.ts");',
  ];
  for (const p of plants) expect(outsideImports(f, p), p).not.toEqual([]);
  expect(outsideImports(join(CORE, "x.js"), 'const m = require("../server/x.js");')).toHaveLength(1);
  expect(outsideImports(f, 'import type { T } from "../step.ts";\nimport { a } from "../step.ts";\nimport { b } from "node:fs";\nawait vi.importActual("./fixture.ts");')).toEqual([]);
});
