// A module and everything it imports, as miniflare's modules for workerd: TypeScript with
// its types stripped, and the files wrangler bundles as text (wrangler.toml) as Text.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative } from "node:path";

export const ROOT = new URL("../..", import.meta.url).pathname;
const TEXT = [/\.html$/, /\/page\/page\.js$/];

export type Module = { type: "ESModule" | "Text"; path: string; contents: string };

export function modules(path: string, out = new Map<string, Module>()): Module[] {
  const raw = readFileSync(join(ROOT, path), "utf8");
  if (TEXT.some((t) => t.test(path))) {
    out.set(path, { type: "Text", path: join(ROOT, path), contents: raw });
    return [...out.values()];
  }
  const js = stripTypeScriptTypes(raw);
  out.set(path, { type: "ESModule", path: join(ROOT, path), contents: js });
  for (const [, spec] of js.matchAll(/from "(\.{1,2}\/[^"]+)"/g)) {
    const dep = relative(ROOT, join(ROOT, dirname(path), spec!));
    if (!out.has(dep)) modules(dep, out);
  }
  return [...out.values()];
}
